import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { KemyPayShopify, MemoryStore, TAGS } from '../src/index.js';
import { fetchPaymentLink } from '../extensions/kemypay-payment-link/src/payment-link.js';
import { API_KEY, API_SECRET, APP_URL, SECRET_KEY, SHOP, WEBHOOK_SECRET, completeSession, fakeKemyPay, fakeShopify, sessionToken, signedEvent } from './helpers.js';

async function setup({ sendPaymentEmail = false } = {}) {
  const api = fakeKemyPay();
  const shopify = fakeShopify();
  const store = new MemoryStore();
  const app = new KemyPayShopify({
    store, appUrl: APP_URL, apiKey: API_KEY, apiSecret: API_SECRET,
    kemypayConfig: { fetch: api.fetch, maxRetries: 0 }, shopifyFetch: shopify.fetch,
  });
  await store.saveShop(SHOP, { accessToken: 'shpat_fake_token' });
  const saved = await app.saveSettings(SHOP, { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, sendPaymentEmail });
  assert.deepEqual(saved, { ok: true });
  return { api, shopify, store, app };
}

const orderPayload = (id = 1001, overrides = {}) => ({
  id, admin_graphql_api_id: `gid://shopify/Order/${id}`, name: `#${id}`, financial_status: 'pending',
  payment_gateway_names: ['Crypto or mobile money (KemyPay)'], ...overrides,
});

describe('settings', () => {
  it('refuses a publishable key and a key KemyPay does not accept', async () => {
    const { app, api } = await setup();
    assert.equal((await app.saveSettings(SHOP, { secretKey: 'pk_test_fake_1', webhookSecret: WEBHOOK_SECRET })).field, 'secretKey');
    api.state.failNext = { status: 401, error: { code: 'AUTHENTICATION_FAILED', message: 'x' } };
    const r = await app.saveSettings(SHOP, { secretKey: 'sk_test_fake_other', webhookSecret: WEBHOOK_SECRET });
    assert.equal(r.ok, false);
    assert.ok(!r.message.includes('sk_test_fake_other'));
  });
});

describe('orders/create', () => {
  it('saves the signed payment link on a KemyPay order, tags it and can e-mail it', async () => {
    const { app, shopify } = await setup({ sendPaymentEmail: true });
    shopify.addOrder(1001);
    const r = await app.handleOrderCreated(SHOP, orderPayload());
    assert.equal(r.handled, true);
    assert.match(r.link, new RegExp(`^${APP_URL}/pay/${SHOP}/1001\\?sig=`));
    const names = shopify.mutations.map((m) => m.query);
    assert.deepEqual(names, ['KemyPayMetafields', 'KemyPayTag', 'KemyPayInvoice']);
    assert.ok(shopify.mutations[2].variables.email.customMessage.includes(r.link));
    assert.deepEqual(shopify.mutations[1].variables.tags, [TAGS.awaiting]);
  });

  it('ignores orders paid with another method', async () => {
    const { app, shopify } = await setup();
    const r = await app.handleOrderCreated(SHOP, orderPayload(1002, { payment_gateway_names: ['manual'] }));
    assert.equal(r.reason, 'other_gateway');
    assert.equal(shopify.mutations.length, 0);
  });
});

describe('payment link → KemyPay hosted page', () => {
  let ctx;
  let gid;
  beforeEach(async () => {
    ctx = await setup();
    gid = ctx.shopify.addOrder(1001);
  });

  it('verifies the signature of the link', () => {
    const link = new URL(ctx.app.payLink(SHOP, gid));
    assert.ok(ctx.app.verifyPayLink(SHOP, '1001', link.searchParams.get('sig')));
    assert.ok(!ctx.app.verifyPayLink(SHOP, '1002', link.searchParams.get('sig')));
    assert.ok(!ctx.app.verifyPayLink('evil.example.com', '1001', link.searchParams.get('sig')));
  });

  it('creates a session with the outstanding amount as a STRING, then reuses it while it is open', async () => {
    const a = await ctx.app.openPayment(SHOP, gid);
    const b = await ctx.app.openPayment(SHOP, gid);
    assert.equal(a.type, 'redirect');
    assert.deepEqual(a, b);
    const posts = ctx.api.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.amount, '49.0');
    assert.equal(posts[0].body.currency, 'USD');
    assert.equal(posts[0].body.reference, 'shopify-1001-1');
    assert.equal(posts[0].body.description, 'Order #1001');
    assert.equal(posts[0].body.return_url, 'https://acme-shop.example/orders/1001/status');
    assert.equal(posts[0].body.metadata.shopify_shop, SHOP);
  });

  it('opens a new session once the previous one has expired', async () => {
    await ctx.app.openPayment(SHOP, gid);
    const record = await ctx.store.getOrder(SHOP, gid);
    record.sessions[record.currentSession].expiresAt = Math.floor(Date.now() / 1000) + 30;
    await ctx.store.saveOrder(record);
    await ctx.app.openPayment(SHOP, gid);
    const refs = ctx.api.calls.filter((c) => c.method === 'POST').map((c) => c.body.reference);
    assert.deepEqual(refs, ['shopify-1001-1', 'shopify-1001-2']);
  });

  it('says "paid" for a paid order and refuses cancelled or foreign orders', async () => {
    ctx.shopify.orders.get(gid).displayFinancialStatus = 'PAID';
    assert.deepEqual(await ctx.app.openPayment(SHOP, gid), { type: 'paid' });
    const cancelled = ctx.shopify.addOrder(1003, { cancelledAt: '2026-12-23T10:00:00Z' });
    assert.equal((await ctx.app.openPayment(SHOP, cancelled)).type, 'unavailable');
    const other = ctx.shopify.addOrder(1004, { paymentGatewayNames: ['Bank deposit'] });
    assert.equal((await ctx.app.openPayment(SHOP, other)).type, 'unavailable');
  });

  it('never retries the creation POST', async () => {
    ctx.api.state.failNext = { status: 503, error: { code: 'INTERNAL_ERROR', message: 'down' } };
    assert.equal((await ctx.app.openPayment(SHOP, gid)).type, 'unavailable');
    assert.equal(ctx.api.calls.filter((c) => c.method === 'POST').length, 1);
  });
});

describe('KemyPay webhook → order paid', () => {
  let ctx;
  let gid;
  let sessionId;
  beforeEach(async () => {
    ctx = await setup();
    gid = ctx.shopify.addOrder(1001);
    await ctx.app.openPayment(SHOP, gid);
    sessionId = (await ctx.store.getOrder(SHOP, gid)).currentSession;
  });

  it('marks the order paid once, after reading the session again', async () => {
    const { payload, signature } = completeSession(ctx.api, sessionId);
    assert.equal((await ctx.app.handleKemyPayWebhook(payload, signature)).status, 200);
    assert.equal((await ctx.app.handleKemyPayWebhook(payload, signature)).body.duplicate, true);
    const names = ctx.shopify.mutations.map((m) => m.query);
    assert.deepEqual(names, ['KemyPayMarkAsPaid', 'KemyPayTag']);
    assert.deepEqual(ctx.shopify.mutations[1].variables.tags, [TAGS.paid]);
    assert.equal(ctx.shopify.orders.get(gid).displayFinancialStatus, 'PAID');
    assert.ok(ctx.api.calls.some((c) => c.method === 'GET' && c.path.endsWith(sessionId)));
  });

  it('marks mobile money paid too', async () => {
    const { payload, signature } = completeSession(ctx.api, sessionId, { method: 'mobile_money', mobile_money_payment: 'mm_1', crypto_status: null });
    await ctx.app.handleKemyPayWebhook(payload, signature);
    assert.equal(ctx.shopify.orders.get(gid).displayFinancialStatus, 'PAID');
  });

  it('tags an under-paid or late crypto payment for review instead of marking it paid', async () => {
    const { payload, signature } = completeSession(ctx.api, sessionId, { method: 'crypto', crypto_status: 'wrong_amount', mobile_money_payment: null });
    await ctx.app.handleKemyPayWebhook(payload, signature);
    assert.equal(ctx.shopify.orders.get(gid).displayFinancialStatus, 'PENDING');
    assert.deepEqual(ctx.shopify.mutations.map((m) => m.variables.tags), [[TAGS.review]]);
    assert.equal((await ctx.app.openPayment(SHOP, gid)).type, 'unavailable');
  });

  it('refuses a forged or replayed delivery', async () => {
    const { payload } = completeSession(ctx.api, sessionId);
    const forged = signedEvent(JSON.parse(payload), 'whsec_fake_attacker');
    assert.equal((await ctx.app.handleKemyPayWebhook(forged.payload, forged.signature)).status, 400);
    const old = `t=${Math.floor(Date.now() / 1000) - 3600},v1=${'0'.repeat(64)}`;
    assert.equal((await ctx.app.handleKemyPayWebhook(payload, old)).status, 400);
    assert.equal(ctx.shopify.mutations.length, 0);
  });

  it('accepts an order already marked paid by the merchant', async () => {
    ctx.shopify.orders.get(gid).displayFinancialStatus = 'PAID';
    const { payload, signature } = completeSession(ctx.api, sessionId);
    assert.equal((await ctx.app.handleKemyPayWebhook(payload, signature)).status, 200);
  });
});

describe('extension endpoint', () => {
  it('gives the link of an unpaid KemyPay order to a valid session token only', async () => {
    const { app, shopify } = await setup();
    const gid = shopify.addOrder(1001);
    const r = await app.paymentLinkForExtension(sessionToken(), 'gid://shopify/OrderIdentity/1001');
    assert.equal(r.status, 'awaiting_payment');
    assert.equal(r.url, app.payLink(SHOP, gid));
    await assert.rejects(app.paymentLinkForExtension(sessionToken({ secret: 'other' }), gid));
    await assert.rejects(app.paymentLinkForExtension(sessionToken({ aud: 'other-app' }), gid));
    await assert.rejects(app.paymentLinkForExtension(sessionToken({ exp: 1000 }), gid));
    shopify.orders.get(gid).displayFinancialStatus = 'PAID';
    assert.deepEqual(await app.paymentLinkForExtension(sessionToken(), gid), { status: 'paid' });
  });

  it('the extension helper shows the button only for a link of this app, and never throws', async () => {
    const ok = await fetchPaymentLink({
      appUrl: APP_URL, orderId: 'gid://shopify/OrderIdentity/1', getToken: async () => 't',
      fetch: async () => new Response(JSON.stringify({ status: 'awaiting_payment', url: `${APP_URL}/pay/${SHOP}/1?sig=x` })),
    });
    assert.equal(ok.status, 'awaiting_payment');
    const foreign = await fetchPaymentLink({
      appUrl: APP_URL, orderId: '1', getToken: async () => 't',
      fetch: async () => new Response(JSON.stringify({ status: 'awaiting_payment', url: 'https://evil.example/pay' })),
    });
    assert.equal(foreign.status, 'hidden');
    const down = await fetchPaymentLink({ appUrl: APP_URL, orderId: '1', getToken: async () => { throw new Error('x'); }, fetch });
    assert.equal(down.status, 'hidden');
    assert.equal((await fetchPaymentLink({ appUrl: APP_URL, orderId: null, getToken: async () => 't', fetch })).status, 'hidden');
  });
});

describe('compliance', () => {
  it('forgets the shop on uninstall / shop redact, and orders on customer redact', async () => {
    const { app, store, shopify } = await setup();
    const gid = shopify.addOrder(1001);
    await app.openPayment(SHOP, gid);
    await app.handleComplianceOrUninstall('customers/redact', SHOP, { orders_to_redact: [1001] });
    assert.equal(await store.getOrder(SHOP, gid), null);
    await app.handleComplianceOrUninstall('app/uninstalled', SHOP, {});
    assert.equal(await store.getShop(SHOP), null);
  });
});

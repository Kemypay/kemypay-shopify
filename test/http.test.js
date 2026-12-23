import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { KemyPayShopify, MemoryStore, ROUTES, createRequestHandler, sign } from '../src/index.js';
import { API_KEY, API_SECRET, APP_URL, SECRET_KEY, SHOP, WEBHOOK_SECRET, completeSession, fakeKemyPay, fakeShopify, sessionToken, webhookHmac } from './helpers.js';

describe('HTTP routes', () => {
  const api = fakeKemyPay();
  const shopify = fakeShopify();
  const store = new MemoryStore();
  const app = new KemyPayShopify({ store, appUrl: APP_URL, apiKey: API_KEY, apiSecret: API_SECRET, kemypayConfig: { fetch: api.fetch, maxRetries: 0 }, shopifyFetch: shopify.fetch });
  let server;
  let base;
  before(async () => {
    server = createServer(createRequestHandler({ app, shopifyFetch: shopify.fetch }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  const get = (path, headers = {}) => fetch(base + path, { redirect: 'manual', headers });

  it('installs with OAuth: state cookie, HMAC check, code exchange, settings session', async () => {
    const start = await get(`${ROUTES.auth}?shop=${SHOP}`);
    assert.equal(start.status, 303);
    const target = new URL(start.headers.get('location'));
    assert.equal(target.host, SHOP);
    assert.equal(target.searchParams.get('scope'), 'read_orders,write_orders');
    const stateCookie = start.headers.get('set-cookie').split(';')[0];
    const params = new URLSearchParams({ code: 'code_fake', shop: SHOP, state: target.searchParams.get('state'), timestamp: '1766400000' });
    const message = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
    params.set('hmac', createHmac('sha256', API_SECRET).update(message).digest('hex'));
    const cb = await get(`${ROUTES.authCallback}?${params}`, { Cookie: stateCookie });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get('location'), ROUTES.settings);
    assert.equal((await store.getShop(SHOP)).accessToken, 'shpat_fake_token');

    params.set('hmac', 'f'.repeat(64));
    assert.equal((await get(`${ROUTES.authCallback}?${params}`, { Cookie: stateCookie })).status, 400);
    assert.equal((await get(`${ROUTES.auth}?shop=evil.example.com`)).status, 400);
  });

  it('saves settings behind the admin session and CSRF token, never showing the key back', async () => {
    const cookie = `kemypay_admin=${encodeURIComponent(sign({ shop: SHOP, exp: Math.floor(Date.now() / 1000) + 60 }, API_SECRET))}`;
    assert.equal((await get(ROUTES.settings)).status, 401);
    const page = await (await get(ROUTES.settings, { Cookie: cookie })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
    const body = new URLSearchParams({ csrf, secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, paymentMethodName: 'Crypto or mobile money (KemyPay)' });
    const saved = await fetch(base + ROUTES.settings, { method: 'POST', body, headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' } });
    const html = await saved.text();
    assert.equal(saved.status, 200);
    assert.ok(html.includes('Saved.'));
    assert.ok(!html.includes(SECRET_KEY) && !html.includes(WEBHOOK_SECRET));
    const bad = await fetch(base + ROUTES.settings, { method: 'POST', body: new URLSearchParams({ csrf: 'x' }), headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(bad.status, 403);
  });

  it('takes orders/create only with a valid Shopify HMAC, once', async () => {
    shopify.addOrder(2001);
    const body = JSON.stringify({ id: 2001, admin_graphql_api_id: 'gid://shopify/Order/2001', name: '#2001', financial_status: 'pending', payment_gateway_names: ['Crypto or mobile money (KemyPay)'] });
    const headers = { 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': SHOP, 'X-Shopify-Event-Id': 'evt-1', 'Content-Type': 'application/json' };
    assert.equal((await fetch(base + ROUTES.shopifyWebhooks, { method: 'POST', body, headers: { ...headers, 'X-Shopify-Hmac-Sha256': 'bad' } })).status, 401);
    const ok = await fetch(base + ROUTES.shopifyWebhooks, { method: 'POST', body, headers: { ...headers, 'X-Shopify-Hmac-Sha256': webhookHmac(body) } });
    assert.equal(ok.status, 200);
    const again = await fetch(base + ROUTES.shopifyWebhooks, { method: 'POST', body, headers: { ...headers, 'X-Shopify-Hmac-Sha256': webhookHmac(body) } });
    assert.deepEqual(await again.json(), { duplicate: true });
  });

  it('serves the extension endpoint with CORS and a session token', async () => {
    const pre = await fetch(base + ROUTES.paymentLink, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    assert.equal((await get(`${ROUTES.paymentLink}?order=2001`)).status, 401);
    const r = await get(`${ROUTES.paymentLink}?order=gid://shopify/OrderIdentity/2001`, { Authorization: `Bearer ${sessionToken()}` });
    const body = await r.json();
    assert.equal(body.status, 'awaiting_payment');
    assert.ok(body.url.startsWith(`${APP_URL}/pay/${SHOP}/2001?sig=`));
  });

  it('redirects a signed link to the hosted page, refuses a bad signature, and marks paid from the webhook', async () => {
    const link = new URL(app.payLink(SHOP, 'gid://shopify/Order/2001'));
    const r = await get(link.pathname + link.search);
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /^https:\/\/kemypay\.com\/pay\/session\//);
    assert.equal((await get(`${link.pathname}?sig=nope`)).status, 404);

    const sessionId = (await store.getOrder(SHOP, 'gid://shopify/Order/2001')).currentSession;
    const { payload, signature } = completeSession(api, sessionId);
    const hook = await fetch(base + ROUTES.kemypayWebhook, { method: 'POST', body: payload, headers: { 'X-KemyPay-Signature': signature } });
    assert.equal(hook.status, 200);
    assert.equal(shopify.orders.get('gid://shopify/Order/2001').displayFinancialStatus, 'PAID');
    const paid = await get(link.pathname + link.search);
    assert.ok((await paid.text()).includes('already paid'));
  });
});

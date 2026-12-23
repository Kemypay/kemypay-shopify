// A complete Shopify order paid with KemyPay, run on your machine without Shopify, without KemyPay and without keys.
//
//   npm run example
//
// It starts the real app (src/) with local stand-ins for the Shopify Admin API and the KemyPay API, then plays what
// happens in production:
//   1. the merchant saves the KemyPay keys in the app settings;
//   2. a customer of Acme Shop checks out 49.00 USD with the manual method "Crypto or mobile money (KemyPay)";
//   3. Shopify sends orders/create (HMAC signed): the app saves a signed payment link on the order (and can e-mail it);
//   4. the customer clicks "Pay with crypto or mobile money" on the Thank you page → KemyPay hosted page;
//   5. the customer pays in USDT; KemyPay sends payment_session.completed (signed) → the order is marked paid, once.
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { generateTestHeaderString } from '@kemypay/node';
import { KemyPayShopify, MemoryStore, ROUTES, createRequestHandler } from '../src/index.js';

const SHOP = 'acme-shop.myshopify.com';
const API_SECRET = 'shopify_client_secret_fake';
const WEBHOOK_SECRET = 'whsec_fake_acme_shop';

// ── Local stand-in for the KemyPay API ────────────────────────────────────────────────────────────────────────────
const sessions = new Map();
const kemypayFetch = async (url, init) => {
  const u = new URL(url);
  const reply = (status, data) => new Response(JSON.stringify({ success: true, data, meta: {} }), { status });
  if (init.method === 'GET' && u.pathname === '/v1/payment-sessions') return reply(200, []);
  if (init.method === 'POST' && u.pathname === '/v1/payment-sessions') {
    const body = JSON.parse(init.body);
    const id = randomUUID();
    const session = {
      id, object: 'payment_session', status: 'open', amount: body.amount, currency: body.currency, reference: body.reference,
      metadata: body.metadata, url: `https://kemypay.com/pay/session/${id}?t=demo`, payment: null, mode: 'test',
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    };
    sessions.set(id, session);
    return reply(201, session);
  }
  return reply(200, sessions.get(u.pathname.split('/').pop()));
};

// ── Local stand-in for the Shopify Admin API (one order) ─────────────────────────────────────────────────────────
const order = {
  id: 'gid://shopify/Order/1042', name: '#1042', email: 'customer@example.com', cancelledAt: null,
  displayFinancialStatus: 'PENDING', paymentGatewayNames: ['Crypto or mobile money (KemyPay)'],
  statusPageUrl: 'https://acme-shop.example/orders/1042/status',
  totalOutstandingSet: { presentmentMoney: { amount: '49.00', currencyCode: 'USD' } },
};
const shopifyCalls = [];
const shopifyFetch = async (url, init) => {
  const { query } = JSON.parse(init.body);
  const name = /(?:query|mutation) (\w+)/.exec(query)[1];
  shopifyCalls.push(name);
  if (name === 'KemyPayMarkAsPaid') order.displayFinancialStatus = 'PAID';
  const data = {
    KemyPayOrder: { order },
    KemyPayMarkAsPaid: { orderMarkAsPaid: { order, userErrors: [] } },
    KemyPayTag: { tagsAdd: { userErrors: [] } },
    KemyPayMetafields: { metafieldsSet: { userErrors: [] } },
    KemyPayInvoice: { orderInvoiceSend: { userErrors: [] } },
  }[name];
  return new Response(JSON.stringify({ data }), { status: 200 });
};

async function main() {
  const store = new MemoryStore();
  const app = new KemyPayShopify({
    store, appUrl: 'https://kemypay-shopify.example.com', apiKey: 'shopify_client_id_fake', apiSecret: API_SECRET,
    kemypayConfig: { fetch: kemypayFetch }, shopifyFetch,
  });
  const server = createServer(createRequestHandler({ app, shopifyFetch }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  console.log('1. Merchant connects KemyPay (test key) in the app settings');
  await store.saveShop(SHOP, { accessToken: 'shpat_fake_token' });
  console.log('  ', await app.saveSettings(SHOP, { secretKey: 'sk_test_fake_acme_shop', webhookSecret: WEBHOOK_SECRET, sendPaymentEmail: true }));

  console.log('2-3. Customer places order #1042 (49.00 USD) with "Crypto or mobile money (KemyPay)"; Shopify sends orders/create');
  const body = JSON.stringify({ id: 1042, admin_graphql_api_id: order.id, name: '#1042', financial_status: 'pending', payment_gateway_names: order.paymentGatewayNames });
  await fetch(base + ROUTES.shopifyWebhooks, {
    method: 'POST', body,
    headers: {
      'Content-Type': 'application/json', 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': SHOP,
      'X-Shopify-Event-Id': randomUUID(), 'X-Shopify-Hmac-Sha256': createHmac('sha256', API_SECRET).update(body).digest('base64'),
    },
  });
  const link = new URL(app.payLink(SHOP, order.id));
  console.log(`   → payment link saved on the order and e-mailed: ${link}`);

  console.log('4. Customer clicks "Pay with crypto or mobile money" → KemyPay hosted page (crypto first, then mobile money)');
  const open = await fetch(base + link.pathname + link.search, { redirect: 'manual' });
  console.log(`   → ${open.status} ${open.headers.get('location')}`);

  console.log('5. Customer pays 49 USDT; KemyPay sends payment_session.completed (twice, on purpose)');
  const session = [...sessions.values()][0];
  Object.assign(session, { status: 'completed', url: null, payment: { method: 'crypto', crypto_status: 'paid', mobile_money_payment: null } });
  const payload = JSON.stringify({ id: `evt_ps_${session.id}_completed`, type: 'payment_session.completed', data: session, mode: 'test' });
  for (let i = 0; i < 2; i += 1) {
    await fetch(base + ROUTES.kemypayWebhook, { method: 'POST', body: payload, headers: { 'X-KemyPay-Signature': generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }) } });
  }
  const marks = shopifyCalls.filter((c) => c === 'KemyPayMarkAsPaid').length;
  console.log(`   → Shopify order ${order.name}: ${order.displayFinancialStatus} (orderMarkAsPaid called ${marks} time)`);
  server.close();
  if (order.displayFinancialStatus !== 'PAID' || marks !== 1) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

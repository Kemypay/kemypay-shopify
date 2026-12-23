import { createHmac, randomUUID } from 'node:crypto';
import { generateTestHeaderString } from '@kemypay/node';

export const SHOP = 'acme-shop.myshopify.com';
export const API_KEY = 'shopify_client_id_fake';
export const API_SECRET = 'shopify_client_secret_fake';
export const SECRET_KEY = 'sk_test_fake_shopify_0123456789';
export const WEBHOOK_SECRET = 'whsec_fake_shopify_0123456789';
export const APP_URL = 'https://kemypay-shopify.example.com';

/** A fake KemyPay API (fetch-compatible): no network, no real key. */
export function fakeKemyPay() {
  const sessions = new Map();
  const calls = [];
  const state = { failNext: null };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: u.pathname, body, headers: init.headers });
    if (state.failNext) {
      const f = state.failNext;
      state.failNext = null;
      return json(f.status, { success: false, error: f.error, meta: { request_id: 'req_fake' } });
    }
    if (init.method === 'GET' && u.pathname === '/v1/payment-sessions') {
      return json(200, { success: true, data: [], meta: {}, pagination: { page: 1, limit: 1, total: 0 } });
    }
    if (init.method === 'POST' && u.pathname === '/v1/payment-sessions') {
      const existing = [...sessions.values()].find((s) => s.reference === body.reference);
      if (existing) return json(200, { success: true, data: existing, meta: {} });
      const id = randomUUID();
      const session = {
        id, object: 'payment_session', status: 'open', amount: body.amount, currency: body.currency,
        description: body.description ?? null, methods: ['crypto', 'mobile_money'], reference: body.reference ?? null,
        metadata: body.metadata ?? {}, return_url: body.return_url ?? null, cancel_url: body.cancel_url ?? null,
        customer_email: body.customer_email ?? null, client_secret: `${id}_secret_fake`,
        url: `https://kemypay.com/pay/session/${id}?t=fake`, payment: null, mode: 'test',
        created_at: '2026-12-23T10:00:00+00:00', expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      };
      sessions.set(id, session);
      return json(201, { success: true, data: session, meta: {} });
    }
    const match = /^\/v1\/payment-sessions\/([^/]+)$/.exec(u.pathname);
    if (init.method === 'GET' && match) {
      const s = sessions.get(match[1]);
      if (!s) return json(404, { success: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'No session' } });
      return json(200, { success: true, data: s, meta: {} });
    }
    return json(404, { success: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'Unknown route' } });
  };
  return { fetch, sessions, calls, state };
}

/** Marks a fake session paid, and builds the signed webhook KemyPay would send. */
export function completeSession(api, sessionId, payment = { method: 'crypto', crypto_status: 'paid', mobile_money_payment: null }, type = 'payment_session.completed') {
  const s = api.sessions.get(sessionId);
  if (type === 'payment_session.completed') Object.assign(s, { status: 'completed', payment, client_secret: null, url: null });
  if (type === 'payment_session.expired') Object.assign(s, { status: 'expired', client_secret: null, url: null });
  if (type === 'payment_session.cancelled') Object.assign(s, { status: 'cancelled', client_secret: null, url: null });
  return signedEvent({ id: `evt_ps_${sessionId.replace(/-/g, '')}_${type.split('.')[1]}`, type, data: { ...s }, mode: 'test' });
}

export function signedEvent(event, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify({ created_at: '2026-12-23T10:07:41+00:00', ...event });
  return { payload, signature: generateTestHeaderString({ payload, secret }) };
}


/** A fake Shopify Admin API (GraphQL + OAuth), recording mutations. */
export function fakeShopify() {
  const orders = new Map();
  const mutations = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/admin/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'shpat_fake_token', scope: 'read_orders,write_orders' }), { status: 200 });
    }
    if (init.headers['X-Shopify-Access-Token'] !== 'shpat_fake_token') return new Response('{"errors":"Unauthorized"}', { status: 401 });
    const { query, variables } = JSON.parse(init.body);
    const reply = (data) => new Response(JSON.stringify({ data }), { status: 200 });
    if (query.includes('query KemyPayOrder')) return reply({ order: orders.get(variables.id) ?? null });
    mutations.push({ query: query.split('(')[0].replace('mutation ', ''), variables });
    if (query.includes('KemyPayMarkAsPaid')) {
      const order = orders.get(variables.input.id);
      if (order.displayFinancialStatus === 'PAID') return reply({ orderMarkAsPaid: { order: null, userErrors: [{ field: ['id'], message: 'Order cannot be marked as paid.' }] } });
      order.displayFinancialStatus = 'PAID';
      order.totalOutstandingSet.presentmentMoney.amount = '0.0';
      return reply({ orderMarkAsPaid: { order: { id: order.id, displayFinancialStatus: 'PAID' }, userErrors: [] } });
    }
    if (query.includes('KemyPayTag')) return reply({ tagsAdd: { userErrors: [] } });
    if (query.includes('KemyPayMetafields')) return reply({ metafieldsSet: { userErrors: [] } });
    if (query.includes('KemyPayInvoice')) return reply({ orderInvoiceSend: { userErrors: [] } });
    return new Response('{"errors":"unknown"}', { status: 400 });
  };
  const addOrder = (id = 1001, overrides = {}) => {
    const gid = `gid://shopify/Order/${id}`;
    orders.set(gid, {
      id: gid, name: `#${id}`, email: 'customer@example.com', cancelledAt: null, displayFinancialStatus: 'PENDING',
      paymentGatewayNames: ['Crypto or mobile money (KemyPay)'],
      statusPageUrl: `https://acme-shop.example/orders/${id}/status`,
      totalOutstandingSet: { presentmentMoney: { amount: '49.0', currencyCode: 'USD' } },
      ...overrides,
    });
    return gid;
  };
  return { fetch, orders, mutations, addOrder };
}

export function webhookHmac(body, secret = API_SECRET) {
  return createHmac('sha256', secret).update(body).digest('base64');
}

/** A session token like the ones checkout / customer account extensions get. */
export function sessionToken({ shop = SHOP, aud = API_KEY, secret = API_SECRET, exp } = {}) {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ iss: `https://${shop}/admin`, dest: `https://${shop}`, aud, sub: 'gid://shopify/Customer/1', exp: exp ?? now + 60, nbf: now - 1, iat: now, jti: randomUUID() });
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

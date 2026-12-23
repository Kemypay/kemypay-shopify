// @ts-check
import { SIGNATURE_HEADER } from '@kemypay/node';
import { orderGid } from './shopify-admin.js';
import { exchangeCode, installUrl, isValidShop, newState, sign, unsign, verifyQueryHmac, verifyWebhookHmac } from './shopify-auth.js';
import { messagePage, settingsPage } from './pages.js';

export const ROUTES = Object.freeze({
  auth: '/auth',
  authCallback: '/auth/callback',
  settings: '/settings',
  shopifyWebhooks: '/webhooks/shopify',
  kemypayWebhook: '/webhooks/kemypay',
  paymentLink: '/api/payment-link',
  pay: '/pay',
  health: '/healthz',
});

export const SCOPES = 'read_orders,write_orders';
const MAX_BODY_BYTES = 1024 * 1024;
const ADMIN_COOKIE = 'kemypay_admin';
const STATE_COOKIE = 'kemypay_oauth_state';

/**
 * The HTTP routes of the app, for `node:http`.
 * @param {{ app: import('./payments.js').KemyPayShopify, shopifyFetch?: typeof fetch, logger?: any }} options
 */
export function createRequestHandler({ app, shopifyFetch, logger = { warn() {}, error() {} } }) {
  const secret = app.apiSecret;
  const secureCookies = app.appUrl.startsWith('https://');

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  return async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === ROUTES.health) return json(res, 200, { ok: true });

      // ── Install and open from the Shopify admin ─────────────────────────────────────────────────────────────
      if (req.method === 'GET' && (path === '/' || path === ROUTES.auth)) {
        const shop = url.searchParams.get('shop') ?? '';
        if (!isValidShop(shop)) return html(res, 400, messagePage('KemyPay for Shopify', 'Open this app from your Shopify admin.'));
        if (path === '/' && url.searchParams.has('hmac') && verifyQueryHmac(url.searchParams, secret) && (await app.store.getShop(shop))?.accessToken) {
          return redirect(res, ROUTES.settings, [cookie(ADMIN_COOKIE, sign({ shop, exp: now() + 3600 }, secret), secureCookies)]);
        }
        const state = newState();
        const target = installUrl({ shop, apiKey: app.apiKey, scopes: SCOPES, redirectUri: `${app.appUrl}${ROUTES.authCallback}`, state });
        return redirect(res, target, [cookie(STATE_COOKIE, sign({ state, shop, exp: now() + 600 }, secret), secureCookies)]);
      }
      if (req.method === 'GET' && path === ROUTES.authCallback) {
        const shop = url.searchParams.get('shop') ?? '';
        const saved = unsign(readCookie(req, STATE_COOKIE), secret);
        if (!isValidShop(shop) || !verifyQueryHmac(url.searchParams, secret) || !saved || saved.shop !== shop || saved.state !== url.searchParams.get('state')) {
          return html(res, 400, messagePage('Installation refused', 'The request could not be verified. Start again from your Shopify admin.'));
        }
        const { accessToken, scope } = await exchangeCode({ shop, code: url.searchParams.get('code') ?? '', apiKey: app.apiKey, apiSecret: secret, fetch: shopifyFetch });
        await app.store.saveShop(shop, { accessToken, scope, installedAt: new Date().toISOString() });
        return redirect(res, ROUTES.settings, [
          cookie(ADMIN_COOKIE, sign({ shop, exp: now() + 3600 }, secret), secureCookies),
          cookie(STATE_COOKIE, '', secureCookies, 0),
        ]);
      }

      // ── Merchant settings ───────────────────────────────────────────────────────────────────────────────────
      if (path === ROUTES.settings && (req.method === 'GET' || req.method === 'POST')) {
        const session = unsign(readCookie(req, ADMIN_COOKIE), secret);
        if (!session || !isValidShop(session.shop)) {
          return html(res, 401, messagePage('Session expired', 'Open KemyPay again from your Shopify admin (Apps → KemyPay).'));
        }
        const shop = session.shop;
        const csrf = sign({ shop, purpose: 'settings', exp: now() + 3600 }, secret);
        const webhookUrl = `${app.appUrl}${ROUTES.kemypayWebhook}`;
        if (req.method === 'GET') {
          return html(res, 200, settingsPage({ shop, csrf, webhookUrl, settings: await app.store.getShop(shop) }));
        }
        const form = new URLSearchParams((await readBody(req)).toString('utf8'));
        const token = unsign(form.get('csrf'), secret);
        if (!token || token.shop !== shop || token.purpose !== 'settings') {
          return html(res, 403, messagePage('Form expired', 'Reload the page and save again.'));
        }
        const current = (await app.store.getShop(shop)) ?? {};
        const result = await app.saveSettings(shop, {
          secretKey: form.get('secretKey') || current.secretKey,
          webhookSecret: form.get('webhookSecret') || current.webhookSecret,
          paymentMethodName: form.get('paymentMethodName'),
          sendPaymentEmail: form.get('sendPaymentEmail') === '1',
        });
        const message = result.ok
          ? { ok: true, text: 'Saved. New orders with the KemyPay payment method now get their payment link.' }
          : { ok: false, text: result.message };
        return html(res, result.ok ? 200 : 422, settingsPage({ shop, csrf, webhookUrl, settings: await app.store.getShop(shop), message }));
      }

      // ── Shopify webhooks (orders/create, app/uninstalled, compliance) ───────────────────────────────────────
      if (req.method === 'POST' && path === ROUTES.shopifyWebhooks) {
        const raw = await readBody(req);
        if (!verifyWebhookHmac(raw, header(req, 'x-shopify-hmac-sha256'), secret)) return json(res, 401, { error: 'invalid_hmac' });
        const topic = header(req, 'x-shopify-topic') ?? '';
        const shop = header(req, 'x-shopify-shop-domain') ?? '';
        const eventId = header(req, 'x-shopify-event-id') ?? header(req, 'x-shopify-webhook-id');
        if (!isValidShop(shop)) return json(res, 400, { error: 'invalid_shop' });
        if (eventId && !(await app.store.markEventProcessed(`shopify:${eventId}`))) return json(res, 200, { duplicate: true });
        const payload = JSON.parse(raw.toString('utf8'));
        try {
          if (topic === 'orders/create') await app.handleOrderCreated(shop, payload);
          else await app.handleComplianceOrUninstall(topic, shop, payload);
        } catch (error) {
          if (eventId) await app.store.unmarkEvent(`shopify:${eventId}`);
          throw error;
        }
        return json(res, 200, { received: true });
      }

      // ── KemyPay webhook ─────────────────────────────────────────────────────────────────────────────────────
      if (req.method === 'POST' && path === ROUTES.kemypayWebhook) {
        const result = await app.handleKemyPayWebhook(await readBody(req), header(req, SIGNATURE_HEADER));
        return json(res, result.status, result.body);
      }

      // ── Thank you / order status extension ─────────────────────────────────────────────────────────────────
      if (path === ROUTES.paymentLink && req.method === 'OPTIONS') return cors(res, 204, null);
      if (path === ROUTES.paymentLink && req.method === 'GET') {
        const auth = header(req, 'authorization') ?? '';
        if (!auth.startsWith('Bearer ')) return cors(res, 401, { error: 'missing_session_token' });
        try {
          return cors(res, 200, await app.paymentLinkForExtension(auth.slice(7), url.searchParams.get('order')));
        } catch (error) {
          return cors(res, 401, { error: 'invalid_session_token' });
        }
      }

      // ── Customer payment link ──────────────────────────────────────────────────────────────────────────────
      if (req.method === 'GET' && path.startsWith(`${ROUTES.pay}/`)) {
        const [, , shop, id] = path.split('/');
        if (!app.verifyPayLink(shop, id, url.searchParams.get('sig'))) {
          return html(res, 404, messagePage('Link not valid', 'This payment link is not valid. Use the link from your order confirmation.'));
        }
        const result = await app.openPayment(shop, orderGid(id));
        if (result.type === 'redirect') return redirect(res, result.url);
        if (result.type === 'paid') return html(res, 200, messagePage('Order paid', 'Thank you: this order is already paid.'));
        return html(res, 200, messagePage('Payment not available', result.message));
      }

      return json(res, 404, { error: 'not_found' });
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'BODY_TOO_LARGE') return json(res, 413, { error: 'body_too_large' });
      logger.error('kemypay-shopify: unexpected error', { path });
      return json(res, 500, { error: 'internal_error' });
    }
  };
}

const now = () => Math.floor(Date.now() / 1000);

function header(req, name) {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function cookie(name, value, secure, maxAge = 3600) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

/** The extension runs in a sandboxed worker: its requests carry a session token, not cookies. */
function cors(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    ...SECURITY_HEADERS,
  });
  res.end(body === null ? '' : JSON.stringify(body));
}

function html(res, status, page) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    ...SECURITY_HEADERS,
  });
  res.end(page);
}

function redirect(res, location, cookies = []) {
  res.writeHead(303, { Location: location, ...(cookies.length ? { 'Set-Cookie': cookies } : {}), ...SECURITY_HEADERS });
  res.end();
}

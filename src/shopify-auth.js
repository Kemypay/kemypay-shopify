// @ts-check
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** A real shop domain: `acme-shop.myshopify.com`. Anything else is refused before any redirect or API call. */
const SHOP_PATTERN = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export function isValidShop(shop) {
  return typeof shop === 'string' && SHOP_PATTERN.test(shop);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** URL of the Shopify consent screen (authorization code grant, offline token). */
export function installUrl({ shop, apiKey, scopes, redirectUri, state }) {
  if (!isValidShop(shop)) throw new Error('Invalid shop domain.');
  const url = new URL(`https://${shop}/admin/oauth/authorize`);
  url.searchParams.set('client_id', apiKey);
  url.searchParams.set('scope', scopes);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

export function newState() {
  return randomBytes(16).toString('hex');
}

/**
 * Verifies the `hmac` Shopify adds to the OAuth callback (and to app URLs opened from the admin): HMAC-SHA256 (hex)
 * of the other query parameters, sorted, with the app secret.
 * @param {URLSearchParams} query
 */
export function verifyQueryHmac(query, apiSecret) {
  const hmac = query.get('hmac');
  if (!hmac) return false;
  const message = [...query.entries()]
    .filter(([key]) => key !== 'hmac' && key !== 'signature')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const digest = createHmac('sha256', apiSecret).update(message).digest('hex');
  return safeEqual(digest, hmac);
}

/** Verifies `X-Shopify-Hmac-Sha256` of a webhook: base64 HMAC-SHA256 of the raw body with the app secret. */
export function verifyWebhookHmac(rawBody, hmacHeader, apiSecret) {
  if (typeof hmacHeader !== 'string' || hmacHeader === '') return false;
  const digest = createHmac('sha256', apiSecret).update(rawBody).digest('base64');
  return safeEqual(digest, hmacHeader);
}

/**
 * Verifies a session token sent by a checkout or customer account UI extension (`shopify.sessionToken.get()`):
 * a JWT signed HS256 with the app secret, for this app (`aud`), not expired. Returns the shop domain (`dest`).
 * @returns {{ shop: string, claims: Record<string, any> }}
 */
export function verifySessionToken(token, { apiKey, apiSecret, now = Math.floor(Date.now() / 1000), leeway = 10 }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed session token.');
  const decode = (p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  let header;
  let claims;
  try {
    header = decode(parts[0]);
    claims = decode(parts[1]);
  } catch {
    throw new Error('Malformed session token.');
  }
  if (header?.alg !== 'HS256') throw new Error('Unexpected session token algorithm.');
  const expected = createHmac('sha256', apiSecret).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  if (!safeEqual(expected, parts[2])) throw new Error('Invalid session token signature.');
  if (claims.aud !== apiKey) throw new Error('Session token for another app.');
  if (typeof claims.exp !== 'number' || claims.exp + leeway < now) throw new Error('Expired session token.');
  if (typeof claims.nbf === 'number' && claims.nbf - leeway > now) throw new Error('Session token not valid yet.');
  let shop = String(claims.dest || '');
  if (shop.startsWith('https://')) shop = new URL(shop).hostname;
  if (!isValidShop(shop)) throw new Error('Session token for an unknown shop.');
  return { shop, claims };
}

/**
 * Exchanges the OAuth code for an offline access token.
 * @param {{ shop: string, code: string, apiKey: string, apiSecret: string, fetch?: typeof fetch }} params
 */
export async function exchangeCode({ shop, code, apiKey, apiSecret, fetch = globalThis.fetch }) {
  if (!isValidShop(shop)) throw new Error('Invalid shop domain.');
  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, code }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Shopify refused the code (HTTP ${response.status}).`);
  const body = /** @type {any} */ (await response.json());
  if (typeof body?.access_token !== 'string') throw new Error('Shopify returned no access token.');
  return { accessToken: body.access_token, scope: String(body.scope ?? '') };
}

/** Short signed value for cookies and links: `<payload>.<hmac>` (base64url). */
export function sign(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** @returns {any|null} the payload, or null when the signature or the expiry is wrong */
export function unsign(value, secret, now = Math.floor(Date.now() / 1000)) {
  const [body, mac] = String(value || '').split('.');
  if (!body || !mac) return null;
  if (!safeEqual(createHmac('sha256', secret).update(body).digest('base64url'), mac)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

// @ts-check
import { createHmac, timingSafeEqual } from 'node:crypto';
import { KemyPay, isKemyPayError, webhooks } from '@kemypay/node';
import { sameAmount } from './currency.js';
import { ShopifyAdmin, orderGid, orderNumericId } from './shopify-admin.js';
import { isValidShop, verifySessionToken } from './shopify-auth.js';

/** Name of the manual payment method the merchant creates in Shopify (Settings → Payments → Manual payment methods). */
export const DEFAULT_PAYMENT_METHOD_NAME = 'Crypto or mobile money (KemyPay)';
/** A session is reused only if the customer still has this long to pay on it. */
const REUSE_MARGIN_SECONDS = 120;
/** Crypto results where the full amount arrived. Others are tagged for the merchant (see README). */
const CRYPTO_FULLY_PAID = new Set(['paid', 'paid_over']);
/** Shopify financial statuses that still expect money. */
const AWAITING = new Set(['PENDING', 'PARTIALLY_PAID', 'AUTHORIZED']);

export const TAGS = Object.freeze({ awaiting: 'kemypay-awaiting-payment', paid: 'kemypay-paid', review: 'kemypay-review' });

const silentLogger = { info() {}, warn() {}, error() {} };

/**
 * Everything the app does with orders and payments, without HTTP: the routes in app.js only call these methods.
 */
export class KemyPayShopify {
  /**
   * @param {{
   *   store: import('./store.js').MemoryStore,
   *   appUrl: string,
   *   apiKey: string,
   *   apiSecret: string,
   *   kemypayConfig?: import('@kemypay/node').KemyPayConfig,
   *   shopifyFetch?: typeof fetch,
   *   logger?: { info: Function, warn: Function, error: Function },
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.store = options.store;
    this.appUrl = options.appUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.kemypayConfig = options.kemypayConfig ?? {};
    this.shopifyFetch = options.shopifyFetch;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  kemypay(secretKey) { return new KemyPay(secretKey, this.kemypayConfig); }

  admin(shopRecord) {
    return new ShopifyAdmin({ shop: shopRecord.shop, accessToken: shopRecord.accessToken, fetch: this.shopifyFetch });
  }

  // ── Settings ───────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Saves the KemyPay keys of a shop after checking them with KemyPay.
   * @returns {Promise<{ ok: true } | { ok: false, field: string, message: string }>}
   */
  async saveSettings(shop, input) {
    const secretKey = String(input.secretKey ?? '').trim();
    const webhookSecret = String(input.webhookSecret ?? '').trim();
    const paymentMethodName = String(input.paymentMethodName ?? '').trim() || DEFAULT_PAYMENT_METHOD_NAME;
    if (secretKey.startsWith('pk_')) {
      return { ok: false, field: 'secretKey', message: 'This is a publishable key (pk_…). Paste your SECRET key (sk_test_… or sk_live_…).' };
    }
    if (!/^sk_(test|live)_[A-Za-z0-9_-]+$/.test(secretKey)) {
      return { ok: false, field: 'secretKey', message: 'Paste your KemyPay secret key: it starts with sk_test_ or sk_live_.' };
    }
    if (webhookSecret.length < 8) {
      return { ok: false, field: 'webhookSecret', message: 'Paste the signing secret of your KemyPay webhook endpoint (Developers → Webhooks).' };
    }
    try {
      await this.kemypay(secretKey).paymentSessions.list({ limit: 1 });
    } catch (error) {
      const code = isKemyPayError(error) ? error.code : 'UNEXPECTED';
      const message = code === 'BUSINESS_NOT_VERIFIED'
        ? 'Your business is not verified by KemyPay yet: use your test key (sk_test_…) until it is.'
        : code === 'BUSINESS_ACCOUNT_REQUIRED'
          ? 'Use the API keys of a KemyPay business account.'
          : 'KemyPay did not accept this key. Copy it again from Developers → API keys.';
      return { ok: false, field: 'secretKey', message };
    }
    await this.store.saveShop(shop, {
      secretKey,
      webhookSecret,
      paymentMethodName,
      sendPaymentEmail: input.sendPaymentEmail === true,
      mode: secretKey.startsWith('sk_live_') ? 'live' : 'test',
    });
    return { ok: true };
  }

  isKemyPayGateway(names, shopRecord) {
    const wanted = (shopRecord.paymentMethodName || DEFAULT_PAYMENT_METHOD_NAME).trim().toLowerCase();
    return Array.isArray(names) && names.some((n) => String(n).trim().toLowerCase() === wanted);
  }

  // ── Payment links ──────────────────────────────────────────────────────────────────────────────────────────────
  /** A stable, signed link for an order: it opens a fresh KemyPay session whenever the previous one has expired. */
  payLink(shop, gid) {
    const id = orderNumericId(gid);
    return `${this.appUrl}/pay/${shop}/${id}?sig=${this.linkSignature(shop, id)}`;
  }

  linkSignature(shop, numericId) {
    return createHmac('sha256', this.apiSecret).update(`kemypay-pay-link|${shop}|${numericId}`).digest('base64url');
  }

  verifyPayLink(shop, numericId, sig) {
    if (!isValidShop(shop) || !/^\d{1,20}$/.test(String(numericId))) return false;
    const expected = Buffer.from(this.linkSignature(shop, numericId));
    const given = Buffer.from(String(sig ?? ''));
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  // ── Shopify webhooks ───────────────────────────────────────────────────────────────────────────────────────────
  /** orders/create: a new order paid with the KemyPay method gets its payment link (metafield, tag, e-mail). */
  async handleOrderCreated(shop, payload) {
    const shopRecord = await this.store.getShop(shop);
    if (!shopRecord?.accessToken || !shopRecord.secretKey) return { handled: false, reason: 'not_configured' };
    if (!this.isKemyPayGateway(payload?.payment_gateway_names, shopRecord)) return { handled: false, reason: 'other_gateway' };
    if (payload.financial_status && payload.financial_status !== 'pending') return { handled: false, reason: 'not_pending' };
    const gid = orderGid(payload.admin_graphql_api_id ?? payload.id);
    if (!gid) return { handled: false, reason: 'no_order_id' };
    const link = this.payLink(shop, gid);
    const existing = await this.store.getOrder(shop, gid);
    if (!existing) await this.store.saveOrder({ shop, orderGid: gid, status: 'awaiting_payment', attempts: 0, sessions: {} });
    const admin = this.admin(shopRecord);
    await admin.setPaymentUrl(gid, link);
    await admin.addTags(gid, [TAGS.awaiting]);
    if (shopRecord.sendPaymentEmail) {
      try {
        await admin.sendInvoice(gid, {
          subject: `Complete your payment for order ${payload.name ?? ''}`.trim(),
          customMessage: `Thank you for your order. Pay it with crypto from anywhere in the world, or with mobile money, on this secure page: ${link}`,
        });
      } catch (error) {
        this.logger.warn('kemypay-shopify: payment e-mail not sent', { shop, order: gid });
      }
    }
    return { handled: true, link };
  }

  /** Compliance webhooks (mandatory for public apps) and uninstall. */
  async handleComplianceOrUninstall(topic, shop, payload) {
    if (topic === 'app/uninstalled' || topic === 'shop/redact') {
      await this.store.deleteShop(shop);
      return;
    }
    if (topic === 'customers/redact') {
      const ids = (payload?.orders_to_redact ?? []).map((id) => orderGid(id)).filter(Boolean);
      await this.store.deleteOrders(shop, ids);
    }
    // customers/data_request: this app stores no personal data about customers (order ids and KemyPay session ids only).
  }

  // ── Opening a payment ──────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Opens the KemyPay hosted page for an order (reuses the open session, or creates a new one).
   * @returns {Promise<{ type: 'redirect', url: string } | { type: 'paid' } | { type: 'unavailable', message: string }>}
   */
  async openPayment(shop, gid) {
    const shopRecord = await this.store.getShop(shop);
    if (!shopRecord?.accessToken || !shopRecord.secretKey) return { type: 'unavailable', message: 'This shop has not finished setting up KemyPay.' };
    const order = await this.admin(shopRecord).getOrder(gid);
    if (!order || !this.isKemyPayGateway(order.paymentGatewayNames, shopRecord)) {
      return { type: 'unavailable', message: 'This order is not paid with KemyPay.' };
    }
    const record = (await this.store.getOrder(shop, gid)) ?? { shop, orderGid: gid, status: 'awaiting_payment', attempts: 0, sessions: {} };
    if (order.displayFinancialStatus === 'PAID' || record.status === 'paid') return { type: 'paid' };
    if (order.cancelledAt) return { type: 'unavailable', message: 'This order was cancelled.' };
    if (record.status === 'review') return { type: 'unavailable', message: 'We received a payment for this order. The shop will contact you.' };
    if (!AWAITING.has(order.displayFinancialStatus)) return { type: 'unavailable', message: 'This order does not expect a payment.' };
    const amount = order.outstanding.amount;
    const currency = order.outstanding.currency;
    if (!/^\d+(\.\d+)?$/.test(amount) || sameAmount(amount, '0') || !/^[A-Z]{3}$/.test(currency)) {
      return { type: 'unavailable', message: 'This order does not expect a payment.' };
    }

    const current = record.currentSession ? record.sessions[record.currentSession] : null;
    if (current?.url && current.expiresAt - this.now() > REUSE_MARGIN_SECONDS && sameAmount(current.amount, amount) && current.currency === currency) {
      return { type: 'redirect', url: current.url };
    }

    const attempt = (record.attempts ?? 0) + 1;
    /** @type {Record<string, unknown>} */
    const params = {
      amount,
      currency,
      reference: `shopify-${orderNumericId(gid)}-${attempt}`,
      description: `Order ${order.name}`.slice(0, 200),
      metadata: { shopify_shop: shop, shopify_order_id: orderNumericId(gid), shopify_order_name: String(order.name).slice(0, 255) },
    };
    if (/^https:\/\//.test(order.statusPageUrl ?? '') && order.statusPageUrl.length <= 500) {
      params.return_url = order.statusPageUrl;
      params.cancel_url = order.statusPageUrl;
    }
    if (order.email) params.customer_email = order.email;
    let session;
    try {
      // Never retried automatically (a POST); the reference makes a manual retry safe.
      session = await this.kemypay(shopRecord.secretKey).paymentSessions.create(/** @type {any} */ (params), { maxRetries: 0 });
    } catch (error) {
      this.logger.warn('kemypay-shopify: session not created', { shop, order: gid, code: isKemyPayError(error) ? error.code : 'UNEXPECTED' });
      return { type: 'unavailable', message: 'The payment page is not available right now. Try again in a minute.' };
    }
    const expiresAt = Math.floor(Date.parse(session.expires_at) / 1000) || this.now() + 15 * 60;
    await this.store.saveOrder({
      ...record,
      attempts: attempt,
      currentSession: session.id,
      sessions: { ...record.sessions, [session.id]: { amount, currency, url: session.url, expiresAt } },
    });
    return { type: 'redirect', url: /** @type {string} */ (session.url) };
  }

  /**
   * Called by the Thank you / order status extension with its session token.
   * @returns {Promise<{ status: 'awaiting_payment', url: string } | { status: 'paid' } | { status: 'not_applicable' }>}
   */
  async paymentLinkForExtension(sessionToken, rawOrderId) {
    const { shop } = verifySessionToken(sessionToken, { apiKey: this.apiKey, apiSecret: this.apiSecret, now: this.now() });
    const gid = orderGid(rawOrderId);
    const shopRecord = await this.store.getShop(shop);
    if (!gid || !shopRecord?.accessToken) return { status: 'not_applicable' };
    const order = await this.admin(shopRecord).getOrder(gid);
    if (!order || !this.isKemyPayGateway(order.paymentGatewayNames, shopRecord) || order.cancelledAt) return { status: 'not_applicable' };
    const record = await this.store.getOrder(shop, gid);
    if (order.displayFinancialStatus === 'PAID' || record?.status === 'paid') return { status: 'paid' };
    if (!AWAITING.has(order.displayFinancialStatus)) return { status: 'not_applicable' };
    return { status: 'awaiting_payment', url: this.payLink(shop, gid) };
  }

  // ── KemyPay webhook ────────────────────────────────────────────────────────────────────────────────────────────
  /** @returns {Promise<{ status: number, body: Record<string, unknown> }>} */
  async handleKemyPayWebhook(rawBody, signatureHeader, options = {}) {
    let unverified;
    try {
      unverified = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
    } catch {
      return { status: 400, body: { error: 'invalid_json' } };
    }
    const shop = unverified?.data?.metadata?.shopify_shop;
    if (!isValidShop(shop) || !String(unverified?.type ?? '').startsWith('payment_session.')) {
      return { status: 200, body: { received: true, ignored: true } };
    }
    const shopRecord = await this.store.getShop(shop);
    if (!shopRecord?.webhookSecret) return { status: 200, body: { received: true, ignored: true } };
    let event;
    try {
      event = webhooks.constructEvent(rawBody, signatureHeader, shopRecord.webhookSecret, undefined, options);
    } catch {
      return { status: 400, body: { error: 'invalid_signature' } };
    }
    if (!(await this.store.markEventProcessed(`kemypay:${event.id}`))) return { status: 200, body: { received: true, duplicate: true } };
    try {
      if (event.type === 'payment_session.completed') await this.applyCompleted(shopRecord, /** @type {any} */ (event).data.id);
    } catch (error) {
      await this.store.unmarkEvent(`kemypay:${event.id}`);
      this.logger.error('kemypay-shopify: webhook processing failed', { shop, eventId: event.id });
      return { status: 500, body: { error: 'processing_failed' } };
    }
    // payment_session.expired / cancelled: nothing to do, the customer's link opens a new session.
    return { status: 200, body: { received: true } };
  }

  async applyCompleted(shopRecord, sessionId) {
    const record = await this.store.getOrderBySession(sessionId);
    if (!record || record.shop !== shopRecord.shop || record.status === 'paid') return;
    // Never trust the delivery alone: read the session again with the shop's key.
    const session = await this.kemypay(shopRecord.secretKey).paymentSessions.retrieve(sessionId);
    if (session.status !== 'completed') return;
    const expected = record.sessions[sessionId];
    const payment = session.payment ?? {};
    const fullyPaid = sameAmount(session.amount, expected.amount) && session.currency === expected.currency &&
      (payment.method === 'mobile_money' || (payment.method === 'crypto' && CRYPTO_FULLY_PAID.has(payment.crypto_status ?? '')));
    const admin = this.admin(shopRecord);
    if (!fullyPaid) {
      this.logger.warn('kemypay-shopify: payment needs the merchant review', { shop: shopRecord.shop, order: record.orderGid, cryptoStatus: payment.crypto_status });
      await admin.addTags(record.orderGid, [TAGS.review]);
      await this.store.saveOrder({ ...record, status: 'review', reviewSession: sessionId });
      return;
    }
    await admin.markAsPaid(record.orderGid);
    await admin.addTags(record.orderGid, [TAGS.paid]);
    await this.store.saveOrder({ ...record, status: 'paid', paidSession: sessionId, paidAt: new Date().toISOString() });
  }
}

// @ts-check
import { isValidShop } from './shopify-auth.js';
import { VERSION } from './version.js';

/** Admin API version used by this app (also in shopify.app.toml and the extension). */
export const SHOPIFY_API_VERSION = '2026-10';

export class ShopifyAdminError extends Error {
  /** @param {string} message @param {number} status @param {unknown} [errors] */
  constructor(message, status, errors) {
    super(message);
    this.name = 'ShopifyAdminError';
    this.status = status;
    this.errors = errors;
  }
}

const ORDER_QUERY = `query KemyPayOrder($id: ID!) {
  order(id: $id) {
    id
    name
    email
    cancelledAt
    displayFinancialStatus
    paymentGatewayNames
    statusPageUrl
    totalOutstandingSet { presentmentMoney { amount currencyCode } }
  }
}`;

const MARK_AS_PAID = `mutation KemyPayMarkAsPaid($input: OrderMarkAsPaidInput!) {
  orderMarkAsPaid(input: $input) {
    order { id displayFinancialStatus }
    userErrors { field message }
  }
}`;

const TAGS_ADD = `mutation KemyPayTag($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
}`;

const METAFIELDS_SET = `mutation KemyPayMetafields($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { userErrors { field message } }
}`;

const INVOICE_SEND = `mutation KemyPayInvoice($id: ID!, $email: EmailInput) {
  orderInvoiceSend(id: $id, email: $email) { userErrors { field message } }
}`;

/** The few Admin GraphQL calls this app makes, for one shop. */
export class ShopifyAdmin {
  /** @param {{ shop: string, accessToken: string, fetch?: typeof fetch }} options */
  constructor({ shop, accessToken, fetch = globalThis.fetch }) {
    if (!isValidShop(shop)) throw new Error('Invalid shop domain.');
    this.endpoint = `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
    this.accessToken = accessToken;
    this.fetch = fetch;
  }

  async graphql(query, variables) {
    const response = await this.fetch(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': this.accessToken,
        'User-Agent': `KemyPay-Shopify/${VERSION}`,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = /** @type {any} */ (await response.json().catch(() => null));
    if (!response.ok || !body || body.errors) {
      throw new ShopifyAdminError(`Shopify Admin API error (HTTP ${response.status}).`, response.status, body?.errors);
    }
    return body.data;
  }

  /** @returns {Promise<null | { id: string, name: string, email: string|null, cancelledAt: string|null, displayFinancialStatus: string, paymentGatewayNames: string[], statusPageUrl: string, outstanding: { amount: string, currency: string } }>} */
  async getOrder(id) {
    const data = await this.graphql(ORDER_QUERY, { id });
    const order = data?.order;
    if (!order) return null;
    const money = order.totalOutstandingSet?.presentmentMoney ?? {};
    return { ...order, outstanding: { amount: String(money.amount ?? '0'), currency: String(money.currencyCode ?? '') } };
  }

  /** Marks the order paid. An order that is already paid is not an error. */
  async markAsPaid(id) {
    const data = await this.graphql(MARK_AS_PAID, { input: { id } });
    const errors = data?.orderMarkAsPaid?.userErrors ?? [];
    if (errors.length > 0) {
      const order = await this.getOrder(id);
      if (order?.displayFinancialStatus === 'PAID') return { alreadyPaid: true };
      throw new ShopifyAdminError(`Shopify did not mark the order paid: ${errors.map((e) => e.message).join('; ')}`, 200, errors);
    }
    return { alreadyPaid: false };
  }

  async addTags(id, tags) {
    const data = await this.graphql(TAGS_ADD, { id, tags });
    const errors = data?.tagsAdd?.userErrors ?? [];
    if (errors.length > 0) throw new ShopifyAdminError('Shopify did not add the tags.', 200, errors);
  }

  /** Saves the payment link on the order (`kemypay.payment_url`), for e-mail templates and your staff. */
  async setPaymentUrl(id, url) {
    const data = await this.graphql(METAFIELDS_SET, {
      metafields: [{ ownerId: id, namespace: 'kemypay', key: 'payment_url', type: 'url', value: url }],
    });
    const errors = data?.metafieldsSet?.userErrors ?? [];
    if (errors.length > 0) throw new ShopifyAdminError('Shopify did not save the payment link.', 200, errors);
  }

  /** Sends the Shopify order invoice e-mail with our payment link in the message. */
  async sendInvoice(id, { subject, customMessage }) {
    const data = await this.graphql(INVOICE_SEND, { id, email: { subject, customMessage } });
    const errors = data?.orderInvoiceSend?.userErrors ?? [];
    if (errors.length > 0) throw new ShopifyAdminError('Shopify did not send the e-mail.', 200, errors);
  }
}

/** `gid://shopify/Order/123` ⇄ `123`. */
export function orderGid(id) {
  const text = String(id ?? '');
  if (/^gid:\/\/shopify\/(Order|OrderIdentity)\/\d+$/.test(text)) return `gid://shopify/Order/${text.split('/').pop()}`;
  if (/^\d+$/.test(text)) return `gid://shopify/Order/${text}`;
  return null;
}

export function orderNumericId(gid) {
  return String(gid).split('/').pop();
}

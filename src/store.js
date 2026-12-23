// @ts-check
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * What the app keeps, per shop:
 * - shops: Shopify access token, KemyPay secret key and webhook secret, settings (encrypted at rest by FileStore);
 * - orders: the KemyPay sessions opened for each order and its payment status;
 * - processed event ids (Shopify and KemyPay webhooks delivered twice are handled once).
 * No customer data is stored. Swap it for your database by implementing the same async methods.
 */
export class MemoryStore {
  constructor() {
    /** @type {{ shops: Record<string, any>, orders: Record<string, any>, sessions: Record<string, string>, events: Record<string, number> }} */
    this.data = { shops: {}, orders: {}, sessions: {}, events: {} };
  }

  async getShop(shop) { return this.data.shops[shop] ?? null; }

  async saveShop(shop, values) {
    this.data.shops[shop] = { ...(this.data.shops[shop] ?? {}), ...values, shop };
    await this.persist();
    return this.data.shops[shop];
  }

  async deleteShop(shop) {
    delete this.data.shops[shop];
    for (const [key, order] of Object.entries(this.data.orders)) {
      if (order.shop === shop) {
        for (const id of Object.keys(order.sessions ?? {})) delete this.data.sessions[id];
        delete this.data.orders[key];
      }
    }
    await this.persist();
  }

  async getOrder(shop, orderGid) { return this.data.orders[`${shop}|${orderGid}`] ?? null; }

  async getOrderBySession(sessionId) {
    const key = this.data.sessions[sessionId];
    return key ? this.data.orders[key] ?? null : null;
  }

  async saveOrder(order) {
    const key = `${order.shop}|${order.orderGid}`;
    this.data.orders[key] = { ...order };
    for (const id of Object.keys(order.sessions ?? {})) this.data.sessions[id] = key;
    await this.persist();
  }

  async deleteOrders(shop, orderGids) {
    for (const gid of orderGids) {
      const key = `${shop}|${gid}`;
      for (const id of Object.keys(this.data.orders[key]?.sessions ?? {})) delete this.data.sessions[id];
      delete this.data.orders[key];
    }
    await this.persist();
  }

  async markEventProcessed(id) {
    if (this.data.events[id]) return false;
    this.data.events[id] = Date.now();
    await this.persist();
    return true;
  }

  async unmarkEvent(id) {
    delete this.data.events[id];
    await this.persist();
  }

  async persist() {}
}

/**
 * A JSON file encrypted with AES-256-GCM (key from KEMYPAY_SHOPIFY_STORE_KEY). Good for one instance; use your
 * database when you run several.
 */
export class FileStore extends MemoryStore {
  /** @param {string} path @param {string} secret */
  constructor(path, secret) {
    super();
    if (!secret || secret.length < 32) {
      throw new Error('KEMYPAY_SHOPIFY_STORE_KEY must be at least 32 characters (it encrypts the stored keys).');
    }
    this.path = path;
    this.key = createHash('sha256').update(secret).digest();
    if (existsSync(path)) {
      const buffer = readFileSync(path);
      const decipher = createDecipheriv('aes-256-gcm', this.key, buffer.subarray(0, 12));
      decipher.setAuthTag(buffer.subarray(12, 28));
      this.data = JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8'));
    }
  }

  async persist() {
    mkdirSync(dirname(this.path), { recursive: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(this.data), 'utf8'), cipher.final()]);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

// @ts-check
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * The same store as MemoryStore / FileStore, kept in PostgreSQL: run the app on several servers at once.
 *
 * - shops: one row per shop; the whole record (Shopify access token, KemyPay secret key and webhook secret, settings)
 *   is encrypted with AES-256-GCM (key from KEMYPAY_SHOPIFY_STORE_KEY) before it reaches the database.
 * - orders and sessions: the KemyPay sessions opened for each order and its payment status (no customer data).
 * - events: processed webhook ids; the INSERT … ON CONFLICT makes "handled once" true across all servers.
 *
 * Works behind PgBouncer in transaction mode (no session state, no named prepared statements).
 * `pool` is a `pg` Pool (or anything with the same `query` and `connect` methods).
 */
export class PgStore {
  /** Tables, created if missing (additive only, never dropped). */
  static SCHEMA = `
    CREATE TABLE IF NOT EXISTS kemypay_shopify_shops (
      shop        text PRIMARY KEY,
      data        bytea NOT NULL,
      updated_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS kemypay_shopify_orders (
      shop        text NOT NULL,
      order_gid   text NOT NULL,
      data        jsonb NOT NULL,
      updated_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (shop, order_gid)
    );
    CREATE TABLE IF NOT EXISTS kemypay_shopify_sessions (
      session_id  text PRIMARY KEY,
      shop        text NOT NULL,
      order_gid   text NOT NULL,
      FOREIGN KEY (shop, order_gid) REFERENCES kemypay_shopify_orders (shop, order_gid) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS kemypay_shopify_events (
      id            text PRIMARY KEY,
      processed_at  timestamptz NOT NULL DEFAULT now()
    );`;

  /** @param {any} pool @param {string} secret */
  constructor(pool, secret) {
    if (!secret || secret.length < 32) {
      throw new Error('KEMYPAY_SHOPIFY_STORE_KEY must be at least 32 characters (it encrypts the stored keys).');
    }
    this.pool = pool;
    this.key = createHash('sha256').update(secret).digest();
  }

  /** Creates the tables if they do not exist yet. Call once at start-up. */
  async init() {
    await this.pool.query(PgStore.SCHEMA);
  }

  /** @param {any} value @returns {Buffer} */
  encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  /** @param {Buffer} buffer */
  decrypt(buffer) {
    const decipher = createDecipheriv('aes-256-gcm', this.key, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8'));
  }

  /** Runs `work` in one transaction on one connection. */
  async transaction(work) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getShop(shop) {
    const { rows } = await this.pool.query('SELECT data FROM kemypay_shopify_shops WHERE shop = $1', [shop]);
    return rows.length > 0 ? this.decrypt(rows[0].data) : null;
  }

  async saveShop(shop, values) {
    return this.transaction(async (client) => {
      // Row lock: two servers saving the same shop at once merge their changes instead of losing one. The row is
      // created first (empty record) so that even the very first save of a new shop has a row to lock.
      await client.query(
        'INSERT INTO kemypay_shopify_shops (shop, data) VALUES ($1, $2) ON CONFLICT (shop) DO NOTHING',
        [shop, this.encrypt({})],
      );
      const { rows } = await client.query('SELECT data FROM kemypay_shopify_shops WHERE shop = $1 FOR UPDATE', [shop]);
      const merged = { ...(rows.length > 0 ? this.decrypt(rows[0].data) : {}), ...values, shop };
      await client.query(
        `INSERT INTO kemypay_shopify_shops (shop, data, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (shop) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [shop, this.encrypt(merged)],
      );
      return merged;
    });
  }

  async deleteShop(shop) {
    await this.transaction(async (client) => {
      await client.query('DELETE FROM kemypay_shopify_orders WHERE shop = $1', [shop]); // sessions: ON DELETE CASCADE
      await client.query('DELETE FROM kemypay_shopify_shops WHERE shop = $1', [shop]);
    });
  }

  async getOrder(shop, orderGid) {
    const { rows } = await this.pool.query('SELECT data FROM kemypay_shopify_orders WHERE shop = $1 AND order_gid = $2', [shop, orderGid]);
    return rows.length > 0 ? rows[0].data : null;
  }

  async getOrderBySession(sessionId) {
    const { rows } = await this.pool.query(
      `SELECT o.data FROM kemypay_shopify_sessions s
       JOIN kemypay_shopify_orders o ON o.shop = s.shop AND o.order_gid = s.order_gid
       WHERE s.session_id = $1`,
      [sessionId],
    );
    return rows.length > 0 ? rows[0].data : null;
  }

  async saveOrder(order) {
    await this.transaction(async (client) => {
      await client.query(
        `INSERT INTO kemypay_shopify_orders (shop, order_gid, data, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (shop, order_gid) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [order.shop, order.orderGid, JSON.stringify({ ...order })],
      );
      for (const id of Object.keys(order.sessions ?? {})) {
        await client.query(
          `INSERT INTO kemypay_shopify_sessions (session_id, shop, order_gid) VALUES ($1, $2, $3)
           ON CONFLICT (session_id) DO UPDATE SET shop = EXCLUDED.shop, order_gid = EXCLUDED.order_gid`,
          [id, order.shop, order.orderGid],
        );
      }
    });
  }

  async deleteOrders(shop, orderGids) {
    if (orderGids.length === 0) return;
    await this.pool.query('DELETE FROM kemypay_shopify_orders WHERE shop = $1 AND order_gid = ANY($2::text[])', [shop, orderGids]);
  }

  async markEventProcessed(id) {
    const { rows } = await this.pool.query(
      'INSERT INTO kemypay_shopify_events (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id',
      [id],
    );
    return rows.length > 0;
  }

  async unmarkEvent(id) {
    await this.pool.query('DELETE FROM kemypay_shopify_events WHERE id = $1', [id]);
  }
}

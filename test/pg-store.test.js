// The PostgreSQL store must behave exactly like the memory store. Runs against a real PostgreSQL when
// KEMYPAY_SHOPIFY_TEST_DATABASE_URL is set (CI starts one); the memory store runs the same contract every time.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/store.js';
import { PgStore } from '../src/pg-store.js';

const SECRET = 'a-store-key-of-at-least-32-characters-for-tests';
const URL = process.env.KEMYPAY_SHOPIFY_TEST_DATABASE_URL;

function contract(name, makeStore) {
  describe(name, () => {
    /** @type {any} */
    let store;
    before(async () => { store = await makeStore(); });

    it('saves, merges and deletes a shop', async () => {
      assert.equal(await store.getShop('a.myshopify.com'), null);
      await store.saveShop('a.myshopify.com', { accessToken: 'shpat_fake', mode: 'test' });
      const merged = await store.saveShop('a.myshopify.com', { mode: 'live' });
      assert.deepEqual(merged, { accessToken: 'shpat_fake', mode: 'live', shop: 'a.myshopify.com' });
      assert.deepEqual(await store.getShop('a.myshopify.com'), merged);
    });

    it('finds an order by shop and by session, and forgets it with its shop', async () => {
      const order = { shop: 'a.myshopify.com', orderGid: 'gid://shopify/Order/1', status: 'pending', sessions: { ps_1: { url: 'u' } } };
      await store.saveOrder(order);
      await store.saveOrder({ ...order, status: 'paid', sessions: { ps_1: { url: 'u' }, ps_2: { url: 'v' } } });
      assert.equal((await store.getOrder('a.myshopify.com', 'gid://shopify/Order/1')).status, 'paid');
      assert.equal((await store.getOrderBySession('ps_2')).orderGid, 'gid://shopify/Order/1');
      assert.equal(await store.getOrderBySession('ps_unknown'), null);
      await store.deleteShop('a.myshopify.com');
      assert.equal(await store.getShop('a.myshopify.com'), null);
      assert.equal(await store.getOrder('a.myshopify.com', 'gid://shopify/Order/1'), null);
      assert.equal(await store.getOrderBySession('ps_1'), null);
    });

    it('deletes chosen orders only', async () => {
      await store.saveOrder({ shop: 'b.myshopify.com', orderGid: 'g1', sessions: { s1: {} } });
      await store.saveOrder({ shop: 'b.myshopify.com', orderGid: 'g2', sessions: {} });
      await store.deleteOrders('b.myshopify.com', ['g1']);
      assert.equal(await store.getOrder('b.myshopify.com', 'g1'), null);
      assert.equal(await store.getOrderBySession('s1'), null);
      assert.notEqual(await store.getOrder('b.myshopify.com', 'g2'), null);
    });

    it('handles an event once, and again after unmark', async () => {
      const id = `evt_${Date.now()}_${Math.random()}`;
      assert.equal(await store.markEventProcessed(id), true);
      assert.equal(await store.markEventProcessed(id), false);
      await store.unmarkEvent(id);
      assert.equal(await store.markEventProcessed(id), true);
    });
  });
}

contract('MemoryStore (reference)', async () => new MemoryStore());

describe('PgStore', { skip: URL ? false : 'set KEMYPAY_SHOPIFY_TEST_DATABASE_URL to run it on a real PostgreSQL' }, () => {
  /** @type {any} */
  let pool;
  before(async () => {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: URL, max: 5 });
    await pool.query('DROP TABLE IF EXISTS kemypay_shopify_sessions, kemypay_shopify_orders, kemypay_shopify_shops, kemypay_shopify_events');
  });
  after(async () => { await pool?.end(); });

  contract('PgStore contract', async () => {
    const store = new PgStore(pool, SECRET);
    await store.init();
    await store.init(); // twice: the schema is idempotent
    return store;
  });

  it('never stores keys or tokens in clear', async () => {
    const store = new PgStore(pool, SECRET);
    await store.saveShop('c.myshopify.com', { accessToken: 'shpat_visible_marker', secretKey: 'sk_test_fake_visible_marker' });
    const { rows } = await pool.query("SELECT encode(data, 'escape') AS raw FROM kemypay_shopify_shops WHERE shop = 'c.myshopify.com'");
    assert.ok(!rows[0].raw.includes('visible_marker'));
    assert.equal((await store.getShop('c.myshopify.com')).secretKey, 'sk_test_fake_visible_marker');
    await assert.rejects(new PgStore(pool, 'another-key-of-at-least-32-characters-long').getShop('c.myshopify.com'));
  });

  it('handles an event once even when two servers race', async () => {
    const a = new PgStore(pool, SECRET);
    const b = new PgStore(pool, SECRET);
    const id = `evt_race_${Date.now()}`;
    const results = await Promise.all([a.markEventProcessed(id), b.markEventProcessed(id), a.markEventProcessed(id), b.markEventProcessed(id)]);
    assert.equal(results.filter(Boolean).length, 1);
  });

  it('keeps both changes when two servers save the same shop at once', async () => {
    const a = new PgStore(pool, SECRET);
    const b = new PgStore(pool, SECRET);
    await Promise.all([a.saveShop('d.myshopify.com', { one: 1 }), b.saveShop('d.myshopify.com', { two: 2 })]);
    const shop = await a.getShop('d.myshopify.com');
    assert.equal(shop.one, 1);
    assert.equal(shop.two, 2);
  });

  it('refuses a short store key', () => {
    assert.throws(() => new PgStore(pool, 'short'), /32 characters/);
  });
});

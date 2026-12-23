#!/usr/bin/env node
// @ts-check
/**
 * Runs the KemyPay app for Shopify.
 *
 *   SHOPIFY_API_KEY, SHOPIFY_API_SECRET   client id and secret of your app (Partner Dashboard / Dev Dashboard)
 *   APP_URL                               public https URL of this server (also in shopify.app.toml)
 *   KEMYPAY_SHOPIFY_STORE_KEY             32+ random characters: encrypts the stored keys and tokens
 *   KEMYPAY_SHOPIFY_DATABASE_URL          PostgreSQL URL (postgres://user:password@host:port/db): run on several servers
 *   KEMYPAY_SHOPIFY_DATABASE_CA           PEM of the database CA (TLS verified); without a database URL, a file is used:
 *   KEMYPAY_SHOPIFY_STORE_PATH            default ./data/kemypay-shopify.json.enc (one server only)
 *   PORT                                  default 8080
 */
import { createServer } from 'node:http';
import { createRequestHandler } from './app.js';
import { KemyPayShopify } from './payments.js';
import { FileStore } from './store.js';
import { PgStore } from './pg-store.js';

const env = process.env;
const missing = ['SHOPIFY_API_KEY', 'SHOPIFY_API_SECRET', 'APP_URL', 'KEMYPAY_SHOPIFY_STORE_KEY'].filter((n) => !env[n]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}
const logger = {
  info: (m, c) => console.log(m, c ?? ''),
  warn: (m, c) => console.warn(m, c ?? ''),
  error: (m, c) => console.error(m, c ?? ''),
};
/** PostgreSQL when a database URL is set (several servers), else the encrypted file (one server). */
async function openStore() {
  if (!env.KEMYPAY_SHOPIFY_DATABASE_URL) {
    return new FileStore(env.KEMYPAY_SHOPIFY_STORE_PATH || './data/kemypay-shopify.json.enc', env.KEMYPAY_SHOPIFY_STORE_KEY || '');
  }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionString: env.KEMYPAY_SHOPIFY_DATABASE_URL,
    ssl: env.KEMYPAY_SHOPIFY_DATABASE_CA ? { ca: env.KEMYPAY_SHOPIFY_DATABASE_CA, rejectUnauthorized: true } : undefined,
    max: 5,
  });
  pool.on('error', (error) => logger.error('Database connection error', { message: error.message }));
  const store = new PgStore(pool, env.KEMYPAY_SHOPIFY_STORE_KEY || '');
  await store.init();
  return store;
}

const app = new KemyPayShopify({
  store: await openStore(),
  appUrl: env.APP_URL || '',
  apiKey: env.SHOPIFY_API_KEY || '',
  apiSecret: env.SHOPIFY_API_SECRET || '',
  logger,
});
const port = Number(env.PORT || 8080);
createServer(createRequestHandler({ app, logger })).listen(port, () => console.log(`KemyPay for Shopify listening on :${port}`));

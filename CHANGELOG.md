# Changelog

## 0.2.0 — 2026-12-23

- PostgreSQL store (`KEMYPAY_SHOPIFY_DATABASE_URL`): run the app on several servers at once. Shop records (Shopify
  token, KemyPay keys) are encrypted before they reach the database; webhooks are handled once across all servers.
- Docker image of the server (`ghcr.io/kemypay/kemypay-shopify`), health check on `/healthz`.
- Official KemyPay app: client id and `https://shopify.kemypay.com` in `shopify.app.toml`.

## 0.1.0 — 2026-12-23

First version of the official KemyPay app for Shopify.

- Works with a manual payment method at checkout: each order paid with it gets a stable, signed KemyPay payment link.
- The link is shown on the Thank you page and the order status page (UI extension, API 2026-10, English and French),
  saved on the order (metafield `kemypay.payment_url`) and, as an option, sent by e-mail.
- Each click opens the KemyPay hosted page (crypto first, then mobile money) for the amount still owed, reusing the
  open session or opening a new one after expiry.
- KemyPay webhooks verified with the shop's own signing secret, session read again, then `orderMarkAsPaid`; under-paid
  or late crypto is tagged `kemypay-review` and never marked paid.
- OAuth install, Shopify webhooks (including the mandatory privacy webhooks) verified by HMAC, keys stored encrypted.
- Example order runnable without any account, 25 tests without network.

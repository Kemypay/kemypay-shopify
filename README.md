# KemyPay for Shopify

**Get paid in crypto by customers anywhere in the world, and by mobile money where that is how they pay.**

The official [KemyPay](https://kemypay.com) app for Shopify. Your customers choose **"Crypto or mobile money
(KemyPay)"** at checkout, then pay on the KemyPay hosted page from a secure link shown on the **Thank you page**, the
**order status page** and, if you want, **by e-mail**. The order is marked paid in Shopify only from a **signed
KemyPay webhook**.

<p align="center"><img src="https://raw.githubusercontent.com/Kemypay/kemypay-shopify/main/docs/screenshots/hosted-page-choice.png" alt="KemyPay hosted page: the customer chooses crypto or mobile money" width="720"></p>
<p align="center"><sub>One payment, two ways to pay: crypto from anywhere, or mobile money. Hosted by KemyPay, in 38 languages.</sub></p>

> **How it fits Shopify.** Payment methods inside Shopify checkout are reserved to approved Shopify Payments
> Partners. This app works with what every store can use today: a **manual payment method** at checkout, then the
> KemyPay payment link right after the order. Nothing in Shopify checkout is bypassed or modified.

---

## Contents

- [What you can collect](#what-you-can-collect)
- [Install](#install)
- [Quick start](#quick-start)
- [The example](#the-example)
- [Thank you and order status pages](#thank-you-and-order-status-pages)
- [Webhooks](#webhooks)
- [Errors](#errors)
- [Test mode](#test-mode)
- [Going live](#going-live)
- [Links](#links)

## What you can collect

**Crypto, from customers anywhere in the world.** USDT, USDC, BTC, ETH, SOL, TRX, TON, BNB, POL, LTC and DOGE on
Bitcoin, Tron, Ethereum, Base, Solana, Polygon, BNB Chain, Arbitrum, Optimism, TON, Litecoin and Dogecoin (amounts of
at least 1 USD, in currencies with a daily exchange rate).

**Mobile money, where that is how your customers pay.** 12 countries, 24 operators: Benin (MTN, Moov), Cameroon
(MTN, Orange), Congo-Brazzaville (MTN, Airtel), Côte d'Ivoire (MTN, Orange), DR Congo (Vodacom M-Pesa, Airtel,
Orange), Gabon (Airtel, Moov), Kenya (M-Pesa), Rwanda (MTN, Airtel), Senegal (Orange, Free), Sierra Leone (Orange),
Uganda (MTN, Airtel), Zambia (MTN, Airtel, Zamtel). Live list: `GET /v1/mobile-money/countries`.

## Install

```bash
git clone https://github.com/Kemypay/kemypay-shopify.git && cd kemypay-shopify && npm install
```

Node.js 20 or later; one dependency, [`@kemypay/node`](https://www.npmjs.com/package/@kemypay/node). The checkout
extension is deployed with the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli).

## Quick start

1. Create the app in your Shopify Partner / Dev Dashboard, put its client id and your public URL in
   `shopify.app.toml` and `extensions/kemypay-payment-link/src/config.js`, then `shopify app deploy`.
2. Run the backend:
   ```bash
   SHOPIFY_API_KEY=… SHOPIFY_API_SECRET=… APP_URL=https://kemypay-shopify.example.com \
   KEMYPAY_SHOPIFY_STORE_KEY="$(openssl rand -hex 32)" npm start
   ```
   Keys and tokens are stored encrypted in a local file (one server). To run several servers, add
   `KEMYPAY_SHOPIFY_DATABASE_URL=postgres://…` (and `KEMYPAY_SHOPIFY_DATABASE_CA` with the PEM of your database CA):
   the app creates its tables on start. A Docker image is published as `ghcr.io/kemypay/kemypay-shopify`.
3. In Shopify: **Settings → Payments → Manual payment methods → Create custom payment method**, named
   `Crypto or mobile money (KemyPay)`.
4. Install the app on the store; on its settings page paste your KemyPay **secret key** (`sk_test_…`) and the
   **signing secret** of a KemyPay webhook endpoint pointing to `https://<APP_URL>/webhooks/kemypay`.

For each order, the app opens a KemyPay session like this (`src/payments.js`):

```js
const session = await kemypay.paymentSessions.create({
  amount: order.outstanding.amount,   // "49.00": always a string, what the customer still owes
  currency: order.outstanding.currency,
  reference: `shopify-${orderId}-${attempt}`,   // idempotent
  return_url: order.statusPageUrl,
}, { maxRetries: 0 });                 // a POST is never retried automatically
// → 303 to session.url, the KemyPay hosted page (crypto first, then mobile money)
```

<p align="center"><img src="https://raw.githubusercontent.com/Kemypay/kemypay-shopify/main/docs/screenshots/app-settings.png" alt="Settings page of the KemyPay app: secret key, webhook signing secret, payment method name, e-mail option" width="820"></p>
<p align="center"><sub>The app's settings page. Keys are checked with KemyPay, stored encrypted and never shown again.</sub></p>

## The example

`examples/simulate-order.js` plays a whole order with the real app and local stand-ins for the Shopify Admin API and
the KemyPay API: no store, no key, no network.

```bash
npm run example
```

```
1. Merchant connects KemyPay (test key) in the app settings
   { ok: true }
2-3. Customer places order #1042 (49.00 USD) with "Crypto or mobile money (KemyPay)"; Shopify sends orders/create
   → payment link saved on the order and e-mailed: https://kemypay-shopify.example.com/pay/acme-shop.myshopify.com/1042?sig=…
4. Customer clicks "Pay with crypto or mobile money" → KemyPay hosted page (crypto first, then mobile money)
   → 303 https://kemypay.com/pay/session/a194bee9-…?t=demo
5. Customer pays 49 USDT; KemyPay sends payment_session.completed (twice, on purpose)
   → Shopify order #1042: PAID (orderMarkAsPaid called 1 time)
```

<p align="center"><img src="https://raw.githubusercontent.com/Kemypay/kemypay-shopify/main/docs/screenshots/flow.png" alt="Sequence: customer, Shopify, KemyPay app, KemyPay" width="900"></p>

What the customer sees after clicking the payment link:

| Crypto (worldwide) | Mobile money |
|---|---|
| <img src="https://raw.githubusercontent.com/Kemypay/kemypay-shopify/main/docs/screenshots/hosted-page-crypto.png" alt="Crypto payment on the KemyPay hosted page: amount, network, QR code and address" width="440"> | <img src="https://raw.githubusercontent.com/Kemypay/kemypay-shopify/main/docs/screenshots/hosted-page-mobile-money.png" alt="Mobile money payment on the KemyPay hosted page: country, operator and number" width="440"> |

## Thank you and order status pages

`extensions/kemypay-payment-link` is a UI extension (API `2026-10`, Preact and Polaris web components) on two targets:
`purchase.thank-you.block.render` and `customer-account.order-status.block.render`. It asks the backend, with a
Shopify **session token**, for the link of the order and shows one button: **"Pay with crypto or mobile money"**
(English and French included). It shows nothing for orders paid another way, and "Payment received" once paid. It
needs **network access** enabled for the app. Place the block with the checkout and accounts editor.

The link itself is **stable and signed** (`/pay/<shop>/<order>?sig=…`, HMAC with the app secret): it works from the
Thank you page, the order status page and the e-mail, at any time. Each click reuses the open KemyPay session or opens
a new one when the previous one has expired (sessions last 15 minutes), always for the amount still owed.

**E-mail (optional).** With the option on, the app sends Shopify's order invoice e-mail (`orderInvoiceSend`) with the
link in the message. The link is also saved on the order as the metafield `kemypay.payment_url`, for your own
notification templates and your staff.

## Webhooks

| From | Route | Verified with |
|---|---|---|
| Shopify (`orders/create`, `app/uninstalled`, `customers/data_request`, `customers/redact`, `shop/redact`) | `POST /webhooks/shopify` | `X-Shopify-Hmac-Sha256` (app secret) |
| KemyPay (`payment_session.*`) | `POST /webhooks/kemypay` | `X-KemyPay-Signature` with the shop's own signing secret (HMAC-SHA256, 5 minute window) |

On `payment_session.completed` the app **reads the session again** with the shop's key, then:

| KemyPay | Shopify |
|---|---|
| mobile money, or crypto `paid` / `paid_over`, same amount and currency | `orderMarkAsPaid` + tag `kemypay-paid` |
| crypto `wrong_amount` (under-paid) or `paid_late`, or amount differs | tag `kemypay-review`, not marked paid: decide in KemyPay |

Every event is handled once (Shopify event id, KemyPay event `id`); if Shopify cannot be reached the webhook answers
`500` and KemyPay delivers it again. Test with `POST /v1/webhooks/{code}/test-event`.

## Errors

- KemyPay errors come from `@kemypay/node`: typed, with `code`, `message`, `details`, `status`, `requestId`, never
  the key. The customer sees "The payment page is not available right now. Try again in a minute."; the log keeps
  the code.
- Settings: a publishable key (`pk_…`) or a key KemyPay refuses is rejected with a clear message.
- Requests that are not signed (Shopify HMAC, OAuth `hmac` and `state`, session token, KemyPay signature, payment
  link signature) are refused before anything is read or written.

## Test mode

Use a development store and your `sk_test_…` key: no real money moves. Crypto runs on public test networks (Tron
Nile, Base Sepolia, Solana Devnet…); mobile money is simulated by the last 3 digits of the phone number (`789` paid,
`129` pending then paid, `049` failed). See [Test your integration](https://docs.kemypay.com/guides/checkout/testing).

```bash
npm test   # 25 tests: OAuth, webhooks, payment links, marking paid, extension helper — no network
```

## Going live

- [ ] Your business is verified by KemyPay; live key (`sk_live_…`) and a live webhook endpoint in the settings.
- [ ] The manual payment method name matches the one in the settings, letter for letter.
- [ ] The block is placed on the Thank you and order status pages; network access is approved for the app.
- [ ] One real small order paid in crypto and one in mobile money.
- [ ] Someone watches orders tagged `kemypay-review`.

## Links

- Documentation: [docs.kemypay.com](https://docs.kemypay.com) — [Accept a payment](https://docs.kemypay.com/guides/checkout/accept-a-payment)
- Source: [github.com/Kemypay/kemypay-shopify](https://github.com/Kemypay/kemypay-shopify)
- Support: [hi@kemypay.com](mailto:hi@kemypay.com)
- Changelog: [CHANGELOG.md](CHANGELOG.md) — License: MIT, © 2026 Kemite Group, LLC

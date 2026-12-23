// @ts-check
/** The few HTML pages of the app: settings (merchant) and the messages a customer may see on a payment link. */

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

const STYLE = `
*{box-sizing:border-box}body{margin:0;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif;background:#f6f7f9;color:#0f172a}
.wrap{max-width:720px;margin:0 auto;padding:48px 24px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;margin-bottom:28px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:28px;box-shadow:0 1px 2px rgba(15,23,42,.04)}
h1{font-size:22px;margin:0 0 6px}p.lead{margin:0 0 24px;color:#475569}
label{display:block;font-weight:600;margin:18px 0 6px}small{display:block;color:#64748b;margin-top:6px}
input[type=text],input[type=password]{width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font:inherit}
input:focus{outline:2px solid #6366f1;outline-offset:1px;border-color:#6366f1}
.check{display:flex;gap:10px;align-items:flex-start;margin-top:18px}.check label{margin:0;font-weight:500}
button,.button{display:inline-block;margin-top:24px;background:#0f172a;color:#fff;border:0;border-radius:10px;padding:12px 18px;font:600 15px/1 inherit;cursor:pointer;text-decoration:none}
.note{margin-top:20px;padding:14px 16px;border-radius:12px;background:#f1f5f9;color:#334155;font-size:14px}
.ok{background:#ecfdf5;color:#065f46}.err{background:#fef2f2;color:#991b1b}
code{background:#f1f5f9;border-radius:6px;padding:2px 6px;font-size:13px}
ol{padding-left:20px;color:#334155}li{margin:6px 0}`;

function layout(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><div class="wrap"><div class="brand"><svg width="28" height="28" viewBox="0 0 128 128" aria-hidden="true"><rect width="128" height="128" rx="28" fill="#0f172a"/><path d="M30 64h52M62 42l22 22-22 22" fill="none" stroke="#5eead4" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/><path d="M98 38v52" stroke="#5eead4" stroke-width="12" stroke-linecap="round"/></svg>KemyPay</div>${body}</div></body></html>`;
}

/**
 * @param {{ shop: string, csrf: string, webhookUrl: string, settings: any, message?: { ok: boolean, text: string }, field?: string }} p
 */
export function settingsPage(p) {
  const s = p.settings ?? {};
  const msg = p.message ? `<div class="note ${p.message.ok ? 'ok' : 'err'}" role="status">${escapeHtml(p.message.text)}</div>` : '';
  return layout('KemyPay settings', `<div class="card">
<h1>Get paid in crypto and mobile money</h1>
<p class="lead">Connect <strong>${escapeHtml(p.shop)}</strong> to your KemyPay business account. Customers who choose
the KemyPay payment method at checkout get a secure link to pay with crypto from anywhere in the world, or with mobile money.</p>
${msg}
<form method="post" action="/settings" autocomplete="off">
<input type="hidden" name="csrf" value="${escapeHtml(p.csrf)}">
<label for="secretKey">KemyPay secret key</label>
<input id="secretKey" name="secretKey" type="password" placeholder="${s.secretKey ? 'Saved — paste a new key to replace it' : 'sk_test_… or sk_live_…'}">
<small>KemyPay → Developers → API keys. Stored encrypted, never shown again.</small>
<label for="webhookSecret">Webhook signing secret</label>
<input id="webhookSecret" name="webhookSecret" type="password" placeholder="${s.webhookSecret ? 'Saved — paste a new secret to replace it' : 'Signing secret of your endpoint'}">
<small>Create an endpoint in KemyPay → Developers → Webhooks with this URL: <code>${escapeHtml(p.webhookUrl)}</code>, events <code>payment_session.*</code>.</small>
<label for="paymentMethodName">Name of your manual payment method in Shopify</label>
<input id="paymentMethodName" name="paymentMethodName" type="text" value="${escapeHtml(s.paymentMethodName ?? 'Crypto or mobile money (KemyPay)')}">
<small>Shopify → Settings → Payments → Manual payment methods → Create custom payment method. Same name, letter for letter.</small>
<div class="check"><input id="sendPaymentEmail" name="sendPaymentEmail" type="checkbox" value="1" ${s.sendPaymentEmail ? 'checked' : ''}>
<label for="sendPaymentEmail">Also e-mail the payment link to the customer when the order is placed</label></div>
<button type="submit">Save</button>
</form></div>`);
}

export function messagePage(title, text, link) {
  const button = link ? `<a class="button" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>` : '';
  return layout(title, `<div class="card"><h1>${escapeHtml(title)}</h1><p class="lead">${escapeHtml(text)}</p>${button}</div>`);
}

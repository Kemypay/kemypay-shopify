/**
 * Asks the app backend for the payment link of an order. Pure function (no Shopify globals): the two extension
 * targets pass their own `getToken` and `fetch`, and the tests pass fakes.
 *
 * @param {{ appUrl: string, orderId: string|undefined|null, getToken: () => Promise<string>, fetch: typeof fetch }} p
 * @returns {Promise<{ status: 'awaiting_payment', url: string } | { status: 'paid' } | { status: 'hidden' }>}
 */
export async function fetchPaymentLink({ appUrl, orderId, getToken, fetch }) {
  if (!orderId) return { status: 'hidden' };
  try {
    const token = await getToken();
    const response = await fetch(`${appUrl.replace(/\/+$/, '')}/api/payment-link?order=${encodeURIComponent(orderId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return { status: 'hidden' };
    const body = await response.json();
    if (body?.status === 'awaiting_payment' && typeof body.url === 'string' && body.url.startsWith(appUrl.replace(/\/+$/, '') + '/pay/')) {
      return { status: 'awaiting_payment', url: body.url };
    }
    if (body?.status === 'paid') return { status: 'paid' };
    return { status: 'hidden' };
  } catch {
    // Never break the Thank you page: without an answer, the block simply does not show.
    return { status: 'hidden' };
  }
}

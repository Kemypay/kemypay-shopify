import { useEffect, useState } from 'preact/hooks';
import { APP_URL } from './config.js';
import { fetchPaymentLink } from './payment-link.js';

/** The block shared by both targets: a short explanation and one clear button. */
export function PaymentBlock({ orderId }) {
  const [state, setState] = useState({ status: 'loading' });
  useEffect(() => {
    fetchPaymentLink({ appUrl: APP_URL, orderId, getToken: () => shopify.sessionToken.get(), fetch }).then(setState);
  }, [orderId]);

  const t = (key) => shopify.i18n.translate(key);
  if (state.status === 'paid') {
    return <s-banner tone="success" heading={t('paidHeading')}>{t('paidBody')}</s-banner>;
  }
  if (state.status !== 'awaiting_payment') return null;
  return (
    <s-section heading={t('heading')}>
      <s-stack gap="base">
        <s-text>{t('body')}</s-text>
        <s-button variant="primary" href={state.url} target="_blank">{t('button')}</s-button>
        <s-text color="subdued">{t('footnote')}</s-text>
      </s-stack>
    </s-section>
  );
}

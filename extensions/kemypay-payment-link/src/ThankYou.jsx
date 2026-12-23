import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { PaymentBlock } from './PaymentBlock.jsx';

// Thank you page: the order id comes from the order confirmation (gid://shopify/OrderIdentity/…).
export default async () => {
  render(<PaymentBlock orderId={shopify.orderConfirmation?.value?.order?.id} />, document.body);
};

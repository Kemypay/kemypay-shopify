import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { PaymentBlock } from './PaymentBlock.jsx';

// Order status page (customer accounts): the order may not be loaded yet, so check it is defined.
export default async () => {
  render(<PaymentBlock orderId={shopify.order?.value?.id} />, document.body);
};

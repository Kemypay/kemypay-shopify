import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

it('the example checkout runs end to end and marks the Shopify order paid once', () => {
  const out = execFileSync(process.execPath, [join(root, 'examples', 'simulate-order.js')], { encoding: 'utf8' });
  assert.match(out, /PAID \(orderMarkAsPaid called 1 time\)/);
  assert.match(out, /https:\/\/kemypay\.com\/pay\/session\//);
});

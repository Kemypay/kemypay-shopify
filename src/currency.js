// @ts-check
/**
 * Wix sends amounts in the smallest unit of the currency ("1000" = 10.00 USD); KemyPay takes a decimal string in the
 * unit of the currency ("10.00"). These helpers convert both ways with integers only: never a float.
 */

/** Currencies with no minor unit (ISO 4217 exponent 0). */
const ZERO_DECIMALS = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
/** Currencies with three decimals (ISO 4217 exponent 3). */
const THREE_DECIMALS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

/** Number of decimals of an ISO 4217 currency (2 unless listed above). */
export function currencyExponent(currency) {
  const code = String(currency || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new TypeError(`Invalid currency code: ${JSON.stringify(currency)}`);
  if (ZERO_DECIMALS.has(code)) return 0;
  if (THREE_DECIMALS.has(code)) return 3;
  return 2;
}

/**
 * "1000" + "USD" → "10.00"; "5000" + "XAF" → "5000".
 * @param {string|number|bigint} minor amount in minor units (a whole number, as Wix sends it)
 * @param {string} currency
 */
export function minorToDecimal(minor, currency) {
  if (typeof minor === 'number' && !Number.isSafeInteger(minor)) {
    throw new TypeError('The amount in minor units must be a whole number.');
  }
  const text = String(minor).trim();
  if (!/^\d{1,18}$/.test(text)) throw new TypeError(`Invalid amount in minor units: ${JSON.stringify(minor)}`);
  const exponent = currencyExponent(currency);
  const digits = text.replace(/^0+(?=\d)/, '');
  if (exponent === 0) return digits;
  const padded = digits.padStart(exponent + 1, '0');
  return `${padded.slice(0, -exponent)}.${padded.slice(-exponent)}`;
}

/** "10.00" + "USD" → "1000" (for amounts Wix expects in minor units). */
export function decimalToMinor(amount, currency) {
  if (typeof amount !== 'string') throw new TypeError('Amounts are decimal strings, never numbers.');
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) throw new TypeError(`Invalid decimal amount: ${JSON.stringify(amount)}`);
  const exponent = currencyExponent(currency);
  const fraction = (match[2] || '').replace(/0+$/, '');
  if (fraction.length > exponent) throw new RangeError(`${amount} has more decimals than ${currency} allows.`);
  const minor = match[1] + fraction.padEnd(exponent, '0');
  return minor.replace(/^0+(?=\d)/, '');
}

/** Whether two decimal strings are the same amount ("10.00" and "10" are). */
export function sameAmount(a, b) {
  const norm = (/** @type {unknown} */ v) => {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(String(v ?? '').trim());
    if (!m) return null;
    const int = m[1].replace(/^0+(?=\d)/, '');
    const frac = (m[2] || '').replace(/0+$/, '');
    return frac ? `${int}.${frac}` : int;
  };
  const x = norm(a);
  return x !== null && x === norm(b);
}

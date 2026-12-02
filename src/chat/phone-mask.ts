import { toAsciiDigits } from '../common/text.js';

/**
 * Contact-leakage filter for chat (the platform keeps communication
 * in-app): any run of 7+ digits, Arabic or Western, with up to two
 * separators between digits, is replaced. Linear-time pattern (bounded
 * quantifiers, no nesting): no ReDoS on long inputs.
 */
const PHONE_LIKE = /\+?\d(?:[\s.\-()_/]{0,2}\d){6,}/g;

export function maskPhoneNumbers(raw: string): { text: string; masked: boolean } {
  // Same length as the input (one ASCII digit per Arabic digit), so indexes line up.
  const normalized = toAsciiDigits(raw);
  let masked = false;
  let out = '';
  let last = 0;
  for (const m of normalized.matchAll(PHONE_LIKE)) {
    masked = true;
    out += raw.slice(last, m.index) + '••••••••';
    last = m.index + m[0].length;
  }
  return { text: masked ? out + raw.slice(last) : raw, masked };
}

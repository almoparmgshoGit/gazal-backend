import { z } from 'zod';

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/** Arabic-Indic and Persian digits to ASCII. */
export function toAsciiDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹]/g, (d) => {
    const i = ARABIC_DIGITS.indexOf(d);
    return String(i >= 0 ? i : PERSIAN_DIGITS.indexOf(d));
  });
}

/**
 * Free text from users: NFC-normalised, control characters removed (keeps
 * newlines and tabs only where allowed). This stops CRLF/log injection and
 * invisible bidi tricks; HTML is not "sanitized" here because the API only
 * returns JSON and clients render text, not markup.
 */
export function cleanText(input: string, { multiline = false } = {}): string {
  const normalized = input.normalize('NFC');
  // C0/C1 controls, DEL, bidi overrides/isolates, zero-width joiner abuse in the format range.
  /* oxlint-disable no-control-regex -- stripping control characters is the point */
  const stripped = multiline
    ? normalized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
    : normalized.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ');
  /* oxlint-enable no-control-regex */
  return stripped.trim();
}

/** A single-line display string between min and max characters, cleaned. */
export const textField = (min: number, max: number) =>
  z
    .string()
    .max(max * 4) // cheap upper bound before normalisation work
    .transform((v) => cleanText(v))
    .pipe(z.string().min(min).max(max));

/** Multi-line text (notes, bios, chat). */
export const longTextField = (min: number, max: number) =>
  z
    .string()
    .max(max * 4)
    .transform((v) => cleanText(v, { multiline: true }))
    .pipe(z.string().min(min).max(max));

/** Escapes LIKE wildcards so user search text matches literally. */
export const escapeLike = (input: string) => input.replace(/[\\%_]/g, (c) => `\\${c}`);

import { z } from 'zod';
import { toAsciiDigits } from './text.js';

/**
 * Saudi mobile numbers in every common spelling (05XXXXXXXX, 5XXXXXXXX,
 * +9665XXXXXXXX, 009665XXXXXXXX, Arabic digits, spaces, dashes) to E.164
 * (+9665XXXXXXXX). Anything else is rejected.
 */
export function normalizeSaudiPhone(raw: string): string | null {
  const digits = toAsciiDigits(raw).replace(/[\s\-()]/g, '');
  if (digits.length > 20) return null;
  const m = /^(?:\+966|00966|966|0)?(5\d{8})$/.exec(digits);
  return m ? `+966${m[1]}` : null;
}

export const phoneSchema = z
  .string()
  .max(32)
  .transform((v, ctx) => {
    const phone = normalizeSaudiPhone(v);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'must be a Saudi mobile number' });
      return z.NEVER;
    }
    return phone;
  });

/** +966 55 ••• 931 — what other parties may see. */
export function maskPhone(phone: string): string {
  const m = /^\+966(\d{2})\d{4}(\d{3})$/.exec(phone);
  return m ? `+966 ${m[1]} ••• ${m[2]}` : '•••';
}

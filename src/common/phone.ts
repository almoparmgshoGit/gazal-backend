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

/**
 * Any mobile number to E.164. Saudi numbers keep their local spellings
 * (05…, 5…) and must be mobiles (+9665…); other countries must be written
 * with their code (+971… or 00971…). Which countries may sign in is decided
 * by the dashboard (LocationsService), not here.
 */
export function normalizePhone(raw: string): string | null {
  const saudi = normalizeSaudiPhone(raw);
  if (saudi) return saudi;
  const digits = toAsciiDigits(raw).replace(/[\s\-()]/g, '');
  if (digits.length > 20) return null;
  const m = /^(?:\+|00)([1-9]\d{7,14})$/.exec(digits);
  if (!m) return null;
  if (m[1].startsWith('966')) return null; // a Saudi number that isn't a mobile
  return `+${m[1]}`;
}

export const phoneSchema = z
  .string()
  .max(32)
  .transform((v, ctx) => {
    const phone = normalizePhone(v);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'must be a mobile number with its country code' });
      return z.NEVER;
    }
    return phone;
  });

/** +966 55 ••• 931 — what other parties may see. */
export function maskPhone(phone: string): string {
  const m = /^\+966(\d{2})\d{4}(\d{3})$/.exec(phone);
  if (m) return `+966 ${m[1]} ••• ${m[2]}`;
  const g = /^(\+\d{3})\d+(\d{3})$/.exec(phone);
  return g ? `${g[1]} ••• ${g[2]}` : '•••';
}

import { z } from 'zod';

export const TIMEZONE = 'Asia/Riyadh';

const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's date in Riyadh, `YYYY-MM-DD`. */
export const todayInRiyadh = (now = new Date()) => ymd.format(now);

/** Adds days to a `YYYY-MM-DD` date (calendar arithmetic, no timezone involved). */
export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday, for a `YYYY-MM-DD` date. */
export const dayOfWeek = (dateStr: string) => new Date(`${dateStr}T00:00:00Z`).getUTCDay();

export const dateSchema = z.iso.date();
export const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24h)');
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');

export const minutesFromNow = (minutes: number, now = new Date()) => new Date(now.getTime() + minutes * 60_000);

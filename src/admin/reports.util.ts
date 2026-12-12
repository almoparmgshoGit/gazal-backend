import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { pageQuery } from '../common/schemas.js';
import { addDays, dateSchema, todayInRiyadh } from '../common/time.js';

export const REPORT_GROUP_BY = ['day', 'month'] as const;
export type GroupBy = (typeof REPORT_GROUP_BY)[number];
export const REPORT_TYPES = ['sales', 'bookings', 'revenue', 'dues'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const DUES_SORT = ['outstanding', 'earned', 'paidOut', 'name'] as const;
export type DuesSort = (typeof DUES_SORT)[number];

/** Longest range per bucket size, in days (inclusive). */
export const MAX_RANGE_DAYS: Record<GroupBy, number> = { day: 366, month: 3660 };
/** Default range when none is given: the last 30 days, today included. */
export const DEFAULT_RANGE_DAYS = 30;

const rangeFields = {
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  groupBy: z.enum(REPORT_GROUP_BY).default('day'),
};
const duesFields = {
  sort: z.enum(DUES_SORT).default('outstanding'),
  dir: z.enum(['asc', 'desc']).default('desc'),
};
const ordered = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;

export const reportsQuery = pageQuery.extend({ ...rangeFields, ...duesFields }).refine(ordered, 'from must not be after to');
export type ReportsQuery = z.infer<typeof reportsQuery>;

export const reportsExportQuery = z
  .strictObject({ type: z.enum(REPORT_TYPES), ...rangeFields, ...duesFields })
  .refine(ordered, 'from must not be after to');
export type ReportsExportQuery = z.infer<typeof reportsExportQuery>;

/** Whole days from `from` to `to`, both included (calendar dates). */
export function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/**
 * The effective Riyadh-date range of a report. A missing end is today (or
 * `from`, if that is in the future); a missing start is 30 days before the
 * end. Rejects reversed ranges and ranges longer than the bucket size allows.
 */
export function resolveRange(q: { from?: string; to?: string; groupBy: GroupBy }, today = todayInRiyadh()): { from: string; to: string } {
  const to = q.to ?? (q.from && q.from > today ? q.from : today);
  const from = q.from ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  if (from > to) throw new BadRequestException(['from must not be after to']);
  const max = MAX_RANGE_DAYS[q.groupBy];
  if (daysInclusive(from, to) > max) throw new BadRequestException([`range is limited to ${max} days when grouped by ${q.groupBy}`]);
  return { from, to };
}

/** The bucket key of a `YYYY-MM-DD` date: the date itself, or its `YYYY-MM` month. */
export const bucketOf = (date: string, groupBy: GroupBy) => (groupBy === 'day' ? date : date.slice(0, 7));

/** Every bucket key of the range in order, so empty days/months still show as zero. */
export function bucketKeys(from: string, to: string, groupBy: GroupBy): string[] {
  const keys: string[] = [];
  if (groupBy === 'day') {
    for (let d = from; d <= to; d = addDays(d, 1)) keys.push(d);
    return keys;
  }
  let [y, m] = from.slice(0, 7).split('-').map(Number);
  const last = to.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    if (key > last) break;
    keys.push(key);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return keys;
}

/** Spreads rows keyed by bucket over every bucket of the range, filling gaps with `empty()`. */
export function fillBuckets<T>(keys: string[], rows: Map<string, T>, empty: () => T): ({ bucket: string } & T)[] {
  return keys.map((bucket) => ({ bucket, ...(rows.get(bucket) ?? empty()) }));
}

/**
 * One CSV field (RFC 4180): quoted when it holds a comma, quote, CR or LF,
 * inner quotes doubled. Text that a spreadsheet would run as a formula
 * (`=`, `+`, `-`, `@`, tab, CR at the start) gets a leading `'`; numbers are
 * written as they are, so negative amounts stay numbers.
 */
export function csvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = value;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A whole CSV document: UTF-8 BOM (so Excel reads Arabic), header row, CRLF line ends. */
export function toCsv(header: string[], rows: (string | number | null | undefined)[][]): string {
  return `﻿${[header, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n')}\r\n`;
}

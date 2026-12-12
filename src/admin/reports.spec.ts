import { BadRequestException } from '@nestjs/common';
import { platformRevenueHalalas } from './revenue.js';
import {
  bucketKeys,
  bucketOf,
  csvField,
  daysInclusive,
  fillBuckets,
  reportsExportQuery,
  reportsQuery,
  resolveRange,
  toCsv,
} from './reports.util.js';

describe('reports query', () => {
  it('is strict, defaults to day buckets sorted by outstanding dues', () => {
    expect(reportsQuery.parse({})).toMatchObject({ groupBy: 'day', sort: 'outstanding', dir: 'desc', page: 1, limit: 20 });
    expect(reportsQuery.safeParse({ foo: '1' }).success).toBe(false);
    expect(reportsQuery.safeParse({ groupBy: 'week' }).success).toBe(false);
    expect(reportsQuery.safeParse({ sort: 'amount; DROP TABLE x' }).success).toBe(false);
    expect(reportsQuery.safeParse({ from: '2026-13-01' }).success).toBe(false);
  });
  it('rejects a reversed range', () => {
    expect(reportsQuery.safeParse({ from: '2026-12-10', to: '2026-12-01' }).success).toBe(false);
    expect(reportsQuery.safeParse({ from: '2026-12-01', to: '2026-12-01' }).success).toBe(true);
  });
  it('export needs a known type', () => {
    expect(reportsExportQuery.safeParse({ from: '2026-12-01', to: '2026-12-10' }).success).toBe(false);
    expect(reportsExportQuery.safeParse({ type: 'users' }).success).toBe(false);
    expect(reportsExportQuery.parse({ type: 'dues' })).toMatchObject({ type: 'dues', groupBy: 'day' });
    expect(reportsExportQuery.safeParse({ type: 'sales', page: '2' }).success).toBe(false);
  });
});

describe('resolveRange', () => {
  const today = '2026-12-12';
  it('defaults to the last 30 days ending today (Riyadh)', () => {
    expect(resolveRange({ groupBy: 'day' }, today)).toEqual({ from: '2026-11-13', to: '2026-12-12' });
  });
  it('fills a missing end or start', () => {
    expect(resolveRange({ from: '2026-12-01', groupBy: 'day' }, today)).toEqual({ from: '2026-12-01', to: today });
    expect(resolveRange({ from: '2027-01-05', groupBy: 'day' }, today)).toEqual({ from: '2027-01-05', to: '2027-01-05' });
    expect(resolveRange({ to: '2026-03-01', groupBy: 'day' }, today)).toEqual({ from: '2026-01-31', to: '2026-03-01' });
  });
  it('caps day buckets at 366 days, months at ten years', () => {
    expect(resolveRange({ from: '2024-01-01', to: '2024-12-31', groupBy: 'day' }, today)).toEqual({ from: '2024-01-01', to: '2024-12-31' });
    expect(() => resolveRange({ from: '2024-01-01', to: '2025-01-01', groupBy: 'day' }, today)).toThrow(BadRequestException);
    expect(resolveRange({ from: '2024-01-01', to: '2025-06-30', groupBy: 'month' }, today).from).toBe('2024-01-01');
    expect(() => resolveRange({ from: '2010-01-01', to: '2026-01-01', groupBy: 'month' }, today)).toThrow(BadRequestException);
  });
  it('rejects a reversed range even without the schema', () => {
    expect(() => resolveRange({ from: '2026-12-10', to: '2026-12-01', groupBy: 'day' }, today)).toThrow(BadRequestException);
  });
  it('counts days inclusively across month and leap-year ends', () => {
    expect(daysInclusive('2026-12-01', '2026-12-01')).toBe(1);
    expect(daysInclusive('2024-02-28', '2024-03-01')).toBe(3);
    expect(daysInclusive('2026-01-01', '2026-12-31')).toBe(365);
  });
});

describe('bucketing', () => {
  it('day buckets cover every date of the range', () => {
    expect(bucketKeys('2026-02-27', '2026-03-02', 'day')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
    expect(bucketKeys('2026-12-12', '2026-12-12', 'day')).toEqual(['2026-12-12']);
  });
  it('month buckets cover partial months and cross years', () => {
    expect(bucketKeys('2026-11-15', '2027-02-03', 'month')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(bucketKeys('2026-12-01', '2026-12-31', 'month')).toEqual(['2026-12']);
  });
  it('a date falls in its own day or month', () => {
    expect(bucketOf('2026-12-12', 'day')).toBe('2026-12-12');
    expect(bucketOf('2026-12-12', 'month')).toBe('2026-12');
  });
  it('fills empty buckets with zeros, in order', () => {
    const rows = new Map([['2026-12-02', { count: 3, gross: 150.5 }]]);
    expect(fillBuckets(['2026-12-01', '2026-12-02', '2026-12-03'], rows, () => ({ count: 0, gross: 0 }))).toEqual([
      { bucket: '2026-12-01', count: 0, gross: 0 },
      { bucket: '2026-12-02', count: 3, gross: 150.5 },
      { bucket: '2026-12-03', count: 0, gross: 0 },
    ]);
  });
});

describe('platform revenue formula', () => {
  it('is commission + service fees - discounts (bigint strings from SQL)', () => {
    expect(platformRevenueHalalas({ commission: '10000', serviceFees: '9000', discounts: '2500' })).toBe(16500);
    expect(platformRevenueHalalas({ commission: 0, serviceFees: 0, discounts: 500 })).toBe(-500);
  });
});

describe('CSV', () => {
  it('leaves plain fields alone and writes numbers as numbers', () => {
    expect(csvField('abc')).toBe('abc');
    expect(csvField(12.5)).toBe('12.5');
    expect(csvField(-3)).toBe('-3');
    expect(csvField(null)).toBe('');
    expect(csvField(undefined)).toBe('');
    expect(csvField(Number.NaN)).toBe('');
  });
  it('quotes commas, quotes and newlines (RFC 4180)', () => {
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('line1\nline2')).toBe('"line1\nline2"');
    expect(csvField('cr\r\nlf')).toBe('"cr\r\nlf"');
  });
  it('keeps Arabic text intact, quoting only when needed', () => {
    expect(csvField('قهوجي الرياض')).toBe('قهوجي الرياض');
    expect(csvField('غزال، للتصوير, "الفاخر"')).toBe('"غزال، للتصوير, ""الفاخر"""');
  });
  it('neutralises spreadsheet formulas in text', () => {
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField('+966')).toBe("'+966");
    expect(csvField('@sum')).toBe("'@sum");
    expect(csvField('-1')).toBe("'-1");
  });
  it('a document starts with a UTF-8 BOM and uses CRLF', () => {
    const csv = toCsv(['المزود', 'المبلغ'], [['غزال, للتصوير', 100], ['نور', -5.25]]);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv).toBe('﻿المزود,المبلغ\r\n"غزال, للتصوير",100\r\nنور,-5.25\r\n');
    expect(Buffer.from(csv, 'utf8').subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });
});

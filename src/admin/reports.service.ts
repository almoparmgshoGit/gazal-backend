import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, isNotNull, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import type { Database } from '../db/database.js';
import { bookings, categories, payouts, providerLedger, providers } from '../db/schema.js';
import { BOOKING_GROUPS } from './admin-ops.schemas.js';
import { PAID_STATUSES } from './admin-providers.service.js';
import { platformRevenueHalalas } from './revenue.js';
import { bucketKeys, fillBuckets, resolveRange, toCsv, type DuesSort, type GroupBy, type ReportsExportQuery, type ReportsQuery } from './reports.util.js';

const RIYADH = 'Asia/Riyadh';
const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
/** A timestamptz column as a Riyadh calendar date (zone inlined, a constant, so GROUP BY matches SELECT). */
const riyadhDate = (col: SQLWrapper) => sql`(${col} AT TIME ZONE ${sql.raw(`'${RIYADH}'`)})::date`;
// The format is inlined (not a bind parameter) so the SELECT and GROUP BY expressions match.
const bucketSql = (date: SQL, groupBy: GroupBy) => sql<string>`to_char(${date}, ${sql.raw(groupBy === 'day' ? "'YYYY-MM-DD'" : "'YYYY-MM'")})`;
const inRange = (date: SQL, r: Range) => sql`${date} BETWEEN ${r.from}::date AND ${r.to}::date`;
const sar = (v: string | number) => toSar(Number(v));

type Range = { from: string; to: string };
type GroupName = keyof typeof BOOKING_GROUPS;
const GROUP_NAMES = Object.keys(BOOKING_GROUPS) as GroupName[];
const groupOfStatus = new Map<string, GroupName>(GROUP_NAMES.flatMap((g) => BOOKING_GROUPS[g].map((s) => [s, g] as const)));
const zeroGroups = () => Object.fromEntries(GROUP_NAMES.map((g) => [g, 0])) as Record<GroupName, number>;

/** Most provider rows a dues export carries. */
const DUES_EXPORT_CAP = 5000;

/**
 * Reports (contract item 9): sales, bookings count, platform revenue and
 * provider dues over a Riyadh-date range. Money in SAR. Sales and revenue
 * count paid bookings by payment date, exactly like the finance screen;
 * bookings count by creation date; dues come from the provider ledger.
 */
@Injectable()
export class ReportsService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async report(q: ReportsQuery) {
    const range = resolveRange(q);
    const [sales, bookingsReport, revenue, dues] = await Promise.all([
      this.sales(range, q.groupBy),
      this.bookingsCount(range, q.groupBy),
      this.revenue(range, q.groupBy),
      this.dues(range, q.sort, q.dir, q.limit, (q.page - 1) * q.limit),
    ]);
    return { range: { ...range, groupBy: q.groupBy }, sales, bookings: bookingsReport, revenue, dues: { page: q.page, limit: q.limit, ...dues } };
  }

  async exportCsv(q: ReportsExportQuery): Promise<{ filename: string; csv: string }> {
    const range = resolveRange(q);
    const filename = `gazal-${q.type}-${range.from}_${range.to}.csv`;
    switch (q.type) {
      case 'sales': {
        const s = await this.sales(range, q.groupBy);
        return { filename, csv: toCsv(['الفترة', 'عدد الحجوزات المدفوعة', 'إجمالي المبيعات (ر.س)'], s.buckets.map((b) => [b.bucket, b.count, b.gross])) };
      }
      case 'bookings': {
        const b = await this.bookingsCount(range, q.groupBy);
        return {
          filename,
          csv: toCsv(
            ['الفترة', 'الإجمالي', 'بانتظار التأكيد', 'مؤكدة', 'جارية', 'مكتملة', 'مغلقة'],
            b.buckets.map((x) => [x.bucket, x.total, x.waiting, x.confirmed, x.live, x.completed, x.closed]),
          ),
        };
      }
      case 'revenue': {
        const r = await this.revenue(range, q.groupBy);
        return {
          filename,
          csv: toCsv(
            ['الفترة', 'العمولة (ر.س)', 'رسوم الخدمة (ر.س)', 'الخصومات (ر.س)', 'إيراد المنصة (ر.س)'],
            r.buckets.map((x) => [x.bucket, x.commission, x.serviceFees, x.discounts, x.revenue]),
          ),
        };
      }
      case 'dues': {
        const d = await this.dues(range, q.sort, q.dir, DUES_EXPORT_CAP, 0);
        return {
          filename,
          csv: toCsv(
            ['المزود', 'التصنيف', 'المستحق في الفترة (ر.س)', 'المحوّل في الفترة (ر.س)', 'رصيد معلّق (ر.س)', 'رصيد متاح (ر.س)', 'تحويلات قيد التنفيذ (ر.س)', 'المستحق غير المحوّل (ر.س)'],
            d.items.map((p) => [p.displayName, p.categoryName, p.earned, p.paidOut, p.pendingBalance, p.availableBalance, p.requestedPayouts, p.outstanding]),
          ),
        };
      }
    }
  }

  /** The paid-bookings filter of the finance screen, on a Riyadh payment-date range. */
  private paidWhere(range: Range) {
    return and(sql`${bookings.status} IN (${inList(PAID_STATUSES)})`, isNotNull(bookings.paidAt), inRange(riyadhDate(bookings.paidAt), range));
  }

  /** Sales: gross booking value (total charged to customers) of paid bookings. */
  async sales(range: Range, groupBy: GroupBy) {
    const where = this.paidWhere(range);
    const bucket = bucketSql(riyadhDate(bookings.paidAt), groupBy);
    const [rows, byCategory] = await Promise.all([
      this.db
        .select({ bucket, count: sql<number>`count(*)::int`, gross: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)::bigint` })
        .from(bookings)
        .where(where)
        .groupBy(bucket),
      this.db
        .select({
          category: providers.category,
          name: categories.name,
          count: sql<number>`count(*)::int`,
          gross: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)::bigint`,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .leftJoin(categories, eq(categories.slug, providers.category))
        .where(where)
        .groupBy(providers.category, categories.name)
        .orderBy(desc(sql`sum(${bookings.totalAmount})`)),
    ]);
    const map = new Map(rows.map((r) => [r.bucket, { count: r.count, gross: sar(r.gross) }]));
    const buckets = fillBuckets(bucketKeys(range.from, range.to, groupBy), map, () => ({ count: 0, gross: 0 }));
    const totalHalalas = rows.reduce((s, r) => s + Number(r.gross), 0);
    return {
      totals: { count: rows.reduce((s, r) => s + r.count, 0), gross: sar(totalHalalas) },
      buckets,
      byCategory: byCategory.map((c) => ({ category: c.category, name: c.name ?? c.category, count: c.count, gross: sar(c.gross) })),
    };
  }

  /** Bookings created in the range (Riyadh date), by dashboard status group. */
  async bookingsCount(range: Range, groupBy: GroupBy) {
    const created = riyadhDate(bookings.createdAt);
    const bucket = bucketSql(created, groupBy);
    const rows = await this.db
      .select({ bucket, status: bookings.status, count: sql<number>`count(*)::int` })
      .from(bookings)
      .where(inRange(created, range))
      .groupBy(bucket, bookings.status);
    const map = new Map<string, { total: number } & Record<GroupName, number>>();
    const totals = { total: 0, ...zeroGroups() };
    for (const r of rows) {
      const g = groupOfStatus.get(r.status);
      if (!g) continue;
      const cell = map.get(r.bucket) ?? { total: 0, ...zeroGroups() };
      cell.total += r.count;
      cell[g] += r.count;
      map.set(r.bucket, cell);
      totals.total += r.count;
      totals[g] += r.count;
    }
    return { totals, buckets: fillBuckets(bucketKeys(range.from, range.to, groupBy), map, () => ({ total: 0, ...zeroGroups() })) };
  }

  /** Platform revenue on paid bookings: the finance screen's `platformRevenue` formula, per bucket. */
  async revenue(range: Range, groupBy: GroupBy) {
    const bucket = bucketSql(riyadhDate(bookings.paidAt), groupBy);
    const rows = await this.db
      .select({
        bucket,
        commission: sql<string>`coalesce(sum(${bookings.platformCommission}), 0)::bigint`,
        serviceFees: sql<string>`coalesce(sum(${bookings.serviceFee}), 0)::bigint`,
        discounts: sql<string>`coalesce(sum(${bookings.discountAmount}), 0)::bigint`,
        vat: sql<string>`coalesce(sum(${bookings.vatAmount}), 0)::bigint`,
      })
      .from(bookings)
      .where(this.paidWhere(range))
      .groupBy(bucket);
    const view = (r: { commission: string | number; serviceFees: string | number; discounts: string | number; vat: string | number }) => ({
      commission: sar(r.commission),
      serviceFees: sar(r.serviceFees),
      discounts: sar(r.discounts),
      vat: sar(r.vat),
      revenue: sar(platformRevenueHalalas(r)),
    });
    const sum = (k: 'commission' | 'serviceFees' | 'discounts' | 'vat') => rows.reduce((s, r) => s + Number(r[k]), 0);
    const map = new Map(rows.map((r) => [r.bucket, view(r)]));
    return {
      totals: view({ commission: sum('commission'), serviceFees: sum('serviceFees'), discounts: sum('discounts'), vat: sum('vat') }),
      buckets: fillBuckets(bucketKeys(range.from, range.to, groupBy), map, () => view({ commission: 0, serviceFees: 0, discounts: 0, vat: 0 })),
    };
  }

  /**
   * Provider dues. `earned`: booking credits written to the provider ledger
   * in the range and not reversed (the provider's net payout on paid
   * bookings, as on the provider's earnings screen). `paidOut`: transfers
   * marked paid in the range. `outstanding` is as of now, not the range: the
   * pending + available balances plus transfers requested and not yet done.
   * Providers with nothing in any column are left out.
   */
  async dues(range: Range, sort: DuesSort, dir: 'asc' | 'desc', limit: number, offset: number) {
    const earned = this.db
      .select({ providerId: providerLedger.providerId, amount: sql<string>`sum(${providerLedger.amount})`.as('earned_amount') })
      .from(providerLedger)
      .where(
        and(
          eq(providerLedger.type, 'booking_credit'),
          ne(providerLedger.status, 'cancelled'),
          inRange(riyadhDate(providerLedger.createdAt), range),
        ),
      )
      .groupBy(providerLedger.providerId)
      .as('e');
    const paid = this.db
      .select({ providerId: payouts.providerId, amount: sql<string>`sum(${payouts.amount})`.as('paid_amount') })
      .from(payouts)
      .where(and(eq(payouts.status, 'paid'), isNotNull(payouts.processedAt), inRange(riyadhDate(payouts.processedAt), range)))
      .groupBy(payouts.providerId)
      .as('pd');
    const requested = this.db
      .select({ providerId: payouts.providerId, amount: sql<string>`sum(${payouts.amount})`.as('requested_amount') })
      .from(payouts)
      .where(eq(payouts.status, 'requested'))
      .groupBy(payouts.providerId)
      .as('rq');

    const earnedV = sql<string>`coalesce(${earned.amount}, 0)`;
    const paidV = sql<string>`coalesce(${paid.amount}, 0)`;
    const requestedV = sql<string>`coalesce(${requested.amount}, 0)`;
    const outstandingV = sql<string>`(${providers.pendingBalance} + ${providers.availableBalance} + coalesce(${requested.amount}, 0))`;
    const where = sql`(${earnedV} <> 0 OR ${paidV} <> 0 OR ${outstandingV} <> 0)`;
    const order = { outstanding: outstandingV, earned: earnedV, paidOut: paidV, name: sql`${providers.displayName}` }[sort];
    const by = dir === 'asc' ? asc : desc;

    const [rows, [agg]] = await Promise.all([
      this.db
        .select({
          id: providers.id,
          displayName: providers.displayName,
          category: providers.category,
          categoryName: categories.name,
          status: providers.status,
          earned: sql<string>`${earnedV}::bigint`,
          paidOut: sql<string>`${paidV}::bigint`,
          pendingBalance: providers.pendingBalance,
          availableBalance: providers.availableBalance,
          requestedPayouts: sql<string>`${requestedV}::bigint`,
          outstanding: sql<string>`${outstandingV}::bigint`,
        })
        .from(providers)
        .leftJoin(earned, eq(earned.providerId, providers.id))
        .leftJoin(paid, eq(paid.providerId, providers.id))
        .leftJoin(requested, eq(requested.providerId, providers.id))
        .leftJoin(categories, eq(categories.slug, providers.category))
        .where(where)
        .orderBy(by(order), asc(providers.id))
        .limit(limit)
        .offset(offset),
      this.db
        .select({
          total: sql<number>`count(*)::int`,
          earned: sql<string>`coalesce(sum(${earnedV}), 0)::bigint`,
          paidOut: sql<string>`coalesce(sum(${paidV}), 0)::bigint`,
          outstanding: sql<string>`coalesce(sum(${outstandingV}), 0)::bigint`,
        })
        .from(providers)
        .leftJoin(earned, eq(earned.providerId, providers.id))
        .leftJoin(paid, eq(paid.providerId, providers.id))
        .leftJoin(requested, eq(requested.providerId, providers.id))
        .where(where),
    ]);
    return {
      total: agg?.total ?? 0,
      totals: { earned: sar(agg?.earned ?? 0), paidOut: sar(agg?.paidOut ?? 0), outstanding: sar(agg?.outstanding ?? 0) },
      items: rows.map((r) => ({
        providerId: r.id,
        displayName: r.displayName,
        category: r.category,
        categoryName: r.categoryName ?? r.category,
        status: r.status,
        earned: sar(r.earned),
        paidOut: sar(r.paidOut),
        pendingBalance: sar(r.pendingBalance),
        availableBalance: sar(r.availableBalance),
        requestedPayouts: sar(r.requestedPayouts),
        outstanding: sar(r.outstanding),
      })),
    };
  }
}

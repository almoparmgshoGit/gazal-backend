import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import type { Database } from '../db/database.js';
import { bookings, payouts, providerDocuments, providers, reviews, users } from '../db/schema.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';

const TZ = 'Asia/Riyadh';
/** Bookings whose money was collected (counted in revenue). */
const PAID = ['paid', 'onTheWay', 'arrived', 'inProgress', 'completed'] as const;
const LIVE = ['onTheWay', 'arrived', 'inProgress'] as const;
const FINISHED = ['completed', 'cancelled', 'rejected', 'expired'] as const;

const first = (name: string | null | undefined) => (name ?? '').trim().split(/\s+/)[0] ?? '';
const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/**
 * Everything the dashboard home shows, computed from the database in one
 * call. Money is SAR; months and days are in Riyadh time. Customers appear
 * by first name only.
 */
@Injectable()
export class OverviewService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly config: PlatformConfigService,
  ) {}

  async overview() {
    const now = new Date();
    const [cfg, monthly, daily, statusRows, categoryRows, attention, topProviders, applications, counts, activity] = await Promise.all([
      this.config.get(),
      this.monthly(),
      this.daily(),
      this.db.select({ status: bookings.status, n: sql<number>`count(*)::int` }).from(bookings).groupBy(bookings.status),
      this.db
        .select({ category: providers.category, n: sql<number>`count(*)::int` })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .groupBy(providers.category),
      this.attention(),
      this.topProviders(),
      this.applications(),
      this.counts(),
      this.activity(),
    ]);

    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n])) as Record<string, number>;
    const finished = FINISHED.reduce((s, k) => s + (byStatus[k] ?? 0), 0);
    const thisMonth = monthly[monthly.length - 1];
    const lastMonth = monthly[monthly.length - 2];

    return {
      generatedAt: now,
      config: {
        providerResponseMinutes: cfg.providerResponseMinutes,
        customerPaymentMinutes: cfg.customerPaymentMinutes,
        commissionRatePercent: cfg.commissionRateBps / 100,
      },
      kpis: {
        gmv: { thisMonth: thisMonth.gmv, lastMonth: lastMonth.gmv },
        commission: { thisMonth: thisMonth.commission, lastMonth: lastMonth.commission },
        bookings: { thisMonth: thisMonth.bookings, lastMonth: lastMonth.bookings },
        completionRate: finished ? (byStatus.completed ?? 0) / finished : null,
        activeProviders: counts.activeProviders,
        pendingApplications: counts.pendingApplications,
        customers: counts.customers,
      },
      monthly,
      daily,
      pipeline: (['pending', 'accepted', 'paid', 'onTheWay', 'inProgress', 'completed'] as const).map((status) => ({
        status,
        count: status === 'onTheWay' ? (byStatus.onTheWay ?? 0) + (byStatus.arrived ?? 0) : (byStatus[status] ?? 0),
      })),
      byCategory: categoryRows.map((r) => ({ category: r.category, count: r.n })),
      attention,
      topProviders,
      applications,
      activity,
    };
  }

  /** Last 12 months (Riyadh): collected value, platform commission, paid bookings. */
  private async monthly() {
    const result = await this.db.execute<{ month: string; gmv: string; commission: string; bookings: number }>(sql`
      SELECT to_char(m, 'YYYY-MM') AS month,
             coalesce(sum(b.total_amount), 0)::bigint AS gmv,
             coalesce(sum(b.platform_commission), 0)::bigint AS commission,
             count(b.id)::int AS bookings
      FROM generate_series(
             date_trunc('month', now() AT TIME ZONE ${TZ}) - interval '11 months',
             date_trunc('month', now() AT TIME ZONE ${TZ}),
             interval '1 month') AS m
      LEFT JOIN ${bookings} b
        ON (b.paid_at AT TIME ZONE ${TZ}) >= m
       AND (b.paid_at AT TIME ZONE ${TZ}) < m + interval '1 month'
       AND b.status IN (${inList(PAID)})
      GROUP BY m ORDER BY m`);
    return result.rows.map((r) => ({
      month: r.month,
      gmv: toSar(Number(r.gmv)),
      commission: toSar(Number(r.commission)),
      bookings: Number(r.bookings),
    }));
  }

  /** Last 30 days (Riyadh): requests created, and how many of them ended cancelled/rejected/expired. */
  private async daily() {
    const result = await this.db.execute<{ day: string; bookings: number; cancelled: number }>(sql`
      SELECT to_char(d, 'YYYY-MM-DD') AS day,
             count(b.id)::int AS bookings,
             count(b.id) FILTER (WHERE b.status IN ('cancelled', 'rejected', 'expired'))::int AS cancelled
      FROM generate_series(
             (now() AT TIME ZONE ${TZ})::date - 29,
             (now() AT TIME ZONE ${TZ})::date,
             interval '1 day') AS d
      LEFT JOIN ${bookings} b ON (b.created_at AT TIME ZONE ${TZ})::date = d::date
      GROUP BY d ORDER BY d`);
    return result.rows.map((r) => ({ day: r.day, bookings: Number(r.bookings), cancelled: Number(r.cancelled) }));
  }

  private async attention() {
    const base = () =>
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          status: bookings.status,
          providerName: providers.displayName,
          customerName: users.name,
          eventDate: bookings.eventDate,
          venueName: bookings.venueName,
          districtName: bookings.districtName,
          totalAmount: bookings.totalAmount,
          responseDeadline: bookings.responseDeadline,
          paymentDeadline: bookings.paymentDeadline,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId));
    const count = (statuses: readonly string[]) =>
      this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(bookings)
        .where(sql`${bookings.status} IN (${inList(statuses)})`);

    const [pending, accepted, live, [pc], [ac], [lc]] = await Promise.all([
      base().where(eq(bookings.status, 'pending')).orderBy(asc(bookings.responseDeadline)).limit(3),
      base().where(eq(bookings.status, 'accepted')).orderBy(asc(bookings.paymentDeadline)).limit(3),
      base().where(inArray(bookings.status, [...LIVE])).orderBy(desc(bookings.updatedAt)).limit(3),
      count(['pending']),
      count(['accepted']),
      count(LIVE),
    ]);
    const view = (b: (typeof pending)[number]) => ({
      id: b.id,
      code: b.code,
      status: b.status,
      providerName: b.providerName,
      customerName: first(b.customerName),
      eventDate: b.eventDate,
      venueName: b.venueName,
      districtName: b.districtName,
      totalAmount: toSar(b.totalAmount),
      deadline: b.status === 'pending' ? b.responseDeadline : b.status === 'accepted' ? b.paymentDeadline : null,
    });
    return {
      awaitingProvider: { total: pc.n, items: pending.map(view) },
      awaitingPayment: { total: ac.n, items: accepted.map(view) },
      live: { total: lc.n, items: live.map(view) },
    };
  }

  private async topProviders() {
    const completed = sql<number>`count(${bookings.id}) FILTER (WHERE ${bookings.status} = 'completed')::int`;
    const rows = await this.db
      .select({
        id: providers.id,
        name: providers.displayName,
        category: providers.category,
        ratingSum: providers.ratingSum,
        ratingCount: providers.ratingCount,
        completed,
      })
      .from(providers)
      .leftJoin(bookings, eq(bookings.providerId, providers.id))
      .where(eq(providers.status, 'approved'))
      .groupBy(providers.id)
      .orderBy(desc(completed), desc(providers.ratingSum))
      .limit(5);
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      completedBookings: p.completed,
      rating: p.ratingCount ? Math.round((p.ratingSum / p.ratingCount) * 10) / 10 : null,
    }));
  }

  private async applications() {
    const rows = await this.db
      .select({
        id: providers.id,
        name: providers.displayName,
        category: providers.category,
        city: providers.city,
        createdAt: providers.createdAt,
        documents: sql<number>`(SELECT count(*)::int FROM ${providerDocuments} WHERE ${providerDocuments.providerId} = ${providers.id})`,
      })
      .from(providers)
      .where(eq(providers.status, 'pending'))
      .orderBy(asc(providers.createdAt))
      .limit(5);
    return rows;
  }

  private async counts() {
    const [[p], [c]] = await Promise.all([
      this.db
        .select({
          active: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'approved')::int`,
          pending: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'pending')::int`,
        })
        .from(providers),
      this.db.select({ n: sql<number>`count(*)::int` }).from(users).where(eq(users.isAdmin, false)),
    ]);
    return { activeProviders: p.active, pendingApplications: p.pending, customers: c.n };
  }

  /** The latest platform events (bookings, payments, applications, reviews, payouts), newest first. */
  private async activity() {
    const [recentBookings, recentApps, recentReviews, recentPayouts] = await Promise.all([
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          status: bookings.status,
          at: bookings.updatedAt,
          total: bookings.totalAmount,
          providerName: providers.displayName,
          customerName: users.name,
          method: bookings.paymentMethod,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId))
        .orderBy(desc(bookings.updatedAt))
        .limit(8),
      this.db
        .select({ id: providers.id, name: providers.displayName, city: providers.city, at: providers.createdAt })
        .from(providers)
        .where(eq(providers.status, 'pending'))
        .orderBy(desc(providers.createdAt))
        .limit(4),
      this.db
        .select({ id: reviews.id, rating: reviews.rating, comment: reviews.comment, at: reviews.createdAt, providerName: providers.displayName })
        .from(reviews)
        .innerJoin(providers, eq(providers.id, reviews.providerId))
        // Hidden reviews (abuse, personal data) are only visible through reviews.view.
        .where(isNull(reviews.hiddenAt))
        .orderBy(desc(reviews.createdAt))
        .limit(4),
      this.db
        .select({ id: payouts.id, amount: payouts.amount, at: payouts.createdAt, providerName: providers.displayName })
        .from(payouts)
        .innerJoin(providers, eq(providers.id, payouts.providerId))
        .orderBy(desc(payouts.createdAt))
        .limit(4),
    ]);

    type Kind = 'booking' | 'payment' | 'provider' | 'alert' | 'review' | 'payout';
    const events: { id: string; kind: Kind; title: string; meta: string; at: Date }[] = [
      ...recentBookings.map((b) => ({
        id: `b:${b.id}`,
        kind: (b.status === 'paid' ? 'payment' : b.status === 'expired' || b.status === 'rejected' ? 'alert' : 'booking') as Kind,
        title:
          b.status === 'paid'
            ? `دفع ${first(b.customerName)} حجز #${b.code}`
            : b.status === 'pending'
              ? `طلب جديد لـ ${b.providerName}`
              : `حجز #${b.code} · ${STATUS_AR[b.status] ?? b.status}`,
        meta: `${b.providerName} · ${toSar(b.total).toLocaleString('ar-SA')} ر.س`,
        at: b.at,
      })),
      ...recentApps.map((a) => ({ id: `p:${a.id}`, kind: 'provider' as Kind, title: `طلب انضمام: ${a.name}`, meta: a.city, at: a.at })),
      ...recentReviews.map((r) => ({
        id: `r:${r.id}`,
        kind: 'review' as Kind,
        title: `تقييم ${r.rating} نجوم لـ ${r.providerName}`,
        meta: r.comment ? `«${r.comment.slice(0, 60)}»` : '',
        at: r.at,
      })),
      ...recentPayouts.map((p) => ({
        id: `o:${p.id}`,
        kind: 'payout' as Kind,
        title: `طلب تحويل ${toSar(p.amount).toLocaleString('ar-SA')} ر.س`,
        meta: p.providerName,
        at: p.at,
      })),
    ];
    return events.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 8);
  }
}

const STATUS_AR: Record<string, string> = {
  pending: 'بانتظار الرد',
  accepted: 'بانتظار الدفع',
  rejected: 'مرفوض',
  expired: 'انتهت المهلة',
  paid: 'مدفوع',
  onTheWay: 'الفريق في الطريق',
  arrived: 'وصل الفريق',
  inProgress: 'قيد التنفيذ',
  completed: 'مكتمل',
  cancelled: 'ملغي',
};


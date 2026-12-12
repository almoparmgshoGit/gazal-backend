import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import { escapeLike } from '../common/text.js';
import { BookingsService } from '../bookings/bookings.service.js';
import { adminStatusTargets, type AdminStatusTarget } from '../bookings/booking-state.js';
import { todayInRiyadh } from '../common/time.js';
import type { Database } from '../db/database.js';
import { bookingAssignments, bookings, payments, payouts, providers, teamMembers, users } from '../db/schema.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { BOOKING_GROUPS, type AdminBookingListQuery, type FinanceQuery } from './admin-ops.schemas.js';
import { PAID_STATUSES } from './admin-providers.service.js';
import { platformRevenueHalalas } from './revenue.js';

type Actor = { id: string; ip?: string };
type Status = (typeof bookings.$inferSelect)['status'];

const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const RIYADH = 'Asia/Riyadh';

/** Operations views of bookings (all of them, unredacted for admins) and the money summary. */
@Injectable()
export class AdminBookingsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly bookingsService: BookingsService,
    private readonly config: PlatformConfigService,
  ) {}

  async list(q: AdminBookingListQuery) {
    const { page, limit } = q;
    const common: (SQL | undefined)[] = [];
    if (q.providerId) common.push(eq(bookings.providerId, q.providerId));
    if (q.customerId) common.push(eq(bookings.customerId, q.customerId));
    if (q.category) common.push(eq(providers.category, q.category));
    if (q.from) common.push(gte(bookings.eventDate, q.from));
    if (q.to) common.push(lte(bookings.eventDate, q.to));
    if (q.q) {
      const term = q.q.replace(/^#/, '');
      const pattern = `%${escapeLike(term)}%`;
      common.push(or(ilike(bookings.code, `%${escapeLike(term.toUpperCase())}%`), ilike(users.name, pattern), ilike(providers.displayName, pattern)));
    }
    const statusFilter = q.status ? eq(bookings.status, q.status) : q.group ? inArray(bookings.status, [...BOOKING_GROUPS[q.group]]) : undefined;
    const where = and(...common, statusFilter);
    const from = () =>
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId));

    const [rows, [{ total }], statusRows, [stats]] = await Promise.all([
      this.db
        .select({
          b: bookings,
          customerName: users.name,
          providerName: providers.displayName,
          providerCategory: providers.category,
          providerCoverFileId: providers.coverFileId,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(where)
        .orderBy(desc(bookings.createdAt), asc(bookings.id))
        .limit(limit)
        .offset((page - 1) * limit),
      from().where(where),
      // Tab counts: every status under the other filters.
      this.db
        .select({ status: bookings.status, n: sql<number>`count(*)::int` })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(and(...common))
        .groupBy(bookings.status),
      this.db
        .select({
          activeValue: sql<string>`coalesce(sum(${bookings.totalAmount}) FILTER (WHERE ${bookings.status} NOT IN ('rejected', 'expired', 'cancelled')), 0)::bigint`,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(and(...common)),
    ]);
    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n])) as Partial<Record<Status, number>>;
    const sum = (list: readonly Status[]) => list.reduce((s, k) => s + (byStatus[k] ?? 0), 0);
    const all = statusRows.reduce((s, r) => s + r.n, 0);
    return {
      page,
      limit,
      total,
      counts: {
        all,
        byStatus,
        waiting: sum(BOOKING_GROUPS.waiting),
        confirmed: sum(BOOKING_GROUPS.confirmed),
        live: sum(BOOKING_GROUPS.live),
        completed: sum(BOOKING_GROUPS.completed),
        closed: sum(BOOKING_GROUPS.closed),
      },
      stats: {
        activeValue: toSar(Number(stats.activeValue)),
        closedRate: all ? sum(BOOKING_GROUPS.closed) / all : null,
      },
      items: rows.map(({ b, customerName, providerName, providerCategory, providerCoverFileId }) => ({
        id: b.id,
        code: b.code,
        status: b.status,
        eventDate: b.eventDate,
        startTime: b.startTime,
        durationHours: b.durationHours,
        venueName: b.venueName,
        districtName: b.districtName,
        packageName: b.packageName,
        customer: { id: b.customerId, name: customerName, initial: customerName[0] ?? 'ع' },
        provider: { id: b.providerId, name: providerName, category: providerCategory, coverFileId: providerCoverFileId },
        totalAmount: toSar(b.totalAmount),
        paymentMethod: b.paymentMethod,
        responseDeadline: b.status === 'pending' ? b.responseDeadline : null,
        paymentDeadline: b.status === 'accepted' ? b.paymentDeadline : null,
        createdAt: b.createdAt,
      })),
    };
  }

  /** One booking in full: price breakdown, add-on snapshot, payments, team, timeline. */
  async details(id: string) {
    const [row] = await this.db
      .select({
        b: bookings,
        customer: { id: users.id, name: users.name, fullName: users.fullName, phone: users.phone, createdAt: users.createdAt },
        provider: {
          id: providers.id,
          name: providers.displayName,
          category: providers.category,
          coverFileId: providers.coverFileId,
          status: providers.status,
          ratingSum: providers.ratingSum,
          ratingCount: providers.ratingCount,
        },
      })
      .from(bookings)
      .innerJoin(users, eq(users.id, bookings.customerId))
      .innerJoin(providers, eq(providers.id, bookings.providerId))
      .where(eq(bookings.id, id))
      .limit(1);
    if (!row) throw new NotFoundException('Booking not found');
    const { b } = row;
    const [paymentRows, assigned, [history], cfg] = await Promise.all([
      this.db.select().from(payments).where(eq(payments.bookingId, id)).orderBy(asc(payments.createdAt)),
      this.db
        .select({ id: teamMembers.id, name: teamMembers.name, roleTitle: teamMembers.roleTitle, status: teamMembers.status })
        .from(bookingAssignments)
        .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
        .where(eq(bookingAssignments.bookingId, id)),
      this.db
        .select({
          bookings: sql<number>`count(*)::int`,
          completed: sql<number>`count(*) FILTER (WHERE ${bookings.status} = 'completed')::int`,
        })
        .from(bookings)
        .where(eq(bookings.customerId, b.customerId)),
      this.config.get(),
    ]);
    const endTime = addHours(b.startTime, b.durationHours);
    return {
      id: b.id,
      code: b.code,
      status: b.status,
      eventDate: b.eventDate,
      startTime: b.startTime,
      endTime,
      durationHours: b.durationHours,
      venueName: b.venueName,
      districtName: b.districtName,
      venueLat: b.venueLat,
      venueLng: b.venueLng,
      notes: b.notes,
      guestCount: b.guestCount,
      gender: b.gender,
      qahwajiCount: b.qahwajiCount,
      sabbabCount: b.sabbabCount,
      packageId: b.packageId,
      packageName: b.packageName,
      addOns: b.addOns.map((a) => ({ id: a.id, name: a.name, price: toSar(a.price) })),
      customer: {
        id: row.customer.id,
        name: row.customer.fullName || row.customer.name,
        initial: (row.customer.fullName || row.customer.name)[0] ?? 'ع',
        phone: row.customer.phone,
        memberSince: row.customer.createdAt,
        bookingsCount: history.bookings,
        completedBookings: history.completed,
      },
      provider: {
        id: row.provider.id,
        name: row.provider.name,
        category: row.provider.category,
        coverFileId: row.provider.coverFileId,
        status: row.provider.status,
        rating: row.provider.ratingCount ? Math.round((row.provider.ratingSum / row.provider.ratingCount) * 10) / 10 : null,
      },
      pricing: {
        subtotal: toSar(b.subtotal),
        discountCode: b.discountCode,
        discountAmount: toSar(b.discountAmount),
        serviceFee: toSar(b.serviceFee),
        vatAmount: toSar(b.vatAmount),
        vatRatePercent: cfg.vatRateBps / 100, // current rate (the booking stores amounts, not the rate)
        totalAmount: toSar(b.totalAmount),
        platformCommission: toSar(b.platformCommission),
        providerNetPayout: toSar(b.providerNetPayout),
      },
      paymentMethod: b.paymentMethod,
      payments: paymentRows.map((p) => ({
        id: p.id,
        amount: toSar(p.amount),
        currency: p.currency,
        method: p.method,
        status: p.status,
        failureReason: p.failureReason,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      assignedWorkers: assigned,
      rejectionReason: b.rejectionReason,
      cancellationReason: b.cancellationReason,
      cancelledBy: b.cancelledBy,
      rated: b.rated,
      responseDeadline: b.responseDeadline,
      paymentDeadline: b.paymentDeadline,
      settledAt: b.settledAt,
      /** What "change status" may offer now (the server re-checks on submit). */
      allowedStatusChanges: adminStatusTargets(b, todayInRiyadh()),
      timeline: {
        createdAt: b.createdAt,
        acceptedAt: b.acceptedAt,
        paidAt: b.paidAt,
        onTheWayAt: b.onTheWayAt,
        arrivedAt: b.arrivedAt,
        startedAt: b.startedAt,
        completedAt: b.completedAt,
        cancelledAt: b.cancelledAt,
        rejectedAt: b.rejectedAt,
        expiredAt: b.expiredAt,
      },
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
  }

  async cancel(actor: Actor, id: string, reason: string) {
    return this.bookingsService.adminCancel(actor, id, reason);
  }

  async setStatus(actor: Actor, id: string, status: AdminStatusTarget, reason: string) {
    return this.bookingsService.adminSetStatus(actor, id, status, reason);
  }

  /**
   * The finance screen: collected money split (provider net, commission,
   * service fees, VAT, discounts) over paid bookings, payment methods,
   * pending payouts and refunds, and provider balances. `from`/`to` filter
   * on the payment date (Riyadh).
   */
  async finance(q: FinanceQuery) {
    const paidOn = sql`(${bookings.paidAt} AT TIME ZONE ${RIYADH})::date`;
    const where = and(
      sql`${bookings.status} IN (${inList(PAID_STATUSES)})`,
      isNotNull(bookings.paidAt),
      q.from ? sql`${paidOn} >= ${q.from}` : undefined,
      q.to ? sql`${paidOn} <= ${q.to}` : undefined,
    );
    const [[totals], methods, [payoutTotals], [balances], [refunds], cfg] = await Promise.all([
      this.db
        .select({
          bookings: sql<number>`count(*)::int`,
          gross: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)::bigint`,
          commission: sql<string>`coalesce(sum(${bookings.platformCommission}), 0)::bigint`,
          serviceFees: sql<string>`coalesce(sum(${bookings.serviceFee}), 0)::bigint`,
          vat: sql<string>`coalesce(sum(${bookings.vatAmount}), 0)::bigint`,
          discounts: sql<string>`coalesce(sum(${bookings.discountAmount}), 0)::bigint`,
          providerNet: sql<string>`coalesce(sum(${bookings.providerNetPayout}), 0)::bigint`,
        })
        .from(bookings)
        .where(where),
      this.db
        .select({ method: bookings.paymentMethod, count: sql<number>`count(*)::int`, amount: sql<string>`coalesce(sum(${bookings.totalAmount}), 0)::bigint` })
        .from(bookings)
        .where(where)
        .groupBy(bookings.paymentMethod),
      this.db
        .select({
          requestedCount: sql<number>`count(*) FILTER (WHERE ${payouts.status} = 'requested')::int`,
          requestedAmount: sql<string>`coalesce(sum(${payouts.amount}) FILTER (WHERE ${payouts.status} = 'requested'), 0)::bigint`,
          paidAmount: sql<string>`coalesce(sum(${payouts.amount}) FILTER (WHERE ${payouts.status} = 'paid'), 0)::bigint`,
        })
        .from(payouts),
      this.db
        .select({
          available: sql<string>`coalesce(sum(${providers.availableBalance}), 0)::bigint`,
          pending: sql<string>`coalesce(sum(${providers.pendingBalance}), 0)::bigint`,
        })
        .from(providers),
      this.db
        .select({ count: sql<number>`count(*)::int`, amount: sql<string>`coalesce(sum(${payments.amount}), 0)::bigint` })
        .from(payments)
        .where(eq(payments.status, 'refund_pending')),
      this.config.get(),
    ]);
    const sar = (v: string | number) => toSar(Number(v));
    return {
      range: { from: q.from ?? null, to: q.to ?? null },
      config: { commissionRatePercent: cfg.commissionRateBps / 100, serviceFee: toSar(cfg.serviceFee), vatRatePercent: cfg.vatRateBps / 100 },
      collected: {
        paidBookings: totals.bookings,
        gross: sar(totals.gross),
        providerNet: sar(totals.providerNet),
        platformCommission: sar(totals.commission),
        serviceFees: sar(totals.serviceFees),
        vat: sar(totals.vat),
        discounts: sar(totals.discounts),
        platformRevenue: sar(platformRevenueHalalas(totals)),
      },
      paymentMethods: methods
        .filter((m) => m.method !== null)
        .map((m) => ({ method: m.method, count: m.count, amount: sar(m.amount) })),
      payouts: {
        requestedCount: payoutTotals.requestedCount,
        requestedAmount: sar(payoutTotals.requestedAmount),
        paidAmount: sar(payoutTotals.paidAmount),
      },
      providerBalances: { available: sar(balances.available), pending: sar(balances.pending) },
      refundsPending: { count: refunds.count, amount: sar(refunds.amount) },
    };
  }
}

/** HH:MM plus whole hours, wrapping past midnight (display only). */
export function addHours(hhmm: string, hours: number) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${String((h + hours) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

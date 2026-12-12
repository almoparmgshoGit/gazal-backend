import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { TokenService } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, ilike, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import { normalizePhone } from '../common/phone.js';
import type { PageQuery } from '../common/schemas.js';
import { escapeLike } from '../common/text.js';
import type { Database } from '../db/database.js';
import { auditLogs, bookings, payments, payouts, providerLedger, providers, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { ConfigInput } from './admin.schemas.js';

type Actor = { id: string; ip?: string };

@Injectable()
export class AdminService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly config: PlatformConfigService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly tokens: TokenService,
    private readonly realtime: RealtimeBus,
  ) {}

  // ───────── Platform config ─────────

  async getConfig() {
    const c = await this.config.get();
    return {
      providerResponseMinutes: c.providerResponseMinutes,
      customerPaymentMinutes: c.customerPaymentMinutes,
      maxCustomerExpiredPayments: c.maxCustomerExpiredPayments,
      maxProviderRejections30Days: c.maxProviderRejections30Days,
      commissionRatePercent: c.commissionRateBps / 100,
      serviceFee: toSar(c.serviceFee),
      vatRatePercent: c.vatRateBps / 100,
      updatedAt: c.updatedAt,
    };
  }

  async updateConfig(actor: Actor, input: ConfigInput) {
    const { commissionRatePercent, vatRatePercent, ...rest } = input;
    const before = await this.getConfig();
    await this.config.update({
      ...rest,
      ...(commissionRatePercent !== undefined && { commissionRateBps: Math.round(commissionRatePercent * 100) }),
      ...(vatRatePercent !== undefined && { vatRateBps: Math.round(vatRatePercent * 100) }),
    });
    const after = await this.getConfig();
    await this.audit.record({ actorUserId: actor.id, action: 'admin.config_updated', entityType: 'platform_config', entityId: '1', metadata: { before, after }, ip: actor.ip });
    await this.realtime.publish({ t: 'config.changed' });
    return after;
  }

  // ───────── Providers (status changes; reads are in AdminProvidersService) ─────────

  async setProviderStatus(
    actor: Actor,
    id: string,
    action: 'approve' | 'reject' | 'pause' | 'unpause',
    reason?: string,
  ) {
    const rules = {
      approve: { from: ['pending', 'rejected'], to: 'approved' },
      reject: { from: ['pending'], to: 'rejected' },
      pause: { from: ['approved'], to: 'paused' },
      unpause: { from: ['paused'], to: 'approved' },
    } as const;
    const rule = rules[action];
    const now = new Date();
    const [p] = await this.db
      .update(providers)
      .set({
        status: rule.to,
        reviewNote: reason ?? null,
        ...(rule.to === 'approved' && { approvedAt: now, pausedAt: null }),
        ...(rule.to === 'paused' && { pausedAt: now }),
      })
      .where(and(eq(providers.id, id), sql`${providers.status} IN (${sql.join(rule.from.map((s) => sql`${s}`), sql`, `)})`))
      .returning();
    if (!p) {
      const [exists] = await this.db.select({ status: providers.status }).from(providers).where(eq(providers.id, id)).limit(1);
      if (!exists) throw new NotFoundException();
      throw new ConflictException(`Cannot ${action} a ${exists.status} provider`);
    }
    await this.audit.record({ actorUserId: actor.id, action: `admin.provider_${action}`, entityType: 'provider', entityId: id, metadata: { reason }, ip: actor.ip });
    await this.realtime.publish({ t: 'provider.changed', providerId: p.id }); // shown, hidden or re-listed in the app
    const texts = {
      approve: ['تم اعتماد حسابك', 'أصبح بإمكانك استقبال الطلبات الآن'],
      reject: ['لم يتم اعتماد الطلب', reason ?? 'راجع البيانات وأعد التقديم'],
      pause: ['تم إيقاف حسابك مؤقتًا', reason ?? 'تواصل مع الدعم'],
      unpause: ['تمت إعادة تفعيل حسابك', 'يمكنك استقبال الطلبات مجددًا'],
    }[action];
    await this.notifications.notify({ userId: p.ownerUserId, role: 'provider', kind: `provider_${action}`, title: texts[0], body: texts[1] });
    return { id: p.id, status: p.status };
  }

  // ───────── Customers (dashboard) ─────────

  /** Customers with their booking count, spend and pause state; search by name, username or phone. */
  async listCustomers(status: 'all' | 'active' | 'paused' | 'suspended', q: string | undefined, { page, limit }: PageQuery) {
    const filters: (SQL | undefined)[] = [eq(users.isAdmin, false)];
    if (status === 'active') filters.push(eq(users.status, 'active'), isNull(users.customerPausedAt));
    if (status === 'paused') filters.push(isNotNull(users.customerPausedAt));
    if (status === 'suspended') filters.push(eq(users.status, 'suspended'));
    if (q) {
      const phone = normalizePhone(q);
      filters.push(
        phone
          ? eq(users.phone, phone)
          : or(ilike(users.name, `%${escapeLike(q)}%`), ilike(users.fullName, `%${escapeLike(q)}%`), ilike(users.username, `%${escapeLike(q.toLowerCase())}%`)),
      );
    }
    const PAID = sql`${bookings.status} IN ('paid', 'onTheWay', 'arrived', 'inProgress', 'completed')`;
    const bookingsCount = sql<number>`(SELECT count(*)::int FROM ${bookings} WHERE ${bookings.customerId} = ${users.id})`;
    const spent = sql<number>`(SELECT coalesce(sum(${bookings.totalAmount}), 0)::int FROM ${bookings} WHERE ${bookings.customerId} = ${users.id} AND ${PAID})`;

    const [rows, [totals]] = await Promise.all([
      this.db
        .select({
          id: users.id,
          name: users.name,
          fullName: users.fullName,
          username: users.username,
          phone: users.phone,
          email: users.email,
          city: users.city,
          district: users.district,
          status: users.status,
          customerPausedAt: users.customerPausedAt,
          expiredPaymentCount: users.expiredPaymentCount,
          createdAt: users.createdAt,
          lastSeenAt: users.lastSeenAt,
          bookingsCount,
          spent,
        })
        .from(users)
        .where(and(...filters))
        .orderBy(desc(users.createdAt))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({
          total: sql<number>`count(*)::int`,
          active: sql<number>`count(*) FILTER (WHERE ${users.status} = 'active' AND ${users.customerPausedAt} IS NULL)::int`,
          paused: sql<number>`count(*) FILTER (WHERE ${users.customerPausedAt} IS NOT NULL)::int`,
          suspended: sql<number>`count(*) FILTER (WHERE ${users.status} = 'suspended')::int`,
          booked: sql<number>`count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.customerId} = ${users.id} AND ${PAID}))::int`,
          spentTotal: sql<number>`coalesce((SELECT sum(${bookings.totalAmount}) FROM ${bookings} WHERE ${PAID}), 0)::bigint`,
        })
        .from(users)
        .where(eq(users.isAdmin, false)),
    ]);
    const cfg = await this.config.get();
    return {
      page,
      maxCustomerExpiredPayments: cfg.maxCustomerExpiredPayments,
      totals: {
        total: totals.total,
        active: totals.active,
        paused: totals.paused,
        suspended: totals.suspended,
        booked: totals.booked,
        averageSpent: totals.booked ? toSar(Number(totals.spentTotal) / totals.booked) : 0,
      },
      items: rows.map((r) => ({
        id: r.id,
        name: r.fullName || r.name,
        initial: (r.fullName || r.name)[0] ?? 'ع',
        username: r.username,
        phone: r.phone,
        email: r.email,
        city: r.city,
        district: r.district,
        status: r.status === 'suspended' ? ('suspended' as const) : r.customerPausedAt ? ('paused' as const) : ('active' as const),
        expiredPayments: r.expiredPaymentCount,
        bookings: r.bookingsCount,
        spent: toSar(r.spent),
        createdAt: r.createdAt,
        lastSeenAt: r.lastSeenAt,
      })),
    };
  }

  // ───────── Users ─────────

  async listUsers(q: string | undefined, { page, limit }: PageQuery) {
    const phone = q ? normalizePhone(q) : null;
    const where = q
      ? phone
        ? eq(users.phone, phone)
        : or(ilike(users.username, `%${escapeLike(q.toLowerCase())}%`), ilike(users.name, `%${escapeLike(q)}%`))
      : undefined;
    const rows = await this.db
      .select({
        id: users.id,
        username: users.username,
        name: users.name,
        phone: users.phone,
        status: users.status,
        isAdmin: users.isAdmin,
        customerPausedAt: users.customerPausedAt,
        expiredPaymentCount: users.expiredPaymentCount,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return { page, items: rows };
  }

  async setUserStatus(actor: Actor, userId: string, status: 'active' | 'suspended', reason?: string) {
    if (userId === actor.id) throw new BadRequestException('You cannot change your own status');
    // Staff accounts are managed from /admin/staff (with its rank rules), never through the customer routes.
    const [u] = await this.db.update(users).set({ status }).where(and(eq(users.id, userId), eq(users.isAdmin, false))).returning({ id: users.id });
    if (!u) throw new NotFoundException();
    if (status === 'suspended') await this.tokens.revokeAll(userId); // and access tokens stop at the next request
    await this.audit.record({ actorUserId: actor.id, action: `admin.user_${status}`, entityType: 'user', entityId: userId, metadata: { reason }, ip: actor.ip });
    return { id: userId, status };
  }

  async unpauseCustomer(actor: Actor, userId: string) {
    const [u] = await this.db
      .update(users)
      .set({ customerPausedAt: null, expiredPaymentCount: 0 })
      .where(and(eq(users.id, userId), eq(users.isAdmin, false)))
      .returning({ id: users.id });
    if (!u) throw new NotFoundException();
    await this.audit.record({ actorUserId: actor.id, action: 'admin.customer_unpaused', entityType: 'user', entityId: userId, ip: actor.ip });
    await this.notifications.notify({ userId, role: 'customer', kind: 'customer_unpaused', title: 'تمت إعادة تفعيل حسابك', body: 'يمكنك الحجز مجددًا' });
    return { id: userId, customerPaused: false };
  }

  // ───────── Payouts & refunds ─────────

  async listPayouts(status: string | undefined, { page, limit }: PageQuery) {
    const rows = await this.db
      .select({ payout: payouts, providerName: providers.displayName, bankName: providers.bankName, accountHolderName: providers.accountHolderName })
      .from(payouts)
      .innerJoin(providers, eq(providers.id, payouts.providerId))
      .where(status ? eq(payouts.status, status as 'requested') : undefined)
      .orderBy(desc(payouts.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return {
      page,
      items: rows.map(({ payout, providerName, bankName, accountHolderName }) => ({ ...payout, amount: toSar(payout.amount), providerName, bankName, accountHolderName })),
    };
  }

  /** Marks a transfer done, or failed (the money returns to the provider's available balance). */
  async resolvePayout(actor: Actor, payoutId: string, outcome: 'paid' | 'failed') {
    await this.db.transaction(async (tx) => {
      const [p] = await tx
        .update(payouts)
        .set({ status: outcome, processedAt: new Date() })
        .where(and(eq(payouts.id, payoutId), eq(payouts.status, 'requested')))
        .returning();
      if (!p) throw new ConflictException('Payout not found or already processed');
      await tx
        .update(providerLedger)
        .set({ status: outcome === 'paid' ? 'settled' : 'cancelled' })
        .where(eq(providerLedger.payoutId, p.id));
      if (outcome === 'failed') {
        await tx.update(providers).set({ availableBalance: sql`${providers.availableBalance} + ${p.amount}` }).where(eq(providers.id, p.providerId));
      }
      await this.audit.record({ actorUserId: actor.id, action: `admin.payout_${outcome}`, entityType: 'payout', entityId: p.id, metadata: { amount: p.amount }, ip: actor.ip }, tx);
    });
    return { id: payoutId, status: outcome };
  }

  async listRefunds() {
    const rows = await this.db.select().from(payments).where(eq(payments.status, 'refund_pending')).orderBy(desc(payments.updatedAt)).limit(200);
    return rows.map((p) => ({ id: p.id, bookingId: p.bookingId, amount: toSar(p.amount), method: p.method, reason: p.failureReason, updatedAt: p.updatedAt }));
  }

  async markRefunded(actor: Actor, paymentId: string) {
    const [p] = await this.db
      .update(payments)
      .set({ status: 'refunded' })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'refund_pending')))
      .returning();
    if (!p) throw new ConflictException('Payment not found or not awaiting refund');
    await this.audit.record({ actorUserId: actor.id, action: 'admin.payment_refunded', entityType: 'payment', entityId: p.id, metadata: { amount: p.amount }, ip: actor.ip });
    return { id: p.id, status: p.status };
  }

  async auditLog({ page, limit }: PageQuery) {
    const rows = await this.db
      .select()
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return { page, items: rows };
  }
}

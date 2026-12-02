import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, gte, ne, sql } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import type { Database } from '../db/database.js';
import { bookings, providerLedger, payouts, providers } from '../db/schema.js';
import type { LedgerQuery } from './providers.schemas.js';
import { AuditService } from '../platform/audit.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ProvidersService } from './providers.service.js';

const MIN_PAYOUT = 50_00; // 50 SAR

@Injectable()
export class EarningsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly providers: ProvidersService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async summary(userId: string) {
    const p = await this.providers.requireOwn(userId);
    // The month starts at midnight Riyadh time (UTC+3, no DST), not UTC midnight.
    const monthStart = sql`date_trunc('month', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'`;
    const [[month], ledger, recentPayouts] = await Promise.all([
      this.db
        .select({
          total: sql<number>`coalesce(sum(${providerLedger.amount}), 0)::int`,
          commission: sql<number>`coalesce(sum(${bookings.platformCommission}), 0)::int`,
        })
        .from(providerLedger)
        .innerJoin(bookings, eq(bookings.id, providerLedger.bookingId))
        .where(
          and(
            eq(providerLedger.providerId, p.id),
            eq(providerLedger.type, 'booking_credit'),
            ne(providerLedger.status, 'cancelled'),
            gte(providerLedger.createdAt, monthStart),
          ),
        ),
      this.db
        .select()
        .from(providerLedger)
        .where(eq(providerLedger.providerId, p.id))
        .orderBy(desc(providerLedger.createdAt))
        .limit(50),
      this.db.select().from(payouts).where(eq(payouts.providerId, p.id)).orderBy(desc(payouts.createdAt)).limit(20),
    ]);
    return {
      availableBalance: toSar(p.availableBalance),
      pendingBalance: toSar(p.pendingBalance),
      monthCredits: toSar(month.total),
      monthCommission: toSar(month.commission),
      minimumPayout: toSar(MIN_PAYOUT),
      ledger: ledger.map(ledgerView),
      payouts: recentPayouts.map((o) => ({
        id: o.id,
        amount: toSar(o.amount),
        status: o.status,
        ibanLast4: o.ibanLast4,
        createdAt: o.createdAt,
        processedAt: o.processedAt,
      })),
    };
  }

  /** The full account statement, newest first, paginated. */
  async ledger(userId: string, { page, limit, type }: LedgerQuery) {
    const p = await this.providers.requireOwn(userId);
    const where = and(eq(providerLedger.providerId, p.id), type ? eq(providerLedger.type, type) : undefined);
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select()
        .from(providerLedger)
        .where(where)
        .orderBy(desc(providerLedger.createdAt), desc(providerLedger.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(providerLedger).where(where),
    ]);
    return { page, total, items: rows.map(ledgerView) };
  }

  /**
   * Pays out the whole available balance. The provider row is locked for the
   * transaction, so two simultaneous requests can't both pay out the same
   * money (race condition / double spend); the balance check constraint is
   * the last line of defence.
   */
  async requestPayout(userId: string, ip?: string) {
    const own = await this.providers.requireOwn(userId, ['approved', 'paused']);
    const payout = await this.db.transaction(async (tx) => {
      const [p] = await tx
        .select({ id: providers.id, availableBalance: providers.availableBalance, ibanLast4: providers.ibanLast4 })
        .from(providers)
        .where(eq(providers.id, own.id))
        .for('update');
      if (p.availableBalance < MIN_PAYOUT) {
        throw new BadRequestException(`Available balance is below the ${toSar(MIN_PAYOUT)} SAR minimum`);
      }
      await tx
        .update(providers)
        .set({ availableBalance: sql`${providers.availableBalance} - ${p.availableBalance}` })
        .where(eq(providers.id, p.id));
      const [created] = await tx
        .insert(payouts)
        .values({ providerId: p.id, amount: p.availableBalance, ibanLast4: p.ibanLast4 })
        .returning();
      await tx.insert(providerLedger).values({
        providerId: p.id,
        payoutId: created.id,
        type: 'payout',
        amount: -p.availableBalance,
        status: 'pending',
        description: `تحويل إلى الحساب •••• ${p.ibanLast4}`,
      });
      await this.audit.record(
        { actorUserId: userId, action: 'provider.payout_requested', entityType: 'payout', entityId: created.id, metadata: { amount: created.amount }, ip },
        tx,
      );
      await this.notifications.notifyAdmins(
        { kind: 'payout_requested', title: `طلب تحويل أرباح: ${own.displayName}`, body: `${toSar(created.amount)} ر.س إلى الحساب •••• ${created.ibanLast4}` },
        tx,
      );
      return created;
    });
    return { id: payout.id, amount: toSar(payout.amount), status: payout.status, ibanLast4: payout.ibanLast4 };
  }
}

function ledgerView(l: typeof providerLedger.$inferSelect) {
  return {
    id: l.id,
    type: l.type,
    amount: toSar(l.amount),
    status: l.status,
    description: l.description,
    bookingId: l.bookingId,
    payoutId: l.payoutId,
    createdAt: l.createdAt,
  };
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { Interval } from '@nestjs/schedule';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { ENV, type Env } from '../config/env.js';
import type { Database } from '../db/database.js';
import { bookings, payments, providerLedger, providers, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { notifyAssignedWorkers } from './bookings.service.js';
import { DiscountsService } from './discounts.service.js';

const BATCH = 100;
/** A payment started before the deadline gets this long to complete before the booking expires. */
const PAYMENT_GRACE_MINUTES = 5;

/**
 * Server-side timers (the app's countdowns are display only):
 * - pending requests past the provider's response window expire;
 * - accepted bookings past the payment window expire, and count against
 *   the customer (N expiries pause the account);
 * - completed bookings move the provider's money from pending to available
 *   after the settlement period.
 * Every job claims rows with a conditional UPDATE (`FOR UPDATE SKIP
 * LOCKED`), so several instances can run it without double effects.
 */
@Injectable()
export class BookingsScheduler {
  private readonly logger = new Logger(BookingsScheduler.name);
  private running = false;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    private readonly config: PlatformConfigService,
    private readonly discounts: DiscountsService,
    private readonly notifications: NotificationsService,
  ) {}

  @Interval(30_000)
  async tick() {
    if (this.running || this.env.NODE_ENV === 'test') return;
    this.running = true;
    try {
      await this.expireUnanswered();
      await this.expireUnpaid();
      await this.settle();
    } catch (error) {
      this.logger.error({ msg: 'scheduler tick failed', error: (error as Error).message });
    } finally {
      this.running = false;
    }
  }

  async expireUnanswered() {
    await this.db.transaction(async (tx) => {
      const due = tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.status, 'pending'), lte(bookings.responseDeadline, new Date())))
        .limit(BATCH)
        .for('update', { skipLocked: true });
      const expired = await tx
        .update(bookings)
        .set({ status: 'expired', expiredAt: new Date(), rejectionReason: 'لم يرد مقدم الخدمة في الوقت المحدد' })
        .where(and(inArray(bookings.id, due), eq(bookings.status, 'pending')))
        .returning({ id: bookings.id, code: bookings.code, customerId: bookings.customerId });
      for (const b of expired) await this.discounts.release(tx, b.id);
      await this.notifications.notify(
        expired.map((b) => ({
          userId: b.customerId,
          role: 'customer' as const,
          kind: 'booking_expired',
          title: 'انتهت مهلة الرد',
          body: `لم يرد مقدم الخدمة على الطلب ${b.code}. جرّب مقدمًا آخر.`,
          bookingId: b.id,
        })),
        tx,
      );
      if (expired.length) this.logger.log(`expired ${expired.length} unanswered requests`);
    });
  }

  async expireUnpaid() {
    const cfg = await this.config.get();
    await this.db.transaction(async (tx) => {
      const now = new Date();
      const graceStart = new Date(now.getTime() - PAYMENT_GRACE_MINUTES * 60_000);
      const due = tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(
          and(
            eq(bookings.status, 'accepted'),
            lte(bookings.paymentDeadline, now),
            // Not while a payment started in time is still within its grace period.
            sql`NOT EXISTS (SELECT 1 FROM ${payments} WHERE ${payments.bookingId} = ${bookings.id}
                 AND ${payments.status} = 'initiated' AND ${payments.createdAt} <= ${bookings.paymentDeadline}
                 AND ${bookings.paymentDeadline} > ${graceStart})`,
          ),
        )
        .limit(BATCH)
        .for('update', { skipLocked: true });
      const expired = await tx
        .update(bookings)
        .set({ status: 'expired', expiredAt: now, rejectionReason: 'انتهت مهلة الدفع' })
        .where(and(inArray(bookings.id, due), eq(bookings.status, 'accepted')))
        .returning({
          id: bookings.id,
          code: bookings.code,
          customerId: bookings.customerId,
          providerId: bookings.providerId,
          eventDate: bookings.eventDate,
        });

      for (const b of expired) {
        await this.discounts.release(tx, b.id);
        const [u] = await tx
          .update(users)
          .set({
            expiredPaymentCount: sql`${users.expiredPaymentCount} + 1`,
            customerPausedAt: sql`CASE WHEN ${users.expiredPaymentCount} + 1 >= ${cfg.maxCustomerExpiredPayments}
                                   THEN coalesce(${users.customerPausedAt}, now()) ELSE ${users.customerPausedAt} END`,
          })
          .where(eq(users.id, b.customerId))
          .returning({ paused: users.customerPausedAt, count: users.expiredPaymentCount });
        const [prov] = await tx.select({ ownerUserId: providers.ownerUserId }).from(providers).where(eq(providers.id, b.providerId)).limit(1);
        await this.notifications.notify(
          [
            {
              userId: b.customerId,
              role: 'customer',
              kind: u?.paused ? 'customer_paused' : 'payment_expired',
              title: u?.paused ? 'تم إيقاف الحجز مؤقتًا' : 'انتهت مهلة الدفع',
              body: u?.paused
                ? 'تجاوزت عدد مهل الدفع المنتهية المسموح. تواصل مع الدعم لإعادة التفعيل.'
                : `انتهت مهلة دفع الحجز ${b.code} (${u?.count ?? 1} من ${cfg.maxCustomerExpiredPayments})`,
              bookingId: b.id,
            },
            ...(prov
              ? [{ userId: prov.ownerUserId, role: 'provider' as const, kind: 'payment_expired', title: 'لم يكتمل الدفع', body: `لم يدفع العميل الحجز ${b.code} في الوقت المحدد`, bookingId: b.id }]
              : []),
          ],
          tx,
        );
        // An accepted booking may already have a team assigned.
        await notifyAssignedWorkers(tx, this.notifications, b);
      }
      if (expired.length) this.logger.log(`expired ${expired.length} unpaid bookings`);
    });
  }

  async settle() {
    await this.db.transaction(async (tx) => {
      const cutoff = new Date(Date.now() - this.env.SETTLEMENT_HOURS * 3600_000);
      const due = tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.status, 'completed'), isNull(bookings.settledAt), lte(bookings.completedAt, cutoff)))
        .limit(BATCH)
        .for('update', { skipLocked: true });
      const settled = await tx
        .update(bookings)
        .set({ settledAt: new Date() })
        .where(and(inArray(bookings.id, due), isNull(bookings.settledAt)))
        .returning({ id: bookings.id, providerId: bookings.providerId });
      for (const b of settled) {
        const [credit] = await tx
          .update(providerLedger)
          .set({ status: 'settled' })
          .where(and(eq(providerLedger.bookingId, b.id), eq(providerLedger.type, 'booking_credit'), eq(providerLedger.status, 'pending')))
          .returning({ amount: providerLedger.amount });
        if (!credit) continue;
        await tx
          .update(providers)
          .set({
            pendingBalance: sql`${providers.pendingBalance} - ${credit.amount}`,
            availableBalance: sql`${providers.availableBalance} + ${credit.amount}`,
          })
          .where(eq(providers.id, b.providerId));
      }
      if (settled.length) this.logger.log(`settled ${settled.length} bookings`);
    });
  }
}

import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ENV, type Env } from '../config/env.js';
import { hmacSha256, randomToken, safeEqual } from '../common/crypto.util.js';
import { toSar } from '../common/money.js';
import { type Database, type Tx, isUniqueViolation } from '../db/database.js';
import { bookings, payments, providerLedger, providers, webhookEvents } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { PAYMENT_GATEWAY, type PaymentGateway } from './payment.gateway.js';

const SIGNATURE_TOLERANCE_S = 300;

export const webhookEventSchema = z.strictObject({
  id: z.string().min(8).max(100),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.strictObject({
    gatewayRef: z.string().min(8).max(100),
    amount: z.number().int().positive(),
    currency: z.string().length(3),
    failureReason: z.string().max(200).optional(),
  }),
});
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

type Method = 'apple_pay' | 'mada' | 'card' | 'tabby';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Starts a payment for the customer's accepted booking. The amount is the
   * booking's server-computed total: the client sends only the method.
   * The same Idempotency-Key returns the same payment.
   */
  async initiate(userId: string, bookingId: string, method: Method, idempotencyKey: string) {
    const [existing] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.customerId, userId), eq(payments.idempotencyKey, idempotencyKey)))
      .limit(1);
    if (existing) {
      if (existing.bookingId !== bookingId) throw new ConflictException('Idempotency-Key was used for another booking');
      return this.paymentView(existing, null);
    }

    const [booking] = await this.db
      .select()
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.customerId, userId)))
      .limit(1);
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'accepted') throw new ConflictException(`Booking is ${booking.status}`);
    if (!booking.paymentDeadline || booking.paymentDeadline <= new Date()) {
      throw new ConflictException('The payment time for this booking has expired');
    }

    const paymentId = crypto.randomUUID();
    const charge = await this.gateway.createCharge({
      paymentId,
      amount: booking.totalAmount,
      currency: 'SAR',
      method,
      description: `Gazal booking ${booking.code}`,
    });
    try {
      const [payment] = await this.db
        .insert(payments)
        .values({
          id: paymentId,
          bookingId: booking.id,
          customerId: userId,
          amount: booking.totalAmount,
          method,
          gatewayRef: charge.gatewayRef,
          idempotencyKey,
        })
        .returning();
      return this.paymentView(payment, charge.checkout);
    } catch (error) {
      if (isUniqueViolation(error, 'payments_idem_uq')) throw new ConflictException('Duplicate request, retry with the same key');
      throw error;
    }
  }

  /**
   * Verifies `X-Gazal-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "t.rawBody")>`
   * over the exact bytes received, refuses stale timestamps (replay), and
   * processes each event id once.
   */
  async handleWebhook(rawBody: Buffer | undefined, signatureHeader: string | undefined) {
    if (!rawBody || !signatureHeader) throw new UnauthorizedException('Missing signature');
    const parts = Object.fromEntries(
      signatureHeader.split(',').map((kv) => {
        const i = kv.indexOf('=');
        return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
      }),
    );
    const t = Number(parts.t);
    if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > SIGNATURE_TOLERANCE_S || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) {
      throw new UnauthorizedException('Invalid signature');
    }
    const expected = hmacSha256(this.env.PAYMENT_WEBHOOK_SECRET, `${t}.${rawBody.toString('utf8')}`);
    if (!safeEqual(expected, parts.v1)) throw new UnauthorizedException('Invalid signature');

    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Malformed event');
    }
    const parsed = webhookEventSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestException('Malformed event');
    return this.processEvent(parsed.data);
  }

  /** Development helper: signs and delivers a success event exactly like the gateway would. */
  async mockConfirm(userId: string, paymentId: string) {
    if (this.env.PAYMENT_PROVIDER !== 'mock' || this.env.NODE_ENV === 'production') throw new NotFoundException();
    const [payment] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.customerId, userId)))
      .limit(1);
    if (!payment) throw new NotFoundException();
    const body = Buffer.from(
      JSON.stringify({
        id: `evt_${randomToken(12)}`,
        type: 'payment.succeeded',
        data: { gatewayRef: payment.gatewayRef, amount: payment.amount, currency: payment.currency },
      }),
    );
    const t = Math.floor(Date.now() / 1000);
    return this.handleWebhook(body, `t=${t},v1=${hmacSha256(this.env.PAYMENT_WEBHOOK_SECRET, `${t}.${body.toString('utf8')}`)}`);
  }

  private async processEvent(event: WebhookEvent) {
    return this.db.transaction(async (tx) => {
      const inserted = await tx.insert(webhookEvents).values({ id: event.id }).onConflictDoNothing().returning();
      if (inserted.length === 0) return { received: true, duplicate: true };

      const [payment] = await tx
        .select()
        .from(payments)
        .where(eq(payments.gatewayRef, event.data.gatewayRef))
        .for('update')
        .limit(1);
      if (!payment) {
        this.logger.warn({ msg: 'webhook for unknown payment', eventId: event.id });
        return { received: true };
      }
      if (payment.status !== 'initiated') return { received: true }; // already final: idempotent

      if (event.type === 'payment.failed') {
        await tx
          .update(payments)
          .set({ status: 'failed', failureReason: event.data.failureReason ?? 'failed' })
          .where(eq(payments.id, payment.id));
        await this.notifications.notifyAdmins(
          { kind: 'payment_failed', title: 'فشلت عملية دفع', body: `${toSar(payment.amount)} ر.س · ${event.data.failureReason ?? 'رفضتها بوابة الدفع'}`, bookingId: payment.bookingId },
          tx,
        );
        return { received: true };
      }

      // The gateway must have charged exactly what we asked for (price manipulation / partial payment).
      if (event.data.amount !== payment.amount || event.data.currency !== payment.currency) {
        await tx.update(payments).set({ status: 'failed', failureReason: 'amount_mismatch' }).where(eq(payments.id, payment.id));
        await this.audit.record(
          {
            action: 'payment.amount_mismatch',
            entityType: 'payment',
            entityId: payment.id,
            metadata: { expected: payment.amount, received: event.data.amount, currency: event.data.currency },
          },
          tx,
        );
        await this.notifications.notifyAdmins(
          { kind: 'payment_failed', title: 'دفع مرفوض: المبلغ لا يطابق', body: `المتوقع ${toSar(payment.amount)} ر.س · المستلم ${toSar(event.data.amount)} ر.س`, bookingId: payment.bookingId },
          tx,
        );
        return { received: true };
      }

      await this.markPaid(tx, payment);
      return { received: true };
    });
  }

  /** Booking accepted → paid, provider credited (pending), both notified. A late payment is flagged for refund instead. */
  private async markPaid(tx: Tx, payment: typeof payments.$inferSelect) {
    const now = new Date();
    const [booking] = await tx
      .update(bookings)
      .set({ status: 'paid', paidAt: now, paymentMethod: payment.method })
      .where(and(eq(bookings.id, payment.bookingId), eq(bookings.status, 'accepted')))
      .returning();

    if (!booking) {
      // Expired or cancelled while the customer was paying: the money goes back.
      await tx.update(payments).set({ status: 'refund_pending', failureReason: 'booking_not_payable' }).where(eq(payments.id, payment.id));
      await this.audit.record({ action: 'payment.late_refund', entityType: 'payment', entityId: payment.id, metadata: { amount: payment.amount } }, tx);
      await this.notifications.notify(
        {
          userId: payment.customerId,
          role: 'customer',
          kind: 'payment_refund',
          title: 'سيتم استرداد المبلغ',
          body: 'وصل الدفع بعد انتهاء مهلة الحجز، وسيُعاد المبلغ إلى وسيلة الدفع.',
          bookingId: payment.bookingId,
        },
        tx,
      );
      await this.notifications.notifyAdmins(
        { kind: 'refund_pending', title: 'استرداد بانتظار التنفيذ', body: `${toSar(payment.amount)} ر.س · وصل الدفع بعد انتهاء مهلة الحجز`, bookingId: payment.bookingId },
        tx,
      );
      return;
    }

    await tx.update(payments).set({ status: 'succeeded' }).where(eq(payments.id, payment.id));
    await tx
      .update(providers)
      .set({ pendingBalance: sql`${providers.pendingBalance} + ${booking.providerNetPayout}` })
      .where(eq(providers.id, booking.providerId));
    await tx.insert(providerLedger).values({
      providerId: booking.providerId,
      bookingId: booking.id,
      type: 'booking_credit',
      amount: booking.providerNetPayout,
      status: 'pending',
      description: `حجز ${booking.code}`,
    });
    await this.audit.record({ action: 'payment.succeeded', entityType: 'payment', entityId: payment.id, metadata: { amount: payment.amount } }, tx);
    await this.notifications.notifyAdmins(
      { kind: 'payment_succeeded', title: 'دفعة جديدة', body: `${toSar(payment.amount)} ر.س · الحجز ${booking.code}`, bookingId: booking.id },
      tx,
    );

    const [prov] = await tx.select({ ownerUserId: providers.ownerUserId }).from(providers).where(eq(providers.id, booking.providerId)).limit(1);
    await this.notifications.notify(
      [
        {
          userId: booking.customerId,
          role: 'customer',
          kind: 'payment_succeeded',
          title: 'تم تأكيد حجزك',
          body: `تم الدفع بنجاح (${toSar(payment.amount)} ر.س) للحجز ${booking.code}`,
          bookingId: booking.id,
        },
        ...(prov
          ? [{ userId: prov.ownerUserId, role: 'provider' as const, kind: 'booking_paid', title: 'حجز مؤكد', body: `دفع العميل الحجز ${booking.code} — أسند الفريق`, bookingId: booking.id }]
          : []),
      ],
      tx,
    );
  }

  async status(userId: string, paymentId: string) {
    const [payment] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.customerId, userId)))
      .limit(1);
    if (!payment) throw new NotFoundException();
    return this.paymentView(payment, null);
  }

  private paymentView(p: typeof payments.$inferSelect, checkout: Record<string, unknown> | null) {
    return {
      id: p.id,
      bookingId: p.bookingId,
      amount: toSar(p.amount),
      currency: p.currency,
      method: p.method,
      status: p.status,
      ...(checkout && { checkout }),
      createdAt: p.createdAt,
    };
  }
}


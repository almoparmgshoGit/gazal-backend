import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { randomInt } from 'node:crypto';
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { AuthUser } from '../auth/auth-user.js';
import { toSar } from '../common/money.js';
import type { PageQuery } from '../common/schemas.js';
import { addDays, dayOfWeek, minutesFromNow, TIMEZONE, todayInRiyadh } from '../common/time.js';
import { type Database, type DbOrTx, type Tx, isUniqueViolation, LOCK_NS, tryXactLock } from '../db/database.js';
import {
  bookingAssignments,
  bookings,
  payments,
  providerAddOns,
  providerBusyDates,
  providerLedger,
  providerPackages,
  providers,
  providerSchedule,
  reviews,
  teamMembers,
  users,
} from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { BookingAccessService, type Booking, type BookingParticipant } from './booking-access.service.js';
import {
  ACTIVE_STATUSES,
  ADMIN_CANCELLABLE,
  CONFIRMED_STATUSES,
  PAST_STATUSES,
  requiredStatusFor,
  type AdminStatusTarget,
  type ProgressTarget,
} from './booking-state.js';
import { bookingView } from './booking.view.js';
import type { CreateBooking, RatingInput, RejectBooking } from './bookings.schemas.js';
import { DiscountsService } from './discounts.service.js';
import { priceBooking, type PriceBreakdown } from './pricing.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';

const MAX_OPEN_REQUESTS_PER_CUSTOMER = 5;
export { ADMIN_CANCELLABLE };
const MIN_LEAD_MINUTES = 180; // same-day bookings need 3 hours' notice
const MAX_DAYS_AHEAD = 365;
const FREE_CANCEL_DAYS_BEFORE = 2; // paid bookings: cancellable with refund until 2 days before
/** A worker's task is still on while the booking is in one of these (workers never see pending ones). */
const WORKER_ACTIVE_STATUSES: Booking['status'][] = ['accepted', 'paid', 'onTheWay', 'arrived', 'inProgress'];

const hhmmNowInRiyadh = () =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());

type Prepared = {
  provider: typeof providers.$inferSelect;
  pkg: typeof providerPackages.$inferSelect | null;
  addOns: (typeof providerAddOns.$inferSelect)[];
  durationHours: number;
};

@Injectable()
export class BookingsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly access: BookingAccessService,
    private readonly discounts: DiscountsService,
    private readonly config: PlatformConfigService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeBus,
  ) {}

  // ───────────────────────────── Customer: quote & create ─────────────────────────────

  async quote(user: AuthUser, input: CreateBooking) {
    const prepared = await this.prepare(user, input, this.db);
    const cfg = await this.config.get();
    const base = this.price(prepared, input, 0, cfg);
    const discountValue = input.discountCode
      ? await this.discounts.peek(this.db, input.discountCode, { userId: user.id, subtotal: base.subtotal, category: prepared.provider.category })
      : 0;
    return breakdownView(this.price(prepared, input, discountValue, cfg));
  }

  async create(user: AuthUser, input: CreateBooking, idempotencyKey: string | undefined) {
    if (user.customerPausedAt) {
      throw new ForbiddenException({ message: 'Your account is paused after repeated unpaid bookings', code: 'customer_paused' });
    }
    if (idempotencyKey) {
      const existing = await this.findByIdempotencyKey(user.id, idempotencyKey);
      if (existing) return this.viewFor(user.id, existing.id);
    }

    for (let attempt = 0; ; attempt++) {
      try {
        const booking = await this.db.transaction(async (tx) => {
          // One booking creation per customer at a time: the open-request cap and duplicate checks can't be raced.
          if (!(await tryXactLock(tx, LOCK_NS.booking, user.id))) {
            throw new ConflictException('Another booking request is in progress; retry shortly');
          }
          // A request with the same key may have committed just before we got the lock.
          if (idempotencyKey) {
            const [same] = await tx
              .select({ id: bookings.id })
              .from(bookings)
              .where(and(eq(bookings.customerId, user.id), eq(bookings.idempotencyKey, idempotencyKey)))
              .limit(1);
            if (same) return same;
          }
          const [{ open }] = await tx
            .select({ open: sql<number>`count(*)::int` })
            .from(bookings)
            .where(and(eq(bookings.customerId, user.id), inArray(bookings.status, ['pending', 'accepted'])));
          if (open >= MAX_OPEN_REQUESTS_PER_CUSTOMER) {
            throw new ConflictException('Too many open booking requests; complete or cancel some first');
          }
          const [duplicate] = await tx
            .select({ id: bookings.id })
            .from(bookings)
            .where(
              and(
                eq(bookings.customerId, user.id),
                eq(bookings.providerId, input.providerId),
                eq(bookings.eventDate, input.eventDate),
                inArray(bookings.status, ['pending', 'accepted']),
              ),
            )
            .limit(1);
          if (duplicate) throw new ConflictException('You already have an open request with this provider for that date');

          const prepared = await this.prepare(user, input, tx);
          const cfg = await this.config.get(tx);
          const subtotal = this.price(prepared, input, 0, cfg).subtotal;
          const discountValue = input.discountCode
            ? await this.discounts.reserve(tx, input.discountCode, { userId: user.id, subtotal, category: prepared.provider.category })
            : 0;
          const price = this.price(prepared, input, discountValue, cfg);

          const [created] = await tx
            .insert(bookings)
            .values({
              code: `DY-${randomInt(100_000, 1_000_000)}`,
              customerId: user.id,
              providerId: prepared.provider.id,
              idempotencyKey: idempotencyKey ?? null,
              eventDate: input.eventDate,
              startTime: input.startTime,
              durationHours: prepared.durationHours,
              venueName: input.venueName,
              districtName: input.districtName,
              venueLat: input.venueLat ?? null,
              venueLng: input.venueLng ?? null,
              notes: input.notes,
              guestCount: input.guestCount ?? null,
              gender: input.gender ?? null,
              qahwajiCount: prepared.provider.pricingModel === 'staff_capacity' ? input.qahwajiCount : 0,
              sabbabCount: prepared.provider.pricingModel === 'staff_capacity' ? input.sabbabCount : 0,
              packageId: prepared.pkg?.id ?? null,
              packageName: prepared.pkg?.name ?? null,
              addOns: prepared.addOns.map((a) => ({ id: a.id, name: a.name, price: a.price })),
              discountCode: discountValue > 0 ? input.discountCode : null,
              ...price,
              responseDeadline: minutesFromNow(cfg.providerResponseMinutes),
            })
            .returning();
          if (discountValue > 0 && input.discountCode) {
            await this.discounts.redeem(tx, input.discountCode, user.id, created.id);
          }
          await this.notifications.notify(
            {
              userId: prepared.provider.ownerUserId,
              role: 'provider',
              kind: 'booking_request',
              title: 'طلب حجز جديد',
              body: `طلب جديد ليوم ${created.eventDate} — لديك ${cfg.providerResponseMinutes} دقائق للرد`,
              bookingId: created.id,
            },
            tx,
          );
          await this.notifications.notifyAdmins(
            {
              kind: 'booking_new',
              title: `حجز جديد: ${prepared.provider.displayName}`,
              body: `${created.code} · ليوم ${created.eventDate} · ${toSar(created.totalAmount)} ر.س`,
              bookingId: created.id,
            },
            tx,
          );
          return created;
        });
        return this.viewFor(user.id, booking.id);
      } catch (error) {
        if (isUniqueViolation(error, 'bookings_code_uq') && attempt < 3) continue;
        if (isUniqueViolation(error, 'bookings_idem_uq') && idempotencyKey) {
          const existing = await this.findByIdempotencyKey(user.id, idempotencyKey);
          if (existing) return this.viewFor(user.id, existing.id);
        }
        throw error;
      }
    }
  }

  /** Validates everything about the request against the provider's current, server-side data. */
  private async prepare(user: AuthUser, input: CreateBooking, db: DbOrTx): Promise<Prepared> {
    const [provider] = await db
      .select()
      .from(providers)
      .where(and(eq(providers.id, input.providerId), eq(providers.status, 'approved')))
      .limit(1);
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.ownerUserId === user.id) throw new BadRequestException('You cannot book your own service');

    const today = todayInRiyadh();
    if (input.eventDate < today || input.eventDate > addDays(today, MAX_DAYS_AHEAD)) {
      throw new BadRequestException(['eventDate: must be within the next year']);
    }
    if (input.eventDate === today) {
      const [h, m] = hhmmNowInRiyadh().split(':').map(Number);
      const [sh, sm] = input.startTime.split(':').map(Number);
      if (sh * 60 + sm - (h * 60 + m) < MIN_LEAD_MINUTES) {
        throw new BadRequestException(['startTime: same-day bookings need at least 3 hours notice']);
      }
    }

    const [busy] = await db
      .select({ date: providerBusyDates.date })
      .from(providerBusyDates)
      .where(and(eq(providerBusyDates.providerId, provider.id), eq(providerBusyDates.date, input.eventDate)))
      .limit(1);
    const [taken] = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(eq(bookings.providerId, provider.id), eq(bookings.eventDate, input.eventDate), inArray(bookings.status, CONFIRMED_STATUSES)),
      )
      .limit(1);
    if (busy || taken) throw new ConflictException('The provider is not available on this date');

    const [day] = await db
      .select()
      .from(providerSchedule)
      .where(and(eq(providerSchedule.providerId, provider.id), eq(providerSchedule.dayOfWeek, dayOfWeek(input.eventDate))))
      .limit(1);
    if (day && (!day.enabled || input.startTime < day.fromTime || input.startTime >= day.toTime)) {
      throw new ConflictException('The provider does not work at this time');
    }

    let pkg: Prepared['pkg'] = null;
    let durationHours: number;
    if (provider.pricingModel === 'packages') {
      if (!input.packageId) throw new BadRequestException(['packageId: is required']);
      [pkg] = await db
        .select()
        .from(providerPackages)
        .where(
          and(eq(providerPackages.id, input.packageId), eq(providerPackages.providerId, provider.id), eq(providerPackages.isActive, true)),
        )
        .limit(1);
      if (!pkg) throw new BadRequestException(['packageId: unknown package']);
      durationHours = pkg.hours;
    } else {
      if (input.packageId) throw new BadRequestException(['packageId: this provider prices by staff']);
      if (input.qahwajiCount + input.sabbabCount < 1) throw new BadRequestException('Choose at least one staff member');
      if (input.qahwajiCount > provider.qahwajiCapacity || input.sabbabCount > provider.sabbabCapacity) {
        throw new BadRequestException('Requested staff exceeds the provider capacity');
      }
      // Same rule as the catalog's staff filter: every requested role must have a price.
      if ((input.qahwajiCount > 0 && provider.qahwajiUnitPrice <= 0) || (input.sabbabCount > 0 && provider.sabbabUnitPrice <= 0)) {
        throw new BadRequestException('A requested staff role is not offered by this provider');
      }
      durationHours = input.durationHours ?? 4;
    }

    const addOns = input.addOnIds.length
      ? await db
          .select()
          .from(providerAddOns)
          .where(
            and(
              inArray(providerAddOns.id, input.addOnIds),
              eq(providerAddOns.providerId, provider.id),
              eq(providerAddOns.isActive, true),
              eq(providerAddOns.hiddenFromCustomer, false),
            ),
          )
      : [];
    if (addOns.length !== input.addOnIds.length) throw new BadRequestException(['addOnIds: unknown add-on']);

    return { provider, pkg, addOns, durationHours };
  }

  private price(p: Prepared, input: CreateBooking, discountValue: number, cfg: { serviceFee: number; vatRateBps: number; commissionRateBps: number }) {
    try {
      return this.priceUnchecked(p, input, discountValue, cfg);
    } catch (error) {
      // e.g. a zero subtotal (a free staff role in legacy data): a bad request, not a 500.
      if (error instanceof RangeError) throw new BadRequestException('This selection cannot be priced');
      throw error;
    }
  }

  private priceUnchecked(p: Prepared, input: CreateBooking, discountValue: number, cfg: { serviceFee: number; vatRateBps: number; commissionRateBps: number }) {
    return priceBooking({
      pricingModel: p.provider.pricingModel,
      packagePrice: p.pkg?.price ?? null,
      staff: {
        qahwajiCount: input.qahwajiCount,
        qahwajiUnitPrice: p.provider.qahwajiUnitPrice,
        sabbabCount: input.sabbabCount,
        sabbabUnitPrice: p.provider.sabbabUnitPrice,
      },
      addOnPrices: p.addOns.map((a) => a.price),
      discountValue,
      config: cfg,
    });
  }

  // ───────────────────────────── Provider decisions ─────────────────────────────

  async accept(user: AuthUser, bookingId: string) {
    const provider = await this.ownProvider(user.id);
    if (provider.status !== 'approved') {
      throw new ForbiddenException({ message: `Provider profile is ${provider.status}`, code: `provider_${provider.status}` });
    }
    const cfg = await this.config.get();
    try {
      const booking = await this.db.transaction(async (tx) => {
        const [b] = await tx
          .update(bookings)
          .set({ status: 'accepted', acceptedAt: new Date(), paymentDeadline: minutesFromNow(cfg.customerPaymentMinutes) })
          .where(
            and(
              eq(bookings.id, bookingId),
              eq(bookings.providerId, provider.id),
              eq(bookings.status, 'pending'),
              gt(bookings.responseDeadline, new Date()),
            ),
          )
          .returning();
        if (!b) await this.explainNoTransition(tx, bookingId, provider.id, 'pending');
        await this.notifications.notify(
          {
            userId: b.customerId,
            role: 'customer',
            kind: 'booking_accepted',
            title: 'تم قبول طلبك',
            body: `أكمل الدفع خلال ${cfg.customerPaymentMinutes} دقائق لتأكيد الحجز ${b.code}`,
            bookingId: b.id,
          },
          tx,
        );
        return b;
      });
      return this.viewFor(user.id, booking.id);
    } catch (error) {
      if (isUniqueViolation(error, 'bookings_provider_day_confirmed_uq')) {
        throw new ConflictException('You already have a confirmed booking on this date');
      }
      throw error;
    }
  }

  /** Rejecting counts toward the 30-day limit; going past it pauses the provider. */
  async reject(user: AuthUser, bookingId: string, input: RejectBooking) {
    const provider = await this.ownProvider(user.id);
    const cfg = await this.config.get();
    const result = await this.db.transaction(async (tx) => {
      const now = new Date();
      const [b] = await tx
        .update(bookings)
        .set({ status: 'rejected', rejectedAt: now, rejectionReason: input.reason })
        .where(and(eq(bookings.id, bookingId), eq(bookings.providerId, provider.id), eq(bookings.status, 'pending')))
        .returning();
      if (!b) await this.explainNoTransition(tx, bookingId, provider.id, 'pending');
      await this.discounts.release(tx, b.id);
      if (input.markDayBusy) {
        await tx.insert(providerBusyDates).values({ providerId: provider.id, date: b.eventDate }).onConflictDoNothing();
      }

      const [{ rejections }] = await tx
        .select({ rejections: sql<number>`count(*)::int` })
        .from(bookings)
        .where(
          and(
            eq(bookings.providerId, provider.id),
            eq(bookings.status, 'rejected'),
            gt(bookings.rejectedAt, new Date(now.getTime() - 30 * 24 * 3600_000)),
          ),
        );
      let paused = false;
      if (rejections > cfg.maxProviderRejections30Days) {
        const updated = await tx
          .update(providers)
          .set({ status: 'paused', pausedAt: now })
          .where(and(eq(providers.id, provider.id), eq(providers.status, 'approved')))
          .returning({ id: providers.id });
        paused = updated.length > 0;
      }

      await this.notifications.notify(
        [
          {
            userId: b.customerId,
            role: 'customer',
            kind: 'booking_rejected',
            title: 'تعذّر قبول طلبك',
            body: `اعتذر مقدم الخدمة عن الحجز ${b.code}. يمكنك اختيار مقدم آخر.`,
            bookingId: b.id,
          },
          ...(paused
            ? [
                {
                  userId: provider.ownerUserId,
                  role: 'provider' as const,
                  kind: 'provider_paused',
                  title: 'تم إيقاف حسابك مؤقتًا',
                  body: 'تجاوزت الحد المسموح من رفض الطلبات خلال ٣٠ يومًا. تواصل مع الدعم.',
                },
              ]
            : []),
        ],
        tx,
      );
      if (paused) {
        await this.notifications.notifyAdmins(
          { kind: 'provider_auto_paused', title: `إيقاف تلقائي: ${provider.displayName}`, body: `تجاوز حد الرفض (${rejections} خلال ٣٠ يومًا)` },
          tx,
        );
      }
      return { id: b.id, paused, rejectionsLast30Days: rejections };
    });
    return { ...(await this.viewFor(user.id, result.id)), providerPaused: result.paused, rejectionsLast30Days: result.rejectionsLast30Days };
  }

  // ───────────────────────────── Customer cancel & rating ─────────────────────────────

  async cancel(user: AuthUser, bookingId: string, reason: string) {
    const p = await this.access.requireParticipant(user.id, bookingId);
    if (p.role !== 'customer') throw new NotFoundException('Booking not found');

    await this.db.transaction(async (tx) => {
      const now = new Date();
      const [b] = await tx
        .update(bookings)
        .set({ status: 'cancelled', cancelledAt: now, cancellationReason: reason, cancelledBy: 'customer' })
        .where(and(eq(bookings.id, bookingId), eq(bookings.customerId, user.id), inArray(bookings.status, ['pending', 'accepted'])))
        .returning();
      if (b) {
        await this.discounts.release(tx, b.id);
        await this.notifyProviderOwner(tx, b, 'booking_cancelled', 'تم إلغاء حجز', `ألغى العميل الحجز ${b.code}`);
        await notifyAssignedWorkers(tx, this.notifications, b);
        return;
      }

      // Paid: cancellable with a refund until FREE_CANCEL_DAYS_BEFORE days before the event.
      const latest = addDays(todayInRiyadh(), FREE_CANCEL_DAYS_BEFORE);
      const [paid] = await tx
        .update(bookings)
        .set({ status: 'cancelled', cancelledAt: now, cancellationReason: reason, cancelledBy: 'customer' })
        .where(
          and(
            eq(bookings.id, bookingId),
            eq(bookings.customerId, user.id),
            eq(bookings.status, 'paid'),
            gt(bookings.eventDate, latest),
          ),
        )
        .returning();
      if (!paid) {
        const current = p.booking.status;
        if (current === 'paid') throw new ConflictException('Too close to the event to cancel online; contact support');
        throw new ConflictException(`A ${current} booking cannot be cancelled`);
      }
      await this.refundPaid(tx, paid);
      await this.discounts.release(tx, paid.id);
      await this.notifyProviderOwner(tx, paid, 'booking_cancelled', 'تم إلغاء حجز مدفوع', `ألغى العميل الحجز ${paid.code} وسيتم استرداد المبلغ`);
      await notifyAssignedWorkers(tx, this.notifications, paid);
      await this.audit.record(
        { actorUserId: user.id, action: 'booking.cancelled_paid', entityType: 'booking', entityId: paid.id, metadata: { total: paid.totalAmount } },
        tx,
      );
    });
    return this.viewFor(user.id, bookingId);
  }

  /**
   * Money side of cancelling a paid booking: the successful payment is flagged
   * for refund (an admin marks it refunded after the transfer), and the
   * provider's pending credit is reversed (the CHECK constraint keeps the
   * balance non-negative). Run inside the cancelling transaction.
   */
  private async refundPaid(tx: Tx, b: Booking) {
    const refunded = await tx
      .update(payments)
      .set({ status: 'refund_pending' })
      .where(and(eq(payments.bookingId, b.id), eq(payments.status, 'succeeded')))
      .returning({ id: payments.id });
    const reversed = await tx
      .update(providerLedger)
      .set({ status: 'cancelled' })
      .where(and(eq(providerLedger.bookingId, b.id), eq(providerLedger.type, 'booking_credit'), eq(providerLedger.status, 'pending')))
      .returning({ amount: providerLedger.amount });
    if (reversed.length) {
      await tx
        .update(providers)
        .set({ pendingBalance: sql`${providers.pendingBalance} - ${reversed[0].amount}` })
        .where(eq(providers.id, b.providerId));
    }
    return { refundPaymentId: refunded[0]?.id ?? null, creditReversed: reversed.length > 0 };
  }

  /**
   * Operations cancels a booking that hasn't finished (any status before
   * completed). Same state machine as the customer's cancel: one guarded
   * UPDATE; a paid booking's payment goes to refund_pending and the
   * provider's pending credit is reversed; the discount use is released;
   * both sides are notified. Completed bookings can't be cancelled (their
   * credit may already be settled).
   */
  async adminCancel(actor: { id: string; ip?: string }, bookingId: string, reason: string) {
    return this.db.transaction(async (tx) => {
      const [b] = await tx
        .update(bookings)
        .set({ status: 'cancelled', cancelledAt: new Date(), cancellationReason: reason, cancelledBy: 'admin' })
        .where(and(eq(bookings.id, bookingId), inArray(bookings.status, ADMIN_CANCELLABLE)))
        .returning();
      if (!b) {
        const [current] = await tx.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, bookingId)).limit(1);
        if (!current) throw new NotFoundException('Booking not found');
        throw new ConflictException(`A ${current.status} booking cannot be cancelled`);
      }
      const wasPaid = b.paidAt !== null;
      const money = wasPaid ? await this.refundPaid(tx, b) : { refundPaymentId: null, creditReversed: false };
      await this.discounts.release(tx, b.id);
      await this.notifications.notify(
        {
          userId: b.customerId,
          role: 'customer',
          kind: 'booking_cancelled',
          title: 'تم إلغاء الحجز',
          body: wasPaid ? `ألغت إدارة جزل الحجز ${b.code} وسيتم استرداد المبلغ كاملًا` : `ألغت إدارة جزل الحجز ${b.code}`,
          bookingId: b.id,
        },
        tx,
      );
      await this.notifyProviderOwner(tx, b, 'booking_cancelled', 'تم إلغاء حجز', `ألغت إدارة جزل الحجز ${b.code}: ${reason}`);
      await notifyAssignedWorkers(tx, this.notifications, b);
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.booking_cancelled',
          entityType: 'booking',
          entityId: b.id,
          metadata: { reason, wasPaid, total: b.totalAmount, refundPaymentId: money.refundPaymentId },
          ip: actor.ip,
        },
        tx,
      );
      return { id: b.id, status: b.status, refundPending: !!money.refundPaymentId, creditReversed: money.creditReversed };
    });
  }

  async rate(user: AuthUser, bookingId: string, input: RatingInput) {
    await this.db.transaction(async (tx) => {
      const [b] = await tx
        .update(bookings)
        .set({ rated: true })
        .where(and(eq(bookings.id, bookingId), eq(bookings.customerId, user.id), eq(bookings.status, 'completed'), eq(bookings.rated, false)))
        .returning();
      if (!b) {
        const p = await this.access.participant(user.id, bookingId, tx);
        if (!p || p.role !== 'customer') throw new NotFoundException('Booking not found');
        throw new ConflictException(p.booking.rated ? 'Already rated' : 'Only completed bookings can be rated');
      }
      await tx.insert(reviews).values({
        bookingId: b.id,
        providerId: b.providerId,
        customerId: user.id,
        rating: input.rating,
        tags: input.tags,
        comment: input.comment,
        anonymous: input.anonymous,
      });
      await tx
        .update(providers)
        .set({ ratingSum: sql`${providers.ratingSum} + ${input.rating}`, ratingCount: sql`${providers.ratingCount} + 1` })
        .where(eq(providers.id, b.providerId));
      await this.realtime.publish({ t: 'provider.changed', providerId: b.providerId }, tx); // new rating and review
      await this.notifyProviderOwner(tx, b, 'new_review', 'تقييم جديد', `حصلت على ${input.rating} نجوم على الحجز ${b.code}`);
      await this.notifications.notifyAdmins(
        {
          kind: input.rating <= 2 ? 'review_low' : 'review_new',
          title: input.rating <= 2 ? `تقييم منخفض (${input.rating}★) يحتاج مراجعة` : `تقييم جديد (${input.rating}★)`,
          body: input.comment ? `${b.code} · ${input.comment.slice(0, 80)}` : `على الحجز ${b.code}`,
          bookingId: b.id,
        },
        tx,
      );
    });
    return { ok: true };
  }

  // ───────────────────────────── Field progress & team ─────────────────────────────

  /**
   * One step forward in the field workflow, by the provider or an assigned
   * worker allowed to update status. Starting the trip needs the event day.
   */
  async progress(user: AuthUser, bookingId: string, target: ProgressTarget) {
    const p = await this.access.requireParticipant(user.id, bookingId);
    if (p.role === 'customer') throw new ForbiddenException('Only the provider team updates progress');
    if (p.role === 'worker' && !p.member.canUpdateStatus) throw new ForbiddenException('You are not allowed to update this booking');
    if (target === 'onTheWay' && p.booking.eventDate > todayInRiyadh()) {
      // A worker who may not see the schedule doesn't learn the day from the error either.
      if (p.role === 'worker' && !p.member.canViewScheduleAndLocation) throw new ConflictException('This booking cannot be updated right now');
      throw new ConflictException('The event has not started yet');
    }
    const updated = await this.db.transaction(async (tx) => {
      const b = await this.advance(tx, bookingId, target, p.booking.providerId);
      if (!b) throw new ConflictException(`Booking must be ${requiredStatusFor(target)} to become ${target}`);
      return b;
    });
    return this.viewFor(user.id, updated.id);
  }

  /**
   * Operations sets a booking's status from the dashboard (`adminStatusTargets`
   * in booking-state.ts): the next field step, with exactly the team's effects
   * (same guarded UPDATE, timestamp and customer notification via `advance`),
   * plus a note to the provider and an audit entry; or a cancellation, which is
   * `adminCancel` (refund flag, credit reversal, discount release). Money only
   * moves where the team's path or the cancel path moves it: `paid` is never a
   * target, and completing leaves the pending credit to the settlement job.
   */
  async adminSetStatus(actor: { id: string; ip?: string }, bookingId: string, target: AdminStatusTarget, reason: string) {
    if (target === 'cancelled') return this.adminCancel(actor, bookingId, reason);
    const from = requiredStatusFor(target);
    return this.db.transaction(async (tx) => {
      const b = await this.advance(tx, bookingId, target);
      if (!b) {
        const [current] = await tx.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, bookingId)).limit(1);
        if (!current) throw new NotFoundException('Booking not found');
        if (target === 'onTheWay' && current.status === from) throw new ConflictException('The event has not started yet');
        throw new ConflictException(`Booking is ${current.status}; it must be ${from} to become ${target}`);
      }
      await this.notifyProviderOwner(tx, b, `booking_${target}`, 'تحديث حالة حجز', `حدّثت إدارة جزل حالة الحجز ${b.code}: ${reason}`);
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.booking_status_changed',
          entityType: 'booking',
          entityId: b.id,
          metadata: { from, to: target, reason },
          ip: actor.ip,
        },
        tx,
      );
      return { id: b.id, status: b.status, previousStatus: from };
    });
  }

  /**
   * One field step: a single guarded UPDATE (status and its timestamp; the
   * trip can't start before the event day) and the customer's notification,
   * in the caller's transaction. `providerId` scopes it to the team's own
   * provider. Null when the booking isn't in the step's required status.
   */
  private async advance(tx: Tx, bookingId: string, target: ProgressTarget, providerId?: string): Promise<Booking | null> {
    const from = requiredStatusFor(target);
    const now = new Date();
    const stamp = { onTheWay: { onTheWayAt: now }, arrived: { arrivedAt: now }, inProgress: { startedAt: now }, completed: { completedAt: now } }[target];
    const [b] = await tx
      .update(bookings)
      .set({ status: target, ...stamp })
      .where(
        and(
          eq(bookings.id, bookingId),
          providerId ? eq(bookings.providerId, providerId) : undefined,
          eq(bookings.status, from),
          target === 'onTheWay' ? lte(bookings.eventDate, todayInRiyadh()) : undefined,
        ),
      )
      .returning();
    if (!b) return null;
    const messages: Record<ProgressTarget, [string, string]> = {
      onTheWay: ['الفريق في الطريق', `فريق ${b.code} في الطريق إلى موقعك`],
      arrived: ['وصل الفريق', 'وصل الفريق إلى موقع المناسبة'],
      inProgress: ['بدأت الخدمة', 'بدأ تقديم الخدمة الآن'],
      completed: ['اكتملت الخدمة', 'نتمنى أن تكون الخدمة نالت رضاك — قيّم تجربتك'],
    };
    const [title, body] = messages[target];
    await this.notifications.notify({ userId: b.customerId, role: 'customer', kind: `booking_${target}`, title, body, bookingId: b.id }, tx);
    return b;
  }

  async assignWorkers(user: AuthUser, bookingId: string, teamMemberIds: string[]) {
    const provider = await this.ownProvider(user.id);
    await this.db.transaction(async (tx) => {
      const [b] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.providerId, provider.id)))
        .for('update')
        .limit(1);
      if (!b) throw new NotFoundException('Booking not found');
      if (!['accepted', 'paid', 'onTheWay'].includes(b.status)) throw new ConflictException(`Cannot assign on a ${b.status} booking`);
      // FOR SHARE: a concurrent removal waits for this assignment to commit (and then unassigns it).
      const members = teamMemberIds.length
        ? await tx
            .select({ id: teamMembers.id, userId: teamMembers.userId, canViewSchedule: teamMembers.canViewScheduleAndLocation })
            .from(teamMembers)
            .where(and(inArray(teamMembers.id, teamMemberIds), eq(teamMembers.providerId, provider.id), eq(teamMembers.status, 'active')))
            .for('share')
        : [];
      if (members.length !== teamMemberIds.length) throw new BadRequestException(['teamMemberIds: unknown or inactive member']);
      const previous = await tx
        .delete(bookingAssignments)
        .where(eq(bookingAssignments.bookingId, b.id))
        .returning({ teamMemberId: bookingAssignments.teamMemberId });
      if (members.length) await tx.insert(bookingAssignments).values(members.map((m) => ({ bookingId: b.id, teamMemberId: m.id })));
      // Only members new to this booking are notified (re-saving the list doesn't re-notify everyone),
      // and the event day only goes to those allowed to see the schedule.
      const already = new Set(previous.map((r) => r.teamMemberId));
      await this.notifications.notify(
        members.flatMap((m) =>
          m.userId && !already.has(m.id)
            ? [
                {
                  userId: m.userId,
                  role: 'worker' as const,
                  kind: 'task_assigned',
                  title: 'مهمة جديدة',
                  body: m.canViewSchedule ? `أُسندت إليك مهمة ${b.code} يوم ${b.eventDate}` : `أُسندت إليك مهمة ${b.code}`,
                  bookingId: b.id,
                },
              ]
            : [],
        ),
        tx,
      );
    });
    return this.viewFor(user.id, bookingId);
  }

  // ───────────────────────────── Reads ─────────────────────────────

  async viewFor(userId: string, bookingId: string) {
    const p = await this.access.requireParticipant(userId, bookingId);
    return this.render(p);
  }

  async listForCustomer(userId: string, group: 'active' | 'past' | 'all', { page, limit }: PageQuery) {
    const statusFilter = group === 'active' ? inArray(bookings.status, ACTIVE_STATUSES) : group === 'past' ? inArray(bookings.status, PAST_STATUSES) : undefined;
    const rows = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.customerId, userId), statusFilter))
      .orderBy(desc(bookings.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return { page, items: await Promise.all(rows.map((r) => this.viewFor(userId, r.id))) };
  }

  /**
   * The provider's bookings. `group=upcoming`: open bookings (pending → inProgress)
   * from today on, soonest first; `group=past`: finished ones or earlier dates,
   * newest first. `counts` has every status (for the tabs).
   */
  async listForProvider(
    userId: string,
    { status, group, from, to }: { status?: Booking['status']; group?: 'upcoming' | 'past'; from?: string; to?: string },
    { page, limit }: PageQuery,
  ) {
    const provider = await this.ownProvider(userId);
    const today = todayInRiyadh();
    const groupFilter =
      group === 'upcoming'
        ? and(inArray(bookings.status, ACTIVE_STATUSES), gte(bookings.eventDate, today))
        : group === 'past'
          ? or(inArray(bookings.status, PAST_STATUSES), lt(bookings.eventDate, today))
          : undefined;
    const rows = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, provider.id),
          status ? eq(bookings.status, status) : undefined,
          groupFilter,
          from ? gte(bookings.eventDate, from) : undefined,
          to ? lte(bookings.eventDate, to) : undefined,
        ),
      )
      .orderBy(...(group === 'upcoming' ? [asc(bookings.eventDate), asc(bookings.startTime)] : [desc(bookings.createdAt)]))
      .limit(limit)
      .offset((page - 1) * limit);
    const countRows = await this.db
      .select({ status: bookings.status, n: sql<number>`count(*)::int` })
      .from(bookings)
      .where(eq(bookings.providerId, provider.id))
      .groupBy(bookings.status);
    const counts = Object.fromEntries(countRows.map((r) => [r.status, r.n])) as Partial<Record<Booking['status'], number>>;
    return {
      page,
      pendingCount: counts.pending ?? 0,
      counts,
      items: await Promise.all(rows.map((r) => this.viewFor(userId, r.id))),
    };
  }

  /**
   * The caller's tasks: bookings assigned to their *active* memberships, each
   * shaped by that membership's permissions. One page costs four queries (no
   * per-booking access round trips), plus a count for `total`.
   * Scopes are by status only (a future cancelled booking is never upcoming):
   * `scope=upcoming`: accepted → inProgress, soonest first; `scope=past`:
   * completed, cancelled, expired or rejected, newest first; no scope: all of
   * them, newest event day first.
   */
  async listForWorker(userId: string, { page, limit }: PageQuery, scope?: 'upcoming' | 'past') {
    const where = and(
      eq(teamMembers.userId, userId),
      eq(teamMembers.status, 'active'),
      eq(teamMembers.providerId, bookings.providerId),
      ne(bookings.status, 'pending'),
      scope === 'upcoming'
        ? inArray(bookings.status, WORKER_ACTIVE_STATUSES)
        : scope === 'past'
          ? inArray(bookings.status, PAST_STATUSES)
          : undefined,
    );
    const order =
      scope === 'upcoming'
        ? [asc(bookings.eventDate), asc(bookings.startTime), asc(bookings.id)]
        : [desc(bookings.eventDate), asc(bookings.id)];
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({ booking: bookings, member: teamMembers })
        .from(bookingAssignments)
        .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
        .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
        .where(where)
        .orderBy(...order)
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(bookingAssignments)
        .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
        .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
        .where(where),
    ]);
    if (rows.length === 0) return { page, total, items: [] };

    const bookingIds = rows.map((r) => r.booking.id);
    const [providerRows, customerRows, assignedRows] = await Promise.all([
      this.db
        .select({ id: providers.id, name: providers.displayName, category: providers.category, coverFileId: providers.coverFileId })
        .from(providers)
        .where(inArray(providers.id, [...new Set(rows.map((r) => r.booking.providerId))])),
      this.db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, [...new Set(rows.map((r) => r.booking.customerId))])),
      this.db
        .select({ bookingId: bookingAssignments.bookingId, id: teamMembers.id, name: teamMembers.name, roleTitle: teamMembers.roleTitle })
        .from(bookingAssignments)
        .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
        .where(inArray(bookingAssignments.bookingId, bookingIds)),
    ]);
    const providerById = new Map(providerRows.map((p) => [p.id, p]));
    const customerById = new Map(customerRows.map((c) => [c.id, c]));
    return {
      page,
      total,
      items: rows.map(({ booking: b, member }) => {
        const provider = providerById.get(b.providerId);
        return bookingView(
          b,
          'worker',
          {
            providerName: provider?.name ?? '',
            providerCategory: provider?.category ?? '',
            providerCoverFileId: provider?.coverFileId ?? null,
            customerName: customerById.get(b.customerId)?.name ?? '',
            assigned: assignedRows.filter((a) => a.bookingId === b.id).map(({ id, name, roleTitle }) => ({ id, name, roleTitle })),
          },
          member,
        );
      }),
    };
  }

  private async render(p: BookingParticipant) {
    const b = p.booking;
    const [[provider], [customer], assigned] = await Promise.all([
      this.db
        .select({ name: providers.displayName, category: providers.category, coverFileId: providers.coverFileId })
        .from(providers)
        .where(eq(providers.id, b.providerId))
        .limit(1),
      this.db.select({ name: users.name }).from(users).where(eq(users.id, b.customerId)).limit(1),
      this.db
        .select({ id: teamMembers.id, name: teamMembers.name, roleTitle: teamMembers.roleTitle })
        .from(bookingAssignments)
        .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
        .where(eq(bookingAssignments.bookingId, b.id)),
    ]);
    return bookingView(
      b,
      p.role,
      {
        providerName: provider?.name ?? '',
        providerCategory: provider?.category ?? '',
        providerCoverFileId: provider?.coverFileId ?? null,
        customerName: customer?.name ?? '',
        assigned,
      },
      p.role === 'worker' ? p.member : undefined,
    );
  }

  // ───────────────────────────── Helpers ─────────────────────────────

  private async ownProvider(userId: string) {
    const [provider] = await this.db.select().from(providers).where(eq(providers.ownerUserId, userId)).limit(1);
    if (!provider) throw new ForbiddenException('No provider profile');
    return provider;
  }

  private async findByIdempotencyKey(customerId: string, key: string) {
    const [row] = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.customerId, customerId), eq(bookings.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  /** Why a guarded UPDATE matched nothing: 404 for someone else's booking, 409 for a state conflict. */
  private async explainNoTransition(tx: Tx, bookingId: string, providerId: string, expected: Booking['status']): Promise<never> {
    const [b] = await tx
      .select({ status: bookings.status, responseDeadline: bookings.responseDeadline })
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.providerId, providerId)))
      .limit(1);
    if (!b) throw new NotFoundException('Booking not found');
    if (b.status === expected && expected === 'pending' && b.responseDeadline <= new Date()) {
      throw new ConflictException('The response time for this request has expired');
    }
    throw new ConflictException(`Booking is ${b.status}, not ${expected}`);
  }

  private async notifyProviderOwner(tx: Tx, b: Booking, kind: string, title: string, body: string) {
    const [p] = await tx.select({ ownerUserId: providers.ownerUserId }).from(providers).where(eq(providers.id, b.providerId)).limit(1);
    if (p) await this.notifications.notify({ userId: p.ownerUserId, role: 'provider', kind, title, body, bookingId: b.id }, tx);
  }
}

/**
 * Tells the active workers assigned to a booking that it was called off
 * (cancelled or expired), inside the caller's transaction. The day is only
 * mentioned to workers allowed to see the schedule; the venue never is.
 */
export async function notifyAssignedWorkers(
  tx: DbOrTx,
  notifications: NotificationsService,
  b: Pick<Booking, 'id' | 'code' | 'providerId' | 'eventDate'>,
) {
  const workers = await tx
    .select({ userId: teamMembers.userId, canViewSchedule: teamMembers.canViewScheduleAndLocation })
    .from(bookingAssignments)
    .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
    .where(and(eq(bookingAssignments.bookingId, b.id), eq(teamMembers.status, 'active'), eq(teamMembers.providerId, b.providerId)));
  const items = workers.flatMap((w) =>
    w.userId
      ? [
          {
            userId: w.userId,
            role: 'worker' as const,
            kind: 'task_cancelled',
            title: 'أُلغيت مهمة',
            body: w.canViewSchedule ? `أُلغيت المهمة ${b.code} يوم ${b.eventDate}` : `أُلغيت المهمة ${b.code}`,
            bookingId: b.id,
          },
        ]
      : [],
  );
  if (items.length) await notifications.notify(items, tx);
}

function breakdownView(p: PriceBreakdown) {
  return {
    subtotal: toSar(p.subtotal),
    serviceFee: toSar(p.serviceFee),
    discountAmount: toSar(p.discountAmount),
    vatAmount: toSar(p.vatAmount),
    totalAmount: toSar(p.totalAmount),
  };
}

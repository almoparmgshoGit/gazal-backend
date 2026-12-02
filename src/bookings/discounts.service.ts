import { BadRequestException, Injectable } from '@nestjs/common';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { checkCoupon, type CouponRejection, type ServiceCategory } from '../coupons/coupon-rules.js';
import type { DbOrTx } from '../db/database.js';
import { bookings, couponGrants, discountCodes, discountRedemptions } from '../db/schema.js';

/** The booking a code is being applied to. */
export interface CouponTarget {
  userId: string;
  subtotal: number; // halalas
  category: ServiceCategory;
}

/**
 * Discount codes on bookings.
 *
 * Eligibility (audience, dates, category, minimum, first booking, per-customer
 * limit) is decided by coupons/coupon-rules.ts. A use is reserved when the
 * booking is created: the global limit by a conditional UPDATE
 * (`used_count < max_uses`), the per-customer limit by counting redemptions
 * under the customer's booking lock (BookingsService.create holds it). Uses
 * are released when the booking dies (rejected, expired, cancelled).
 */
@Injectable()
export class DiscountsService {
  /** A code's value for a quote, without reserving it. */
  async peek(db: DbOrTx, code: string, target: CouponTarget): Promise<number> {
    return this.evaluate(db, code, target);
  }

  /** Takes one use of the code and returns its value. Call inside the booking's transaction, under the customer's lock. */
  async reserve(tx: DbOrTx, code: string, target: CouponTarget): Promise<number> {
    const value = await this.evaluate(tx, code, target);
    const [row] = await tx
      .update(discountCodes)
      .set({ usedCount: sql`${discountCodes.usedCount} + 1` })
      .where(and(eq(discountCodes.code, code), eq(discountCodes.isActive, true), sql`${discountCodes.usedCount} < ${discountCodes.maxUses}`))
      .returning({ code: discountCodes.code });
    if (!row) throw rejected('fully_redeemed'); // the last use went to a parallel booking
    return value;
  }

  /** Records who used it, once the booking row exists (a rollback undoes `reserve`). */
  async redeem(tx: DbOrTx, code: string, userId: string, bookingId: string) {
    await tx.insert(discountRedemptions).values({ code, userId, bookingId });
  }

  async release(tx: DbOrTx, bookingId: string) {
    const [released] = await tx
      .delete(discountRedemptions)
      .where(eq(discountRedemptions.bookingId, bookingId))
      .returning({ code: discountRedemptions.code });
    if (released) {
      await tx
        .update(discountCodes)
        .set({ usedCount: sql`GREATEST(${discountCodes.usedCount} - 1, 0)` })
        .where(eq(discountCodes.code, released.code));
    }
  }

  private async evaluate(db: DbOrTx, code: string, target: CouponTarget): Promise<number> {
    const [coupon] = await db.select().from(discountCodes).where(eq(discountCodes.code, code)).limit(1);
    if (!coupon) throw rejected('invalid');

    const [[grant], [uses], [prior]] = await Promise.all([
      db
        .select({ code: couponGrants.code })
        .from(couponGrants)
        .where(and(eq(couponGrants.code, code), eq(couponGrants.userId, target.userId)))
        .limit(1),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(discountRedemptions)
        .where(and(eq(discountRedemptions.code, code), eq(discountRedemptions.userId, target.userId))),
      coupon.firstBookingOnly
        ? db
            .select({ id: bookings.id })
            .from(bookings)
            .where(and(eq(bookings.customerId, target.userId), notInArray(bookings.status, ['rejected', 'expired', 'cancelled'])))
            .limit(1)
        : Promise.resolve([]),
    ]);

    const result = checkCoupon(coupon, {
      now: new Date(),
      subtotal: target.subtotal,
      category: target.category,
      granted: !!grant,
      userUses: uses?.n ?? 0,
      hasPriorBooking: !!prior,
    });
    if (!result.ok) throw rejected(result.reason, coupon.minSubtotal);
    return result.value;
  }
}

/** `discountCode: <reason>` keeps the field name first, as every validation error does; `code` is for clients. */
function rejected(reason: CouponRejection, minSubtotal?: number) {
  return new BadRequestException({
    message: [`discountCode: ${reason.replace(/_/g, ' ')}`],
    code: `coupon_${reason}`,
    ...(reason === 'min_subtotal' && minSubtotal !== undefined && { minSubtotal: minSubtotal / 100 }),
  });
}

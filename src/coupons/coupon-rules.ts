import { applyBps } from '../common/money.js';
import type { discountCodes } from '../db/schema.js';

export type CouponRow = typeof discountCodes.$inferSelect;
export type ServiceCategory = NonNullable<CouponRow['categories']>[number];

/** Why a coupon can't be used. The API sends `discountCode: <reason>` so clients can map it to their language. */
export type CouponRejection =
  | 'invalid' // unknown, inactive or private and not granted
  | 'not_started'
  | 'expired'
  | 'fully_redeemed'
  | 'already_used' // this customer reached per_user_limit
  | 'first_booking_only'
  | 'category' // not valid for this service category
  | 'min_subtotal';

/** What we know about the customer and the booking being priced. */
export interface CouponContext {
  now: Date;
  subtotal: number; // halalas
  category: ServiceCategory;
  granted: boolean; // a coupon_grants row exists for (code, customer)
  userUses: number; // live redemptions of this code by this customer
  hasPriorBooking: boolean; // any booking that wasn't rejected/expired/cancelled
}

export type CouponCheck = { ok: true; value: number } | { ok: false; reason: CouponRejection };

/**
 * The single place coupon eligibility is decided. Order matters: the first
 * failing rule is what the customer sees, from "this code doesn't exist for
 * you" down to "add a little more to your booking".
 */
export function checkCoupon(c: CouponRow, ctx: CouponContext): CouponCheck {
  if (!c.isActive) return { ok: false, reason: 'invalid' };
  if (c.audience === 'private' && !ctx.granted) return { ok: false, reason: 'invalid' };
  if (c.validFrom && c.validFrom > ctx.now) return { ok: false, reason: 'not_started' };
  if (c.validTo && c.validTo < ctx.now) return { ok: false, reason: 'expired' };
  if (c.usedCount >= c.maxUses) return { ok: false, reason: 'fully_redeemed' };
  if (ctx.userUses >= c.perUserLimit) return { ok: false, reason: 'already_used' };
  if (c.firstBookingOnly && ctx.hasPriorBooking) return { ok: false, reason: 'first_booking_only' };
  if (c.categories && c.categories.length > 0 && !c.categories.includes(ctx.category)) return { ok: false, reason: 'category' };
  if (ctx.subtotal < c.minSubtotal) return { ok: false, reason: 'min_subtotal' };
  return { ok: true, value: couponValue(c, ctx.subtotal) };
}

/** Halalas off the subtotal. pricing.ts still caps it so a booking is never free. */
export function couponValue(c: Pick<CouponRow, 'kind' | 'amount' | 'percentBps' | 'maxDiscount'>, subtotal: number): number {
  if (c.kind === 'fixed') return c.amount;
  const raw = applyBps(subtotal, c.percentBps ?? 0);
  return c.maxDiscount ? Math.min(raw, c.maxDiscount) : raw;
}

/** Lifecycle as the admin and the wallet show it, independent of any one customer. */
export type CouponLifecycle = 'active' | 'scheduled' | 'expired' | 'used_up' | 'inactive';

export function couponLifecycle(c: Pick<CouponRow, 'isActive' | 'validFrom' | 'validTo' | 'usedCount' | 'maxUses'>, now = new Date()): CouponLifecycle {
  if (!c.isActive) return 'inactive';
  if (c.validTo && c.validTo < now) return 'expired';
  if (c.usedCount >= c.maxUses) return 'used_up';
  if (c.validFrom && c.validFrom > now) return 'scheduled';
  return 'active';
}

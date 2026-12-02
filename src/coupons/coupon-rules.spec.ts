import { checkCoupon, couponLifecycle, couponValue, type CouponContext, type CouponRow } from './coupon-rules.js';

const now = new Date('2026-12-01T12:00:00Z');
const coupon: CouponRow = {
  code: 'EID50',
  title: null,
  description: null,
  kind: 'fixed',
  amount: 5000,
  percentBps: null,
  maxDiscount: null,
  audience: 'public',
  showInWallet: false,
  firstBookingOnly: false,
  categories: null,
  maxUses: 100,
  perUserLimit: 1,
  usedCount: 0,
  minSubtotal: 0,
  validFrom: null,
  validTo: null,
  isActive: true,
  createdBy: null,
  createdAt: now,
  updatedAt: now,
};
const ctx: CouponContext = { now, subtotal: 100_000, category: 'photographers', granted: false, userUses: 0, hasPriorBooking: false };

describe('checkCoupon', () => {
  it('accepts a plain public fixed coupon', () => {
    expect(checkCoupon(coupon, ctx)).toEqual({ ok: true, value: 5000 });
  });

  it('hides private coupons from customers they were not granted to', () => {
    const c = { ...coupon, audience: 'private' as const };
    expect(checkCoupon(c, ctx)).toEqual({ ok: false, reason: 'invalid' });
    expect(checkCoupon(c, { ...ctx, granted: true })).toEqual({ ok: true, value: 5000 });
  });

  it('rejects inactive, early and late coupons', () => {
    expect(checkCoupon({ ...coupon, isActive: false }, ctx)).toMatchObject({ reason: 'invalid' });
    expect(checkCoupon({ ...coupon, validFrom: new Date('2026-12-02') }, ctx)).toMatchObject({ reason: 'not_started' });
    expect(checkCoupon({ ...coupon, validTo: new Date('2026-11-30') }, ctx)).toMatchObject({ reason: 'expired' });
  });

  it('enforces the global and per-customer limits', () => {
    expect(checkCoupon({ ...coupon, usedCount: 100 }, ctx)).toMatchObject({ reason: 'fully_redeemed' });
    expect(checkCoupon(coupon, { ...ctx, userUses: 1 })).toMatchObject({ reason: 'already_used' });
    expect(checkCoupon({ ...coupon, perUserLimit: 3 }, { ...ctx, userUses: 2 })).toMatchObject({ ok: true });
  });

  it('enforces first-booking, category and minimum subtotal rules', () => {
    expect(checkCoupon({ ...coupon, firstBookingOnly: true }, { ...ctx, hasPriorBooking: true })).toMatchObject({ reason: 'first_booking_only' });
    expect(checkCoupon({ ...coupon, categories: ['corners'] }, ctx)).toMatchObject({ reason: 'category' });
    expect(checkCoupon({ ...coupon, categories: ['corners', 'photographers'] }, ctx)).toMatchObject({ ok: true });
    expect(checkCoupon({ ...coupon, minSubtotal: 200_000 }, ctx)).toMatchObject({ reason: 'min_subtotal' });
  });
});

describe('couponValue', () => {
  it('takes a share of the subtotal for percent coupons, capped', () => {
    const pct = { kind: 'percent' as const, amount: 0, percentBps: 1500, maxDiscount: null };
    expect(couponValue(pct, 100_000)).toBe(15_000);
    expect(couponValue({ ...pct, maxDiscount: 10_000 }, 100_000)).toBe(10_000);
  });
});

describe('couponLifecycle', () => {
  it('reports the most important state first', () => {
    expect(couponLifecycle(coupon, now)).toBe('active');
    expect(couponLifecycle({ ...coupon, isActive: false, usedCount: 100 }, now)).toBe('inactive');
    expect(couponLifecycle({ ...coupon, validTo: new Date('2026-11-01') }, now)).toBe('expired');
    expect(couponLifecycle({ ...coupon, usedCount: 100 }, now)).toBe('used_up');
    expect(couponLifecycle({ ...coupon, validFrom: new Date('2027-01-01') }, now)).toBe('scheduled');
  });
});

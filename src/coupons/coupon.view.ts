import { toSar } from '../common/money.js';
import { couponLifecycle, type CouponRow } from './coupon-rules.js';

/** A coupon as the API shows it: SAR amounts, percent (not bps), and its lifecycle state. */
export function couponView(c: CouponRow, now = new Date()) {
  return {
    code: c.code,
    title: c.title,
    description: c.description,
    kind: c.kind,
    amount: c.kind === 'fixed' ? toSar(c.amount) : null,
    percent: c.kind === 'percent' && c.percentBps !== null ? c.percentBps / 100 : null,
    maxDiscount: c.maxDiscount !== null ? toSar(c.maxDiscount) : null,
    audience: c.audience,
    showInWallet: c.showInWallet,
    firstBookingOnly: c.firstBookingOnly,
    categories: c.categories ?? [],
    maxUses: c.maxUses,
    perUserLimit: c.perUserLimit,
    usedCount: c.usedCount,
    minSubtotal: toSar(c.minSubtotal),
    validFrom: c.validFrom,
    validTo: c.validTo,
    isActive: c.isActive,
    status: couponLifecycle(c, now),
    createdAt: c.createdAt,
  };
}

/** The customer-facing subset (no usage counters of other customers, no audience internals). */
export function walletCouponView(c: CouponRow, now = new Date()) {
  const v = couponView(c, now);
  return {
    code: v.code,
    title: v.title,
    description: v.description,
    kind: v.kind,
    amount: v.amount,
    percent: v.percent,
    maxDiscount: v.maxDiscount,
    firstBookingOnly: v.firstBookingOnly,
    categories: v.categories,
    minSubtotal: v.minSubtotal,
    validFrom: v.validFrom,
    validTo: v.validTo,
  };
}

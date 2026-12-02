import { applyBps } from '../common/money.js';

/** Smallest pre-VAT amount a booking can cost after discounts: 1 SAR. */
export const MIN_PAYABLE = 100;

export interface PricingInput {
  pricingModel: 'packages' | 'staff_capacity';
  packagePrice: number | null; // halalas, for the packages model
  staff: { qahwajiCount: number; qahwajiUnitPrice: number; sabbabCount: number; sabbabUnitPrice: number };
  addOnPrices: number[];
  /** Halalas the discount code is worth (0 when none). */
  discountValue: number;
  config: { serviceFee: number; vatRateBps: number; commissionRateBps: number };
}

export interface PriceBreakdown {
  subtotal: number;
  serviceFee: number;
  discountAmount: number;
  vatAmount: number;
  totalAmount: number;
  platformCommission: number;
  providerNetPayout: number;
}

/**
 * The only place a booking's price is computed, from server-side prices
 * only. All amounts are integer halalas.
 *
 * - VAT is charged on the discounted amount (subtotal + service fee − discount).
 * - A discount can't exceed what it applies to: the total never goes negative.
 * - The platform's commission is a share of the provider's subtotal; the
 *   provider's payout is unaffected by discount codes (the platform funds them).
 */
export function priceBooking(input: PricingInput): PriceBreakdown {
  const ints = [
    input.packagePrice ?? 0,
    input.staff.qahwajiCount,
    input.staff.qahwajiUnitPrice,
    input.staff.sabbabCount,
    input.staff.sabbabUnitPrice,
    input.discountValue,
    input.config.serviceFee,
    input.config.vatRateBps,
    input.config.commissionRateBps,
    ...input.addOnPrices,
  ];
  if (ints.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new RangeError('Pricing inputs must be non-negative integers');

  const base =
    input.pricingModel === 'packages'
      ? (input.packagePrice ?? 0)
      : input.staff.qahwajiCount * input.staff.qahwajiUnitPrice + input.staff.sabbabCount * input.staff.sabbabUnitPrice;
  const subtotal = base + input.addOnPrices.reduce((sum, p) => sum + p, 0);
  if (subtotal <= 0) throw new RangeError('Booking subtotal must be positive');

  const serviceFee = input.config.serviceFee;
  // A discount never makes a booking free: every booking goes through a real payment.
  const discountAmount = Math.min(input.discountValue, Math.max(0, subtotal + serviceFee - MIN_PAYABLE));
  const taxable = subtotal + serviceFee - discountAmount;
  const vatAmount = applyBps(taxable, input.config.vatRateBps);
  const platformCommission = Math.min(subtotal, applyBps(subtotal, input.config.commissionRateBps));

  return {
    subtotal,
    serviceFee,
    discountAmount,
    vatAmount,
    totalAmount: taxable + vatAmount,
    platformCommission,
    providerNetPayout: subtotal - platformCommission,
  };
}

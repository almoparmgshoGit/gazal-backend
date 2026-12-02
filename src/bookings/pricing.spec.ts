import { MIN_PAYABLE, priceBooking, type PricingInput } from './pricing.js';

const config = { serviceFee: 9000, vatRateBps: 1500, commissionRateBps: 1000 };
const staff = { qahwajiCount: 1, qahwajiUnitPrice: 45000, sabbabCount: 4, sabbabUnitPrice: 15000 };
const base: PricingInput = { pricingModel: 'staff_capacity', packagePrice: null, staff, addOnPrices: [12000], discountValue: 0, config };

describe('priceBooking', () => {
  it('prices staff bookings from server-side unit prices', () => {
    const p = priceBooking(base);
    expect(p.subtotal).toBe(45000 + 4 * 15000 + 12000);
    expect(p.serviceFee).toBe(9000);
    expect(p.vatAmount).toBe(Math.round((117000 + 9000) * 0.15));
    expect(p.totalAmount).toBe(117000 + 9000 + p.vatAmount);
    expect(p.platformCommission).toBe(11700);
    expect(p.providerNetPayout).toBe(117000 - 11700);
  });

  it('applies VAT after the discount', () => {
    const p = priceBooking({ ...base, discountValue: 5000 });
    expect(p.discountAmount).toBe(5000);
    expect(p.vatAmount).toBe(Math.round((117000 + 9000 - 5000) * 0.15));
  });

  it('never lets a discount make a booking free or negative', () => {
    const p = priceBooking({ ...base, discountValue: 10_000_000 });
    expect(p.discountAmount).toBe(117000 + 9000 - MIN_PAYABLE);
    expect(p.totalAmount).toBeGreaterThan(0);
  });

  it('keeps the provider payout independent of discounts', () => {
    expect(priceBooking({ ...base, discountValue: 5000 }).providerNetPayout).toBe(priceBooking(base).providerNetPayout);
  });

  it('uses the package price for package providers', () => {
    const p = priceBooking({ ...base, pricingModel: 'packages', packagePrice: 160000, addOnPrices: [] });
    expect(p.subtotal).toBe(160000);
  });

  it.each([
    ['negative quantity', { staff: { ...staff, sabbabCount: -1 } }],
    ['fractional price', { addOnPrices: [10.5] }],
    ['negative discount', { discountValue: -100 }],
    ['NaN', { packagePrice: Number.NaN, pricingModel: 'packages' as const }],
  ])('rejects %s', (_, patch) => {
    expect(() => priceBooking({ ...base, ...patch })).toThrow(RangeError);
  });

  it('rejects a zero subtotal', () => {
    expect(() => priceBooking({ ...base, staff: { ...staff, qahwajiCount: 0, sabbabCount: 0 }, addOnPrices: [] })).toThrow(RangeError);
  });
});

/**
 * The platform's own revenue on paid bookings, in halalas: commission plus
 * service fees, minus the discounts the platform funded. VAT is collected on
 * behalf of the state and the provider net is the provider's, so neither
 * counts. Shared by the finance screen and the reports so both agree.
 */
export function platformRevenueHalalas(sums: { commission: string | number; serviceFees: string | number; discounts: string | number }): number {
  return Number(sums.commission) + Number(sums.serviceFees) - Number(sums.discounts);
}

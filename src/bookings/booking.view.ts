import { toSar } from '../common/money.js';
import type { Booking, TeamMember } from './booking-access.service.js';

export interface BookingViewExtras {
  providerName: string;
  providerCategory: string;
  providerCoverFileId: string | null;
  customerName: string;
  assigned: { id: string; name: string; roleTitle: string }[];
}

/**
 * One booking, shaped for who is asking (excessive data exposure):
 * - customers never see the platform commission or the provider's payout;
 * - providers see the customer's first name only, never their phone (chat is in-app);
 * - workers see money only with `canViewFinancials`, and the venue only with
 *   `canViewScheduleAndLocation` (event day and start time, venue, district, venue pin,
 *   and the customer's free-text notes, which often carry directions; also the
 *   timeline timestamps and the rejection / cancellation reasons, which can
 *   reveal the day). On a cancelled, expired or rejected booking a worker never
 *   sees the venue, district or notes, even with the permission.
 * Internal fields (idempotency keys, settlement markers) are never returned.
 */
export function bookingView(
  b: Booking,
  role: 'customer' | 'provider' | 'worker',
  x: BookingViewExtras,
  member?: TeamMember,
) {
  const firstName = x.customerName.split(' ')[0] ?? '';
  const showMoney = role !== 'worker' || !!member?.canViewFinancials;
  // One permission ("see the customer's appointment and location") covers both.
  const showSchedule = role !== 'worker' || !!member?.canViewScheduleAndLocation;
  // A stale assignment on a booking that will not happen keeps no access to its location.
  const closed = b.status === 'cancelled' || b.status === 'expired' || b.status === 'rejected';
  const showVenue = showSchedule && !(role === 'worker' && closed);
  const at = (d: Date | null) => (showSchedule ? d : null);

  return {
    id: b.id,
    code: b.code,
    status: b.status,
    viewerRole: role,
    // Workers only: what their membership allows, so the app can hide actions it would refuse.
    viewerPermissions:
      role === 'worker' && member
        ? {
            canViewScheduleAndLocation: member.canViewScheduleAndLocation,
            canUpdateStatus: member.canUpdateStatus,
            canMessageCustomer: member.canMessageCustomer,
            canViewFinancials: member.canViewFinancials,
          }
        : undefined,
    provider: { id: b.providerId, name: x.providerName, category: x.providerCategory, coverFileId: x.providerCoverFileId },
    customer: role === 'customer' ? undefined : { name: firstName, initial: firstName[0] ?? 'ع' },
    eventDate: showSchedule ? b.eventDate : null,
    startTime: showSchedule ? b.startTime : null,
    durationHours: b.durationHours,
    venueName: showVenue ? b.venueName : null,
    districtName: showVenue ? b.districtName : null,
    // The venue pin, when the customer dropped one: same visibility as the venue.
    venueLat: showVenue ? b.venueLat : null,
    venueLng: showVenue ? b.venueLng : null,
    // Free text from the customer: often directions, gate codes or a phone number.
    notes: showVenue ? b.notes : '',
    guestCount: b.guestCount,
    gender: b.gender,
    qahwajiCount: b.qahwajiCount,
    sabbabCount: b.sabbabCount,
    packageName: b.packageName,
    addOns: b.addOns.map((a) => ({ id: a.id, name: a.name, ...(showMoney && { price: toSar(a.price) }) })),
    pricing: showMoney
      ? {
          subtotal: toSar(b.subtotal),
          serviceFee: role === 'customer' ? toSar(b.serviceFee) : undefined,
          discountCode: role === 'customer' ? b.discountCode : undefined,
          discountAmount: role === 'customer' ? toSar(b.discountAmount) : undefined,
          vatAmount: role === 'customer' ? toSar(b.vatAmount) : undefined,
          totalAmount: role === 'customer' ? toSar(b.totalAmount) : undefined,
          platformCommission: role === 'customer' ? undefined : toSar(b.platformCommission),
          providerNetPayout: role === 'customer' ? undefined : toSar(b.providerNetPayout),
        }
      : null,
    paymentMethod: showMoney ? b.paymentMethod : null,
    assignedWorkers: x.assigned.map((w) => ({ id: w.id, name: w.name.split(' ')[0], roleTitle: w.roleTitle })),
    rejectionReason: showSchedule ? b.rejectionReason : null,
    cancellationReason: showSchedule ? b.cancellationReason : null,
    responseDeadline: b.status === 'pending' ? b.responseDeadline : null,
    paymentDeadline: b.status === 'accepted' ? b.paymentDeadline : null,
    timeline: {
      createdAt: at(b.createdAt),
      acceptedAt: at(b.acceptedAt),
      paidAt: at(b.paidAt),
      onTheWayAt: at(b.onTheWayAt),
      arrivedAt: at(b.arrivedAt),
      startedAt: at(b.startedAt),
      completedAt: at(b.completedAt),
      cancelledAt: at(b.cancelledAt),
      rejectedAt: at(b.rejectedAt),
      expiredAt: at(b.expiredAt),
    },
    rated: b.rated,
  };
}

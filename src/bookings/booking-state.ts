export type BookingStatus =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'expired'
  | 'paid'
  | 'onTheWay'
  | 'arrived'
  | 'inProgress'
  | 'completed'
  | 'cancelled';

/**
 * Field progress after payment: one step at a time, never skipping
 * (e.g. paid → completed) and never going back. Accept/reject/pay/cancel/
 * expire have their own guarded operations.
 */
export const PROGRESS_TRANSITIONS: Partial<Record<BookingStatus, BookingStatus>> = {
  paid: 'onTheWay',
  onTheWay: 'arrived',
  arrived: 'inProgress',
  inProgress: 'completed',
};

export const PROGRESS_TARGETS = ['onTheWay', 'arrived', 'inProgress', 'completed'] as const;
export type ProgressTarget = (typeof PROGRESS_TARGETS)[number];

/** The status a booking must be in to move to `target`. */
export function requiredStatusFor(target: ProgressTarget): BookingStatus {
  const from = (Object.keys(PROGRESS_TRANSITIONS) as BookingStatus[]).find((s) => PROGRESS_TRANSITIONS[s] === target);
  if (!from) throw new Error(`No transition to ${target}`);
  return from;
}

export const ACTIVE_STATUSES: BookingStatus[] = ['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress'];
export const CONFIRMED_STATUSES: BookingStatus[] = ['accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed'];
export const PAST_STATUSES: BookingStatus[] = ['completed', 'cancelled', 'rejected', 'expired'];
/** Chat is open once the provider accepted, until the event is over. */
export const CHAT_OPEN_STATUSES: BookingStatus[] = ['accepted', 'paid', 'onTheWay', 'arrived', 'inProgress'];

/** What operations may cancel: anything not finished. Completed bookings may already be settled to the provider. */
export const ADMIN_CANCELLABLE: BookingStatus[] = ['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress'];

/**
 * What operations may set from the dashboard: the same field steps the
 * provider team takes, or a cancellation. Never `paid` (that needs a real
 * payment), `accepted`/`rejected` (the provider's decision) or `expired`
 * (the scheduler's).
 */
export const ADMIN_STATUS_TARGETS = [...PROGRESS_TARGETS, 'cancelled'] as const;
export type AdminStatusTarget = (typeof ADMIN_STATUS_TARGETS)[number];

/**
 * The statuses operations may move this booking to right now: the next
 * field step (same one-step rule as the team; the trip can't start before
 * the event day) and cancelling while it isn't finished.
 */
export function adminStatusTargets(b: { status: BookingStatus; eventDate: string }, today: string): AdminStatusTarget[] {
  const out: AdminStatusTarget[] = [];
  const next = PROGRESS_TRANSITIONS[b.status] as ProgressTarget | undefined;
  if (next && !(next === 'onTheWay' && b.eventDate > today)) out.push(next);
  if (ADMIN_CANCELLABLE.includes(b.status)) out.push('cancelled');
  return out;
}

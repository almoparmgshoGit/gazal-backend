import { z } from 'zod';
import { pageQuery } from '../common/schemas.js';
import { textField } from '../common/text.js';
import { dateSchema } from '../common/time.js';
import { categorySlugSchema } from '../categories/categories.schemas.js';
import { ADMIN_STATUS_TARGETS } from '../bookings/booking-state.js';

export const BOOKING_STATUSES = [
  'pending',
  'accepted',
  'rejected',
  'expired',
  'paid',
  'onTheWay',
  'arrived',
  'inProgress',
  'completed',
  'cancelled',
] as const;

/** Booking tabs on the dashboard: each maps to a fixed set of statuses. */
export const BOOKING_GROUPS = {
  waiting: ['pending', 'accepted'],
  confirmed: ['paid'],
  live: ['onTheWay', 'arrived', 'inProgress'],
  completed: ['completed'],
  closed: ['rejected', 'expired', 'cancelled'],
} as const satisfies Record<string, readonly (typeof BOOKING_STATUSES)[number][]>;

const search = z.string().trim().min(1).max(60);

export const adminProviderListQuery = pageQuery.extend({
  status: z.enum(['pending', 'approved', 'rejected', 'paused']).optional(),
  category: categorySlugSchema.optional(),
  city: search.optional(),
  q: search.optional(),
});
export type AdminProviderListQuery = z.infer<typeof adminProviderListQuery>;

export const adminBookingListQuery = pageQuery
  .extend({
    status: z.enum(BOOKING_STATUSES).optional(),
    group: z.enum(['waiting', 'confirmed', 'live', 'completed', 'closed']).optional(),
    providerId: z.uuid().optional(),
    customerId: z.uuid().optional(),
    category: categorySlugSchema.optional(),
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    q: search.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, 'from must not be after to')
  .refine((v) => !(v.status && v.group), 'use status or group, not both');
export type AdminBookingListQuery = z.infer<typeof adminBookingListQuery>;

export const adminCancelSchema = z.strictObject({ reason: textField(3, 300) });

/** POST /admin/bookings/:id/status: only the targets operations may ever set (the server checks the current status). */
export const adminBookingStatusSchema = z.strictObject({ status: z.enum(ADMIN_STATUS_TARGETS), reason: textField(3, 300) });
export type AdminBookingStatus = z.infer<typeof adminBookingStatusSchema>;

export const adminReviewListQuery = pageQuery.extend({
  visibility: z.enum(['all', 'visible', 'hidden']).default('all'),
  providerId: z.uuid().optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  withComment: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /** Comment, customer name, provider name or booking code. */
  q: search.optional(),
  sort: z.enum(['newest', 'oldest', 'lowest', 'highest']).default('newest'),
});
export type AdminReviewListQuery = z.infer<typeof adminReviewListQuery>;

export const hideReviewSchema = z.strictObject({ reason: textField(3, 300) });

export const adminTeamListQuery = pageQuery.extend({
  status: z.enum(['pending_invite', 'active', 'removed']).optional(),
  providerId: z.uuid().optional(),
  q: search.optional(),
});
export type AdminTeamListQuery = z.infer<typeof adminTeamListQuery>;

export const financeQuery = z
  .strictObject({ from: dateSchema.optional(), to: dateSchema.optional() })
  .refine((v) => !v.from || !v.to || v.from <= v.to, 'from must not be after to');
export type FinanceQuery = z.infer<typeof financeQuery>;

import { z } from 'zod';
import { longTextField, textField } from '../common/text.js';
import { pageQuery } from '../common/schemas.js';
import { dateSchema, timeSchema } from '../common/time.js';
import { PROGRESS_TARGETS } from './booking-state.js';

/**
 * What a customer sends to book. No price, total, fee, status or provider
 * payout fields exist here: the server computes all of them. Unknown keys
 * are rejected (mass assignment).
 */
export const createBookingSchema = z
  .strictObject({
    providerId: z.uuid(),
    eventDate: dateSchema,
    startTime: timeSchema,
    packageId: z.uuid().optional(),
    durationHours: z.number().int().min(1).max(12).optional(),
    qahwajiCount: z.number().int().min(0).max(100).default(0),
    sabbabCount: z.number().int().min(0).max(200).default(0),
    guestCount: z.number().int().min(1).max(5000).optional(),
    gender: z.enum(['men', 'women']).optional(),
    addOnIds: z
      .array(z.uuid())
      .max(20)
      .default([])
      .refine((ids) => new Set(ids).size === ids.length, 'duplicate add-on'),
    venueName: textField(2, 100),
    districtName: textField(2, 100),
    /** Optional venue pin (WGS84 degrees): send both or neither. */
    venueLat: z.number().min(-90).max(90).optional(),
    venueLng: z.number().min(-180).max(180).optional(),
    notes: longTextField(0, 500).default(''),
    discountCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{3,20}$/)
      .optional(),
  })
  .refine((v) => (v.venueLat === undefined) === (v.venueLng === undefined), {
    message: 'venueLat and venueLng go together',
    path: ['venueLat'],
  });
export type CreateBooking = z.infer<typeof createBookingSchema>;

export const rejectSchema = z.strictObject({
  reason: textField(3, 300),
  markDayBusy: z.boolean().default(false),
});
export type RejectBooking = z.infer<typeof rejectSchema>;

export const cancelSchema = z.strictObject({ reason: textField(3, 300) });

export const progressSchema = z.strictObject({ status: z.enum(PROGRESS_TARGETS) });

export const assignSchema = z.strictObject({
  teamMemberIds: z
    .array(z.uuid())
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate member'),
});

export const ratingSchema = z.strictObject({
  rating: z.number().int().min(1).max(5),
  tags: z
    .array(textField(2, 30))
    .max(6)
    .default([])
    .transform((tags) => [...new Set(tags)]),
  comment: longTextField(0, 500).default(''),
  anonymous: z.boolean().default(false),
});
export type RatingInput = z.infer<typeof ratingSchema>;

/** GET /worker/tasks: no scope keeps the old order (event day, newest first). */
export const workerTasksQuery = pageQuery.extend({ scope: z.enum(['upcoming', 'past']).optional() });
export type WorkerTasksQuery = z.infer<typeof workerTasksQuery>;

export const customerListQuery = pageQuery.extend({ group: z.enum(['active', 'past', 'all']).default('all') });
export const providerListQuery = pageQuery
  .extend({
    status: z.enum(['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed', 'cancelled', 'rejected', 'expired']).optional(),
    group: z.enum(['upcoming', 'past']).optional(),
    from: dateSchema.optional(),
    to: dateSchema.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, 'from must not be after to');

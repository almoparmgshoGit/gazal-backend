import { z } from 'zod';
import { phoneSchema } from '../common/phone.js';
import { pageQuery } from '../common/schemas.js';
import { longTextField, textField } from '../common/text.js';
import { monthSchema } from '../common/time.js';
import {
  addOnsSchema,
  applicationPricingRules,
  applicationSchema,
  busyDateSchema,
  categorySchema,
  inviteWorkerSchema,
  packagesSchema,
  permissionsSchema,
  profileSchema,
  scheduleSchema,
  staffPricingSchema,
} from '../providers/providers.schemas.js';
import { BOOKING_STATUSES } from './admin-ops.schemas.js';

/** Why an admin changed a provider's data: required on every write, stored in the audit log. */
export const reasonField = textField(3, 300);
const withReason = { reason: reasonField };

// Provider-side rules are reused as-is; admin bodies only add `reason` (still strict: unknown keys are a 400).
export const adminPackagesSchema = packagesSchema.extend(withReason);
export type AdminPackagesInput = z.infer<typeof adminPackagesSchema>;

export const adminAddOnsSchema = addOnsSchema.extend(withReason);
export type AdminAddOnsInput = z.infer<typeof adminAddOnsSchema>;

/** `safeExtend` keeps the provider-side refinements (capacity > 0 needs a price, …). */
export const adminStaffPricingSchema = staffPricingSchema.safeExtend(withReason);
export type AdminStaffPricingInput = z.infer<typeof adminStaffPricingSchema>;

export const adminScheduleSchema = scheduleSchema.extend(withReason);
export type AdminScheduleInput = z.infer<typeof adminScheduleSchema>;

export const adminBusyDateSchema = busyDateSchema.extend(withReason);
export type AdminBusyDateInput = z.infer<typeof adminBusyDateSchema>;

/**
 * Provider-side team permissions (strict, partial) plus `reason`. Its own
 * "Nothing to update" check would always pass once `reason` is in, so it is
 * repeated over the permission keys.
 */
export const adminTeamPermissionsSchema = permissionsSchema
  .safeExtend(withReason)
  .refine((v) => Object.keys(v).some((k) => k !== 'reason'), 'Nothing to update');
export type AdminTeamPermissionsInput = z.infer<typeof adminTeamPermissionsSchema>;

/** POST admin/providers/:id/team: the provider-side invite (name, phone normalized to E.164, roleTitle) plus `reason`. */
export const adminInviteWorkerSchema = inviteWorkerSchema.extend(withReason);
export type AdminInviteWorkerInput = z.infer<typeof adminInviteWorkerSchema>;

export const reasonOnlySchema = z.strictObject(withReason);
export type ReasonOnlyInput = z.infer<typeof reasonOnlySchema>;

/** Editable profile fields. The cover image is left out on purpose (admins don't upload files for providers). */
export const PROFILE_FIELDS = ['displayName', 'bio', 'city', 'gender', 'subCategories', 'category'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

const profileShape = profileSchema.shape;
export const adminProfileSchema = z
  .strictObject({
    displayName: profileShape.displayName,
    bio: profileShape.bio,
    city: profileShape.city,
    gender: profileShape.gender,
    subCategories: profileShape.subCategories,
    category: categorySchema.optional(),
    reason: reasonField,
  })
  .refine((v) => PROFILE_FIELDS.some((k) => v[k] !== undefined), 'Nothing to update');
export type AdminProfileInput = z.infer<typeof adminProfileSchema>;

/**
 * POST admin/providers: the provider-side application without `documents`
 * (uploaded later by the provider from the app), plus the owner, the initial
 * status and the reason. zod 4 refuses `.omit` on a refined object, so the
 * shape is reused field by field (same validators) and the application's
 * exported cross-field rules are applied again.
 */
const { documents: _documents, ...applicationFields } = applicationSchema.shape;
export const adminCreateProviderSchema = z
  .strictObject({
    ...applicationFields,
    owner: z.strictObject({ phone: phoneSchema, name: textField(2, 60) }),
    status: z.enum(['pending', 'approved']),
    reason: reasonField,
  })
  // The provider-side cross-field pricing rules, imported (one source of truth).
  .superRefine(applicationPricingRules);
export type AdminCreateProviderInput = z.infer<typeof adminCreateProviderSchema>;

export const noteSchema = z.strictObject({ text: longTextField(1, 1000) });
export type NoteInput = z.infer<typeof noteSchema>;

export const providerBookingsQuery = pageQuery.extend({ status: z.enum(BOOKING_STATUSES).optional() });
export type ProviderBookingsQuery = z.infer<typeof providerBookingsQuery>;

export const calendarQuery = z.strictObject({ month: monthSchema });
export type CalendarQuery = z.infer<typeof calendarQuery>;

/**
 * Names of the fields in `input` whose value differs from `current` (arrays
 * compared by content). Only names go to the audit log, never values.
 */
export function changedFields<K extends string>(current: Partial<Record<K, unknown>>, input: Partial<Record<K, unknown>>): K[] {
  return (Object.keys(input) as K[]).filter((k) => {
    const next = input[k];
    if (next === undefined) return false;
    const prev = current[k];
    if (Array.isArray(next) && Array.isArray(prev)) return next.length !== prev.length || next.some((v, i) => v !== prev[i]);
    return next !== prev;
  });
}

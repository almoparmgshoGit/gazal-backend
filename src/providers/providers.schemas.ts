import { z } from 'zod';
import { categorySlugSchema } from '../categories/categories.schemas.js';
import { sarAmount } from '../common/money.js';
import { otpCodeSchema } from '../common/otp.js';
import { phoneSchema } from '../common/phone.js';
import { longTextField, textField, toAsciiDigits } from '../common/text.js';
import { dateSchema, timeSchema } from '../common/time.js';

/** Saudi IBAN: SA + 22 digits, ISO 7064 mod-97 checksum. */
export const ibanSchema = z
  .string()
  .max(40)
  .transform((v) => toAsciiDigits(v).replace(/\s+/g, '').toUpperCase())
  .refine((v) => /^SA\d{22}$/.test(v) && ibanChecksumOk(v), 'must be a valid Saudi IBAN');

function ibanChecksumOk(iban: string) {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
}

/** National ID (1…) or Iqama (2…): 10 digits. */
export const nationalIdSchema = z
  .string()
  .max(20)
  .transform((v) => toAsciiDigits(v).replace(/\s+/g, ''))
  .refine((v) => /^[12]\d{9}$/.test(v), 'must be a 10-digit national ID or iqama number');

/** A category slug; whether it exists (and is visible) is checked by CategoriesService. */
export const categorySchema = categorySlugSchema;

const packageItem = z.strictObject({
  id: z.uuid().optional(),
  name: textField(2, 60),
  hours: z.number().int().min(1).max(24),
  price: sarAmount(100_000).refine((v) => v > 0, 'must be more than 0'),
  description: longTextField(0, 300).default(''),
});
export const packagesSchema = z.strictObject({ packages: z.array(packageItem).max(10) });
export type PackagesInput = z.infer<typeof packagesSchema>;

const addOnItem = z.strictObject({
  id: z.uuid().optional(),
  name: textField(2, 60),
  quantityLabel: textField(0, 40).default(''),
  price: sarAmount(50_000),
  hiddenFromCustomer: z.boolean().default(false),
});
export const addOnsSchema = z.strictObject({ addOns: z.array(addOnItem).max(20) });
export type AddOnsInput = z.infer<typeof addOnsSchema>;

/**
 * A role that can be booked (capacity > 0) must have a price: otherwise a
 * customer could book free staff (and a zero subtotal can't be priced).
 */
export const staffPricingSchema = z
  .strictObject({
    qahwajiCapacity: z.number().int().min(0).max(100),
    qahwajiUnitPrice: sarAmount(20_000),
    sabbabCapacity: z.number().int().min(0).max(200),
    sabbabUnitPrice: sarAmount(20_000),
  })
  .superRefine((v, ctx) => {
    if (v.qahwajiCapacity + v.sabbabCapacity === 0) {
      ctx.addIssue({ code: 'custom', path: ['qahwajiCapacity'], message: 'capacity must be above 0' });
    }
    if (v.qahwajiCapacity > 0 && v.qahwajiUnitPrice <= 0) {
      ctx.addIssue({ code: 'custom', path: ['qahwajiUnitPrice'], message: 'must be more than 0 when capacity is above 0' });
    }
    if (v.sabbabCapacity > 0 && v.sabbabUnitPrice <= 0) {
      ctx.addIssue({ code: 'custom', path: ['sabbabUnitPrice'], message: 'must be more than 0 when capacity is above 0' });
    }
  });
export type StaffPricingInput = z.infer<typeof staffPricingSchema>;

export const documentSchema = z.strictObject({
  kind: z.enum(['freelance_certificate', 'tax_certificate', 'commercial_register']),
  fileId: z.uuid(),
});

/**
 * Pricing consistency for a provider application. Exported so other schemas
 * built from `applicationSchema.shape` (admin create) apply the same rules.
 */
export const applicationPricingRules = (
  v: { pricingModel: 'packages' | 'staff_capacity'; packages: unknown[]; staffPricing?: unknown },
  ctx: z.RefinementCtx,
) => {
  if (v.pricingModel === 'packages' && v.packages.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['packages'], message: 'at least one package is required' });
  }
  if (v.pricingModel === 'staff_capacity' && !v.staffPricing) {
    ctx.addIssue({ code: 'custom', path: ['staffPricing'], message: 'is required for staff pricing' });
  }
  // Packages can't be booked under staff pricing: don't store (and show) offers nobody can buy.
  if (v.pricingModel === 'staff_capacity' && v.packages.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['packages'], message: 'must be empty for staff pricing' });
  }
};

export const applicationSchema = z
  .strictObject({
    category: categorySchema,
    gender: z.enum(['men', 'women', 'both']).default('both'),
    entityType: z.enum(['freelance', 'company']),
    legalName: textField(3, 120),
    nationalId: nationalIdSchema,
    displayName: textField(2, 60),
    city: textField(2, 60),
    bio: longTextField(0, 1000).default(''),
    bankName: textField(2, 60),
    accountHolderName: textField(3, 120),
    iban: ibanSchema,
    pricingModel: z.enum(['packages', 'staff_capacity']),
    staffPricing: staffPricingSchema.optional(),
    packages: z.array(packageItem.omit({ id: true })).max(10).default([]),
    addOns: z.array(addOnItem.omit({ id: true })).max(20).default([]),
    documents: z.array(documentSchema).max(3).default([]),
  })
  .superRefine(applicationPricingRules);
export type ApplicationInput = z.infer<typeof applicationSchema>;

export const profileSchema = z
  .strictObject({
    displayName: textField(2, 60),
    bio: longTextField(0, 1000),
    city: textField(2, 60),
    gender: z.enum(['men', 'women', 'both']),
    subCategories: z.array(textField(2, 40)).max(10),
    coverFileId: z.uuid().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type ProfileInput = z.infer<typeof profileSchema>;

/**
 * Changing where payouts go needs a one-time SMS code sent to the account's
 * own phone (POST /provider/bank/otp), against account takeover → payout
 * redirection. Every account has a phone; not every account has a password.
 * There is deliberately no phone field: the code always goes to the stored number.
 */
export const bankSchema = z.strictObject({
  bankName: textField(2, 60),
  accountHolderName: textField(3, 120),
  iban: ibanSchema,
  otpCode: otpCodeSchema,
});
export type BankInput = z.infer<typeof bankSchema>;

export const scheduleSchema = z.strictObject({
  days: z
    .array(
      z
        .strictObject({ dayOfWeek: z.number().int().min(0).max(6), enabled: z.boolean(), fromTime: timeSchema, toTime: timeSchema })
        .refine((d) => d.fromTime < d.toTime, 'fromTime must be before toTime'),
    )
    .length(7)
    .refine((days) => new Set(days.map((d) => d.dayOfWeek)).size === 7, 'each day once'),
});
export type ScheduleInput = z.infer<typeof scheduleSchema>;

export const busyDateSchema = z.strictObject({ date: dateSchema });
export const galleryAddSchema = z.strictObject({ fileId: z.uuid() });
/** The full gallery in the wanted order: exactly the current images, each once. */
export const galleryOrderSchema = z.strictObject({
  fileIds: z
    .array(z.uuid())
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate file'),
});

export const ledgerQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(100).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  type: z.enum(['booking_credit', 'booking_reversal', 'payout']).optional(),
});
export type LedgerQuery = z.infer<typeof ledgerQuery>;

export const inviteWorkerSchema = z.strictObject({
  name: textField(2, 60),
  phone: phoneSchema,
  roleTitle: textField(2, 40),
});
export type InviteWorker = z.infer<typeof inviteWorkerSchema>;

export const permissionsSchema = z
  .strictObject({
    canViewScheduleAndLocation: z.boolean(),
    canUpdateStatus: z.boolean(),
    canMessageCustomer: z.boolean(),
    canViewFinancials: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type PermissionsInput = z.infer<typeof permissionsSchema>;

import { z } from 'zod';
import { sarAmount } from '../common/money.js';
import { pageQuery } from '../common/schemas.js';
import { textField } from '../common/text.js';
import { categorySlugSchema } from '../categories/categories.schemas.js';

export const couponCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{3,20}$/);

const category = categorySlugSchema;
const categories = z
  .array(category)
  .max(20)
  .refine((v) => new Set(v).size === v.length, 'duplicate category');
/** Percent with up to 2 decimals → basis points. */
const percent = z
  .number()
  .min(0.01)
  .max(100)
  .multipleOf(0.01)
  .transform((v) => Math.round(v * 100));

const couponFields = {
  title: textField(2, 60),
  description: textField(0, 200),
  amount: sarAmount(10_000), // fixed coupons: SAR off
  percent, // percent coupons
  maxDiscount: sarAmount(100_000), // percent coupons: cap in SAR
  audience: z.enum(['public', 'private']),
  showInWallet: z.boolean(),
  firstBookingOnly: z.boolean(),
  categories,
  maxUses: z.number().int().min(1).max(1_000_000),
  perUserLimit: z.number().int().min(1).max(100),
  minSubtotal: sarAmount(100_000),
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime(),
};

export const couponCreateSchema = z
  .strictObject({
    code: couponCode,
    kind: z.enum(['fixed', 'percent']),
    title: couponFields.title.optional(),
    description: couponFields.description.optional(),
    amount: couponFields.amount.optional(),
    percent: couponFields.percent.optional(),
    maxDiscount: couponFields.maxDiscount.optional(),
    audience: couponFields.audience.default('public'),
    showInWallet: couponFields.showInWallet.default(false),
    firstBookingOnly: couponFields.firstBookingOnly.default(false),
    categories: couponFields.categories.optional(),
    maxUses: couponFields.maxUses,
    perUserLimit: couponFields.perUserLimit.default(1),
    minSubtotal: couponFields.minSubtotal.default(0),
    validFrom: couponFields.validFrom.optional(),
    validTo: couponFields.validTo.optional(),
  })
  .refine((v) => v.kind !== 'fixed' || (v.amount ?? 0) > 0, { message: 'amount is required for fixed coupons', path: ['amount'] })
  .refine((v) => v.kind !== 'percent' || v.percent !== undefined, { message: 'percent is required for percent coupons', path: ['percent'] })
  .refine((v) => !v.validFrom || !v.validTo || v.validFrom < v.validTo, { message: 'validFrom must be before validTo', path: ['validTo'] });
export type CouponCreate = z.infer<typeof couponCreateSchema>;

/** Everything but the code and the kind can change; `null` clears an optional field. */
export const couponUpdateSchema = z
  .strictObject({
    title: couponFields.title.nullable(),
    description: couponFields.description.nullable(),
    amount: couponFields.amount.refine((v) => v > 0, 'must be more than 0'),
    percent: couponFields.percent,
    maxDiscount: couponFields.maxDiscount.nullable(),
    audience: couponFields.audience,
    showInWallet: couponFields.showInWallet,
    firstBookingOnly: couponFields.firstBookingOnly,
    categories: couponFields.categories.nullable(),
    maxUses: couponFields.maxUses,
    perUserLimit: couponFields.perUserLimit,
    minSubtotal: couponFields.minSubtotal,
    validFrom: couponFields.validFrom.nullable(),
    validTo: couponFields.validTo.nullable(),
    isActive: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type CouponUpdate = z.infer<typeof couponUpdateSchema>;

export const couponListQuery = pageQuery.extend({
  status: z.enum(['all', 'active', 'scheduled', 'expired', 'used_up', 'inactive']).default('all'),
  q: z.string().trim().min(1).max(40).optional(),
});
export type CouponListQuery = z.infer<typeof couponListQuery>;

/** Who to grant to: picked customers, or a whole segment. */
export const grantSegment = z.enum(['all_customers', 'never_booked', 'repeat_customers', 'lapsed_60d']);
export type GrantSegment = z.infer<typeof grantSegment>;

export const couponGrantSchema = z
  .strictObject({
    userIds: z.array(z.uuid()).min(1).max(500).optional(),
    segment: grantSegment.optional(),
    note: textField(0, 140).optional(),
    notify: z.boolean().default(true),
  })
  .refine((v) => (v.userIds ? 1 : 0) + (v.segment ? 1 : 0) === 1, 'Send either userIds or segment');
export type CouponGrant = z.infer<typeof couponGrantSchema>;

export const walletAddSchema = z.strictObject({ code: couponCode });

import { z } from 'zod';
import { categorySlugSchema } from '../categories/categories.schemas.js';
import { textField } from '../common/text.js';
import { bannerPlacement, bannerTarget } from '../db/schema.js';

export const BANNER_PLACEMENTS = bannerPlacement.enumValues;
export const BANNER_TARGETS = bannerTarget.enumValues;
export const BANNER_STATUSES = ['live', 'scheduled', 'expired', 'inactive'] as const;
export type BannerPlacement = (typeof BANNER_PLACEMENTS)[number];
export type BannerTargetType = (typeof BANNER_TARGETS)[number];
export type BannerStatus = (typeof BANNER_STATUSES)[number];

export const TARGET_URL_MAX = 500;

/**
 * Where a `url` banner leads: https only, no credentials (`https://user:pass@…`),
 * ≤ 500 characters. Stored normalised (`URL.href`), so `HTTPS://X` becomes
 * `https://x/` and the database check (`^https://`) always holds.
 */
export const targetUrlSchema = z
  .string()
  .trim()
  .max(TARGET_URL_MAX * 2)
  .transform((v, ctx) => {
    let url: URL;
    try {
      url = new URL(v);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a valid URL' });
      return z.NEVER;
    }
    if (url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'must start with https://' });
      return z.NEVER;
    }
    if (url.username || url.password) {
      ctx.addIssue({ code: 'custom', message: 'must not contain credentials' });
      return z.NEVER;
    }
    if (!url.hostname) {
      ctx.addIssue({ code: 'custom', message: 'must have a host' });
      return z.NEVER;
    }
    return url.href;
  })
  .pipe(z.string().max(TARGET_URL_MAX));

/** An ISO date-time with an offset (`2026-12-01T10:00:00Z`), as a Date. */
const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

/** Raw id; its format depends on `targetType` and is checked with the other target rules. */
const targetIdField = z.string().trim().min(1).max(64);

const fields = {
  title: textField(2, 60),
  subtitle: textField(0, 120),
  imageFileId: z.uuid(),
  placement: z.enum(BANNER_PLACEMENTS),
  category: categorySlugSchema.nullable(),
  targetType: z.enum(BANNER_TARGETS),
  targetId: targetIdField.nullable(),
  targetUrl: targetUrlSchema.nullable(),
  startsAt: instant.nullable(),
  endsAt: instant.nullable(),
  isActive: z.boolean(),
};

/** The fields the cross-field rules look at (a full banner, after defaults or after merging a PATCH). */
export type BannerShape = {
  placement: BannerPlacement;
  category: string | null;
  targetType: BannerTargetType;
  targetId: string | null;
  targetUrl: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
};

const uuidCheck = z.uuid();

/**
 * Rules between fields, as `{ path, message }`: shared by the create schema
 * and by PATCH (run on the stored row merged with the changes).
 */
export function bannerRuleIssues(b: BannerShape): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (b.category !== null && b.placement !== 'category_top') {
    issues.push({ path: 'category', message: 'only allowed with placement category_top' });
  }
  switch (b.targetType) {
    case 'none':
      if (b.targetId !== null) issues.push({ path: 'targetId', message: 'must be null when targetType is none' });
      if (b.targetUrl !== null) issues.push({ path: 'targetUrl', message: 'must be null when targetType is none' });
      break;
    case 'url':
      if (b.targetUrl === null) issues.push({ path: 'targetUrl', message: 'is required when targetType is url' });
      if (b.targetId !== null) issues.push({ path: 'targetId', message: 'must be null when targetType is url' });
      break;
    case 'provider':
    case 'service':
      if (b.targetId === null) issues.push({ path: 'targetId', message: `is required when targetType is ${b.targetType}` });
      else if (!uuidCheck.safeParse(b.targetId).success) issues.push({ path: 'targetId', message: `must be a ${b.targetType} id (uuid)` });
      if (b.targetUrl !== null) issues.push({ path: 'targetUrl', message: `must be null when targetType is ${b.targetType}` });
      break;
    case 'category':
      if (b.targetId === null) issues.push({ path: 'targetId', message: 'is required when targetType is category' });
      else if (!categorySlugSchema.safeParse(b.targetId).success || b.targetId !== b.targetId.toLowerCase()) {
        issues.push({ path: 'targetId', message: 'must be a category slug' });
      }
      if (b.targetUrl !== null) issues.push({ path: 'targetUrl', message: 'must be null when targetType is category' });
      break;
  }
  if (b.startsAt && b.endsAt && b.endsAt.getTime() <= b.startsAt.getTime()) {
    issues.push({ path: 'endsAt', message: 'must be after startsAt' });
  }
  return issues;
}

export const createBannerSchema = z
  .strictObject({
    title: fields.title,
    subtitle: fields.subtitle.default(''),
    imageFileId: fields.imageFileId,
    placement: fields.placement.default('home_hero'),
    category: fields.category.default(null),
    targetType: fields.targetType.default('none'),
    targetId: fields.targetId.default(null),
    targetUrl: fields.targetUrl.default(null),
    startsAt: fields.startsAt.default(null),
    endsAt: fields.endsAt.default(null),
    isActive: fields.isActive.default(true),
  })
  .superRefine((v, ctx) => {
    for (const i of bannerRuleIssues(v)) ctx.addIssue({ code: 'custom', path: [i.path], message: i.message });
  });
export type CreateBannerInput = z.infer<typeof createBannerSchema>;

/**
 * Any subset of the create body. Rules that need the stored row (target
 * consistency, the window against the stored start/end) run in the service
 * on the merged banner; the ones decidable from the body alone run here too.
 */
export const updateBannerSchema = z
  .strictObject({
    title: fields.title.optional(),
    subtitle: fields.subtitle.optional(),
    imageFileId: fields.imageFileId.optional(),
    placement: fields.placement.optional(),
    category: fields.category.optional(),
    targetType: fields.targetType.optional(),
    targetId: fields.targetId.optional(),
    targetUrl: fields.targetUrl.optional(),
    startsAt: fields.startsAt.optional(),
    endsAt: fields.endsAt.optional(),
    isActive: fields.isActive.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')
  .superRefine((v, ctx) => {
    if (v.category && v.placement && v.placement !== 'category_top') {
      ctx.addIssue({ code: 'custom', path: ['category'], message: 'only allowed with placement category_top' });
    }
    if (v.startsAt && v.endsAt && v.endsAt.getTime() <= v.startsAt.getTime()) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'must be after startsAt' });
    }
  });
export type UpdateBannerInput = z.infer<typeof updateBannerSchema>;

/** The full new order of one placement: every banner of it exactly once. */
export const reorderBannersSchema = z.strictObject({
  placement: z.enum(BANNER_PLACEMENTS),
  ids: z
    .array(z.uuid())
    .min(1)
    .max(200)
    .refine((v) => new Set(v).size === v.length, 'Duplicate ids'),
});
export type ReorderBannersInput = z.infer<typeof reorderBannersSchema>;

export const adminBannerListQuery = z.strictObject({
  placement: z.enum(BANNER_PLACEMENTS).optional(),
  status: z.enum(BANNER_STATUSES).optional(),
  q: textField(1, 80).optional(),
});
export type AdminBannerListQuery = z.infer<typeof adminBannerListQuery>;

export const publicBannerQuery = z.strictObject({
  placement: z.enum(BANNER_PLACEMENTS).default('home_hero'),
  /** For `category_top`: the category page being shown. Ignored for other placements. */
  category: categorySlugSchema.optional(),
});
export type PublicBannerQuery = z.infer<typeof publicBannerQuery>;

export const impressionsSchema = z.strictObject({
  ids: z
    .array(z.uuid())
    .min(1)
    .max(10)
    .refine((v) => new Set(v).size === v.length, 'Duplicate ids'),
});
export type ImpressionsInput = z.infer<typeof impressionsSchema>;

/** inactive if switched off; scheduled before startsAt; expired from endsAt on; live otherwise. */
export function bannerStatus(b: { isActive: boolean; startsAt: Date | null; endsAt: Date | null }, now = new Date()): BannerStatus {
  if (!b.isActive) return 'inactive';
  if (b.startsAt && b.startsAt.getTime() > now.getTime()) return 'scheduled';
  if (b.endsAt && b.endsAt.getTime() <= now.getTime()) return 'expired';
  return 'live';
}

import { z } from 'zod';
import { longTextField, textField } from '../common/text.js';

/**
 * Icon keys a category may use. Both clients map each key to a picture
 * (admin: lucide icons; app: its own icon set), so only keys from this list
 * are accepted. Add a key here and in both clients' maps together.
 */
export const CATEGORY_ICONS = [
  'camera',
  'video',
  'coffee',
  'cup',
  'party',
  'flower',
  'cake',
  'gift',
  'music',
  'mic',
  'utensils',
  'chef',
  'tent',
  'chair',
  'lights',
  'balloon',
  'dress',
  'scissors',
  'ring',
  'crown',
  'car',
  'star',
  'heart',
  'sparkles',
] as const;
export type CategoryIcon = (typeof CATEGORY_ICONS)[number];

/** A category key: lowercase latin, digits and `_`, 2–40 chars, starting with a letter (same as the DB check). */
export const categorySlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9_]{1,39}$/, 'must be 2-40 lowercase letters, digits or _, starting with a letter');

export const createCategorySchema = z.strictObject({
  slug: categorySlugSchema,
  name: textField(2, 40),
  description: longTextField(0, 300).optional(),
  icon: z.enum(CATEGORY_ICONS).default('sparkles'),
  /** A picture uploaded with purpose category_image; null = icon only. */
  imageFileId: z.uuid().nullable().optional(),
  /** Hidden until the team is ready to show it in the app. */
  isActive: z.boolean().default(true),
});
export type CreateCategoryInput = z.infer<typeof createCategorySchema>;

/** The slug never changes (every table points at it). */
export const updateCategorySchema = z
  .strictObject({
    name: textField(2, 40).optional(),
    description: longTextField(0, 300).optional(),
    icon: z.enum(CATEGORY_ICONS).optional(),
    /** null removes the picture (the icon stays). */
    imageFileId: z.uuid().nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;

/** The full new order: every category's slug exactly once. */
export const reorderCategoriesSchema = z.strictObject({
  slugs: z
    .array(categorySlugSchema)
    .min(1)
    .max(200)
    .refine((v) => new Set(v).size === v.length, 'Duplicate slugs'),
});
export type ReorderCategoriesInput = z.infer<typeof reorderCategoriesSchema>;

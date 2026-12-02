import { z } from 'zod';
import { pageQuery } from '../common/schemas.js';
import { longTextField, textField } from '../common/text.js';
import { categorySchema } from '../providers/providers.schemas.js';

/** Why an admin changed assignments: required, stored in the audit log and shown to the provider. */
const reasonField = textField(3, 300);

const nameField = textField(2, 80);
const descriptionField = longTextField(0, 500);
const sortOrderField = z.number().int().min(0).max(999);

export const SERVICE_STATUSES = ['active', 'archived', 'all'] as const;

export const serviceListQuery = pageQuery.extend({
  category: categorySchema.optional(),
  q: textField(1, 80).optional(),
  status: z.enum(SERVICE_STATUSES).default('active'),
});
export type ServiceListQuery = z.infer<typeof serviceListQuery>;

export const createServiceSchema = z.strictObject({
  category: categorySchema,
  name: nameField,
  description: descriptionField.optional(),
  sortOrder: sortOrderField.optional(),
});
export type CreateServiceInput = z.infer<typeof createServiceSchema>;

/** `category` is immutable after creation, so it is not accepted here (unknown key → 400). */
export const updateServiceSchema = z
  .strictObject({
    name: nameField.optional(),
    description: descriptionField.optional(),
    sortOrder: sortOrderField.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');
export type UpdateServiceInput = z.infer<typeof updateServiceSchema>;

/** Up to 100 UUIDs, duplicates dropped (order kept). */
const idList = z
  .array(z.uuid())
  .max(100)
  .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]);

export const serviceProvidersSchema = z
  .strictObject({ add: idList.optional(), remove: idList.optional(), reason: reasonField })
  .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, 'At least one provider id is required in add or remove')
  .refine((v) => !v.add?.some((id) => v.remove?.includes(id)), 'A provider id cannot be in both add and remove');
export type ServiceProvidersInput = z.infer<typeof serviceProvidersSchema>;

/** The provider's full set of services (an empty list removes them all). */
export const providerServicesSchema = z.strictObject({ serviceIds: idList, reason: reasonField });
export type ProviderServicesInput = z.infer<typeof providerServicesSchema>;

/**
 * Moves services to another category: listed ones (`serviceIds`), every service of
 * `fromCategory`, or both. `providers`: what happens to assignments of providers
 * that are not in the target category (default: they are removed, since a provider
 * only offers services of its own category). `dryRun` reports the effect without
 * changing anything, for the dashboard's confirmation step.
 */
export const moveServicesSchema = z
  .strictObject({
    serviceIds: idList.optional(),
    fromCategory: categorySchema.optional(),
    toCategory: categorySchema,
    providers: z.enum(['detach', 'keep']).default('detach'),
    reason: textField(3, 300).optional(),
    dryRun: z.boolean().default(false),
  })
  .refine((v) => (v.serviceIds?.length ?? 0) > 0 || v.fromCategory !== undefined, 'serviceIds or fromCategory is required')
  .refine((v) => v.fromCategory !== v.toCategory, 'fromCategory and toCategory must differ');
export type MoveServicesInput = z.infer<typeof moveServicesSchema>;

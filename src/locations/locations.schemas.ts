import { z } from 'zod';
import { textField } from '../common/text.js';

/** ISO 3166-1 alpha-2 (`SA`, `AE`), stored upper-case (same as the DB check). */
export const countryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'must be a 2-letter country code (ISO 3166-1)');

/** The calling code without "+": 1–4 digits, not starting with 0. A leading "+" or "00" is dropped. */
const dialCodeSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/^(\+|00)/, ''))
  .pipe(z.string().regex(/^[1-9]\d{0,3}$/, 'must be 1-4 digits, e.g. 966'));

const nationalLength = z.number().int().min(4).max(14);

const lengthRule = (v: { nationalMinLength?: number; nationalMaxLength?: number }) =>
  v.nationalMinLength === undefined || v.nationalMaxLength === undefined || v.nationalMaxLength >= v.nationalMinLength;

export const createCountrySchema = z
  .strictObject({
    code: countryCodeSchema,
    name: textField(2, 40),
    dialCode: dialCodeSchema,
    flag: z.string().trim().max(16).default(''),
    nationalMinLength: nationalLength.default(8),
    nationalMaxLength: nationalLength.default(10),
    /** Off by default: turning a country on lets its numbers receive sign-in codes. */
    isActive: z.boolean().default(false),
  })
  .refine(lengthRule, { path: ['nationalMaxLength'], message: 'must be ≥ nationalMinLength' });
export type CreateCountryInput = z.infer<typeof createCountrySchema>;

/** The code never changes (cities point at it). */
export const updateCountrySchema = z
  .strictObject({
    name: textField(2, 40).optional(),
    dialCode: dialCodeSchema.optional(),
    flag: z.string().trim().max(16).optional(),
    nationalMinLength: nationalLength.optional(),
    nationalMaxLength: nationalLength.optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(32_000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')
  .refine(lengthRule, { path: ['nationalMaxLength'], message: 'must be ≥ nationalMinLength' });
export type UpdateCountryInput = z.infer<typeof updateCountrySchema>;

export const adminCityListQuery = z.strictObject({
  country: countryCodeSchema.optional(),
  q: z.string().trim().max(60).optional(),
});
export type AdminCityListQuery = z.infer<typeof adminCityListQuery>;

export const createCitySchema = z.strictObject({
  countryCode: countryCodeSchema,
  name: textField(2, 60),
  region: textField(0, 60).default(''),
  isActive: z.boolean().default(true),
});
export type CreateCityInput = z.infer<typeof createCitySchema>;

/** Many cities of one country and region at once (one name per line in the dashboard). Existing names are skipped. */
export const bulkCitiesSchema = z.strictObject({
  countryCode: countryCodeSchema,
  region: textField(0, 60).default(''),
  names: z.array(textField(2, 60)).min(1).max(300),
});
export type BulkCitiesInput = z.infer<typeof bulkCitiesSchema>;

export const updateCitySchema = z
  .strictObject({
    name: textField(2, 60).optional(),
    region: textField(0, 60).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(32_000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');
export type UpdateCityInput = z.infer<typeof updateCitySchema>;

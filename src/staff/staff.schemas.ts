import { z } from 'zod';
import { emailSchema, usernameSchema } from '../auth/auth.schemas.js';
import { passwordSchema } from '../auth/password-policy.js';
import { phoneSchema } from '../common/phone.js';
import { pageQuery } from '../common/schemas.js';
import { textField } from '../common/text.js';
import { ALL_PERMISSIONS, ROLE_COLORS } from './permissions.js';

const permissionList = z.array(z.enum(ALL_PERMISSIONS as [string, ...string[]])).max(ALL_PERMISSIONS.length * 2);

export const roleCreateSchema = z.strictObject({
  name: textField(2, 40),
  description: textField(0, 200).nullable().optional(),
  color: z.enum(ROLE_COLORS).default('amber'),
  permissions: permissionList,
});
export type RoleCreate = z.infer<typeof roleCreateSchema>;

export const roleUpdateSchema = z
  .strictObject({
    name: textField(2, 40),
    description: textField(0, 200).nullable(),
    color: z.enum(ROLE_COLORS),
    permissions: permissionList,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type RoleUpdate = z.infer<typeof roleUpdateSchema>;

/** Hiring: a new dashboard account (separate from any customer/provider account). */
export const staffCreateSchema = z.strictObject({
  name: textField(2, 60),
  username: usernameSchema,
  phone: phoneSchema,
  email: emailSchema.optional(),
  jobTitle: textField(2, 60).optional(),
  roleId: z.uuid(),
  password: passwordSchema,
});
export type StaffCreate = z.infer<typeof staffCreateSchema>;

export const staffUpdateSchema = z
  .strictObject({
    name: textField(2, 60),
    jobTitle: textField(2, 60).nullable(),
    roleId: z.uuid(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type StaffUpdate = z.infer<typeof staffUpdateSchema>;

export const staffPasswordSchema = z.strictObject({ password: passwordSchema });

export const staffReasonSchema = z.strictObject({ reason: textField(3, 300).optional() });

export const staffListQuery = pageQuery.extend({
  q: z.string().trim().min(1).max(60).optional(),
  roleId: z.uuid().optional(),
  status: z.enum(['all', 'active', 'suspended']).default('all'),
});
export type StaffListQuery = z.infer<typeof staffListQuery>;

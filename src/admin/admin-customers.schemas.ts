import { z } from 'zod';
import { emailSchema } from '../auth/auth.schemas.js';
import { phoneSchema } from '../common/phone.js';
import { longTextField, textField } from '../common/text.js';

/** Staff edit of a customer: only the fields sent change; null clears an optional one. */
export const customerEditSchema = z
  .strictObject({
    name: textField(2, 60).optional(),
    fullName: textField(2, 80).nullable().optional(),
    phone: phoneSchema.optional(),
    email: emailSchema.nullable().optional(),
    city: textField(2, 40).nullable().optional(),
    district: textField(2, 60).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field');
export type CustomerEditInput = z.infer<typeof customerEditSchema>;

export const customerNoteSchema = z.strictObject({ text: longTextField(1, 1000) });

export const customerMessageSchema = z.strictObject({ title: textField(2, 60), body: longTextField(2, 300) });

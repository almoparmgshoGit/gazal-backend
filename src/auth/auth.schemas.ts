import { z } from 'zod';
import { phoneSchema } from '../common/phone.js';
import { textField } from '../common/text.js';
import { passwordSchema } from './password-policy.js';

export const otpPurposeSchema = z.enum(['register', 'login', 'reset_password', 'auth']);

export const requestOtpSchema = z.strictObject({ phone: phoneSchema, purpose: otpPurposeSchema });
export type RequestOtp = z.infer<typeof requestOtpSchema>;

export const verifyOtpSchema = z.strictObject({
  phone: phoneSchema,
  purpose: otpPurposeSchema,
  code: z.string().regex(/^\d{6}$/, 'must be 6 digits'),
});
export type VerifyOtp = z.infer<typeof verifyOtpSchema>;

const ticket = z.string().min(20).max(100);

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.]{3,30}$/, 'must be 3-30 characters: letters, digits, _ or .');

export const emailSchema = z.email().max(254).toLowerCase();

export const registerSchema = z.strictObject({
  verificationToken: ticket,
  username: usernameSchema,
  password: passwordSchema,
  name: textField(2, 60),
  fullName: textField(2, 120).optional(),
  email: emailSchema.optional(),
  city: textField(2, 60),
});
export type Register = z.infer<typeof registerSchema>;

export const loginSchema = z.strictObject({
  identifier: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(256), // no strength rules at sign-in: old passwords must still work
});
export type Login = z.infer<typeof loginSchema>;

export const otpLoginSchema = z.strictObject({ verificationToken: ticket });

export const resetPasswordSchema = z.strictObject({ verificationToken: ticket, newPassword: passwordSchema });
export type ResetPassword = z.infer<typeof resetPasswordSchema>;

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: passwordSchema,
});
export type ChangePassword = z.infer<typeof changePasswordSchema>;

export const refreshSchema = z.strictObject({ refreshToken: z.string().min(20).max(512) });

// ───────── Phone-first sign-in (the app's flow) ─────────

const linkToken = z.string().min(20).max(100);

export const phoneStartSchema = z.strictObject({ phone: phoneSchema });

export const phoneVerifySchema = z.strictObject({
  phone: phoneSchema,
  code: z.string().regex(/^\d{6}$/, 'must be 6 digits'),
  /** From `auth/google` when the Google account isn't linked yet: links it to this phone's account. */
  googleLinkToken: linkToken.optional(),
});
export type PhoneVerify = z.infer<typeof phoneVerifySchema>;

export const phoneRegisterSchema = z.strictObject({
  registrationToken: ticket,
  name: textField(2, 60),
  email: emailSchema.optional(),
  city: textField(2, 60).optional(),
  googleLinkToken: linkToken.optional(),
});
export type PhoneRegister = z.infer<typeof phoneRegisterSchema>;

export const googleSignInSchema = z.strictObject({ idToken: z.string().min(100).max(4096) });

export const adminLoginSchema = loginSchema;

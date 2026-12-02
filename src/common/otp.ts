import { z } from 'zod';

/**
 * Length of every one-time code (sign-in, bank change). It must match the code
 * length set for this application in the Authentica portal, and the app's
 * `OTP_LENGTH` (gazal-appp/src/constants/otp.ts).
 */
export const OTP_LENGTH = 4;

export const otpCodeSchema = z.string().regex(new RegExp(`^\\d{${OTP_LENGTH}}$`), `must be ${OTP_LENGTH} digits`);

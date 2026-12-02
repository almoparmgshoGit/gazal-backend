import { z } from 'zod';

const COMMON = new Set([
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password1',
  'qwerty123',
  'qwertyuiop',
  'abc12345',
  '11111111',
  '00000000',
  'iloveyou',
  'admin123',
  'welcome1',
  'gazal123',
  'jazl1234',
  'p@ssw0rd',
]);

/**
 * NIST SP 800-63B style: length over composition, a blocklist, and no
 * password equal to the username or phone. 8-128 characters (the hasher
 * itself refuses anything past 4 KiB).
 */
export const passwordSchema = z
  .string()
  .min(8, 'must be at least 8 characters')
  .max(128, 'must be at most 128 characters')
  .refine((v) => /\p{L}/u.test(v) && /\p{N}/u.test(v), 'must contain letters and numbers')
  .refine((v) => !COMMON.has(v.toLowerCase()), 'is too common')
  .refine((v) => !/^(.)\1+$/.test(v), 'is too simple');

export function passwordMatchesIdentity(password: string, ...identities: (string | null | undefined)[]) {
  const p = password.toLowerCase();
  return identities.some((id) => id && id.length >= 3 && p.includes(id.toLowerCase().replace(/^\+(966)?/, '')));
}

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';

/** Path ids: anything that isn't a UUID is "not found", never a database error. */
export function parseId(raw: string): string {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new NotFoundException();
  return parsed.data;
}

/** Bounded page/limit: deep offsets and huge pages are refused (pagination abuse). */
export const pageQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(100).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type PageQuery = z.infer<typeof pageQuery>;

export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/, 'Idempotency-Key must be 16-64 characters of [A-Za-z0-9_-]');

/** Validates an Idempotency-Key header value (required or optional). */
export function parseIdempotencyKey(raw: string | undefined, required: boolean): string | undefined {
  if (raw === undefined || raw === '') {
    if (required) throw new BadRequestException(['Idempotency-Key: header is required']);
    return undefined;
  }
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) throw new BadRequestException([`Idempotency-Key: ${parsed.error.issues[0].message}`]);
  return parsed.data;
}

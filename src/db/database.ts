import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

export type Database = NodePgDatabase;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
/** A repository method that may run inside a caller's transaction. */
export type DbOrTx = Database | Tx;

/** Postgres error codes we map to HTTP answers. Drizzle wraps the driver's error: walk the causes. */
export function pgErrorCode(error: unknown): string | undefined {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    e = e.cause as typeof e;
  }
  return undefined;
}

export function pgConstraint(error: unknown): string | undefined {
  for (let e = error as { constraint?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    if (typeof e.constraint === 'string') return e.constraint;
    e = e.cause as typeof e;
  }
  return undefined;
}

export const isUniqueViolation = (error: unknown, constraint?: string) =>
  pgErrorCode(error) === '23505' && (!constraint || pgConstraint(error) === constraint);

/**
 * Advisory-lock families. Each family has its own fixed namespace (the first
 * key of the two-key lock), so ids hashed in different families can never
 * collide. Never renumber or reuse a value.
 */
export const LOCK_NS = {
  teamInvite: 1,
  booking: 2,
  otp: 3,
} as const;
export type LockNamespace = (typeof LOCK_NS)[keyof typeof LOCK_NS];

/**
 * Takes a transaction-scoped advisory lock *without waiting*. Waiting would
 * hold a pooled connection per queued request, so one client firing many
 * parallel requests could starve the pool for everyone (DoS). Callers answer
 * "busy, retry" instead when this returns false.
 */
export async function tryXactLock(tx: Tx, namespace: LockNamespace, id: string): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(${namespace}::int4, hashtext(${id})) AS locked`,
  );
  return result.rows[0]?.locked === true;
}

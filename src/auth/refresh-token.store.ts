import { Injectable } from '@nestjs/common';
import { AuthenticationStorage, type RefreshTokenRecord, type RefreshTokenStore } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { refreshTokens, revokedTokenFamilies } from '../db/schema.js';

/**
 * A spent refresh token presented again within this window is a client retry, not theft: the app
 * was reloaded or killed after the server rotated the token but before it saved the successor, or
 * two requests raced. Without it, that client is signed out (its whole family revoked). Same idea as
 * Auth0's "reuse interval" / Okta's grace period. The window runs from the first use and never moves.
 */
export const REFRESH_REUSE_GRACE_MS = 60_000;

/**
 * Refresh tokens in Postgres (hashed ids only). `markRefreshTokenUsed` is a
 * single conditional UPDATE. Past the grace window a second use of a spent
 * token is treated as theft (the whole family is revoked).
 */
@Injectable()
export class DrizzleRefreshTokenStore implements RefreshTokenStore {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    storage: AuthenticationStorage,
  ) {
    storage.registerSource({ refreshTokens: this });
  }

  async getRefreshToken(id: string): Promise<RefreshTokenRecord | undefined> {
    const [row] = await this.db.select().from(refreshTokens).where(eq(refreshTokens.id, id)).limit(1);
    if (!row) return undefined;
    // Within the grace window a spent token reads as unspent, so the library rotates it again.
    const inGrace = !!row.usedAt && Date.now() - row.usedAt.getTime() < REFRESH_REUSE_GRACE_MS;
    if (inGrace) row.usedAt = null;
    return {
      id: row.id,
      familyId: row.familyId,
      userId: row.userId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      familyExpiresAt: row.familyExpiresAt,
      ...(row.usedAt && { usedAt: row.usedAt }),
      ...(row.claims && { claims: row.claims }),
    };
  }

  async saveRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.db.insert(refreshTokens).values({
      id: record.id,
      familyId: record.familyId,
      userId: record.userId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      familyExpiresAt: record.familyExpiresAt,
      usedAt: record.usedAt ?? null,
      claims: record.claims ?? null,
    });
    // Keep the table bounded: families past their absolute lifetime can never be used again.
    if (Math.random() < 0.02) {
      await this.db.delete(refreshTokens).where(lt(refreshTokens.familyExpiresAt, record.createdAt));
      await this.db
        .delete(revokedTokenFamilies)
        .where(lt(revokedTokenFamilies.revokedAt, sql`now() - interval '120 days'`));
    }
  }

  async markRefreshTokenUsed(id: string, at: Date): Promise<boolean> {
    // Unspent, or first spent less than the grace window ago (the first use time is kept, so the
    // window can't be stretched by retrying).
    const graceStart = new Date(at.getTime() - REFRESH_REUSE_GRACE_MS);
    const updated = await this.db
      .update(refreshTokens)
      .set({ usedAt: sql`coalesce(${refreshTokens.usedAt}, ${at})` })
      .where(and(eq(refreshTokens.id, id), or(isNull(refreshTokens.usedAt), gt(refreshTokens.usedAt, graceStart))))
      .returning({ id: refreshTokens.id });
    return updated.length === 1;
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.db.insert(revokedTokenFamilies).values({ familyId }).onConflictDoNothing();
  }

  async isRefreshTokenFamilyRevoked(familyId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ familyId: revokedTokenFamilies.familyId })
      .from(revokedTokenFamilies)
      .where(eq(revokedTokenFamilies.familyId, familyId))
      .limit(1);
    return !!row;
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    const families = await this.db
      .selectDistinct({ familyId: refreshTokens.familyId })
      .from(refreshTokens)
      .where(eq(refreshTokens.userId, userId));
    if (families.length === 0) return;
    await this.db
      .insert(revokedTokenFamilies)
      .values(families.map((f) => ({ familyId: f.familyId })))
      .onConflictDoNothing();
  }
}

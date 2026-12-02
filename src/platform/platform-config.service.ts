import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import type { Database, DbOrTx } from '../db/database.js';
import { platformConfig } from '../db/schema.js';

export type PlatformConfig = typeof platformConfig.$inferSelect;

/** The single platform_config row (commission, VAT, timers, penalty thresholds). */
@Injectable()
export class PlatformConfigService {
  private cache?: { value: PlatformConfig; at: number };

  constructor(@InjectDrizzle() private readonly db: Database) {}

  async get(db: DbOrTx = this.db): Promise<PlatformConfig> {
    if (db === this.db && this.cache && Date.now() - this.cache.at < 10_000) return this.cache.value;
    let [row] = await db.select().from(platformConfig).where(eq(platformConfig.id, 1)).limit(1);
    if (!row) {
      await db.insert(platformConfig).values({ id: 1 }).onConflictDoNothing();
      [row] = await db.select().from(platformConfig).where(eq(platformConfig.id, 1)).limit(1);
    }
    if (db === this.db) this.cache = { value: row, at: Date.now() };
    return row;
  }

  async update(patch: Partial<Omit<PlatformConfig, 'id' | 'updatedAt'>>) {
    await this.get();
    const [row] = await this.db.update(platformConfig).set(patch).where(eq(platformConfig.id, 1)).returning();
    this.cache = { value: row, at: Date.now() };
    return row;
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import type { Database, DbOrTx } from '../db/database.js';
import { auditLogs } from '../db/schema.js';

export interface AuditEntry {
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

/**
 * Append-only record of security-relevant actions (sign-ins, password
 * changes, admin decisions, payouts, payments). Metadata never includes
 * secrets, tokens, codes or full IBANs.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@InjectDrizzle() private readonly db: Database) {}

  async record(entry: AuditEntry, db: DbOrTx = this.db) {
    try {
      await db.insert(auditLogs).values({
        actorUserId: entry.actorUserId ?? null,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? null,
        metadata: entry.metadata ?? {},
        ip: entry.ip ?? null,
      });
    } catch (error) {
      if (db !== this.db) throw error; // inside a transaction: fail it rather than lose the trail
      this.logger.error({ msg: 'audit write failed', action: entry.action, error: (error as Error).message });
    }
  }
}

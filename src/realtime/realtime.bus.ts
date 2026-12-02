import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { Subject } from 'rxjs';
import { ENV, type Env } from '../config/env.js';
import type { Database, DbOrTx } from '../db/database.js';
import { connectionConfig } from '../db/database.module.js';
import { REALTIME_CHANNEL, type BusEvent } from './realtime.events.js';

/** Postgres refuses NOTIFY payloads of 8000 bytes or more. */
const MAX_PAYLOAD_BYTES = 7_900;
const RECONNECT_MAX_MS = 30_000;

/**
 * The realtime event bus, on Postgres LISTEN/NOTIFY:
 *  - `publish(event, tx)` runs `pg_notify` in the caller's transaction, so the
 *    event is delivered only if that transaction commits (a rolled-back action
 *    tells no one), and it reaches every API instance;
 *  - one dedicated connection per instance LISTENs and feeds `events$`.
 * Database triggers publish booking changes on the same channel.
 */
@Injectable()
export class RealtimeBus implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RealtimeBus.name);
  private readonly subject = new Subject<BusEvent>();
  readonly events$ = this.subject.asObservable();
  private client: pg.Client | null = null;
  private stopped = false;
  private retryMs = 1_000;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit() {
    if (this.env.NODE_ENV === 'test') return;
    void this.connect();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    await this.client?.end().catch(() => undefined);
    this.subject.complete();
  }

  /**
   * Announces an event once `db` commits (immediately when `db` is the pool).
   * Never throws outside a transaction: realtime is best effort there, the
   * data is already saved and clients catch up on their next fetch.
   */
  async publish(event: BusEvent, db: DbOrTx = this.db) {
    const payload = fit(event);
    if (!payload) {
      this.logger.warn({ msg: 'realtime event too large, dropped', t: event.t });
      return;
    }
    try {
      await db.execute(sql`SELECT pg_notify(${REALTIME_CHANNEL}, ${payload})`);
    } catch (error) {
      if (db !== this.db) throw error; // inside a transaction: let the caller's transaction fail as usual
      this.logger.warn({ msg: 'realtime publish failed', t: event.t, error: (error as Error).message });
    }
  }

  private async connect() {
    if (this.stopped) return;
    const client = new pg.Client({
      ...connectionConfig(this.env.DATABASE_LISTEN_URL ?? unpooledUrl(this.env.DATABASE_URL)),
      application_name: 'gazal-api-realtime',
      keepAlive: true,
    });
    client.on('notification', (msg) => {
      if (msg.channel !== REALTIME_CHANNEL || !msg.payload) return;
      try {
        this.subject.next(JSON.parse(msg.payload) as BusEvent);
      } catch {
        this.logger.warn({ msg: 'unreadable realtime payload' });
      }
    });
    const onDown = (error?: Error) => {
      if (this.client !== client) return;
      this.client = null;
      client.removeAllListeners();
      void client.end().catch(() => undefined);
      if (this.stopped) return;
      this.logger.warn({ msg: 'realtime listener disconnected, reconnecting', retryMs: this.retryMs, error: error?.message });
      this.retryTimer = setTimeout(() => void this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, RECONNECT_MAX_MS);
    };
    client.on('error', onDown);
    client.on('end', () => onDown());
    this.client = client;
    try {
      await client.connect();
      await client.query(`LISTEN ${REALTIME_CHANNEL}`);
      this.retryMs = 1_000;
      this.logger.log('realtime listener connected');
    } catch (error) {
      onDown(error as Error);
    }
  }
}

/** The event as JSON, shortened (message text dropped) when it would not fit in a NOTIFY payload. */
function fit(event: BusEvent): string | null {
  let json = JSON.stringify(event);
  if (Buffer.byteLength(json, 'utf8') < MAX_PAYLOAD_BYTES) return json;
  if ((event.t === 'chat.message' || event.t === 'support.message') && event.message.text !== null) {
    json = JSON.stringify({ ...event, message: { ...event.message, text: null } });
    if (Buffer.byteLength(json, 'utf8') < MAX_PAYLOAD_BYTES) return json;
  }
  return null;
}

/** Neon: the "-pooler" host is PgBouncer in transaction mode, where LISTEN doesn't work; the same host without it is direct. */
export function unpooledUrl(databaseUrl: string) {
  const url = new URL(databaseUrl);
  url.hostname = url.hostname.replace(/-pooler(?=\.)/, '');
  return url.toString();
}

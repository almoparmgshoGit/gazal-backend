import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { Interval } from '@nestjs/schedule';
import { inArray, sql } from 'drizzle-orm';
import { ENV, type Env } from '../config/env.js';
import type { Database } from '../db/database.js';
import { pushTokens } from '../db/schema.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const BATCH = 500;
/** Expo accepts at most 100 messages per request. */
const EXPO_CHUNK = 100;
/** Older notifications (server was down) are marked sent without buzzing phones about stale news. */
const MAX_AGE_MINUTES = 30;

interface Due {
  id: string;
  role: string;
  kind: string;
  title: string;
  body: string;
  booking_id: string | null;
  token: string | null;
  fresh: boolean;
}

/**
 * Push delivery from the notifications table (transactional outbox): a row
 * is claimed only after the action that created it committed, and claiming
 * is a conditional UPDATE with SKIP LOCKED, so several API instances never
 * push the same notification twice.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private running = false;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Interval(3_000)
  async tick() {
    if (this.running || this.env.NODE_ENV === 'test') return;
    this.running = true;
    try {
      // Drain the backlog (a broadcast can be thousands of rows) without blocking the next tick forever.
      for (let i = 0; i < 20 && (await this.sendBatch()) === BATCH; i++);
    } catch (error) {
      this.logger.error({ msg: 'push tick failed', error: (error as Error).message });
    } finally {
      this.running = false;
    }
  }

  /** Claims up to BATCH unsent notifications, sends them, returns how many were claimed. */
  async sendBatch(): Promise<number> {
    const claimed = await this.db.execute<Due>(sql`
      WITH due AS (
        SELECT id FROM notifications
        WHERE pushed_at IS NULL
        ORDER BY created_at
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE notifications n SET pushed_at = now()
        FROM due WHERE n.id = due.id AND n.pushed_at IS NULL
        RETURNING n.id, n.user_id, n.role, n.kind, n.title, n.body, n.booking_id,
                  n.created_at > now() - make_interval(mins => ${MAX_AGE_MINUTES}) AS fresh
      )
      SELECT c.id, c.role, c.kind, c.title, c.body, c.booking_id, c.fresh, t.token
      FROM claimed c LEFT JOIN push_tokens t ON t.user_id = c.user_id
    `);
    const ids = new Set(claimed.rows.map((r) => r.id));
    const messages = claimed.rows
      .filter((r) => r.token && r.fresh)
      .map((r) => ({
        to: r.token!,
        title: r.title,
        body: r.body,
        sound: 'default',
        channelId: 'default',
        data: { notificationId: r.id, role: r.role, kind: r.kind, bookingId: r.booking_id },
      }));
    for (let i = 0; i < messages.length; i += EXPO_CHUNK) await this.send(messages.slice(i, i + EXPO_CHUNK));
    return ids.size;
  }

  private async send(messages: { to: string }[]) {
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(this.env.EXPO_ACCESS_TOKEN && { authorization: `Bearer ${this.env.EXPO_ACCESS_TOKEN}` }),
        },
        body: JSON.stringify(messages),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.logger.warn({ msg: 'expo push refused', status: res.status });
        return;
      }
      const { data } = (await res.json()) as { data?: { status: string; details?: { error?: string } }[] };
      // Uninstalled apps / revoked permissions: stop sending to those devices.
      const dead = (data ?? [])
        .map((t, i) => (t.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? messages[i].to : null))
        .filter((t): t is string => !!t);
      if (dead.length) await this.db.delete(pushTokens).where(inArray(pushTokens.token, dead));
    } catch (error) {
      // Push is best effort: the notification is still in the app's list.
      this.logger.warn({ msg: 'expo push failed', error: (error as Error).message });
    }
  }
}

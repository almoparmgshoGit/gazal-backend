import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { PageQuery } from '../common/schemas.js';
import type { Database, DbOrTx } from '../db/database.js';
import { notifications, providers, pushTokens, teamMembers, users } from '../db/schema.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';

export type NotificationRole = 'customer' | 'provider' | 'worker' | 'admin';
export type AudienceRole = Exclude<NotificationRole, 'admin'>;

export interface NewNotification {
  userId: string;
  role: NotificationRole;
  kind: string;
  title: string;
  body: string;
  bookingId?: string | null;
}

export type AdminNotification = Omit<NewNotification, 'userId' | 'role'>;

@Injectable()
export class NotificationsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly realtime: RealtimeBus,
  ) {}

  /**
   * Inserted in the caller's transaction when given, so a rolled-back action
   * sends nothing. Push delivery reads the committed rows afterwards
   * (PushService), so a phone is never told about something that didn't happen.
   * The live (WebSocket) copy is announced in the same transaction, so it too
   * goes out only on commit.
   */
  async notify(items: NewNotification | NewNotification[], db: DbOrTx = this.db) {
    const rows = Array.isArray(items) ? items : [items];
    if (rows.length === 0) return;
    const inserted = await db
      .insert(notifications)
      .values(rows.map((n) => ({ ...n, bookingId: n.bookingId ?? null })))
      .returning();
    await this.announce(inserted, db);
  }

  private async announce(rows: (typeof notifications.$inferSelect)[], db: DbOrTx) {
    for (const n of rows) {
      await this.realtime.publish(
        {
          t: 'notification',
          userId: n.userId,
          n: { id: n.id, role: n.role, kind: n.kind, title: n.title, body: n.body, bookingId: n.bookingId, createdAt: n.createdAt.toISOString() },
        },
        db,
      );
    }
  }

  /** One row per active admin: what shows in the dashboard bell. */
  async notifyAdmins(item: AdminNotification, db: DbOrTx = this.db) {
    const admins = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.isAdmin, true), eq(users.status, 'active')));
    if (admins.length === 0) return;
    // Admins read these in the dashboard bell; there is no admin app to push to.
    const now = new Date();
    const inserted = await db.insert(notifications).values(
      admins.map((a) => ({
        userId: a.id,
        role: 'admin' as const,
        kind: item.kind,
        title: item.title,
        body: item.body,
        bookingId: item.bookingId ?? null,
        pushedAt: now,
      })),
    ).returning();
    await this.announce(inserted, db);
  }

  /**
   * Who an audience is: customers = every active non-admin account;
   * providers = owners of approved or paused providers; workers = active
   * team members with an account.
   */
  async audienceCounts() {
    const [customer, provider, worker] = await Promise.all(
      (['customer', 'provider', 'worker'] as const).map(async (role) => {
        const [{ n }] = await this.db
          .select({ n: sql<number>`count(DISTINCT a.user_id)::int` })
          .from(sql`(${audienceSql(role)}) a`);
        return n;
      }),
    );
    return { customer, provider, worker };
  }

  /**
   * Fans one message out to every user in the chosen audiences, in a single
   * INSERT … SELECT. Someone in several audiences gets it once, under the
   * first matching role (provider, then worker, then customer), so their
   * phone doesn't buzz twice.
   */
  async fanOut(broadcastId: string, roles: AudienceRole[], title: string, body: string, db: DbOrTx = this.db) {
    const ordered = (['provider', 'worker', 'customer'] as const).filter((r) => roles.includes(r));
    const union = sql.join(
      ordered.map((r, i) => sql`SELECT user_id, ${r}::notification_role AS role, ${i}::int AS prio FROM (${audienceSql(r)}) a${sql.raw(String(i))}`),
      sql` UNION ALL `,
    );
    const result = await db.execute<{ n: number }>(sql`
      WITH ins AS (
        INSERT INTO notifications (user_id, role, kind, title, body, broadcast_id)
        SELECT DISTINCT ON (user_id) user_id, role, 'broadcast', ${title}, ${body}, ${broadcastId}::uuid
        FROM (${union}) u
        ORDER BY user_id, prio
        RETURNING 1
      )
      SELECT count(*)::int AS n FROM ins
    `);
    // One event for the whole audience (not one per row): connected apps refresh their bell.
    await this.realtime.publish({ t: 'notification.broadcast', roles: ordered }, db);
    return result.rows[0]?.n ?? 0;
  }

  async list(userId: string, role: NotificationRole | undefined, { page, limit }: PageQuery) {
    const where = and(eq(notifications.userId, userId), role ? eq(notifications.role, role) : undefined);
    const rows = await this.db
      .select()
      .from(notifications)
      .where(where)
      .orderBy(desc(notifications.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    const [{ unread }] = await this.db
      .select({ unread: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(where, isNull(notifications.readAt)));
    return {
      unread,
      items: rows.map((n) => ({
        id: n.id,
        role: n.role,
        kind: n.kind,
        title: n.title,
        body: n.body,
        bookingId: n.bookingId,
        read: !!n.readAt,
        createdAt: n.createdAt,
      })),
    };
  }

  async unreadCount(userId: string, role: NotificationRole | undefined) {
    const [{ unread }] = await this.db
      .select({ unread: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.userId, userId), role ? eq(notifications.role, role) : undefined, isNull(notifications.readAt)));
    return { unread };
  }

  async markRead(userId: string, id: string) {
    const updated = await this.db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .returning({ id: notifications.id });
    if (updated.length === 0) throw new NotFoundException();
  }

  async markAllRead(userId: string, role?: NotificationRole) {
    await this.db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.userId, userId), role ? eq(notifications.role, role) : undefined, isNull(notifications.readAt)));
  }

  /** Registers this device for push. A token seen under another account moves to the current one (shared phone). */
  async registerPushToken(userId: string, token: string, platform: 'ios' | 'android') {
    await this.db
      .insert(pushTokens)
      .values({ token, userId, platform })
      .onConflictDoUpdate({ target: pushTokens.token, set: { userId, platform, updatedAt: new Date() } });
  }

  /** Sign-out: this device stops receiving the account's notifications. */
  async removePushToken(userId: string, token: string) {
    await this.db.delete(pushTokens).where(and(eq(pushTokens.token, token), eq(pushTokens.userId, userId)));
  }
}

/** `SELECT user_id` for one audience (see audienceCounts). */
function audienceSql(role: AudienceRole) {
  switch (role) {
    case 'customer':
      return sql`SELECT ${users.id} AS user_id FROM ${users} WHERE ${users.isAdmin} = false AND ${users.status} = 'active'`;
    case 'provider':
      return sql`SELECT ${providers.ownerUserId} AS user_id FROM ${providers} JOIN ${users} ON ${users.id} = ${providers.ownerUserId}
        WHERE ${providers.status} IN ('approved', 'paused') AND ${users.status} = 'active'`;
    case 'worker':
      return sql`SELECT DISTINCT ${teamMembers.userId} AS user_id FROM ${teamMembers} JOIN ${users} ON ${users.id} = ${teamMembers.userId}
        WHERE ${teamMembers.status} = 'active' AND ${users.status} = 'active'`;
  }
}

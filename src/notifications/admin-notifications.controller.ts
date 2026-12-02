import { Body, Controller, Get, Ip, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { pageQuery, type PageQuery } from '../common/schemas.js';
import { textField, longTextField } from '../common/text.js';
import type { Database } from '../db/database.js';
import { notificationBroadcasts, notifications } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { NotificationsService } from './notifications.service.js';

const broadcastSchema = z.strictObject({
  audiences: z
    .array(z.enum(['customer', 'provider', 'worker']))
    .min(1)
    .max(3)
    .transform((a) => [...new Set(a)]),
  title: textField(2, 60),
  body: longTextField(2, 150),
});
type BroadcastInput = z.infer<typeof broadcastSchema>;

/** Dashboard: send a notification to whole audiences of the app, and see what was sent. */
@Controller('admin/notifications')
@Can(RolesPolicy, 'admin')
export class AdminNotificationsController {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** How many people each audience reaches right now. */
  @Get('audiences')
  @Requires('notifications.send')
  audiences() {
    return this.notifications.audienceCounts();
  }

  @Get('broadcasts')
  @Requires('notifications.send')
  async broadcasts(@Query({ schema: pageQuery }) { page, limit }: PageQuery) {
    const rows = await this.db
      .select({
        id: notificationBroadcasts.id,
        audiences: notificationBroadcasts.audiences,
        title: notificationBroadcasts.title,
        body: notificationBroadcasts.body,
        recipients: notificationBroadcasts.recipients,
        createdAt: notificationBroadcasts.createdAt,
        read: sql<number>`(SELECT count(*)::int FROM ${notifications} WHERE ${notifications.broadcastId} = ${notificationBroadcasts.id} AND ${notifications.readAt} IS NOT NULL)`,
      })
      .from(notificationBroadcasts)
      .orderBy(desc(notificationBroadcasts.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return { page, items: rows };
  }

  @Post('broadcasts')
  @Requires('notifications.send')
  async send(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: broadcastSchema }) body: BroadcastInput) {
    return this.db.transaction(async (tx) => {
      const [b] = await tx
        .insert(notificationBroadcasts)
        .values({ sentByUserId: user.id, audiences: body.audiences, title: body.title, body: body.body })
        .returning();
      const recipients = await this.notifications.fanOut(b.id, body.audiences, body.title, body.body, tx);
      await tx.update(notificationBroadcasts).set({ recipients }).where(eq(notificationBroadcasts.id, b.id));
      await this.audit.record(
        { actorUserId: user.id, action: 'admin.notification_broadcast', entityType: 'notification_broadcast', entityId: b.id, metadata: { audiences: body.audiences, recipients }, ip },
        tx,
      );
      return { id: b.id, audiences: b.audiences, title: b.title, body: b.body, recipients, read: 0, createdAt: b.createdAt };
    });
  }
}

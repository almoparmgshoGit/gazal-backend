import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { pageQuery, parseId } from '../common/schemas.js';
import { NotificationsService } from './notifications.service.js';

const role = z.enum(['customer', 'provider', 'worker', 'admin']).optional();
const listQuery = pageQuery.extend({ role });
const roleQuery = z.strictObject({ role });
/** Expo push token, e.g. ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]. */
const pushToken = z.string().regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/, 'not an Expo push token');
const pushTokenBody = z.strictObject({ token: pushToken, platform: z.enum(['ios', 'android']) });
const pushTokenDelete = z.strictObject({ token: pushToken });

@Controller('notifications')
@Can.Anyone() // every query is scoped to the signed-in user
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listQuery }) query: z.infer<typeof listQuery>) {
    return this.notifications.list(user.id, query.role, query);
  }

  /** Cheap badge count for polling. */
  @Get('unread-count')
  unreadCount(@CurrentUser() user: AuthUser, @Query({ schema: roleQuery }) query: z.infer<typeof roleQuery>) {
    return this.notifications.unreadCount(user.id, query.role);
  }

  @Post('read-all')
  @HttpCode(204)
  async readAll(@CurrentUser() user: AuthUser, @Query({ schema: roleQuery }) query: z.infer<typeof roleQuery>) {
    await this.notifications.markAllRead(user.id, query.role);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.notifications.markRead(user.id, parseId(id));
  }

  @Put('push-token')
  @HttpCode(204)
  async registerPushToken(@CurrentUser() user: AuthUser, @Body({ schema: pushTokenBody }) body: z.infer<typeof pushTokenBody>) {
    await this.notifications.registerPushToken(user.id, body.token, body.platform);
  }

  @Delete('push-token')
  @HttpCode(204)
  async removePushToken(@CurrentUser() user: AuthUser, @Body({ schema: pushTokenDelete }) body: z.infer<typeof pushTokenDelete>) {
    await this.notifications.removePushToken(user.id, body.token);
  }
}

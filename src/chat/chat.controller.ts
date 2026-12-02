import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId } from '../common/schemas.js';
import { ChatService, listMessagesQuery, sendMessageSchema, type SendMessage } from './chat.service.js';

const readSchema = z.strictObject({ seq: z.number().int().min(0).max(2_147_483_647) });

@Controller()
@Can.Anyone() // participation in the booking is checked in the service
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Get('conversations')
  conversations(@CurrentUser() user: AuthUser) {
    return this.chat.conversations(user.id);
  }

  @Get('bookings/:id/messages')
  list(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query({ schema: listMessagesQuery }) q: z.infer<typeof listMessagesQuery>) {
    return this.chat.list(user.id, parseId(id), q.afterSeq, q.limit);
  }

  @Post('bookings/:id/messages')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  send(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: sendMessageSchema }) body: SendMessage) {
    return this.chat.send(user.id, parseId(id), body);
  }

  @Post('bookings/:id/messages/read')
  @HttpCode(204)
  async read(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: readSchema }) body: { seq: number }) {
    await this.chat.markRead(user.id, parseId(id), body.seq);
  }
}

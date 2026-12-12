import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import {
  adminTicketsQuery,
  adminUpdateTicketSchema,
  createTicketSchema,
  myTicketsQuery,
  supportMessageSchema,
  supportMessagesQuery,
  supportReadSchema,
  type AdminTicketsQuery,
  type AdminUpdateTicket,
  type CreateTicket,
  type MyTicketsQuery,
  type SupportMessageInput,
  type SupportMessagesQuery,
} from './support.schemas.js';
import { SupportService } from './support.service.js';

/** The app's help desk: a user's own tickets (others answer 404). */
@Controller('support/tickets')
@Can.Anyone()
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: myTicketsQuery }) q: MyTicketsQuery) {
    return this.support.myTickets(user.id, q);
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  create(@CurrentUser() user: AuthUser, @Body({ schema: createTicketSchema }) body: CreateTicket) {
    return this.support.create(user.id, body);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.support.myTicket(user.id, parseId(id));
  }

  @Get(':id/messages')
  messages(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query({ schema: supportMessagesQuery }) q: SupportMessagesQuery) {
    return this.support.myMessages(user.id, parseId(id), q.afterSeq, q.limit);
  }

  @Post(':id/messages')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  send(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: supportMessageSchema }) body: SupportMessageInput) {
    return this.support.userSend(user.id, parseId(id), body.text);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: supportReadSchema }) body: { seq: number }) {
    await this.support.userRead(user.id, parseId(id), body.seq);
  }

  @Post(':id/close')
  close(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.support.userClose(user.id, parseId(id));
  }
}

/** Dashboard: the support inbox. */
@Controller('admin/support')
@Can(RolesPolicy, 'admin')
export class AdminSupportController {
  constructor(private readonly support: SupportService) {}

  @Get('summary')
  @Requires('support.view')
  summary(@CurrentUser() user: AuthUser) {
    return this.support.adminSummary(user.id);
  }

  @Get('assignees')
  @Requires('support.view')
  assignees() {
    return this.support.assignees();
  }

  @Get('tickets')
  @Requires('support.view')
  list(@CurrentUser() user: AuthUser, @Query({ schema: adminTicketsQuery }) q: AdminTicketsQuery) {
    return this.support.adminList(user, q);
  }

  @Get('tickets/:id')
  @Requires('support.view')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.support.adminTicket(user, parseId(id));
  }

  @Get('tickets/:id/messages')
  @Requires('support.view')
  messages(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query({ schema: supportMessagesQuery }) q: SupportMessagesQuery) {
    return this.support.adminMessages(user, parseId(id), q.afterSeq, q.limit);
  }

  /** Clause 11: the linked booking's customer↔provider chat, read-only and audited. 400 when the ticket has no booking. */
  @Get('tickets/:id/booking-messages')
  @Requires('support.view')
  bookingMessages(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Query({ schema: supportMessagesQuery }) q: SupportMessagesQuery) {
    return this.support.adminBookingMessages(user, parseId(id), q.afterSeq, q.limit, ip);
  }

  @Post('tickets/:id/messages')
  @Requires('support.reply')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  send(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: supportMessageSchema }) body: SupportMessageInput) {
    return this.support.staffSend(user, parseId(id), body.text);
  }

  @Post('tickets/:id/read')
  @Requires('support.view')
  @HttpCode(204)
  async read(@Param('id') id: string, @Body({ schema: supportReadSchema }) body: z.infer<typeof supportReadSchema>) {
    await this.support.staffRead(parseId(id), body.seq);
  }

  @Patch('tickets/:id')
  @Requires('support.reply')
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminUpdateTicketSchema }) body: AdminUpdateTicket) {
    return this.support.staffUpdate(user, parseId(id), body, ip);
  }
}

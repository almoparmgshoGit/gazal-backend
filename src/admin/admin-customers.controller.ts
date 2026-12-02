import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import { customerEditSchema, customerMessageSchema, customerNoteSchema, type CustomerEditInput } from './admin-customers.schemas.js';
import { AdminCustomersService } from './admin-customers.service.js';

const WRITE_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/**
 * One customer's page in the dashboard: full history, internal notes, a
 * message to the customer's app, and profile edits. The list, suspend and
 * unpause live in AdminController; coupon grants in admin/discounts; turning
 * a customer into a provider is POST admin/providers with their phone.
 */
@Controller('admin/customers')
@Can(RolesPolicy, 'admin')
export class AdminCustomersController {
  constructor(private readonly customers: AdminCustomersService) {}

  @Get(':id')
  @Requires('customers.view')
  detail(@Param('id') id: string) {
    return this.customers.detail(parseId(id));
  }

  @Patch(':id')
  @Requires('customers.manage')
  @Throttle(WRITE_LIMIT)
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: customerEditSchema }) body: CustomerEditInput) {
    return this.customers.update({ id: user.id, ip }, parseId(id), body);
  }

  @Post(':id/notes')
  @Requires('customers.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  addNote(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: customerNoteSchema }) body: z.infer<typeof customerNoteSchema>) {
    return this.customers.addNote({ id: user.id, ip }, parseId(id), body.text);
  }

  @Post(':id/message')
  @Requires('customers.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  message(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: customerMessageSchema }) body: z.infer<typeof customerMessageSchema>) {
    return this.customers.sendMessage({ id: user.id, ip }, parseId(id), body.title, body.body);
  }
}

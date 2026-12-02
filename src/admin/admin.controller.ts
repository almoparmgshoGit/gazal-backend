import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { pageQuery, type PageQuery, parseId } from '../common/schemas.js';
import {
  configSchema,
  customerListQuery,
  payoutListQuery,
  reasonSchema,
  userListQuery,
  type ConfigInput,
} from './admin.schemas.js';
import { AdminService } from './admin.service.js';
import { OverviewService } from './overview.service.js';

const optionalReason = z.strictObject({ reason: z.string().trim().min(3).max(300).optional() });

/**
 * Operations console. Every route requires a staff account (`isAdmin`) AND the
 * route's permission from the employee's role, both read fresh from the
 * database on each request.
 */
@Controller('admin')
@Can(RolesPolicy, 'admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly overviewService: OverviewService,
  ) {}

  /** Everything the dashboard home shows, from the database. */
  @Get('overview')
  @Requires('overview.view')
  overview() {
    return this.overviewService.overview();
  }

  @Get('config')
  @Requires('settings.view')
  config() {
    return this.admin.getConfig();
  }

  @Patch('config')
  @Requires('settings.manage')
  updateConfig(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: configSchema }) body: ConfigInput) {
    return this.admin.updateConfig({ id: user.id, ip }, body);
  }

  // GET providers, GET providers/:id → AdminOpsController.

  @Post('providers/:id/approve')
  @Requires('applications.review')
  @HttpCode(200)
  approve(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.setProviderStatus({ id: user.id, ip }, parseId(id), 'approve');
  }

  @Post('providers/:id/reject')
  @Requires('applications.review')
  @HttpCode(200)
  reject(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: reasonSchema }) body: { reason: string }) {
    return this.admin.setProviderStatus({ id: user.id, ip }, parseId(id), 'reject', body.reason);
  }

  @Post('providers/:id/pause')
  @Requires('providers.manage')
  @HttpCode(200)
  pause(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: reasonSchema }) body: { reason: string }) {
    return this.admin.setProviderStatus({ id: user.id, ip }, parseId(id), 'pause', body.reason);
  }

  @Post('providers/:id/unpause')
  @Requires('providers.manage')
  @HttpCode(200)
  unpause(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.setProviderStatus({ id: user.id, ip }, parseId(id), 'unpause');
  }

  @Get('customers')
  @Requires('customers.view')
  customers(@Query({ schema: customerListQuery }) q: z.infer<typeof customerListQuery>) {
    return this.admin.listCustomers(q.status, q.q, q);
  }

  @Get('users')
  @Requires('customers.view')
  users(@Query({ schema: userListQuery }) q: z.infer<typeof userListQuery>) {
    return this.admin.listUsers(q.q, q);
  }

  @Post('users/:id/suspend')
  @Requires('customers.manage')
  @HttpCode(200)
  suspend(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: optionalReason }) body: { reason?: string }) {
    return this.admin.setUserStatus({ id: user.id, ip }, parseId(id), 'suspended', body.reason);
  }

  @Post('users/:id/unsuspend')
  @Requires('customers.manage')
  @HttpCode(200)
  unsuspend(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.setUserStatus({ id: user.id, ip }, parseId(id), 'active');
  }

  @Post('users/:id/unpause-customer')
  @Requires('customers.manage')
  @HttpCode(200)
  unpauseCustomer(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.unpauseCustomer({ id: user.id, ip }, parseId(id));
  }

  @Get('payouts')
  @Requires('finance.view')
  payouts(@Query({ schema: payoutListQuery }) q: z.infer<typeof payoutListQuery>) {
    return this.admin.listPayouts(q.status, q);
  }

  @Post('payouts/:id/mark-paid')
  @Requires('finance.payouts')
  @HttpCode(200)
  payoutPaid(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.resolvePayout({ id: user.id, ip }, parseId(id), 'paid');
  }

  @Post('payouts/:id/mark-failed')
  @Requires('finance.payouts')
  @HttpCode(200)
  payoutFailed(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.resolvePayout({ id: user.id, ip }, parseId(id), 'failed');
  }

  @Get('refunds')
  @Requires('finance.view')
  refunds() {
    return this.admin.listRefunds();
  }

  @Post('payments/:id/mark-refunded')
  @Requires('finance.refunds')
  @HttpCode(200)
  refunded(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.admin.markRefunded({ id: user.id, ip }, parseId(id));
  }

  @Get('audit-logs')
  @Requires('audit.view')
  auditLogs(@Query({ schema: pageQuery }) q: PageQuery) {
    return this.admin.auditLog(q);
  }
}

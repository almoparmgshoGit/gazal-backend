import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { pageQuery, type PageQuery, parseId } from '../common/schemas.js';
import { dateSchema } from '../common/time.js';
import {
  adminAddOnsSchema,
  adminBusyDateSchema,
  adminCreateProviderSchema,
  adminInviteWorkerSchema,
  adminPackagesSchema,
  adminProfileSchema,
  adminScheduleSchema,
  adminStaffPricingSchema,
  adminTeamPermissionsSchema,
  calendarQuery,
  noteSchema,
  providerBookingsQuery,
  reasonOnlySchema,
  type AdminAddOnsInput,
  type AdminBusyDateInput,
  type AdminCreateProviderInput,
  type AdminInviteWorkerInput,
  type AdminPackagesInput,
  type AdminProfileInput,
  type AdminScheduleInput,
  type AdminStaffPricingInput,
  type AdminTeamPermissionsInput,
  type CalendarQuery,
  type NoteInput,
  type ProviderBookingsQuery,
  type ReasonOnlyInput,
} from './admin-provider-mgmt.schemas.js';
import { AdminProviderMgmtService } from './admin-provider-mgmt.service.js';

const WRITE_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/**
 * Per-provider management screens: bookings, finance, reviews, activity,
 * notes and calendar (reads) and admin edits of the provider's profile,
 * offer and calendar (writes, each audited with a reason and notified to the
 * owner). GET providers and GET providers/:id live in AdminOpsController;
 * approve/reject/pause/unpause in AdminController.
 */
@Controller('admin/providers')
@Can(RolesPolicy, 'admin')
export class AdminProviderMgmtController {
  constructor(private readonly mgmt: AdminProviderMgmtService) {}

  // ───────── Reads ─────────

  @Requires('providers.view')
  @Get(':id/bookings')
  bookings(@Param('id') id: string, @Query({ schema: providerBookingsQuery }) q: ProviderBookingsQuery) {
    return this.mgmt.bookings(parseId(id), q);
  }

  @Requires('finance.view')
  @Get(':id/finance')
  finance(@Param('id') id: string) {
    return this.mgmt.finance(parseId(id));
  }

  @Requires('reviews.view')
  @Get(':id/reviews')
  reviews(@Param('id') id: string, @Query({ schema: pageQuery }) q: PageQuery) {
    return this.mgmt.reviews(parseId(id), q);
  }

  @Requires('audit.view')
  @Get(':id/activity')
  activity(@Param('id') id: string, @Query({ schema: pageQuery }) q: PageQuery) {
    return this.mgmt.activity(parseId(id), q);
  }

  @Requires('providers.view')
  @Get(':id/notes')
  notes(@Param('id') id: string) {
    return this.mgmt.notes(parseId(id));
  }

  @Requires('providers.view')
  @Get(':id/calendar')
  calendar(@Param('id') id: string, @Query({ schema: calendarQuery }) q: CalendarQuery) {
    return this.mgmt.calendar(parseId(id), q.month);
  }

  // ───────── Writes ─────────

  /** Create a provider (and, if needed, its owner's account). `status: 'approved'` also needs applications.review (403). */
  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Post()
  @HttpCode(201)
  create(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: adminCreateProviderSchema }) body: AdminCreateProviderInput) {
    return this.mgmt.createProvider(user, ip, body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Patch(':id/profile')
  @HttpCode(204)
  async profile(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminProfileSchema }) body: AdminProfileInput) {
    await this.mgmt.updateProfile({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/packages')
  @HttpCode(204)
  async packages(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminPackagesSchema }) body: AdminPackagesInput) {
    await this.mgmt.replacePackages({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/add-ons')
  @HttpCode(204)
  async addOns(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminAddOnsSchema }) body: AdminAddOnsInput) {
    await this.mgmt.replaceAddOns({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/staff-pricing')
  @HttpCode(204)
  async staffPricing(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body({ schema: adminStaffPricingSchema }) body: AdminStaffPricingInput,
  ) {
    await this.mgmt.updateStaffPricing({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/schedule')
  @HttpCode(204)
  async schedule(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminScheduleSchema }) body: AdminScheduleInput) {
    await this.mgmt.replaceSchedule({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Post(':id/busy-dates')
  @HttpCode(204)
  async addBusyDate(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminBusyDateSchema }) body: AdminBusyDateInput) {
    await this.mgmt.addBusyDate({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Delete(':id/busy-dates/:date')
  @HttpCode(204)
  async removeBusyDate(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Param('date', { schema: dateSchema }) date: string,
    @Body({ schema: reasonOnlySchema }) body: ReasonOnlyInput,
  ) {
    await this.mgmt.removeBusyDate({ id: user.id, ip }, parseId(id), date, body.reason);
  }

  /** Invite a worker to the provider's team (same rules as the provider's POST providers/team); answers the member view. */
  @Requires('teams.manage')
  @Throttle(WRITE_LIMIT)
  @Post(':id/team')
  @HttpCode(201)
  inviteTeamMember(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminInviteWorkerSchema }) body: AdminInviteWorkerInput) {
    return this.mgmt.inviteTeamMember({ id: user.id, ip }, parseId(id), body);
  }

  @Requires('teams.manage')
  @Throttle(WRITE_LIMIT)
  @Patch(':id/team/:memberId/permissions')
  @HttpCode(204)
  async teamPermissions(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Param('memberId') memberId: string,
    @Body({ schema: adminTeamPermissionsSchema }) body: AdminTeamPermissionsInput,
  ) {
    await this.mgmt.updateTeamPermissions({ id: user.id, ip }, parseId(id), parseId(memberId), body);
  }

  @Requires('teams.manage')
  @Throttle(WRITE_LIMIT)
  @Post(':id/team/:memberId/remove')
  @HttpCode(204)
  async removeTeamMember(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Param('memberId') memberId: string,
    @Body({ schema: reasonOnlySchema }) body: ReasonOnlyInput,
  ) {
    await this.mgmt.removeTeamMember({ id: user.id, ip }, parseId(id), parseId(memberId), body.reason);
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Post(':id/notes')
  @HttpCode(201)
  addNote(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: noteSchema }) body: NoteInput) {
    return this.mgmt.addNote({ id: user.id, ip }, parseId(id), body.text);
  }
}

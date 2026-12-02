import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId } from '../common/schemas.js';
import { dateSchema, monthSchema } from '../common/time.js';
import { z } from 'zod';
import { EarningsService } from './earnings.service.js';

const noBodySchema = z.strictObject({}).optional();
import {
  addOnsSchema,
  applicationSchema,
  bankSchema,
  busyDateSchema,
  galleryAddSchema,
  galleryOrderSchema,
  ledgerQuery,
  type LedgerQuery,
  inviteWorkerSchema,
  packagesSchema,
  permissionsSchema,
  profileSchema,
  scheduleSchema,
  staffPricingSchema,
  type AddOnsInput,
  type ApplicationInput,
  type BankInput,
  type InviteWorker,
  type PackagesInput,
  type PermissionsInput,
  type ProfileInput,
  type ScheduleInput,
  type StaffPricingInput,
} from './providers.schemas.js';
import { ProvidersService } from './providers.service.js';
import { TeamService } from './team.service.js';

/**
 * The signed-in user's own provider profile. There is no provider id in
 * these paths: every call resolves the profile from the caller, so one
 * provider can never address another's data.
 */
@Controller('provider')
@Can.Anyone()
export class ProvidersController {
  constructor(
    private readonly providers: ProvidersService,
    private readonly team: TeamService,
    private readonly earnings: EarningsService,
  ) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.providers.getOwn(user.id);
  }

  @Post('application')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  apply(@CurrentUser() user: AuthUser, @Body({ schema: applicationSchema }) body: ApplicationInput, @Ip() ip: string) {
    return this.providers.submitApplication(user.id, body, ip);
  }

  @Patch('profile')
  updateProfile(@CurrentUser() user: AuthUser, @Body({ schema: profileSchema }) body: ProfileInput) {
    return this.providers.updateProfile(user.id, body);
  }

  /** Sends a one-time code to the account's own registered phone; needed by PUT /provider/bank. */
  @Post('bank/otp')
  @HttpCode(200)
  @Throttle({ default: { limit: 3, ttl: 600_000 } })
  // No body: the code always goes to the account's stored phone. Any field (e.g. `phone`) is a 400, so a
  // client can't be misled into thinking it chose the number.
  requestBankOtp(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: noBodySchema }) _body: unknown) {
    return this.providers.requestBankOtp(user.id, ip);
  }

  @Put('bank')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  updateBank(@CurrentUser() user: AuthUser, @Body({ schema: bankSchema }) body: BankInput, @Ip() ip: string) {
    return this.providers.updateBank(user.id, body, ip);
  }

  @Put('packages')
  packages(@CurrentUser() user: AuthUser, @Body({ schema: packagesSchema }) body: PackagesInput) {
    return this.providers.replacePackages(user.id, body);
  }

  @Put('add-ons')
  addOns(@CurrentUser() user: AuthUser, @Body({ schema: addOnsSchema }) body: AddOnsInput) {
    return this.providers.replaceAddOns(user.id, body);
  }

  @Put('staff-pricing')
  staffPricing(@CurrentUser() user: AuthUser, @Body({ schema: staffPricingSchema }) body: StaffPricingInput) {
    return this.providers.updateStaffPricing(user.id, body);
  }

  @Put('schedule')
  schedule(@CurrentUser() user: AuthUser, @Body({ schema: scheduleSchema }) body: ScheduleInput) {
    return this.providers.replaceSchedule(user.id, body);
  }

  @Get('calendar')
  calendar(@CurrentUser() user: AuthUser, @Query('month', { schema: monthSchema }) month: string) {
    return this.providers.calendar(user.id, month);
  }

  @Post('busy-dates')
  @HttpCode(204)
  async addBusy(@CurrentUser() user: AuthUser, @Body({ schema: busyDateSchema }) body: { date: string }) {
    await this.providers.addBusyDate(user.id, body.date);
  }

  @Delete('busy-dates/:date')
  @HttpCode(204)
  async removeBusy(@CurrentUser() user: AuthUser, @Param('date', { schema: dateSchema }) date: string) {
    await this.providers.removeBusyDate(user.id, date);
  }

  @Post('gallery')
  @HttpCode(204)
  async addGallery(@CurrentUser() user: AuthUser, @Body({ schema: galleryAddSchema }) body: { fileId: string }) {
    await this.providers.addGalleryImage(user.id, body.fileId);
  }

  @Put('gallery/order')
  reorderGallery(@CurrentUser() user: AuthUser, @Body({ schema: galleryOrderSchema }) body: { fileIds: string[] }) {
    return this.providers.reorderGallery(user.id, body.fileIds);
  }

  @Delete('gallery/:fileId')
  @HttpCode(204)
  async removeGallery(@CurrentUser() user: AuthUser, @Param('fileId') fileId: string) {
    await this.providers.removeGalleryImage(user.id, parseId(fileId));
  }

  @Get('team')
  teamList(@CurrentUser() user: AuthUser) {
    return this.team.list(user.id);
  }

  @Post('team')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  invite(@CurrentUser() user: AuthUser, @Body({ schema: inviteWorkerSchema }) body: InviteWorker) {
    return this.team.invite(user.id, body);
  }

  @Patch('team/:id/permissions')
  permissions(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body({ schema: permissionsSchema }) body: PermissionsInput,
  ) {
    return this.team.updatePermissions(user.id, parseId(id), body);
  }

  @Delete('team/:id')
  @HttpCode(204)
  async removeMember(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.team.remove(user.id, parseId(id));
  }

  @Get('earnings')
  earningsSummary(@CurrentUser() user: AuthUser) {
    return this.earnings.summary(user.id);
  }

  @Get('earnings/ledger')
  ledger(@CurrentUser() user: AuthUser, @Query({ schema: ledgerQuery }) q: LedgerQuery) {
    return this.earnings.ledger(user.id, q);
  }

  @Post('payouts')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  payout(@CurrentUser() user: AuthUser, @Ip() ip: string) {
    return this.earnings.requestPayout(user.id, ip);
  }
}


import { Body, Controller, Get, HttpCode, Ip, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import { AdminBookingsService } from './admin-bookings.service.js';
import {
  adminBookingListQuery,
  adminBookingStatusSchema,
  adminCancelSchema,
  type AdminBookingStatus,
  adminProviderListQuery,
  adminReviewListQuery,
  adminTeamListQuery,
  financeQuery,
  hideReviewSchema,
  type AdminBookingListQuery,
  type AdminProviderListQuery,
  type AdminReviewListQuery,
  type AdminTeamListQuery,
  type FinanceQuery,
} from './admin-ops.schemas.js';
import { AdminProvidersService } from './admin-providers.service.js';
import { AdminReviewsService } from './admin-reviews.service.js';

/**
 * Operations screens of the dashboard: providers & applications, bookings,
 * categories, reviews, teams, finance. Admin only (isAdmin is read fresh
 * from the database on each request); every mutation is audit-logged.
 */
@Controller('admin')
@Can(RolesPolicy, 'admin')
export class AdminOpsController {
  constructor(
    private readonly providers: AdminProvidersService,
    private readonly bookings: AdminBookingsService,
    private readonly reviews: AdminReviewsService,
  ) {}

  @Requires('providers.view')
  @Get('providers')
  providerList(@Query({ schema: adminProviderListQuery }) q: AdminProviderListQuery) {
    return this.providers.list(q);
  }

  @Requires('providers.view')
  @Get('providers/:id')
  provider(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.providers.details({ id: user.id, ip }, parseId(id));
  }

  @Requires('categories.view')
  @Get('categories')
  categories() {
    return this.providers.categories();
  }

  @Requires('teams.view')
  @Get('teams')
  teams(@Query({ schema: adminTeamListQuery }) q: AdminTeamListQuery) {
    return this.providers.teams(q);
  }

  @Requires('bookings.view')
  @Get('bookings')
  bookingList(@Query({ schema: adminBookingListQuery }) q: AdminBookingListQuery) {
    return this.bookings.list(q);
  }

  @Requires('bookings.view')
  @Get('bookings/:id')
  booking(@Param('id') id: string) {
    return this.bookings.details(parseId(id));
  }

  @Requires('bookings.manage')
  @Post('bookings/:id/cancel')
  @HttpCode(200)
  cancelBooking(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: adminCancelSchema }) body: { reason: string }) {
    return this.bookings.cancel({ id: user.id, ip }, parseId(id), body.reason);
  }

  /** Change a booking's status: the next field step or a cancellation (see `adminStatusTargets`). */
  @Requires('bookings.manage')
  @Post('bookings/:id/status')
  @HttpCode(200)
  setBookingStatus(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body({ schema: adminBookingStatusSchema }) body: AdminBookingStatus,
  ) {
    return this.bookings.setStatus({ id: user.id, ip }, parseId(id), body.status, body.reason);
  }

  @Requires('finance.view')
  @Get('finance')
  finance(@Query({ schema: financeQuery }) q: FinanceQuery) {
    return this.bookings.finance(q);
  }

  @Requires('reviews.view')
  @Get('reviews')
  reviewList(@Query({ schema: adminReviewListQuery }) q: AdminReviewListQuery) {
    return this.reviews.list(q);
  }

  @Requires('reviews.manage')
  @Post('reviews/:id/hide')
  @HttpCode(200)
  hideReview(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: hideReviewSchema }) body: { reason: string }) {
    return this.reviews.hide({ id: user.id, ip }, parseId(id), body.reason);
  }

  @Requires('reviews.manage')
  @Post('reviews/:id/unhide')
  @HttpCode(200)
  unhideReview(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.reviews.unhide({ id: user.id, ip }, parseId(id));
  }
}

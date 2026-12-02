import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { parseIdempotencyKey, parseId } from '../common/schemas.js';
import {
  assignSchema,
  cancelSchema,
  createBookingSchema,
  customerListQuery,
  workerTasksQuery,
  progressSchema,
  providerListQuery,
  rejectSchema,
  ratingSchema,
  type CreateBooking,
  type RatingInput,
  type RejectBooking,
  type WorkerTasksQuery,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';

/**
 * Every route resolves access from the caller: a booking id alone grants
 * nothing. Customer-only, provider-only and team-only actions each check
 * the caller's relation to the booking in the service.
 */
@Controller()
@Can.Anyone()
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Post('bookings/quote')
  @HttpCode(200)
  quote(@CurrentUser() user: AuthUser, @Body({ schema: createBookingSchema }) body: CreateBooking) {
    return this.bookings.quote(user, body);
  }

  /** Send an `Idempotency-Key` header: retrying the same request returns the same booking instead of a duplicate. */
  @Post('bookings')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  create(
    @CurrentUser() user: AuthUser,
    @Body({ schema: createBookingSchema }) body: CreateBooking,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.bookings.create(user, body, parseIdempotencyKey(idempotencyKey, false));
  }

  @Get('bookings')
  mine(@CurrentUser() user: AuthUser, @Query({ schema: customerListQuery }) q: z.infer<typeof customerListQuery>) {
    return this.bookings.listForCustomer(user.id, q.group, q);
  }

  @Get('bookings/:id')
  one(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.bookings.viewFor(user.id, parseId(id));
  }

  @Post('bookings/:id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: cancelSchema }) body: { reason: string }) {
    return this.bookings.cancel(user, parseId(id), body.reason);
  }

  @Post('bookings/:id/rating')
  @HttpCode(200)
  rate(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: ratingSchema }) body: RatingInput) {
    return this.bookings.rate(user, parseId(id), body);
  }

  @Post('bookings/:id/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.bookings.accept(user, parseId(id));
  }

  @Post('bookings/:id/reject')
  @HttpCode(200)
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body({ schema: rejectSchema }) body: RejectBooking) {
    return this.bookings.reject(user, parseId(id), body);
  }

  @Post('bookings/:id/status')
  @HttpCode(200)
  progress(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body({ schema: progressSchema }) body: z.infer<typeof progressSchema>,
  ) {
    return this.bookings.progress(user, parseId(id), body.status);
  }

  @Post('bookings/:id/assignments')
  @HttpCode(200)
  assign(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body({ schema: assignSchema }) body: z.infer<typeof assignSchema>,
  ) {
    return this.bookings.assignWorkers(user, parseId(id), body.teamMemberIds);
  }

  @Get('provider/bookings')
  providerList(@CurrentUser() user: AuthUser, @Query({ schema: providerListQuery }) q: z.infer<typeof providerListQuery>) {
    return this.bookings.listForProvider(user.id, { status: q.status, group: q.group, from: q.from, to: q.to }, q);
  }

  @Get('worker/tasks')
  workerTasks(@CurrentUser() user: AuthUser, @Query({ schema: workerTasksQuery }) q: WorkerTasksQuery) {
    return this.bookings.listForWorker(user.id, q, q.scope);
  }
}

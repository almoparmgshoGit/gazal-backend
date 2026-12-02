import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId, parseIdempotencyKey } from '../common/schemas.js';
import { PaymentsService } from './payments.service.js';

const initiateSchema = z.strictObject({ method: z.enum(['apple_pay', 'mada', 'card', 'tabby']) });

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('bookings/:id/payments')
  @Can.Anyone()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  initiate(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body({ schema: initiateSchema }) body: z.infer<typeof initiateSchema>,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.payments.initiate(user.id, parseId(id), body.method, parseIdempotencyKey(idempotencyKey, true)!);
  }

  @Get('payments/:id')
  @Can.Anyone()
  status(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payments.status(user.id, parseId(id));
  }

  /** Called by the payment provider; authenticated by its HMAC signature, not a user token. */
  @Public()
  @SkipThrottle()
  @Post('payments/webhook')
  @HttpCode(200)
  webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-gazal-signature') signature: string | undefined) {
    return this.payments.handleWebhook(req.rawBody, signature);
  }

  /** Development only: completes a mock payment through the same signed-webhook path. 404 otherwise. */
  @Post('payments/:id/mock-confirm')
  @HttpCode(200)
  @Can.Anyone()
  mockConfirm(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payments.mockConfirm(user.id, parseId(id));
  }
}

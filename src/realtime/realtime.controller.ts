import { Controller, HttpCode, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../auth/auth-user.js';
import { REALTIME_PATH } from './realtime.gateway.js';
import { RealtimeTickets } from './realtime.tickets.js';

@Controller('realtime')
@Can.Anyone()
export class RealtimeController {
  constructor(private readonly tickets: RealtimeTickets) {}

  /**
   * A single-use ticket for opening the WebSocket within 30 seconds:
   * `new WebSocket(\`wss://<api host>${path}?ticket=${ticket}\`)`.
   */
  @Post('ticket')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  ticket(@CurrentUser() user: AuthUser) {
    return { ...this.tickets.issue(user.id), path: REALTIME_PATH };
  }
}

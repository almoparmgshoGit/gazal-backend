import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth-user.js';

/**
 * Imported after AuthenticationModule: global guards run in module order, so
 * `req.user` is set here and signed-in users get their own budget. Public
 * routes (sign-in, OTP) count per IP and carry tighter `@Throttle()` limits.
 *
 * In-memory counters: with several instances, give ThrottlerModule a shared
 * Redis storage so limits hold across them.
 */
@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
      getTracker: (req: Record<string, any>) => {
        const r = req as Request & { user?: AuthUser | null };
        return r.user ? `user:${r.user.id}` : `ip:${r.ip}`;
      },
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class RateLimitModule {}

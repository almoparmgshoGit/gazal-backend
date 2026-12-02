import { Inject, Injectable } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ENV, type Env } from '../config/env.js';

/** A ticket opens one WebSocket connection, within this many seconds of being issued. */
export const TICKET_TTL_SECONDS = 30;

/**
 * Short-lived, single-use tickets for opening the realtime WebSocket.
 *
 * Browsers can't set an Authorization header on a WebSocket, and the
 * dashboard keeps its tokens in httpOnly cookies, so the client first asks
 * for a ticket over normal authenticated HTTP, then connects with
 * `?ticket=…`. A ticket lands in the URL (and maybe a proxy log), so it is
 * worthless after use or after 30 seconds, and it is never an access token.
 *
 * Signed (HMAC-SHA256, key derived from the JWT secret for this purpose
 * only), so any API instance can verify it; single use is enforced per
 * instance, which is enough for a 30-second ticket.
 */
@Injectable()
export class RealtimeTickets {
  private readonly key: Buffer;
  private readonly used = new Map<string, number>();

  constructor(@Inject(ENV) env: Env) {
    this.key = createHmac('sha256', env.JWT_ACCESS_SECRET).update('gazal:realtime-ticket:v1').digest();
  }

  issue(userId: string) {
    const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_SECONDS;
    const body = Buffer.from(JSON.stringify({ sub: userId, exp, jti: randomBytes(12).toString('base64url') })).toString('base64url');
    return { ticket: `${body}.${this.sign(body)}`, expiresIn: TICKET_TTL_SECONDS };
  }

  /** The user id the ticket was issued to, or null (bad signature, expired, malformed, already used). */
  redeem(ticket: string | null | undefined): string | null {
    if (!ticket || ticket.length > 300) return null;
    const [body, sig, extra] = ticket.split('.');
    if (!body || !sig || extra !== undefined) return null;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

    let claims: { sub?: unknown; exp?: unknown; jti?: unknown };
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.sub !== 'string' || typeof claims.jti !== 'string' || typeof claims.exp !== 'number' || claims.exp < now) {
      return null;
    }
    this.sweep(now);
    if (this.used.has(claims.jti)) return null;
    this.used.set(claims.jti, claims.exp);
    return claims.sub;
  }

  private sign(body: string) {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }

  private sweep(now: number) {
    if (this.used.size < 1_000) return;
    for (const [jti, exp] of this.used) if (exp < now) this.used.delete(jti);
  }
}

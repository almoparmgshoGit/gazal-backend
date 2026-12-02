import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { randomInt } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { ENV, type Env } from '../config/env.js';
import { hmacSha256, randomToken, safeEqual, sha256 } from '../common/crypto.util.js';
import { type Database, type DbOrTx, LOCK_NS, tryXactLock } from '../db/database.js';
import { otpCodes, users } from '../db/schema.js';
import { OTP_LENGTH } from '../common/otp.js';
import { LocationsService } from '../locations/locations.service.js';
import { SMS_SENDER, type SmsSender } from './sms.sender.js';

export type OtpPurpose = 'register' | 'login' | 'reset_password' | 'auth' | 'bank_change';

const CODE_TTL_MS = 5 * 60_000;
const TICKET_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_S = 60;
const MAX_PER_PHONE_PER_HOUR = 5;
const MAX_PER_IP_PER_HOUR = 20;

/**
 * One-time codes by SMS.
 *
 * - Codes are OTP_LENGTH random digits (CSPRNG), stored only as an HMAC with a server
 *   pepper, valid 5 minutes, at most 5 guesses each (atomic counter), single use.
 * - A correct code yields a one-time *verification ticket* that the next step
 *   (register, reset, OTP sign-in) must present: the server, not the client,
 *   decides that the phone was verified (no "verified: true" flag to forge).
 * - Requests are capped per phone (60 s cooldown, 5/hour) and per IP (20/hour)
 *   on top of the HTTP throttler: SMS flooding and toll fraud.
 * - The answer never says whether the phone has an account: for ineligible
 *   phones a decoy row is stored (so cooldowns behave the same) and nothing is sent.
 */
@Injectable()
export class OtpService {
  private readonly logger = new Logger('OTP');

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    private readonly locations: LocationsService,
  ) {}

  private get exposeDevCode() {
    return this.env.NODE_ENV !== 'production' && this.env.SMS_PROVIDER === 'console';
  }

  async request(phone: string, purpose: OtpPurpose, ip: string | undefined) {
    // Only numbers of countries switched on in the dashboard get codes (also caps SMS toll fraud).
    await this.locations.assertPhoneAllowed(phone);
    const now = new Date();
    const eligible = await this.isEligible(phone, purpose);
    const providerCodes = this.sms.providerIssuesCodes;
    // With a provider that makes its own code (Authentica) this server never sees it: the stored
    // hash is of a random value, and the check goes to the provider.
    const code = providerCodes ? null : String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');

    // Serialised per phone: two parallel requests can't both pass the cooldown.
    await this.db.transaction(async (tx) => {
      if (!(await tryXactLock(tx, LOCK_NS.otp, phone))) throw tooMany(RESEND_COOLDOWN_S);
      await this.checkLimits(tx, phone, purpose, ip, now);
      if (providerCodes && eligible) {
        // The provider keeps one live code per phone, whatever it was for, and a new send replaces it.
        // Retire every pending row of this phone, so a code is only ever accepted for the purpose it
        // was requested for. Decoys (nothing sent) leave the owner's pending code alone.
        await tx
          .update(otpCodes)
          .set({ consumedAt: now })
          .where(and(eq(otpCodes.phone, phone), isNull(otpCodes.consumedAt)));
      }
      await tx.insert(otpCodes).values({
        phone,
        purpose,
        codeHash: this.hashCode(phone, purpose, eligible && code !== null ? code : randomToken(16)),
        delivered: eligible,
        expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        requestIp: ip ?? null,
      });
    });

    if (eligible) {
      const text =
        purpose === 'bank_change'
          ? `رمز تأكيد تغيير الحساب البنكي في جزل: ${code}\nإن لم تطلبه فلا تشاركه مع أحد وتواصل مع الدعم. صالح ٥ دقائق.`
          : `رمز التحقق في جزل: ${code}\nلا تشاركه مع أحد. صالح ٥ دقائق.`;
      if (providerCodes) {
        // Not awaited: the answer must take as long for an unknown number (no send) as for a real one.
        // A failed send looks like a code that never arrived; the user can ask again after the cooldown.
        void this.sms.deliver(phone, null, text).catch((error: unknown) => {
          this.logger.error(`Code delivery failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        });
      } else {
        await this.sms.deliver(phone, code, text);
      }
    }

    // Opportunistic cleanup of old rows.
    if (Math.random() < 0.05) {
      await this.db.delete(otpCodes).where(lt(otpCodes.createdAt, new Date(now.getTime() - 7 * 24 * 3600_000)));
    }
    return {
      resendAfterSeconds: RESEND_COOLDOWN_S,
      expiresInSeconds: CODE_TTL_MS / 1000,
      // Development only, so the app can print the code in its console. Double-guarded: never in
      // production, and only with the console SMS sender (which the env schema refuses in production).
      ...(this.exposeDevCode && eligible && { devCode: code }),
    };
  }

  private async checkLimits(db: DbOrTx, phone: string, purpose: OtpPurpose, ip: string | undefined, now: Date) {
    const [last] = await db
      .select({ createdAt: otpCodes.createdAt })
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, purpose)))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    if (last && now.getTime() - last.createdAt.getTime() < RESEND_COOLDOWN_S * 1000) {
      throw tooMany(RESEND_COOLDOWN_S - Math.floor((now.getTime() - last.createdAt.getTime()) / 1000));
    }

    // The hourly cap counts every purpose: rotating purposes doesn't get more SMS.
    const hourAgo = new Date(now.getTime() - 3600_000);
    const [{ perPhone }] = await db
      .select({ perPhone: sql<number>`count(*)::int` })
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), gt(otpCodes.createdAt, hourAgo)));
    if (perPhone >= MAX_PER_PHONE_PER_HOUR) throw tooMany(3600);
    if (ip) {
      const [{ perIp }] = await db
        .select({ perIp: sql<number>`count(*)::int` })
        .from(otpCodes)
        .where(and(eq(otpCodes.requestIp, ip), gt(otpCodes.createdAt, hourAgo)));
      if (perIp >= MAX_PER_IP_PER_HOUR) throw tooMany(3600);
    }
  }

  /** Checks a code; on success returns a one-time verification ticket. */
  async verify(phone: string, purpose: OtpPurpose, code: string) {
    const now = new Date();
    const [row] = await this.db
      .select({ id: otpCodes.id })
      .from(otpCodes)
      .where(
        and(
          eq(otpCodes.phone, phone),
          eq(otpCodes.purpose, purpose),
          isNull(otpCodes.consumedAt),
          gt(otpCodes.expiresAt, now),
        ),
      )
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    if (!row) throw invalidCode();

    // Count the guess first, atomically: parallel guesses can't exceed the limit.
    const [counted] = await this.db
      .update(otpCodes)
      .set({ attempts: sql`${otpCodes.attempts} + 1` })
      .where(and(eq(otpCodes.id, row.id), lt(otpCodes.attempts, MAX_ATTEMPTS), isNull(otpCodes.consumedAt)))
      .returning({ codeHash: otpCodes.codeHash, delivered: otpCodes.delivered });
    if (!counted) throw invalidCode();

    if (!(await this.codeMatches(counted, phone, purpose, code))) throw invalidCode();

    const ticket = randomToken(32);
    const [consumed] = await this.db
      .update(otpCodes)
      .set({ consumedAt: now, ticketHash: sha256(ticket), ticketExpiresAt: new Date(now.getTime() + TICKET_TTL_MS) })
      .where(and(eq(otpCodes.id, row.id), isNull(otpCodes.consumedAt)))
      .returning({ id: otpCodes.id });
    if (!consumed) throw invalidCode(); // a concurrent verify of the same code won
    return { verificationToken: ticket, expiresInSeconds: TICKET_TTL_MS / 1000 };
  }

  /**
   * Checks and spends a code in one step, for an action the signed-in owner
   * confirms directly (no ticket), e.g. changing the payout bank account.
   * The guess is counted atomically before the hash is compared, and the code
   * is consumed by one conditional UPDATE, so it works once. The caller owns
   * the account, so the errors say why (400, never 401: the app would read a
   * 401 as an expired session).
   */
  async consumeCode(phone: string, purpose: OtpPurpose, code: string) {
    const now = new Date();
    const [row] = await this.db
      .select({ id: otpCodes.id, attempts: otpCodes.attempts })
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, purpose), isNull(otpCodes.consumedAt), gt(otpCodes.expiresAt, now)))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    if (!row) throw codeExpired();
    if (row.attempts >= MAX_ATTEMPTS) throw tooManyAttempts();

    const [counted] = await this.db
      .update(otpCodes)
      .set({ attempts: sql`${otpCodes.attempts} + 1` })
      .where(and(eq(otpCodes.id, row.id), lt(otpCodes.attempts, MAX_ATTEMPTS), isNull(otpCodes.consumedAt)))
      .returning({ codeHash: otpCodes.codeHash, delivered: otpCodes.delivered, attempts: otpCodes.attempts });
    if (!counted) throw tooManyAttempts();
    if (!(await this.codeMatches(counted, phone, purpose, code))) {
      throw counted.attempts >= MAX_ATTEMPTS ? tooManyAttempts() : new BadRequestException('Verification code is incorrect');
    }

    const [consumed] = await this.db
      .update(otpCodes)
      .set({ consumedAt: now })
      .where(and(eq(otpCodes.id, row.id), isNull(otpCodes.consumedAt), gt(otpCodes.expiresAt, now)))
      .returning({ id: otpCodes.id });
    if (!consumed) throw codeExpired(); // a concurrent use of the same code won
  }

  /**
   * Spends a verification ticket (single use, 10 minutes, bound to its
   * purpose) and returns the phone it proves. One conditional UPDATE:
   * replaying a ticket, or racing two requests with it, fails.
   */
  async consumeTicket(ticket: string, purpose: OtpPurpose, db: DbOrTx = this.db): Promise<string> {
    const [row] = await db
      .update(otpCodes)
      .set({ ticketUsedAt: new Date() })
      .where(
        and(
          eq(otpCodes.ticketHash, sha256(ticket)),
          eq(otpCodes.purpose, purpose),
          isNull(otpCodes.ticketUsedAt),
          gt(otpCodes.ticketExpiresAt, new Date()),
        ),
      )
      .returning({ phone: otpCodes.phone });
    if (!row) throw new UnauthorizedException('Verification expired, request a new code');
    return row.phone;
  }

  private async isEligible(phone: string, purpose: OtpPurpose) {
    const [existing] = await this.db.select({ id: users.id, status: users.status }).from(users).where(eq(users.phone, phone)).limit(1);
    if (purpose === 'register') return !existing;
    // Phone-first sign-in: new numbers (sign-up) and active accounts (sign-in); suspended ones get a decoy.
    if (purpose === 'auth') return !existing || existing.status === 'active';
    return !!existing && existing.status === 'active';
  }

  /**
   * Decoys never match. With a provider that makes the codes, the provider decides; the attempt was
   * already counted, so an outage can't be used to guess for free (503, the code stays as it was).
   */
  private async codeMatches(row: { codeHash: string; delivered: boolean }, phone: string, purpose: OtpPurpose, code: string) {
    if (!row.delivered) return false;
    if (!this.sms.providerIssuesCodes) return safeEqual(row.codeHash, this.hashCode(phone, purpose, code));
    try {
      return await this.sms.check(phone, code);
    } catch (error: unknown) {
      this.logger.error(`Code check failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      throw new ServiceUnavailableException('Verification is unavailable right now, try again shortly');
    }
  }

  private hashCode(phone: string, purpose: OtpPurpose, code: string) {
    return hmacSha256(this.env.OTP_PEPPER, `${phone}|${purpose}|${code}`);
  }
}

const invalidCode = () => new UnauthorizedException('Invalid or expired code');
const codeExpired = () => new BadRequestException('Verification code expired, request a new one');
const tooManyAttempts = () => new BadRequestException('Too many wrong attempts, request a new code');

function tooMany(retryAfterSeconds: number) {
  return new HttpException(
    { message: 'Too many code requests, try again later', retryAfterSeconds },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

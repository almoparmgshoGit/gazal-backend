import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import { normalizeSaudiPhone } from '../common/phone.js';
import { type Database, isUniqueViolation, pgConstraint } from '../db/database.js';
import { users } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import type { ChangePassword, Login, Register, ResetPassword } from './auth.schemas.js';
import { OtpService } from './otp.service.js';
import { passwordMatchesIdentity } from './password-policy.js';

const MAX_FAILED_LOGINS = 8;
const LOCK_MINUTES = 15;

@Injectable()
export class AuthService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly otp: OtpService,
    private readonly audit: AuditService,
  ) {}

  async register(input: Register, ip?: string) {
    if (passwordMatchesIdentity(input.password, input.username)) {
      throw new BadRequestException(['password: must not contain your username']);
    }
    const passwordHash = await this.hasher.hash(input.password);

    // Ticket and insert in one transaction: if the username is taken, the ticket isn't burned.
    const user = await this.db
      .transaction(async (tx) => {
        const phone = await this.otp.consumeTicket(input.verificationToken, 'register', tx);
        if (passwordMatchesIdentity(input.password, phone)) {
          throw new BadRequestException(['password: must not contain your phone number']);
        }
        const [created] = await tx
          .insert(users)
          .values({
            phone,
            username: input.username,
            email: input.email ?? null,
            passwordHash,
            name: input.name,
            fullName: input.fullName ?? null,
            city: input.city,
          })
          .returning({ id: users.id });
        return created;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          const constraint = pgConstraint(error);
          if (constraint === 'users_username_uq') throw new ConflictException('Username is taken');
          if (constraint === 'users_email_uq') throw new ConflictException('Email is already in use');
          throw new ConflictException('Phone is already registered');
        }
        throw error;
      });

    await this.audit.record({ actorUserId: user.id, action: 'auth.register', entityType: 'user', entityId: user.id, ip });
    return this.tokens.issue(user.id, { method: 'password' });
  }

  /**
   * Same answer, and the same work (a dummy hash for unknown users), for an
   * unknown identifier, a wrong password, a locked or a suspended account:
   * nothing reveals which accounts exist. Repeated failures lock the account
   * for 15 minutes (credential stuffing / brute force), on top of the per-IP throttle.
   */
  async login(input: Login, ip?: string) {
    const found = await this.findCredentials(input.identifier);
    const valid = await this.hasher.verify(input.password, found?.passwordHash);
    const now = new Date();
    const locked = !!found?.lockedUntil && found.lockedUntil > now;

    if (!found || !valid || locked || found.status !== 'active') {
      if (found && !valid && !locked) await this.recordFailedLogin(found.id);
      await this.audit.record({
        actorUserId: found?.id ?? null,
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: found?.id ?? null,
        metadata: { reason: !found ? 'unknown' : locked ? 'locked' : !valid ? 'password' : 'suspended' },
        ip,
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    const patch: Partial<typeof users.$inferInsert> = { failedLoginCount: 0, lockedUntil: null };
    if (found.passwordHash && this.hasher.needsRehash(found.passwordHash)) patch.passwordHash = await this.hasher.hash(input.password);
    await this.db.update(users).set(patch).where(eq(users.id, found.id));
    await this.audit.record({ actorUserId: found.id, action: 'auth.login', entityType: 'user', entityId: found.id, ip });
    return this.tokens.issue(found.id, { method: 'password' });
  }

  /** Sign-in with an SMS code (workers, forgotten username). */
  async loginWithOtp(ticket: string, ip?: string) {
    const phone = await this.otp.consumeTicket(ticket, 'login');
    const [user] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.phone, phone), eq(users.status, 'active')))
      .limit(1);
    if (!user) throw new UnauthorizedException('Invalid credentials');
    await this.db.update(users).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(users.id, user.id));
    await this.audit.record({ actorUserId: user.id, action: 'auth.login_otp', entityType: 'user', entityId: user.id, ip });
    return this.tokens.issue(user.id, { method: 'otp-sms' });
  }

  /** Resets the password and signs out every device (refresh families revoked, older access tokens refused). */
  async resetPassword(input: ResetPassword, ip?: string) {
    const passwordHash = await this.hasher.hash(input.newPassword);
    const userId = await this.db.transaction(async (tx) => {
      const phone = await this.otp.consumeTicket(input.verificationToken, 'reset_password', tx);
      if (passwordMatchesIdentity(input.newPassword, phone)) {
        throw new BadRequestException(['newPassword: must not contain your phone number']);
      }
      const [user] = await tx
        .update(users)
        .set({ passwordHash, passwordChangedAt: new Date(), failedLoginCount: 0, lockedUntil: null })
        .where(and(eq(users.phone, phone), eq(users.status, 'active')))
        .returning({ id: users.id });
      if (!user) throw new UnauthorizedException('Verification expired, request a new code');
      return user.id;
    });
    await this.tokens.revokeAll(userId);
    await this.audit.record({ actorUserId: userId, action: 'auth.password_reset', entityType: 'user', entityId: userId, ip });
  }

  async changePassword(userId: string, input: ChangePassword, ip?: string) {
    const [row] = await this.db
      .select({ passwordHash: users.passwordHash, username: users.username, phone: users.phone })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row || !(await this.hasher.verify(input.currentPassword, row.passwordHash))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    if (input.currentPassword === input.newPassword) {
      throw new BadRequestException(['newPassword: must differ from the current password']);
    }
    if (passwordMatchesIdentity(input.newPassword, row.username, row.phone)) {
      throw new BadRequestException(['newPassword: must not contain your username or phone']);
    }
    await this.db
      .update(users)
      .set({ passwordHash: await this.hasher.hash(input.newPassword), passwordChangedAt: new Date() })
      .where(eq(users.id, userId));
    await this.tokens.revokeAll(userId);
    await this.audit.record({ actorUserId: userId, action: 'auth.password_change', entityType: 'user', entityId: userId, ip });
    return this.tokens.issue(userId, { method: 'password' });
  }

  refresh(refreshToken: string) {
    return this.tokens.refresh(refreshToken);
  }

  async logout(refreshToken: string) {
    await this.tokens.revoke(refreshToken); // unknown tokens answer the same (RFC 7009)
  }

  async logoutEverywhere(userId: string, ip?: string) {
    await this.tokens.revokeAll(userId);
    await this.audit.record({ actorUserId: userId, action: 'auth.logout_all', entityType: 'user', entityId: userId, ip });
  }

  private async findCredentials(identifier: string) {
    const phone = normalizeSaudiPhone(identifier);
    const key = identifier.trim().toLowerCase();
    const where = phone ? eq(users.phone, phone) : key.includes('@') ? eq(users.email, key) : eq(users.username, key);
    const [row] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash, status: users.status, lockedUntil: users.lockedUntil })
      .from(users)
      .where(where)
      .limit(1);
    return row;
  }

  private async recordFailedLogin(userId: string) {
    await this.db
      .update(users)
      .set({
        failedLoginCount: sql`CASE WHEN ${users.failedLoginCount} + 1 >= ${MAX_FAILED_LOGINS} THEN 0 ELSE ${users.failedLoginCount} + 1 END`,
        lockedUntil: sql`CASE WHEN ${users.failedLoginCount} + 1 >= ${MAX_FAILED_LOGINS} THEN now() + make_interval(mins => ${LOCK_MINUTES}) ELSE ${users.lockedUntil} END`,
      })
      .where(eq(users.id, userId));
  }
}

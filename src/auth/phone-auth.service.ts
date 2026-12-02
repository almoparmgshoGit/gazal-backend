import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { randomToken, sha256 } from '../common/crypto.util.js';
import { type Database, type DbOrTx, isUniqueViolation, pgConstraint } from '../db/database.js';
import { oauthIdentities, oauthPending, users } from '../db/schema.js';
import { GoogleIdentityService } from '../integrations/google-identity.service.js';
import { AuditService } from '../platform/audit.service.js';
import type { Login, PhoneRegister, PhoneVerify } from './auth.schemas.js';
import { OtpService } from './otp.service.js';

const LINK_TTL_MS = 15 * 60_000;

type Tokens = Awaited<ReturnType<TokenService['issue']>>;

/**
 * The app's sign-in: phone + SMS code (sign-in and sign-up in one flow),
 * Google, and the dashboard's admin-only password sign-in.
 *
 * Google accounts are linked by Google's subject id only, and only to an
 * account whose phone was just verified by OTP. Never by email: emails here
 * are unverified, so matching on them would let anyone take over an account
 * by putting its owner's email on a Google account.
 */
@Injectable()
export class PhoneAuthService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly otp: OtpService,
    private readonly tokens: TokenService,
    private readonly hasher: PasswordHasher,
    private readonly google: GoogleIdentityService,
    private readonly audit: AuditService,
  ) {}

  /** A correct code signs an existing account in, or returns a one-time ticket to create one. */
  async verifyPhone(input: PhoneVerify, ip?: string) {
    const { verificationToken } = await this.otp.verify(input.phone, 'auth', input.code);
    const [user] = await this.db
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(eq(users.phone, input.phone))
      .limit(1);

    if (!user) {
      return { status: 'registration_required' as const, registrationToken: verificationToken, phone: input.phone };
    }
    // Existing account: the ticket isn't needed, burn it so it can't be replayed.
    await this.otp.consumeTicket(verificationToken, 'auth');
    if (user.status !== 'active') throw new UnauthorizedException('Invalid or expired code');

    if (input.googleLinkToken) {
      await this.db.transaction(async (tx) => this.linkGoogle(tx, user.id, input.googleLinkToken!));
    }
    await this.audit.record({ actorUserId: user.id, action: 'auth.login_phone', entityType: 'user', entityId: user.id, ip });
    return this.signedIn(user.id, false);
  }

  async registerWithPhone(input: PhoneRegister, ip?: string) {
    const userId = await this.db
      .transaction(async (tx) => {
        const phone = await this.otp.consumeTicket(input.registrationToken, 'auth', tx);
        const [created] = await tx
          .insert(users)
          .values({
            phone,
            username: `u_${randomBytes(6).toString('hex')}`,
            passwordHash: null, // phone/Google sign-in only, until the user sets a password
            name: input.name,
            fullName: input.name,
            email: input.email ?? null,
            city: input.city ?? null,
          })
          .returning({ id: users.id });
        if (input.googleLinkToken) await this.linkGoogle(tx, created.id, input.googleLinkToken);
        return created.id;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          if (pgConstraint(error) === 'users_email_uq') throw new ConflictException('Email is already in use');
          throw new ConflictException('This phone already has an account; sign in instead');
        }
        throw error;
      });
    await this.audit.record({ actorUserId: userId, action: 'auth.register_phone', entityType: 'user', entityId: userId, ip });
    return this.signedIn(userId, true);
  }

  /** A linked Google account signs in; an unlinked one must verify a phone first (returns a link token). */
  async signInWithGoogle(idToken: string, ip?: string) {
    const identity = await this.google.verify(idToken);
    const [linked] = await this.db
      .select({ userId: oauthIdentities.userId, status: users.status })
      .from(oauthIdentities)
      .innerJoin(users, eq(users.id, oauthIdentities.userId))
      .where(and(eq(oauthIdentities.provider, 'google'), eq(oauthIdentities.subject, identity.subject)))
      .limit(1);

    if (linked) {
      if (linked.status !== 'active') throw new UnauthorizedException('Invalid Google sign-in');
      await this.db
        .update(oauthIdentities)
        .set({ lastUsedAt: new Date() })
        .where(and(eq(oauthIdentities.provider, 'google'), eq(oauthIdentities.subject, identity.subject)));
      await this.audit.record({ actorUserId: linked.userId, action: 'auth.login_google', entityType: 'user', entityId: linked.userId, ip });
      return this.signedIn(linked.userId, false, 'google');
    }

    const linkToken = randomToken(32);
    await this.db.insert(oauthPending).values({
      tokenHash: sha256(linkToken),
      provider: 'google',
      subject: identity.subject,
      email: identity.emailVerified ? identity.email : null,
      name: identity.name,
      expiresAt: new Date(Date.now() + LINK_TTL_MS),
    });
    return {
      status: 'phone_required' as const,
      googleLinkToken: linkToken,
      expiresInSeconds: LINK_TTL_MS / 1000,
      profile: { name: identity.name, email: identity.emailVerified ? identity.email : null },
    };
  }

  /**
   * The dashboard's sign-in: password, and only for admins. A customer's
   * correct password gets the same answer as a wrong one, so the dashboard
   * can't be used to probe customer accounts or mint their tokens.
   */
  async adminLogin(input: Login, ip?: string) {
    const key = input.identifier.trim().toLowerCase();
    const [found] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash, isAdmin: users.isAdmin, status: users.status, lockedUntil: users.lockedUntil })
      .from(users)
      .where(key.includes('@') ? eq(users.email, key) : eq(users.username, key))
      .limit(1);
    const valid = await this.hasher.verify(input.password, found?.passwordHash);
    const locked = !!found?.lockedUntil && found.lockedUntil > new Date();
    if (!found || !valid || locked || !found.isAdmin || found.status !== 'active') {
      await this.audit.record({
        actorUserId: found?.id ?? null,
        action: 'auth.admin_login_failed',
        entityType: 'user',
        entityId: found?.id ?? null,
        metadata: { reason: !found ? 'unknown' : !valid ? 'password' : locked ? 'locked' : !found.isAdmin ? 'not_admin' : 'suspended' },
        ip,
      });
      throw new UnauthorizedException('Invalid credentials');
    }
    await this.db.update(users).set({ failedLoginCount: 0, lockedUntil: null, lastSeenAt: new Date() }).where(eq(users.id, found.id));
    await this.audit.record({ actorUserId: found.id, action: 'auth.admin_login', entityType: 'user', entityId: found.id, ip });
    return this.tokens.issue(found.id, { method: 'password' });
  }

  /** Spends a pending Google link (single use, unexpired) and links it to `userId`. */
  private async linkGoogle(tx: DbOrTx, userId: string, linkToken: string) {
    const [pending] = await tx
      .update(oauthPending)
      .set({ usedAt: new Date() })
      .where(and(eq(oauthPending.tokenHash, sha256(linkToken)), isNull(oauthPending.usedAt), gt(oauthPending.expiresAt, new Date())))
      .returning();
    if (!pending) throw new UnauthorizedException('Google sign-in expired, try again');
    try {
      await tx.insert(oauthIdentities).values({ provider: pending.provider, subject: pending.subject, userId, email: pending.email });
    } catch (error) {
      if (isUniqueViolation(error, 'oauth_user_provider_uq')) throw new ConflictException('This account is already linked to another Google account');
      if (isUniqueViolation(error)) throw new ConflictException('This Google account is already linked to another account');
      throw error;
    }
    if (pending.email) {
      // Fill the email only if the account has none and no other account uses it (Google verified it); never overwrite.
      // A failed statement would abort the transaction, so the condition is in the SQL, not in a catch.
      await tx
        .update(users)
        .set({ email: pending.email })
        .where(
          and(
            eq(users.id, userId),
            isNull(users.email),
            sql`NOT EXISTS (SELECT 1 FROM ${users} u2 WHERE u2.email = ${pending.email})`,
          ),
        );
    }
  }

  private async signedIn(userId: string, isNewUser: boolean, method = 'otp-sms') {
    const [u] = await this.db
      .select({ fullName: users.fullName, city: users.city })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    await this.db.update(users).set({ lastSeenAt: new Date(), failedLoginCount: 0, lockedUntil: null }).where(eq(users.id, userId));
    const tokens: Tokens = await this.tokens.issue(userId, { method });
    return { status: 'authenticated' as const, isNewUser, profileCompleted: !!u?.fullName && !!u?.city, ...tokens };
  }
}

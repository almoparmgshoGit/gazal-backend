import { Injectable } from '@nestjs/common';
import { AuthenticationRegistry, JwtBearerProvider, type JwtClaims } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import { adminRoles, users } from '../db/schema.js';
import { isPermission } from '../staff/permissions.js';
import type { AuthUser, StaffAccess } from './auth-user.js';

const subject = z.uuid();

/**
 * `Authorization: Bearer <access token>`. The base class verifies with the
 * module's `accessToken` options: HS256 only (never `none`, never an
 * algorithm or key named by the token's own header: no jku/jwk/x5u/kid
 * lookups), signature, `exp`/`nbf`, `iss`, `aud` and `typ: at+jwt`.
 * Tokens are read from the Authorization header only, never from URLs.
 */
@Injectable()
export class JwtAuth extends JwtBearerProvider<AuthUser> {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this, { order: 1 });
  }

  async validate(claims: JwtClaims): Promise<AuthUser | null> {
    const parsed = subject.safeParse(claims.sub);
    if (!parsed.success) return null;
    const [user] = await this.db
      .select({
        id: users.id,
        phone: users.phone,
        name: users.name,
        isAdmin: users.isAdmin,
        customerPausedAt: users.customerPausedAt,
        passwordChangedAt: users.passwordChangedAt,
        lastSeenAt: users.lastSeenAt,
        roleId: adminRoles.id,
        roleName: adminRoles.name,
        roleIsOwner: adminRoles.isOwner,
        rolePermissions: adminRoles.permissions,
      })
      .from(users)
      .leftJoin(adminRoles, eq(adminRoles.id, users.adminRoleId))
      .where(and(eq(users.id, parsed.data), eq(users.status, 'active')))
      .limit(1);
    if (!user) return null; // deleted or suspended: the token stops working at once
    // Access tokens issued before a password change/reset are refused, not just refresh tokens.
    if (user.passwordChangedAt && typeof claims.iat === 'number' && claims.iat * 1000 < user.passwordChangedAt.getTime() - 1000) {
      return null;
    }
    // "Last seen" for the dashboard, written at most every 5 minutes per user (not on every request).
    if (!user.lastSeenAt || Date.now() - user.lastSeenAt.getTime() > 5 * 60_000) {
      void this.db
        .update(users)
        .set({ lastSeenAt: new Date() })
        .where(eq(users.id, user.id))
        .catch(() => undefined);
    }
    // Staff = flagged AND has a role (the database enforces both together; this is belt and braces).
    const staff: StaffAccess | null =
      user.isAdmin && user.roleId
        ? {
            roleId: user.roleId,
            roleName: user.roleName ?? '',
            isOwner: user.roleIsOwner === true,
            permissions: new Set((user.rolePermissions ?? []).filter(isPermission)),
          }
        : null;
    return { id: user.id, phone: user.phone, name: user.name, isAdmin: staff !== null, staff, customerPausedAt: user.customerPausedAt };
  }
}

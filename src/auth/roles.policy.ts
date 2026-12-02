import { Can, Policy } from '@nestjs/authorization';
import type { Permission } from '../staff/permissions.js';
import { type AuthUser, hasPermission } from './auth-user.js';

/**
 * Route-level role checks. Record-level checks (whose booking, whose
 * provider profile) live in the services, as owner-scoped queries.
 * No `before()` bypass: staff get exactly the permissions of their role
 * (the owner role holds all of them).
 */
@Policy()
export class RolesPolicy {
  /** Any dashboard employee (has a role). */
  admin(user: AuthUser | null) {
    return user?.isAdmin === true;
  }

  /** A dashboard employee whose role grants `permission`. */
  permission(user: AuthUser | null, permission: Permission) {
    return hasPermission(user, permission);
  }
}

/** `@Requires('bookings.view')`: the route needs that permission (on top of the class's own `@Can`). */
export const Requires = (permission: Permission) => Can(RolesPolicy, 'permission', () => [permission] as const);

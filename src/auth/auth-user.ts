import type { Permission } from '../staff/permissions.js';

/** A dashboard employee's role, as loaded with the request. */
export interface StaffAccess {
  roleId: string;
  roleName: string;
  isOwner: boolean;
  /** Effective permissions: every permission for the owner role. */
  permissions: ReadonlySet<Permission>;
}

/**
 * What every authenticated request carries. Loaded from the database on each
 * request (never from token claims), so suspending a user, revoking admin or
 * editing a role's permissions takes effect immediately.
 */
export interface AuthUser {
  id: string;
  phone: string;
  name: string;
  /** Dashboard staff (has a role). Customers, providers and workers: false. */
  isAdmin: boolean;
  staff: StaffAccess | null;
  customerPausedAt: Date | null;
}

export const hasPermission = (user: AuthUser | null | undefined, permission: Permission) =>
  !!user?.staff && (user.staff.isOwner || user.staff.permissions.has(permission));

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: AuthUser;
  }
}

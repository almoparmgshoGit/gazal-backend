import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, ilike, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AuthUser } from '../auth/auth-user.js';
import { passwordMatchesIdentity } from '../auth/password-policy.js';
import { normalizeSaudiPhone } from '../common/phone.js';
import { escapeLike } from '../common/text.js';
import { type Database, isUniqueViolation } from '../db/database.js';
import { adminRoles, users } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { ALL_PERMISSIONS, normalizePermissions, PERMISSION_GROUPS, type Permission } from './permissions.js';
import type { RoleCreate, RoleUpdate, StaffCreate, StaffListQuery, StaffUpdate } from './staff.schemas.js';

type Actor = { user: AuthUser; ip?: string };

/**
 * Staff and roles. The rank rules, enforced here and inside each UPDATE's
 * WHERE (not read-then-write):
 *  - nobody changes their own role, status or password from here;
 *  - only an owner grants the owner role or acts on another owner;
 *  - everyone else can only grant, edit, or act on roles whose permissions
 *    are a subset of their own (no privilege escalation, no acting "up").
 */
@Injectable()
export class StaffService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
  ) {}

  // ───────── Me & catalog ─────────

  async me(user: AuthUser) {
    const staff = user.staff!;
    const [row] = await this.db
      .select({ username: users.username, jobTitle: users.jobTitle, email: users.email, staffSince: users.staffSince, color: adminRoles.color })
      .from(users)
      .innerJoin(adminRoles, eq(adminRoles.id, users.adminRoleId))
      .where(eq(users.id, user.id))
      .limit(1);
    return {
      id: user.id,
      name: user.name,
      username: row?.username ?? '',
      email: row?.email ?? null,
      jobTitle: row?.jobTitle ?? null,
      staffSince: row?.staffSince ?? null,
      role: { id: staff.roleId, name: staff.roleName, color: row?.color ?? 'amber', isOwner: staff.isOwner },
      permissions: this.effective(user),
    };
  }

  catalog() {
    return { groups: PERMISSION_GROUPS };
  }

  // ───────── Roles ─────────

  async listRoles() {
    const members = sql<number>`(SELECT count(*)::int FROM ${users} WHERE ${users.adminRoleId} = ${adminRoles.id})`;
    const active = sql<number>`(SELECT count(*)::int FROM ${users} WHERE ${users.adminRoleId} = ${adminRoles.id} AND ${users.status} = 'active')`;
    const rows = await this.db
      .select({
        id: adminRoles.id,
        name: adminRoles.name,
        description: adminRoles.description,
        color: adminRoles.color,
        permissions: adminRoles.permissions,
        isOwner: adminRoles.isOwner,
        createdAt: adminRoles.createdAt,
        updatedAt: adminRoles.updatedAt,
        members,
        activeMembers: active,
      })
      .from(adminRoles)
      .orderBy(desc(adminRoles.isOwner), asc(adminRoles.createdAt));
    return rows.map((r) => ({ ...r, permissions: r.isOwner ? [...ALL_PERMISSIONS] : normalizePermissions(r.permissions) }));
  }

  async createRole(actor: Actor, input: RoleCreate) {
    const permissions = normalizePermissions(input.permissions);
    this.assertCanGrant(actor.user, permissions);
    try {
      const [role] = await this.db
        .insert(adminRoles)
        .values({ name: input.name, description: input.description || null, color: input.color, permissions })
        .returning({ id: adminRoles.id });
      await this.audit.record({ actorUserId: actor.user.id, action: 'staff.role_created', entityType: 'admin_role', entityId: role.id, metadata: { name: input.name, permissions }, ip: actor.ip });
      return this.roleById(role.id);
    } catch (error) {
      if (isUniqueViolation(error, 'admin_roles_name_uq')) throw new ConflictException('A role with this name already exists');
      throw error;
    }
  }

  async updateRole(actor: Actor, roleId: string, input: RoleUpdate) {
    const permissions = input.permissions ? normalizePermissions(input.permissions) : undefined;
    if (permissions) this.assertCanGrant(actor.user, permissions);
    if (actor.user.staff?.roleId === roleId && !actor.user.staff.isOwner) {
      throw new ForbiddenException('You cannot edit your own role');
    }
    const before = await this.roleById(roleId);
    try {
      const [role] = await this.db
        .update(adminRoles)
        .set({
          ...(input.name !== undefined && { name: input.name }),
          ...(input.description !== undefined && { description: input.description || null }),
          ...(input.color !== undefined && { color: input.color }),
          ...(permissions && { permissions }),
        })
        .where(and(eq(adminRoles.id, roleId), eq(adminRoles.isOwner, false), this.roleWithinActor(actor.user)))
        .returning({ id: adminRoles.id });
      if (!role) throw new ForbiddenException(before.isOwner ? 'The owner role cannot be edited' : 'This role has permissions you do not have');
    } catch (error) {
      if (isUniqueViolation(error, 'admin_roles_name_uq')) throw new ConflictException('A role with this name already exists');
      throw error;
    }
    const after = await this.roleById(roleId);
    await this.audit.record({
      actorUserId: actor.user.id,
      action: 'staff.role_updated',
      entityType: 'admin_role',
      entityId: roleId,
      metadata: {
        name: after.name,
        added: after.permissions.filter((p) => !before.permissions.includes(p)),
        removed: before.permissions.filter((p) => !after.permissions.includes(p)),
      },
      ip: actor.ip,
    });
    return after;
  }

  async deleteRole(actor: Actor, roleId: string) {
    const before = await this.roleById(roleId);
    if (before.isOwner) throw new ForbiddenException('The owner role cannot be deleted');
    if (before.members > 0) throw new ConflictException('Move this role\'s staff to another role first');
    try {
      const [role] = await this.db
        .delete(adminRoles)
        .where(and(eq(adminRoles.id, roleId), eq(adminRoles.isOwner, false), this.roleWithinActor(actor.user)))
        .returning({ id: adminRoles.id });
      if (!role) throw new ForbiddenException('This role has permissions you do not have');
    } catch (error) {
      // Someone was given this role in the meantime (FK restrict).
      if ((error as { cause?: { code?: string } }).cause?.code === '23503') throw new ConflictException('Move this role\'s staff to another role first');
      throw error;
    }
    await this.audit.record({ actorUserId: actor.user.id, action: 'staff.role_deleted', entityType: 'admin_role', entityId: roleId, metadata: { name: before.name }, ip: actor.ip });
    return { id: roleId, deleted: true };
  }

  // ───────── Staff ─────────

  async listStaff(actor: AuthUser, { q, roleId, status, page, limit }: StaffListQuery) {
    const filters: (SQL | undefined)[] = [eq(users.isAdmin, true)];
    if (roleId) filters.push(eq(users.adminRoleId, roleId));
    if (status !== 'all') filters.push(eq(users.status, status));
    if (q) {
      const phone = normalizeSaudiPhone(q);
      const like = `%${escapeLike(q)}%`;
      filters.push(
        phone
          ? eq(users.phone, phone)
          : or(ilike(users.name, like), ilike(users.username, `%${escapeLike(q.toLowerCase())}%`), ilike(users.jobTitle, like), ilike(users.email, like)),
      );
    }
    const [rows, [totals]] = await Promise.all([
      this.db
        .select({
          id: users.id,
          name: users.name,
          username: users.username,
          phone: users.phone,
          email: users.email,
          jobTitle: users.jobTitle,
          status: users.status,
          staffSince: users.staffSince,
          lastSeenAt: users.lastSeenAt,
          roleId: adminRoles.id,
          roleName: adminRoles.name,
          roleColor: adminRoles.color,
          roleIsOwner: adminRoles.isOwner,
          rolePermissions: adminRoles.permissions,
        })
        .from(users)
        .innerJoin(adminRoles, eq(adminRoles.id, users.adminRoleId))
        .where(and(...filters))
        .orderBy(desc(adminRoles.isOwner), asc(users.name))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({
          total: sql<number>`count(*)::int`,
          active: sql<number>`count(*) FILTER (WHERE ${users.status} = 'active')::int`,
          suspended: sql<number>`count(*) FILTER (WHERE ${users.status} = 'suspended')::int`,
          activeLast24h: sql<number>`count(*) FILTER (WHERE ${users.lastSeenAt} > now() - interval '24 hours')::int`,
        })
        .from(users)
        .where(eq(users.isAdmin, true)),
    ]);
    return {
      page,
      totals,
      items: rows.map((r) => {
        const permissions = r.roleIsOwner ? [...ALL_PERMISSIONS] : normalizePermissions(r.rolePermissions);
        return {
          id: r.id,
          name: r.name,
          initial: r.name[0] ?? 'م',
          username: r.username,
          phone: r.phone,
          email: r.email,
          jobTitle: r.jobTitle,
          status: r.status,
          staffSince: r.staffSince,
          lastSeenAt: r.lastSeenAt,
          role: { id: r.roleId, name: r.roleName, color: r.roleColor, isOwner: r.roleIsOwner },
          isSelf: r.id === actor.id,
          /** Whether the caller may change this employee (rank rules), so the dashboard can hide the buttons. */
          manageable: r.id !== actor.id && this.outranks(actor, r.roleIsOwner, permissions),
          permissionsCount: permissions.length,
        };
      }),
    };
  }

  async hire(actor: Actor, input: StaffCreate) {
    const role = await this.roleById(input.roleId);
    this.assertCanAssign(actor.user, role);
    if (passwordMatchesIdentity(input.password, input.username, input.phone, input.email)) {
      throw new BadRequestException(['password: must not contain the username or phone']);
    }
    const passwordHash = await this.hasher.hash(input.password);
    const now = new Date();
    try {
      const [u] = await this.db
        .insert(users)
        .values({
          name: input.name,
          fullName: input.name,
          username: input.username,
          phone: input.phone,
          email: input.email ?? null,
          jobTitle: input.jobTitle ?? null,
          passwordHash,
          passwordChangedAt: now,
          isAdmin: true,
          adminRoleId: role.id,
          staffSince: now,
        })
        .returning({ id: users.id });
      await this.audit.record({
        actorUserId: actor.user.id,
        action: 'staff.hired',
        entityType: 'user',
        entityId: u.id,
        metadata: { username: input.username, role: role.name },
        ip: actor.ip,
      });
      return { id: u.id };
    } catch (error) {
      if (isUniqueViolation(error, 'users_username_uq')) throw new ConflictException('This username is taken');
      if (isUniqueViolation(error, 'users_phone_uq')) throw new ConflictException('This phone number already belongs to an account');
      if (isUniqueViolation(error, 'users_email_uq')) throw new ConflictException('This email already belongs to an account');
      throw error;
    }
  }

  async update(actor: Actor, staffId: string, input: StaffUpdate) {
    this.assertNotSelf(actor, staffId);
    let role: Awaited<ReturnType<StaffService['roleById']>> | undefined;
    if (input.roleId) {
      role = await this.roleById(input.roleId);
      this.assertCanAssign(actor.user, role);
    }
    const [u] = await this.db
      .update(users)
      .set({
        ...(input.name !== undefined && { name: input.name, fullName: input.name }),
        ...(input.jobTitle !== undefined && { jobTitle: input.jobTitle }),
        ...(role && { adminRoleId: role.id }),
      })
      .where(this.manageableTarget(actor.user, staffId))
      .returning({ id: users.id });
    if (!u) throw new NotFoundException();
    await this.audit.record({
      actorUserId: actor.user.id,
      action: role ? 'staff.role_changed' : 'staff.updated',
      entityType: 'user',
      entityId: staffId,
      metadata: { fields: Object.keys(input), ...(role && { role: role.name }) },
      ip: actor.ip,
    });
    return { id: staffId };
  }

  async setStatus(actor: Actor, staffId: string, status: 'active' | 'suspended', reason?: string) {
    this.assertNotSelf(actor, staffId);
    const [u] = await this.db.update(users).set({ status }).where(this.manageableTarget(actor.user, staffId)).returning({ id: users.id });
    if (!u) throw new NotFoundException();
    if (status === 'suspended') await this.tokens.revokeAll(staffId); // access tokens stop at the next request (status is checked)
    await this.audit.record({ actorUserId: actor.user.id, action: `staff.${status === 'active' ? 'reactivated' : 'suspended'}`, entityType: 'user', entityId: staffId, metadata: { reason }, ip: actor.ip });
    return { id: staffId, status };
  }

  async resetPassword(actor: Actor, staffId: string, password: string) {
    this.assertNotSelf(actor, staffId);
    const passwordHash = await this.hasher.hash(password);
    const [u] = await this.db
      .update(users)
      .set({ passwordHash, passwordChangedAt: new Date(), failedLoginCount: 0, lockedUntil: null })
      .where(this.manageableTarget(actor.user, staffId))
      .returning({ id: users.id });
    if (!u) throw new NotFoundException();
    await this.tokens.revokeAll(staffId);
    await this.audit.record({ actorUserId: actor.user.id, action: 'staff.password_reset', entityType: 'user', entityId: staffId, ip: actor.ip });
    return { id: staffId };
  }

  /**
   * End of service: the account stays (the audit trail points at it) but
   * loses its role, its password and every session, and is suspended.
   */
  async offboard(actor: Actor, staffId: string, reason?: string) {
    this.assertNotSelf(actor, staffId);
    const [u] = await this.db
      .update(users)
      .set({ isAdmin: false, adminRoleId: null, status: 'suspended', passwordHash: null, passwordChangedAt: new Date() })
      .where(this.manageableTarget(actor.user, staffId))
      .returning({ id: users.id });
    if (!u) throw new NotFoundException();
    await this.tokens.revokeAll(staffId);
    await this.audit.record({ actorUserId: actor.user.id, action: 'staff.offboarded', entityType: 'user', entityId: staffId, metadata: { reason }, ip: actor.ip });
    return { id: staffId, offboarded: true };
  }

  // ───────── Rank rules ─────────

  private effective(user: AuthUser): Permission[] {
    if (!user.staff) return [];
    return user.staff.isOwner ? [...ALL_PERMISSIONS] : ALL_PERMISSIONS.filter((p) => user.staff!.permissions.has(p));
  }

  private outranks(actor: AuthUser, targetIsOwner: boolean, targetPermissions: readonly string[]) {
    if (!actor.staff) return false;
    if (actor.staff.isOwner) return true;
    if (targetIsOwner) return false;
    return targetPermissions.every((p) => actor.staff!.permissions.has(p as Permission));
  }

  private assertCanGrant(actor: AuthUser, permissions: readonly Permission[]) {
    if (actor.staff?.isOwner) return;
    const missing = permissions.filter((p) => !actor.staff?.permissions.has(p));
    if (missing.length) throw new ForbiddenException(`You cannot grant permissions you do not have: ${missing.join(', ')}`);
  }

  private assertCanAssign(actor: AuthUser, role: { isOwner: boolean; permissions: readonly string[] }) {
    if (!this.outranks(actor, role.isOwner, role.permissions)) {
      throw new ForbiddenException(role.isOwner ? 'Only an owner can grant the owner role' : 'This role has permissions you do not have');
    }
  }

  private assertNotSelf(actor: Actor, staffId: string) {
    if (staffId === actor.user.id) throw new BadRequestException('You cannot change your own account from here');
  }

  /** SQL: a role row the actor may edit/delete (its permissions ⊆ the actor's). */
  private roleWithinActor(actor: AuthUser): SQL | undefined {
    if (actor.staff?.isOwner) return undefined;
    return sql`${adminRoles.permissions} <@ ${this.pgTextArray(this.effective(actor))}`;
  }

  /** SQL: the staff row exists, isn't the actor, and sits at or below the actor's rank. */
  private manageableTarget(actor: AuthUser, staffId: string): SQL {
    const base = and(eq(users.id, staffId), eq(users.isAdmin, true), ne(users.id, actor.id))!;
    if (actor.staff?.isOwner) return base;
    return and(
      base,
      sql`${users.adminRoleId} IN (SELECT ${adminRoles.id} FROM ${adminRoles} WHERE NOT ${adminRoles.isOwner} AND ${adminRoles.permissions} <@ ${this.pgTextArray(this.effective(actor))})`,
    )!;
  }

  private pgTextArray(values: readonly string[]) {
    return sql`ARRAY[${sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    )}]::text[]`;
  }

  private async roleById(roleId: string) {
    const roles = await this.listRoles();
    const role = roles.find((r) => r.id === roleId);
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }
}

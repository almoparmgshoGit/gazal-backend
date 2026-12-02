import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import {
  roleCreateSchema,
  roleUpdateSchema,
  staffCreateSchema,
  staffListQuery,
  staffPasswordSchema,
  staffReasonSchema,
  staffUpdateSchema,
  type RoleCreate,
  type RoleUpdate,
  type StaffCreate,
  type StaffListQuery,
  type StaffUpdate,
} from './staff.schemas.js';
import { StaffService } from './staff.service.js';

/** Dashboard staff, roles and permissions. Every route: a staff account, plus the listed permission. */
@Controller('admin')
@Can(RolesPolicy, 'admin')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  /** Who the dashboard is talking to, and what they may do (drives the sidebar and the buttons). */
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.staff.me(user);
  }

  @Get('permissions')
  @Requires('staff.view')
  permissions() {
    return this.staff.catalog();
  }

  // ───────── Roles ─────────

  @Get('roles')
  @Requires('staff.view')
  roles() {
    return this.staff.listRoles();
  }

  @Post('roles')
  @Requires('roles.manage')
  createRole(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: roleCreateSchema }) body: RoleCreate) {
    return this.staff.createRole({ user, ip }, body);
  }

  @Patch('roles/:id')
  @Requires('roles.manage')
  updateRole(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: roleUpdateSchema }) body: RoleUpdate) {
    return this.staff.updateRole({ user, ip }, parseId(id), body);
  }

  @Delete('roles/:id')
  @Requires('roles.manage')
  deleteRole(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.staff.deleteRole({ user, ip }, parseId(id));
  }

  // ───────── Staff ─────────

  @Get('staff')
  @Requires('staff.view')
  list(@CurrentUser() user: AuthUser, @Query({ schema: staffListQuery }) q: StaffListQuery) {
    return this.staff.listStaff(user, q);
  }

  @Post('staff')
  @Requires('staff.manage')
  hire(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: staffCreateSchema }) body: StaffCreate) {
    return this.staff.hire({ user, ip }, body);
  }

  @Patch('staff/:id')
  @Requires('staff.manage')
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: staffUpdateSchema }) body: StaffUpdate) {
    return this.staff.update({ user, ip }, parseId(id), body);
  }

  @Post('staff/:id/suspend')
  @HttpCode(200)
  @Requires('staff.manage')
  suspend(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: staffReasonSchema }) body: { reason?: string }) {
    return this.staff.setStatus({ user, ip }, parseId(id), 'suspended', body.reason);
  }

  @Post('staff/:id/reactivate')
  @HttpCode(200)
  @Requires('staff.manage')
  reactivate(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.staff.setStatus({ user, ip }, parseId(id), 'active');
  }

  @Post('staff/:id/reset-password')
  @HttpCode(200)
  @Requires('staff.manage')
  resetPassword(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: staffPasswordSchema }) body: { password: string }) {
    return this.staff.resetPassword({ user, ip }, parseId(id), body.password);
  }

  /** End of service (the account is kept for the audit trail, without access). */
  @Post('staff/:id/offboard')
  @HttpCode(200)
  @Requires('staff.manage')
  offboard(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: staffReasonSchema }) body: { reason?: string }) {
    return this.staff.offboard({ user, ip }, parseId(id), body.reason);
  }
}

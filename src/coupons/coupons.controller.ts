import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import { AdminCouponsService } from './admin-coupons.service.js';
import {
  couponCode,
  type CouponCreate,
  couponCreateSchema,
  type CouponGrant,
  couponGrantSchema,
  couponListQuery,
  type CouponUpdate,
  couponUpdateSchema,
  grantSegment,
  walletAddSchema,
} from './coupons.schemas.js';
import { CouponsService } from './coupons.service.js';

/** The signed-in customer's coupon wallet. */
@Controller('me/coupons')
@Can.Anyone() // only ever the signed-in user's own wallet
export class CouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Get()
  wallet(@CurrentUser() user: AuthUser) {
    return this.coupons.wallet(user.id);
  }

  @Post()
  @HttpCode(200)
  add(@CurrentUser() user: AuthUser, @Body({ schema: walletAddSchema }) body: z.infer<typeof walletAddSchema>) {
    return this.coupons.add(user.id, body.code);
  }
}

/** Coupon management for the dashboard. */
@Controller('admin/discounts')
@Can(RolesPolicy, 'admin')
export class AdminCouponsController {
  constructor(private readonly coupons: AdminCouponsService) {}

  @Get()
  @Requires('discounts.view')
  list(@Query({ schema: couponListQuery }) q: z.infer<typeof couponListQuery>) {
    return this.coupons.list(q);
  }

  @Get('segments/:segment')
  @Requires('discounts.view')
  segmentSize(@Param('segment', { schema: grantSegment }) segment: z.infer<typeof grantSegment>) {
    return this.coupons.segmentSize(segment);
  }

  @Get(':code')
  @Requires('discounts.view')
  get(@Param('code', { schema: couponCode }) code: string) {
    return this.coupons.get(code);
  }

  @Post()
  @Requires('discounts.manage')
  create(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: couponCreateSchema }) body: CouponCreate) {
    return this.coupons.create({ id: user.id, ip }, body);
  }

  @Patch(':code')
  @Requires('discounts.manage')
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code', { schema: couponCode }) code: string, @Body({ schema: couponUpdateSchema }) body: CouponUpdate) {
    return this.coupons.update({ id: user.id, ip }, code, body);
  }

  @Delete(':code')
  @Requires('discounts.manage')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code', { schema: couponCode }) code: string) {
    await this.coupons.remove({ id: user.id, ip }, code);
  }

  @Post(':code/grants')
  @Requires('discounts.manage')
  @HttpCode(200)
  grant(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code', { schema: couponCode }) code: string, @Body({ schema: couponGrantSchema }) body: CouponGrant) {
    return this.coupons.grant({ id: user.id, ip }, code, body);
  }

  @Delete(':code/grants/:userId')
  @Requires('discounts.manage')
  @HttpCode(204)
  async revoke(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code', { schema: couponCode }) code: string, @Param('userId') userId: string) {
    await this.coupons.revoke({ id: user.id, ip }, code, parseId(userId));
  }
}

import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import {
  adminBannerListQuery,
  createBannerSchema,
  impressionsSchema,
  publicBannerQuery,
  reorderBannersSchema,
  updateBannerSchema,
  type AdminBannerListQuery,
  type CreateBannerInput,
  type ImpressionsInput,
  type PublicBannerQuery,
  type ReorderBannersInput,
  type UpdateBannerInput,
} from './banners.schemas.js';
import { BannersService } from './banners.service.js';

const WRITE_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/** Dashboard: the app's promotional banners. */
@Controller('admin/banners')
@Can(RolesPolicy, 'admin')
export class AdminBannersController {
  constructor(private readonly banners: BannersService) {}

  @Get()
  @Requires('banners.view')
  list(@Query({ schema: adminBannerListQuery }) q: AdminBannerListQuery) {
    return this.banners.list(q);
  }

  @Post()
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  create(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: createBannerSchema }) body: CreateBannerInput) {
    return this.banners.create({ id: user.id, ip }, body);
  }

  /** The whole order of one placement (drag and drop). Declared before `:id` so "order" isn't read as an id. */
  @Put('order')
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  reorder(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: reorderBannersSchema }) body: ReorderBannersInput) {
    return this.banners.reorder({ id: user.id, ip }, body);
  }

  @Get(':id')
  @Requires('banners.view')
  get(@Param('id') id: string) {
    return this.banners.get(parseId(id));
  }

  @Patch(':id')
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: updateBannerSchema }) body: UpdateBannerInput) {
    return this.banners.update({ id: user.id, ip }, parseId(id), body);
  }

  @Post(':id/duplicate')
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  duplicate(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.banners.duplicate({ id: user.id, ip }, parseId(id));
  }

  @Post(':id/reset-stats')
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(200)
  resetStats(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    return this.banners.resetStats({ id: user.id, ip }, parseId(id));
  }

  @Delete(':id')
  @Requires('banners.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    await this.banners.remove({ id: user.id, ip }, parseId(id));
  }
}

/**
 * The app: banners to show, and approximate click/impression counters.
 * `@Public()`: a guest or an expired token still gets banners; the answer is
 * the same for everyone, so it is cacheable. Counters count per IP.
 */
@Public()
@Controller('banners')
export class BannersController {
  constructor(private readonly banners: BannersService) {}

  @Get()
  list(@Query({ schema: publicBannerQuery }) q: PublicBannerQuery, @Res({ passthrough: true }) res: Response) {
    // Overrides the API-wide no-store: the same answer for every viewer for a minute.
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.removeHeader('Pragma');
    return this.banners.publicList(q);
  }

  /** Declared before `:id/click`; unknown or hidden ids answer 204 too (no oracle). */
  @Post('impressions')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(204)
  async impressions(@Body({ schema: impressionsSchema }) body: ImpressionsInput) {
    await this.banners.impressions(body);
  }

  @Post(':id/click')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(204)
  async click(@Param('id') id: string) {
    const parsed = idOrNull(id);
    if (parsed) await this.banners.click(parsed);
  }
}

/** A malformed id on the click route is ignored like an unknown one (204, not 404). */
function idOrNull(raw: string): string | null {
  try {
    return parseId(raw);
  } catch {
    return null;
  }
}

import { Body, Controller, Delete, Get, HttpCode, Ip, NotFoundException, Param, Patch, Post, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import {
  CATEGORY_ICONS,
  categorySlugSchema,
  createCategorySchema,
  reorderCategoriesSchema,
  updateCategorySchema,
  type CreateCategoryInput,
  type ReorderCategoriesInput,
  type UpdateCategoryInput,
} from './categories.schemas.js';
import { CategoriesService } from './categories.service.js';

const WRITE_LIMIT = { default: { limit: 30, ttl: 60_000 } };

function parseSlug(raw: string) {
  const parsed = categorySlugSchema.safeParse(raw);
  if (!parsed.success) throw new NotFoundException('Category not found');
  return parsed.data;
}

/**
 * Dashboard: manage the app's categories. The list with statistics stays at
 * `GET /admin/categories` (AdminOpsController); these are the writes.
 */
@Controller('admin/categories')
@Can(RolesPolicy, 'admin')
export class AdminCategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  /** Every category (hidden too) without statistics: names and icons for any dashboard screen. Any staff member. */
  @Get('all')
  all() {
    return this.categories.all();
  }

  /** The icon keys a category can use. */
  @Get('icons')
  @Requires('categories.view')
  icons() {
    return { items: CATEGORY_ICONS };
  }

  @Post()
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  create(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: createCategorySchema }) body: CreateCategoryInput) {
    return this.categories.create({ id: user.id, ip }, body);
  }

  /** The whole order at once (drag and drop). Declared before `:slug` so "order" isn't read as a slug. */
  @Put('order')
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  reorder(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: reorderCategoriesSchema }) body: ReorderCategoriesInput) {
    return this.categories.reorder({ id: user.id, ip }, body);
  }

  @Patch(':slug')
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('slug') slug: string, @Body({ schema: updateCategorySchema }) body: UpdateCategoryInput) {
    return this.categories.update({ id: user.id, ip }, parseSlug(slug), body);
  }

  @Delete(':slug')
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('slug') slug: string) {
    await this.categories.remove({ id: user.id, ip }, parseSlug(slug));
  }
}

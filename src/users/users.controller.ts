import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId } from '../common/schemas.js';
import { type UpdateMe, updateMeSchema, UsersService } from './users.service.js';

@Controller('me')
@Can.Anyone() // only ever the signed-in user's own record
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.users.me(user.id);
  }

  @Patch()
  update(@CurrentUser() user: AuthUser, @Body({ schema: updateMeSchema }) body: UpdateMe) {
    return this.users.update(user.id, body);
  }

  @Get('favorites')
  favorites(@CurrentUser() user: AuthUser) {
    return this.users.listFavorites(user.id);
  }

  @Put('favorites/:providerId')
  @HttpCode(204)
  async addFavorite(@CurrentUser() user: AuthUser, @Param('providerId') providerId: string) {
    await this.users.addFavorite(user.id, parseId(providerId));
  }

  @Delete('favorites/:providerId')
  @HttpCode(204)
  async removeFavorite(@CurrentUser() user: AuthUser, @Param('providerId') providerId: string) {
    await this.users.removeFavorite(user.id, parseId(providerId));
  }
}

import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { AuthUser } from '../auth/auth-user.js';
import { parseId } from '../common/schemas.js';
import { WorkerService } from './worker.service.js';

@Controller('worker/invites')
@Can.Anyone()
export class WorkerController {
  constructor(private readonly worker: WorkerService) {}

  @Get()
  invites(@CurrentUser() user: AuthUser) {
    return this.worker.invites(user);
  }

  @Post(':id/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.worker.accept(user, parseId(id));
  }

  @Post(':id/decline')
  @HttpCode(204)
  async decline(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.worker.decline(user, parseId(id));
  }
}

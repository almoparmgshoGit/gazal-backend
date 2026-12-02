import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FilesModule } from '../files/files.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { EarningsService } from './earnings.service.js';
import { ProvidersController } from './providers.controller.js';
import { ProvidersService } from './providers.service.js';
import { TeamService } from './team.service.js';

@Module({
  imports: [AuthModule, FilesModule, NotificationsModule, PlatformModule],
  controllers: [ProvidersController],
  providers: [ProvidersService, TeamService, EarningsService],
  exports: [ProvidersService, TeamService],
})
export class ProvidersModule {}

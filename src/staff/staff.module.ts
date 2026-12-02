import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { StaffController } from './staff.controller.js';
import { StaffService } from './staff.service.js';

/** Dashboard staff accounts, roles and permissions. */
@Module({
  imports: [AuthModule, PlatformModule],
  controllers: [StaffController],
  providers: [StaffService],
})
export class StaffModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { AdminBannersController, BannersController } from './banners.controller.js';
import { BannersService } from './banners.service.js';

/** App banners (`banners`): dashboard management and the app's public list. CategoriesService comes from the global CategoriesModule. */
@Module({
  imports: [AuthModule, PlatformModule],
  controllers: [AdminBannersController, BannersController],
  providers: [BannersService],
})
export class BannersModule {}

import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { AdminCategoriesController } from './categories.controller.js';
import { CategoriesService } from './categories.service.js';

/** Global: providers, services, coupons, the catalog and the dashboard all validate and name categories through it. */
@Global()
@Module({
  imports: [AuthModule, PlatformModule],
  controllers: [AdminCategoriesController],
  providers: [CategoriesService],
  exports: [CategoriesService],
})
export class CategoriesModule {}

import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { AdminLocationsController, LocationsController } from './locations.controller.js';
import { LocationsService } from './locations.service.js';

/** Global (like CategoriesModule): the OTP service checks every number's country through it. */
@Global()
@Module({
  imports: [AuthModule, PlatformModule],
  controllers: [AdminLocationsController, LocationsController],
  providers: [LocationsService],
  exports: [LocationsService],
})
export class LocationsModule {}

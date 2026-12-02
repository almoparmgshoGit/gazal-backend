import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { GoogleIdentityService } from './google-identity.service.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationsService } from './integrations.service.js';
import { MapsService } from './maps.service.js';

@Module({
  imports: [PlatformModule],
  controllers: [IntegrationsController],
  providers: [IntegrationsService, MapsService, GoogleIdentityService],
  exports: [GoogleIdentityService],
})
export class IntegrationsModule {}

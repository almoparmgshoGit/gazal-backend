import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { ProviderServicesController, ServiceCatalogController } from './service-catalog.controller.js';
import { ServiceCatalogService } from './service-catalog.service.js';

/** Dashboard services catalog (`services`, `provider_services`). */
@Module({
  imports: [AuthModule, NotificationsModule, PlatformModule],
  controllers: [ServiceCatalogController, ProviderServicesController],
  providers: [ServiceCatalogService],
})
export class ServiceCatalogModule {}

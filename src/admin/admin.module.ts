import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { AdminCustomersController } from './admin-customers.controller.js';
import { AdminCustomersService } from './admin-customers.service.js';
import { AdminBookingsService } from './admin-bookings.service.js';
import { AdminOpsController } from './admin-ops.controller.js';
import { AdminProviderMgmtController } from './admin-provider-mgmt.controller.js';
import { AdminProviderMgmtService } from './admin-provider-mgmt.service.js';
import { AdminProvidersService } from './admin-providers.service.js';
import { AdminReviewsService } from './admin-reviews.service.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';
import { OverviewService } from './overview.service.js';
import { ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

@Module({
  imports: [AuthModule, BookingsModule, NotificationsModule, PlatformModule, ProvidersModule],
  controllers: [AdminController, AdminOpsController, AdminProviderMgmtController, AdminCustomersController, ReportsController],
  providers: [AdminService, OverviewService, AdminProvidersService, AdminBookingsService, AdminReviewsService, AdminProviderMgmtService, AdminCustomersService, ReportsService],
})
export class AdminModule {}

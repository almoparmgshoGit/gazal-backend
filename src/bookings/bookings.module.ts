import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { BookingAccessModule } from './booking-access.module.js';
import { BookingsController } from './bookings.controller.js';
import { BookingsScheduler } from './bookings.scheduler.js';
import { BookingsService } from './bookings.service.js';
import { DiscountsService } from './discounts.service.js';

@Module({
  imports: [BookingAccessModule, NotificationsModule, PlatformModule],
  controllers: [BookingsController],
  providers: [BookingsService, DiscountsService, BookingsScheduler],
  exports: [BookingsService],
})
export class BookingsModule {}

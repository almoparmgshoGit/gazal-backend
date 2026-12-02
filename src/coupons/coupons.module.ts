import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { AdminCouponsService } from './admin-coupons.service.js';
import { AdminCouponsController, CouponsController } from './coupons.controller.js';
import { CouponsService } from './coupons.service.js';

/** Coupons: the customer wallet and the dashboard's coupon management. Booking-time redemption lives in bookings/discounts.service.ts. */
@Module({
  imports: [NotificationsModule, PlatformModule],
  controllers: [CouponsController, AdminCouponsController],
  providers: [CouponsService, AdminCouponsService],
})
export class CouponsModule {}

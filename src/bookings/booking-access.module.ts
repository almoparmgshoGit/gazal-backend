import { Module } from '@nestjs/common';
import { BookingAccessService } from './booking-access.service.js';

/** Separate from BookingsModule so files and chat can check participation without a module cycle. */
@Module({ providers: [BookingAccessService], exports: [BookingAccessService] })
export class BookingAccessModule {}

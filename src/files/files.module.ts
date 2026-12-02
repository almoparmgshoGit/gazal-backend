import { Module } from '@nestjs/common';
import { BookingAccessModule } from '../bookings/booking-access.module.js';
import { FilesController } from './files.controller.js';
import { FilesService } from './files.service.js';

@Module({
  imports: [BookingAccessModule],
  controllers: [FilesController],
  providers: [FilesService],
  exports: [FilesService],
})
export class FilesModule {}

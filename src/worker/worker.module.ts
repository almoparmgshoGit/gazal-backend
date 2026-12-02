import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { WorkerController } from './worker.controller.js';
import { WorkerService } from './worker.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [WorkerController],
  providers: [WorkerService],
})
export class WorkerModule {}

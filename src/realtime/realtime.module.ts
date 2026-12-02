import { Global, Module } from '@nestjs/common';
import { ChatModule } from '../chat/chat.module.js';
import { SupportModule } from '../support/support.module.js';
import { RealtimeBus } from './realtime.bus.js';
import { RealtimeController } from './realtime.controller.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { RealtimeRegistry } from './realtime.registry.js';
import { RealtimeRouter } from './realtime.router.js';
import { RealtimeTickets } from './realtime.tickets.js';

/**
 * The bus is global: any feature can `publish()` without importing a module
 * (and without import cycles, since the gateway module below is what
 * depends on the features).
 */
@Global()
@Module({
  providers: [RealtimeBus],
  exports: [RealtimeBus],
})
export class RealtimeBusModule {}

/** WebSocket endpoint, connection registry and event routing. */
@Module({
  imports: [ChatModule, SupportModule],
  controllers: [RealtimeController],
  providers: [RealtimeGateway, RealtimeRegistry, RealtimeRouter, RealtimeTickets],
})
export class RealtimeModule {}

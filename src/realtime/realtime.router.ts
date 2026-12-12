import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq } from 'drizzle-orm';
import { concatMap, type Subscription } from 'rxjs';
import type { Database } from '../db/database.js';
import { bookingAssignments, bookings, providers, teamMembers } from '../db/schema.js';
import { RealtimeBus } from './realtime.bus.js';
import type { BusEvent } from './realtime.events.js';
import { RealtimeRegistry } from './realtime.registry.js';

/**
 * Turns bus events into frames for the sockets connected to this instance,
 * deciding who may receive each one with the same rules as the REST API:
 *  - a booking: its customer, the provider's owner, its assigned active
 *    workers, and staff with `bookings.view`;
 *  - a booking chat: the same people, workers only with `canMessageCustomer`;
 *  - a support ticket: its owner and staff with `support.view`;
 *  - a notification: its one recipient;
 *  - catalog, provider and config changes (ids only): every socket.
 */
@Injectable()
export class RealtimeRouter implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeRouter.name);
  private sub: Subscription | null = null;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly bus: RealtimeBus,
    private readonly registry: RealtimeRegistry,
  ) {}

  onModuleInit() {
    // In order, one at a time: a message never overtakes the one before it.
    this.sub = this.bus.events$
      .pipe(
        concatMap((event) =>
          this.route(event).catch((error: Error) => this.logger.warn({ msg: 'realtime route failed', t: event.t, error: error.message })),
        ),
      )
      .subscribe();
  }

  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  async route(event: BusEvent): Promise<void> {
    if (this.registry.connectedUserIds().length === 0) return; // nobody to tell on this instance
    switch (event.t) {
      case 'booking': {
        const b = await this.booking(event.bookingId);
        if (!b) return;
        const frame = { event: 'booking.updated', data: { bookingId: b.id, code: b.code, status: b.status } };
        this.registry.toUsers([b.customerId, b.ownerUserId, ...b.workers.map((w) => w.userId)], frame);
        this.registry.toStaff('bookings.view', frame);
        return;
      }
      case 'notification':
        this.registry.toUsers([event.userId], { event: 'notification.new', data: event.n });
        return;
      case 'notification.broadcast':
        this.registry.toAppUsers({ event: 'notification.refresh', data: { roles: event.roles } });
        return;
      case 'chat.message':
        this.registry.toUsers(await this.chatMembers(event.bookingId), {
          event: 'chat.message',
          data: { bookingId: event.bookingId, message: event.message },
        });
        return;
      case 'chat.read':
        this.registry.toUsers(await this.chatMembers(event.bookingId), {
          event: 'chat.read',
          data: { bookingId: event.bookingId, userId: event.userId, seq: event.seq },
        });
        return;
      case 'chat.typing': {
        const members = (await this.chatMembers(event.bookingId)).filter((id) => id !== event.userId);
        this.registry.toUsers(members, {
          event: 'chat.typing',
          data: { bookingId: event.bookingId, userId: event.userId, role: event.role, name: event.name },
        });
        return;
      }
      case 'support.ticket': {
        const frame = { event: 'support.ticket', data: event.ticket };
        this.registry.toUsers([event.ticket.userId], frame);
        this.registry.toStaff('support.view', frame);
        return;
      }
      case 'support.message': {
        const frame = { event: 'support.message', data: { ticketId: event.ticketId, message: event.message } };
        this.registry.toUsers([event.ownerUserId], frame);
        this.registry.toStaff('support.view', frame);
        return;
      }
      case 'support.read': {
        const frame = { event: 'support.read', data: { ticketId: event.ticketId, side: event.side, seq: event.seq } };
        this.registry.toUsers([event.ownerUserId], frame);
        this.registry.toStaff('support.view', frame);
        return;
      }
      case 'support.typing': {
        const frame = {
          event: 'support.typing',
          data: { ticketId: event.ticketId, side: event.side, name: event.side === 'staff' ? event.name : null },
        };
        if (event.side === 'staff') this.registry.toUsers([event.ownerUserId], frame);
        this.registry.toStaff('support.view', frame, (u) => u.id === event.userId);
        return;
      }
      case 'catalog.changed':
        this.registry.toAll({ event: 'catalog.updated', data: {} });
        return;
      case 'provider.changed':
        this.registry.toAll({ event: 'provider.updated', data: { providerId: event.providerId } });
        return;
      case 'config.changed':
        this.registry.toAll({ event: 'config.updated', data: {} });
        return;
      case 'user.recheck':
        await this.registry.recheckUsers([event.userId]);
        return;
    }
  }

  private async booking(bookingId: string) {
    const [row] = await this.db
      .select({ id: bookings.id, code: bookings.code, status: bookings.status, customerId: bookings.customerId, providerId: bookings.providerId, ownerUserId: providers.ownerUserId })
      .from(bookings)
      .innerJoin(providers, eq(providers.id, bookings.providerId))
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!row) return null;
    const workers = await this.db
      .select({ userId: teamMembers.userId, canMessageCustomer: teamMembers.canMessageCustomer })
      .from(bookingAssignments)
      .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
      .where(and(eq(bookingAssignments.bookingId, bookingId), eq(teamMembers.status, 'active'), eq(teamMembers.providerId, row.providerId)));
    return { ...row, workers: workers.filter((w): w is { userId: string; canMessageCustomer: boolean } => !!w.userId) };
  }

  /** Who sees a booking's chat (as ChatService.assertCanChat allows). */
  private async chatMembers(bookingId: string): Promise<string[]> {
    const b = await this.booking(bookingId);
    if (!b) return [];
    return [b.customerId, b.ownerUserId, ...b.workers.filter((w) => w.canMessageCustomer).map((w) => w.userId)];
  }
}

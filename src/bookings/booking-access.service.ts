import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq } from 'drizzle-orm';
import type { Database, DbOrTx } from '../db/database.js';
import { bookingAssignments, bookings, providers, teamMembers } from '../db/schema.js';

export type Booking = typeof bookings.$inferSelect;
export type TeamMember = typeof teamMembers.$inferSelect;

export type BookingParticipant =
  | { role: 'customer'; booking: Booking }
  | { role: 'provider'; booking: Booking; providerId: string }
  | { role: 'worker'; booking: Booking; member: TeamMember };

/**
 * Who may see a booking: its customer, the owner of its provider, or an
 * active team member assigned to it. Everyone else gets 404 (not 403), so
 * booking ids can't be probed (IDOR/BOLA).
 */
@Injectable()
export class BookingAccessService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async participant(userId: string, bookingId: string, db: DbOrTx = this.db): Promise<BookingParticipant | null> {
    const [row] = await db
      .select({ booking: bookings, ownerUserId: providers.ownerUserId })
      .from(bookings)
      .innerJoin(providers, eq(providers.id, bookings.providerId))
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!row) return null;
    if (row.booking.customerId === userId) return { role: 'customer', booking: row.booking };
    if (row.ownerUserId === userId) return { role: 'provider', booking: row.booking, providerId: row.booking.providerId };

    const [assigned] = await db
      .select({ member: teamMembers })
      .from(bookingAssignments)
      .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
      .where(
        and(
          eq(bookingAssignments.bookingId, bookingId),
          eq(teamMembers.userId, userId),
          eq(teamMembers.status, 'active'),
          eq(teamMembers.providerId, row.booking.providerId),
        ),
      )
      .limit(1);
    return assigned ? { role: 'worker', booking: row.booking, member: assigned.member } : null;
  }

  async requireParticipant(userId: string, bookingId: string, db: DbOrTx = this.db) {
    const p = await this.participant(userId, bookingId, db);
    if (!p) throw new NotFoundException('Booking not found');
    return p;
  }
}

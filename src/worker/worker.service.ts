import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { providers, teamMembers } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { AuthUser } from '../auth/auth-user.js';

/**
 * Team invites are matched on the phone number the provider entered, and a
 * user's phone was verified by OTP at registration: nobody can accept an
 * invite sent to someone else's number. Accept/decline are single guarded
 * UPDATEs on `pending_invite`, so a double accept (or accept racing a decline
 * or the provider's removal) succeeds once and the other call gets 404.
 */
@Injectable()
export class WorkerService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly notifications: NotificationsService,
  ) {}

  async invites(user: AuthUser) {
    return this.db
      .select({
        id: teamMembers.id,
        providerName: providers.displayName,
        category: providers.category,
        roleTitle: teamMembers.roleTitle,
        invitedAt: teamMembers.invitedAt,
        permissions: {
          canViewScheduleAndLocation: teamMembers.canViewScheduleAndLocation,
          canUpdateStatus: teamMembers.canUpdateStatus,
          canMessageCustomer: teamMembers.canMessageCustomer,
          canViewFinancials: teamMembers.canViewFinancials,
        },
      })
      .from(teamMembers)
      .innerJoin(providers, eq(providers.id, teamMembers.providerId))
      .where(and(eq(teamMembers.phone, user.phone), eq(teamMembers.status, 'pending_invite')));
  }

  async accept(user: AuthUser, inviteId: string) {
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .update(teamMembers)
        .set({ status: 'active', userId: user.id, acceptedAt: new Date() })
        .where(and(eq(teamMembers.id, inviteId), eq(teamMembers.phone, user.phone), eq(teamMembers.status, 'pending_invite')))
        .returning();
      if (!member) throw new NotFoundException('Invite not found');
      const [prov] = await tx.select({ ownerUserId: providers.ownerUserId }).from(providers).where(eq(providers.id, member.providerId)).limit(1);
      // The owner can't be a worker of their own business (rolls the accept back).
      if (!prov || prov.ownerUserId === user.id) throw new BadRequestException('You cannot join your own team');
      await this.notifications.notify(
        {
          userId: prov.ownerUserId,
          role: 'provider',
          kind: 'team_joined',
          title: 'انضم عضو للفريق',
          body: `قبل ${member.name} دعوة الانضمام لفريقك`,
        },
        tx,
      );
      return { id: member.id, status: member.status };
    });
  }

  async decline(user: AuthUser, inviteId: string) {
    const [member] = await this.db
      .update(teamMembers)
      .set({ status: 'removed' })
      .where(and(eq(teamMembers.id, inviteId), eq(teamMembers.phone, user.phone), eq(teamMembers.status, 'pending_invite')))
      .returning({ id: teamMembers.id });
    if (!member) throw new NotFoundException('Invite not found');
  }
}

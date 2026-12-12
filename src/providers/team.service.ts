import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { maskPhone } from '../common/phone.js';
import { type Database, type DbOrTx, isUniqueViolation, LOCK_NS, type Tx, tryXactLock } from '../db/database.js';
import { bookingAssignments, bookings, type providers, teamMembers, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { InviteWorker, PermissionsInput } from './providers.schemas.js';
import { ProvidersService } from './providers.service.js';

export const MAX_TEAM = 50;
/** Invites (new or re-sent) per provider per rolling 24 hours: each one can notify a stranger's phone. */
export const MAX_INVITES_PER_DAY = 20;
const INVITE_WINDOW_MS = 24 * 3600_000;
/**
 * What a fresh invite grants: nothing. The owner turns on each permission per
 * worker. Set explicitly on every invite (new or re-sent), so the column
 * defaults never apply and a re-invited member never keeps old grants.
 */
export const DEFAULT_PERMISSIONS = {
  canViewScheduleAndLocation: false,
  canUpdateStatus: false,
  canMessageCustomer: false,
  canViewFinancials: false,
} as const;
/** Provider statuses that may invite (403 otherwise): an unreviewed profile can't push owner-written text to a stranger's phone. */
const INVITE_STATUSES: (typeof providers.$inferSelect)['status'][] = ['approved', 'paused'];
/** What the invite rules need to know about the provider. */
export type InviteTarget = Pick<typeof providers.$inferSelect, 'id' | 'ownerUserId' | 'displayName' | 'status'>;
/** Bookings a removed member is unassigned from: anything not finished. */
const OPEN_BOOKING_STATUSES: (typeof bookings.$inferSelect)['status'][] = ['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress'];

@Injectable()
export class TeamService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly providers: ProvidersService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(userId: string) {
    const p = await this.providers.requireOwn(userId);
    const rows = await this.db
      .select({
        member: teamMembers,
        tasks: sql<number>`(SELECT count(*)::int FROM ${bookingAssignments} WHERE ${bookingAssignments.teamMemberId} = ${teamMembers.id})`,
      })
      .from(teamMembers)
      .where(and(eq(teamMembers.providerId, p.id), ne(teamMembers.status, 'removed')))
      // Stable: invitedAt only changes on a re-invite, so edits don't reshuffle the list.
      .orderBy(asc(teamMembers.invitedAt), asc(teamMembers.id));
    return rows.map(({ member, tasks }) => toMemberView(member, tasks));
  }

  /**
   * Invites by phone; the invite is bound to that phone, so only its verified
   * owner can accept it. Runs under a per-provider lock (not waited on), so concurrent
   * invites can't push the team past MAX_TEAM or the daily invite budget.
   * Re-inviting a removed (or declined) member starts over with the default
   * permissions, and their phone is notified again at most once per 24 hours
   * (invite → remove → invite can't be used to spam someone's notifications).
   * A re-invite also drops the member's remaining (finished) assignments from
   * the previous membership, so accepting again doesn't restore access to
   * those bookings (venue, notes, chat).
   * Only approved (or paused) providers may invite: an unreviewed (pending)
   * profile can't push owner-written text to a stranger's phone (403).
   */
  async invite(userId: string, input: InviteWorker) {
    const p = await this.providers.requireOwn(userId, INVITE_STATUSES);
    return this.inviteForProvider(p, input);
  }

  /**
   * The invite rules for one provider, shared by the owner (`invite`) and the
   * admin dashboard (POST admin/providers/:id/team): status gate (403),
   * self-invite check against the owner's phone, per-provider lock, team size
   * and daily budget, default permissions, re-invite reset and the invitee's
   * notification. With `tx` (a caller's transaction), everything runs on it
   * and no transaction of its own is opened.
   */
  async inviteForProvider(p: InviteTarget, input: InviteWorker, tx?: Tx) {
    if (!INVITE_STATUSES.includes(p.status)) {
      throw new ForbiddenException({ message: `Provider profile is ${p.status}`, code: `provider_${p.status}` });
    }
    const [owner] = await (tx ?? this.db).select({ phone: users.phone }).from(users).where(eq(users.id, p.ownerUserId)).limit(1);
    if (owner?.phone === input.phone) throw new BadRequestException('You cannot invite yourself');

    try {
      const run = async (tx: Tx) => {
        if (!(await tryXactLock(tx, LOCK_NS.teamInvite, p.id))) throw new ConflictException('Another invite is in progress; retry shortly');
        const [existing] = await tx
          .select({ id: teamMembers.id, status: teamMembers.status, invitedAt: teamMembers.invitedAt })
          .from(teamMembers)
          .where(and(eq(teamMembers.providerId, p.id), eq(teamMembers.phone, input.phone)))
          .limit(1);
        if (existing && existing.status !== 'removed') throw new ConflictException('Already on your team');

        const since = new Date(Date.now() - INVITE_WINDOW_MS);
        const [{ size, recent }] = await tx
          .select({
            size: sql<number>`(count(*) FILTER (WHERE ${teamMembers.status} <> 'removed'))::int`,
            recent: sql<number>`(count(*) FILTER (WHERE ${teamMembers.invitedAt} > ${since}))::int`,
          })
          .from(teamMembers)
          .where(eq(teamMembers.providerId, p.id));
        if (size >= MAX_TEAM) throw new BadRequestException(`At most ${MAX_TEAM} team members`);
        if (recent >= MAX_INVITES_PER_DAY) {
          throw new HttpException('Too many invites today; try again later', HttpStatus.TOO_MANY_REQUESTS);
        }

        const now = new Date();
        const [member] = existing
          ? await tx
              .update(teamMembers)
              .set({
                name: input.name,
                roleTitle: input.roleTitle,
                status: 'pending_invite',
                userId: null,
                acceptedAt: null,
                invitedAt: now,
                ...DEFAULT_PERMISSIONS,
              })
              .where(and(eq(teamMembers.id, existing.id), eq(teamMembers.status, 'removed')))
              .returning()
          : await tx
              .insert(teamMembers)
              .values({ providerId: p.id, phone: input.phone, name: input.name, roleTitle: input.roleTitle, invitedAt: now, ...DEFAULT_PERMISSIONS })
              .returning();
        if (!member) throw new ConflictException('Already on your team');
        // Same row, new membership: no access to bookings assigned during the previous one.
        if (existing) await tx.delete(bookingAssignments).where(eq(bookingAssignments.teamMemberId, member.id));

        const notify = !existing || existing.invitedAt <= since;
        const [invitee] = notify ? await tx.select({ id: users.id }).from(users).where(eq(users.phone, input.phone)).limit(1) : [];
        if (invitee) {
          await this.notifications.notify(
            {
              userId: invitee.id,
              role: 'worker',
              kind: 'team_invite',
              title: 'دعوة للانضمام لفريق',
              body: `دعاك ${p.displayName} للانضمام لفريقه كـ${input.roleTitle}`,
            },
            tx,
          );
        }
        return toMemberView(member, 0);
      };
      return tx ? await run(tx) : await this.db.transaction(run);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('Already on your team');
      throw error;
    }
  }

  /** The owner's call: resolves their provider (any status), then the provider-scoped rule. */
  async updatePermissions(userId: string, memberId: string, input: PermissionsInput) {
    const p = await this.providers.requireOwn(userId);
    return this.updatePermissionsForProvider(p.id, memberId, input);
  }

  /**
   * Sets a member's permissions within one provider (owner or admin). Scoped by
   * providerId, so another provider's member id is 404; removed members are 404
   * too. Independent of provider status. Takes effect on the worker's next
   * request (permissions are read fresh on every booking/chat access).
   * With `db` (a caller's transaction), every query runs on it.
   */
  async updatePermissionsForProvider(providerId: string, memberId: string, input: PermissionsInput, db: DbOrTx = this.db) {
    const [member] = await db
      .update(teamMembers)
      .set(input)
      .where(and(eq(teamMembers.id, memberId), eq(teamMembers.providerId, providerId), ne(teamMembers.status, 'removed')))
      .returning();
    if (!member) throw new NotFoundException('Team member not found');
    const [{ tasks }] = await db
      .select({ tasks: sql<number>`count(*)::int` })
      .from(bookingAssignments)
      .where(eq(bookingAssignments.teamMemberId, member.id));
    return toMemberView(member, tasks);
  }

  /** The owner's call: resolves their provider (any status), then the provider-scoped rule. */
  async remove(userId: string, memberId: string) {
    const p = await this.providers.requireOwn(userId);
    await this.removeForProvider(p.id, memberId);
  }

  /**
   * Removes a member (active or pending invite) of one provider (owner or
   * admin) and, in the same transaction, unassigns them from that provider's
   * bookings that haven't finished; finished ones keep the assignment for
   * history (a removed member can't read them: access needs `active`).
   * Scoped by providerId (another provider's member id is 404), independent
   * of provider status. With `tx` (a caller's transaction), everything runs on
   * it and no transaction of its own is opened; the caller must pass a real
   * transaction for the two statements to stay atomic.
   */
  async removeForProvider(providerId: string, memberId: string, tx?: DbOrTx) {
    const run = async (db: DbOrTx) => {
      const [member] = await db
        .update(teamMembers)
        .set({ status: 'removed' })
        .where(and(eq(teamMembers.id, memberId), eq(teamMembers.providerId, providerId), ne(teamMembers.status, 'removed')))
        .returning({ id: teamMembers.id });
      if (!member) throw new NotFoundException('Team member not found');
      const open = db
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.providerId, providerId), inArray(bookings.status, OPEN_BOOKING_STATUSES)));
      await db
        .delete(bookingAssignments)
        .where(and(eq(bookingAssignments.teamMemberId, member.id), inArray(bookingAssignments.bookingId, open)));
    };
    if (tx) await run(tx);
    else await this.db.transaction(run);
  }
}

function toMemberView(m: typeof teamMembers.$inferSelect, tasks: number) {
  return {
    id: m.id,
    name: m.name,
    initial: m.name[0] ?? 'ع',
    phoneMasked: maskPhone(m.phone),
    roleTitle: m.roleTitle,
    status: m.status,
    tasksCount: tasks,
    permissions: {
      canViewScheduleAndLocation: m.canViewScheduleAndLocation,
      canUpdateStatus: m.canUpdateStatus,
      canMessageCustomer: m.canMessageCustomer,
      canViewFinancials: m.canViewFinancials,
    },
    invitedAt: m.invitedAt,
    acceptedAt: m.acceptedAt,
  };
}

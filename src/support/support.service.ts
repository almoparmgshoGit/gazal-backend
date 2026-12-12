import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gt, ilike, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { BookingAccessService } from '../bookings/booking-access.service.js';
import { ChatService } from '../chat/chat.service.js';
import { escapeLike } from '../common/text.js';
import type { Database, DbOrTx } from '../db/database.js';
import { adminRoles, bookings, providers, supportMessages, supportTickets, teamMembers, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { SupportMessagePayload, SupportTicketPayload } from '../realtime/realtime.events.js';
import type { Permission } from '../staff/permissions.js';
import type { AdminTicketsQuery, AdminUpdateTicket, CreateTicket, MyTicketsQuery } from './support.schemas.js';

/** Who acts on the staff side: an AuthUser (HTTP) or a socket's user (WebSocket). */
export interface StaffActor {
  id: string;
  name: string;
  staff: { isOwner: boolean; permissions: ReadonlySet<Permission> } | null;
}

export const can = (actor: StaffActor, permission: Permission) => !!actor.staff && (actor.staff.isOwner || actor.staff.permissions.has(permission));

type Ticket = typeof supportTickets.$inferSelect;
type Message = typeof supportMessages.$inferSelect;

/** Open (not closed) tickets one user may have at once. */
const MAX_OPEN_TICKETS = 5;
const PREVIEW_LENGTH = 120;
const firstName = (name: string | null | undefined) => name?.split(' ')[0] ?? null;

const STATUS_NOTES: Record<Ticket['status'], string> = {
  open: 'أُعيد فتح التذكرة',
  answered: 'التذكرة بانتظار ردك',
  closed: 'أُغلقت التذكرة',
};

/**
 * The help desk: one ticket = one conversation between an app user and the
 * support team. Users see only their own tickets (others answer 404); staff
 * see every ticket with `support.view` and write with `support.reply`.
 * Every change is announced on the realtime bus inside its transaction.
 */
@Injectable()
export class SupportService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly access: BookingAccessService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeBus,
    private readonly audit: AuditService,
    private readonly chat: ChatService,
  ) {}

  // ───────────────────────────── App users ─────────────────────────────

  async create(userId: string, input: CreateTicket) {
    await this.assertRole(userId, input.as);
    if (input.bookingId) await this.access.requireParticipant(userId, input.bookingId);

    const [{ open }] = await this.db
      .select({ open: sql<number>`count(*)::int` })
      .from(supportTickets)
      .where(and(eq(supportTickets.userId, userId), ne(supportTickets.status, 'closed')));
    if (open >= MAX_OPEN_TICKETS) throw new ConflictException('Too many open support tickets');

    const ticket = await this.db.transaction(async (tx) => {
      const [t] = await tx
        .insert(supportTickets)
        .values({ userId, role: input.as, subject: input.subject, category: input.category, bookingId: input.bookingId ?? null })
        .returning();
      return this.addMessage(tx, t, { kind: 'user', senderUserId: userId, senderName: null, text: input.text });
    });
    return this.userView(ticket);
  }

  async myTickets(userId: string, { page, limit, status }: MyTicketsQuery) {
    const rows = await this.db
      .select({ t: supportTickets, bookingCode: bookings.code })
      .from(supportTickets)
      .leftJoin(bookings, eq(bookings.id, supportTickets.bookingId))
      .where(and(eq(supportTickets.userId, userId), status ? eq(supportTickets.status, status) : undefined))
      .orderBy(desc(supportTickets.lastMessageAt))
      .limit(limit)
      .offset((page - 1) * limit);
    const [{ unread }] = await this.db
      .select({ unread: sql<number>`count(*)::int` })
      .from(supportTickets)
      .where(and(eq(supportTickets.userId, userId), sql`${supportTickets.lastStaffSeq} > ${supportTickets.userLastReadSeq}`));
    return { page, unread, items: rows.map((r) => this.userView(r.t, r.bookingCode)) };
  }

  async myTicket(userId: string, ticketId: string) {
    const t = await this.requireOwn(userId, ticketId);
    const bookingCode = t.bookingId ? await this.bookingCode(t.bookingId) : null;
    return this.userView(t, bookingCode);
  }

  async myMessages(userId: string, ticketId: string, afterSeq: number, limit: number) {
    const t = await this.requireOwn(userId, ticketId);
    return { status: t.status, items: await this.messages(t.id, afterSeq, limit, { viewerId: userId, staffView: false }) };
  }

  async userSend(userId: string, ticketId: string, text: string) {
    const t = await this.requireOwn(userId, ticketId);
    if (t.status === 'closed') throw new ConflictException('Ticket is closed');
    return this.db.transaction(async (tx) => {
      const updated = await this.addMessage(tx, t, { kind: 'user', senderUserId: userId, senderName: null, text });
      return this.messageView(updated.lastMessage, { viewerId: userId, staffView: false });
    });
  }

  async userRead(userId: string, ticketId: string, seq: number) {
    const [t] = await this.db
      .update(supportTickets)
      .set({ userLastReadSeq: sql`GREATEST(${supportTickets.userLastReadSeq}, LEAST(${seq}, ${supportTickets.lastStaffSeq}))` })
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.userId, userId)))
      .returning({ id: supportTickets.id, seq: supportTickets.userLastReadSeq });
    if (!t) throw new NotFoundException('Ticket not found');
    await this.realtime.publish({ t: 'support.read', ticketId, ownerUserId: userId, side: 'user', seq: t.seq });
  }

  async userClose(userId: string, ticketId: string) {
    await this.requireOwn(userId, ticketId);
    const t = await this.db.transaction(async (tx) => {
      const [closed] = await tx
        .update(supportTickets)
        .set({ status: 'closed', closedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.userId, userId), ne(supportTickets.status, 'closed')))
        .returning();
      if (!closed) return null; // already closed: nothing to do
      return this.addMessage(tx, closed, { kind: 'system', senderUserId: null, senderName: null, text: 'أغلق صاحب الطلب التذكرة' }, { by: 'user' });
    });
    return t ? this.userView(t) : this.myTicket(userId, ticketId);
  }

  async userTyping(userId: string, ticketId: string) {
    const t = await this.requireOwn(userId, ticketId);
    if (t.status === 'closed') return;
    await this.realtime.publish({ t: 'support.typing', ticketId, ownerUserId: userId, side: 'user', userId, name: null });
  }

  // ───────────────────────────── Staff ─────────────────────────────

  async adminList(actor: StaffActor, q: AdminTicketsQuery) {
    const where: (SQL | undefined)[] = [
      q.status ? eq(supportTickets.status, q.status) : undefined,
      q.category ? eq(supportTickets.category, q.category) : undefined,
      q.scope === 'mine' ? eq(supportTickets.assignedToUserId, actor.id) : undefined,
      q.scope === 'unassigned' ? sql`${supportTickets.assignedToUserId} IS NULL` : undefined,
    ];
    if (q.q) {
      const num = /^#?(\d{1,9})$/.exec(q.q);
      const like = `%${escapeLike(q.q)}%`;
      where.push(
        num
          ? eq(supportTickets.number, Number(num[1]))
          : or(ilike(supportTickets.subject, like), ilike(users.name, like), ilike(users.phone, like)),
      );
    }
    const assignee = alias(users, 'assignee');
    const rows = await this.db
      .select({ t: supportTickets, userName: users.name, userPhone: users.phone, assigneeName: assignee.name, bookingCode: bookings.code })
      .from(supportTickets)
      .innerJoin(users, eq(users.id, supportTickets.userId))
      .leftJoin(assignee, eq(assignee.id, supportTickets.assignedToUserId))
      .leftJoin(bookings, eq(bookings.id, supportTickets.bookingId))
      .where(and(...where))
      .orderBy(
        // Waiting for support first, then by latest activity.
        sql`CASE ${supportTickets.status} WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END`,
        desc(supportTickets.lastMessageAt),
      )
      .limit(q.limit)
      .offset((q.page - 1) * q.limit);
    const showPhone = can(actor, 'customers.view');
    return {
      page: q.page,
      items: rows.map((r) => this.staffView(r.t, { name: r.userName, phone: showPhone ? r.userPhone : null }, r.assigneeName, r.bookingCode)),
    };
  }

  /** Counts for the dashboard's sidebar badge and inbox tabs. */
  async adminSummary(actorId: string) {
    const [row] = await this.db
      .select({
        open: sql<number>`count(*) FILTER (WHERE ${supportTickets.status} = 'open')::int`,
        answered: sql<number>`count(*) FILTER (WHERE ${supportTickets.status} = 'answered')::int`,
        unassigned: sql<number>`count(*) FILTER (WHERE ${supportTickets.status} <> 'closed' AND ${supportTickets.assignedToUserId} IS NULL)::int`,
        mine: sql<number>`count(*) FILTER (WHERE ${supportTickets.status} <> 'closed' AND ${supportTickets.assignedToUserId} = ${actorId})::int`,
        unread: sql<number>`count(*) FILTER (WHERE ${supportTickets.status} <> 'closed' AND ${supportTickets.lastUserSeq} > ${supportTickets.staffLastReadSeq})::int`,
      })
      .from(supportTickets);
    return row;
  }

  async adminTicket(actor: StaffActor, ticketId: string) {
    const assignee = alias(users, 'assignee');
    const [r] = await this.db
      .select({ t: supportTickets, userName: users.name, userPhone: users.phone, assigneeName: assignee.name, bookingCode: bookings.code })
      .from(supportTickets)
      .innerJoin(users, eq(users.id, supportTickets.userId))
      .leftJoin(assignee, eq(assignee.id, supportTickets.assignedToUserId))
      .leftJoin(bookings, eq(bookings.id, supportTickets.bookingId))
      .where(eq(supportTickets.id, ticketId))
      .limit(1);
    if (!r) throw new NotFoundException('Ticket not found');
    return this.staffView(r.t, { name: r.userName, phone: can(actor, 'customers.view') ? r.userPhone : null }, r.assigneeName, r.bookingCode);
  }

  async adminMessages(actor: StaffActor, ticketId: string, afterSeq: number, limit: number) {
    const t = await this.requireTicket(ticketId);
    return { status: t.status, items: await this.messages(t.id, afterSeq, limit, { viewerId: actor.id, staffView: true }) };
  }

  /**
   * Contract clause 11: staff may read a booking's customer↔provider chat only
   * through a complaint, i.e. a ticket linked to that booking. Read-only:
   * nothing is marked read and participants get no realtime events. Every
   * view (each page) is audited before the messages are loaded.
   */
  async adminBookingMessages(actor: StaffActor, ticketId: string, afterSeq: number, limit: number, ip?: string) {
    if (!can(actor, 'support.view')) throw new ForbiddenException();
    const t = await this.requireTicket(ticketId);
    if (!t.bookingId) throw new BadRequestException('This ticket is not linked to a booking');
    await this.audit.record({
      actorUserId: actor.id,
      action: 'admin.booking_chat_viewed',
      entityType: 'support_ticket',
      entityId: t.id,
      metadata: { bookingId: t.bookingId, ticketNumber: t.number, afterSeq, limit },
      ip: ip ?? null,
    });
    return this.chat.staffList(t.bookingId, afterSeq, limit);
  }

  /** A staff reply: the ticket becomes "answered", is taken by the replier if nobody had it, and the user is notified. */
  async staffSend(actor: StaffActor, ticketId: string, text: string) {
    if (!can(actor, 'support.reply')) throw new ForbiddenException();
    const t = await this.requireTicket(ticketId);
    return this.db.transaction(async (tx) => {
      const updated = await this.addMessage(tx, t, { kind: 'staff', senderUserId: actor.id, senderName: firstName(actor.name), text });
      await this.notifications.notify(
        {
          userId: t.userId,
          role: t.role,
          kind: 'support_reply',
          title: `رد من الدعم الفني — #${t.number}`,
          body: text.slice(0, 80),
        },
        tx,
      );
      return this.messageView(updated.lastMessage, { viewerId: actor.id, staffView: true });
    });
  }

  async staffRead(ticketId: string, seq: number) {
    const [t] = await this.db
      .update(supportTickets)
      .set({ staffLastReadSeq: sql`GREATEST(${supportTickets.staffLastReadSeq}, LEAST(${seq}, ${supportTickets.lastUserSeq}))` })
      .where(eq(supportTickets.id, ticketId))
      .returning({ userId: supportTickets.userId, seq: supportTickets.staffLastReadSeq });
    if (!t) throw new NotFoundException('Ticket not found');
    await this.realtime.publish({ t: 'support.read', ticketId, ownerUserId: t.userId, side: 'staff', seq: t.seq });
  }

  async staffUpdate(actor: StaffActor, ticketId: string, patch: AdminUpdateTicket, ip?: string) {
    if (!can(actor, 'support.reply')) throw new ForbiddenException();
    if (patch.assigneeId && patch.assigneeId !== actor.id) {
      if (!can(actor, 'support.manage')) throw new ForbiddenException('Assigning tickets to others needs support.manage');
      await this.requireSupportAgent(patch.assigneeId);
    }
    const before = await this.requireTicket(ticketId);
    await this.db.transaction(async (tx) => {
      const set: Partial<typeof supportTickets.$inferInsert> = { updatedAt: new Date() };
      if (patch.assigneeId !== undefined) set.assignedToUserId = patch.assigneeId;
      if (patch.status !== undefined && patch.status !== before.status) {
        set.status = patch.status;
        set.closedAt = patch.status === 'closed' ? new Date() : null;
      }
      const [t] = await tx.update(supportTickets).set(set).where(eq(supportTickets.id, ticketId)).returning();
      if (set.status) {
        await this.addMessage(tx, t, { kind: 'system', senderUserId: null, senderName: null, text: STATUS_NOTES[set.status] });
      } else {
        await this.realtime.publish({ t: 'support.ticket', ticket: ticketPayload(t) }, tx);
      }
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.support_ticket_update',
          entityType: 'support_ticket',
          entityId: ticketId,
          metadata: { from: { status: before.status, assigneeId: before.assignedToUserId }, to: patch },
          ip,
        },
        tx,
      );
    });
    return this.adminTicket(actor, ticketId);
  }

  async staffTyping(actor: StaffActor, ticketId: string) {
    if (!can(actor, 'support.reply')) return;
    const t = await this.requireTicket(ticketId);
    if (t.status === 'closed') return;
    await this.realtime.publish({ t: 'support.typing', ticketId, ownerUserId: t.userId, side: 'staff', userId: actor.id, name: firstName(actor.name) });
  }

  /** Staff a ticket can be assigned to: the owner role, or a role that may reply. */
  async assignees() {
    const rows = await this.db
      .select({ id: users.id, name: users.name, roleName: adminRoles.name })
      .from(users)
      .innerJoin(adminRoles, eq(adminRoles.id, users.adminRoleId))
      .where(
        and(
          eq(users.isAdmin, true),
          eq(users.status, 'active'),
          or(eq(adminRoles.isOwner, true), sql`'support.reply' = ANY(${adminRoles.permissions})`),
        ),
      )
      .orderBy(asc(users.name));
    return { items: rows };
  }

  // ───────────────────────────── Internals ─────────────────────────────

  /**
   * Appends a message, moves the ticket's counters and status, and announces
   * both. Users writing reopen a ticket for support (`open`); staff writing
   * hand it back to the user (`answered`). System notes leave the status alone.
   */
  private async addMessage(
    tx: DbOrTx,
    ticket: Ticket,
    m: { kind: 'user' | 'staff' | 'system'; senderUserId: string | null; senderName: string | null; text: string },
    /** For system notes: whose action it records. A staff action is news for the user (unread); the user's own isn't. */
    { by = 'staff' }: { by?: 'user' | 'staff' } = {},
  ): Promise<Ticket & { lastMessage: Message & { senderName: string | null } }> {
    const [msg] = await tx
      .insert(supportMessages)
      .values({ ticketId: ticket.id, senderUserId: m.senderUserId, senderKind: m.kind, body: m.text })
      .returning();
    const now = new Date();
    const set: Partial<typeof supportTickets.$inferInsert> = {
      lastMessageAt: now,
      lastMessagePreview: m.text.slice(0, PREVIEW_LENGTH),
      updatedAt: now,
    };
    if (m.kind === 'user') Object.assign(set, { lastUserSeq: msg.seq, userLastReadSeq: msg.seq, status: 'open', closedAt: null });
    if (m.kind === 'staff') {
      Object.assign(set, { lastStaffSeq: msg.seq, staffLastReadSeq: msg.seq, status: 'answered', closedAt: null });
      if (!ticket.assignedToUserId) set.assignedToUserId = m.senderUserId;
    }
    if (m.kind === 'system' && by === 'staff') Object.assign(set, { lastStaffSeq: msg.seq, staffLastReadSeq: msg.seq });
    const [t] = await tx.update(supportTickets).set(set).where(eq(supportTickets.id, ticket.id)).returning();

    await this.realtime.publish(
      { t: 'support.message', ticketId: t.id, ownerUserId: t.userId, message: messagePayload(msg, m.senderName) },
      tx,
    );
    await this.realtime.publish({ t: 'support.ticket', ticket: ticketPayload(t) }, tx);
    return { ...t, lastMessage: { ...msg, senderName: m.senderName } };
  }

  private async messages(ticketId: string, afterSeq: number, limit: number, viewer: { viewerId: string; staffView: boolean }) {
    const rows = await this.db
      .select({ m: supportMessages, senderName: users.name })
      .from(supportMessages)
      .leftJoin(users, eq(users.id, supportMessages.senderUserId))
      .where(and(eq(supportMessages.ticketId, ticketId), gt(supportMessages.seq, afterSeq)))
      .orderBy(asc(supportMessages.seq))
      .limit(limit);
    return rows.map(({ m, senderName }) => this.messageView({ ...m, senderName }, viewer));
  }

  private messageView(m: Message & { senderName: string | null }, { viewerId, staffView }: { viewerId: string; staffView: boolean }) {
    return {
      id: m.id,
      seq: m.seq,
      senderKind: m.senderKind,
      // Users see staff by first name; staff see the user's full name.
      senderName: m.senderKind === 'system' ? null : staffView ? m.senderName : m.senderKind === 'staff' ? firstName(m.senderName) : null,
      mine: m.senderUserId === viewerId,
      text: m.body,
      createdAt: m.createdAt,
    };
  }

  private userView(t: Ticket, bookingCode: string | null = null) {
    return {
      id: t.id,
      number: t.number,
      subject: t.subject,
      category: t.category,
      role: t.role,
      status: t.status,
      bookingId: t.bookingId,
      bookingCode,
      lastMessageAt: t.lastMessageAt,
      lastMessagePreview: t.lastMessagePreview,
      unread: t.lastStaffSeq > t.userLastReadSeq,
      /** Support has read the user's messages up to this seq ("seen"). */
      staffLastReadSeq: t.staffLastReadSeq,
      createdAt: t.createdAt,
      closedAt: t.closedAt,
    };
  }

  private staffView(t: Ticket, user: { name: string; phone: string | null }, assigneeName: string | null, bookingCode: string | null) {
    return {
      id: t.id,
      number: t.number,
      subject: t.subject,
      category: t.category,
      role: t.role,
      status: t.status,
      user: { id: t.userId, name: user.name, phone: user.phone },
      assignee: t.assignedToUserId ? { id: t.assignedToUserId, name: assigneeName } : null,
      bookingId: t.bookingId,
      bookingCode,
      lastMessageAt: t.lastMessageAt,
      lastMessagePreview: t.lastMessagePreview,
      unread: t.lastUserSeq > t.staffLastReadSeq,
      userLastReadSeq: t.userLastReadSeq,
      createdAt: t.createdAt,
      closedAt: t.closedAt,
    };
  }

  private async requireOwn(userId: string, ticketId: string) {
    const [t] = await this.db
      .select()
      .from(supportTickets)
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.userId, userId)))
      .limit(1);
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  private async requireTicket(ticketId: string) {
    const [t] = await this.db.select().from(supportTickets).where(eq(supportTickets.id, ticketId)).limit(1);
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  private async bookingCode(bookingId: string) {
    const [b] = await this.db.select({ code: bookings.code }).from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    return b?.code ?? null;
  }

  /** "As a provider" needs a provider profile; "as a worker" an active team membership. */
  private async assertRole(userId: string, role: CreateTicket['as']) {
    if (role === 'customer') return;
    const [row] =
      role === 'provider'
        ? await this.db.select({ id: providers.id }).from(providers).where(eq(providers.ownerUserId, userId)).limit(1)
        : await this.db
            .select({ id: teamMembers.id })
            .from(teamMembers)
            .where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, 'active')))
            .limit(1);
    if (!row) throw new BadRequestException([`as: you are not a ${role}`]);
  }

  private async requireSupportAgent(userId: string) {
    const { items } = await this.assignees();
    if (!items.some((s) => s.id === userId)) throw new BadRequestException(['assigneeId: not a support agent']);
  }
}

function ticketPayload(t: Ticket): SupportTicketPayload {
  return {
    id: t.id,
    number: t.number,
    userId: t.userId,
    role: t.role,
    subject: t.subject,
    category: t.category,
    status: t.status,
    assignedToUserId: t.assignedToUserId,
    lastMessageAt: t.lastMessageAt.toISOString(),
    lastMessagePreview: t.lastMessagePreview,
  };
}

function messagePayload(m: Message, senderName: string | null): SupportMessagePayload {
  return {
    id: m.id,
    seq: m.seq,
    senderKind: m.senderKind,
    senderName,
    senderUserId: m.senderUserId,
    text: m.body,
    createdAt: m.createdAt.toISOString(),
  };
}

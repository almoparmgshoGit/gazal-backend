import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { longTextField } from '../common/text.js';
import { BookingAccessService, type BookingParticipant } from '../bookings/booking-access.service.js';
import { CHAT_OPEN_STATUSES } from '../bookings/booking-state.js';
import type { Database } from '../db/database.js';
import { bookingAssignments, bookings, messageReads, messages, providers, teamMembers, users } from '../db/schema.js';
import { FilesService } from '../files/files.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { ChatMessagePayload } from '../realtime/realtime.events.js';
import { maskPhoneNumbers } from './phone-mask.js';

export const sendMessageSchema = z
  .strictObject({
    text: longTextField(1, 2000).optional(),
    fileId: z.uuid().optional(),
  })
  .refine((v) => !!v.text !== !!v.fileId, 'send either text or a file');
export type SendMessage = z.infer<typeof sendMessageSchema>;

export const listMessagesQuery = z.strictObject({
  afterSeq: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

@Injectable()
export class ChatService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly access: BookingAccessService,
    private readonly files: FilesService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeBus,
  ) {}

  async list(userId: string, bookingId: string, afterSeq: number, limit: number) {
    const p = await this.access.requireParticipant(userId, bookingId);
    this.assertCanChat(p);
    const rows = await this.db
      .select({ m: messages, senderName: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.senderUserId))
      .where(and(eq(messages.bookingId, bookingId), gt(messages.seq, afterSeq)))
      .orderBy(asc(messages.seq))
      .limit(limit);
    // How far the other side has read: own messages up to this seq show as "seen".
    const [{ othersReadSeq }] = await this.db
      .select({ othersReadSeq: sql<number>`coalesce(max(${messageReads.lastReadSeq}), 0)::int` })
      .from(messageReads)
      .where(and(eq(messageReads.bookingId, bookingId), ne(messageReads.userId, userId)));
    return {
      chatOpen: CHAT_OPEN_STATUSES.includes(p.booking.status),
      othersReadSeq,
      items: rows.map(({ m, senderName }) => ({
        id: m.id,
        seq: m.seq,
        senderRole: m.senderRole,
        senderName: senderName?.split(' ')[0] ?? null,
        mine: m.senderUserId === userId,
        type: m.type,
        text: m.body,
        fileId: m.fileId,
        createdAt: m.createdAt,
      })),
    };
  }

  /**
   * Staff read-only view of a booking's chat (contract clause 11: only through
   * a complaint — the caller checks that, see SupportService.adminBookingMessages).
   * Never marks anything read and never publishes realtime events. Bodies are
   * returned as stored, i.e. already phone-masked at send time.
   */
  async staffList(bookingId: string, afterSeq: number, limit: number) {
    const [booking] = await this.db
      .select({ code: bookings.code, status: bookings.status })
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!booking) throw new NotFoundException('Booking not found');
    const rows = await this.db
      .select({ m: messages, senderName: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.senderUserId))
      .where(and(eq(messages.bookingId, bookingId), gt(messages.seq, afterSeq)))
      .orderBy(asc(messages.seq))
      .limit(limit);
    return {
      bookingId,
      bookingCode: booking.code,
      chatOpen: CHAT_OPEN_STATUSES.includes(booking.status),
      items: rows.map(({ m, senderName }) => ({
        id: m.id,
        seq: m.seq,
        senderRole: m.senderRole,
        senderName: senderName ?? null,
        type: m.type,
        text: m.body,
        fileId: m.fileId,
        createdAt: m.createdAt,
      })),
    };
  }

  async send(userId: string, bookingId: string, input: SendMessage) {
    const p = await this.access.requireParticipant(userId, bookingId);
    this.assertCanChat(p);
    if (!CHAT_OPEN_STATUSES.includes(p.booking.status)) {
      throw new ConflictException('Chat opens when the provider accepts and closes after the event');
    }

    let type: 'text' | 'masked_phone' | 'pdf' | 'image' | 'voice' = 'text';
    let body = '';
    if (input.text) {
      const { text, masked } = maskPhoneNumbers(input.text);
      body = text;
      type = masked ? 'masked_phone' : 'text';
    } else if (input.fileId) {
      const file = await this.files.requireOwned(userId, input.fileId, 'chat_attachment', bookingId);
      type = file.mimeType === 'application/pdf' ? 'pdf' : file.mimeType.startsWith('image/') ? 'image' : 'voice';
      body = type === 'pdf' ? 'ملف PDF' : type === 'image' ? 'صورة' : 'رسالة صوتية';
    }

    const [msg] = await this.db
      .insert(messages)
      .values({ bookingId, senderUserId: userId, senderRole: p.role, type, body, fileId: input.fileId ?? null })
      .returning();

    // Live: every open chat screen of this booking (both sides, and the sender's other devices).
    const [sender] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
    const live: ChatMessagePayload = {
      id: msg.id,
      seq: msg.seq,
      senderUserId: userId,
      senderRole: msg.senderRole,
      senderName: sender?.name.split(' ')[0] ?? null,
      type: msg.type,
      text: msg.body,
      fileId: msg.fileId,
      createdAt: msg.createdAt.toISOString(),
    };
    await this.realtime.publish({ t: 'chat.message', bookingId, message: live });

    // Notify the other side (customer ↔ provider owner).
    const recipient = await this.counterpart(p);
    if (recipient) {
      await this.notifications.notify({
        userId: recipient.userId,
        role: recipient.role,
        kind: 'chat_message',
        title: 'رسالة جديدة',
        body: type === 'text' || type === 'masked_phone' ? body.slice(0, 80) : body,
        bookingId,
      });
    }
    return {
      id: msg.id,
      seq: msg.seq,
      senderRole: msg.senderRole,
      senderName: live.senderName,
      mine: true,
      type: msg.type,
      text: msg.body,
      fileId: msg.fileId,
      createdAt: msg.createdAt,
      ...(type === 'masked_phone' && { notice: 'حُجب رقم — التواصل داخل التطبيق فقط' }),
    };
  }

  async markRead(userId: string, bookingId: string, seq: number) {
    this.assertCanChat(await this.access.requireParticipant(userId, bookingId));
    await this.db
      .insert(messageReads)
      .values({ bookingId, userId, lastReadSeq: seq })
      .onConflictDoUpdate({
        target: [messageReads.bookingId, messageReads.userId],
        set: { lastReadSeq: sql`GREATEST(${messageReads.lastReadSeq}, ${seq})` },
      });
    await this.realtime.publish({ t: 'chat.read', bookingId, userId, seq });
  }

  /** "Typing…" for the other side. Only while the chat is open; never stored. */
  async typing(userId: string, bookingId: string) {
    const p = await this.access.requireParticipant(userId, bookingId);
    this.assertCanChat(p);
    if (!CHAT_OPEN_STATUSES.includes(p.booking.status)) return;
    const [me] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
    await this.realtime.publish({ t: 'chat.typing', bookingId, userId, role: p.role, name: me?.name.split(' ')[0] ?? null });
  }

  /** The caller's conversations (one per booking), newest activity first, scoped by their relation to each booking. */
  async conversations(userId: string) {
    const ownProviders = this.db.select({ id: providers.id }).from(providers).where(eq(providers.ownerUserId, userId));
    const assigned = this.db
      .select({ id: bookingAssignments.bookingId })
      .from(bookingAssignments)
      .innerJoin(teamMembers, eq(teamMembers.id, bookingAssignments.teamMemberId))
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, 'active'), eq(teamMembers.canMessageCustomer, true)));

    const lastSeq = sql<number>`(SELECT max(${messages.seq}) FROM ${messages} WHERE ${messages.bookingId} = ${bookings.id})`;
    const rows = await this.db
      .select({
        bookingId: bookings.id,
        code: bookings.code,
        status: bookings.status,
        customerId: bookings.customerId,
        providerName: providers.displayName,
        customerName: users.name,
        lastSeq,
        lastText: sql<string | null>`(SELECT ${messages.body} FROM ${messages} WHERE ${messages.bookingId} = ${bookings.id} ORDER BY ${messages.seq} DESC LIMIT 1)`,
        lastAt: sql<Date | null>`(SELECT max(${messages.createdAt}) FROM ${messages} WHERE ${messages.bookingId} = ${bookings.id})`,
        readSeq: sql<number>`coalesce((SELECT ${messageReads.lastReadSeq} FROM ${messageReads} WHERE ${messageReads.bookingId} = ${bookings.id} AND ${messageReads.userId} = ${userId}), 0)`,
      })
      .from(bookings)
      .innerJoin(providers, eq(providers.id, bookings.providerId))
      .innerJoin(users, eq(users.id, bookings.customerId))
      .where(
        and(
          or(eq(bookings.customerId, userId), inArray(bookings.providerId, ownProviders), inArray(bookings.id, assigned)),
          or(inArray(bookings.status, CHAT_OPEN_STATUSES), sql`${lastSeq} IS NOT NULL`),
        ),
      )
      .orderBy(desc(sql`coalesce(${sql`(SELECT max(${messages.createdAt}) FROM ${messages} WHERE ${messages.bookingId} = ${bookings.id})`}, ${bookings.updatedAt})`))
      .limit(50);

    return rows.map((r) => {
      const asCustomer = r.customerId === userId;
      return {
        bookingId: r.bookingId,
        code: r.code,
        status: r.status,
        title: asCustomer ? r.providerName : r.customerName.split(' ')[0],
        lastText: r.lastText,
        lastAt: r.lastAt,
        unread: Math.max(0, (r.lastSeq ?? 0) - r.readSeq) > 0,
        chatOpen: CHAT_OPEN_STATUSES.includes(r.status),
      };
    });
  }

  private assertCanChat(p: BookingParticipant) {
    if (p.role === 'worker' && !p.member.canMessageCustomer) {
      throw new ForbiddenException('You are not allowed to message the customer');
    }
  }

  private async counterpart(p: BookingParticipant): Promise<{ userId: string; role: 'customer' | 'provider' } | null> {
    if (p.role !== 'customer') return { userId: p.booking.customerId, role: 'customer' };
    const [prov] = await this.db.select({ ownerUserId: providers.ownerUserId }).from(providers).where(eq(providers.id, p.booking.providerId)).limit(1);
    return prov ? { userId: prov.ownerUserId, role: 'provider' } : null;
  }
}


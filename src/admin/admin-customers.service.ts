import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import { type Database, isUniqueViolation } from '../db/database.js';
import {
  auditLogs,
  bookings,
  couponGrants,
  discountCodes,
  discountRedemptions,
  notifications,
  providers,
  reviews,
  users,
} from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import type { CustomerEditInput } from './admin-customers.schemas.js';

type Actor = { id: string; ip: string };

const NOTE_ACTION = 'admin.customer_note';
const MESSAGE_KIND = 'admin_message';
const PAID = sql`${bookings.status} IN ('paid', 'onTheWay', 'arrived', 'inProgress', 'completed')`;

/**
 * One customer for the dashboard: profile, history (bookings, reviews,
 * coupons, messages, account activity), internal staff notes, messages sent to
 * the customer's app, and profile edits. Notes live in audit_logs (like
 * provider notes), so they are append-only and carry their author.
 */
@Injectable()
export class AdminCustomersService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly config: PlatformConfigService,
  ) {}

  /** A non-staff account (staff are managed on the staff page). */
  private async target(userId: string) {
    const [u] = await this.db.select().from(users).where(and(eq(users.id, userId), eq(users.isAdmin, false))).limit(1);
    if (!u) throw new NotFoundException('Customer not found');
    return u;
  }

  async detail(userId: string) {
    const u = await this.target(userId);
    const [
      [stats],
      bookingRows,
      reviewRows,
      grantRows,
      redemptionRows,
      messageRows,
      activityRows,
      [ownProvider],
      cfg,
    ] = await Promise.all([
      this.db
        .select({
          total: sql<number>`count(*)::int`,
          paid: sql<number>`count(*) FILTER (WHERE ${PAID})::int`,
          completed: sql<number>`count(*) FILTER (WHERE ${bookings.status} = 'completed')::int`,
          cancelled: sql<number>`count(*) FILTER (WHERE ${bookings.status} IN ('cancelled', 'rejected', 'expired'))::int`,
          spent: sql<number>`coalesce(sum(${bookings.totalAmount}) FILTER (WHERE ${PAID}), 0)::int`,
          lastBookingAt: sql<Date | null>`max(${bookings.createdAt})`,
        })
        .from(bookings)
        .where(eq(bookings.customerId, userId)),
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          status: bookings.status,
          eventDate: bookings.eventDate,
          totalAmount: bookings.totalAmount,
          discountCode: bookings.discountCode,
          createdAt: bookings.createdAt,
          providerId: providers.id,
          providerName: providers.displayName,
          providerCategory: providers.category,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .where(eq(bookings.customerId, userId))
        .orderBy(desc(bookings.createdAt))
        .limit(100),
      this.db
        .select({
          id: reviews.id,
          rating: reviews.rating,
          comment: reviews.comment,
          hidden: sql<boolean>`${reviews.hiddenAt} IS NOT NULL`,
          createdAt: reviews.createdAt,
          providerName: providers.displayName,
          bookingCode: bookings.code,
        })
        .from(reviews)
        .innerJoin(providers, eq(providers.id, reviews.providerId))
        .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
        .where(eq(reviews.customerId, userId))
        .orderBy(desc(reviews.createdAt))
        .limit(50),
      this.db
        .select({ code: couponGrants.code, note: couponGrants.note, createdAt: couponGrants.createdAt, grantedByName: users.name })
        .from(couponGrants)
        .leftJoin(users, eq(users.id, couponGrants.grantedBy))
        .where(eq(couponGrants.userId, userId))
        .orderBy(desc(couponGrants.createdAt))
        .limit(50),
      this.db
        .select({ code: discountRedemptions.code, createdAt: discountRedemptions.createdAt, bookingCode: bookings.code })
        .from(discountRedemptions)
        .leftJoin(bookings, eq(bookings.id, discountRedemptions.bookingId))
        .where(eq(discountRedemptions.userId, userId))
        .orderBy(desc(discountRedemptions.createdAt))
        .limit(50),
      this.db
        .select({ id: notifications.id, title: notifications.title, body: notifications.body, readAt: notifications.readAt, createdAt: notifications.createdAt })
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.kind, MESSAGE_KIND)))
        .orderBy(desc(notifications.createdAt))
        .limit(50),
      // What happened to the account (by staff) and what the customer did, newest first.
      this.db
        .select({
          id: auditLogs.id,
          action: auditLogs.action,
          metadata: auditLogs.metadata,
          createdAt: auditLogs.createdAt,
          actorUserId: auditLogs.actorUserId,
          actorName: users.name,
        })
        .from(auditLogs)
        .leftJoin(users, eq(users.id, auditLogs.actorUserId))
        .where(or(and(eq(auditLogs.entityType, 'user'), eq(auditLogs.entityId, userId)), eq(auditLogs.actorUserId, userId)))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(150),
      this.db
        .select({ id: providers.id, displayName: providers.displayName, status: providers.status, category: providers.category })
        .from(providers)
        .where(eq(providers.ownerUserId, userId))
        .limit(1),
      this.config.get(),
    ]);

    const usedCodes = new Set(redemptionRows.map((r) => r.code));
    const grantCodes = grantRows.map((g) => g.code);
    const codeInfo = grantCodes.length
      ? await this.db
          .select({ code: discountCodes.code, isActive: discountCodes.isActive, validTo: discountCodes.validTo })
          .from(discountCodes)
          .where(inArray(discountCodes.code, grantCodes))
      : [];
    const infoByCode = new Map(codeInfo.map((c) => [c.code, c]));

    return {
      profile: {
        id: u.id,
        name: u.name,
        fullName: u.fullName,
        username: u.username,
        phone: u.phone,
        email: u.email,
        city: u.city,
        district: u.district,
        status: u.customerPausedAt ? ('paused' as const) : u.status === 'suspended' ? ('suspended' as const) : ('active' as const),
        expiredPayments: u.expiredPaymentCount,
        createdAt: u.createdAt,
        lastSeenAt: u.lastSeenAt,
        hasPassword: u.passwordHash !== null,
      },
      maxCustomerExpiredPayments: cfg.maxCustomerExpiredPayments,
      stats: {
        bookings: stats.total,
        paid: stats.paid,
        completed: stats.completed,
        cancelled: stats.cancelled,
        spent: toSar(stats.spent),
        reviews: reviewRows.length,
        lastBookingAt: stats.lastBookingAt,
      },
      provider: ownProvider ?? null,
      bookings: bookingRows.map((b) => ({ ...b, totalAmount: toSar(b.totalAmount) })),
      reviews: reviewRows,
      coupons: grantRows.map((g) => {
        const info = infoByCode.get(g.code);
        return {
          code: g.code,
          note: g.note,
          grantedAt: g.createdAt,
          grantedByName: g.grantedByName,
          used: usedCodes.has(g.code),
          active: info ? info.isActive && (!info.validTo || info.validTo > new Date()) : false,
        };
      }),
      redemptions: redemptionRows,
      messages: messageRows.map((m) => ({ id: m.id, title: m.title, body: m.body, read: m.readAt !== null, createdAt: m.createdAt })),
      notes: activityRows
        .filter((a) => a.action === NOTE_ACTION)
        .map((a) => ({ id: a.id, text: typeof a.metadata.text === 'string' ? a.metadata.text : '', authorName: a.actorName, createdAt: a.createdAt })),
      activity: activityRows
        .filter((a) => a.action !== NOTE_ACTION)
        .map((a) => ({
          id: a.id,
          action: a.action,
          byStaff: a.actorUserId !== null && a.actorUserId !== userId,
          actorName: a.actorUserId === userId ? null : a.actorName,
          metadata: a.metadata,
          createdAt: a.createdAt,
        })),
    };
  }

  /** Staff edit of the customer's profile. Phone and email must stay unique. */
  async update(actor: Actor, userId: string, input: CustomerEditInput) {
    const u = await this.target(userId);
    const changes: Partial<typeof users.$inferInsert> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const key of ['name', 'fullName', 'email', 'phone', 'city', 'district'] as const) {
      const next = input[key];
      if (next === undefined || next === u[key]) continue;
      (changes as Record<string, unknown>)[key] = next;
      before[key] = u[key];
      after[key] = next;
    }
    if (Object.keys(changes).length === 0) return { ok: true, changed: [] as string[] };
    try {
      await this.db.transaction(async (tx) => {
        await tx.update(users).set(changes).where(eq(users.id, userId));
        await this.audit.record(
          { actorUserId: actor.id, action: 'admin.customer_updated', entityType: 'user', entityId: userId, metadata: { before, after }, ip: actor.ip },
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'users_phone_uq')) throw new ConflictException({ message: 'This phone belongs to another account', code: 'phone_taken' });
      if (isUniqueViolation(error, 'users_email_uq')) throw new ConflictException({ message: 'This email belongs to another account', code: 'email_taken' });
      throw error;
    }
    return { ok: true, changed: Object.keys(changes) };
  }

  async addNote(actor: Actor, userId: string, text: string) {
    await this.target(userId);
    await this.audit.record({ actorUserId: actor.id, action: NOTE_ACTION, entityType: 'user', entityId: userId, metadata: { text }, ip: actor.ip }, this.db);
    return { ok: true };
  }

  /** An in-app notification (and push) to the customer, from the platform. */
  async sendMessage(actor: Actor, userId: string, title: string, body: string) {
    const u = await this.target(userId);
    if (u.status !== 'active') throw new ConflictException('The account is suspended');
    await this.db.transaction(async (tx) => {
      await this.notifications.notify({ userId, role: 'customer', kind: MESSAGE_KIND, title, body }, tx);
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.customer_message', entityType: 'user', entityId: userId, metadata: { title, body }, ip: actor.ip },
        tx,
      );
    });
    return { ok: true };
  }
}

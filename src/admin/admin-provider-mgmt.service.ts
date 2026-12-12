import { randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { type AuthUser, hasPermission } from '../auth/auth-user.js';
import { toSar } from '../common/money.js';
import { type Database, type DbOrTx, isUniqueViolation, pgConstraint } from '../db/database.js';
import { auditLogs, bookings, payouts, providerLedger, providers, reviews, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { ProvidersService } from '../providers/providers.service.js';
import { TeamService } from '../providers/team.service.js';
import type { PageQuery } from '../common/schemas.js';
import {
  changedFields,
  type AdminAddOnsInput,
  type AdminCreateProviderInput,
  type AdminBusyDateInput,
  type AdminInviteWorkerInput,
  type AdminPackagesInput,
  type AdminProfileInput,
  type AdminScheduleInput,
  type AdminStaffPricingInput,
  type AdminTeamPermissionsInput,
  type ProfileField,
  type ProviderBookingsQuery,
} from './admin-provider-mgmt.schemas.js';
import { CategoriesService } from '../categories/categories.service.js';

export type Actor = { id: string; ip?: string };
type Target = { id: string; ownerUserId: string };

export const NOTE_ACTION = 'admin.provider_note';
const NOTIFY_TITLE = 'تحديث من إدارة جزل';
/** Statuses in which the provider side may edit its profile (mirrors ProvidersService.updateProfile). */
const EDITABLE_STATUSES = ['approved', 'paused', 'pending'] as const;

const firstName = (name: string | null) => (name ?? '').split(' ')[0] ?? '';

/**
 * Admin edits of a provider's offer, profile and calendar, plus per-provider
 * reads for the dashboard. Writes go through ProvidersService with the
 * provider's owner id (same rules as the provider app); this class adds the
 * audit trail and the owner's notification. Every query is scoped by the
 * provider id from the path. No bank/identity data is read or returned here.
 */
@Injectable()
export class AdminProviderMgmtService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly providers: ProvidersService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly team: TeamService,
    private readonly categories: CategoriesService,
  ) {}

  /** The provider by id (404 when missing), only the columns needed to act for it. */
  private async target(providerId: string, db: DbOrTx = this.db): Promise<Target> {
    const [p] = await db
      .select({ id: providers.id, ownerUserId: providers.ownerUserId })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');
    return p;
  }

  /** One audit row + the owner's in-app notification, atomically (in `tx` when given). */
  private async trail(actor: Actor, p: Target, action: string, fields: string[], reason: string, body: string, tx?: DbOrTx, extra: Record<string, unknown> = {}) {
    const write = async (db: DbOrTx) => {
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: `admin.provider_${action}`,
          entityType: 'provider',
          entityId: p.id,
          metadata: { ...extra, fields, reason },
          ip: actor.ip,
        },
        db,
      );
      await this.notifications.notify(
        { userId: p.ownerUserId, role: 'provider', kind: 'admin_provider_update', title: NOTIFY_TITLE, body: `${body}: ${reason}` },
        db,
      );
    };
    if (tx) await write(tx);
    else await this.db.transaction(write);
  }

  // ───────── Writes ─────────

  /**
   * POST admin/providers. One transaction: the owner account (existing one
   * reused, else a new passwordless account for that phone), the provider via
   * ProvidersService.submitApplication (same validation and encryption of
   * identity/IBAN), the optional approval, the audit row (admin as actor; no
   * identity or bank values) and the owner's notification.
   */
  async createProvider(user: AuthUser, ip: string | undefined, input: AdminCreateProviderInput) {
    if (input.status === 'approved' && !hasPermission(user, 'applications.review')) {
      throw new ForbiddenException('Approving a provider requires the applications.review permission');
    }
    const { owner, status, reason, ...application } = input;

    return this.db
      .transaction(async (tx) => {
        let ownerUserId: string;
        let ownerCreated = false;
        const [existing] = await tx
          .select({ id: users.id, status: users.status, isAdmin: users.isAdmin })
          .from(users)
          .where(eq(users.phone, owner.phone))
          .for('update')
          .limit(1);
        if (existing) {
          if (existing.isAdmin) throw new ConflictException('This phone belongs to a dashboard staff account and can not own a provider');
          if (existing.status !== 'active') throw new ConflictException('The account with this phone is not active');
          // Any provider row (pending/rejected included): the admin side never uses the resubmit path.
          const [owned] = await tx.select({ id: providers.id }).from(providers).where(eq(providers.ownerUserId, existing.id)).limit(1);
          if (owned) throw new ConflictException('This phone already owns a provider');
          ownerUserId = existing.id;
        } else {
          const [created] = await tx
            .insert(users)
            .values({
              phone: owner.phone,
              username: `u_${randomBytes(6).toString('hex')}`,
              passwordHash: null, // signs in to the app with this phone by SMS code
              name: owner.name,
              fullName: owner.name,
            })
            .returning({ id: users.id });
          ownerUserId = created.id;
          ownerCreated = true;
        }

        // Documents are uploaded later by the provider from the app.
        const { id } = await this.providers.submitApplication(ownerUserId, { ...application, documents: [] }, ip, tx, { byAdmin: true });

        if (status === 'approved') {
          const approved = await tx
            .update(providers)
            .set({ status: 'approved', approvedAt: new Date() })
            .where(and(eq(providers.id, id), eq(providers.status, 'pending')))
            .returning({ id: providers.id });
          if (approved.length === 0) throw new ConflictException('Provider could not be approved');
          await this.providers.changed(id, tx); // now listed in the app
        }

        await this.audit.record(
          {
            actorUserId: user.id,
            action: 'admin.provider_created',
            entityType: 'provider',
            entityId: id,
            metadata: { ownerCreated, status, reason },
            ip,
          },
          tx,
        );
        await this.notifications.notify(
          {
            userId: ownerUserId,
            role: 'provider',
            kind: 'admin_provider_created',
            title: NOTIFY_TITLE,
            body:
              status === 'approved'
                ? `أنشأت الإدارة ملفك كمقدّم خدمة واعتمدته: ${input.displayName}`
                : `أنشأت الإدارة ملفك كمقدّم خدمة وهو قيد المراجعة: ${input.displayName}`,
          },
          tx,
        );
        return { id, ownerUserId, ownerCreated, status };
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          const constraint = pgConstraint(error);
          if (constraint === 'users_phone_uq') throw new ConflictException('An account with this phone was just created; try again');
          if (constraint === 'providers_owner_uq') throw new ConflictException('This phone already owns a provider');
          throw new ConflictException('Could not create the provider; try again');
        }
        throw error;
      });
  }

  async updateProfile(actor: Actor, providerId: string, input: AdminProfileInput) {
    const { reason, category, ...rest } = input;
    if (category !== undefined) await this.categories.requireExisting(category);
    const [current] = await this.db
      .select({
        id: providers.id,
        ownerUserId: providers.ownerUserId,
        displayName: providers.displayName,
        bio: providers.bio,
        city: providers.city,
        gender: providers.gender,
        subCategories: providers.subCategories,
        category: providers.category,
      })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    if (!current) throw new NotFoundException('Provider not found');

    const fields = changedFields<ProfileField>(current, { ...rest, category });
    if (fields.length === 0) return; // nothing differs: no write, no audit row, no notification
    const profileChanges = Object.fromEntries(
      Object.entries(rest).filter(([k]) => fields.includes(k as ProfileField)),
    ) as Omit<AdminProfileInput, 'reason' | 'category'>;
    // One transaction: the edit, its audit row and the owner's notification commit together (or not at all).
    await this.db.transaction(async (tx) => {
      // Provider-side rules and status gate (rejected profiles are not editable).
      if (Object.keys(profileChanges).length > 0) await this.providers.updateProfile(current.ownerUserId, profileChanges, tx);
      if (category !== undefined && fields.includes('category')) {
        // The provider can't change its own category: a guarded single UPDATE, same status gate as the profile.
        const updated = await tx
          .update(providers)
          .set({ category })
          .where(and(eq(providers.id, providerId), inArray(providers.status, [...EDITABLE_STATUSES]), ne(providers.category, category)))
          .returning({ id: providers.id });
        if (updated.length === 0) throw new ConflictException('Category can not be changed in the current provider status');
        // ProvidersService.updateProfile already announced the change when it ran.
        if (Object.keys(profileChanges).length === 0) await this.providers.changed(providerId, tx);
      }
      await this.trail(actor, current, 'profile_updated', fields, reason, 'عدّلت الإدارة بيانات ملفك', tx);
    });
  }

  async replacePackages(actor: Actor, providerId: string, { reason, ...input }: AdminPackagesInput) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.replacePackages(p.ownerUserId, input, tx);
      await this.trail(actor, p, 'packages_replaced', ['packages'], reason, 'عدّلت الإدارة باقاتك', tx);
    });
  }

  async replaceAddOns(actor: Actor, providerId: string, { reason, ...input }: AdminAddOnsInput) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.replaceAddOns(p.ownerUserId, input, tx);
      await this.trail(actor, p, 'add_ons_replaced', ['addOns'], reason, 'عدّلت الإدارة الإضافات', tx);
    });
  }

  async updateStaffPricing(actor: Actor, providerId: string, { reason, ...input }: AdminStaffPricingInput) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.updateStaffPricing(p.ownerUserId, input, tx);
      await this.trail(actor, p, 'staff_pricing_updated', Object.keys(input), reason, 'عدّلت الإدارة أسعار الطاقم', tx);
    });
  }

  async replaceSchedule(actor: Actor, providerId: string, { reason, ...input }: AdminScheduleInput) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.replaceSchedule(p.ownerUserId, input, tx);
      await this.trail(actor, p, 'schedule_replaced', ['schedule'], reason, 'عدّلت الإدارة أوقات عملك', tx);
    });
  }

  async addBusyDate(actor: Actor, providerId: string, { reason, date }: AdminBusyDateInput) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.addBusyDate(p.ownerUserId, date, tx);
      await this.trail(actor, p, 'busy_date_added', ['busyDates'], reason, `أضافت الإدارة يوم ${date} كيوم مشغول`, tx);
    });
  }

  async removeBusyDate(actor: Actor, providerId: string, date: string, reason: string) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.providers.removeBusyDate(p.ownerUserId, date, tx);
      await this.trail(actor, p, 'busy_date_removed', ['busyDates'], reason, `أزالت الإدارة يوم ${date} من الأيام المشغولة`, tx);
    });
  }

  /**
   * POST admin/providers/:id/team. TeamService.inviteForProvider applies the
   * provider-side invite rules (status gate, self-invite, lock, size/daily
   * limits, default permissions, invitee notification); the invite, its audit
   * row and the owner's notification commit together (or not at all).
   */
  async inviteTeamMember(actor: Actor, providerId: string, { reason, ...input }: AdminInviteWorkerInput) {
    const [p] = await this.db
      .select({ id: providers.id, ownerUserId: providers.ownerUserId, displayName: providers.displayName, status: providers.status })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');
    return this.db.transaction(async (tx) => {
      const member = await this.team.inviteForProvider(p, input, tx);
      await this.trail(actor, p, 'team_invite', ['team'], reason, `أضافت الإدارة ${input.name} (${input.roleTitle}) إلى فريقك`, tx, { memberId: member.id });
      return member;
    });
  }

  async updateTeamPermissions(actor: Actor, providerId: string, memberId: string, { reason, ...input }: AdminTeamPermissionsInput) {
    const p = await this.target(providerId);
    // Member must belong to this provider and not be removed (404 otherwise): checked by TeamService.
    await this.db.transaction(async (tx) => {
      await this.team.updatePermissionsForProvider(p.id, memberId, input, tx);
      await this.trail(actor, p, 'team_permissions', Object.keys(input), reason, 'عدّلت الإدارة صلاحيات أحد أعضاء فريقك', tx, { memberId });
    });
  }

  async removeTeamMember(actor: Actor, providerId: string, memberId: string, reason: string) {
    const p = await this.target(providerId);
    await this.db.transaction(async (tx) => {
      await this.team.removeForProvider(p.id, memberId, tx);
      await this.trail(actor, p, 'team_remove', ['status'], reason, 'أزالت الإدارة أحد أعضاء فريقك', tx, { memberId });
    });
  }

  /** Internal note: stored as an audit row (no schema change), not shown to the provider. */
  async addNote(actor: Actor, providerId: string, text: string) {
    await this.target(providerId);
    const [row] = await this.db
      .insert(auditLogs)
      .values({ actorUserId: actor.id, action: NOTE_ACTION, entityType: 'provider', entityId: providerId, metadata: { text }, ip: actor.ip ?? null })
      .returning({ id: auditLogs.id, createdAt: auditLogs.createdAt });
    const [author] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, actor.id)).limit(1);
    return { id: row.id, text, authorName: author?.name ?? null, createdAt: row.createdAt };
  }

  // ───────── Reads ─────────

  async bookings(providerId: string, q: ProviderBookingsQuery) {
    await this.target(providerId);
    const { page, limit } = q;
    const where = and(eq(bookings.providerId, providerId), q.status ? eq(bookings.status, q.status) : undefined);
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          status: bookings.status,
          eventDate: bookings.eventDate,
          startTime: bookings.startTime,
          customerName: users.name,
          totalAmount: bookings.totalAmount,
          providerNetPayout: bookings.providerNetPayout,
          createdAt: bookings.createdAt,
        })
        .from(bookings)
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(where)
        .orderBy(desc(bookings.createdAt), desc(bookings.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(bookings).where(where),
    ]);
    return {
      page,
      total,
      items: rows.map((b) => ({
        ...b,
        customerName: firstName(b.customerName),
        totalAmount: toSar(b.totalAmount),
        providerNetPayout: toSar(b.providerNetPayout),
      })),
    };
  }

  async finance(providerId: string) {
    const [p] = await this.db
      .select({ availableBalance: providers.availableBalance, pendingBalance: providers.pendingBalance })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');
    const [ledger, payoutRows] = await Promise.all([
      this.db
        .select({
          id: providerLedger.id,
          type: providerLedger.type,
          amount: providerLedger.amount,
          status: providerLedger.status,
          description: providerLedger.description,
          bookingId: providerLedger.bookingId,
          payoutId: providerLedger.payoutId,
          createdAt: providerLedger.createdAt,
        })
        .from(providerLedger)
        .where(eq(providerLedger.providerId, providerId))
        .orderBy(desc(providerLedger.createdAt), desc(providerLedger.id))
        .limit(50),
      this.db
        .select({
          id: payouts.id,
          amount: payouts.amount,
          status: payouts.status,
          ibanLast4: payouts.ibanLast4,
          createdAt: payouts.createdAt,
          processedAt: payouts.processedAt,
        })
        .from(payouts)
        .where(eq(payouts.providerId, providerId))
        .orderBy(desc(payouts.createdAt), desc(payouts.id))
        .limit(20),
    ]);
    return {
      availableBalance: toSar(p.availableBalance),
      pendingBalance: toSar(p.pendingBalance),
      ledger: ledger.map((l) => ({ ...l, amount: toSar(l.amount) })),
      payouts: payoutRows.map((x) => ({ ...x, amount: toSar(x.amount) })),
    };
  }

  async reviews(providerId: string, { page, limit }: PageQuery) {
    await this.target(providerId);
    const where = eq(reviews.providerId, providerId);
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: reviews.id,
          rating: reviews.rating,
          tags: reviews.tags,
          comment: reviews.comment,
          anonymous: reviews.anonymous,
          authorName: users.name,
          bookingCode: bookings.code,
          hiddenAt: reviews.hiddenAt,
          hiddenReason: reviews.hiddenReason,
          createdAt: reviews.createdAt,
        })
        .from(reviews)
        .innerJoin(users, eq(users.id, reviews.customerId))
        .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
        .where(where)
        .orderBy(desc(reviews.createdAt), desc(reviews.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(reviews).where(where),
    ]);
    return {
      page,
      total,
      items: rows.map(({ hiddenAt, authorName, ...r }) => ({
        ...r,
        authorName: firstName(authorName),
        hidden: hiddenAt !== null,
      })),
    };
  }

  async activity(providerId: string, { page, limit }: PageQuery) {
    await this.target(providerId);
    const where = and(eq(auditLogs.entityType, 'provider'), eq(auditLogs.entityId, providerId));
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: auditLogs.id,
          action: auditLogs.action,
          actorName: users.name,
          metadata: auditLogs.metadata,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .leftJoin(users, eq(users.id, auditLogs.actorUserId))
        .where(where)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(auditLogs).where(where),
    ]);
    return { page, total, items: rows };
  }

  async notes(providerId: string) {
    await this.target(providerId);
    const rows = await this.db
      .select({ id: auditLogs.id, metadata: auditLogs.metadata, authorName: users.name, createdAt: auditLogs.createdAt })
      .from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.actorUserId))
      .where(and(eq(auditLogs.entityType, 'provider'), eq(auditLogs.entityId, providerId), eq(auditLogs.action, NOTE_ACTION)))
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(100);
    return {
      items: rows.map((r) => ({
        id: r.id,
        text: typeof r.metadata.text === 'string' ? r.metadata.text : '',
        authorName: r.authorName,
        createdAt: r.createdAt,
      })),
    };
  }

  async calendar(providerId: string, month: string) {
    const p = await this.target(providerId);
    const cal = await this.providers.calendar(p.ownerUserId, month);
    return {
      month: cal.month,
      busyDates: cal.busyDates,
      bookings: cal.bookings.map((b) => ({ id: b.id, code: b.code, date: b.date, status: b.status, startTime: b.startTime })),
    };
  }
}

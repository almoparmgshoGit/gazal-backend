import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, gte, ilike, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { toSar } from '../common/money.js';
import { escapeLike } from '../common/text.js';
import { type Database, isUniqueViolation } from '../db/database.js';
import { bookings, couponGrants, discountCodes, discountRedemptions, users } from '../db/schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { couponView } from './coupon.view.js';
import type { CouponCreate, CouponGrant, CouponListQuery, CouponUpdate, GrantSegment } from './coupons.schemas.js';
import { CategoriesService } from '../categories/categories.service.js';

type Actor = { id: string; ip?: string };

/** Bookings that actually happened (or will): their discount was really given. */
const PAID = sql`${bookings.status} IN ('paid', 'onTheWay', 'arrived', 'inProgress', 'completed')`;
/** A segment grant never fans out further than this in one request. */
const MAX_SEGMENT_GRANT = 10_000;

@Injectable()
export class AdminCouponsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly categoryList: CategoriesService,
  ) {}

  /** Arrays can't carry a foreign key: every slug must name an existing category. */
  private async checkCategories(slugs: string[] | null | undefined) {
    for (const slug of slugs ?? []) await this.categoryList.requireExisting(slug, 'categories');
  }

  // ───────── List & stats ─────────

  async list(q: CouponListQuery) {
    const now = new Date();
    const where = and(statusFilter(q.status, now), q.q ? or(ilike(discountCodes.code, `%${escapeLike(q.q.toUpperCase())}%`), ilike(discountCodes.title, `%${escapeLike(q.q)}%`)) : undefined);

    const [rows, [totals], counts] = await Promise.all([
      this.db
        .select({ coupon: discountCodes, ...statsColumns })
        .from(discountCodes)
        .where(where)
        .orderBy(desc(discountCodes.createdAt))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      // Totals over every coupon (not just this page): what discounts cost and what they brought in.
      this.db
        .select({
          redemptions: sql<number>`count(*)::int`,
          discountGiven: sql<number>`coalesce(sum(${bookings.discountAmount}), 0)::bigint`,
          revenue: sql<number>`coalesce(sum(${bookings.totalAmount}), 0)::bigint`,
          customers: sql<number>`count(DISTINCT ${bookings.customerId})::int`,
        })
        .from(bookings)
        .where(and(sql`${bookings.discountCode} IS NOT NULL`, PAID)),
      Promise.all(
        (['all', 'active', 'scheduled', 'expired', 'used_up', 'inactive'] as const).map(async (s) => {
          const [{ n }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(discountCodes).where(statusFilter(s, now));
          return [s, n] as const;
        }),
      ),
    ]);

    return {
      page: q.page,
      counts: Object.fromEntries(counts) as Record<(typeof counts)[number][0], number>,
      totals: {
        redemptions: totals.redemptions,
        discountGiven: toSar(Number(totals.discountGiven)),
        revenue: toSar(Number(totals.revenue)),
        customers: totals.customers,
      },
      items: rows.map((r) => ({ ...couponView(r.coupon, now), stats: statsView(r) })),
    };
  }

  async get(code: string) {
    const [row] = await this.db.select({ coupon: discountCodes, ...statsColumns }).from(discountCodes).where(eq(discountCodes.code, code)).limit(1);
    if (!row) throw new NotFoundException('Coupon not found');

    const usesByUser = sql<number>`(SELECT count(*)::int FROM ${discountRedemptions} WHERE ${discountRedemptions.code} = ${couponGrants.code} AND ${discountRedemptions.userId} = ${couponGrants.userId})`;
    const [redemptions, grants, [{ grantsTotal }]] = await Promise.all([
      this.db
        .select({
          bookingId: bookings.id,
          bookingCode: bookings.code,
          status: bookings.status,
          discountAmount: bookings.discountAmount,
          totalAmount: bookings.totalAmount,
          eventDate: bookings.eventDate,
          userId: users.id,
          name: users.name,
          phone: users.phone,
          createdAt: discountRedemptions.createdAt,
        })
        .from(discountRedemptions)
        .innerJoin(bookings, eq(bookings.id, discountRedemptions.bookingId))
        .innerJoin(users, eq(users.id, discountRedemptions.userId))
        .where(eq(discountRedemptions.code, code))
        .orderBy(desc(discountRedemptions.createdAt))
        .limit(50),
      this.db
        .select({ userId: users.id, name: users.name, phone: users.phone, note: couponGrants.note, createdAt: couponGrants.createdAt, uses: usesByUser })
        .from(couponGrants)
        .innerJoin(users, eq(users.id, couponGrants.userId))
        .where(eq(couponGrants.code, code))
        .orderBy(desc(couponGrants.createdAt))
        .limit(200),
      this.db.select({ grantsTotal: sql<number>`count(*)::int` }).from(couponGrants).where(eq(couponGrants.code, code)),
    ]);

    return {
      ...couponView(row.coupon),
      stats: statsView(row),
      redemptions: redemptions.map((r) => ({ ...r, discountAmount: toSar(r.discountAmount), totalAmount: toSar(r.totalAmount) })),
      grants,
      grantsTotal,
    };
  }

  // ───────── Create / update / delete ─────────

  async create(actor: Actor, input: CouponCreate) {
    await this.checkCategories(input.categories);
    try {
      const [c] = await this.db
        .insert(discountCodes)
        .values({
          code: input.code,
          title: input.title || null,
          description: input.description || null,
          kind: input.kind,
          amount: input.kind === 'fixed' ? (input.amount ?? 0) : 0,
          percentBps: input.kind === 'percent' ? (input.percent ?? null) : null,
          maxDiscount: input.kind === 'percent' && input.maxDiscount ? input.maxDiscount : null,
          audience: input.audience,
          showInWallet: input.audience === 'public' && input.showInWallet,
          firstBookingOnly: input.firstBookingOnly,
          categories: input.categories?.length ? input.categories : null,
          maxUses: input.maxUses,
          perUserLimit: input.perUserLimit,
          minSubtotal: input.minSubtotal,
          validFrom: input.validFrom ? new Date(input.validFrom) : null,
          validTo: input.validTo ? new Date(input.validTo) : null,
          createdBy: actor.id,
        })
        .returning();
      await this.audit.record({ actorUserId: actor.id, action: 'admin.discount_created', entityType: 'discount', entityId: c.code, metadata: { kind: c.kind, amount: c.amount, percentBps: c.percentBps, maxUses: c.maxUses, audience: c.audience }, ip: actor.ip });
      return couponView(c);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException({ message: 'Code already exists', code: 'coupon_exists' });
      throw error;
    }
  }

  async update(actor: Actor, code: string, input: CouponUpdate) {
    await this.checkCategories(input.categories);
    const [current] = await this.db.select().from(discountCodes).where(eq(discountCodes.code, code)).limit(1);
    if (!current) throw new NotFoundException('Coupon not found');
    if (input.amount !== undefined && current.kind !== 'fixed') throw new BadRequestException(['amount: only for fixed coupons']);
    if ((input.percent !== undefined || input.maxDiscount !== undefined) && current.kind !== 'percent') {
      throw new BadRequestException(['percent: only for percent coupons']);
    }
    const validFrom = input.validFrom === undefined ? current.validFrom : input.validFrom ? new Date(input.validFrom) : null;
    const validTo = input.validTo === undefined ? current.validTo : input.validTo ? new Date(input.validTo) : null;
    if (validFrom && validTo && validFrom >= validTo) throw new BadRequestException(['validTo: must be after validFrom']);
    const audience = input.audience ?? current.audience;

    const [c] = await this.db
      .update(discountCodes)
      .set({
        title: input.title === undefined ? undefined : input.title || null,
        description: input.description === undefined ? undefined : input.description || null,
        amount: input.amount,
        percentBps: input.percent,
        maxDiscount: input.maxDiscount === undefined ? undefined : input.maxDiscount || null,
        audience: input.audience,
        showInWallet: audience === 'private' ? false : input.showInWallet,
        firstBookingOnly: input.firstBookingOnly,
        categories: input.categories === undefined ? undefined : input.categories?.length ? input.categories : null,
        maxUses: input.maxUses,
        perUserLimit: input.perUserLimit,
        minSubtotal: input.minSubtotal,
        validFrom: input.validFrom === undefined ? undefined : validFrom,
        validTo: input.validTo === undefined ? undefined : validTo,
        isActive: input.isActive,
      })
      // A limit can't drop below what's already been used.
      .where(and(eq(discountCodes.code, code), input.maxUses !== undefined ? sql`${discountCodes.usedCount} <= ${input.maxUses}` : undefined))
      .returning();
    if (!c) throw new BadRequestException(['maxUses: below current usage']);
    await this.audit.record({ actorUserId: actor.id, action: 'admin.discount_updated', entityType: 'discount', entityId: code, metadata: input, ip: actor.ip });
    return couponView(c);
  }

  /** Only a coupon nobody used can be deleted; a used one is deactivated instead (its bookings keep pointing at it). */
  async remove(actor: Actor, code: string) {
    const deleted = await this.db
      .delete(discountCodes)
      .where(and(eq(discountCodes.code, code), sql`NOT EXISTS (SELECT 1 FROM ${discountRedemptions} WHERE ${discountRedemptions.code} = ${code})`, sql`NOT EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.discountCode} = ${code})`))
      .returning({ code: discountCodes.code });
    if (deleted.length === 0) {
      const [exists] = await this.db.select({ code: discountCodes.code }).from(discountCodes).where(eq(discountCodes.code, code)).limit(1);
      if (!exists) throw new NotFoundException('Coupon not found');
      throw new ConflictException({ message: 'Coupon has been used; deactivate it instead', code: 'coupon_in_use' });
    }
    await this.audit.record({ actorUserId: actor.id, action: 'admin.discount_deleted', entityType: 'discount', entityId: code, metadata: {}, ip: actor.ip });
  }

  // ───────── Grants ─────────

  /**
   * Gives the coupon to picked customers or a whole segment. Already-granted
   * customers are skipped (not re-notified). Admins and suspended accounts never get grants.
   */
  async grant(actor: Actor, code: string, input: CouponGrant) {
    const [coupon] = await this.db.select().from(discountCodes).where(eq(discountCodes.code, code)).limit(1);
    if (!coupon) throw new NotFoundException('Coupon not found');
    if (!coupon.isActive || (coupon.validTo && coupon.validTo < new Date())) {
      throw new BadRequestException({ message: ['code: inactive or expired'], code: 'coupon_not_grantable' });
    }

    const who = input.userIds ? sql`${users.id} = ANY(${sql.param(input.userIds)}::uuid[])` : segmentSql(input.segment!);
    const note = input.note || null;

    const granted = await this.db.transaction(async (tx) => {
      const result = await tx.execute<{ user_id: string }>(sql`
        INSERT INTO ${couponGrants} (code, user_id, granted_by, note)
        SELECT ${code}, ${users.id}, ${actor.id}::uuid, ${note}
        FROM ${users}
        WHERE ${users.isAdmin} = false AND ${users.status} = 'active' AND ${who}
        LIMIT ${MAX_SEGMENT_GRANT}
        ON CONFLICT DO NOTHING
        RETURNING user_id
      `);
      const ids = result.rows.map((r) => r.user_id);
      if (input.notify && ids.length > 0) {
        await this.notifications.notify(
          ids.map((userId) => ({
            userId,
            role: 'customer' as const,
            kind: 'coupon_granted',
            title: coupon.title ? `هدية لك: ${coupon.title}` : 'وصلك كوبون خصم جديد 🎁',
            body: `${offerText(coupon)} بالكود ${coupon.code}${coupon.validTo ? ` — صالح حتى ${arabicDate(coupon.validTo)}` : ''}. تجده في «كوبوناتي».`,
          })),
          tx,
        );
      }
      return ids;
    });

    await this.audit.record({
      actorUserId: actor.id,
      action: 'admin.coupon_granted',
      entityType: 'discount',
      entityId: code,
      metadata: { segment: input.segment ?? null, picked: input.userIds?.length ?? 0, granted: granted.length, notified: input.notify },
      ip: actor.ip,
    });
    const requested = input.userIds?.length;
    return { granted: granted.length, skipped: requested !== undefined ? requested - granted.length : null };
  }

  async revoke(actor: Actor, code: string, userId: string) {
    const removed = await this.db
      .delete(couponGrants)
      .where(and(eq(couponGrants.code, code), eq(couponGrants.userId, userId)))
      .returning({ code: couponGrants.code });
    if (removed.length === 0) throw new NotFoundException('Grant not found');
    await this.audit.record({ actorUserId: actor.id, action: 'admin.coupon_revoked', entityType: 'discount', entityId: code, metadata: { userId }, ip: actor.ip });
  }

  /** How many customers a segment would reach, before granting. */
  async segmentSize(segment: GrantSegment) {
    const result = await this.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM ${users}
      WHERE ${users.isAdmin} = false AND ${users.status} = 'active' AND ${segmentSql(segment)}
    `);
    return { segment, customers: Math.min(result.rows[0]?.n ?? 0, MAX_SEGMENT_GRANT) };
  }
}

// ───────── helpers ─────────

const statsColumns = {
  redemptions: sql<number>`(SELECT count(*)::int FROM ${discountRedemptions} WHERE ${discountRedemptions.code} = ${discountCodes.code})`,
  discountGiven: sql<number>`(SELECT coalesce(sum(${bookings.discountAmount}), 0)::bigint FROM ${bookings} WHERE ${bookings.discountCode} = ${discountCodes.code} AND ${PAID})`,
  revenue: sql<number>`(SELECT coalesce(sum(${bookings.totalAmount}), 0)::bigint FROM ${bookings} WHERE ${bookings.discountCode} = ${discountCodes.code} AND ${PAID})`,
  paidBookings: sql<number>`(SELECT count(*)::int FROM ${bookings} WHERE ${bookings.discountCode} = ${discountCodes.code} AND ${PAID})`,
  grants: sql<number>`(SELECT count(*)::int FROM ${couponGrants} WHERE ${couponGrants.code} = ${discountCodes.code})`,
};

function statsView(r: { redemptions: number; discountGiven: number; revenue: number; paidBookings: number; grants: number }) {
  return {
    redemptions: r.redemptions,
    paidBookings: r.paidBookings,
    discountGiven: toSar(Number(r.discountGiven)),
    revenue: toSar(Number(r.revenue)),
    grants: r.grants,
  };
}

function statusFilter(status: CouponListQuery['status'], now: Date): SQL | undefined {
  const notExpired = or(isNull(discountCodes.validTo), gte(discountCodes.validTo, now));
  const hasUses = sql`${discountCodes.usedCount} < ${discountCodes.maxUses}`;
  switch (status) {
    case 'active':
      return and(eq(discountCodes.isActive, true), notExpired, hasUses, or(isNull(discountCodes.validFrom), sql`${discountCodes.validFrom} <= ${now}`));
    case 'scheduled':
      return and(eq(discountCodes.isActive, true), notExpired, hasUses, sql`${discountCodes.validFrom} > ${now}`);
    case 'expired':
      return and(eq(discountCodes.isActive, true), lt(discountCodes.validTo, now));
    case 'used_up':
      return and(eq(discountCodes.isActive, true), notExpired, sql`${discountCodes.usedCount} >= ${discountCodes.maxUses}`);
    case 'inactive':
      return eq(discountCodes.isActive, false);
    default:
      return undefined;
  }
}

/** Customer segments, as conditions on `users`. */
function segmentSql(segment: GrantSegment): SQL {
  const live = sql`${bookings.status} IN ('paid', 'onTheWay', 'arrived', 'inProgress', 'completed')`;
  switch (segment) {
    case 'all_customers':
      return sql`true`;
    case 'never_booked':
      return sql`NOT EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.customerId} = ${users.id})`;
    case 'repeat_customers':
      return sql`(SELECT count(*) FROM ${bookings} WHERE ${bookings.customerId} = ${users.id} AND ${live}) >= 2`;
    case 'lapsed_60d':
      return sql`EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.customerId} = ${users.id} AND ${live})
        AND NOT EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.customerId} = ${users.id} AND ${bookings.createdAt} > now() - interval '60 days')`;
  }
}

function offerText(c: { kind: 'fixed' | 'percent'; amount: number; percentBps: number | null; maxDiscount: number | null }) {
  if (c.kind === 'fixed') return `خصم ${toSar(c.amount)} ر.س على حجزك القادم`;
  const pct = (c.percentBps ?? 0) / 100;
  return `خصم ${pct}٪ على حجزك القادم${c.maxDiscount ? ` (حتى ${toSar(c.maxDiscount)} ر.س)` : ''}`;
}

const dateFmt = new Intl.DateTimeFormat('ar-SA-u-nu-latn-ca-gregory', { day: 'numeric', month: 'long', timeZone: 'Asia/Riyadh' });
const arabicDate = (d: Date) => dateFmt.format(d);

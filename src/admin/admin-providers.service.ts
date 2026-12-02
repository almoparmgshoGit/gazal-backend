import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, ilike, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { FIELD_CIPHER, type FieldCipher } from '../common/crypto.util.js';
import { toSar } from '../common/money.js';
import { maskPhone } from '../common/phone.js';
import { escapeLike } from '../common/text.js';
import type { Database } from '../db/database.js';
import {
  bookingAssignments,
  bookings,
  providerAddOns,
  providerDocuments,
  providerGallery,
  providerPackages,
  providers,
  providerSchedule,
  reviews,
  teamMembers,
  services,
  users,
} from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { CategoriesService, categoryImageUrl } from '../categories/categories.service.js';
import type { AdminProviderListQuery, AdminTeamListQuery } from './admin-ops.schemas.js';

type Actor = { id: string; ip?: string };

/** Bookings whose money was collected (they count as revenue). */
export const PAID_STATUSES = ['paid', 'onTheWay', 'arrived', 'inProgress', 'completed'] as const;
const LIVE_STATUSES = ['onTheWay', 'arrived', 'inProgress'] as const;
const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const round1 = (n: number) => Math.round(n * 10) / 10;
const ibanMasked = (last4: string) => `SA•• •••• •••• ${last4}`;

/**
 * Dashboard reads for providers, applications, categories and teams.
 * Read-only: status changes stay in AdminService.setProviderStatus.
 */
@Injectable()
export class AdminProvidersService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(FIELD_CIPHER) private readonly cipher: FieldCipher,
    private readonly config: PlatformConfigService,
    private readonly audit: AuditService,
    private readonly categoryList: CategoriesService,
  ) {}

  // Per-provider aggregates as correlated subqueries (one row per provider, no fan-out joins).
  private readonly completed = sql<number>`(SELECT count(*)::int FROM ${bookings} WHERE ${bookings.providerId} = ${providers.id} AND ${bookings.status} = 'completed')`;
  private readonly rejections30 = sql<number>`(SELECT count(*)::int FROM ${bookings} WHERE ${bookings.providerId} = ${providers.id}
      AND ${bookings.status} = 'rejected' AND ${bookings.rejectedAt} > now() - interval '30 days')`;
  /** Average minutes from request to accept/reject over the last 90 days (null: no answered requests). */
  private readonly responseMinutes = sql<number | null>`(SELECT round(avg(extract(epoch FROM coalesce(${bookings.acceptedAt}, ${bookings.rejectedAt}) - ${bookings.createdAt})) / 60)::int
      FROM ${bookings} WHERE ${bookings.providerId} = ${providers.id}
      AND coalesce(${bookings.acceptedAt}, ${bookings.rejectedAt}) IS NOT NULL AND ${bookings.createdAt} > now() - interval '90 days')`;
  private readonly startingPrice = sql<number | null>`CASE WHEN ${providers.pricingModel} = 'staff_capacity'
      THEN LEAST(NULLIF(${providers.qahwajiUnitPrice}, 0), NULLIF(${providers.sabbabUnitPrice}, 0))
      ELSE (SELECT MIN(${providerPackages.price}) FROM ${providerPackages}
            WHERE ${providerPackages.providerId} = ${providers.id} AND ${providerPackages.isActive}) END`;
  private readonly documentKinds = sql<string[]>`coalesce((SELECT array_agg(${providerDocuments.kind} ORDER BY ${providerDocuments.kind}) FROM ${providerDocuments} WHERE ${providerDocuments.providerId} = ${providers.id}), '{}'::text[])`;
  private readonly galleryCount = sql<number>`(SELECT count(*)::int FROM ${providerGallery} WHERE ${providerGallery.providerId} = ${providers.id})`;

  // ───────── Providers & applications ─────────

  async list(q: AdminProviderListQuery) {
    const { page, limit } = q;
    const base = (omit: 'status' | 'category' | null) => {
      const f: (SQL | undefined)[] = [];
      if (q.status && omit !== 'status') f.push(eq(providers.status, q.status));
      if (q.category && omit !== 'category') f.push(eq(providers.category, q.category));
      if (q.city) f.push(eq(providers.city, q.city));
      if (q.q) {
        const pattern = `%${escapeLike(q.q)}%`;
        f.push(or(ilike(providers.displayName, pattern), ilike(users.name, pattern)));
      }
      return and(...f);
    };
    const cfg = await this.config.get();
    const [rows, [{ total }], statusRows, categoryRows, [stats]] = await Promise.all([
      this.db
        .select({
          p: providers,
          ownerName: users.name,
          ownerPhone: users.phone,
          completed: this.completed,
          rejections30: this.rejections30,
          responseMinutes: this.responseMinutes,
          startingPrice: this.startingPrice,
          documentKinds: this.documentKinds,
          galleryCount: this.galleryCount,
        })
        .from(providers)
        .innerJoin(users, eq(users.id, providers.ownerUserId))
        .where(base(null))
        .orderBy(q.status === 'pending' ? asc(providers.createdAt) : desc(providers.createdAt), asc(providers.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(providers).innerJoin(users, eq(users.id, providers.ownerUserId)).where(base(null)),
      this.db
        .select({ status: providers.status, n: sql<number>`count(*)::int` })
        .from(providers)
        .innerJoin(users, eq(users.id, providers.ownerUserId))
        .where(base('status'))
        .groupBy(providers.status),
      this.db
        .select({ category: providers.category, n: sql<number>`count(*)::int` })
        .from(providers)
        .innerJoin(users, eq(users.id, providers.ownerUserId))
        .where(base('category'))
        .groupBy(providers.category),
      this.db
        .select({
          ratingSum: sql<number>`coalesce(sum(${providers.ratingSum}), 0)::int`,
          ratingCount: sql<number>`coalesce(sum(${providers.ratingCount}), 0)::int`,
          nearPause: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'approved' AND ${this.rejections30} >= ${cfg.maxProviderRejections30Days})::int`,
        })
        .from(providers),
    ]);
    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n])) as Record<string, number>;
    const byCategory = Object.fromEntries(categoryRows.map((r) => [r.category, r.n])) as Record<string, number>;
    return {
      page,
      limit,
      total,
      counts: {
        all: statusRows.reduce((s, r) => s + r.n, 0),
        pending: byStatus.pending ?? 0,
        approved: byStatus.approved ?? 0,
        rejected: byStatus.rejected ?? 0,
        paused: byStatus.paused ?? 0,
      },
      categoryCounts: Object.fromEntries((await this.categoryList.all()).map((c) => [c.slug, byCategory[c.slug] ?? 0])),
      stats: {
        averageRating: stats.ratingCount ? round1(stats.ratingSum / stats.ratingCount) : null,
        nearPause: stats.nearPause,
      },
      maxProviderRejections30Days: cfg.maxProviderRejections30Days,
      items: rows.map((r) => ({
        id: r.p.id,
        displayName: r.p.displayName,
        category: r.p.category,
        gender: r.p.gender,
        city: r.p.city,
        status: r.p.status,
        entityType: r.p.entityType,
        pricingModel: r.p.pricingModel,
        coverFileId: r.p.coverFileId,
        owner: { id: r.p.ownerUserId, name: r.ownerName, phone: r.ownerPhone },
        rating: r.p.ratingCount ? round1(r.p.ratingSum / r.p.ratingCount) : null,
        reviewsCount: r.p.ratingCount,
        completedBookings: r.completed,
        startingPrice: r.startingPrice == null ? null : toSar(Number(r.startingPrice)),
        rejectionsLast30Days: r.rejections30,
        avgResponseMinutes: r.responseMinutes == null ? null : Number(r.responseMinutes),
        documentKinds: r.documentKinds,
        galleryCount: r.galleryCount,
        reviewNote: r.p.reviewNote,
        createdAt: r.p.createdAt,
        updatedAt: r.p.updatedAt,
        approvedAt: r.p.approvedAt,
        pausedAt: r.p.pausedAt,
      })),
    };
  }

  /**
   * Everything the provider detail and application review screens show.
   * Legal name and national id are decrypted (the review needs them) and the
   * view is audited; the IBAN is never returned in full.
   */
  async details(actor: Actor, id: string) {
    const [row] = await this.db
      .select({
        p: providers,
        ownerName: users.name,
        ownerPhone: users.phone,
        rejections30: this.rejections30,
        responseMinutes: this.responseMinutes,
        startingPrice: this.startingPrice,
      })
      .from(providers)
      .innerJoin(users, eq(users.id, providers.ownerUserId))
      .where(eq(providers.id, id))
      .limit(1);
    if (!row) throw new NotFoundException();
    const { p } = row;
    const paid = sql`${bookings.status} IN (${inList(PAID_STATUSES)})`;
    const monthStart = sql`date_trunc('month', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'`;

    const [packages, addOns, schedule, gallery, documents, team, [money], ratingRows, recent, cfg] = await Promise.all([
      this.db
        .select()
        .from(providerPackages)
        .where(and(eq(providerPackages.providerId, id), eq(providerPackages.isActive, true)))
        .orderBy(asc(providerPackages.price)),
      this.db
        .select()
        .from(providerAddOns)
        .where(and(eq(providerAddOns.providerId, id), eq(providerAddOns.isActive, true)))
        .orderBy(asc(providerAddOns.createdAt)),
      this.db.select().from(providerSchedule).where(eq(providerSchedule.providerId, id)).orderBy(asc(providerSchedule.dayOfWeek)),
      this.db
        .select({ fileId: providerGallery.fileId })
        .from(providerGallery)
        .where(eq(providerGallery.providerId, id))
        .orderBy(asc(providerGallery.sortOrder), asc(providerGallery.fileId)),
      this.db.select({ kind: providerDocuments.kind, fileId: providerDocuments.fileId }).from(providerDocuments).where(eq(providerDocuments.providerId, id)),
      this.db
        .select({
          m: teamMembers,
          tasks: sql<number>`(SELECT count(*)::int FROM ${bookingAssignments} WHERE ${bookingAssignments.teamMemberId} = ${teamMembers.id})`,
        })
        .from(teamMembers)
        .where(and(eq(teamMembers.providerId, id), ne(teamMembers.status, 'removed')))
        .orderBy(asc(teamMembers.invitedAt)),
      this.db
        .select({
          bookings: sql<number>`count(*)::int`,
          completed: sql<number>`count(*) FILTER (WHERE ${bookings.status} = 'completed')::int`,
          paidBookings: sql<number>`count(*) FILTER (WHERE ${paid})::int`,
          revenue: sql<string>`coalesce(sum(${bookings.totalAmount}) FILTER (WHERE ${paid}), 0)::bigint`,
          providerNet: sql<string>`coalesce(sum(${bookings.providerNetPayout}) FILTER (WHERE ${paid}), 0)::bigint`,
          commission: sql<string>`coalesce(sum(${bookings.platformCommission}) FILTER (WHERE ${paid}), 0)::bigint`,
          monthRevenue: sql<string>`coalesce(sum(${bookings.totalAmount}) FILTER (WHERE ${paid} AND ${bookings.paidAt} >= ${monthStart}), 0)::bigint`,
          monthProviderNet: sql<string>`coalesce(sum(${bookings.providerNetPayout}) FILTER (WHERE ${paid} AND ${bookings.paidAt} >= ${monthStart}), 0)::bigint`,
        })
        .from(bookings)
        .where(eq(bookings.providerId, id)),
      this.db
        .select({ rating: reviews.rating, n: sql<number>`count(*)::int` })
        .from(reviews)
        .where(and(eq(reviews.providerId, id), isNull(reviews.hiddenAt)))
        .groupBy(reviews.rating),
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          status: bookings.status,
          eventDate: bookings.eventDate,
          startTime: bookings.startTime,
          totalAmount: bookings.totalAmount,
          providerNetPayout: bookings.providerNetPayout,
          customerName: users.name,
          createdAt: bookings.createdAt,
        })
        .from(bookings)
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(eq(bookings.providerId, id))
        .orderBy(desc(bookings.createdAt))
        .limit(8),
      this.config.get(),
    ]);
    await this.audit.record({ actorUserId: actor.id, action: 'admin.viewed_provider_pii', entityType: 'provider', entityId: id, ip: actor.ip });

    const dist = Object.fromEntries(ratingRows.map((r) => [r.rating, r.n])) as Record<number, number>;
    return {
      id: p.id,
      status: p.status,
      reviewNote: p.reviewNote,
      displayName: p.displayName,
      category: p.category,
      gender: p.gender,
      subCategories: p.subCategories,
      entityType: p.entityType,
      city: p.city,
      bio: p.bio,
      coverFileId: p.coverFileId,
      legalName: this.cipher.decrypt(p.legalNameEnc, 'providers.legal_name'),
      nationalId: this.cipher.decrypt(p.nationalIdEnc, 'providers.national_id'),
      owner: { id: p.ownerUserId, name: row.ownerName, phone: row.ownerPhone },
      bank: { bankName: p.bankName, accountHolderName: p.accountHolderName, ibanLast4: p.ibanLast4, ibanMasked: ibanMasked(p.ibanLast4) },
      pricingModel: p.pricingModel,
      startingPrice: row.startingPrice == null ? null : toSar(Number(row.startingPrice)),
      packages: packages.map((k) => ({ id: k.id, name: k.name, hours: k.hours, price: toSar(k.price), description: k.description })),
      addOns: addOns.map((a) => ({
        id: a.id,
        name: a.name,
        quantityLabel: a.quantityLabel,
        price: toSar(a.price),
        hiddenFromCustomer: a.hiddenFromCustomer,
      })),
      staffPricing:
        p.pricingModel === 'staff_capacity'
          ? {
              qahwajiCapacity: p.qahwajiCapacity,
              qahwajiUnitPrice: toSar(p.qahwajiUnitPrice),
              sabbabCapacity: p.sabbabCapacity,
              sabbabUnitPrice: toSar(p.sabbabUnitPrice),
            }
          : null,
      schedule: schedule.map((d) => ({ dayOfWeek: d.dayOfWeek, enabled: d.enabled, fromTime: d.fromTime, toTime: d.toTime })),
      galleryFileIds: gallery.map((g) => g.fileId),
      documents,
      team: team.map(({ m, tasks }) => ({
        id: m.id,
        name: m.name,
        initial: m.name[0] ?? 'ع',
        // Workers' numbers stay masked (as in /admin/teams); team actions go by member id.
        phone: maskPhone(m.phone),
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
      })),
      rating: p.ratingCount ? round1(p.ratingSum / p.ratingCount) : null,
      reviewsCount: p.ratingCount,
      ratingDistribution: { 5: dist[5] ?? 0, 4: dist[4] ?? 0, 3: dist[3] ?? 0, 2: dist[2] ?? 0, 1: dist[1] ?? 0 },
      stats: {
        bookings: money.bookings,
        completedBookings: money.completed,
        paidBookings: money.paidBookings,
        revenue: toSar(Number(money.revenue)),
        providerNet: toSar(Number(money.providerNet)),
        platformCommission: toSar(Number(money.commission)),
        monthRevenue: toSar(Number(money.monthRevenue)),
        monthProviderNet: toSar(Number(money.monthProviderNet)),
        rejectionsLast30Days: row.rejections30,
        maxRejections30Days: cfg.maxProviderRejections30Days,
        avgResponseMinutes: row.responseMinutes == null ? null : Number(row.responseMinutes),
      },
      balances: { available: toSar(p.availableBalance), pending: toSar(p.pendingBalance) },
      recentBookings: recent.map((b) => ({
        id: b.id,
        code: b.code,
        status: b.status,
        eventDate: b.eventDate,
        startTime: b.startTime,
        customerName: b.customerName,
        totalAmount: toSar(b.totalAmount),
        providerNetPayout: toSar(b.providerNetPayout),
        createdAt: b.createdAt,
      })),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      approvedAt: p.approvedAt,
      pausedAt: p.pausedAt,
    };
  }

  // ───────── Categories (from the categories table, with live stats) ─────────

  async categories() {
    const paid = sql`${bookings.status} IN (${inList(PAID_STATUSES)})`;
    const [providerRows, bookingRows, priceRows] = await Promise.all([
      this.db
        .select({
          category: providers.category,
          approved: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'approved')::int`,
          pending: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'pending')::int`,
          paused: sql<number>`count(*) FILTER (WHERE ${providers.status} = 'paused')::int`,
        })
        .from(providers)
        .groupBy(providers.category),
      this.db
        .select({
          category: providers.category,
          bookings: sql<number>`count(*)::int`,
          paidBookings: sql<number>`count(*) FILTER (WHERE ${paid})::int`,
          completed: sql<number>`count(*) FILTER (WHERE ${bookings.status} = 'completed')::int`,
          revenue: sql<string>`coalesce(sum(${bookings.totalAmount}) FILTER (WHERE ${paid}), 0)::bigint`,
          commission: sql<string>`coalesce(sum(${bookings.platformCommission}) FILTER (WHERE ${paid}), 0)::bigint`,
        })
        .from(bookings)
        .innerJoin(providers, eq(providers.id, bookings.providerId))
        .groupBy(providers.category),
      this.db
        .select({ category: providers.category, minPrice: sql<number | null>`min(${this.startingPrice})` })
        .from(providers)
        .where(eq(providers.status, 'approved'))
        .groupBy(providers.category),
    ]);
    const byP = new Map(providerRows.map((r) => [r.category, r]));
    const byB = new Map(bookingRows.map((r) => [r.category, r]));
    const byPrice = new Map(priceRows.map((r) => [r.category, r.minPrice]));
    const serviceRows = await this.db
      .select({
        category: services.category,
        total: sql<number>`count(*)::int`,
        active: sql<number>`count(*) FILTER (WHERE ${services.isActive})::int`,
      })
      .from(services)
      .groupBy(services.category);
    const byS = new Map(serviceRows.map((r) => [r.category, r]));
    return (await this.categoryList.all()).map((cat) => {
      const slug = cat.slug;
      const pr = byP.get(slug);
      const b = byB.get(slug);
      const min = byPrice.get(slug);
      return {
        slug,
        name: cat.name,
        description: cat.description,
        icon: cat.icon,
        imageFileId: cat.imageFileId,
        imageUrl: categoryImageUrl(cat.imageFileId),
        sortOrder: cat.sortOrder,
        isActive: cat.isActive,
        services: byS.get(slug)?.total ?? 0,
        activeServices: byS.get(slug)?.active ?? 0,
        approvedProviders: pr?.approved ?? 0,
        pendingApplications: pr?.pending ?? 0,
        pausedProviders: pr?.paused ?? 0,
        bookings: b?.bookings ?? 0,
        paidBookings: b?.paidBookings ?? 0,
        completedBookings: b?.completed ?? 0,
        revenue: toSar(Number(b?.revenue ?? 0)),
        platformCommission: toSar(Number(b?.commission ?? 0)),
        minStartingPrice: min == null ? null : toSar(Number(min)),
      };
    });
  }

  // ───────── Teams (members across providers) ─────────

  async teams(q: AdminTeamListQuery) {
    const { page, limit } = q;
    const filters: (SQL | undefined)[] = [];
    if (q.status) filters.push(eq(teamMembers.status, q.status));
    else filters.push(ne(teamMembers.status, 'removed'));
    if (q.providerId) filters.push(eq(teamMembers.providerId, q.providerId));
    if (q.q) {
      const pattern = `%${escapeLike(q.q)}%`;
      filters.push(or(ilike(teamMembers.name, pattern), ilike(providers.displayName, pattern)));
    }
    const where = and(...filters);
    const busy = sql<boolean>`EXISTS (SELECT 1 FROM ${bookingAssignments} ba JOIN ${bookings} b ON b.id = ba.booking_id
        WHERE ba.team_member_id = ${teamMembers.id} AND b.status IN (${inList(LIVE_STATUSES)}))`;
    const [rows, [{ total }], [stats]] = await Promise.all([
      this.db
        .select({
          m: teamMembers,
          providerName: providers.displayName,
          providerCategory: providers.category,
          tasks: sql<number>`(SELECT count(*)::int FROM ${bookingAssignments} WHERE ${bookingAssignments.teamMemberId} = ${teamMembers.id})`,
          completedTasks: sql<number>`(SELECT count(*)::int FROM ${bookingAssignments} ba JOIN ${bookings} b ON b.id = ba.booking_id
              WHERE ba.team_member_id = ${teamMembers.id} AND b.status = 'completed')`,
          busy,
        })
        .from(teamMembers)
        .innerJoin(providers, eq(providers.id, teamMembers.providerId))
        .where(where)
        .orderBy(desc(teamMembers.invitedAt), asc(teamMembers.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(teamMembers).innerJoin(providers, eq(providers.id, teamMembers.providerId)).where(where),
      this.db
        .select({
          total: sql<number>`count(*) FILTER (WHERE ${teamMembers.status} <> 'removed')::int`,
          active: sql<number>`count(*) FILTER (WHERE ${teamMembers.status} = 'active')::int`,
          pendingInvites: sql<number>`count(*) FILTER (WHERE ${teamMembers.status} = 'pending_invite')::int`,
          busy: sql<number>`count(*) FILTER (WHERE ${teamMembers.status} = 'active' AND ${busy})::int`,
        })
        .from(teamMembers),
    ]);
    return {
      page,
      limit,
      total,
      stats,
      items: rows.map(({ m, providerName, providerCategory, tasks, completedTasks, busy: isBusy }) => ({
        id: m.id,
        name: m.name,
        initial: m.name[0] ?? 'ع',
        // Masked: the teams page doesn't need a worker's full number.
        phone: maskPhone(m.phone),
        roleTitle: m.roleTitle,
        status: m.status,
        busy: m.status === 'active' && isBusy,
        provider: { id: m.providerId, name: providerName, category: providerCategory },
        linkedUserId: m.userId,
        tasksCount: tasks,
        completedTasks,
        permissions: {
          canViewScheduleAndLocation: m.canViewScheduleAndLocation,
          canUpdateStatus: m.canUpdateStatus,
          canMessageCustomer: m.canMessageCustomer,
          canViewFinancials: m.canViewFinancials,
        },
        invitedAt: m.invitedAt,
        acceptedAt: m.acceptedAt,
      })),
    };
  }
}


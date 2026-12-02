import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { CategoriesService } from '../categories/categories.service.js';
import { escapeLike } from '../common/text.js';
import type { Database, DbOrTx, Tx } from '../db/database.js';
import { banners, categories, files, providers, services, users } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import {
  bannerRuleIssues,
  bannerStatus,
  type AdminBannerListQuery,
  type BannerPlacement,
  type BannerShape,
  type BannerStatus,
  type CreateBannerInput,
  type ImpressionsInput,
  type PublicBannerQuery,
  type ReorderBannersInput,
  type UpdateBannerInput,
} from './banners.schemas.js';

export type Actor = { id: string; ip?: string };
type BannerRow = typeof banners.$inferSelect;

/** How many banners the app gets per placement. */
export const PUBLIC_LIMIT = 10;
const SORT_MAX = 32_000;

export const imageUrl = (fileId: string) => `/files/${fileId}`;

/** Clicks per impression, 4 decimals; 0 without impressions. */
export const ctr = (clicks: number, impressions: number) => (impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : 0);

/** `sort_order` for a banner joining the end of `placement` (max + 10, capped). */
const lastInPlacement = (placement: BannerPlacement) =>
  sql<number>`(SELECT LEAST(${SORT_MAX}, coalesce(max(${banners.sortOrder}), 0) + 10)::smallint FROM ${banners} WHERE ${banners.placement} = ${placement})`;

/**
 * Whether a banner's target can still be shown in the app: an approved
 * provider, an active service in an active category, an active category.
 * `none` and `url` always are. Casts are guarded by the target type, so a
 * category slug is never cast to uuid.
 */
export const targetValidSql: SQL = sql`(CASE ${banners.targetType}
  WHEN 'provider' THEN EXISTS (SELECT 1 FROM ${providers} p WHERE p.id = (CASE WHEN ${banners.targetType} = 'provider' THEN ${banners.targetId}::uuid END) AND p.status = 'approved')
  WHEN 'service' THEN EXISTS (SELECT 1 FROM ${services} s JOIN ${categories} c ON c.slug = s.category WHERE s.id = (CASE WHEN ${banners.targetType} = 'service' THEN ${banners.targetId}::uuid END) AND s.is_active AND c.is_active)
  WHEN 'category' THEN EXISTS (SELECT 1 FROM ${categories} c WHERE c.slug = ${banners.targetId} AND c.is_active)
  ELSE true END)`;

/** The filter of `GET /banners`: active, inside the window, valid target, and the category scope for `category_top`. */
export function publicWhere(q: PublicBannerQuery): SQL {
  const scope =
    q.placement === 'category_top'
      ? q.category
        ? or(isNull(banners.category), eq(banners.category, q.category))
        : isNull(banners.category)
      : undefined;
  return and(
    eq(banners.placement, q.placement),
    eq(banners.isActive, true),
    sql`(${banners.startsAt} IS NULL OR ${banners.startsAt} <= now())`,
    sql`(${banners.endsAt} IS NULL OR ${banners.endsAt} > now())`,
    scope,
    targetValidSql,
  )!;
}

export type PublicBannerTarget =
  | { type: 'none' }
  | { type: 'provider'; providerId: string }
  | { type: 'category'; slug: string }
  | { type: 'service'; serviceId: string; category: string }
  | { type: 'url'; url: string };

export function publicTarget(r: { targetType: string; targetId: string | null; targetUrl: string | null; serviceCategory: string | null }): PublicBannerTarget | null {
  switch (r.targetType) {
    case 'none':
      return { type: 'none' };
    case 'provider':
      return r.targetId ? { type: 'provider', providerId: r.targetId } : null;
    case 'category':
      return r.targetId ? { type: 'category', slug: r.targetId } : null;
    case 'service':
      return r.targetId && r.serviceCategory ? { type: 'service', serviceId: r.targetId, category: r.serviceCategory } : null;
    case 'url':
      return r.targetUrl ? { type: 'url', url: r.targetUrl } : null;
    default:
      return null;
  }
}

/**
 * Promotional banners: managed from the dashboard (banners.view / banners.manage),
 * read by the app. Every write runs in one transaction with its audit row and a
 * `catalog.changed` event (apps and dashboards refetch). Counters are plain
 * `+ 1` updates that never touch `updated_at`.
 */
@Injectable()
export class BannersService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeBus,
    private readonly categoryList: CategoriesService,
  ) {}

  // ───────── Admin reads ─────────

  async list(q: AdminBannerListQuery) {
    const f: (SQL | undefined)[] = [];
    if (q.placement) f.push(eq(banners.placement, q.placement));
    if (q.q) {
      const pattern = `%${escapeLike(q.q)}%`;
      f.push(or(ilike(banners.title, pattern), ilike(banners.subtitle, pattern)));
    }
    const all = await this.loadAdmin(this.db, and(...f));
    const counts = { live: 0, scheduled: 0, expired: 0, inactive: 0, total: all.length } satisfies Record<BannerStatus | 'total', number>;
    for (const b of all) counts[b.status]++;
    const items = q.status ? all.filter((b) => b.status === q.status) : all;
    return { items, counts };
  }

  async get(id: string, db: DbOrTx = this.db) {
    const [b] = await this.loadAdmin(db, eq(banners.id, id));
    if (!b) throw new NotFoundException('Banner not found');
    return b;
  }

  /**
   * Banners in the admin shape: one query with the creator/editor names, then
   * one batched lookup per target kind (no N+1).
   */
  private async loadAdmin(db: DbOrTx, where: SQL | undefined) {
    const creator = alias(users, 'banner_creator');
    const editor = alias(users, 'banner_editor');
    const rows = await db
      .select({ banner: banners, creatorName: creator.name, editorName: editor.name })
      .from(banners)
      .leftJoin(creator, eq(creator.id, banners.createdBy))
      .leftJoin(editor, eq(editor.id, banners.updatedBy))
      .where(where)
      .orderBy(asc(banners.placement), asc(banners.sortOrder), asc(banners.createdAt), asc(banners.id));
    if (rows.length === 0) return [];

    const ids = (type: string) => [...new Set(rows.filter((r) => r.banner.targetType === type && r.banner.targetId).map((r) => r.banner.targetId!))];
    const providerIds = ids('provider');
    const serviceIds = ids('service');
    const [providerRows, serviceRows, categoryRows] = await Promise.all([
      providerIds.length
        ? db.select({ id: providers.id, name: providers.displayName, status: providers.status }).from(providers).where(inArray(providers.id, providerIds))
        : [],
      serviceIds.length
        ? db.select({ id: services.id, name: services.name, isActive: services.isActive, category: services.category }).from(services).where(inArray(services.id, serviceIds))
        : [],
      this.categoryList.all(),
    ]);
    const providerById = new Map(providerRows.map((p) => [p.id, p]));
    const serviceById = new Map(serviceRows.map((s) => [s.id, s]));
    const categoryBySlug = new Map(categoryRows.map((c) => [c.slug, c]));
    const now = new Date();

    return rows.map(({ banner: b, creatorName, editorName }) => {
      let targetLabel: string | null = null;
      let targetValid = true;
      if (b.targetType === 'provider') {
        const p = b.targetId ? providerById.get(b.targetId) : undefined;
        targetLabel = p?.name ?? null;
        targetValid = p?.status === 'approved';
      } else if (b.targetType === 'service') {
        const s = b.targetId ? serviceById.get(b.targetId) : undefined;
        targetLabel = s?.name ?? null;
        targetValid = !!s && s.isActive && categoryBySlug.get(s.category)?.isActive === true;
      } else if (b.targetType === 'category') {
        const c = b.targetId ? categoryBySlug.get(b.targetId) : undefined;
        targetLabel = c?.name ?? null;
        targetValid = c?.isActive === true;
      } else if (b.targetType === 'url') {
        targetLabel = b.targetUrl;
      }
      return {
        id: b.id,
        title: b.title,
        subtitle: b.subtitle,
        imageFileId: b.imageFileId,
        imageUrl: imageUrl(b.imageFileId),
        placement: b.placement,
        category: b.category,
        targetType: b.targetType,
        targetId: b.targetId,
        targetUrl: b.targetUrl,
        targetLabel,
        targetValid,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        isActive: b.isActive,
        status: bannerStatus(b, now),
        sortOrder: b.sortOrder,
        impressions: b.impressions,
        clicks: b.clicks,
        ctr: ctr(b.clicks, b.impressions),
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        createdBy: b.createdBy ? { id: b.createdBy, name: creatorName ?? '' } : null,
        updatedBy: b.updatedBy ? { id: b.updatedBy, name: editorName ?? '' } : null,
      };
    });
  }

  // ───────── Admin writes (banners.manage) ─────────

  async create(actor: Actor, input: CreateBannerInput) {
    const id = await this.db.transaction(async (tx) => {
      await this.checkReferences(tx, input, null);
      const [row] = await tx
        .insert(banners)
        .values({
          title: input.title,
          subtitle: input.subtitle,
          imageFileId: input.imageFileId,
          placement: input.placement,
          category: input.category,
          targetType: input.targetType,
          targetId: input.targetId,
          targetUrl: input.targetUrl,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          isActive: input.isActive,
          sortOrder: lastInPlacement(input.placement), // new ones go last
          createdBy: actor.id,
          updatedBy: actor.id,
        })
        .returning({ id: banners.id });
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.banner_created',
          entityType: 'banner',
          entityId: row.id,
          metadata: { title: input.title, placement: input.placement, targetType: input.targetType },
          ip: actor.ip,
        },
        tx,
      );
      await this.changed(tx);
      return row.id;
    });
    return this.get(id);
  }

  /**
   * Changes merge with the stored banner before the rules run: switching
   * `targetType` drops the old `targetId`/`targetUrl` unless new ones are
   * given, and leaving `category_top` drops `category`. A banner moved to
   * another placement goes last there.
   */
  async update(actor: Actor, id: string, input: UpdateBannerInput) {
    await this.db.transaction(async (tx) => {
      const [stored] = await tx.select().from(banners).where(eq(banners.id, id)).limit(1).for('update');
      if (!stored) throw new NotFoundException('Banner not found');
      const merged = mergeBanner(stored, input);
      const issues = bannerRuleIssues(merged);
      if (issues.length) throw new BadRequestException(issues.map((i) => `${i.path}: ${i.message}`));
      await this.checkReferences(tx, { ...merged, imageFileId: input.imageFileId ?? stored.imageFileId }, stored);

      const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<typeof banners.$inferInsert>;
      await tx
        .update(banners)
        .set({
          ...changes,
          category: merged.category,
          targetId: merged.targetId,
          targetUrl: merged.targetUrl,
          ...(merged.placement !== stored.placement && { sortOrder: lastInPlacement(merged.placement) }),
          updatedBy: actor.id,
        })
        .where(eq(banners.id, id));
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.banner_updated', entityType: 'banner', entityId: id, metadata: { fields: Object.keys(changes) }, ip: actor.ip },
        tx,
      );
      await this.changed(tx);
    });
    return this.get(id);
  }

  /** Sets the order of one placement at once (drag and drop). The list must name every banner of it exactly once. */
  async reorder(actor: Actor, { placement, ids }: ReorderBannersInput) {
    await this.db.transaction(async (tx) => {
      const current = await tx.select({ id: banners.id }).from(banners).where(eq(banners.placement, placement)).for('update');
      const known = new Set(current.map((c) => c.id));
      if (ids.length !== known.size || ids.some((i) => !known.has(i))) {
        throw new BadRequestException({ message: ['ids: must list every banner of this placement exactly once'], code: 'banner_order_stale' });
      }
      // One UPDATE: position i → sort_order i*10, leaving room in between. Counters and updated_at stay as they are.
      await tx.execute(sql`
        UPDATE ${banners} AS b SET sort_order = (o.ord * 10)::smallint, updated_by = ${actor.id}
        FROM unnest(${sql.param(ids)}::uuid[]) WITH ORDINALITY AS o(id, ord)
        WHERE b.id = o.id AND b.placement = ${placement}
      `);
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.banners_reordered', entityType: 'banner', entityId: null, metadata: { placement, ids }, ip: actor.ip },
        tx,
      );
      await this.changed(tx);
    });
    return { items: await this.loadAdmin(this.db, eq(banners.placement, placement)) };
  }

  /** A switched-off copy (same title and target, counters at 0) at the end of its placement. */
  async duplicate(actor: Actor, id: string) {
    const newId = await this.db.transaction(async (tx) => {
      const [src] = await tx.select().from(banners).where(eq(banners.id, id)).limit(1);
      if (!src) throw new NotFoundException('Banner not found');
      const [row] = await tx
        .insert(banners)
        .values({
          title: src.title,
          subtitle: src.subtitle,
          imageFileId: src.imageFileId,
          placement: src.placement,
          category: src.category,
          targetType: src.targetType,
          targetId: src.targetId,
          targetUrl: src.targetUrl,
          startsAt: src.startsAt,
          endsAt: src.endsAt,
          isActive: false,
          sortOrder: lastInPlacement(src.placement),
          createdBy: actor.id,
          updatedBy: actor.id,
        })
        .returning({ id: banners.id });
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.banner_duplicated', entityType: 'banner', entityId: row.id, metadata: { sourceId: id }, ip: actor.ip },
        tx,
      );
      await this.changed(tx);
      return row.id;
    });
    return this.get(newId);
  }

  async resetStats(actor: Actor, id: string) {
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(banners)
        .set({ impressions: 0, clicks: 0, updatedBy: actor.id })
        .where(eq(banners.id, id))
        .returning({ id: banners.id });
      if (!row) throw new NotFoundException('Banner not found');
      await this.audit.record({ actorUserId: actor.id, action: 'admin.banner_stats_reset', entityType: 'banner', entityId: id, ip: actor.ip }, tx);
      await this.changed(tx);
    });
    return this.get(id);
  }

  /** Hard delete. The image file stays (files are cleaned up separately). */
  async remove(actor: Actor, id: string) {
    await this.db.transaction(async (tx) => {
      const [row] = await tx.delete(banners).where(eq(banners.id, id)).returning({ id: banners.id, title: banners.title, placement: banners.placement });
      if (!row) throw new NotFoundException('Banner not found');
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.banner_deleted', entityType: 'banner', entityId: id, metadata: { title: row.title, placement: row.placement }, ip: actor.ip },
        tx,
      );
      await this.changed(tx);
    });
  }

  // ───────── App ─────────

  /** What the app shows: one query, at most 10, in display order. */
  async publicList(q: PublicBannerQuery) {
    const rows = await this.db
      .select({
        id: banners.id,
        title: banners.title,
        subtitle: banners.subtitle,
        imageFileId: banners.imageFileId,
        targetType: banners.targetType,
        targetId: banners.targetId,
        targetUrl: banners.targetUrl,
        serviceCategory: sql<string | null>`(CASE WHEN ${banners.targetType} = 'service' THEN (SELECT s.category FROM ${services} s WHERE s.id = ${banners.targetId}::uuid) END)`,
      })
      .from(banners)
      .where(publicWhere(q))
      .orderBy(asc(banners.sortOrder), asc(banners.createdAt), asc(banners.id))
      .limit(PUBLIC_LIMIT);
    const items = [];
    for (const r of rows) {
      const target = publicTarget(r);
      if (target) items.push({ id: r.id, title: r.title, subtitle: r.subtitle, imageUrl: imageUrl(r.imageFileId), target });
    }
    return { items };
  }

  /** +1 click on a shown banner; unknown or hidden ids are ignored (no oracle). */
  async click(id: string) {
    await this.db.execute(sql`UPDATE ${banners} SET clicks = clicks + 1 WHERE id = ${id} AND is_active`);
  }

  async impressions({ ids }: ImpressionsInput) {
    await this.db.execute(sql`UPDATE ${banners} SET impressions = impressions + 1 WHERE id = ANY(${sql.param(ids)}::uuid[]) AND is_active`);
  }

  // ───────── Helpers ─────────

  /**
   * The image, the category scope and the target must exist. On PATCH
   * (`stored` given) only values that changed are checked, so editing the
   * title of a banner whose provider was removed still works.
   */
  private async checkReferences(tx: Tx, b: BannerShape & { imageFileId: string }, stored: BannerRow | null) {
    const changed = <K extends keyof BannerRow>(k: K, v: unknown) => !stored || stored[k] !== v;
    const errors: string[] = [];

    if (changed('imageFileId', b.imageFileId)) {
      const [f] = await tx
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.id, b.imageFileId), eq(files.purpose, 'banner')))
        .limit(1);
      if (!f) errors.push('imageFileId: unknown file or not a banner image');
    }
    if (b.category !== null && changed('category', b.category) && !(await this.categoryList.get(b.category))) {
      errors.push('category: unknown category');
    }
    const targetChanged = changed('targetType', b.targetType) || changed('targetId', b.targetId);
    if (targetChanged && b.targetId !== null) {
      if (b.targetType === 'provider') {
        const [p] = await tx.select({ id: providers.id }).from(providers).where(eq(providers.id, b.targetId)).limit(1);
        if (!p) errors.push('targetId: unknown provider');
      } else if (b.targetType === 'service') {
        const [s] = await tx.select({ id: services.id }).from(services).where(eq(services.id, b.targetId)).limit(1);
        if (!s) errors.push('targetId: unknown service');
      } else if (b.targetType === 'category' && !(await this.categoryList.get(b.targetId))) {
        errors.push('targetId: unknown category');
      }
    }
    if (errors.length) throw new BadRequestException(errors);
  }

  /** Tells connected apps and dashboards to refetch, once `tx` commits. */
  private async changed(tx: DbOrTx) {
    await this.realtime.publish({ t: 'catalog.changed' }, tx);
  }
}

/** The stored banner with a PATCH applied, dropping values the new placement or target type can't keep. */
export function mergeBanner(stored: BannerShape, input: UpdateBannerInput): BannerShape {
  const placement = input.placement ?? stored.placement;
  const targetType = input.targetType ?? stored.targetType;
  const typeChanged = targetType !== stored.targetType;
  const keep = <T>(given: T | undefined, old: T | null, drop: boolean): T | null => (given !== undefined ? given : drop ? null : old);
  return {
    placement,
    category: keep(input.category, stored.category, placement !== 'category_top'),
    targetType,
    targetId: keep(input.targetId, stored.targetId, typeChanged || targetType === 'none' || targetType === 'url'),
    targetUrl: keep(input.targetUrl, stored.targetUrl, typeChanged || targetType !== 'url'),
    startsAt: input.startsAt !== undefined ? input.startsAt : stored.startsAt,
    endsAt: input.endsAt !== undefined ? input.endsAt : stored.endsAt,
  };
}

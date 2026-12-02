import { BadRequestException, ConflictException, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Subscription } from 'rxjs';
import { isUniqueViolation, pgErrorCode, type Database, type DbOrTx } from '../db/database.js';
import { categories, discountCodes, files } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { CreateCategoryInput, ReorderCategoriesInput, UpdateCategoryInput } from './categories.schemas.js';

export type Category = typeof categories.$inferSelect;
export type Actor = { id: string; ip?: string };

/** How long a cached copy is trusted; writes on any instance clear it at once (catalog.changed). */
const CACHE_MS = 60_000;

/**
 * Service categories: one small table read on almost every request (filters,
 * validation, names), so it is cached in memory. A write clears the cache on
 * every API instance through the realtime bus, which also tells connected
 * apps and dashboards to refetch.
 */
@Injectable()
export class CategoriesService implements OnModuleInit, OnModuleDestroy {
  private cache: { at: number; rows: Category[] } | null = null;
  private sub: Subscription | null = null;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeBus,
  ) {}

  onModuleInit() {
    this.sub = this.realtime.events$.subscribe((e) => {
      if (e.t === 'catalog.changed') this.cache = null;
    });
  }

  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  // ───────── Reads ─────────

  /** Every category (hidden included), in display order. */
  async all(): Promise<Category[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.rows;
    const rows = await this.db.select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.name));
    this.cache = { at: Date.now(), rows };
    return rows;
  }

  /** What the app shows: visible categories only. */
  async publicList() {
    return (await this.all())
      .filter((c) => c.isActive)
      .map((c) => ({ slug: c.slug, name: c.name, description: c.description, icon: c.icon, imageUrl: categoryImageUrl(c.imageFileId) }));
  }

  async get(slug: string) {
    return (await this.all()).find((c) => c.slug === slug) ?? null;
  }

  /** For writes that attach something new (a provider applying, a new service): the category must exist and be visible. */
  async requireActive(slug: string, field = 'category') {
    const c = await this.get(slug);
    if (!c || !c.isActive) throw new BadRequestException([`${field}: unknown or hidden category`]);
    return c;
  }

  /** For admin writes that may use hidden categories (coupons, moving things around). */
  async requireExisting(slug: string, field = 'category') {
    const c = await this.get(slug);
    if (!c) throw new BadRequestException([`${field}: unknown category`]);
    return c;
  }

  async names(): Promise<Record<string, string>> {
    return Object.fromEntries((await this.all()).map((c) => [c.slug, c.name]));
  }

  // ───────── Writes (dashboard, categories.manage) ─────────

  async create(actor: Actor, input: CreateCategoryInput) {
    if (input.imageFileId) await this.requireImage(input.imageFileId);
    const [last] = await this.db.select({ max: sql<number>`coalesce(max(${categories.sortOrder}), 0)::int` }).from(categories);
    try {
      const row = await this.db.transaction(async (tx) => {
        const [c] = await tx
          .insert(categories)
          .values({
            slug: input.slug,
            name: input.name,
            description: input.description ?? '',
            icon: input.icon,
            imageFileId: input.imageFileId ?? null,
            isActive: input.isActive,
            sortOrder: Math.min(32_000, (last?.max ?? 0) + 10), // new ones go last
          })
          .returning();
        await this.audit.record(
          { actorUserId: actor.id, action: 'admin.category_created', entityType: 'category', entityId: null, metadata: { slug: c.slug, name: c.name }, ip: actor.ip },
          tx,
        );
        await this.changed(tx);
        return c;
      });
      return row;
    } catch (error) {
      if (isUniqueViolation(error, 'categories_pkey')) throw new ConflictException({ message: 'A category with this slug already exists', code: 'category_slug_taken' });
      if (isUniqueViolation(error, 'categories_name_uq')) throw new ConflictException({ message: 'A category with this name already exists', code: 'category_name_taken' });
      throw error;
    }
  }

  async update(actor: Actor, slug: string, input: UpdateCategoryInput) {
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateCategoryInput;
    if (changes.imageFileId) await this.requireImage(changes.imageFileId);
    try {
      return await this.db.transaction(async (tx) => {
        const [c] = await tx.update(categories).set(changes).where(eq(categories.slug, slug)).returning();
        if (!c) throw new NotFoundException('Category not found');
        await this.audit.record(
          { actorUserId: actor.id, action: 'admin.category_updated', entityType: 'category', entityId: null, metadata: { slug, ...changes }, ip: actor.ip },
          tx,
        );
        await this.changed(tx);
        return c;
      });
    } catch (error) {
      if (isUniqueViolation(error, 'categories_name_uq')) throw new ConflictException({ message: 'A category with this name already exists', code: 'category_name_taken' });
      throw error;
    }
  }

  /** Sets the whole order at once (drag and drop). The list must name every category exactly once. */
  async reorder(actor: Actor, { slugs }: ReorderCategoriesInput) {
    const current = await this.db.select({ slug: categories.slug }).from(categories);
    const known = new Set(current.map((c) => c.slug));
    if (slugs.length !== known.size || slugs.some((s) => !known.has(s))) {
      throw new BadRequestException({ message: ['slugs: must list every category exactly once'], code: 'category_order_stale' });
    }
    await this.db.transaction(async (tx) => {
      // One UPDATE: position i → sort_order (i+1)*10, leaving room to insert between.
      await tx.execute(sql`
        UPDATE ${categories} AS c SET sort_order = (o.ord * 10)::smallint, updated_at = now()
        FROM unnest(${sql.param(slugs)}::text[]) WITH ORDINALITY AS o(slug, ord)
        WHERE c.slug = o.slug
      `);
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.categories_reordered', entityType: 'category', entityId: null, metadata: { slugs }, ip: actor.ip },
        tx,
      );
      await this.changed(tx);
    });
    return this.all();
  }

  /**
   * Deletes an empty category. One that still has providers or services
   * answers 409 (the database refuses it too): move its services and
   * providers first, or hide it instead.
   */
  async remove(actor: Actor, slug: string) {
    const [coupon] = await this.db
      .select({ code: discountCodes.code })
      .from(discountCodes)
      .where(sql`${slug} = ANY(${discountCodes.categories})`)
      .limit(1);
    if (coupon) throw new ConflictException({ message: `Category is used by discount code ${coupon.code}`, code: 'category_used_by_coupon', coupon: coupon.code });
    try {
      await this.db.transaction(async (tx) => {
        const deleted = await tx.delete(categories).where(eq(categories.slug, slug)).returning({ slug: categories.slug });
        if (deleted.length === 0) throw new NotFoundException('Category not found');
        await this.audit.record(
          { actorUserId: actor.id, action: 'admin.category_deleted', entityType: 'category', entityId: null, metadata: { slug }, ip: actor.ip },
          tx,
        );
        await this.changed(tx);
      });
    } catch (error) {
      if (pgErrorCode(error) === '23503') throw new ConflictException({ message: 'Category still has providers or services: move them first, or hide it', code: 'category_in_use' });
      throw error;
    }
  }

  /** A category picture must be an uploaded file with purpose category_image (any staff member's upload). */
  private async requireImage(fileId: string) {
    const [file] = await this.db
      .select({ id: files.id })
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.purpose, 'category_image')))
      .limit(1);
    if (!file) throw new BadRequestException(['imageFileId: unknown image']);
  }

  /** Clears every instance's cache and tells connected clients, once `tx` commits. */
  async changed(tx: DbOrTx) {
    this.cache = null;
    await this.realtime.publish({ t: 'catalog.changed' }, tx);
  }
}

/** Public URL of a category picture (relative to the API base, like every file), or null. */
export const categoryImageUrl = (fileId: string | null | undefined) => (fileId ? `/files/${fileId}` : null);

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, ilike, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { escapeLike } from '../common/text.js';
import { isUniqueViolation, pgErrorCode, type Database, type Tx } from '../db/database.js';
import { banners, providers, providerServices, services } from '../db/schema.js';
import { NotificationsService, type NewNotification } from '../notifications/notifications.service.js';
import { AuditService } from '../platform/audit.service.js';
import { CategoriesService } from '../categories/categories.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type {
  CreateServiceInput,
  MoveServicesInput,
  ProviderServicesInput,
  ServiceListQuery,
  ServiceProvidersInput,
  UpdateServiceInput,
} from './service-catalog.schemas.js';

export type Actor = { id: string; ip?: string };

const NAME_UNIQUE = 'services_category_name_uq';
const DUPLICATE_NAME = 'A service with this name already exists in this category';
const NOTIFY_KIND = 'services_updated';
const NOTIFY_TITLE = 'تحديث خدماتك';
const IN_USE = 'service_in_use';
const IN_USE_MESSAGE = 'لا يمكن حذف هذه الخدمة لأنها مرتبطة بسجلات يجب الاحتفاظ بها. أرشِف الخدمة بدلًا من حذفها.';

/**
 * The dashboard's services catalog: services per category and their
 * many-to-many assignment to providers. A provider only gets active services
 * of its own category; existing pairs are kept as-is (ON CONFLICT DO NOTHING).
 * Every write runs in one transaction with its audit row and the affected
 * owners' notifications.
 */
@Injectable()
export class ServiceCatalogService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly categories: CategoriesService,
    private readonly realtime: RealtimeBus,
  ) {}

  /** Tells every client these providers' services changed, once `tx` commits. */
  private async providersChanged(providerIds: Iterable<string>, tx: Tx) {
    for (const providerId of new Set(providerIds)) await this.realtime.publish({ t: 'provider.changed', providerId }, tx);
  }

  /** Columns of the `Service` response; `providersCount` is a correlated count (one query, no N+1). */
  private readonly serviceColumns = {
    id: services.id,
    category: services.category,
    name: services.name,
    description: services.description,
    isActive: services.isActive,
    sortOrder: services.sortOrder,
    providersCount: sql<number>`(SELECT count(*)::int FROM ${providerServices} WHERE ${providerServices.serviceId} = ${services.id})`,
    createdAt: services.createdAt,
    updatedAt: services.updatedAt,
  };

  // ───────── Reads ─────────

  async list(q: ServiceListQuery) {
    const { page, limit } = q;
    const where = (withCategory: boolean) => {
      const f: (SQL | undefined)[] = [];
      if (q.status === 'active') f.push(eq(services.isActive, true));
      if (q.status === 'archived') f.push(eq(services.isActive, false));
      if (withCategory && q.category) f.push(eq(services.category, q.category));
      if (q.q) {
        const pattern = `%${escapeLike(q.q)}%`;
        f.push(or(ilike(services.name, pattern), ilike(services.description, pattern)));
      }
      return and(...f);
    };
    const [items, [{ total }], categoryRows] = await Promise.all([
      this.db
        .select(this.serviceColumns)
        .from(services)
        .where(where(true))
        .orderBy(asc(services.category), asc(services.sortOrder), asc(services.name), asc(services.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(services).where(where(true)),
      // Per-category counts ignore the category filter (for the dashboard's category tabs).
      this.db
        .select({ category: services.category, n: sql<number>`count(*)::int` })
        .from(services)
        .where(where(false))
        .groupBy(services.category),
    ]);
    const countsByCategory: Record<string, number> = Object.fromEntries(categoryRows.map((r) => [r.category, r.n]));
    return { page, total, items, countsByCategory };
  }

  async get(id: string) {
    const [service] = await this.db.select(this.serviceColumns).from(services).where(eq(services.id, id)).limit(1);
    if (!service) throw new NotFoundException('Service not found');
    const assigned = await this.db
      .select({
        id: providers.id,
        displayName: providers.displayName,
        category: providers.category,
        city: providers.city,
        status: providers.status,
        assignedAt: providerServices.createdAt,
      })
      .from(providerServices)
      .innerJoin(providers, eq(providers.id, providerServices.providerId))
      .where(eq(providerServices.serviceId, id))
      .orderBy(desc(providerServices.createdAt), asc(providers.id));
    return { ...service, providers: assigned };
  }

  async providerServices(providerId: string) {
    const items = await this.db
      .select({ ...this.serviceColumns, assignedAt: providerServices.createdAt })
      .from(providerServices)
      .innerJoin(services, eq(services.id, providerServices.serviceId))
      .where(eq(providerServices.providerId, providerId))
      .orderBy(asc(services.sortOrder), asc(services.name), asc(services.id));
    if (items.length === 0) {
      const [p] = await this.db.select({ id: providers.id }).from(providers).where(eq(providers.id, providerId)).limit(1);
      if (!p) throw new NotFoundException('Provider not found');
    }
    return { items };
  }

  // ───────── Catalog writes ─────────

  async create(actor: Actor, input: CreateServiceInput) {
    await this.categories.requireActive(input.category);
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(services)
          .values({ category: input.category, name: input.name, description: input.description ?? '', sortOrder: input.sortOrder ?? 0 })
          .returning();
        await this.audit.record(
          {
            actorUserId: actor.id,
            action: 'admin.service_created',
            entityType: 'service',
            entityId: row.id,
            metadata: { category: row.category, name: row.name },
            ip: actor.ip,
          },
          tx,
        );
        return { ...row, providersCount: 0 };
      });
    } catch (error) {
      if (isUniqueViolation(error, NAME_UNIQUE)) throw new ConflictException(DUPLICATE_NAME);
      throw error;
    }
  }

  async update(actor: Actor, id: string, input: UpdateServiceInput) {
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateServiceInput;
    try {
      await this.db.transaction(async (tx) => {
        const updated = await tx.update(services).set(changes).where(eq(services.id, id)).returning({ id: services.id });
        if (updated.length === 0) throw new NotFoundException('Service not found');
        await this.audit.record(
          {
            actorUserId: actor.id,
            action: 'admin.service_updated',
            entityType: 'service',
            entityId: id,
            metadata: { fields: Object.keys(changes), ...(changes.isActive !== undefined ? { isActive: changes.isActive } : {}) },
            ip: actor.ip,
          },
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, NAME_UNIQUE)) throw new ConflictException(DUPLICATE_NAME);
      throw error;
    }
    const [service] = await this.db.select(this.serviceColumns).from(services).where(eq(services.id, id)).limit(1);
    if (!service) throw new NotFoundException('Service not found');
    return service;
  }

  /**
   * Hard-deletes a service. Only `provider_services` references a service by
   * foreign key (packages and bookings belong to a provider and never point at
   * the catalog), so its assignments are removed in the same transaction and
   * the affected owners notified. A banner that targets the service (a soft
   * reference by id) blocks the delete with 409 `service_in_use`, and so does
   * any foreign key that refuses it (23503): archive the service instead.
   */
  async remove(actor: Actor, id: string) {
    try {
      return await this.db.transaction(async (tx) => {
        const detached = await tx
          .delete(providerServices)
          .where(eq(providerServices.serviceId, id))
          .returning({ providerId: providerServices.providerId });
        const targetedByBanner = sql`EXISTS (SELECT 1 FROM ${banners} WHERE ${banners.targetType} = 'service' AND ${banners.targetId} = ${services.id}::text)`;
        const [deleted] = await tx
          .delete(services)
          .where(and(eq(services.id, id), sql`NOT ${targetedByBanner}`))
          .returning({ name: services.name, category: services.category });
        if (!deleted) {
          // Nothing deleted: the throw rolls the assignments back too.
          const [banner] = await tx
            .select({ id: banners.id, title: banners.title })
            .from(banners)
            .where(and(eq(banners.targetType, 'service'), eq(banners.targetId, id)))
            .limit(1);
          if (!banner) throw new NotFoundException('Service not found');
          throw new ConflictException({
            message: `لا يمكن حذف هذه الخدمة لأن البانر «${banner.title}» يشير إليها. غيّر هدف البانر، أو أرشِف الخدمة بدلًا من حذفها.`,
            code: IN_USE,
            usedBy: 'banner',
            bannerId: banner.id,
          });
        }

        const providerIds = detached.map((d) => d.providerId);
        await this.audit.record(
          {
            actorUserId: actor.id,
            action: 'admin.service_deleted',
            entityType: 'service',
            entityId: id,
            metadata: { category: deleted.category, name: deleted.name, detachedAssignments: providerIds.length, providerIds },
            ip: actor.ip,
          },
          tx,
        );
        if (providerIds.length > 0) {
          const owners = await tx.select({ ownerUserId: providers.ownerUserId }).from(providers).where(inArray(providers.id, providerIds));
          const notes: NewNotification[] = [...new Set(owners.map((o) => o.ownerUserId))].map((userId) => ({
            userId,
            role: 'provider',
            kind: NOTIFY_KIND,
            title: NOTIFY_TITLE,
            body: `حذفت إدارة جزل خدمة «${deleted.name}» فأُزيلت من خدماتك`,
          }));
          await this.notifications.notify(notes, tx);
        }
        await this.categories.changed(tx);
        await this.providersChanged(providerIds, tx);
        return { id, detachedAssignments: providerIds.length };
      });
    } catch (error) {
      if (pgErrorCode(error) === '23503') throw new ConflictException({ message: IN_USE_MESSAGE, code: IN_USE });
      throw error;
    }
  }

  // ───────── Moving services between categories ─────────

  /**
   * Moves services to another category in one transaction: the services
   * (rows locked), their providers' assignments that no longer fit (removed
   * unless `providers: "keep"`), the audit row, a notification to each
   * affected provider, and a live `catalog.updated` to every client.
   * A name already used in the target category stops the whole move (409).
   * With `dryRun`, nothing is written: the answer says what would happen.
   */
  async move(actor: Actor, input: MoveServicesInput) {
    const target = await this.categories.requireExisting(input.toCategory, 'toCategory');
    if (input.fromCategory) await this.categories.requireExisting(input.fromCategory, 'fromCategory');

    const run = async (tx: Tx) => {
      const which: SQL[] = [];
      if (input.serviceIds?.length) which.push(inArray(services.id, input.serviceIds));
      if (input.fromCategory) which.push(eq(services.category, input.fromCategory));
      const moving = await tx
        .select({ id: services.id, name: services.name, category: services.category })
        .from(services)
        .where(and(or(...which), ne(services.category, target.slug)))
        .for('update');
      if (input.serviceIds?.length) {
        const found = new Set(moving.map((s) => s.id));
        const [{ already }] = await tx
          .select({ already: sql<number>`count(*)::int` })
          .from(services)
          .where(and(inArray(services.id, input.serviceIds), eq(services.category, target.slug)));
        const missing = input.serviceIds.length - found.size - already;
        if (missing > 0 && !input.fromCategory) throw new NotFoundException('Service not found');
      }
      const ids = moving.map((s) => s.id);
      const base = { toCategory: target.slug, services: ids.length, detachedAssignments: 0, affectedProviders: 0, conflicts: [] as string[] };
      if (ids.length === 0) return base;

      // Same name already in the target, or two moving services with one name.
      const names = moving.map((s) => s.name);
      const clash = await tx
        .select({ name: services.name })
        .from(services)
        .where(and(eq(services.category, target.slug), inArray(services.name, names)));
      const seen = new Set<string>();
      const dupes = names.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
      const conflicts = [...new Set([...clash.map((c) => c.name), ...dupes])];

      // Assignments of providers outside the target category.
      const misfits = await tx
        .select({ providerId: providerServices.providerId, serviceId: providerServices.serviceId, ownerUserId: providers.ownerUserId })
        .from(providerServices)
        .innerJoin(providers, eq(providers.id, providerServices.providerId))
        .where(and(inArray(providerServices.serviceId, ids), ne(providers.category, target.slug)));
      const detach = input.providers === 'detach' ? misfits : [];
      const report = {
        ...base,
        conflicts,
        detachedAssignments: detach.length,
        affectedProviders: new Set(detach.map((m) => m.providerId)).size,
        /** Assignments that stay although the provider is in another category (`providers: "keep"`). */
        keptOutsideCategory: input.providers === 'keep' ? misfits.length : 0,
      };
      if (input.dryRun) return report;
      if (conflicts.length > 0) {
        throw new ConflictException({ message: `Services with these names already exist in the target category: ${conflicts.join('، ')}`, code: 'service_name_conflict', conflicts });
      }

      await tx.update(services).set({ category: target.slug, updatedAt: new Date() }).where(inArray(services.id, ids));
      if (detach.length > 0) {
        await tx
          .delete(providerServices)
          .where(
            and(
              inArray(providerServices.serviceId, ids),
              inArray(providerServices.providerId, [...new Set(detach.map((d) => d.providerId))]),
              sql`${providerServices.providerId} IN (SELECT ${providers.id} FROM ${providers} WHERE ${providers.category} <> ${target.slug})`,
            ),
          );
        const nameOf = new Map(moving.map((s) => [s.id, s.name]));
        const byOwner = new Map<string, string[]>();
        for (const d of detach) byOwner.set(d.ownerUserId, [...(byOwner.get(d.ownerUserId) ?? []), nameOf.get(d.serviceId) ?? '']);
        const notes: NewNotification[] = [...byOwner].map(([userId, list]) => ({
          userId,
          role: 'provider',
          kind: NOTIFY_KIND,
          title: NOTIFY_TITLE,
          body: `نُقلت ${list.length === 1 ? `خدمة «${list[0]}»` : `${list.length} خدمات`} إلى قسم «${target.name}» فأُزيلت من خدماتك${input.reason ? `: ${input.reason}` : ''}`,
        }));
        await this.notifications.notify(notes, tx);
      }
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.services_moved',
          entityType: 'service',
          entityId: ids.length === 1 ? ids[0] : null,
          metadata: {
            serviceIds: ids,
            from: [...new Set(moving.map((s) => s.category))],
            to: target.slug,
            providers: input.providers,
            detachedAssignments: detach.length,
            reason: input.reason,
          },
          ip: actor.ip,
        },
        tx,
      );
      await this.categories.changed(tx);
      await this.providersChanged(detach.map((d) => d.providerId), tx);
      return report;
    };

    try {
      return await this.db.transaction(run);
    } catch (error) {
      if (isUniqueViolation(error, NAME_UNIQUE)) throw new ConflictException({ message: 'A service with this name already exists in the target category', code: 'service_name_conflict' });
      throw error;
    }
  }

  // ───────── Assignments ─────────

  /** Adds/removes providers of one service. */
  async updateServiceProviders(actor: Actor, serviceId: string, input: ServiceProvidersInput) {
    const add = input.add ?? [];
    const remove = input.remove ?? [];
    return this.db.transaction(async (tx) => {
      const [service] = await tx
        .select({ id: services.id, name: services.name, category: services.category, isActive: services.isActive })
        .from(services)
        .where(eq(services.id, serviceId))
        .limit(1);
      if (!service) throw new NotFoundException('Service not found');

      let added: string[] = [];
      if (add.length > 0) {
        // Eligible: exists and not rejected, and either already assigned (no-op) or a valid new pair
        // (provider in the service's category, service active).
        const alreadyAssigned = sql`EXISTS (SELECT 1 FROM ${providerServices} WHERE ${providerServices.providerId} = ${providers.id} AND ${providerServices.serviceId} = ${serviceId})`;
        const newPairOk = service.isActive ? sql`${providers.category} = ${service.category}` : sql`false`;
        const eligible = await tx
          .select({ id: providers.id })
          .from(providers)
          .where(and(inArray(providers.id, add), ne(providers.status, 'rejected'), or(alreadyAssigned, newPairOk)));
        const ok = new Set(eligible.map((r) => r.id));
        const offending = add.filter((id) => !ok.has(id));
        if (offending.length > 0) {
          throw new BadRequestException([
            service.isActive
              ? `Providers not found, rejected, or not in the service's category (${service.category}): ${offending.join(', ')}`
              : `Service is archived; it cannot be assigned to: ${offending.join(', ')}`,
          ]);
        }
        const inserted = await tx
          .insert(providerServices)
          .values(add.map((providerId) => ({ providerId, serviceId, assignedBy: actor.id })))
          .onConflictDoNothing()
          .returning({ providerId: providerServices.providerId });
        added = inserted.map((r) => r.providerId);
      }

      let removed: string[] = [];
      if (remove.length > 0) {
        const deleted = await tx
          .delete(providerServices)
          .where(and(eq(providerServices.serviceId, serviceId), inArray(providerServices.providerId, remove)))
          .returning({ providerId: providerServices.providerId });
        removed = deleted.map((r) => r.providerId);
      }

      if (added.length + removed.length === 0) return { added: 0, removed: 0 }; // nothing changed: no audit row, no notification

      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.service_assignments',
          entityType: 'service',
          entityId: serviceId,
          metadata: { added, removed, reason: input.reason },
          ip: actor.ip,
        },
        tx,
      );
      const owners = await tx
        .select({ id: providers.id, ownerUserId: providers.ownerUserId })
        .from(providers)
        .where(inArray(providers.id, [...added, ...removed]));
      const addedSet = new Set(added);
      const notes: NewNotification[] = owners.map((p) => ({
        userId: p.ownerUserId,
        role: 'provider',
        kind: NOTIFY_KIND,
        title: NOTIFY_TITLE,
        body: `${addedSet.has(p.id) ? 'أُضيفت إلى خدماتك' : 'أُزيلت من خدماتك'} خدمة «${service.name}»: ${input.reason}`,
      }));
      await this.notifications.notify(notes, tx);
      await this.providersChanged([...added, ...removed], tx);
      return { added: added.length, removed: removed.length };
    });
  }

  /** Replaces a provider's full set of services. */
  async replaceProviderServices(actor: Actor, providerId: string, input: ProviderServicesInput) {
    const wanted = input.serviceIds;
    return this.db.transaction(async (tx) => {
      // Row lock: concurrent replaces of the same provider run one after the other.
      const [provider] = await tx
        .select({ id: providers.id, ownerUserId: providers.ownerUserId, status: providers.status, category: providers.category })
        .from(providers)
        .where(eq(providers.id, providerId))
        .limit(1)
        .for('update');
      if (!provider) throw new NotFoundException('Provider not found');
      if (provider.status === 'rejected') throw new BadRequestException(['Services cannot be assigned to a rejected provider']);

      const currentRows = await tx
        .select({ serviceId: providerServices.serviceId })
        .from(providerServices)
        .where(eq(providerServices.providerId, providerId));
      const current = new Set(currentRows.map((r) => r.serviceId));
      const wantedSet = new Set(wanted);
      const toAdd = wanted.filter((id) => !current.has(id));
      const toRemove = [...current].filter((id) => !wantedSet.has(id));

      let added: string[] = [];
      if (toAdd.length > 0) {
        const valid = await tx
          .select({ id: services.id })
          .from(services)
          .where(and(inArray(services.id, toAdd), eq(services.isActive, true), eq(services.category, provider.category)));
        const ok = new Set(valid.map((r) => r.id));
        const offending = toAdd.filter((id) => !ok.has(id));
        if (offending.length > 0) {
          throw new BadRequestException([
            `Services not found, archived, or not in the provider's category (${provider.category}): ${offending.join(', ')}`,
          ]);
        }
        const inserted = await tx
          .insert(providerServices)
          .values(toAdd.map((serviceId) => ({ providerId, serviceId, assignedBy: actor.id })))
          .onConflictDoNothing()
          .returning({ serviceId: providerServices.serviceId });
        added = inserted.map((r) => r.serviceId);
      }

      let removed: string[] = [];
      if (toRemove.length > 0) {
        const deleted = await tx
          .delete(providerServices)
          .where(and(eq(providerServices.providerId, providerId), inArray(providerServices.serviceId, toRemove)))
          .returning({ serviceId: providerServices.serviceId });
        removed = deleted.map((r) => r.serviceId);
      }

      if (added.length + removed.length === 0) return { added: 0, removed: 0 };

      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'admin.provider_services',
          entityType: 'provider',
          entityId: providerId,
          metadata: { added, removed, reason: input.reason },
          ip: actor.ip,
        },
        tx,
      );
      await this.notifications.notify(
        {
          userId: provider.ownerUserId,
          role: 'provider',
          kind: NOTIFY_KIND,
          title: NOTIFY_TITLE,
          body: `حدّثت إدارة جزل خدماتك (إضافة ${added.length}، إزالة ${removed.length}): ${input.reason}`,
        },
        tx,
      );
      await this.providersChanged([providerId], tx);
      return { added: added.length, removed: removed.length };
    });
  }
}


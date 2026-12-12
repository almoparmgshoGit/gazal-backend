import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, ilike, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { escapeLike } from '../common/text.js';
import type { Database } from '../db/database.js';
import { bookings, providers, reviews, users } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { AdminReviewListQuery } from './admin-ops.schemas.js';

type Actor = { id: string; ip?: string };

/**
 * Review moderation. Hiding a review removes it from the catalog and from
 * the provider's rating (rating_sum/rating_count); unhiding adds it back.
 * Each is one guarded UPDATE on `hidden_at`, so repeating it can't count
 * a rating twice.
 */
@Injectable()
export class AdminReviewsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeBus,
  ) {}

  async list(q: AdminReviewListQuery) {
    const { page, limit } = q;
    const filters: (SQL | undefined)[] = [];
    if (q.visibility === 'visible') filters.push(isNull(reviews.hiddenAt));
    if (q.visibility === 'hidden') filters.push(isNotNull(reviews.hiddenAt));
    if (q.providerId) filters.push(eq(reviews.providerId, q.providerId));
    if (q.rating) filters.push(eq(reviews.rating, q.rating));
    if (q.withComment === true) filters.push(ne(reviews.comment, ''));
    if (q.withComment === false) filters.push(eq(reviews.comment, ''));
    if (q.q) {
      const pattern = `%${escapeLike(q.q)}%`;
      filters.push(
        or(ilike(reviews.comment, pattern), ilike(users.name, pattern), ilike(providers.displayName, pattern), ilike(bookings.code, pattern)),
      );
    }
    const where = and(...filters);

    // Sort keys come from a fixed list, never from the client's text.
    const order = {
      newest: [desc(reviews.createdAt)],
      oldest: [asc(reviews.createdAt)],
      lowest: [asc(reviews.rating), desc(reviews.createdAt)],
      highest: [desc(reviews.rating), desc(reviews.createdAt)],
    }[q.sort];

    // The summary covers one provider when the list is scoped to one, otherwise the platform.
    const scope = q.providerId ? eq(reviews.providerId, q.providerId) : undefined;
    const moderator = alias(users, 'moderator');

    const [rows, [{ total }], [summary], dist] = await Promise.all([
      this.db
        .select({
          r: reviews,
          authorName: users.name,
          providerName: providers.displayName,
          providerCategory: providers.category,
          bookingCode: bookings.code,
          eventDate: bookings.eventDate,
          moderatorName: moderator.name,
        })
        .from(reviews)
        .innerJoin(users, eq(users.id, reviews.customerId))
        .innerJoin(providers, eq(providers.id, reviews.providerId))
        .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
        .leftJoin(moderator, eq(moderator.id, reviews.hiddenBy))
        .where(where)
        .orderBy(...order, desc(reviews.id))
        .limit(limit)
        .offset((page - 1) * limit),
      // Same joins as the page: the search filter reads the customer, provider and booking.
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(reviews)
        .innerJoin(users, eq(users.id, reviews.customerId))
        .innerJoin(providers, eq(providers.id, reviews.providerId))
        .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
        .where(where),
      // Average, distribution and "with comment" count visible reviews only (what customers see).
      this.db
        .select({
          visible: sql<number>`count(*) FILTER (WHERE ${reviews.hiddenAt} IS NULL)::int`,
          hidden: sql<number>`count(*) FILTER (WHERE ${reviews.hiddenAt} IS NOT NULL)::int`,
          withComment: sql<number>`count(*) FILTER (WHERE ${reviews.hiddenAt} IS NULL AND ${reviews.comment} <> '')::int`,
          average: sql<number | null>`round(avg(${reviews.rating}) FILTER (WHERE ${reviews.hiddenAt} IS NULL), 1)::float8`,
        })
        .from(reviews)
        .where(scope),
      this.db
        .select({ rating: reviews.rating, n: sql<number>`count(*)::int` })
        .from(reviews)
        .where(and(isNull(reviews.hiddenAt), scope))
        .groupBy(reviews.rating),
    ]);
    const d = Object.fromEntries(dist.map((r) => [r.rating, r.n])) as Record<number, number>;
    return {
      page,
      limit,
      total,
      summary: {
        scope: q.providerId ? ('provider' as const) : ('platform' as const),
        average: summary.average,
        visible: summary.visible,
        hidden: summary.hidden,
        withComment: summary.withComment,
        distribution: { 5: d[5] ?? 0, 4: d[4] ?? 0, 3: d[3] ?? 0, 2: d[2] ?? 0, 1: d[1] ?? 0 },
      },
      items: rows.map(({ r, authorName, providerName, providerCategory, bookingCode, eventDate, moderatorName }) => ({
        id: r.id,
        rating: r.rating,
        tags: r.tags,
        comment: r.comment,
        anonymous: r.anonymous,
        // Admins see the real author; `shownAs` is what customers see.
        author: { id: r.customerId, name: authorName, initial: authorName[0] ?? 'ع' },
        shownAs: r.anonymous ? 'عميل جزل' : (authorName.split(' ')[0] ?? ''),
        provider: { id: r.providerId, name: providerName, category: providerCategory },
        booking: { id: r.bookingId, code: bookingCode, eventDate },
        hidden: r.hiddenAt !== null,
        hiddenAt: r.hiddenAt,
        hiddenReason: r.hiddenReason,
        hiddenBy: r.hiddenAt && r.hiddenBy ? { id: r.hiddenBy, name: moderatorName } : null,
        createdAt: r.createdAt,
      })),
    };
  }

  async hide(actor: Actor, id: string, reason: string) {
    return this.db.transaction(async (tx) => {
      const [r] = await tx
        .update(reviews)
        .set({ hiddenAt: new Date(), hiddenBy: actor.id, hiddenReason: reason })
        .where(and(eq(reviews.id, id), isNull(reviews.hiddenAt)))
        .returning();
      if (!r) await this.explain(tx, id, 'hidden');
      await tx
        .update(providers)
        // The exact inverse of unhide (and of rate()): a floor here would hide drift on the way
        // down and inflate the average on the way back up.
        .set({ ratingSum: sql`${providers.ratingSum} - ${r.rating}`, ratingCount: sql`${providers.ratingCount} - 1` })
        .where(eq(providers.id, r.providerId));
      await this.realtime.publish({ t: 'provider.changed', providerId: r.providerId }, tx); // rating and reviews changed
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.review_hidden', entityType: 'review', entityId: id, metadata: { reason, rating: r.rating, providerId: r.providerId }, ip: actor.ip },
        tx,
      );
      return { id: r.id, hidden: true, hiddenAt: r.hiddenAt, hiddenReason: r.hiddenReason };
    });
  }

  async unhide(actor: Actor, id: string) {
    return this.db.transaction(async (tx) => {
      const [r] = await tx
        .update(reviews)
        .set({ hiddenAt: null, hiddenBy: null, hiddenReason: null })
        .where(and(eq(reviews.id, id), isNotNull(reviews.hiddenAt)))
        .returning();
      if (!r) await this.explain(tx, id, 'visible');
      await tx
        .update(providers)
        .set({ ratingSum: sql`${providers.ratingSum} + ${r.rating}`, ratingCount: sql`${providers.ratingCount} + 1` })
        .where(eq(providers.id, r.providerId));
      await this.realtime.publish({ t: 'provider.changed', providerId: r.providerId }, tx); // rating and reviews changed
      await this.audit.record(
        { actorUserId: actor.id, action: 'admin.review_unhidden', entityType: 'review', entityId: id, metadata: { rating: r.rating, providerId: r.providerId }, ip: actor.ip },
        tx,
      );
      return { id: r.id, hidden: false, hiddenAt: null, hiddenReason: null };
    });
  }

  private async explain(tx: Parameters<Parameters<Database['transaction']>[0]>[0], id: string, state: 'hidden' | 'visible'): Promise<never> {
    const [exists] = await tx.select({ id: reviews.id }).from(reviews).where(eq(reviews.id, id)).limit(1);
    if (!exists) throw new NotFoundException('Review not found');
    throw new ConflictException(`Review is already ${state}`);
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { toSar } from '../common/money.js';
import { pageQuery, type PageQuery } from '../common/schemas.js';
import { escapeLike } from '../common/text.js';
import { addDays, dateSchema, dayOfWeek, todayInRiyadh } from '../common/time.js';
import type { Database } from '../db/database.js';
import {
  bookings,
  providerAddOns,
  providerBusyDates,
  providerGallery,
  providerPackages,
  providers,
  providerSchedule,
  reviews,
  users,
} from '../db/schema.js';
import { categorySlugSchema } from '../categories/categories.schemas.js';

/** How far ahead `date` may look: the same window a provider can mark busy days in. */
const MAX_DAYS_AHEAD = 365;

export const listProvidersQuery = pageQuery
  .extend({
    category: categorySlugSchema.optional(),
    gender: z.enum(['men', 'women']).optional(),
    city: z.string().trim().min(1).max(60).optional(),
    q: z.string().trim().min(1).max(60).optional(),
    minRating: z.coerce.number().min(0).max(5).optional(),
    maxPrice: z.coerce.number().min(0).max(1_000_000).optional(),
    sort: z.enum(['rating', 'price_asc', 'price_desc', 'newest']).default('rating'),
    /**
     * A staff request (qahwaji teams): only staff-priced providers whose capacity
     * covers it, each with the estimated price for it. Same bounds as a booking.
     */
    qahwajiCount: z.coerce.number().int().min(0).max(100).optional(),
    sabbabCount: z.coerce.number().int().min(0).max(200).optional(),
    /** Event day (Riyadh, YYYY-MM-DD): hides providers who are busy, booked or off that day. */
    date: dateSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.qahwajiCount !== undefined || v.sabbabCount !== undefined) && (v.qahwajiCount ?? 0) + (v.sabbabCount ?? 0) < 1) {
      ctx.addIssue({ code: 'custom', path: ['qahwajiCount'], message: 'request at least one staff member' });
    }
    if (v.date !== undefined) {
      const today = todayInRiyadh();
      if (v.date < today || v.date > addDays(today, MAX_DAYS_AHEAD)) {
        ctx.addIssue({ code: 'custom', path: ['date'], message: 'must be within the next year' });
      }
    }
  });
export type ListProvidersQuery = z.infer<typeof listProvidersQuery>;

const CONFIRMED = ['accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed'] as const;

@Injectable()
export class CatalogService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  /** The lowest price a customer can book: cheapest active package, or one staff member. */
  private readonly startingPrice = sql<number>`CASE WHEN ${providers.pricingModel} = 'staff_capacity'
      THEN LEAST(NULLIF(${providers.qahwajiUnitPrice}, 0), NULLIF(${providers.sabbabUnitPrice}, 0))
      ELSE (SELECT MIN(${providerPackages.price}) FROM ${providerPackages}
            WHERE ${providerPackages.providerId} = ${providers.id} AND ${providerPackages.isActive}) END`;

  private readonly rating = sql<number>`CASE WHEN ${providers.ratingCount} > 0
      THEN ${providers.ratingSum}::numeric / ${providers.ratingCount} ELSE 0 END`;

  async list(query: ListProvidersQuery) {
    const filters: (SQL | undefined)[] = [eq(providers.status, 'approved')];
    if (query.category) filters.push(eq(providers.category, query.category));
    if (query.gender) filters.push(inArray(providers.gender, [query.gender, 'both']));
    if (query.city) filters.push(eq(providers.city, query.city));
    if (query.q) {
      const pattern = `%${escapeLike(query.q)}%`;
      filters.push(or(ilike(providers.displayName, pattern), ilike(providers.bio, pattern)));
    }
    if (query.minRating !== undefined) filters.push(gte(this.rating, query.minRating));

    // A staff request: the same capacity rule POST /bookings enforces, and a price for every role asked for.
    const staff = staffRequest(query);
    let price: SQL<number> = this.startingPrice;
    let estimatedPrice: SQL<number> | undefined;
    if (staff) {
      filters.push(
        eq(providers.pricingModel, 'staff_capacity'),
        gte(providers.qahwajiCapacity, staff.qahwajiCount),
        gte(providers.sabbabCapacity, staff.sabbabCount),
      );
      if (staff.qahwajiCount > 0) filters.push(gt(providers.qahwajiUnitPrice, 0));
      if (staff.sabbabCount > 0) filters.push(gt(providers.sabbabUnitPrice, 0));
      // Halalas, before service fee / VAT / add-ons (POST /bookings/quote gives the final price).
      estimatedPrice = sql<number>`(${providers.qahwajiUnitPrice}::bigint * ${staff.qahwajiCount}::int + ${providers.sabbabUnitPrice}::bigint * ${staff.sabbabCount}::int)`;
      price = estimatedPrice;
    }
    if (query.maxPrice !== undefined) filters.push(lte(price, Math.round(query.maxPrice * 100)));

    // Free on the day: the same checks POST /bookings makes (busy day, a confirmed booking, day off).
    if (query.date) {
      filters.push(
        sql`NOT EXISTS (SELECT 1 FROM ${providerBusyDates} WHERE ${providerBusyDates.providerId} = ${providers.id} AND ${providerBusyDates.date} = ${query.date})`,
        sql`NOT EXISTS (SELECT 1 FROM ${bookings} WHERE ${bookings.providerId} = ${providers.id} AND ${bookings.eventDate} = ${query.date} AND ${inArray(bookings.status, [...CONFIRMED])})`,
        sql`NOT EXISTS (SELECT 1 FROM ${providerSchedule} WHERE ${providerSchedule.providerId} = ${providers.id} AND ${providerSchedule.dayOfWeek} = ${dayOfWeek(query.date)} AND NOT ${providerSchedule.enabled})`,
      );
    }

    // Sort keys come from a fixed list, never from the client's text.
    const order = {
      rating: [desc(this.rating), desc(providers.ratingCount)],
      price_asc: [asc(price)],
      // Postgres sorts NULLs first on DESC: a provider without a price goes last, as it does on ASC.
      price_desc: [sql`${price} DESC NULLS LAST`],
      newest: [desc(providers.approvedAt)],
    }[query.sort];

    const where = and(...filters);
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: providers.id,
          displayName: providers.displayName,
          category: providers.category,
          gender: providers.gender,
          city: providers.city,
          coverFileId: providers.coverFileId,
          pricingModel: providers.pricingModel,
          ratingSum: providers.ratingSum,
          ratingCount: providers.ratingCount,
          startingPrice: this.startingPrice,
          qahwajiCapacity: providers.qahwajiCapacity,
          qahwajiUnitPrice: providers.qahwajiUnitPrice,
          sabbabCapacity: providers.sabbabCapacity,
          sabbabUnitPrice: providers.sabbabUnitPrice,
          estimatedPrice: estimatedPrice ?? sql<number | null>`NULL`,
        })
        .from(providers)
        .where(where)
        .orderBy(...order, asc(providers.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      this.db.select({ total: sql<number>`count(*)::int` }).from(providers).where(where),
    ]);

    return {
      page: query.page,
      /** All matches across pages (e.g. "12 teams available"). */
      total: Number(total),
      items: rows.map(({ ratingSum, ratingCount, startingPrice, estimatedPrice: estimate, ...row }) => {
        const { qahwajiCapacity, qahwajiUnitPrice, sabbabCapacity, sabbabUnitPrice, ...p } = row;
        return {
          ...p,
          rating: ratingCount ? round1(ratingSum / ratingCount) : null,
          reviewsCount: ratingCount,
          startingPrice: startingPrice == null ? null : toSar(Number(startingPrice)),
          // Public offer terms only (also on GET /providers/:id): capacity and unit prices.
          staffConfig:
            p.pricingModel === 'staff_capacity'
              ? { qahwajiCapacity, qahwajiUnitPrice: toSar(qahwajiUnitPrice), sabbabCapacity, sabbabUnitPrice: toSar(sabbabUnitPrice) }
              : null,
          // Staff requests only: qahwajiCount x qahwaji price + sabbabCount x sabbab price, before fees and VAT.
          estimatedPrice: estimate == null ? null : toSar(Number(estimate)),
        };
      }),
    };
  }

  async details(providerId: string) {
    const [p] = await this.db
      .select()
      .from(providers)
      .where(and(eq(providers.id, providerId), eq(providers.status, 'approved')))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');

    const [packages, addOns, gallery, [{ completed }]] = await Promise.all([
      this.db
        .select()
        .from(providerPackages)
        .where(and(eq(providerPackages.providerId, p.id), eq(providerPackages.isActive, true)))
        .orderBy(asc(providerPackages.price)),
      this.db
        .select()
        .from(providerAddOns)
        .where(
          and(
            eq(providerAddOns.providerId, p.id),
            eq(providerAddOns.isActive, true),
            eq(providerAddOns.hiddenFromCustomer, false),
          ),
        ),
      this.db
        .select({ fileId: providerGallery.fileId })
        .from(providerGallery)
        .where(eq(providerGallery.providerId, p.id))
        .orderBy(asc(providerGallery.sortOrder)),
      this.db
        .select({ completed: sql<number>`count(*)::int` })
        .from(bookings)
        .where(and(eq(bookings.providerId, p.id), eq(bookings.status, 'completed'))),
    ]);

    return {
      id: p.id,
      displayName: p.displayName,
      category: p.category,
      gender: p.gender,
      subCategories: p.subCategories,
      city: p.city,
      bio: p.bio,
      coverFileId: p.coverFileId,
      galleryFileIds: gallery.map((g) => g.fileId),
      verified: true,
      rating: p.ratingCount ? round1(p.ratingSum / p.ratingCount) : null,
      reviewsCount: p.ratingCount,
      completedBookings: completed,
      pricingModel: p.pricingModel,
      // Only bookable offers: a staff-priced provider's packages can't be booked, so they're never shown.
      packages:
        p.pricingModel === 'packages'
          ? packages.map((k) => ({ id: k.id, name: k.name, hours: k.hours, price: toSar(k.price), description: k.description }))
          : [],
      staffConfig:
        p.pricingModel === 'staff_capacity'
          ? {
              qahwajiCapacity: p.qahwajiCapacity,
              qahwajiUnitPrice: toSar(p.qahwajiUnitPrice),
              sabbabCapacity: p.sabbabCapacity,
              sabbabUnitPrice: toSar(p.sabbabUnitPrice),
            }
          : null,
      addOns: addOns.map((a) => ({ id: a.id, name: a.name, quantityLabel: a.quantityLabel, price: toSar(a.price) })),
    };
  }

  /** Unavailable days for the next 90 days: busy days and confirmed bookings (no booking details). */
  async availability(providerId: string) {
    const [p] = await this.db
      .select({ id: providers.id })
      .from(providers)
      .where(and(eq(providers.id, providerId), eq(providers.status, 'approved')))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');
    const from = todayInRiyadh();
    const to = addDays(from, 90);
    const [busy, booked, schedule] = await Promise.all([
      this.db
        .select({ date: providerBusyDates.date })
        .from(providerBusyDates)
        .where(and(eq(providerBusyDates.providerId, p.id), gte(providerBusyDates.date, from), lte(providerBusyDates.date, to))),
      this.db
        .select({ date: bookings.eventDate })
        .from(bookings)
        .where(
          and(
            eq(bookings.providerId, p.id),
            inArray(bookings.status, [...CONFIRMED]),
            gte(bookings.eventDate, from),
            lte(bookings.eventDate, to),
          ),
        ),
      this.db
        .select({ dayOfWeek: providerSchedule.dayOfWeek, enabled: providerSchedule.enabled, fromTime: providerSchedule.fromTime, toTime: providerSchedule.toTime })
        .from(providerSchedule)
        .where(eq(providerSchedule.providerId, p.id))
        .orderBy(asc(providerSchedule.dayOfWeek)),
    ]);
    const unavailable = [...new Set([...busy.map((b) => b.date), ...booked.map((b) => b.date)])].sort();
    // Weekly hours: a request must start on an enabled day, at or after fromTime and before toTime.
    // An empty list means the provider hasn't set hours (any day/time is accepted).
    return { from, to, unavailableDates: unavailable, weeklySchedule: schedule };
  }

  async reviews(providerId: string, { page, limit }: PageQuery) {
    const rows = await this.db
      .select({ review: reviews, authorName: users.name, eventDate: bookings.eventDate })
      .from(reviews)
      .innerJoin(providers, eq(providers.id, reviews.providerId))
      .innerJoin(users, eq(users.id, reviews.customerId))
      .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
      .where(and(eq(reviews.providerId, providerId), eq(providers.status, 'approved'), isNull(reviews.hiddenAt)))
      .orderBy(desc(reviews.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return {
      page,
      items: rows.map(({ review, authorName, eventDate }) => {
        // Anonymous reviews never carry the author's name; others show the first name only.
        const shown = review.anonymous ? 'عميل جزل' : authorName.split(' ')[0];
        return {
          id: review.id,
          authorName: shown,
          authorInitial: shown[0] ?? 'ع',
          rating: review.rating,
          tags: review.tags,
          comment: review.comment,
          eventDate,
          createdAt: review.createdAt,
        };
      }),
    };
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** The staff counts of a qahwaji-team request, or null for ordinary browsing. */
export function staffRequest(query: Pick<ListProvidersQuery, 'qahwajiCount' | 'sabbabCount'>) {
  if (query.qahwajiCount === undefined && query.sabbabCount === undefined) return null;
  return { qahwajiCount: query.qahwajiCount ?? 0, sabbabCount: query.sabbabCount ?? 0 };
}

import { BadRequestException, ConflictException, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { asc, eq, sql } from 'drizzle-orm';
import type { Subscription } from 'rxjs';
import { isUniqueViolation, pgErrorCode, type Database, type DbOrTx } from '../db/database.js';
import { cities, countries } from '../db/schema.js';
import { AuditService } from '../platform/audit.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type {
  AdminCityListQuery,
  BulkCitiesInput,
  CreateCityInput,
  CreateCountryInput,
  UpdateCityInput,
  UpdateCountryInput,
} from './locations.schemas.js';

export type Country = typeof countries.$inferSelect;
export type City = typeof cities.$inferSelect;
export type Actor = { id: string; ip?: string };

const CACHE_MS = 60_000;

/** Arabic search that ignores hamza forms, tā marbūṭa and alif maqṣūra. */
const fold = (s: string) =>
  s
    .trim()
    .replace(/[ً-ْـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase();

/**
 * Countries and cities, managed from the dashboard. Read on every sign-in
 * code request (is this number's country on?) and by the app's pickers, so
 * both small tables are cached in memory; a write clears the cache on every
 * instance through `catalog.changed`, which also tells clients to refetch.
 */
@Injectable()
export class LocationsService implements OnModuleInit, OnModuleDestroy {
  private cache: { at: number; countries: Country[]; cities: City[] } | null = null;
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

  private async load() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const [cs, ct] = await Promise.all([
      this.db.select().from(countries).orderBy(asc(countries.sortOrder), asc(countries.name)),
      this.db.select().from(cities).orderBy(asc(cities.sortOrder), asc(cities.name)),
    ]);
    this.cache = { at: Date.now(), countries: cs, cities: ct };
    return this.cache;
  }

  /** What the app shows: active countries, and the active cities of active countries. */
  async publicList() {
    const { countries: cs, cities: ct } = await this.load();
    const active = cs.filter((c) => c.isActive);
    const codes = new Set(active.map((c) => c.code));
    return {
      countries: active.map((c) => ({
        code: c.code,
        name: c.name,
        dialCode: c.dialCode,
        flag: c.flag,
        nationalMinLength: c.nationalMinLength,
        nationalMaxLength: c.nationalMaxLength,
      })),
      cities: ct.filter((c) => c.isActive && codes.has(c.countryCode)).map((c) => ({ id: c.id, countryCode: c.countryCode, name: c.name, region: c.region })),
    };
  }

  /** The country an E.164 number belongs to (longest calling-code match), or null. */
  async countryOf(phone: string): Promise<Country | null> {
    const { countries: cs } = await this.load();
    const digits = phone.replace(/^\+/, '');
    let best: Country | null = null;
    for (const c of cs) {
      if (digits.startsWith(c.dialCode) && (!best || c.dialCode.length > best.dialCode.length)) best = c;
    }
    return best;
  }

  /**
   * Sign-in codes go only to numbers of active countries, with a plausible
   * length for that country. Checked before anything is stored or sent.
   */
  async assertPhoneAllowed(phone: string) {
    const country = await this.countryOf(phone);
    if (!country || !country.isActive) {
      throw new BadRequestException({ message: ['phone: this country is not supported'], code: 'phone_country_disabled' });
    }
    const national = phone.length - 1 - country.dialCode.length;
    if (national < country.nationalMinLength || national > country.nationalMaxLength) {
      throw new BadRequestException({ message: ['phone: invalid number for this country'], code: 'phone_invalid_for_country' });
    }
  }

  // ───────── Dashboard: countries ─────────

  async adminCountries() {
    const { countries: cs, cities: ct } = await this.load();
    const counts = new Map<string, { total: number; active: number }>();
    for (const c of ct) {
      const n = counts.get(c.countryCode) ?? { total: 0, active: 0 };
      n.total++;
      if (c.isActive) n.active++;
      counts.set(c.countryCode, n);
    }
    return { items: cs.map((c) => ({ ...c, citiesCount: counts.get(c.code)?.total ?? 0, activeCitiesCount: counts.get(c.code)?.active ?? 0 })) };
  }

  async createCountry(actor: Actor, input: CreateCountryInput) {
    const [last] = await this.db.select({ max: sql<number>`coalesce(max(${countries.sortOrder}), 0)::int` }).from(countries);
    try {
      return await this.db.transaction(async (tx) => {
        const [c] = await tx
          .insert(countries)
          .values({ ...input, sortOrder: Math.min(32_000, (last?.max ?? 0) + 10) })
          .returning();
        await this.record(tx, actor, 'admin.country_created', { code: c.code, name: c.name, isActive: c.isActive });
        await this.changed(tx);
        return c;
      });
    } catch (error) {
      throw countryConflict(error);
    }
  }

  async updateCountry(actor: Actor, code: string, input: UpdateCountryInput) {
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateCountryInput;
    try {
      return await this.db.transaction(async (tx) => {
        // Serialise country writes: two admins switching off the last two countries at once.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('countries'))`);
        const [before] = await tx.select().from(countries).where(eq(countries.code, code)).limit(1);
        if (!before) throw new NotFoundException('Country not found');
        const min = changes.nationalMinLength ?? before.nationalMinLength;
        const max = changes.nationalMaxLength ?? before.nationalMaxLength;
        if (max < min) throw new BadRequestException(['nationalMaxLength: must be ≥ nationalMinLength']);
        if (changes.isActive === false && before.isActive) await this.requireAnotherActive(tx, code);
        const [c] = await tx.update(countries).set(changes).where(eq(countries.code, code)).returning();
        await this.record(tx, actor, 'admin.country_updated', { code, ...changes });
        await this.changed(tx);
        return c;
      });
    } catch (error) {
      throw countryConflict(error);
    }
  }

  /** Only a country without cities can be deleted (delete or move its cities first, or switch it off). */
  async removeCountry(actor: Actor, code: string) {
    try {
      await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('countries'))`);
        const [before] = await tx.select({ isActive: countries.isActive }).from(countries).where(eq(countries.code, code)).limit(1);
        if (!before) throw new NotFoundException('Country not found');
        if (before.isActive) await this.requireAnotherActive(tx, code);
        await tx.delete(countries).where(eq(countries.code, code));
        await this.record(tx, actor, 'admin.country_deleted', { code });
        await this.changed(tx);
      });
    } catch (error) {
      if (pgErrorCode(error) === '23503') throw new ConflictException({ message: 'Country still has cities: delete them first, or switch it off', code: 'country_has_cities' });
      throw error;
    }
  }

  private async requireAnotherActive(tx: DbOrTx, code: string) {
    const [other] = await tx
      .select({ code: countries.code })
      .from(countries)
      .where(sql`${countries.isActive} AND ${countries.code} <> ${code}`)
      .limit(1);
    if (!other) throw new ConflictException({ message: 'At least one country must stay active', code: 'last_active_country' });
  }

  // ───────── Dashboard: cities ─────────

  async adminCities(q: AdminCityListQuery) {
    const { cities: ct } = await this.load();
    const needle = q.q ? fold(q.q) : '';
    const items = ct.filter(
      (c) => (!q.country || c.countryCode === q.country) && (!needle || fold(c.name).includes(needle) || fold(c.region).includes(needle)),
    );
    return { items };
  }

  async createCity(actor: Actor, input: CreateCityInput) {
    await this.requireCountry(input.countryCode);
    const sortOrder = await this.nextCitySort(input.countryCode);
    try {
      return await this.db.transaction(async (tx) => {
        const [c] = await tx.insert(cities).values({ ...input, sortOrder }).returning();
        await this.record(tx, actor, 'admin.city_created', { id: c.id, countryCode: c.countryCode, name: c.name });
        await this.changed(tx);
        return c;
      });
    } catch (error) {
      throw cityConflict(error);
    }
  }

  async bulkCreateCities(actor: Actor, input: BulkCitiesInput) {
    await this.requireCountry(input.countryCode);
    const seen = new Set<string>();
    const names = input.names.filter((n) => {
      const k = n.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    let sort = await this.nextCitySort(input.countryCode);
    const created = await this.db.transaction(async (tx) => {
      const rows = await tx
        .insert(cities)
        .values(names.map((name) => ({ countryCode: input.countryCode, name, region: input.region, sortOrder: Math.min(32_000, (sort += 10)) })))
        .onConflictDoNothing()
        .returning({ id: cities.id, name: cities.name });
      if (rows.length > 0) {
        await this.record(tx, actor, 'admin.cities_created', { countryCode: input.countryCode, region: input.region, names: rows.map((r) => r.name) });
        await this.changed(tx);
      }
      return rows;
    });
    return { created: created.length, skipped: names.length - created.length };
  }

  async updateCity(actor: Actor, id: string, input: UpdateCityInput) {
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateCityInput;
    try {
      return await this.db.transaction(async (tx) => {
        const [c] = await tx.update(cities).set(changes).where(eq(cities.id, id)).returning();
        if (!c) throw new NotFoundException('City not found');
        await this.record(tx, actor, 'admin.city_updated', { id, ...changes });
        await this.changed(tx);
        return c;
      });
    } catch (error) {
      throw cityConflict(error);
    }
  }

  /** Users and providers keep the city name as text, so deleting a city never touches them. */
  async removeCity(actor: Actor, id: string) {
    await this.db.transaction(async (tx) => {
      const deleted = await tx.delete(cities).where(eq(cities.id, id)).returning({ name: cities.name, countryCode: cities.countryCode });
      if (deleted.length === 0) throw new NotFoundException('City not found');
      await this.record(tx, actor, 'admin.city_deleted', { id, ...deleted[0] });
      await this.changed(tx);
    });
  }

  private async requireCountry(code: string) {
    const { countries: cs } = await this.load();
    if (!cs.some((c) => c.code === code)) throw new BadRequestException(['countryCode: unknown country']);
  }

  private async nextCitySort(countryCode: string) {
    const [last] = await this.db
      .select({ max: sql<number>`coalesce(max(${cities.sortOrder}), 0)::int` })
      .from(cities)
      .where(eq(cities.countryCode, countryCode));
    return Math.min(32_000, (last?.max ?? 0) + 10);
  }

  private record(tx: DbOrTx, actor: Actor, action: string, metadata: Record<string, unknown>) {
    return this.audit.record({ actorUserId: actor.id, action, entityType: 'location', entityId: null, metadata, ip: actor.ip }, tx);
  }

  /** Clears every instance's cache and tells connected clients, once `tx` commits. */
  private async changed(tx: DbOrTx) {
    this.cache = null;
    await this.realtime.publish({ t: 'catalog.changed' }, tx);
  }
}

function countryConflict(error: unknown) {
  if (isUniqueViolation(error, 'countries_pkey')) return new ConflictException({ message: 'A country with this code already exists', code: 'country_code_taken' });
  if (isUniqueViolation(error, 'countries_dial_code_uq')) return new ConflictException({ message: 'Another country uses this calling code', code: 'country_dial_code_taken' });
  if (isUniqueViolation(error, 'countries_name_uq')) return new ConflictException({ message: 'A country with this name already exists', code: 'country_name_taken' });
  return error;
}

function cityConflict(error: unknown) {
  if (isUniqueViolation(error, 'cities_country_name_uq')) return new ConflictException({ message: 'This country already has a city with this name', code: 'city_name_taken' });
  return error;
}

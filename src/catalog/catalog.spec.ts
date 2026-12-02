import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { fakeDb } from '../common/test-db.js';
import { addDays, todayInRiyadh } from '../common/time.js';
import { CatalogService, listProvidersQuery, staffRequest } from './catalog.service.js';

const dialect = new PgDialect();
const render = (s: unknown) => dialect.sqlToQuery(s as SQL);

describe('GET /providers query', () => {
  it('staff counts: integers within booking bounds, at least one person', () => {
    expect(listProvidersQuery.parse({ qahwajiCount: '1', sabbabCount: '4' })).toMatchObject({ qahwajiCount: 1, sabbabCount: 4 });
    expect(listProvidersQuery.parse({ sabbabCount: '3' })).toMatchObject({ sabbabCount: 3 });
    expect(listProvidersQuery.safeParse({ qahwajiCount: '0', sabbabCount: '0' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ qahwajiCount: '-1', sabbabCount: '2' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ qahwajiCount: '1.5' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ qahwajiCount: '101' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ sabbabCount: '201' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ qahwajiCount: 'abc' }).success).toBe(false);
  });

  it('date: a real day from today up to a year ahead', () => {
    const today = todayInRiyadh();
    expect(listProvidersQuery.safeParse({ date: today }).success).toBe(true);
    expect(listProvidersQuery.safeParse({ date: addDays(today, 365) }).success).toBe(true);
    expect(listProvidersQuery.safeParse({ date: addDays(today, -1) }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ date: addDays(today, 366) }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ date: '2026-02-30' }).success).toBe(false);
  });

  it('unknown keys, unknown sorts and huge pages are refused', () => {
    expect(listProvidersQuery.safeParse({ sort: 'near' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ qahwajiUnitPrice: '1' }).success).toBe(false);
    expect(listProvidersQuery.safeParse({ limit: '51' }).success).toBe(false);
  });

  it('staffRequest: only when a count is sent', () => {
    expect(staffRequest({})).toBeNull();
    expect(staffRequest({ sabbabCount: 2 })).toEqual({ qahwajiCount: 0, sabbabCount: 2 });
  });
});

describe('CatalogService.list', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'p1',
    displayName: 'دلة الكرم',
    category: 'qahwajis_men',
    gender: 'men',
    city: 'الرياض',
    coverFileId: null,
    pricingModel: 'staff_capacity',
    ratingSum: 47,
    ratingCount: 10,
    startingPrice: 15_000,
    qahwajiCapacity: 2,
    qahwajiUnitPrice: 45_000,
    sabbabCapacity: 6,
    sabbabUnitPrice: 15_000,
    estimatedPrice: null,
    ...over,
  });
  const run = async (raw: Record<string, unknown>, rows: unknown[], total = rows.length) => {
    const { db, calls, remaining } = fakeDb([rows, [{ total }]]);
    const result = await new CatalogService(db).list(listProvidersQuery.parse(raw));
    expect(remaining()).toBe(0);
    const wheres = calls.filter((c) => c.method === 'where').map((c) => render(c.args[0]));
    const orders = calls.filter((c) => c.method === 'orderBy').map((c) => c.args.map((a) => render(a).sql).join(', '));
    const selected = calls.find((c) => c.method === 'select' && Object.keys(c.args[0] as object).includes('id'))!.args[0];
    return { result, wheres, orders, selected: selected as Record<string, unknown> };
  };

  it('a staff request: capacity covers it, priced roles only, approved only; server-computed estimate', async () => {
    const { result, wheres } = await run(
      { category: 'qahwajis_men', gender: 'men', qahwajiCount: '1', sabbabCount: '4', sort: 'price_asc' },
      [row({ estimatedPrice: '105000' })],
      7,
    );
    // Page and count use the same filters.
    expect(wheres).toHaveLength(2);
    expect(wheres[0].sql).toBe(wheres[1].sql);
    const { sql, params } = wheres[0];
    expect(sql).toContain('"providers"."status" = $');
    expect(params).toContain('approved');
    expect(params).toContain('staff_capacity');
    expect(sql).toMatch(/"providers"\."qahwaji_capacity" >= \$\d+/);
    expect(sql).toMatch(/"providers"\."sabbab_capacity" >= \$\d+/);
    expect(sql).toMatch(/"providers"\."qahwaji_unit_price" > \$\d+/);
    expect(sql).toMatch(/"providers"\."sabbab_unit_price" > \$\d+/);
    expect(params).toEqual(expect.arrayContaining([1, 4]));

    expect(result.total).toBe(7);
    expect(result.items[0]).toEqual({
      id: 'p1',
      displayName: 'دلة الكرم',
      category: 'qahwajis_men',
      gender: 'men',
      city: 'الرياض',
      coverFileId: null,
      pricingModel: 'staff_capacity',
      rating: 4.7,
      reviewsCount: 10,
      startingPrice: 150,
      staffConfig: { qahwajiCapacity: 2, qahwajiUnitPrice: 450, sabbabCapacity: 6, sabbabUnitPrice: 150 },
      estimatedPrice: 1050,
    });
  });

  it('sorting by price uses the estimate for this request', async () => {
    const { orders } = await run({ qahwajiCount: '2', sabbabCount: '3', sort: 'price_asc' }, []);
    expect(orders[0]).toMatch(/qahwaji_unit_price"::bigint \* \$\d+::int \+ "providers"\."sabbab_unit_price"::bigint \* \$\d+::int\) asc/);
  });

  it('sabbabs only: no qahwaji price is required', async () => {
    const { wheres } = await run({ sabbabCount: '3' }, []);
    expect(wheres[0].sql).not.toContain('"qahwaji_unit_price" >');
    expect(wheres[0].sql).toContain('"sabbab_unit_price" >');
  });

  it('a date hides providers who are busy, booked or off that day', async () => {
    const date = addDays(todayInRiyadh(), 10);
    const { wheres } = await run({ qahwajiCount: '1', date }, []);
    const { sql, params } = wheres[0];
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "provider_busy_dates"');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "bookings"');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "provider_schedule"');
    expect(params).toContain(date);
    expect(params).toEqual(expect.arrayContaining(['accepted', 'paid', 'completed']));
  });

  it('plain browsing is unchanged: no staff filter, no estimate; never selects private fields', async () => {
    const { result, wheres, selected } = await run(
      { category: 'photographers' },
      [row({ pricingModel: 'packages', category: 'photographers', startingPrice: 90_000 })],
    );
    expect(wheres[0].sql).not.toContain('capacity');
    expect(result.items[0]).toMatchObject({ staffConfig: null, estimatedPrice: null, startingPrice: 900 });
    for (const key of ['ownerUserId', 'legalNameEnc', 'nationalIdEnc', 'nationalIdLast4', 'ibanEnc', 'ibanLast4', 'bankName', 'accountHolderName', 'availableBalance', 'pendingBalance', 'reviewNote']) {
      expect(selected).not.toHaveProperty(key);
    }
  });
});

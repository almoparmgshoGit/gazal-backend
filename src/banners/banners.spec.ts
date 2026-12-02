import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import { fakeDb } from '../common/test-db.js';
import { AdminBannersController, BannersController } from './banners.controller.js';
import {
  adminBannerListQuery,
  bannerRuleIssues,
  bannerStatus,
  createBannerSchema,
  impressionsSchema,
  publicBannerQuery,
  reorderBannersSchema,
  targetUrlSchema,
  updateBannerSchema,
  type BannerShape,
} from './banners.schemas.js';
import { BannersService, ctr, mergeBanner, publicTarget, publicWhere } from './banners.service.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const IMG = uuid(900);
const actor = { id: uuid(1), ip: '127.0.0.1' };
const base = { title: 'عرض الشتاء', imageFileId: IMG };

describe('banner schemas', () => {
  it('create: defaults, strict, title 2-60, subtitle ≤120', () => {
    expect(createBannerSchema.parse(base)).toEqual({
      ...base,
      subtitle: '',
      placement: 'home_hero',
      category: null,
      targetType: 'none',
      targetId: null,
      targetUrl: null,
      startsAt: null,
      endsAt: null,
      isActive: true,
    });
    expect(createBannerSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(createBannerSchema.safeParse({ ...base, title: 'x' }).success).toBe(false);
    expect(createBannerSchema.safeParse({ ...base, title: 'a'.repeat(61) }).success).toBe(false);
    expect(createBannerSchema.safeParse({ ...base, subtitle: 'a'.repeat(121) }).success).toBe(false);
    expect(createBannerSchema.safeParse({ ...base, imageFileId: 'x' }).success).toBe(false);
    expect(createBannerSchema.safeParse({ title: 'عرض' }).success).toBe(false);
  });

  it('target url: https only, no credentials, ≤500, normalised', () => {
    expect(targetUrlSchema.parse('  HTTPS://Example.com/a?b=1 ')).toBe('https://example.com/a?b=1');
    for (const bad of [
      'http://example.com',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com',
      'https://user:pass@example.com',
      'https://user@example.com',
      'not a url',
      '//example.com',
      `https://example.com/${'a'.repeat(500)}`,
    ]) {
      expect(targetUrlSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('create: target consistency per targetType', () => {
    const ok = (x: object) => createBannerSchema.safeParse({ ...base, ...x }).success;
    expect(ok({ targetType: 'url', targetUrl: 'https://gazal.sa/x' })).toBe(true);
    expect(ok({ targetType: 'url' })).toBe(false);
    expect(ok({ targetType: 'url', targetUrl: 'https://gazal.sa', targetId: uuid(2) })).toBe(false);
    expect(ok({ targetType: 'provider', targetId: uuid(2) })).toBe(true);
    expect(ok({ targetType: 'provider', targetId: 'photographers' })).toBe(false);
    expect(ok({ targetType: 'provider' })).toBe(false);
    expect(ok({ targetType: 'service', targetId: uuid(3), targetUrl: 'https://gazal.sa' })).toBe(false);
    expect(ok({ targetType: 'category', targetId: 'photographers' })).toBe(true);
    expect(ok({ targetType: 'category', targetId: uuid(2) })).toBe(false);
    expect(ok({ targetType: 'category', targetId: 'Photographers' })).toBe(false);
    expect(ok({ targetType: 'none', targetId: uuid(2) })).toBe(false);
    expect(ok({ targetUrl: 'https://gazal.sa' })).toBe(false);
  });

  it('create: category only with category_top; window end after start', () => {
    const ok = (x: object) => createBannerSchema.safeParse({ ...base, ...x }).success;
    expect(ok({ placement: 'category_top', category: 'photographers' })).toBe(true);
    expect(ok({ placement: 'category_top', category: null })).toBe(true);
    expect(ok({ placement: 'home_hero', category: 'photographers' })).toBe(false);
    expect(ok({ category: 'photographers' })).toBe(false);
    expect(ok({ startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-02T00:00:00Z' })).toBe(true);
    expect(ok({ startsAt: '2026-12-02T00:00:00Z', endsAt: '2026-12-02T00:00:00Z' })).toBe(false);
    expect(ok({ startsAt: '2026-12-03T00:00:00+03:00', endsAt: '2026-12-02T00:00:00Z' })).toBe(false);
    expect(ok({ startsAt: 'tomorrow' })).toBe(false);
    expect(ok({ endsAt: '2026-12-02T00:00:00Z' })).toBe(true);
  });

  it('update: at least one key, strict, body-level rules', () => {
    expect(updateBannerSchema.safeParse({}).success).toBe(false);
    expect(updateBannerSchema.safeParse({ isActive: false }).success).toBe(true);
    expect(updateBannerSchema.safeParse({ clicks: 0 }).success).toBe(false);
    expect(updateBannerSchema.safeParse({ placement: 'home_hero', category: 'photographers' }).success).toBe(false);
    expect(updateBannerSchema.safeParse({ startsAt: '2026-12-02T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' }).success).toBe(false);
    expect(updateBannerSchema.safeParse({ targetUrl: 'http://x.com' }).success).toBe(false);
  });

  it('reorder, list, public and impressions queries', () => {
    expect(reorderBannersSchema.safeParse({ placement: 'home_hero', ids: [uuid(1), uuid(1)] }).success).toBe(false);
    expect(reorderBannersSchema.safeParse({ placement: 'home_hero', ids: [] }).success).toBe(false);
    expect(reorderBannersSchema.safeParse({ placement: 'nowhere', ids: [uuid(1)] }).success).toBe(false);
    expect(adminBannerListQuery.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(adminBannerListQuery.parse({ status: 'live', placement: 'category_top' })).toEqual({ status: 'live', placement: 'category_top' });
    expect(publicBannerQuery.parse({})).toEqual({ placement: 'home_hero' });
    expect(publicBannerQuery.safeParse({ category: 'NO PE' }).success).toBe(false);
    expect(publicBannerQuery.safeParse({ limit: '50' }).success).toBe(false);
    expect(impressionsSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(impressionsSchema.safeParse({ ids: Array.from({ length: 11 }, (_, i) => uuid(i)) }).success).toBe(false);
    expect(impressionsSchema.safeParse({ ids: [uuid(1), uuid(1)] }).success).toBe(false);
    expect(impressionsSchema.safeParse({ ids: [uuid(1), uuid(2)] }).success).toBe(true);
  });
});

describe('banner status and stats', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  it('inactive > scheduled > expired > live', () => {
    expect(bannerStatus({ isActive: false, startsAt: null, endsAt: null }, now)).toBe('inactive');
    expect(bannerStatus({ isActive: false, startsAt: at('2027-01-01T00:00:00Z'), endsAt: null }, now)).toBe('inactive');
    expect(bannerStatus({ isActive: true, startsAt: at('2026-12-02T12:00:01Z'), endsAt: null }, now)).toBe('scheduled');
    expect(bannerStatus({ isActive: true, startsAt: null, endsAt: at('2026-12-02T12:00:00Z') }, now)).toBe('expired');
    expect(bannerStatus({ isActive: true, startsAt: at('2026-12-02T12:00:00Z'), endsAt: at('2026-12-02T12:00:01Z') }, now)).toBe('live');
    expect(bannerStatus({ isActive: true, startsAt: null, endsAt: null }, now)).toBe('live');
  });

  it('ctr is 0 without impressions', () => {
    expect(ctr(0, 0)).toBe(0);
    expect(ctr(5, 0)).toBe(0);
    expect(ctr(1, 3)).toBe(0.3333);
  });
});

describe('PATCH merge', () => {
  const stored: BannerShape = {
    placement: 'category_top',
    category: 'photographers',
    targetType: 'provider',
    targetId: uuid(5),
    targetUrl: null,
    startsAt: null,
    endsAt: new Date('2026-12-10T00:00:00Z'),
  };

  it('targetType none clears target id and url', () => {
    const m = mergeBanner(stored, { targetType: 'none' });
    expect(m).toMatchObject({ targetType: 'none', targetId: null, targetUrl: null });
    expect(bannerRuleIssues(m)).toEqual([]);
  });

  it('switching type without a new target is refused; with one it passes', () => {
    expect(bannerRuleIssues(mergeBanner(stored, { targetType: 'service' })).map((i) => i.path)).toEqual(['targetId']);
    expect(bannerRuleIssues(mergeBanner(stored, { targetType: 'url' })).map((i) => i.path)).toEqual(['targetUrl']);
    expect(bannerRuleIssues(mergeBanner(stored, { targetType: 'url', targetUrl: 'https://gazal.sa/' }))).toEqual([]);
    expect(bannerRuleIssues(mergeBanner(stored, { targetId: uuid(6) }))).toEqual([]);
  });

  it('leaving category_top clears category; keeping it keeps the category', () => {
    expect(mergeBanner(stored, { placement: 'home_hero' }).category).toBeNull();
    expect(mergeBanner(stored, { title: 'جديد' }).category).toBe('photographers');
    expect(bannerRuleIssues(mergeBanner({ ...stored, placement: 'home_hero', category: null }, { category: 'photographers' })).map((i) => i.path)).toEqual(['category']);
  });

  it('window checked against the stored end', () => {
    const m = mergeBanner(stored, { startsAt: new Date('2026-12-11T00:00:00Z') });
    expect(bannerRuleIssues(m).map((i) => i.path)).toEqual(['endsAt']);
    expect(bannerRuleIssues(mergeBanner(stored, { startsAt: new Date('2026-12-11T00:00:00Z'), endsAt: null }))).toEqual([]);
  });
});

describe('route guards', () => {
  const can = (target: object) => (Reflect.getMetadata('authorization:can', target) ?? []) as { ability: string; args?: () => unknown[] }[];
  const perms = (handler: object) => can(handler).flatMap((r) => (r.ability === 'permission' && r.args ? r.args() : []));
  const proto = AdminBannersController.prototype;

  it('admin controller needs a staff member, each route its permission', () => {
    expect(can(AdminBannersController).map((r) => r.ability)).toEqual(['admin']);
    const expected: Record<string, string> = {
      list: 'banners.view',
      get: 'banners.view',
      create: 'banners.manage',
      update: 'banners.manage',
      reorder: 'banners.manage',
      duplicate: 'banners.manage',
      resetStats: 'banners.manage',
      remove: 'banners.manage',
    };
    const routes = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
    expect(routes.sort()).toEqual(Object.keys(expected).sort());
    for (const [name, perm] of Object.entries(expected)) expect(perms(proto[name as keyof typeof proto]), name).toEqual([perm]);
  });

  it('writes are throttled 30/min; public counters 30 and 20/min', () => {
    const limit = (h: object) => Reflect.getMetadata('THROTTLER:LIMITdefault', h);
    for (const name of ['create', 'update', 'reorder', 'duplicate', 'resetStats', 'remove'] as const) expect(limit(proto[name]), name).toBe(30);
    expect(limit(Reflect.get(BannersController.prototype, 'click') as object)).toBe(30);
    expect(limit(Reflect.get(BannersController.prototype, 'impressions') as object)).toBe(20);
  });

  it('public controller carries no staff requirement', () => {
    expect(can(BannersController)).toEqual([]);
  });
});

describe('public filtering', () => {
  const render = (q: Parameters<typeof publicWhere>[0]) => new PgDialect().sqlToQuery(publicWhere(q));

  it('active, inside the window, valid target, by placement', () => {
    const { sql, params } = render({ placement: 'home_hero' });
    expect(sql).toContain('"banners"."is_active" = $');
    expect(sql).toContain('"banners"."starts_at" IS NULL OR "banners"."starts_at" <= now()');
    expect(sql).toContain('"banners"."ends_at" IS NULL OR "banners"."ends_at" > now()');
    expect(sql).toContain("p.status = 'approved'");
    expect(sql).toContain('s.is_active AND c.is_active');
    expect(sql).not.toContain('"banners"."category"');
    expect(params).toContain('home_hero');
  });

  it('category_top: that category or every category; without a slug only the general ones', () => {
    const withSlug = render({ placement: 'category_top', category: 'photographers' });
    expect(withSlug.sql.replace(/[()]/g, '')).toMatch(/"banners"\."category" is null or "banners"\."category" = \$\d+/);
    expect(withSlug.params).toEqual(expect.arrayContaining(['category_top', 'photographers']));
    const general = render({ placement: 'category_top' });
    expect(general.sql).toContain('"banners"."category" is null');
    expect(general.sql).not.toContain('"banners"."category" =');
  });

  it('maps targets to the app shape', () => {
    const r = { targetId: null, targetUrl: null, serviceCategory: null };
    expect(publicTarget({ ...r, targetType: 'none' })).toEqual({ type: 'none' });
    expect(publicTarget({ ...r, targetType: 'provider', targetId: uuid(2) })).toEqual({ type: 'provider', providerId: uuid(2) });
    expect(publicTarget({ ...r, targetType: 'category', targetId: 'photographers' })).toEqual({ type: 'category', slug: 'photographers' });
    expect(publicTarget({ ...r, targetType: 'service', targetId: uuid(3), serviceCategory: 'photographers' })).toEqual({
      type: 'service',
      serviceId: uuid(3),
      category: 'photographers',
    });
    expect(publicTarget({ ...r, targetType: 'service', targetId: uuid(3) })).toBeNull();
    expect(publicTarget({ ...r, targetType: 'url', targetUrl: 'https://gazal.sa/' })).toEqual({ type: 'url', url: 'https://gazal.sa/' });
  });
});

describe('BannersService', () => {
  const cats = [
    { slug: 'photographers', name: 'المصورين', isActive: true },
    { slug: 'old', name: 'قديم', isActive: false },
  ];
  const row = (n: number, x: object = {}) => ({
    banner: {
      id: uuid(n),
      title: 'عرض',
      subtitle: '',
      imageFileId: IMG,
      placement: 'home_hero',
      category: null,
      targetType: 'none',
      targetId: null,
      targetUrl: null,
      startsAt: null,
      endsAt: null,
      isActive: true,
      sortOrder: n * 10,
      impressions: 10,
      clicks: 1,
      createdBy: uuid(1),
      updatedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...x,
    },
    creatorName: 'سارة',
    editorName: null,
  });

  function make(results: unknown[]) {
    const { db, calls, remaining } = fakeDb(results);
    const audit = { record: vi.fn() };
    const realtime = { publish: vi.fn() };
    const categories = { all: vi.fn(async () => cats), get: vi.fn(async (s: string) => cats.find((c) => c.slug === s) ?? null) };
    const svc = new BannersService(db, audit as never, realtime as never, categories as never);
    return { svc, calls, remaining, audit, realtime, categories };
  }

  it('list: names, target labels and validity from batched lookups, counts per status', async () => {
    const rows = [
      row(1, { targetType: 'provider', targetId: uuid(50) }),
      row(2, { targetType: 'provider', targetId: uuid(51), isActive: false }),
      row(3, { targetType: 'service', targetId: uuid(60) }),
      row(4, { targetType: 'category', targetId: 'old', endsAt: new Date('2020-01-01T00:00:00Z') }),
      row(5, { targetType: 'provider', targetId: uuid(50), startsAt: new Date('2999-01-01T00:00:00Z') }),
    ];
    const t = make([
      rows,
      [
        { id: uuid(50), name: 'استوديو', status: 'approved' },
        { id: uuid(51), name: 'موقوف', status: 'paused' },
      ],
      [{ id: uuid(60), name: 'تصوير زفاف', isActive: true, category: 'photographers' }],
    ]);
    const res = await t.svc.list({ status: 'live' });
    expect(t.remaining()).toBe(0); // 3 queries for 5 banners: no N+1
    expect(res.counts).toEqual({ live: 2, scheduled: 1, expired: 1, inactive: 1, total: 5 });
    expect(res.items.map((b) => b.id)).toEqual([uuid(1), uuid(3)]);
    expect(res.items[0]).toMatchObject({ targetLabel: 'استوديو', targetValid: true, imageUrl: `/files/${IMG}`, ctr: 0.1, createdBy: { id: uuid(1), name: 'سارة' }, updatedBy: null });
    expect(res.items[1]).toMatchObject({ targetLabel: 'تصوير زفاف', targetValid: true });
    const all = await make([rows, [{ id: uuid(51), name: 'موقوف', status: 'paused' }], []]).svc.list({});
    expect(all.items[1]).toMatchObject({ targetLabel: 'موقوف', targetValid: false });
    expect(all.items[0]).toMatchObject({ targetLabel: null, targetValid: false }); // provider gone
    expect(all.items[2]).toMatchObject({ targetLabel: null, targetValid: false }); // service gone
    expect(all.items[3]).toMatchObject({ targetLabel: 'قديم', targetValid: false }); // hidden category
  });

  it('get: unknown id is 404', async () => {
    await expect(make([[]]).svc.get(uuid(9))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create: refuses a file that is not a banner image', async () => {
    const t = make([[]]);
    await expect(t.svc.create(actor, createBannerSchema.parse(base))).rejects.toBeInstanceOf(BadRequestException);
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('create: unknown provider target is a 400', async () => {
    const t = make([[{ id: IMG }], []]);
    await expect(t.svc.create(actor, createBannerSchema.parse({ ...base, targetType: 'provider', targetId: uuid(7) }))).rejects.toThrow(BadRequestException);
  });

  it('create: audit + realtime inside the transaction, createdBy/updatedBy = actor', async () => {
    const t = make([[{ id: IMG }], [{ id: uuid(8) }], [row(8)]]);
    const b = await t.svc.create(actor, createBannerSchema.parse({ ...base, placement: 'category_top', category: 'photographers' }));
    expect(b.id).toBe(uuid(8));
    expect(t.categories.get).toHaveBeenCalledWith('photographers');
    const values = t.calls.find((c) => c.method === 'values')!.args[0] as Record<string, unknown>;
    expect(values).toMatchObject({ createdBy: actor.id, updatedBy: actor.id, placement: 'category_top', category: 'photographers' });
    expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.banner_created', entityId: uuid(8) }), expect.anything());
    expect(t.realtime.publish).toHaveBeenCalledWith({ t: 'catalog.changed' }, expect.anything());
  });

  it('update: merged rules run against the stored row (no reference re-check for unchanged values)', async () => {
    const stored = row(4, { targetType: 'provider', targetId: uuid(50) }).banner;
    const bad = make([[stored]]);
    await expect(bad.svc.update(actor, uuid(4), updateBannerSchema.parse({ targetType: 'url' }))).rejects.toBeInstanceOf(BadRequestException);

    const t = make([[stored], [], [row(4)]]);
    await t.svc.update(actor, uuid(4), updateBannerSchema.parse({ targetType: 'none' }));
    const set = t.calls.find((c) => c.method === 'set')!.args[0] as Record<string, unknown>;
    expect(set).toMatchObject({ targetType: 'none', targetId: null, targetUrl: null, category: null, updatedBy: actor.id });
    expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.banner_updated', metadata: { fields: ['targetType'] } }), expect.anything());
  });

  it('update: unknown banner is 404', async () => {
    await expect(make([[]]).svc.update(actor, uuid(4), { isActive: false })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reorder: a stale list is 400 banner_order_stale', async () => {
    const t = make([[{ id: uuid(1) }, { id: uuid(2) }]]);
    const err = await t.svc.reorder(actor, { placement: 'home_hero', ids: [uuid(1)] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'banner_order_stale' });
  });

  it('duplicate: inactive copy, same title, counters untouched (defaults 0)', async () => {
    const src = row(3, { targetType: 'url', targetUrl: 'https://gazal.sa/', impressions: 99, clicks: 9 }).banner;
    const t = make([[src], [{ id: uuid(30) }], [row(30)]]);
    await t.svc.duplicate(actor, uuid(3));
    const values = t.calls.find((c) => c.method === 'values')!.args[0] as Record<string, unknown>;
    expect(values).toMatchObject({ title: src.title, isActive: false, targetUrl: 'https://gazal.sa/', createdBy: actor.id });
    expect(values).not.toHaveProperty('impressions');
    expect(values).not.toHaveProperty('clicks');
    expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.banner_duplicated', metadata: { sourceId: uuid(3) } }), expect.anything());
  });

  it('remove / reset-stats: 404 for unknown ids', async () => {
    await expect(make([[]]).svc.remove(actor, uuid(9))).rejects.toBeInstanceOf(NotFoundException);
    await expect(make([[]]).svc.resetStats(actor, uuid(9))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('publicList: app shape, relative image url, unshowable targets skipped', async () => {
    const t = make([
      [
        { id: uuid(1), title: 'أ', subtitle: '', imageFileId: IMG, targetType: 'service', targetId: uuid(60), targetUrl: null, serviceCategory: 'photographers' },
        { id: uuid(2), title: 'ب', subtitle: 'س', imageFileId: IMG, targetType: 'url', targetId: null, targetUrl: 'https://gazal.sa/', serviceCategory: null },
      ],
    ]);
    const res = await t.svc.publicList({ placement: 'home_hero' });
    expect(res.items).toEqual([
      { id: uuid(1), title: 'أ', subtitle: '', imageUrl: `/files/${IMG}`, target: { type: 'service', serviceId: uuid(60), category: 'photographers' } },
      { id: uuid(2), title: 'ب', subtitle: 'س', imageUrl: `/files/${IMG}`, target: { type: 'url', url: 'https://gazal.sa/' } },
    ]);
    expect(t.calls.find((c) => c.method === 'limit')!.args[0]).toBe(10);
  });

  it('click and impressions are single UPDATEs', async () => {
    const t = make([undefined, undefined]);
    await t.svc.click(uuid(1));
    await t.svc.impressions({ ids: [uuid(1), uuid(2)] });
    expect(t.calls.filter((c) => c.method === 'execute')).toHaveLength(2);
    expect(t.remaining()).toBe(0);
  });
});

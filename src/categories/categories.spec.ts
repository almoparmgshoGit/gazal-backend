import { BadRequestException, ConflictException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import { ServiceCatalogService } from '../service-catalog/service-catalog.service.js';
import { moveServicesSchema } from '../service-catalog/service-catalog.schemas.js';
import { createCategorySchema, reorderCategoriesSchema } from './categories.schemas.js';
import { CategoriesService } from './categories.service.js';

const actor = { id: 'admin-1', ip: '127.0.0.1' };
const S1 = '00000000-0000-4000-8000-000000000001';
const S2 = '00000000-0000-4000-8000-000000000002';

describe('category schemas', () => {
  it('accepts a clean slug and a known icon, refuses the rest', () => {
    expect(createCategorySchema.parse({ slug: 'Wedding_Planners', name: 'منظمو الأعراس' })).toMatchObject({ slug: 'wedding_planners', icon: 'sparkles', isActive: true });
    expect(createCategorySchema.safeParse({ slug: '1abc', name: 'قسم' }).success).toBe(false);
    expect(createCategorySchema.safeParse({ slug: 'ab-c', name: 'قسم' }).success).toBe(false);
    expect(createCategorySchema.safeParse({ slug: 'abc', name: 'قسم', icon: 'rocket' }).success).toBe(false);
    expect(reorderCategoriesSchema.safeParse({ slugs: ['a1', 'a1'] }).success).toBe(false);
  });

  it('move needs services or a source category, and a different target', () => {
    expect(moveServicesSchema.safeParse({ toCategory: 'corners' }).success).toBe(false);
    expect(moveServicesSchema.safeParse({ fromCategory: 'corners', toCategory: 'corners' }).success).toBe(false);
    expect(moveServicesSchema.parse({ serviceIds: [S1], toCategory: 'corners' })).toMatchObject({ providers: 'detach', dryRun: false });
  });
});

describe('CategoriesService', () => {
  const rows = [
    { slug: 'photographers', name: 'المصورين', isActive: true, sortOrder: 10 },
    { slug: 'old', name: 'قديم', isActive: false, sortOrder: 20 },
  ];
  const make = () => {
    const { db } = fakeDb([rows]);
    return new CategoriesService(db, { record: vi.fn() } as never, { publish: vi.fn(), events$: { subscribe: vi.fn() } } as never);
  };

  it('lists only visible categories for the app, from one cached read', async () => {
    const svc = make();
    expect(await svc.publicList()).toEqual([{ slug: 'photographers', name: 'المصورين', description: undefined, icon: undefined, imageUrl: null }]);
    await svc.all(); // cached: the fake db has nothing more queued
  });

  it('refuses hidden or unknown categories for new things, allows hidden ones for admin moves', async () => {
    const svc = make();
    await expect(svc.requireActive('old')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.requireActive('nope')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.requireExisting('old')).resolves.toMatchObject({ slug: 'old' });
  });
});

describe('ServiceCatalogService.move', () => {
  const categories = {
    requireExisting: async (slug: string) => ({ slug, name: 'الكورنر' }),
    changed: vi.fn(async () => undefined),
  };

  function make(results: unknown[]) {
    const { db, calls } = fakeDb(results);
    const audit = { record: vi.fn() };
    const notifications = { notify: vi.fn() };
    const realtime = { publish: vi.fn(async () => undefined) };
    const svc = new ServiceCatalogService(db, audit as never, notifications as never, categories as never, realtime as never);
    return { svc, calls, audit, notifications, realtime };
  }

  const moving = [
    { id: S1, name: 'تصوير زفاف', category: 'photographers' },
    { id: S2, name: 'تصوير تخرج', category: 'photographers' },
  ];
  const misfits = [
    { providerId: 'p1', serviceId: S1, ownerUserId: 'u1' },
    { providerId: 'p1', serviceId: S2, ownerUserId: 'u1' },
    { providerId: 'p2', serviceId: S1, ownerUserId: 'u2' },
  ];

  it('dry run reports the effect and writes nothing', async () => {
    const t = make([moving, [{ already: 0 }], [], misfits]);
    const input = moveServicesSchema.parse({ serviceIds: [S1, S2], toCategory: 'corners', dryRun: true });
    const report = await t.svc.move(actor, input);
    expect(report).toMatchObject({ services: 2, detachedAssignments: 3, affectedProviders: 2, conflicts: [] });
    expect(t.calls.some((c) => c.method === 'update' || c.method === 'delete')).toBe(false);
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('moves, detaches misfit assignments, notifies each owner once, audits and announces', async () => {
    const t = make([moving, [{ already: 0 }], [], misfits, [], []]);
    const input = moveServicesSchema.parse({ serviceIds: [S1, S2], toCategory: 'corners', reason: 'إعادة تنظيم الأقسام' });
    await t.svc.move(actor, input);
    expect(t.calls.filter((c) => c.method === 'update')).toHaveLength(1);
    expect(t.calls.filter((c) => c.method === 'delete')).toHaveLength(1);
    const notes = t.notifications.notify.mock.calls[0][0] as { userId: string; body: string }[];
    expect(notes.map((n) => n.userId).sort()).toEqual(['u1', 'u2']);
    expect(notes.find((n) => n.userId === 'u1')?.body).toContain('2 خدمات');
    expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.services_moved' }), expect.anything());
    expect(categories.changed).toHaveBeenCalled();
    // Each detached provider once (p1 lost two services), so the app refetches it.
    expect(t.realtime.publish.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      { t: 'provider.changed', providerId: 'p1' },
      { t: 'provider.changed', providerId: 'p2' },
    ]);
  });

  it('keeps assignments when asked', async () => {
    const t = make([moving, [{ already: 0 }], [], misfits, []]);
    const report = await t.svc.move(actor, moveServicesSchema.parse({ serviceIds: [S1, S2], toCategory: 'corners', providers: 'keep' }));
    expect(report).toMatchObject({ detachedAssignments: 0, keptOutsideCategory: 3 });
    expect(t.calls.some((c) => c.method === 'delete')).toBe(false);
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('stops the whole move on a name already used in the target', async () => {
    const t = make([moving, [{ already: 0 }], [{ name: 'تصوير زفاف' }], []]);
    await expect(t.svc.move(actor, moveServicesSchema.parse({ serviceIds: [S1, S2], toCategory: 'corners' }))).rejects.toBeInstanceOf(ConflictException);
    expect(t.calls.some((c) => c.method === 'update')).toBe(false);
  });
});

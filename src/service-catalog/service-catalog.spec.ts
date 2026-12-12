import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import {
  createServiceSchema,
  providerServicesSchema,
  serviceListQuery,
  serviceProvidersSchema,
  updateServiceSchema,
} from './service-catalog.schemas.js';
import { ServiceCatalogService } from './service-catalog.service.js';

const reason = 'طلب المقدّم عبر الدعم';
const [cat, otherCat] = ['photographers', 'qahwajis_men'] as const;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('service catalog schemas', () => {
  it('create: category from categorySchema, name 2-80, description ≤500, sortOrder 0-999, strict', () => {
    expect(createServiceSchema.safeParse({ category: cat, name: 'تصوير زفاف' }).success).toBe(true);
    expect(createServiceSchema.safeParse({ category: '9-bad slug', name: 'تصوير زفاف' }).success).toBe(false);
    expect(createServiceSchema.safeParse({ category: cat, name: 'x' }).success).toBe(false);
    expect(createServiceSchema.safeParse({ category: cat, name: 'a'.repeat(81) }).success).toBe(false);
    expect(createServiceSchema.safeParse({ category: cat, name: 'ab', description: 'a'.repeat(501) }).success).toBe(false);
    expect(createServiceSchema.safeParse({ category: cat, name: 'ab', sortOrder: 1000 }).success).toBe(false);
    expect(createServiceSchema.safeParse({ category: cat, name: 'ab', isActive: false }).success).toBe(false);
    expect(createServiceSchema.parse({ category: cat, name: '  تصوير  ' }).name).toBe('تصوير');
  });

  it('update: something required, category immutable (unknown key)', () => {
    expect(updateServiceSchema.safeParse({}).success).toBe(false);
    expect(updateServiceSchema.safeParse({ isActive: false }).success).toBe(true);
    expect(updateServiceSchema.safeParse({ name: 'جديد', category: otherCat }).success).toBe(false);
  });

  it('list query: bounded, status defaults to active, category validated', () => {
    expect(serviceListQuery.parse({})).toEqual({ page: 1, limit: 20, status: 'active' });
    expect(serviceListQuery.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(serviceListQuery.safeParse({ category: 'NO PE' }).success).toBe(false);
    expect(serviceListQuery.safeParse({ limit: '500' }).success).toBe(false);
    expect(serviceListQuery.safeParse({ extra: '1' }).success).toBe(false);
  });

  it('service providers: reason 3-300, at least one id, uuids, ≤100, deduplicated, no overlap', () => {
    expect(serviceProvidersSchema.safeParse({ add: [uuid(1)] }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: [uuid(1)], reason: 'x' }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: [uuid(1)], reason: 'a'.repeat(301) }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ reason }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: [], remove: [], reason }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: ['p1'], reason }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: Array.from({ length: 101 }, (_, i) => uuid(i)), reason }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: [uuid(1)], remove: [uuid(1)], reason }).success).toBe(false);
    expect(serviceProvidersSchema.safeParse({ add: [uuid(1)], reason, extra: 1 }).success).toBe(false);
    expect(serviceProvidersSchema.parse({ add: [uuid(1), uuid(1)], reason }).add).toEqual([uuid(1)]);
  });

  it('provider services: the full set (may be empty), deduplicated, ≤100, strict', () => {
    expect(providerServicesSchema.safeParse({ serviceIds: [], reason }).success).toBe(true);
    expect(providerServicesSchema.safeParse({ serviceIds: [uuid(1)] }).success).toBe(false);
    expect(providerServicesSchema.safeParse({ serviceIds: ['x'], reason }).success).toBe(false);
    expect(providerServicesSchema.safeParse({ serviceIds: Array.from({ length: 101 }, (_, i) => uuid(i)), reason }).success).toBe(false);
    expect(providerServicesSchema.safeParse({ serviceIds: [], reason, add: [] }).success).toBe(false);
    expect(providerServicesSchema.parse({ serviceIds: [uuid(2), uuid(2), uuid(3)], reason }).serviceIds).toEqual([uuid(2), uuid(3)]);
  });
});

describe('ServiceCatalogService writes', () => {
  const actor = { id: 'admin-1', ip: '127.0.0.1' };
  const service = { id: 's1', name: 'تصوير زفاف', category: cat, isActive: true };
  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const notifications = { notify: vi.fn().mockResolvedValue(undefined) };
    const realtime = { publish: vi.fn().mockResolvedValue(undefined) };
    const svc = new ServiceCatalogService(db, audit as never, notifications as never, { requireActive: async (s: string) => ({ slug: s }), requireExisting: async (s: string) => ({ slug: s, name: s }), changed: async () => undefined } as never, realtime as never);
    return { svc, db, audit, notifications, realtime, calls, remaining };
  };

  it('service → providers: a provider outside the category is a 400 naming it, nothing written', async () => {
    const t = make([[service], [{ id: uuid(1) }]]);
    const err = await t.svc.updateServiceProviders(actor, 's1', { add: [uuid(1), uuid(2)], reason }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify((err as BadRequestException).getResponse())).toContain(uuid(2));
    expect(t.calls.some((c) => c.method === 'insert')).toBe(false);
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.remaining()).toBe(0);
  });

  it('service → providers: already-assigned pairs are a no-op (ON CONFLICT DO NOTHING), no trail', async () => {
    const t = make([[service], [{ id: uuid(1) }], []]);
    await expect(t.svc.updateServiceProviders(actor, 's1', { add: [uuid(1)], reason })).resolves.toEqual({ added: 0, removed: 0 });
    expect(t.calls.some((c) => c.method === 'onConflictDoNothing')).toBe(true);
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.remaining()).toBe(0);
  });

  it('service → providers: inserts with assignedBy, audits and notifies each owner in the transaction', async () => {
    const t = make([[service], [{ id: uuid(1) }], [{ providerId: uuid(1) }], [{ providerId: uuid(2) }], [
      { id: uuid(1), ownerUserId: 'owner-1' },
      { id: uuid(2), ownerUserId: 'owner-2' },
    ]]);
    await expect(t.svc.updateServiceProviders(actor, 's1', { add: [uuid(1)], remove: [uuid(2)], reason })).resolves.toEqual({ added: 1, removed: 1 });
    const values = t.calls.find((c) => c.method === 'values');
    expect(values?.args[0]).toEqual([{ providerId: uuid(1), serviceId: 's1', assignedBy: 'admin-1' }]);
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin-1',
        action: 'admin.service_assignments',
        entityType: 'service',
        entityId: 's1',
        metadata: { added: [uuid(1)], removed: [uuid(2)], reason },
      }),
      expect.anything(),
    );
    expect(t.audit.record.mock.calls[0][1]).toBe(t.db); // same transaction as the change
    const [notes, tx] = t.notifications.notify.mock.calls[0] as [{ userId: string; role: string; kind: string }[], unknown];
    expect(tx).toBe(t.db);
    expect(notes.map((n) => n.userId)).toEqual(['owner-1', 'owner-2']);
    expect(notes.every((n) => n.role === 'provider' && n.kind === 'services_updated')).toBe(true);
    // Both providers changed for the app, announced in the same transaction.
    expect(t.realtime.publish.mock.calls.map((c) => c[0])).toEqual([
      { t: 'provider.changed', providerId: uuid(1) },
      { t: 'provider.changed', providerId: uuid(2) },
    ]);
    expect(t.realtime.publish.mock.calls.every((c) => c[1] === t.db)).toBe(true);
    expect(t.remaining()).toBe(0);
  });

  it('service → providers: unknown service is 404', async () => {
    const t = make([[]]);
    await expect(t.svc.updateServiceProviders(actor, 's404', { add: [uuid(1)], reason })).rejects.toBeInstanceOf(NotFoundException);
  });

  const provider = { id: 'p1', ownerUserId: 'owner-1', status: 'approved', category: cat };

  it('provider ← services: a service of another category (or archived) is a 400 naming it', async () => {
    const t = make([[provider], [], [{ id: uuid(1) }]]);
    const err = await t.svc.replaceProviderServices(actor, 'p1', { serviceIds: [uuid(1), uuid(9)], reason }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify((err as BadRequestException).getResponse())).toContain(uuid(9));
    expect(t.calls.some((c) => c.method === 'insert' || c.method === 'delete')).toBe(false);
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('provider ← services: replace-set computes add/remove from current rows; audit + notify with the tx', async () => {
    const t = make([[provider], [{ serviceId: uuid(1) }, { serviceId: uuid(2) }], [{ id: uuid(3) }], [{ serviceId: uuid(3) }], [{ serviceId: uuid(2) }]]);
    await expect(t.svc.replaceProviderServices(actor, 'p1', { serviceIds: [uuid(1), uuid(3)], reason })).resolves.toEqual({ added: 1, removed: 1 });
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'admin.provider_services', entityType: 'provider', entityId: 'p1', metadata: { added: [uuid(3)], removed: [uuid(2)], reason } }),
      expect.anything(),
    );
    expect(t.notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner-1', role: 'provider', kind: 'services_updated', title: 'تحديث خدماتك' }),
      expect.anything(),
    );
    // Both run in the same transaction as the change (fakeDb's transaction hands back the same object).
    expect(t.audit.record.mock.calls[0][1]).toBe(t.db);
    expect(t.notifications.notify.mock.calls[0][1]).toBe(t.db);
    expect(t.realtime.publish.mock.calls.map((c) => c[0])).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
    expect(t.realtime.publish.mock.calls[0][1]).toBe(t.db);
    expect(t.remaining()).toBe(0);
  });

  it('provider ← services: same set is a no-op; rejected provider is a 400', async () => {
    const t = make([[provider], [{ serviceId: uuid(1) }]]);
    await expect(t.svc.replaceProviderServices(actor, 'p1', { serviceIds: [uuid(1)], reason })).resolves.toEqual({ added: 0, removed: 0 });
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.realtime.publish).not.toHaveBeenCalled(); // nothing changed, nothing announced
    const r = make([[{ ...provider, status: 'rejected' }]]);
    await expect(r.svc.replaceProviderServices(actor, 'p1', { serviceIds: [], reason })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('create: duplicate name in category → 409', async () => {
    const t = make([[{ id: 's1', category: cat, name: 'تصوير' }]]);
    t.audit.record.mockRejectedValueOnce({ code: '23505', constraint: 'services_category_name_uq' });
    await expect(t.svc.create(actor, { category: cat, name: 'تصوير' })).rejects.toBeInstanceOf(ConflictException);
  });

  // remove(): [assignments deleted] → [service deleted] → (owners) | (banner lookup when nothing was deleted)
  it('delete: removes assignments and the service in one transaction; audits and notifies each owner once', async () => {
    const t = make([
      [{ providerId: uuid(1) }, { providerId: uuid(2) }],
      [{ name: 'تصوير زفاف', category: cat }],
      [{ ownerUserId: 'owner-1' }, { ownerUserId: 'owner-1' }],
    ]);
    await expect(t.svc.remove(actor, 's1')).resolves.toEqual({ id: 's1', detachedAssignments: 2 });
    expect(t.calls.filter((c) => c.method === 'delete')).toHaveLength(2);
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin-1',
        action: 'admin.service_deleted',
        entityType: 'service',
        entityId: 's1',
        metadata: { category: cat, name: 'تصوير زفاف', detachedAssignments: 2, providerIds: [uuid(1), uuid(2)] },
      }),
      expect.anything(),
    );
    expect(t.audit.record.mock.calls[0][1]).toBe(t.db);
    const [notes, tx] = t.notifications.notify.mock.calls[0] as [{ userId: string; kind: string }[], unknown];
    expect(tx).toBe(t.db);
    expect(notes.map((n) => n.userId)).toEqual(['owner-1']);
    expect(notes[0].kind).toBe('services_updated');
    expect(t.realtime.publish.mock.calls.map((c) => c[0])).toEqual([
      { t: 'provider.changed', providerId: uuid(1) },
      { t: 'provider.changed', providerId: uuid(2) },
    ]);
    expect(t.remaining()).toBe(0);
  });

  it('delete: a service without providers is deleted with no notification', async () => {
    const t = make([[], [{ name: 'تصوير', category: cat }]]);
    await expect(t.svc.remove(actor, 's1')).resolves.toEqual({ id: 's1', detachedAssignments: 0 });
    expect(t.audit.record).toHaveBeenCalledTimes(1);
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.remaining()).toBe(0);
  });

  it('delete: a service a banner targets is a 409 service_in_use (Arabic message), no audit or notification', async () => {
    const t = make([[{ providerId: uuid(1) }], [], [{ id: 'b1', title: 'عروض الصيف' }]]);
    const err = await t.svc.remove(actor, 's1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const body = (err as ConflictException).getResponse() as { code: string; message: string; usedBy: string; bannerId: string };
    expect(body).toMatchObject({ code: 'service_in_use', usedBy: 'banner', bannerId: 'b1' });
    expect(body.message).toContain('عروض الصيف');
    expect(body.message).toContain('أرشِف');
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.remaining()).toBe(0);
  });

  it('delete: unknown service is 404', async () => {
    const t = make([[], [], []]);
    await expect(t.svc.remove(actor, 's404')).rejects.toBeInstanceOf(NotFoundException);
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('delete: a foreign key refusing the delete (23503) becomes 409 service_in_use', async () => {
    const t = make([[], [{ name: 'تصوير', category: cat }]]);
    t.audit.record.mockRejectedValueOnce({ cause: { code: '23503' } });
    const err = await t.svc.remove(actor, 's1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'service_in_use' });
  });
});

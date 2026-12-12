import { AdminService } from '../admin/admin.service.js';
import { fakeDb } from '../common/test-db.js';
import { IntegrationsService } from '../integrations/integrations.service.js';
import type { BusEvent } from './realtime.events.js';

/** Dashboard writes that change what the app shows announce it on the realtime bus. */
const bus = () => {
  const events: BusEvent[] = [];
  let listener: ((e: BusEvent) => void) | null = null;
  return {
    events,
    publish: vi.fn(async (e: BusEvent) => void events.push(e)),
    events$: { subscribe: (fn: (e: BusEvent) => void) => ((listener = fn), { unsubscribe: () => (listener = null) }) },
    emit: (e: BusEvent) => listener?.(e),
  };
};

describe('AdminService publishes', () => {
  const cfg = {
    providerResponseMinutes: 60,
    customerPaymentMinutes: 30,
    maxCustomerExpiredPayments: 3,
    maxProviderRejections30Days: 5,
    commissionRateBps: 1000,
    serviceFee: 500,
    vatRateBps: 1500,
    updatedAt: new Date(),
  };
  const make = (results: unknown[] = []) => {
    const { db } = fakeDb(results);
    const realtime = bus();
    const config = { get: vi.fn().mockResolvedValue(cfg), update: vi.fn().mockResolvedValue(cfg) };
    const audit = { record: vi.fn() };
    const notifications = { notify: vi.fn() };
    const svc = new AdminService(db, config as never, audit as never, notifications as never, {} as never, realtime as never);
    return { svc, realtime, config };
  };

  it('PATCH admin/config → config.changed after the update', async () => {
    const t = make();
    await t.svc.updateConfig({ id: 'admin-1' }, { serviceFee: 10 } as never);
    expect(t.config.update).toHaveBeenCalled();
    expect(t.realtime.events).toEqual([{ t: 'config.changed' }]);
  });

  it.each(['approve', 'reject', 'pause', 'unpause'] as const)('%s → provider.changed for that provider', async (action) => {
    const t = make([[{ id: 'p1', status: 'approved', ownerUserId: 'owner-1' }]]);
    await t.svc.setProviderStatus({ id: 'admin-1' }, 'p1', action, 'سبب');
    expect(t.realtime.events).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
  });

  it('a refused status change announces nothing', async () => {
    const t = make([[], [{ status: 'rejected' }]]);
    await expect(t.svc.setProviderStatus({ id: 'admin-1' }, 'p1', 'pause', 'سبب')).rejects.toThrow();
    expect(t.realtime.events).toEqual([]);
  });
});

describe('IntegrationsService publishes', () => {
  const row = { googleAuth: {}, mapsProvider: 'none', mapsPublic: {}, mapsSecretsEnc: null, updatedAt: new Date() };

  it('PATCH admin/integrations → config.changed; the event clears every instance cache', async () => {
    // config() = insert-if-missing + select; update; then adminView() reads again (cache cleared).
    const { db, calls, remaining } = fakeDb([[], [row], [], [], [row]]);
    const realtime = bus();
    const svc = new IntegrationsService(db, {} as never, realtime as never);
    svc.onModuleInit();
    await svc.update({ googleAuth: { webClientId: 'web.apps.googleusercontent.com' } } as never);
    expect(realtime.events).toEqual([{ t: 'config.changed' }]);
    expect(remaining()).toBe(0);

    // Cached now: no query. A config.changed from another instance drops the cache.
    const before = calls.length;
    await expect(svc.config()).resolves.toMatchObject({ mapsProvider: 'none' }); // queue empty: a query would reject
    expect(calls.length).toBe(before);
    realtime.emit({ t: 'config.changed' });
    await expect(svc.config()).rejects.toThrow('fakeDb: no queued result'); // it queries again
    svc.onModuleDestroy();
  });
});

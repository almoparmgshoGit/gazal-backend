import { BadRequestException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import { applicationSchema, galleryOrderSchema, ledgerQuery, profileSchema, staffPricingSchema } from './providers.schemas.js';
import { ProvidersService } from './providers.service.js';

const application = (over: Record<string, unknown> = {}) => ({
  category: 'qahwajis_men',
  entityType: 'freelance',
  legalName: 'سعود العنزي',
  nationalId: '1087654321',
  displayName: 'دلة الكرم',
  city: 'الرياض',
  bankName: 'الراجحي',
  accountHolderName: 'سعود العنزي',
  iban: 'SA0380000000608010167519',
  pricingModel: 'staff_capacity',
  staffPricing: { qahwajiCapacity: 4, qahwajiUnitPrice: 250, sabbabCapacity: 0, sabbabUnitPrice: 0 },
  ...over,
});

describe('provider schemas', () => {
  it('profile update can never change the category (or pricing model / status)', () => {
    expect(profileSchema.safeParse({ category: 'photographers' }).success).toBe(false);
    expect(profileSchema.safeParse({ pricingModel: 'packages' }).success).toBe(false);
    expect(profileSchema.safeParse({ status: 'approved' }).success).toBe(false);
    expect(profileSchema.safeParse({ displayName: 'جديد' }).success).toBe(true);
  });

  it('staff pricing: a bookable role needs a price, and some capacity', () => {
    expect(staffPricingSchema.safeParse({ qahwajiCapacity: 3, qahwajiUnitPrice: 0, sabbabCapacity: 0, sabbabUnitPrice: 0 }).success).toBe(false);
    expect(staffPricingSchema.safeParse({ qahwajiCapacity: 0, qahwajiUnitPrice: 0, sabbabCapacity: 0, sabbabUnitPrice: 0 }).success).toBe(false);
    expect(staffPricingSchema.parse({ qahwajiCapacity: 3, qahwajiUnitPrice: 250.5, sabbabCapacity: 0, sabbabUnitPrice: 0 })).toMatchObject({
      qahwajiUnitPrice: 25_050,
    });
  });

  it('application: staff pricing cannot carry packages; packages pricing needs one', () => {
    expect(applicationSchema.safeParse(application()).success).toBe(true);
    expect(
      applicationSchema.safeParse(application({ packages: [{ name: 'ذهبية', hours: 4, price: 900 }] })).success,
    ).toBe(false);
    expect(applicationSchema.safeParse(application({ pricingModel: 'packages', staffPricing: undefined })).success).toBe(false);
  });

  it('gallery order: unique uuids; ledger query is bounded', () => {
    const id = '0d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';
    expect(galleryOrderSchema.safeParse({ fileIds: [id, id] }).success).toBe(false);
    expect(galleryOrderSchema.safeParse({ fileIds: [] }).success).toBe(false);
    expect(ledgerQuery.safeParse({ limit: '100' }).success).toBe(false);
    expect(ledgerQuery.safeParse({ type: 'refund' }).success).toBe(false);
  });
});

describe('ProvidersService hardening', () => {
  const provider = { id: 'p1', ownerUserId: 'u1', status: 'approved', pricingModel: 'staff_capacity' };
  const make = (results: unknown[]) => {
    const { db, remaining, calls } = fakeDb(results);
    const realtime = { publish: vi.fn().mockResolvedValue(undefined) };
    const svc = new ProvidersService(db, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, realtime as never);
    return { svc, db, remaining, calls, realtime };
  };

  it('a staff-priced provider cannot store packages (nobody could book them)', async () => {
    const { svc } = make([[provider]]);
    await expect(svc.replacePackages('u1', { packages: [{ name: 'ذهبية', hours: 4, price: 90_000, description: '' }] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('gallery reorder must list exactly the current images', async () => {
    const a = '0d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';
    const b = '1d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';
    const c = '2d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';
    // Missing one / foreign id → 400, nothing written.
    const bad = make([[provider], [{ fileId: a }, { fileId: b }]]);
    await expect(bad.svc.reorderGallery('u1', [a, c])).rejects.toBeInstanceOf(BadRequestException);
    expect(bad.calls.filter((x) => x.method === 'update')).toHaveLength(0);
    // Same set in a new order → one position update per image.
    const good = make([[provider], [{ fileId: a }, { fileId: b }], [], []]);
    await expect(good.svc.reorderGallery('u1', [b, a])).resolves.toEqual({ galleryFileIds: [b, a] });
    expect(good.calls.filter((x) => x.method === 'update')).toHaveLength(2);
    expect(good.remaining()).toBe(0);
    expect(bad.realtime.publish).not.toHaveBeenCalled();
    expect(good.realtime.publish.mock.calls.map((c) => c[0])).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
    expect(good.realtime.publish.mock.calls[0][1]).toBe(good.db);
  });
});

describe('ProvidersService announces public changes (provider.changed)', () => {
  const provider = { id: 'p1', ownerUserId: 'u1', status: 'approved', pricingModel: 'staff_capacity' };
  const make = (results: unknown[]) => {
    const { db, remaining } = fakeDb(results);
    const realtime = { publish: vi.fn().mockResolvedValue(undefined) };
    const svc = new ProvidersService(db, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, realtime as never);
    return { svc, db, remaining, realtime };
  };
  const announced = (t: ReturnType<typeof make>) => {
    expect(t.realtime.publish.mock.calls.map((c) => c[0])).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
    expect(t.realtime.publish.mock.calls[0][1]).toBe(t.db); // same db as the write
  };

  it('schedule, busy dates and gallery removal publish with the caller\'s db (the admin transaction)', async () => {
    const schedule = make([[provider], [], []]);
    await schedule.svc.replaceSchedule('u1', { days: [{ weekday: 0, isOpen: true, start: '16:00', end: '23:00' }] } as never, schedule.db);
    announced(schedule);

    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const busy = make([[provider], []]);
    await busy.svc.addBusyDate('u1', tomorrow, busy.db);
    announced(busy);

    const free = make([[provider], []]);
    await free.svc.removeBusyDate('u1', tomorrow, free.db);
    announced(free);

    const gallery = make([[provider], []]);
    await gallery.svc.removeGalleryImage('u1', '0d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b');
    announced(gallery);
    for (const t of [schedule, busy, free, gallery]) expect(t.remaining()).toBe(0);
  });

  it('a refused edit announces nothing', async () => {
    const t = make([[{ ...provider, pricingModel: 'packages' }]]);
    await expect(t.svc.updateStaffPricing('u1', {} as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.realtime.publish).not.toHaveBeenCalled();
  });
});

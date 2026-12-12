import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import {
  adminAddOnsSchema,
  adminBusyDateSchema,
  adminCreateProviderSchema,
  adminPackagesSchema,
  adminProfileSchema,
  adminScheduleSchema,
  adminStaffPricingSchema,
  adminTeamPermissionsSchema,
  calendarQuery,
  changedFields,
  noteSchema,
  providerBookingsQuery,
  reasonOnlySchema,
} from './admin-provider-mgmt.schemas.js';
import { AdminProviderMgmtService } from './admin-provider-mgmt.service.js';

const reason = 'طلب المقدّم عبر الدعم';
const week = Array.from({ length: 7 }, (_, d) => ({ dayOfWeek: d, enabled: true, fromTime: '09:00', toTime: '17:00' }));
const someCategory = 'photographers';

describe('admin provider management schemas', () => {
  it('require a reason (3-300 chars) on every write', () => {
    expect(adminPackagesSchema.safeParse({ packages: [] }).success).toBe(false);
    expect(adminPackagesSchema.safeParse({ packages: [], reason: 'x' }).success).toBe(false);
    expect(adminPackagesSchema.safeParse({ packages: [], reason }).success).toBe(true);
    expect(adminAddOnsSchema.safeParse({ addOns: [] }).success).toBe(false);
    expect(adminScheduleSchema.safeParse({ days: week }).success).toBe(false);
    expect(adminScheduleSchema.safeParse({ days: week, reason }).success).toBe(true);
    expect(adminBusyDateSchema.safeParse({ date: '2026-12-20' }).success).toBe(false);
    expect(reasonOnlySchema.safeParse({}).success).toBe(false);
    expect(reasonOnlySchema.safeParse({ reason: 'a'.repeat(301) }).success).toBe(false);
    expect(adminProfileSchema.safeParse({ city: 'الرياض' }).success).toBe(false);
  });

  it('reject unknown keys (strict)', () => {
    expect(adminPackagesSchema.safeParse({ packages: [], reason, extra: 1 }).success).toBe(false);
    expect(reasonOnlySchema.safeParse({ reason, date: '2026-12-20' }).success).toBe(false);
    expect(adminProfileSchema.safeParse({ city: 'الرياض', reason, status: 'approved' }).success).toBe(false);
    // Out of scope for admins: cover image, bank and identity fields.
    expect(adminProfileSchema.safeParse({ coverFileId: null, reason }).success).toBe(false);
    expect(adminProfileSchema.safeParse({ iban: 'SA00', reason }).success).toBe(false);
    expect(noteSchema.safeParse({ text: 'ملاحظة', reason }).success).toBe(false);
  });

  it('keep the provider-side rules (staff pricing refinements, schedule shape)', () => {
    const staff = { qahwajiCapacity: 2, qahwajiUnitPrice: 0, sabbabCapacity: 0, sabbabUnitPrice: 0, reason };
    expect(adminStaffPricingSchema.safeParse(staff).success).toBe(false);
    expect(adminStaffPricingSchema.safeParse({ ...staff, qahwajiUnitPrice: 150 }).success).toBe(true);
    expect(adminStaffPricingSchema.safeParse({ ...staff, qahwajiUnitPrice: 150, x: 1 }).success).toBe(false);
    expect(adminScheduleSchema.safeParse({ days: week.slice(1), reason }).success).toBe(false);
  });

  it('profile: category validated by categorySchema, something to update required', () => {
    expect(adminProfileSchema.safeParse({ category: someCategory, reason }).success).toBe(true);
    expect(adminProfileSchema.safeParse({ category: 'Not A Category!', reason }).success).toBe(false);
    expect(adminProfileSchema.safeParse({ reason }).success).toBe(false);
    expect(adminProfileSchema.parse({ displayName: '  لقطة  ', reason })).toEqual({ displayName: 'لقطة', reason });
  });

  it('team permissions: provider-side keys + reason, at least one permission', () => {
    expect(adminTeamPermissionsSchema.safeParse({ canUpdateStatus: true, reason }).success).toBe(true);
    expect(adminTeamPermissionsSchema.safeParse({ reason }).success).toBe(false);
    expect(adminTeamPermissionsSchema.safeParse({ canUpdateStatus: true }).success).toBe(false);
    expect(adminTeamPermissionsSchema.safeParse({ canUpdateStatus: true, reason, isOwner: true }).success).toBe(false);
    expect(adminTeamPermissionsSchema.safeParse({ canUpdateStatus: 'yes', reason }).success).toBe(false);
  });

  it('notes, bookings and calendar queries are bounded', () => {
    expect(noteSchema.safeParse({ text: '' }).success).toBe(false);
    expect(noteSchema.safeParse({ text: 'a'.repeat(1001) }).success).toBe(false);
    expect(providerBookingsQuery.safeParse({ limit: '500' }).success).toBe(false);
    expect(providerBookingsQuery.safeParse({ status: 'nope' }).success).toBe(false);
    expect(providerBookingsQuery.parse({ status: 'paid' })).toEqual({ page: 1, limit: 20, status: 'paid' });
    expect(calendarQuery.safeParse({ month: '2026-13' }).success).toBe(false);
    expect(calendarQuery.safeParse({}).success).toBe(false);
  });
});

describe('changedFields', () => {
  it('lists only the names whose value differs, arrays by content', () => {
    const current = { city: 'الرياض', bio: 'x', subCategories: ['a', 'b'], category: 'corners' };
    expect(changedFields(current, { city: 'الرياض', bio: 'y' })).toEqual(['bio']);
    expect(changedFields(current, { subCategories: ['a', 'b'] })).toEqual([]);
    expect(changedFields(current, { subCategories: ['b', 'a'], category: undefined })).toEqual(['subCategories']);
    expect(changedFields(current, { category: 'photographers' })).toEqual(['category']);
  });
});

describe('AdminProviderMgmtService writes', () => {
  const actor = { id: 'admin-1', ip: '127.0.0.1' };
  const providerRow = { id: 'p1', ownerUserId: 'owner-1' };
  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const providers = {
      updateProfile: vi.fn().mockResolvedValue({}),
      replacePackages: vi.fn().mockResolvedValue({}),
      replaceAddOns: vi.fn().mockResolvedValue({}),
      updateStaffPricing: vi.fn().mockResolvedValue({}),
      replaceSchedule: vi.fn().mockResolvedValue([]),
      addBusyDate: vi.fn().mockResolvedValue(undefined),
      removeBusyDate: vi.fn().mockResolvedValue(undefined),
      changed: vi.fn().mockResolvedValue(undefined),
      calendar: vi.fn(),
    };
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const notifications = { notify: vi.fn().mockResolvedValue(undefined) };
    const team = { updatePermissionsForProvider: vi.fn().mockResolvedValue({}), removeForProvider: vi.fn().mockResolvedValue(undefined) };
    const svc = new AdminProviderMgmtService(db, providers as never, audit as never, notifications as never, team as never, { requireActive: async (s: string) => ({ slug: s }), requireExisting: async (s: string) => ({ slug: s, name: s }), changed: async () => undefined } as never);
    return { svc, providers, team, audit, notifications, calls, remaining };
  };

  it('packages: calls ProvidersService with the owner id, then audits and notifies', async () => {
    const t = make([[providerRow]]);
    await t.svc.replacePackages(actor, 'p1', { packages: [], reason });
    expect(t.providers.replacePackages).toHaveBeenCalledWith('owner-1', { packages: [] }, expect.anything()); // runs in the same transaction as the audit row
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin-1',
        action: 'admin.provider_packages_replaced',
        entityType: 'provider',
        entityId: 'p1',
        metadata: { fields: ['packages'], reason },
        ip: '127.0.0.1',
      }),
      expect.anything(),
    );
    expect(t.notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner-1', role: 'provider', body: expect.stringContaining(reason) }),
      expect.anything(),
    );
    expect(t.remaining()).toBe(0);
  });

  it('staff pricing, schedule, add-ons and busy dates go through the owner id too', async () => {
    const t = make([[providerRow], [providerRow], [providerRow], [providerRow], [providerRow]]);
    const pricing = { qahwajiCapacity: 2, qahwajiUnitPrice: 15_000, sabbabCapacity: 0, sabbabUnitPrice: 0 };
    await t.svc.updateStaffPricing(actor, 'p1', { ...pricing, reason });
    await t.svc.replaceSchedule(actor, 'p1', { days: week, reason });
    await t.svc.replaceAddOns(actor, 'p1', { addOns: [], reason });
    await t.svc.addBusyDate(actor, 'p1', { date: '2026-12-20', reason });
    await t.svc.removeBusyDate(actor, 'p1', '2026-12-20', reason);
    expect(t.providers.updateStaffPricing).toHaveBeenCalledWith('owner-1', pricing, expect.anything()); // runs in the same transaction as the audit row
    expect(t.providers.replaceSchedule).toHaveBeenCalledWith('owner-1', { days: week }, expect.anything()); // runs in the same transaction as the audit row
    expect(t.providers.replaceAddOns).toHaveBeenCalledWith('owner-1', { addOns: [] }, expect.anything()); // runs in the same transaction as the audit row
    expect(t.providers.addBusyDate).toHaveBeenCalledWith('owner-1', '2026-12-20', expect.anything()); // runs in the same transaction as the audit row
    expect(t.providers.removeBusyDate).toHaveBeenCalledWith('owner-1', '2026-12-20', expect.anything()); // runs in the same transaction as the audit row
    expect(t.audit.record).toHaveBeenCalledTimes(5);
    expect(t.notifications.notify).toHaveBeenCalledTimes(5);
    const actions = t.audit.record.mock.calls.map(([e]) => (e as { action: string }).action);
    expect(actions).toEqual([
      'admin.provider_staff_pricing_updated',
      'admin.provider_schedule_replaced',
      'admin.provider_add_ons_replaced',
      'admin.provider_busy_date_added',
      'admin.provider_busy_date_removed',
    ]);
  });

  it('unknown provider: 404, nothing written', async () => {
    const t = make([[]]);
    await expect(t.svc.replacePackages(actor, 'p404', { packages: [], reason })).rejects.toBeInstanceOf(NotFoundException);
    expect(t.providers.replacePackages).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('a provider-side rejection is not audited or notified', async () => {
    const t = make([[providerRow]]);
    t.providers.replacePackages.mockRejectedValueOnce(new ConflictException('staff pricing'));
    await expect(t.svc.replacePackages(actor, 'p1', { packages: [], reason })).rejects.toBeInstanceOf(ConflictException);
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  const current = {
    ...providerRow,
    displayName: 'لقطة',
    bio: '',
    city: 'الرياض',
    gender: 'both',
    subCategories: [],
    category: 'photographers',
  };

  it('profile: only changed fields are written and audited; category via a guarded update', async () => {
    const t = make([[current], [{ id: 'p1' }]]);
    await t.svc.updateProfile(actor, 'p1', { displayName: 'لقطة', city: 'جدة', category: 'corners', reason });
    expect(t.providers.updateProfile).toHaveBeenCalledWith('owner-1', { city: 'جدة' }, expect.anything()); // runs in the same transaction as the audit row
    expect(t.calls.some((c) => c.method === 'update')).toBe(true);
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'admin.provider_profile_updated', metadata: { fields: ['city', 'category'], reason } }),
      expect.anything(),
    );
    expect(t.notifications.notify).toHaveBeenCalledTimes(1);
    expect(t.providers.changed).not.toHaveBeenCalled(); // ProvidersService.updateProfile announces it (no duplicate)
    expect(t.remaining()).toBe(0);
  });

  it('profile: a category-only change announces provider.changed in the transaction', async () => {
    const t = make([[current], [{ id: 'p1' }]]);
    await t.svc.updateProfile(actor, 'p1', { category: 'corners', reason });
    expect(t.providers.updateProfile).not.toHaveBeenCalled();
    expect(t.providers.changed).toHaveBeenCalledExactlyOnceWith('p1', expect.anything());
    expect(t.remaining()).toBe(0);
  });

  it('profile: category in a status that may not change → 409, no trail', async () => {
    const t = make([[current], []]);
    await expect(t.svc.updateProfile(actor, 'p1', { category: 'corners', reason })).rejects.toBeInstanceOf(ConflictException);
    expect(t.providers.updateProfile).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('profile: nothing differs → no write, no audit, no notification', async () => {
    const t = make([[current]]);
    await t.svc.updateProfile(actor, 'p1', { city: 'الرياض', category: 'photographers', reason });
    expect(t.providers.updateProfile).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('team: TeamService gets the provider id (not the owner), reason stripped; audited with memberId and notified', async () => {
    const t = make([[providerRow], [providerRow]]);
    await t.svc.updateTeamPermissions(actor, 'p1', 'm1', { canViewFinancials: false, reason });
    await t.svc.removeTeamMember(actor, 'p1', 'm1', reason);
    expect(t.team.updatePermissionsForProvider).toHaveBeenCalledWith('p1', 'm1', { canViewFinancials: false }, expect.anything()); // runs in the same transaction as the audit row
    expect(t.team.removeForProvider).toHaveBeenCalledWith('p1', 'm1', expect.anything()); // runs in the same transaction as the audit row
    expect(t.audit.record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ action: 'admin.provider_team_permissions', entityId: 'p1', metadata: { memberId: 'm1', fields: ['canViewFinancials'], reason } }),
      expect.anything(),
    );
    expect(t.audit.record).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ action: 'admin.provider_team_remove', metadata: { memberId: 'm1', fields: ['status'], reason } }),
      expect.anything(),
    );
    expect(t.notifications.notify).toHaveBeenCalledTimes(2);
    expect(t.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1', role: 'provider' }), expect.anything());
  });

  it('team: unknown member (TeamService 404) → nothing audited', async () => {
    const t = make([[providerRow]]);
    t.team.removeForProvider.mockRejectedValueOnce(new NotFoundException());
    await expect(t.svc.removeTeamMember(actor, 'p1', 'm404', reason)).rejects.toBeInstanceOf(NotFoundException);
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('calendar returns only id, code, date, status and start time', async () => {
    const t = make([[providerRow]]);
    t.providers.calendar.mockResolvedValue({
      month: '2026-12',
      busyDates: ['2026-12-05'],
      bookings: [{ id: 'b1', code: 'DY-1', date: '2026-12-10', status: 'paid', startTime: '18:00', venueName: 'x', customerName: 'سارة' }],
    });
    await expect(t.svc.calendar('p1', '2026-12')).resolves.toEqual({
      month: '2026-12',
      busyDates: ['2026-12-05'],
      bookings: [{ id: 'b1', code: 'DY-1', date: '2026-12-10', status: 'paid', startTime: '18:00' }],
    });
    expect(t.providers.calendar).toHaveBeenCalledWith('owner-1', '2026-12');
  });
});

describe('POST admin/providers (create provider from the dashboard)', () => {
  const nationalId = '1087654321';
  const iban = 'SA0380000000608010167519';
  const body = {
    category: 'photographers',
    entityType: 'freelance',
    legalName: 'سارة محمد',
    nationalId,
    displayName: 'لقطة',
    city: 'الرياض',
    bankName: 'الراجحي',
    accountHolderName: 'سارة محمد',
    iban,
    pricingModel: 'packages',
    packages: [{ name: 'باقة', hours: 2, price: 500 }],
    owner: { phone: '0551234567', name: 'سارة' },
    status: 'pending',
    reason,
  };
  const staffUser = (perms: string[]) =>
    ({
      id: 'admin-1',
      phone: '+966500000000',
      name: 'Admin',
      isAdmin: true,
      staff: { roleId: 'r', roleName: 'ops', isOwner: false, permissions: new Set(perms) },
      customerPausedAt: null,
    }) as never;
  const manager = staffUser(['providers.manage']);
  const reviewer = staffUser(['providers.manage', 'applications.review']);
  const input = (over: Record<string, unknown> = {}) => adminCreateProviderSchema.parse({ ...body, ...over });

  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const providers = { submitApplication: vi.fn().mockResolvedValue({ id: 'p-new', status: 'pending' }), changed: vi.fn().mockResolvedValue(undefined) };
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const notifications = { notify: vi.fn().mockResolvedValue(undefined) };
    const svc = new AdminProviderMgmtService(db, providers as never, audit as never, notifications as never, {} as never, { requireActive: async (s: string) => ({ slug: s }), requireExisting: async (s: string) => ({ slug: s, name: s }), changed: async () => undefined } as never);
    return { svc, providers, audit, notifications, calls, remaining };
  };

  it('schema: application without documents + owner/status/reason, strict, refinements kept', () => {
    const parsed = input();
    expect(parsed.owner.phone).toBe('+966551234567');
    expect('documents' in parsed).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, documents: [] }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, status: 'paused' }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, owner: { phone: '123', name: 'سارة' } }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, owner: { phone: '0551234567' } }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, reason: undefined }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, packages: [] }).success).toBe(false); // packages model needs one
    expect(adminCreateProviderSchema.safeParse({ ...body, pricingModel: 'staff_capacity' }).success).toBe(false);
    expect(adminCreateProviderSchema.safeParse({ ...body, iban: 'SA00' }).success).toBe(false);
  });

  it('new owner: creates a passwordless account, submits the application without documents, audits and notifies', async () => {
    const t = make([[], [{ id: 'u-new' }]]);
    await expect(t.svc.createProvider(manager, '127.0.0.1', input())).resolves.toEqual({
      id: 'p-new',
      ownerUserId: 'u-new',
      ownerCreated: true,
      status: 'pending',
    });
    const insert = t.calls.find((c) => c.method === 'values');
    expect(insert?.args[0]).toEqual(
      expect.objectContaining({
        phone: '+966551234567',
        passwordHash: null,
        name: 'سارة',
        fullName: 'سارة',
        username: expect.stringMatching(/^u_[0-9a-f]{12}$/),
      }),
    );
    expect(t.providers.submitApplication).toHaveBeenCalledTimes(1);
    const [ownerId, app, ip, tx, opts] = t.providers.submitApplication.mock.calls[0] as unknown[];
    expect(ownerId).toBe('u-new');
    expect(app).toEqual(expect.objectContaining({ nationalId, iban, documents: [] }));
    expect(app).not.toHaveProperty('owner');
    expect(app).not.toHaveProperty('status');
    expect(app).not.toHaveProperty('reason');
    expect(ip).toBe('127.0.0.1');
    expect(tx).toBeDefined(); // runs in the same transaction
    expect(opts).toEqual({ byAdmin: true });
    expect(t.calls.some((c) => c.method === 'update')).toBe(false); // pending: no approval
    expect(t.audit.record).toHaveBeenCalledWith(
      {
        actorUserId: 'admin-1',
        action: 'admin.provider_created',
        entityType: 'provider',
        entityId: 'p-new',
        metadata: { ownerCreated: true, status: 'pending', reason },
        ip: '127.0.0.1',
      },
      expect.anything(),
    );
    const audited = JSON.stringify(t.audit.record.mock.calls);
    expect(audited).not.toContain(nationalId);
    expect(audited).not.toContain(iban);
    expect(t.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-new', role: 'provider' }), expect.anything());
    expect(t.remaining()).toBe(0);
  });

  it('existing active account without a provider is reused', async () => {
    const t = make([[{ id: 'u1', status: 'active', isAdmin: false }], []]);
    const res = await t.svc.createProvider(manager, undefined, input());
    expect(res).toEqual({ id: 'p-new', ownerUserId: 'u1', ownerCreated: false, status: 'pending' });
    expect(t.calls.some((c) => c.method === 'insert')).toBe(false);
    expect(t.providers.submitApplication).toHaveBeenCalledWith('u1', expect.objectContaining({ documents: [] }), undefined, expect.anything(), {
      byAdmin: true,
    });
  });

  it.each([
    ['staff account', { id: 'u1', status: 'active', isAdmin: true }],
    ['suspended account', { id: 'u1', status: 'suspended', isAdmin: false }],
  ])('%s → 409, nothing written', async (_label, row) => {
    const t = make([[row]]);
    await expect(t.svc.createProvider(manager, undefined, input())).rejects.toBeInstanceOf(ConflictException);
    expect(t.providers.submitApplication).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('phone that already owns a provider (any status) → 409', async () => {
    const t = make([[{ id: 'u1', status: 'active', isAdmin: false }], [{ id: 'p-old' }]]);
    await expect(t.svc.createProvider(manager, undefined, input())).rejects.toThrow('This phone already owns a provider');
    expect(t.providers.submitApplication).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it("status 'approved' needs applications.review (403 before any query)", async () => {
    const t = make([]);
    await expect(t.svc.createProvider(manager, undefined, input({ status: 'approved' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.calls).toHaveLength(0);
    expect(t.providers.submitApplication).not.toHaveBeenCalled();
  });

  it("status 'approved' with applications.review: guarded pending → approved update", async () => {
    const t = make([[], [{ id: 'u-new' }], [{ id: 'p-new' }]]);
    const res = await t.svc.createProvider(reviewer, undefined, input({ status: 'approved' }));
    expect(res).toEqual({ id: 'p-new', ownerUserId: 'u-new', ownerCreated: true, status: 'approved' });
    const set = t.calls.find((c) => c.method === 'set');
    expect(set?.args[0]).toEqual({ status: 'approved', approvedAt: expect.any(Date) });
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { ownerCreated: true, status: 'approved', reason } }),
      expect.anything(),
    );
    expect(t.providers.changed).toHaveBeenCalledExactlyOnceWith('p-new', expect.anything()); // approved: now listed in the app
    expect(t.remaining()).toBe(0);
  });

  it('unique violation inside the transaction (phone registered concurrently) → 409, nothing audited', async () => {
    const t = make([[], [{ id: 'u-new' }]]);
    t.providers.submitApplication.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505', constraint: 'users_phone_uq' }));
    await expect(t.svc.createProvider(manager, undefined, input())).rejects.toBeInstanceOf(ConflictException);
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });
});

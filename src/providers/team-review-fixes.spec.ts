import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { AdminProvidersService } from '../admin/admin-providers.service.js';
import { bookingView } from '../bookings/booking.view.js';
import { BookingsScheduler } from '../bookings/bookings.scheduler.js';
import { workerTasksQuery } from '../bookings/bookings.schemas.js';
import { BookingsService, notifyAssignedWorkers } from '../bookings/bookings.service.js';
import { CatalogService, listProvidersQuery } from '../catalog/catalog.service.js';
import { fakeDb } from '../common/test-db.js';
import { addDays, todayInRiyadh } from '../common/time.js';
import { LOCK_NS, tryXactLock } from '../db/database.js';
import { FilesService } from '../files/files.service.js';
import { UsersService } from '../users/users.service.js';
import { TeamService } from './team.service.js';

const dialect = new PgDialect();
const render = (s: unknown) => dialect.sqlToQuery(s as SQL);

const memberRow = (over: Record<string, unknown> = {}) => ({
  id: 'm1',
  providerId: 'p1',
  userId: 'w1',
  phone: '+966551234931',
  name: 'فهد العتيبي',
  roleTitle: 'قهوجي',
  status: 'active',
  canViewScheduleAndLocation: true,
  canUpdateStatus: true,
  canMessageCustomer: false,
  canViewFinancials: false,
  invitedAt: new Date('2026-11-01T00:00:00Z'),
  acceptedAt: new Date('2026-11-02T00:00:00Z'),
  ...over,
});

const bookingRow = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  code: 'DY-100200',
  status: 'paid',
  providerId: 'p1',
  customerId: 'c1',
  eventDate: '2026-12-20',
  startTime: '18:00',
  durationHours: 4,
  venueName: 'استراحة الندى',
  districtName: 'الملقا',
  notes: 'البوابة الثالثة',
  guestCount: 80,
  gender: 'men',
  qahwajiCount: 2,
  sabbabCount: 1,
  packageName: null,
  addOns: [],
  subtotal: 100_000,
  serviceFee: 5000,
  discountCode: null,
  discountAmount: 0,
  vatAmount: 15_750,
  totalAmount: 120_750,
  platformCommission: 10_000,
  providerNetPayout: 90_000,
  paymentMethod: 'mada',
  rejectionReason: null,
  cancellationReason: null,
  responseDeadline: null,
  paymentDeadline: null,
  createdAt: new Date('2026-11-20T10:00:00Z'),
  acceptedAt: new Date('2026-11-20T10:05:00Z'),
  paidAt: new Date('2026-11-20T10:10:00Z'),
  onTheWayAt: null,
  arrivedAt: null,
  startedAt: null,
  completedAt: null,
  cancelledAt: null,
  rejectedAt: null,
  expiredAt: null,
  rated: false,
  ...over,
});

const extras = { providerName: 'دلة الكرم', providerCategory: 'qahwajis_men', providerCoverFileId: null, customerName: 'سارة محمد', assigned: [] };
const notifications = () => ({ notify: vi.fn().mockResolvedValue(undefined) });
const owner = { id: 'p1', ownerUserId: 'u1', status: 'approved', displayName: 'دلة الكرم' };
const locked = { rows: [{ locked: true }] };
const invite = { name: 'فهد العتيبي', phone: '+966551234931', roleTitle: 'قهوجي' };

const makeTeam = (results: unknown[], requireOwn = vi.fn().mockResolvedValue(owner)) => {
  const { db, calls, remaining } = fakeDb(results);
  const notif = notifications();
  return { svc: new TeamService(db, { requireOwn } as never, notif as never), calls, remaining, notif, requireOwn };
};

describe('F1 re-invite starts a fresh membership', () => {
  it('drops the previous membership\'s assignments in the invite transaction, after the row is reset', async () => {
    const { svc, calls, remaining } = makeTeam([
      [{ phone: '+966500000000' }],
      locked,
      [{ id: 'm1', status: 'removed', invitedAt: new Date(Date.now() - 3600_000) }],
      [{ size: 1, recent: 1 }],
      [memberRow({ status: 'pending_invite', userId: null, acceptedAt: null })],
      [],
    ]);
    await svc.invite('u1', invite);
    const methods = calls.map((c) => c.method);
    expect(methods.indexOf('update')).toBeLessThan(methods.indexOf('delete'));
    const del = calls.findIndex((c) => c.method === 'delete');
    const where = calls.slice(del).find((c) => c.method === 'where')!;
    const { sql, params } = render(where.args[0]);
    expect(sql).toContain('"booking_assignments"."team_member_id" = $');
    expect(params).toEqual(['m1']);
    expect(remaining()).toBe(0);
  });

  it('a brand-new invite has nothing to drop', async () => {
    const { svc, calls } = makeTeam([
      [{ phone: '+966500000000' }],
      locked,
      [],
      [{ size: 1, recent: 1 }],
      [memberRow({ status: 'pending_invite', userId: null, acceptedAt: null })],
      [],
    ]);
    await svc.invite('u1', invite);
    expect(calls.some((c) => c.method === 'delete')).toBe(false);
  });
});

describe('F2 only reviewed providers can invite', () => {
  it('a pending provider gets requireOwn\'s 403 and nothing is written or sent', async () => {
    const requireOwn = vi.fn().mockRejectedValue(new ForbiddenException({ message: 'Provider profile is pending', code: 'provider_pending' }));
    const { svc, calls, notif } = makeTeam([], requireOwn);
    await expect(svc.invite('u1', invite)).rejects.toBeInstanceOf(ForbiddenException);
    expect(requireOwn).toHaveBeenCalledWith('u1', ['approved', 'paused']);
    expect(calls).toHaveLength(0);
    expect(notif.notify).not.toHaveBeenCalled();
  });
});

describe('F3/F4/F5 worker view', () => {
  const worker = (perms: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    bookingView(bookingRow(over) as never, 'worker', extras, memberRow(perms) as never);

  it('without the schedule permission: every timeline timestamp and both reasons are null', () => {
    const v = worker({ canViewScheduleAndLocation: false }, { status: 'cancelled', cancelledAt: new Date(), cancellationReason: 'تغير موعد الزواج', rejectionReason: 'x' });
    expect(Object.values(v.timeline).every((t) => t === null)).toBe(true);
    expect(v.rejectionReason).toBeNull();
    expect(v.cancellationReason).toBeNull();
  });

  it('with the schedule permission: timeline and reasons are shown', () => {
    const v = worker({ canViewScheduleAndLocation: true }, { status: 'cancelled', cancellationReason: 'تغير الموعد' });
    expect(v.timeline.paidAt).toEqual(new Date('2026-11-20T10:10:00Z'));
    expect(v.cancellationReason).toBe('تغير الموعد');
  });

  it('a cancelled, expired or rejected booking hides venue, district and notes from workers (not from the provider)', () => {
    for (const status of ['cancelled', 'expired', 'rejected']) {
      expect(worker({ canViewScheduleAndLocation: true }, { status })).toMatchObject({ venueName: null, districtName: null, notes: '' });
    }
    expect(worker({ canViewScheduleAndLocation: true }, { status: 'completed' })).toMatchObject({ venueName: 'استراحة الندى' });
    const provider = bookingView(bookingRow({ status: 'cancelled' }) as never, 'provider', extras);
    expect(provider).toMatchObject({ venueName: 'استراحة الندى', districtName: 'الملقا' });
    expect(provider.timeline.createdAt).not.toBeNull();
  });

  it('A: workers get their own permissions; others get no viewerPermissions key', () => {
    const v = worker({ canMessageCustomer: true });
    expect(v.viewerPermissions).toEqual({ canViewScheduleAndLocation: true, canUpdateStatus: true, canMessageCustomer: true, canViewFinancials: false });
    expect(JSON.parse(JSON.stringify(bookingView(bookingRow() as never, 'customer', extras)))).not.toHaveProperty('viewerPermissions');
  });
});

describe('F3 progress does not reveal the event day', () => {
  const make = (participant: unknown) => {
    const { db, calls } = fakeDb([]);
    const svc = new BookingsService(db, { requireParticipant: vi.fn().mockResolvedValue(participant) } as never, {} as never, {} as never, notifications() as never, {} as never, {} as never);
    return { svc, calls };
  };
  const future = addDays(todayInRiyadh(), 5);

  it('a worker without the schedule permission gets a generic 409', async () => {
    const { svc, calls } = make({ role: 'worker', booking: bookingRow({ eventDate: future }), member: memberRow({ canViewScheduleAndLocation: false }) });
    const err = (await svc.progress({ id: 'w1' } as never, 'b1', 'onTheWay').catch((e: unknown) => e)) as ConflictException;
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe('This booking cannot be updated right now');
    expect(calls.some((c) => c.method === 'update')).toBe(false);
  });

  it('with the permission (or the provider), the specific message stays', async () => {
    const w = make({ role: 'worker', booking: bookingRow({ eventDate: future }), member: memberRow() });
    await expect(w.svc.progress({ id: 'w1' } as never, 'b1', 'onTheWay')).rejects.toThrow('The event has not started yet');
    const p = make({ role: 'provider', booking: bookingRow({ eventDate: future }), providerId: 'p1' });
    await expect(p.svc.progress({ id: 'u1' } as never, 'b1', 'onTheWay')).rejects.toThrow('The event has not started yet');
  });
});

describe('F6 chat attachments follow the chat permission', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const file = { buffer: png, size: png.length } as never;
  const make = (participant: unknown) => {
    const { db, calls } = fakeDb([]);
    const access = { requireParticipant: vi.fn().mockResolvedValue(participant) };
    return { svc: new FilesService(db, { UPLOAD_DIR: 'uploads' } as never, access as never), calls };
  };

  it('a worker without canMessageCustomer gets 404 (as on open()) and nothing is stored', async () => {
    const { svc, calls } = make({ role: 'worker', booking: bookingRow(), member: memberRow({ canMessageCustomer: false }) });
    await expect(svc.upload({ id: 'w1' } as never, 'chat_attachment', 'b1', file)).rejects.toBeInstanceOf(NotFoundException);
    expect(calls).toHaveLength(0);
  });
});

describe('F10 admin teams list masks phones', () => {
  it('phone is masked (same field name)', async () => {
    const m = memberRow();
    const { db } = fakeDb([
      [{ m, providerName: 'دلة الكرم', providerCategory: 'qahwajis_men', tasks: 2, completedTasks: 1, busy: false }],
      [{ total: 1 }],
      [{ total: 1, active: 1, pendingInvites: 0, busy: 0 }],
    ]);
    const svc = new AdminProvidersService(db, {} as never, {} as never, {} as never);
    const out = await svc.teams({ page: 1, limit: 20 } as never);
    expect(out.items[0].phone).toBe('+966 55 ••• 931');
    expect(JSON.stringify(out)).not.toContain('551234931');
  });
});

describe('F11 catalog price sorts', () => {
  const orders = async (sort: string) => {
    const { db, calls } = fakeDb([[], [{ total: 0 }]]);
    await new CatalogService(db).list(listProvidersQuery.parse({ sort }));
    return calls.filter((c) => c.method === 'orderBy').map((c) => c.args.map((a) => render(a).sql).join(', '))[0];
  };

  it('price_desc puts unpriced providers last; both directions end with the id tie-breaker', async () => {
    const desc = await orders('price_desc');
    expect(desc).toMatch(/DESC NULLS LAST, "providers"\."id" asc$/);
    expect(await orders('price_asc')).toMatch(/ asc, "providers"\."id" asc$/);
  });
});

describe('F12 booking requires a price for every requested role', () => {
  it('a staff role priced at 0 is a 400 (same rule as the catalog filter)', async () => {
    const provider = {
      id: 'p1',
      ownerUserId: 'u1',
      status: 'approved',
      pricingModel: 'staff_capacity',
      qahwajiCapacity: 2,
      qahwajiUnitPrice: 45_000,
      sabbabCapacity: 4,
      sabbabUnitPrice: 0,
    };
    const { db } = fakeDb([[provider], [], [], []]);
    const svc = new BookingsService(db, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const input = { providerId: 'p1', eventDate: addDays(todayInRiyadh(), 10), startTime: '18:00', qahwajiCount: 1, sabbabCount: 2, addOnIds: [] };
    const err = (await svc.quote({ id: 'c1' } as never, input as never).catch((e: unknown) => e)) as BadRequestException;
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('A requested staff role is not offered by this provider');
  });
});

describe('F13 advisory locks are namespaced per family', () => {
  it('uses the two-key form with a fixed namespace', async () => {
    const execute = vi.fn().mockResolvedValue(locked);
    await expect(tryXactLock({ execute } as never, LOCK_NS.booking, 'u1')).resolves.toBe(true);
    const { sql, params } = render(execute.mock.calls[0][0]);
    expect(sql).toBe('SELECT pg_try_advisory_xact_lock($1::int4, hashtext($2)) AS locked');
    expect(params).toEqual([LOCK_NS.booking, 'u1']);
    expect(new Set(Object.values(LOCK_NS)).size).toBe(Object.keys(LOCK_NS).length);
  });

  it('team invites lock their own family', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{ locked: false }] });
    const { db } = fakeDb([[{ phone: '+966500000000' }]]);
    const tx = { execute };
    const svc = new TeamService(
      { select: (db as { select: () => unknown }).select, transaction: (cb: (t: unknown) => unknown) => cb(tx) } as never,
      { requireOwn: vi.fn().mockResolvedValue(owner) } as never,
      notifications() as never,
    );
    await expect(svc.invite('u1', invite)).rejects.toBeInstanceOf(ConflictException);
    expect(render(execute.mock.calls[0][0]).params).toEqual([LOCK_NS.teamInvite, 'p1']);
  });
});

describe('F14 assigned workers hear about cancellations', () => {
  const workers = [
    { userId: 'w1', canViewSchedule: true },
    { userId: 'w2', canViewSchedule: false },
    { userId: null, canViewSchedule: true },
  ];

  it('only active, linked workers; the day only with the schedule permission; never the venue', async () => {
    const { db, calls } = fakeDb([workers]);
    const notif = notifications();
    await notifyAssignedWorkers(db, notif as never, bookingRow() as never);
    const sent = notif.notify.mock.calls[0][0] as { userId: string; role: string; kind: string; body: string }[];
    expect(sent.map((n) => n.userId)).toEqual(['w1', 'w2']);
    expect(sent.every((n) => n.role === 'worker' && n.kind === 'task_cancelled')).toBe(true);
    expect(sent[0].body).toContain('2026-12-20');
    expect(sent[1].body).not.toContain('2026-12-20');
    expect(JSON.stringify(sent)).not.toContain('استراحة');
    const where = render(calls.find((c) => c.method === 'where')!.args[0]);
    expect(where.params).toEqual(expect.arrayContaining(['b1', 'active', 'p1']));
  });

  it('no assigned workers: nothing is sent', async () => {
    const notif = notifications();
    await notifyAssignedWorkers(fakeDb([[]]).db, notif as never, bookingRow() as never);
    expect(notif.notify).not.toHaveBeenCalled();
  });

  it('customer cancel of an accepted booking notifies its team inside the transaction', async () => {
    const b = bookingRow({ status: 'cancelled' });
    const { db, remaining } = fakeDb([[b], [{ ownerUserId: 'u1' }], [workers[0]], [{ name: 'x', category: 'y', coverFileId: null }], [{ name: 'سارة' }], []]);
    const notif = notifications();
    const access = { requireParticipant: vi.fn().mockResolvedValue({ role: 'customer', booking: bookingRow({ status: 'accepted' }) }) };
    const svc = new BookingsService(db, access as never, { release: vi.fn() } as never, {} as never, notif as never, {} as never, {} as never);
    await svc.cancel({ id: 'c1' } as never, 'b1', 'تغير الموعد');
    expect(notif.notify).toHaveBeenLastCalledWith([expect.objectContaining({ userId: 'w1', kind: 'task_cancelled' })], expect.anything());
    expect(remaining()).toBe(0);
  });

  it('admin cancel notifies the team', async () => {
    const { db, remaining } = fakeDb([[bookingRow({ status: 'cancelled', paidAt: null })], [{ ownerUserId: 'u1' }], [workers[1]]]);
    const notif = notifications();
    const svc = new BookingsService(db, {} as never, { release: vi.fn() } as never, {} as never, notif as never, { record: vi.fn() } as never, {} as never);
    await svc.adminCancel({ id: 'a1' }, 'b1', 'حجز مكرر');
    expect(notif.notify).toHaveBeenCalledWith([expect.objectContaining({ userId: 'w2', kind: 'task_cancelled' })], expect.anything());
    expect(remaining()).toBe(0);
  });

  it('payment expiry notifies the team of each expired booking', async () => {
    const { db, remaining } = fakeDb([
      [{ id: 'b1', code: 'DY-1', customerId: 'c1', providerId: 'p1', eventDate: '2026-12-20' }],
      [{ paused: null, count: 1 }],
      [{ ownerUserId: 'u1' }],
      [workers[0]],
    ]);
    const notif = notifications();
    const scheduler = new BookingsScheduler(
      db,
      { NODE_ENV: 'test' } as never,
      { get: vi.fn().mockResolvedValue({ maxCustomerExpiredPayments: 3 }) } as never,
      { release: vi.fn() } as never,
      notif as never,
    );
    await scheduler.expireUnpaid();
    expect(notif.notify).toHaveBeenLastCalledWith([expect.objectContaining({ userId: 'w1', kind: 'task_cancelled', body: expect.stringContaining('2026-12-20') })], expect.anything());
    expect(remaining()).toBe(0);
  });
});

describe('F8 team mutations inside a caller\'s transaction', () => {
  it('updatePermissionsForProvider runs every query on the given transaction', async () => {
    const root = fakeDb([]);
    const tx = fakeDb([[memberRow({ canViewFinancials: true })], [{ tasks: 2 }]]);
    const svc = new TeamService(root.db, {} as never, notifications() as never);
    await expect(svc.updatePermissionsForProvider('p1', 'm1', { canViewFinancials: true }, tx.db)).resolves.toMatchObject({ tasksCount: 2 });
    expect(root.calls).toHaveLength(0);
    expect(tx.remaining()).toBe(0);
  });

  it('removeForProvider with a transaction: no nested transaction, the delete runs on it too', async () => {
    const transaction = vi.fn();
    const tx = fakeDb([[{ id: 'm1' }], []]);
    const svc = new TeamService({ transaction } as never, {} as never, notifications() as never);
    await svc.removeForProvider('p1', 'm1', tx.db);
    expect(transaction).not.toHaveBeenCalled();
    expect(tx.calls.map((c) => c.method)).toEqual(expect.arrayContaining(['update', 'delete']));
    expect(tx.remaining()).toBe(0);
  });

  it('removeForProvider without one opens its own transaction', async () => {
    const inner = fakeDb([[{ id: 'm1' }], []]);
    const transaction = vi.fn((cb: (t: unknown) => unknown) => cb(inner.db));
    const svc = new TeamService({ transaction } as never, {} as never, notifications() as never);
    await svc.removeForProvider('p1', 'm1');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(inner.remaining()).toBe(0);
  });
});

describe('B team list order', () => {
  it('is stable: invitedAt, then id', async () => {
    const { svc, calls } = makeTeam([[]]);
    await svc.list('u1');
    const order = calls.find((c) => c.method === 'orderBy')!.args.map((a) => render(a).sql).join(', ');
    // invitedAt is stored in the created_at column.
    expect(order).toBe('"team_members"."created_at" asc, "team_members"."id" asc');
  });
});

describe('A me(): worker memberships carry their permissions', () => {
  it('permissions object per membership', async () => {
    const { db } = fakeDb([
      [{ id: 'w1', phone: '+966551234931', customerPausedAt: null, expiredPaymentCount: 0, passwordHash: null, fullName: null, city: null }],
      [],
      [{ id: 'm1', providerId: 'p1', providerName: 'دلة الكرم', roleTitle: 'قهوجي', canViewScheduleAndLocation: false, canUpdateStatus: true, canMessageCustomer: true, canViewFinancials: false }],
      [{ pendingInvites: 0 }],
      [{ completed: 0 }],
      [],
    ]);
    const me = await new UsersService(db, {} as never).me('w1');
    expect(me.workerMemberships).toEqual([
      {
        id: 'm1',
        providerId: 'p1',
        providerName: 'دلة الكرم',
        roleTitle: 'قهوجي',
        permissions: { canViewScheduleAndLocation: false, canUpdateStatus: true, canMessageCustomer: true, canViewFinancials: false },
      },
    ]);
  });
});

describe('C GET /worker/tasks scope', () => {
  const run = async (scope?: 'upcoming' | 'past') => {
    const { db, calls } = fakeDb([[], [{ total: 7 }]]);
    const svc = new BookingsService(db, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const out = await svc.listForWorker('w1', { page: 1, limit: 20 }, scope);
    const wheres = calls.filter((c) => c.method === 'where').map((c) => render(c.args[0]));
    const order = calls.find((c) => c.method === 'orderBy')!.args.map((a) => render(a).sql).join(', ');
    return { out, wheres, order };
  };

  it('query: scope is optional, upcoming|past only, still strict', () => {
    expect(workerTasksQuery.parse({})).toEqual({ page: 1, limit: 20 });
    expect(workerTasksQuery.parse({ scope: 'upcoming' })).toMatchObject({ scope: 'upcoming' });
    expect(workerTasksQuery.safeParse({ scope: 'today' }).success).toBe(false);
    expect(workerTasksQuery.safeParse({ status: 'paid' }).success).toBe(false);
  });

  it('upcoming: active statuses only (no date rule), soonest first; total uses the same filter', async () => {
    const { out, wheres, order } = await run('upcoming');
    expect(out).toEqual({ page: 1, total: 7, items: [] });
    expect(wheres).toHaveLength(2);
    expect(wheres[0].sql).toBe(wheres[1].sql);
    expect(wheres[0].sql).not.toContain('event_date');
    const statuses = wheres[0].params.filter((p) => typeof p === 'string' && p !== 'w1' && p !== 'active' && p !== 'pending');
    expect(statuses).toEqual(['accepted', 'paid', 'onTheWay', 'arrived', 'inProgress']);
    expect(statuses).not.toContain('cancelled');
    expect(order).toBe('"bookings"."event_date" asc, "bookings"."start_time" asc, "bookings"."id" asc');
  });

  it('past: finished statuses only, newest first; no scope keeps the old order', async () => {
    const past = await run('past');
    expect(past.wheres[0].sql).not.toContain('event_date');
    const statuses = past.wheres[0].params.filter((p) => typeof p === 'string' && p !== 'w1' && p !== 'active' && p !== 'pending');
    expect(statuses).toEqual(['completed', 'cancelled', 'rejected', 'expired']);
    expect(past.order).toBe('"bookings"."event_date" desc, "bookings"."id" asc');
    const all = await run();
    expect(all.wheres[0].sql).not.toContain('event_date');
    expect(all.wheres[0].params).not.toContain('completed');
    expect(all.order).toBe('"bookings"."event_date" desc, "bookings"."id" asc');
    expect(all.out.total).toBe(7);
  });
});

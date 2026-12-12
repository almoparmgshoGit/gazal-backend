import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { BookingAccessService } from '../bookings/booking-access.service.js';
import { bookingView } from '../bookings/booking.view.js';
import { assignSchema } from '../bookings/bookings.schemas.js';
import { BookingsService } from '../bookings/bookings.service.js';
import { ChatService } from '../chat/chat.service.js';
import { fakeDb } from '../common/test-db.js';
import { WorkerService } from '../worker/worker.service.js';
import { inviteWorkerSchema, permissionsSchema } from './providers.schemas.js';
import { MAX_INVITES_PER_DAY, MAX_TEAM, TeamService } from './team.service.js';

const ID_A = '0d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';
const ID_B = '1d9f3b1e-6c1a-4f43-9b3c-2a1f0e9d8c7b';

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
  notes: 'البوابة الثالثة، اتصل على 0551234567',
  guestCount: 80,
  gender: 'men',
  qahwajiCount: 2,
  sabbabCount: 1,
  packageName: null,
  addOns: [{ id: 'a1', name: 'بخور', price: 5000 }],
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
  rated: false,
  ...over,
});

const extras = { providerName: 'دلة الكرم', providerCategory: 'qahwajis_men', providerCoverFileId: null, customerName: 'سارة محمد', assigned: [] };
const notifications = () => ({ notify: vi.fn().mockResolvedValue(undefined) });
const owner = { id: 'p1', ownerUserId: 'u1', status: 'approved', displayName: 'دلة الكرم' };

describe('team schemas', () => {
  it('invite: every spelling of a Saudi mobile becomes one E.164 number (no duplicate / self-invite bypass)', () => {
    const base = { name: 'فهد', roleTitle: 'قهوجي' };
    const spellings = ['0551234931', '551234931', '+966551234931', '00966551234931', '٠٥٥١٢٣٤٩٣١', '055 123 4931'];
    for (const phone of spellings) expect(inviteWorkerSchema.parse({ ...base, phone }).phone).toBe('+966551234931');
    expect(inviteWorkerSchema.safeParse({ ...base, phone: '0112345678' }).success).toBe(false);
    expect(inviteWorkerSchema.safeParse({ ...base, phone: '0551234931', status: 'active' }).success).toBe(false);
    expect(inviteWorkerSchema.safeParse({ ...base, name: 'ف', phone: '0551234931' }).success).toBe(false);
    expect(inviteWorkerSchema.safeParse({ ...base, roleTitle: 'x'.repeat(41), phone: '0551234931' }).success).toBe(false);
  });

  it('permissions: booleans only, at least one, no other columns', () => {
    expect(permissionsSchema.safeParse({}).success).toBe(false);
    expect(permissionsSchema.safeParse({ canViewFinancials: 'yes' }).success).toBe(false);
    expect(permissionsSchema.safeParse({ canViewFinancials: true, status: 'active' }).success).toBe(false);
    expect(permissionsSchema.safeParse({ canViewFinancials: true, providerId: ID_A }).success).toBe(false);
  });

  it('assignments: uuids, unique, at most 20', () => {
    expect(assignSchema.safeParse({ teamMemberIds: [ID_A, ID_A] }).success).toBe(false);
    expect(assignSchema.safeParse({ teamMemberIds: ['m1'] }).success).toBe(false);
    expect(assignSchema.safeParse({ teamMemberIds: Array.from({ length: 21 }, (_, i) => `${String(i).padStart(8, '0')}-6c1a-4f43-9b3c-2a1f0e9d8c7b`) }).success).toBe(false);
    expect(assignSchema.safeParse({ teamMemberIds: [ID_A, ID_B] }).success).toBe(true);
    expect(assignSchema.safeParse({ teamMemberIds: [] }).success).toBe(true);
  });
});

describe('TeamService', () => {
  const make = (results: unknown[], requireOwn = vi.fn().mockResolvedValue(owner)) => {
    const { db, calls, remaining } = fakeDb(results);
    const notif = notifications();
    const svc = new TeamService(db, { requireOwn } as never, notif as never);
    return { svc, calls, remaining, notif, requireOwn };
  };
  const input = { name: 'فهد العتيبي', phone: '+966551234931', roleTitle: 'قهوجي' };
  const locked = { rows: [{ locked: true }] };

  it('the owner cannot invite their own number', async () => {
    const { svc, calls } = make([[{ phone: '+966551234931' }]]);
    await expect(svc.invite('u1', input)).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.method === 'insert')).toBe(false);
  });

  it('a pending or active member is a conflict (no overwrite of their row)', async () => {
    const { svc, calls } = make([[{ phone: '+966500000000' }], locked, [{ id: 'm1', status: 'active', invitedAt: new Date() }]]);
    await expect(svc.invite('u1', input)).rejects.toBeInstanceOf(ConflictException);
    expect(calls.some((c) => c.method === 'update' || c.method === 'insert')).toBe(false);
  });

  it('concurrent invites: a busy lock answers 409 instead of racing past the limits', async () => {
    const { svc } = make([[{ phone: '+966500000000' }], { rows: [{ locked: false }] }]);
    await expect(svc.invite('u1', input)).rejects.toBeInstanceOf(ConflictException);
  });

  it('team size and the daily invite budget are enforced', async () => {
    const full = make([[{ phone: '+966500000000' }], locked, [], [{ size: MAX_TEAM, recent: 0 }]]);
    await expect(full.svc.invite('u1', input)).rejects.toBeInstanceOf(BadRequestException);
    const spam = make([[{ phone: '+966500000000' }], locked, [], [{ size: 3, recent: MAX_INVITES_PER_DAY }]]);
    const err = await spam.svc.invite('u1', input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(spam.notif.notify).not.toHaveBeenCalled();
  });

  it('a new invite notifies the registered invitee', async () => {
    const { svc, calls, notif, remaining } = make([
      [{ phone: '+966500000000' }],
      locked,
      [],
      [{ size: 1, recent: 1 }],
      [memberRow({ status: 'pending_invite', userId: null, acceptedAt: null })],
      [{ id: 'w1' }],
    ]);
    const view = await svc.invite('u1', input);
    // Every permission starts off: the owner grants each one per worker.
    expect(calls.find((c) => c.method === 'values')?.args[0]).toMatchObject({
      canViewScheduleAndLocation: false,
      canUpdateStatus: false,
      canMessageCustomer: false,
      canViewFinancials: false,
    });
    expect(view).toMatchObject({ status: 'pending_invite', phoneMasked: '+966 55 ••• 931', tasksCount: 0 });
    expect(view).not.toHaveProperty('phone');
    expect(notif.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'w1', role: 'worker', kind: 'team_invite' }), expect.anything());
    expect(remaining()).toBe(0);
  });

  it('re-inviting a removed member resets their permissions and does not re-notify within 24h', async () => {
    const { svc, calls, notif, remaining } = make([
      [{ phone: '+966500000000' }],
      locked,
      [{ id: 'm1', status: 'removed', invitedAt: new Date(Date.now() - 3600_000) }],
      [{ size: 1, recent: 1 }],
      [memberRow({ status: 'pending_invite', userId: null })],
      [], // the previous membership's assignments are dropped
    ]);
    await svc.invite('u1', input);
    const set = calls.find((c) => c.method === 'set')?.args[0] as Record<string, unknown>;
    expect(set).toMatchObject({
      status: 'pending_invite',
      userId: null,
      acceptedAt: null,
      canViewScheduleAndLocation: false,
      canUpdateStatus: false,
      canMessageCustomer: false,
      canViewFinancials: false,
    });
    expect(notif.notify).not.toHaveBeenCalled();
    expect(remaining()).toBe(0);
  });

  it('permissions: another provider\'s (or a removed) member id is 404; owner call is scoped to their provider', async () => {
    const { svc, requireOwn } = make([[]]);
    await expect(svc.updatePermissions('u1', 'm-other', { canViewFinancials: true })).rejects.toBeInstanceOf(NotFoundException);
    expect(requireOwn).toHaveBeenCalledWith('u1');
    const admin = make([[]]);
    await expect(admin.svc.updatePermissionsForProvider('p2', 'm1', { canViewFinancials: true })).rejects.toBeInstanceOf(NotFoundException);
    expect(admin.requireOwn).not.toHaveBeenCalled();
  });

  it('permissions: returns the member with its real task count', async () => {
    const { svc, calls } = make([[memberRow({ canViewFinancials: true })], [{ tasks: 3 }]]);
    await expect(svc.updatePermissionsForProvider('p1', 'm1', { canViewFinancials: true })).resolves.toMatchObject({
      tasksCount: 3,
      permissions: { canViewFinancials: true },
    });
    expect(calls.find((c) => c.method === 'set')?.args[0]).toEqual({ canViewFinancials: true });
  });

  it('remove: 404 for another provider\'s member, nothing unassigned', async () => {
    const { svc, calls } = make([[]]);
    await expect(svc.removeForProvider('p2', 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.some((c) => c.method === 'delete')).toBe(false);
  });

  it('remove: marks removed and unassigns open bookings in the same transaction (owner delegates)', async () => {
    const { db, calls, remaining } = fakeDb([[{ id: 'm1' }], []]);
    const run = (db as unknown as { transaction: (cb: (tx: unknown) => unknown) => unknown }).transaction;
    const transaction = vi.fn((cb: (tx: unknown) => unknown): unknown => run(cb));
    const requireOwn = vi.fn().mockResolvedValue(owner);
    const svc = new TeamService({ transaction } as never, { requireOwn } as never, notifications() as never);
    await svc.remove('u1', 'm1');
    expect(requireOwn).toHaveBeenCalledWith('u1');
    expect(transaction).toHaveBeenCalledTimes(1);
    const methods = calls.map((c) => c.method);
    expect(methods.indexOf('update')).toBeLessThan(methods.indexOf('delete'));
    expect(calls.find((c) => c.method === 'set')?.args[0]).toEqual({ status: 'removed' });
    expect(remaining()).toBe(0);
  });

  it('removeForProvider does not look at provider status (admin acts on paused providers)', async () => {
    const requireOwn = vi.fn();
    const { svc } = make([[{ id: 'm1' }], []], requireOwn);
    await svc.removeForProvider('p1', 'm1');
    expect(requireOwn).not.toHaveBeenCalled();
  });
});

describe('WorkerService invites', () => {
  const user = { id: 'w1', phone: '+966551234931' } as never;
  const make = (results: unknown[]) => {
    const { db, calls } = fakeDb(results);
    const notif = notifications();
    return { svc: new WorkerService(db, notif as never), notif, calls };
  };

  it('accept is bound to the caller\'s phone and to pending invites (double accept / removed invite → 404)', async () => {
    const { svc, calls, notif } = make([[]]);
    await expect(svc.accept(user, 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(notif.notify).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === 'where')).toBe(true);
  });

  it('the provider owner cannot join their own team', async () => {
    const { svc, notif } = make([[memberRow()], [{ ownerUserId: 'w1' }]]);
    await expect(svc.accept(user, 'm1')).rejects.toBeInstanceOf(BadRequestException);
    expect(notif.notify).not.toHaveBeenCalled();
  });

  it('accept activates and tells the owner', async () => {
    const { svc, notif } = make([[memberRow()], [{ ownerUserId: 'u1' }]]);
    await expect(svc.accept(user, 'm1')).resolves.toEqual({ id: 'm1', status: 'active' });
    expect(notif.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', kind: 'team_joined' }), expect.anything());
  });

  it('decline of an unknown / foreign / already handled invite is 404', async () => {
    const { svc } = make([[]]);
    await expect(svc.decline(user, 'm1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('worker booking view (permissions enforced server-side)', () => {
  const view = (perms: Record<string, boolean>) => bookingView(bookingRow() as never, 'worker', extras, memberRow(perms) as never);

  it('without schedule & location: no day, time, venue, district or notes', () => {
    const v = view({ canViewScheduleAndLocation: false });
    expect(v).toMatchObject({ eventDate: null, startTime: null, venueName: null, districtName: null, notes: '' });
  });

  it('with schedule & location: all of them', () => {
    const v = view({ canViewScheduleAndLocation: true });
    expect(v).toMatchObject({ eventDate: '2026-12-20', startTime: '18:00', venueName: 'استراحة الندى', districtName: 'الملقا' });
  });

  it('without financials: no pricing, add-on prices or payment method', () => {
    const v = view({ canViewFinancials: false });
    expect(v.pricing).toBeNull();
    expect(v.paymentMethod).toBeNull();
    expect(v.addOns[0]).not.toHaveProperty('price');
  });

  it('with financials: provider-side amounts, never the customer totals', () => {
    const v = view({ canViewFinancials: true });
    expect(v.pricing).toMatchObject({ subtotal: 1000, providerNetPayout: 900 });
    expect(v.pricing?.totalAmount).toBeUndefined();
  });

  it('never the customer\'s full name or phone', () => {
    const v = view({ canViewScheduleAndLocation: true, canViewFinancials: true });
    expect(v.customer).toEqual({ name: 'سارة', initial: 'س' });
    expect(JSON.stringify(v)).not.toContain('محمد');
  });
});

describe('booking access for team members', () => {
  it('a member not actively assigned to the booking (removed, pending, other provider) gets nothing', async () => {
    const { db, calls } = fakeDb([[{ booking: bookingRow(), ownerUserId: 'u1' }], []]);
    const access = new BookingAccessService(db);
    await expect(access.participant('w1', 'b1')).resolves.toBeNull();
    expect(calls.filter((c) => c.method === 'innerJoin')).toHaveLength(2);
  });
});

describe('BookingsService team actions', () => {
  const make = (results: unknown[], participant?: unknown) => {
    const { db, calls, remaining } = fakeDb(results);
    const notif = notifications();
    const access = { requireParticipant: vi.fn().mockResolvedValue(participant) };
    const svc = new BookingsService(db, access as never, {} as never, {} as never, notif as never, {} as never, {} as never);
    return { svc, calls, remaining, notif, access };
  };
  const user = { id: 'u1', phone: '+966500000000' } as never;

  it('a worker without canUpdateStatus cannot move the booking; a customer never can', async () => {
    const worker = make([], { role: 'worker', booking: bookingRow(), member: memberRow({ canUpdateStatus: false }) });
    await expect(worker.svc.progress(user, 'b1', 'arrived')).rejects.toBeInstanceOf(ForbiddenException);
    expect(worker.calls.some((c) => c.method === 'update')).toBe(false);
    const customer = make([], { role: 'customer', booking: bookingRow() });
    await expect(customer.svc.progress(user, 'b1', 'arrived')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('assign: someone else\'s booking is 404, a non-workable status is 409', async () => {
    const foreign = make([[owner], []]);
    await expect(foreign.svc.assignWorkers(user, 'b1', [ID_A])).rejects.toBeInstanceOf(NotFoundException);
    const done = make([[owner], [bookingRow({ status: 'completed' })]]);
    await expect(done.svc.assignWorkers(user, 'b1', [ID_A])).rejects.toBeInstanceOf(ConflictException);
  });

  it('assign: an inactive / foreign member is a 400 and nothing changes', async () => {
    const { svc, calls } = make([[owner], [bookingRow()], [{ id: ID_A, userId: 'w1', canViewSchedule: true }]]);
    await expect(svc.assignWorkers(user, 'b1', [ID_A, ID_B])).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.method === 'delete' || c.method === 'insert')).toBe(false);
  });

  it('assign: only newly added members are notified, and the day only with the schedule permission', async () => {
    const participant = { role: 'provider', booking: bookingRow(), providerId: 'p1' };
    const { svc, notif } = make(
      [
        [owner],
        [bookingRow()],
        [
          { id: ID_A, userId: 'w1', canViewSchedule: true },
          { id: ID_B, userId: 'w2', canViewSchedule: false },
          { id: 'm3', userId: 'w3', canViewSchedule: true },
        ],
        [{ teamMemberId: 'm3' }], // m3 was already assigned
        [],
        [{ name: 'دلة الكرم', category: 'qahwajis_men', coverFileId: null }],
        [{ name: 'سارة محمد' }],
        [],
      ],
      participant,
    );
    await svc.assignWorkers(user, 'b1', [ID_A, ID_B, 'm3']);
    const sent = notif.notify.mock.calls[0][0] as { userId: string; body: string }[];
    expect(sent.map((n) => n.userId)).toEqual(['w1', 'w2']);
    expect(sent[0].body).toContain('2026-12-20');
    expect(sent[1].body).not.toContain('2026-12-20');
  });

  it('worker tasks: each booking shaped by that membership\'s permissions, without per-row access queries', async () => {
    const { svc, access, remaining } = make([
      [{ booking: bookingRow(), member: memberRow({ canViewScheduleAndLocation: false, canViewFinancials: false }) }],
      [{ total: 1 }],
      [{ id: 'p1', name: 'دلة الكرم', category: 'qahwajis_men', coverFileId: null }],
      [{ id: 'c1', name: 'سارة محمد' }],
      [{ bookingId: 'b1', id: 'm1', name: 'فهد العتيبي', roleTitle: 'قهوجي' }],
    ]);
    const out = await svc.listForWorker('w1', { page: 1, limit: 20 });
    expect(out.items[0]).toMatchObject({ viewerRole: 'worker', venueName: null, eventDate: null, pricing: null, assignedWorkers: [{ name: 'فهد' }] });
    expect(access.requireParticipant).not.toHaveBeenCalled();
    expect(remaining()).toBe(0);
  });
});

describe('chat for team members', () => {
  it('a worker without canMessageCustomer cannot read, send or mark read', async () => {
    const participant = { role: 'worker', booking: bookingRow(), member: memberRow({ canMessageCustomer: false }) };
    const { db, calls } = fakeDb([]);
    const chat = new ChatService(db, { requireParticipant: vi.fn().mockResolvedValue(participant) } as never, {} as never, notifications() as never, { publish: vi.fn() } as never);
    await expect(chat.list('w1', 'b1', 0, 50)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(chat.send('w1', 'b1', { text: 'مرحبا' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(chat.markRead('w1', 'b1', 5)).rejects.toBeInstanceOf(ForbiddenException);
    expect(calls).toHaveLength(0);
  });
});

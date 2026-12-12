import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import { MAX_INVITES_PER_DAY, TeamService } from '../providers/team.service.js';
import { AdminProviderMgmtController } from './admin-provider-mgmt.controller.js';
import { adminInviteWorkerSchema } from './admin-provider-mgmt.schemas.js';
import { AdminProviderMgmtService } from './admin-provider-mgmt.service.js';

/** POST admin/providers/:id/team: the admin adds a worker to a provider's team with the provider-side invite rules. */

const reason = 'طلب المقدّم عبر الدعم';
const input = { name: 'فهد العتيبي', phone: '+966551234931', roleTitle: 'قهوجي' };
const provider = { id: 'p1', ownerUserId: 'owner-1', displayName: 'دلة الكرم', status: 'approved' as const };
const locked = { rows: [{ locked: true }] };
const memberRow = {
  id: 'm1',
  providerId: 'p1',
  userId: null,
  phone: '+966551234931',
  name: 'فهد العتيبي',
  roleTitle: 'قهوجي',
  status: 'pending_invite',
  canViewScheduleAndLocation: false,
  canUpdateStatus: false,
  canMessageCustomer: false,
  canViewFinancials: false,
  invitedAt: new Date('2026-12-01T00:00:00Z'),
  acceptedAt: null,
};

describe('adminInviteWorkerSchema', () => {
  it('is the provider-side invite (phone normalized to E.164) plus a required reason, strict', () => {
    expect(adminInviteWorkerSchema.parse({ ...input, phone: '٠٥٥١٢٣٤٩٣١', reason })).toEqual({ ...input, reason });
    expect(adminInviteWorkerSchema.parse({ ...input, phone: '055 123 4931', reason }).phone).toBe('+966551234931');
    expect(adminInviteWorkerSchema.safeParse(input).success).toBe(false); // no reason
    expect(adminInviteWorkerSchema.safeParse({ ...input, reason: 'ab' }).success).toBe(false);
    expect(adminInviteWorkerSchema.safeParse({ ...input, phone: '0112345678', reason }).success).toBe(false); // landline
    expect(adminInviteWorkerSchema.safeParse({ ...input, name: 'ف', reason }).success).toBe(false);
    expect(adminInviteWorkerSchema.safeParse({ ...input, roleTitle: 'x'.repeat(41), reason }).success).toBe(false);
    // Strict: no status, permissions or provider id from the client.
    expect(adminInviteWorkerSchema.safeParse({ ...input, reason, status: 'active' }).success).toBe(false);
    expect(adminInviteWorkerSchema.safeParse({ ...input, reason, canViewFinancials: true }).success).toBe(false);
    expect(adminInviteWorkerSchema.safeParse({ ...input, reason, providerId: 'p2' }).success).toBe(false);
  });
});

describe('route guards', () => {
  const can = (target: object) => (Reflect.getMetadata('authorization:can', target) ?? []) as { ability: string; args?: () => unknown[] }[];
  const perms = (handler: object) => can(handler).flatMap((r) => (r.ability === 'permission' && r.args ? r.args() : []));
  const handler = (name: 'inviteTeamMember' | 'removeTeamMember' | 'teamPermissions') => Reflect.get(AdminProviderMgmtController.prototype, name) as object;

  it('needs teams.manage like the sibling team routes, and the admin write throttle', () => {
    expect(perms(handler('inviteTeamMember'))).toEqual(['teams.manage']);
    expect(perms(handler('inviteTeamMember'))).toEqual(perms(handler('removeTeamMember')));
    const limit = (h: object) => Reflect.getMetadata('THROTTLER:LIMITdefault', h);
    expect(limit(handler('inviteTeamMember'))).toBe(30);
    expect(limit(handler('inviteTeamMember'))).toBe(limit(handler('teamPermissions')));
  });
});

describe('TeamService.inviteForProvider (shared by owner and admin)', () => {
  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const run = (db as unknown as { transaction: (cb: (tx: unknown) => unknown) => unknown }).transaction;
    const transaction = vi.fn((cb: (tx: unknown) => unknown): unknown => run(cb));
    const notif = { notify: vi.fn().mockResolvedValue(undefined) };
    const requireOwn = vi.fn();
    const svc = new TeamService(new Proxy(db as object, { get: (t, k) => (k === 'transaction' ? transaction : Reflect.get(t, k)) }) as never, { requireOwn } as never, notif as never);
    return { svc, db, calls, remaining, notif, transaction, requireOwn };
  };

  it("a pending or rejected provider can't invite (403), nothing queried", async () => {
    for (const status of ['pending', 'rejected'] as const) {
      const t = make([]);
      const err = await t.svc.inviteForProvider({ ...provider, status }, input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({ code: `provider_${status}` });
      expect(t.calls).toHaveLength(0);
    }
  });

  it("the provider owner's own phone is refused, nothing written", async () => {
    const t = make([[{ phone: input.phone }]]);
    await expect(t.svc.inviteForProvider({ ...provider, status: 'paused' }, input)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.calls.some((c) => c.method === 'insert' || c.method === 'update')).toBe(false);
    expect(t.transaction).not.toHaveBeenCalled();
  });

  it("with a caller's transaction: runs on it, opens none of its own, notifies the registered invitee", async () => {
    const t = make([]);
    const tx = fakeDb([[{ phone: '+966500000000' }], locked, [], [{ size: 1, recent: 1 }], [memberRow], [{ id: 'w1' }]]);
    const view = await t.svc.inviteForProvider(provider, input, tx.db);
    expect(t.transaction).not.toHaveBeenCalled();
    expect(t.calls).toHaveLength(0);
    expect(tx.remaining()).toBe(0);
    expect(tx.calls.find((c) => c.method === 'values')?.args[0]).toMatchObject({
      providerId: 'p1',
      phone: input.phone,
      canViewScheduleAndLocation: false,
      canUpdateStatus: false,
      canMessageCustomer: false,
      canViewFinancials: false,
    });
    expect(view).toMatchObject({ id: 'm1', status: 'pending_invite', tasksCount: 0 });
    expect(view).not.toHaveProperty('phone');
    expect(t.notif.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'w1', role: 'worker', kind: 'team_invite', body: expect.stringContaining('دلة الكرم') }),
      expect.anything(),
    );
    expect(t.notif.notify.mock.calls[0]?.[1]).toBe(tx.db); // in the caller's transaction
  });

  it('without one: opens its own transaction (the provider path)', async () => {
    const t = make([[{ phone: '+966500000000' }], locked, [], [{ size: 1, recent: 1 }], [memberRow], []]);
    await t.svc.inviteForProvider(provider, input);
    expect(t.transaction).toHaveBeenCalledTimes(1);
    expect(t.remaining()).toBe(0);
  });

  it('team limits and duplicates still apply (409 / 429), unique violation → 409', async () => {
    const dup = make([]);
    await expect(
      dup.svc.inviteForProvider(provider, input, fakeDb([[{ phone: '+966500000000' }], locked, [{ id: 'm1', status: 'active', invitedAt: new Date() }]]).db),
    ).rejects.toBeInstanceOf(ConflictException);
    const spam = make([]);
    const err = await spam.svc
      .inviteForProvider(provider, input, fakeDb([[{ phone: '+966500000000' }], locked, [], [{ size: 3, recent: MAX_INVITES_PER_DAY }]]).db)
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(429);
    const race = make([]);
    const raced = fakeDb([[{ phone: '+966500000000' }], locked, [], [{ size: 1, recent: 1 }]]);
    const failing = new Proxy(raced.db as object, {
      get: (t, k) =>
        k === 'insert'
          ? () => ({ values: () => ({ returning: () => Promise.reject(Object.assign(new Error('duplicate'), { code: '23505' })) }) })
          : Reflect.get(t, k),
    });
    await expect(race.svc.inviteForProvider(provider, input, failing as never)).rejects.toBeInstanceOf(ConflictException);
  });

  it('the owner path is unchanged: requireOwn with approved/paused, then the shared rules', async () => {
    const t = make([[{ phone: '+966500000000' }], locked, [], [{ size: 1, recent: 1 }], [memberRow], []]);
    t.requireOwn.mockResolvedValue({ ...provider, ownerUserId: 'u1' });
    await t.svc.invite('u1', input);
    expect(t.requireOwn).toHaveBeenCalledWith('u1', ['approved', 'paused']);
    expect(t.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('AdminProviderMgmtService.inviteTeamMember', () => {
  const actor = { id: 'admin-1', ip: '127.0.0.1' };
  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const notifications = { notify: vi.fn().mockResolvedValue(undefined) };
    const team = { inviteForProvider: vi.fn().mockResolvedValue({ id: 'm1', name: input.name, status: 'pending_invite' }) };
    const svc = new AdminProviderMgmtService(db, {} as never, audit as never, notifications as never, team as never, {} as never);
    return { svc, team, audit, notifications, calls, remaining };
  };

  it('TeamService gets the provider (by path id) and the invite without the reason; audited and the owner notified', async () => {
    const t = make([[provider]]);
    const res = await t.svc.inviteTeamMember(actor, 'p1', { ...input, reason });
    expect(res).toEqual({ id: 'm1', name: input.name, status: 'pending_invite' });
    expect(t.team.inviteForProvider).toHaveBeenCalledWith(provider, input, expect.anything()); // same transaction as the audit row
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin-1',
        action: 'admin.provider_team_invite',
        entityType: 'provider',
        entityId: 'p1',
        metadata: { memberId: 'm1', fields: ['team'], reason },
        ip: '127.0.0.1',
      }),
      expect.anything(),
    );
    expect(t.notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner-1', role: 'provider', kind: 'admin_provider_update', body: expect.stringContaining(reason) }),
      expect.anything(),
    );
    expect(t.remaining()).toBe(0);
  });

  it('unknown provider: 404, nothing invited or audited', async () => {
    const t = make([[]]);
    await expect(t.svc.inviteTeamMember(actor, 'p404', { ...input, reason })).rejects.toBeInstanceOf(NotFoundException);
    expect(t.team.inviteForProvider).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('an invite rule refusing (e.g. 403 pending provider, 409 duplicate) is not audited or notified', async () => {
    for (const error of [new ForbiddenException(), new ConflictException()]) {
      const t = make([[provider]]);
      t.team.inviteForProvider.mockRejectedValueOnce(error);
      await expect(t.svc.inviteTeamMember(actor, 'p1', { ...input, reason })).rejects.toBe(error);
      expect(t.audit.record).not.toHaveBeenCalled();
      expect(t.notifications.notify).not.toHaveBeenCalled();
    }
  });
});

import { ConflictException, NotFoundException } from '@nestjs/common';
import { ADMIN_CANCELLABLE, BookingsService } from '../bookings/bookings.service.js';
import { fakeDb } from '../common/test-db.js';
import { FilesService } from '../files/files.service.js';
import { addHours } from './admin-bookings.service.js';
import {
  adminBookingListQuery,
  adminProviderListQuery,
  adminReviewListQuery,
  BOOKING_GROUPS,
  BOOKING_STATUSES,
  adminBookingStatusSchema,
  hideReviewSchema,
} from './admin-ops.schemas.js';
import { AdminReviewsService } from './admin-reviews.service.js';

const audit = () => ({ record: vi.fn().mockResolvedValue(undefined) });

describe('admin list queries', () => {
  it('reject unknown keys (strict) and bound paging', () => {
    expect(adminProviderListQuery.safeParse({ sort: 'x' }).success).toBe(false);
    expect(adminProviderListQuery.safeParse({ limit: '500' }).success).toBe(false);
    expect(adminProviderListQuery.parse({ status: 'pending', category: 'corners', q: ' لقطة ' })).toMatchObject({ page: 1, limit: 20, q: 'لقطة' });
  });
  it('booking list: status and group are exclusive, dates ordered', () => {
    expect(adminBookingListQuery.safeParse({ status: 'paid', group: 'live' }).success).toBe(false);
    expect(adminBookingListQuery.safeParse({ from: '2026-12-10', to: '2026-12-01' }).success).toBe(false);
    expect(adminBookingListQuery.safeParse({ group: 'live', from: '2026-12-01', to: '2026-12-10', q: 'DY-1' }).success).toBe(true);
    expect(adminBookingListQuery.safeParse({ providerId: 'not-a-uuid' }).success).toBe(false);
  });
  it('booking tabs cover every status exactly once', () => {
    const all = Object.values(BOOKING_GROUPS).flat();
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...BOOKING_STATUSES].sort());
  });
  it('review list parses withComment and visibility', () => {
    expect(adminReviewListQuery.parse({ withComment: 'true' })).toMatchObject({ withComment: true, visibility: 'all' });
    expect(adminReviewListQuery.safeParse({ visibility: 'deleted' }).success).toBe(false);
    expect(hideReviewSchema.safeParse({ reason: 'x' }).success).toBe(false);
  });
  it('review list: search is trimmed and bounded, sort comes from a fixed list', () => {
    expect(adminReviewListQuery.parse({})).toMatchObject({ sort: 'newest' });
    expect(adminReviewListQuery.parse({ q: '  سيء ', sort: 'lowest' })).toMatchObject({ q: 'سيء', sort: 'lowest' });
    expect(adminReviewListQuery.safeParse({ sort: 'rating; DROP TABLE reviews' }).success).toBe(false);
    expect(adminReviewListQuery.safeParse({ q: 'x'.repeat(61) }).success).toBe(false);
    expect(adminReviewListQuery.safeParse({ q: '   ' }).success).toBe(false);
  });
});

describe('admin booking cancel', () => {
  const booking = (over: Record<string, unknown> = {}) => ({
    id: 'b1',
    code: 'DY-100001',
    status: 'cancelled',
    customerId: 'c1',
    providerId: 'p1',
    totalAmount: 115_000,
    paidAt: new Date(),
    ...over,
  });
  const make = (results: unknown[]) => {
    const { db, remaining } = fakeDb(results);
    const deps = {
      discounts: { release: vi.fn().mockResolvedValue(undefined) },
      notifications: { notify: vi.fn().mockResolvedValue(undefined) },
      audit: audit(),
    };
    const svc = new BookingsService(db, {} as never, deps.discounts as never, {} as never, deps.notifications as never, deps.audit as never, {} as never);
    return { svc, deps, remaining };
  };

  it('never cancels finished bookings', () => {
    expect(ADMIN_CANCELLABLE).not.toContain('completed');
    expect(ADMIN_CANCELLABLE).not.toContain('cancelled');
    expect(ADMIN_CANCELLABLE).toEqual(expect.arrayContaining(['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress']));
  });

  it('a paid booking: flags the payment for refund, reverses the credit, releases the discount, audits', async () => {
    const { svc, deps, remaining } = make([[booking()], [{ id: 'pay1' }], [{ amount: 90_000 }], [], [{ ownerUserId: 'o1' }], []]);
    const out = await svc.adminCancel({ id: 'admin1', ip: '1.2.3.4' }, 'b1', 'حجز مكرر');
    expect(out).toEqual({ id: 'b1', status: 'cancelled', refundPending: true, creditReversed: true });
    expect(deps.discounts.release).toHaveBeenCalledWith(expect.anything(), 'b1');
    expect(deps.notifications.notify).toHaveBeenCalledTimes(2);
    expect(deps.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'admin.booking_cancelled', actorUserId: 'admin1', metadata: expect.objectContaining({ wasPaid: true, refundPaymentId: 'pay1' }) }),
      expect.anything(),
    );
    expect(remaining()).toBe(0);
  });

  it('an unpaid booking: no money movement', async () => {
    const { svc, remaining } = make([[booking({ paidAt: null })], [{ ownerUserId: 'o1' }], []]);
    const out = await svc.adminCancel({ id: 'admin1' }, 'b1', 'طلب العميل');
    expect(out).toMatchObject({ refundPending: false, creditReversed: false });
    expect(remaining()).toBe(0);
  });

  it('404 for an unknown booking, 409 for a finished one', async () => {
    await expect(make([[], []]).svc.adminCancel({ id: 'a' }, 'b1', 'reason')).rejects.toBeInstanceOf(NotFoundException);
    await expect(make([[], [{ status: 'completed' }]]).svc.adminCancel({ id: 'a' }, 'b1', 'reason')).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('admin booking status change', () => {
  const make = (results: unknown[]) => {
    const { db, calls, remaining } = fakeDb(results);
    const deps = {
      discounts: { release: vi.fn().mockResolvedValue(undefined) },
      notifications: { notify: vi.fn().mockResolvedValue(undefined) },
      audit: audit(),
    };
    const svc = new BookingsService(db, {} as never, deps.discounts as never, {} as never, deps.notifications as never, deps.audit as never, {} as never);
    return { svc, deps, calls, remaining };
  };
  const booking = { id: 'b1', code: 'DY-100001', status: 'completed', customerId: 'c1', providerId: 'p1' };

  it('body: only dashboard targets, with a reason; never paid', () => {
    expect(adminBookingStatusSchema.safeParse({ status: 'arrived', reason: 'تأكيد هاتفي' }).success).toBe(true);
    expect(adminBookingStatusSchema.safeParse({ status: 'cancelled', reason: 'طلب العميل' }).success).toBe(true);
    for (const status of ['paid', 'accepted', 'rejected', 'expired', 'pending']) {
      expect(adminBookingStatusSchema.safeParse({ status, reason: 'سبب كاف' }).success).toBe(false);
    }
    expect(adminBookingStatusSchema.safeParse({ status: 'arrived' }).success).toBe(false);
    expect(adminBookingStatusSchema.safeParse({ status: 'arrived', reason: 'سبب كاف', paidAt: 'x' }).success).toBe(false);
  });

  it('a field step: same guarded update and customer notice as the team, plus provider notice and audit', async () => {
    const { svc, deps, calls, remaining } = make([[booking], [{ ownerUserId: 'o1' }]]);
    const out = await svc.adminSetStatus({ id: 'admin1', ip: '1.2.3.4' }, 'b1', 'completed', 'أكد العميل انتهاء الخدمة');
    expect(out).toEqual({ id: 'b1', status: 'completed', previousStatus: 'inProgress' });
    expect(calls.find((c) => c.method === 'set')?.args[0]).toMatchObject({ status: 'completed', completedAt: expect.any(Date) });
    expect(deps.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'c1', kind: 'booking_completed' }), expect.anything());
    expect(deps.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'o1', role: 'provider' }), expect.anything());
    expect(deps.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'admin.booking_status_changed', actorUserId: 'admin1', metadata: { from: 'inProgress', to: 'completed', reason: 'أكد العميل انتهاء الخدمة' } }),
      expect.anything(),
    );
    // No money moves on completion: the pending credit is settled later by the scheduler.
    expect(calls.filter((c) => c.method === 'update')).toHaveLength(1);
    expect(deps.discounts.release).not.toHaveBeenCalled();
    expect(remaining()).toBe(0);
  });

  it('cancelled goes through the admin cancel (refund flag, credit reversal, audit)', async () => {
    const paid = { ...booking, status: 'cancelled', totalAmount: 115_000, paidAt: new Date() };
    const { svc, deps, remaining } = make([[paid], [{ id: 'pay1' }], [{ amount: 90_000 }], [], [{ ownerUserId: 'o1' }], []]);
    const out = await svc.adminSetStatus({ id: 'admin1' }, 'b1', 'cancelled', 'حجز مكرر');
    expect(out).toMatchObject({ status: 'cancelled', refundPending: true, creditReversed: true });
    expect(deps.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.booking_cancelled' }), expect.anything());
    expect(remaining()).toBe(0);
  });

  it('404 for an unknown booking; 409 when skipping a step or before the event day; nothing audited', async () => {
    const unknown = make([[], []]);
    await expect(unknown.svc.adminSetStatus({ id: 'a' }, 'b1', 'arrived', 'سبب كاف')).rejects.toBeInstanceOf(NotFoundException);
    const skip = make([[], [{ status: 'paid' }]]);
    await expect(skip.svc.adminSetStatus({ id: 'a' }, 'b1', 'completed', 'سبب كاف')).rejects.toThrow(/must be inProgress/);
    const early = make([[], [{ status: 'paid' }]]);
    await expect(early.svc.adminSetStatus({ id: 'a' }, 'b1', 'onTheWay', 'سبب كاف')).rejects.toThrow(/not started/);
    for (const m of [unknown, skip, early]) {
      expect(m.deps.audit.record).not.toHaveBeenCalled();
      expect(m.deps.notifications.notify).not.toHaveBeenCalled();
    }
  });
});

describe('review moderation', () => {
  it('hiding removes the rating from the provider and is audited', async () => {
    const bus = { publish: vi.fn() };
    const { db, calls, remaining } = fakeDb([[{ id: 'r1', rating: 2, providerId: 'p1', hiddenAt: new Date(), hiddenReason: 'إساءة' }], []]);
    const a = audit();
    const out = await new AdminReviewsService(db, a as never, bus as never).hide({ id: 'admin1' }, 'r1', 'إساءة');
    expect(out).toMatchObject({ id: 'r1', hidden: true });
    expect(calls.filter((c) => c.method === 'update')).toHaveLength(2); // the review, then the provider's rating
    expect(a.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.review_hidden' }), expect.anything());
    expect(bus.publish.mock.calls.map((c) => c[0])).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
    expect(bus.publish.mock.calls[0][1]).toBe(db); // the app refetches the rating
    expect(remaining()).toBe(0);
  });
  it('hiding twice is a conflict (the rating is never subtracted twice)', async () => {
    const { db } = fakeDb([[], [{ id: 'r1' }]]);
    await expect(new AdminReviewsService(db, audit() as never, { publish: vi.fn() } as never).hide({ id: 'a' }, 'r1', 'إساءة')).rejects.toBeInstanceOf(ConflictException);
  });
  it('unknown review is 404', async () => {
    const { db } = fakeDb([[], []]);
    await expect(new AdminReviewsService(db, audit() as never, { publish: vi.fn() } as never).unhide({ id: 'a' }, 'r1')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('unhiding adds the rating back and is audited', async () => {
    const bus = { publish: vi.fn() };
    const { db, calls, remaining } = fakeDb([[{ id: 'r1', rating: 4, providerId: 'p1', hiddenAt: null, hiddenReason: null }], []]);
    const a = audit();
    const out = await new AdminReviewsService(db, a as never, bus as never).unhide({ id: 'admin1' }, 'r1');
    expect(out).toEqual({ id: 'r1', hidden: false, hiddenAt: null, hiddenReason: null });
    expect(calls.filter((c) => c.method === 'update')).toHaveLength(2);
    expect(a.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.review_unhidden' }), expect.anything());
    expect(bus.publish.mock.calls.map((c) => c[0])).toEqual([{ t: 'provider.changed', providerId: 'p1' }]);
    expect(bus.publish.mock.calls[0][1]).toBe(db); // the app refetches the rating
    expect(remaining()).toBe(0);
  });
  it('unhiding a visible review is a conflict (the rating is never added twice)', async () => {
    const { db } = fakeDb([[], [{ id: 'r1' }]]);
    await expect(new AdminReviewsService(db, audit() as never, { publish: vi.fn() } as never).unhide({ id: 'a' }, 'r1')).rejects.toBeInstanceOf(ConflictException);
  });
  it('list on an empty table: null average, zero distribution, platform scope', async () => {
    const { db } = fakeDb([[], [{ total: 0 }], [{ visible: 0, hidden: 0, withComment: 0, average: null }], []]);
    const out = await new AdminReviewsService(db, audit() as never, { publish: vi.fn() } as never).list(adminReviewListQuery.parse({}));
    expect(out).toMatchObject({ total: 0, items: [], summary: { scope: 'platform', average: null, distribution: { 1: 0, 5: 0 } } });
  });
  it('list maps a hidden anonymous review: real author for admins, moderator shown', async () => {
    const r = {
      id: 'r1', rating: 1, tags: [], comment: 'x', anonymous: true, customerId: 'c1', providerId: 'p1', bookingId: 'b1',
      hiddenAt: new Date(), hiddenBy: 'm1', hiddenReason: 'إساءة', createdAt: new Date(),
    };
    const row = { r, authorName: 'سارة علي', providerName: 'لقطة', providerCategory: 'photographers', bookingCode: 'DY-1', eventDate: '2026-12-01', moderatorName: 'خالد' };
    const { db } = fakeDb([[row], [{ total: 1 }], [{ visible: 0, hidden: 1, withComment: 0, average: null }], []]);
    const out = await new AdminReviewsService(db, audit() as never, { publish: vi.fn() } as never).list(adminReviewListQuery.parse({ providerId: '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b' }));
    expect(out.summary.scope).toBe('provider');
    expect(out.items[0]).toMatchObject({ author: { name: 'سارة علي' }, shownAs: 'عميل جزل', hidden: true, hiddenBy: { id: 'm1', name: 'خالد' } });
  });
});

describe('private file access', () => {
  const file = (over: Record<string, unknown>) => ({
    id: 'f1',
    ownerUserId: 'owner',
    bookingId: 'b1',
    storageKey: '00000000-0000-0000-0000-000000000000.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 10,
    ...over,
  });
  const user = (over: Record<string, unknown> = {}) => ({ id: 'u1', isAdmin: false, staff: null, ...over }) as never;
  const svc = (row: unknown, participant: unknown = null) => {
    const { db } = fakeDb([[row]]);
    return new FilesService(db, { UPLOAD_DIR: 'uploads-test-missing' } as never, { participant: vi.fn().mockResolvedValue(participant) } as never);
  };

  it('a worker without the chat permission cannot fetch chat attachments', async () => {
    const s = svc(file({ purpose: 'chat_attachment' }), { role: 'worker', member: { canMessageCustomer: false } });
    await expect(s.open(user(), 'f1')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('provider documents need a staff permission, not just isAdmin', async () => {
    const s = svc(file({ purpose: 'provider_document' }));
    await expect(s.open(user({ isAdmin: true, staff: { isOwner: false, permissions: new Set(['bookings.view']) } }), 'f1')).rejects.toBeInstanceOf(NotFoundException);
    const ok = await svc(file({ purpose: 'provider_document' })).open(
      user({ isAdmin: true, staff: { isOwner: false, permissions: new Set(['applications.review']) } }),
      'f1',
    );
    ok.stream.on('error', () => undefined); // the file isn't on disk in tests
    ok.stream.destroy();
    expect(ok.isPublic).toBe(false);
  });
});

describe('addHours', () => {
  it('adds hours and wraps past midnight', () => {
    expect(addHours('19:30', 4)).toBe('23:30');
    expect(addHours('22:00', 4)).toBe('02:00');
  });
});

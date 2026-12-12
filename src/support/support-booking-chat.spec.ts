import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ChatService } from '../chat/chat.service.js';
import { fakeDb } from '../common/test-db.js';
import { SupportService, type StaffActor } from './support.service.js';

/** Contract clause 11: staff read a booking's chat only through a complaint (a ticket linked to the booking). */

const staff = (permissions: string[] = ['support.view'], isOwner = false): StaffActor => ({
  id: 'admin1',
  name: 'نورة القحطاني',
  staff: { isOwner, permissions: new Set(permissions) as never },
});
const ticket = (over: Record<string, unknown> = {}) => ({ id: 't1', number: 42, userId: 'c1', bookingId: 'b1', status: 'open', ...over });
const msgRow = (seq: number, senderRole: string, body: string, name: string | null = 'سارة محمد') => ({
  m: { id: `m${seq}`, seq, senderRole, senderUserId: `u${seq}`, type: 'text', body, fileId: null, createdAt: new Date('2026-12-01T10:00:00Z') },
  senderName: name,
});

function makeChat(results: unknown[]) {
  const { db, calls, remaining } = fakeDb(results);
  const deps = {
    access: { requireParticipant: vi.fn() },
    files: { requireOwned: vi.fn() },
    notifications: { notify: vi.fn() },
    realtime: { publish: vi.fn() },
  };
  const chat = new ChatService(db, deps.access as never, deps.files as never, deps.notifications as never, deps.realtime as never);
  return { chat, deps, calls, remaining };
}

describe('ChatService.staffList (read-only staff view)', () => {
  it('returns the booking chat with sender roles, never marks read, never publishes, needs no participation', async () => {
    const { chat, deps, calls, remaining } = makeChat([
      [{ code: 'DY-100001', status: 'completed' }],
      [msgRow(1, 'customer', 'السلام عليكم'), msgRow(2, 'provider', 'رقمي ••••••••', 'دلة الكرم'), msgRow(3, 'worker', 'وصلت', null)],
    ]);
    const out = await chat.staffList('b1', 0, 50);
    expect(out).toMatchObject({ bookingId: 'b1', bookingCode: 'DY-100001', chatOpen: false });
    expect(out.items.map((i) => i.senderRole)).toEqual(['customer', 'provider', 'worker']);
    expect(out.items[1]).toMatchObject({ seq: 2, text: 'رقمي ••••••••', senderName: 'دلة الكرم' }); // stored (already masked) body
    expect(out.items[2].senderName).toBeNull();
    expect(out.items[0]).not.toHaveProperty('mine');
    expect(deps.access.requireParticipant).not.toHaveBeenCalled();
    expect(deps.realtime.publish).not.toHaveBeenCalled();
    expect(deps.notifications.notify).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === 'insert' || c.method === 'update' || c.method === 'delete')).toBe(false);
    expect(remaining()).toBe(0);
  });

  it('pages by seq like the participant endpoint', async () => {
    const { chat, calls } = makeChat([[{ code: 'DY-1', status: 'paid' }], []]);
    const out = await chat.staffList('b1', 10, 20);
    expect(out).toMatchObject({ chatOpen: true, items: [] });
    expect(calls.filter((c) => c.method === 'limit').map((c) => c.args[0])).toEqual([1, 20]);
  });

  it('unknown booking is 404', async () => {
    await expect(makeChat([[]]).chat.staffList('b1', 0, 50)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('SupportService.adminBookingMessages (clause 11 access rule)', () => {
  const make = (results: unknown[]) => {
    const { db, remaining } = fakeDb(results);
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const chat = { staffList: vi.fn().mockResolvedValue({ bookingId: 'b1', bookingCode: 'DY-1', chatOpen: false, items: [] }) };
    const realtime = { publish: vi.fn() };
    const svc = new SupportService(db, {} as never, {} as never, realtime as never, audit as never, chat as never);
    return { svc, audit, chat, realtime, remaining };
  };

  it('a ticket linked to a booking: audits the view, then returns that booking\'s chat', async () => {
    const { svc, audit, chat, realtime, remaining } = make([[ticket()]]);
    const out = await svc.adminBookingMessages(staff(), 't1', 5, 30, '1.2.3.4');
    expect(out).toMatchObject({ bookingId: 'b1' });
    expect(chat.staffList).toHaveBeenCalledWith('b1', 5, 30);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin1',
        action: 'admin.booking_chat_viewed',
        entityType: 'support_ticket',
        entityId: 't1',
        ip: '1.2.3.4',
        metadata: expect.objectContaining({ bookingId: 'b1', ticketNumber: 42 }),
      }),
    );
    expect(audit.record.mock.invocationCallOrder[0]).toBeLessThan(chat.staffList.mock.invocationCallOrder[0]);
    expect(realtime.publish).not.toHaveBeenCalled();
    expect(remaining()).toBe(0);
  });

  it('a ticket without a booking is 400 and nothing is read or audited', async () => {
    const { svc, audit, chat } = make([[ticket({ bookingId: null })]]);
    await expect(svc.adminBookingMessages(staff(), 't1', 0, 50)).rejects.toBeInstanceOf(BadRequestException);
    expect(chat.staffList).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('unknown ticket is 404', async () => {
    const { svc, chat } = make([[]]);
    await expect(svc.adminBookingMessages(staff(), 't1', 0, 50)).rejects.toBeInstanceOf(NotFoundException);
    expect(chat.staffList).not.toHaveBeenCalled();
  });

  it('needs support.view (owner role passes)', async () => {
    const denied = make([]);
    await expect(denied.svc.adminBookingMessages(staff(['finance.view']), 't1', 0, 50)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(denied.svc.adminBookingMessages({ id: 'u1', name: 'x', staff: null }, 't1', 0, 50)).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.chat.staffList).not.toHaveBeenCalled();
    const owner = make([[ticket()]]);
    await expect(owner.svc.adminBookingMessages(staff([], true), 't1', 0, 50)).resolves.toMatchObject({ bookingId: 'b1' });
  });
});

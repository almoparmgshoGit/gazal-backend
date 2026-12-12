import { fakeDb } from '../common/test-db.js';
import type { Env } from '../config/env.js';
import { RealtimeBus, unpooledUrl } from './realtime.bus.js';
import type { BusEvent } from './realtime.events.js';
import type { Frame, RealtimeRegistry } from './realtime.registry.js';
import { RealtimeRouter } from './realtime.router.js';
import { RealtimeTickets } from './realtime.tickets.js';

const env = { JWT_ACCESS_SECRET: 'x'.repeat(48), NODE_ENV: 'test' } as Env;
const USER = '11111111-1111-4111-8111-111111111111';

describe('RealtimeTickets', () => {
  it('redeems a fresh ticket once', () => {
    const tickets = new RealtimeTickets(env);
    const { ticket, expiresIn } = tickets.issue(USER);
    expect(expiresIn).toBe(30);
    expect(tickets.redeem(ticket)).toBe(USER);
    expect(tickets.redeem(ticket)).toBeNull(); // single use
  });

  it('refuses tampered, foreign, expired and malformed tickets', () => {
    const tickets = new RealtimeTickets(env);
    const { ticket } = tickets.issue(USER);
    const [body, sig] = ticket.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'someone-else', exp: 9_999_999_999, jti: 'a' })).toString('base64url');
    expect(tickets.redeem(`${forged}.${sig}`)).toBeNull();
    expect(new RealtimeTickets({ ...env, JWT_ACCESS_SECRET: 'y'.repeat(48) }).redeem(ticket)).toBeNull();
    expect(tickets.redeem(`${body}.${sig}.x`)).toBeNull();
    expect(tickets.redeem('')).toBeNull();
    expect(tickets.redeem(null)).toBeNull();

    vi.useFakeTimers();
    try {
      const late = tickets.issue(USER).ticket;
      vi.advanceTimersByTime(31_000);
      expect(tickets.redeem(late)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RealtimeBus', () => {
  it('publishes with pg_notify in the given transaction', async () => {
    const { db, calls } = fakeDb([{ rows: [] }]);
    const bus = new RealtimeBus(db, env);
    await bus.publish({ t: 'booking', bookingId: USER }, db);
    expect(calls.map((c) => c.method)).toEqual(['execute']);
  });

  it('drops the text of an oversized message instead of failing the NOTIFY', async () => {
    const { db, calls } = fakeDb([{ rows: [] }]);
    const bus = new RealtimeBus(db, env);
    const event: BusEvent = {
      t: 'chat.message',
      bookingId: USER,
      message: {
        id: USER,
        seq: 1,
        senderUserId: USER,
        senderRole: 'customer',
        senderName: 'سارة',
        type: 'text',
        text: '😀'.repeat(2000), // 8000 bytes of UTF-8
        fileId: null,
        createdAt: new Date().toISOString(),
      },
    };
    await bus.publish(event, db);
    const query = JSON.stringify(calls[0].args);
    expect(query).toContain('\\"text\\":null');
  });

  it('strips the Neon pooler host for LISTEN', () => {
    expect(unpooledUrl('postgresql://u:p@ep-cool-1234-pooler.eu-central-1.aws.neon.tech/db?sslmode=require')).toBe(
      'postgresql://u:p@ep-cool-1234.eu-central-1.aws.neon.tech/db?sslmode=require',
    );
    expect(unpooledUrl('postgres://u:p@localhost:5432/db')).toBe('postgres://u:p@localhost:5432/db');
  });
});

describe('RealtimeRouter', () => {
  const customer = 'c0000000-0000-4000-8000-000000000001';
  const owner = 'c0000000-0000-4000-8000-000000000002';
  const workerCanChat = 'c0000000-0000-4000-8000-000000000003';
  const workerMuted = 'c0000000-0000-4000-8000-000000000004';
  const booking = { id: USER, code: 'DY-1', status: 'paid', customerId: customer, providerId: 'p', ownerUserId: owner };
  const workers = [
    { userId: workerCanChat, canMessageCustomer: true },
    { userId: workerMuted, canMessageCustomer: false },
  ];

  function setup(results: unknown[]) {
    const sent: { to: string[] | string; frame: Frame }[] = [];
    const registry = {
      connectedUserIds: () => [customer],
      toUsers: (ids: Iterable<string>, frame: Frame) => sent.push({ to: [...ids], frame }),
      toStaff: (perm: string, frame: Frame) => sent.push({ to: `staff:${perm}`, frame }),
      toAppUsers: (frame: Frame) => sent.push({ to: 'app', frame }),
      toAll: (frame: Frame) => sent.push({ to: 'all', frame }),
      recheckUsers: vi.fn(),
    } as unknown as RealtimeRegistry;
    const { db } = fakeDb(results);
    const router = new RealtimeRouter(db, {} as RealtimeBus, registry);
    return { router, sent };
  }

  it('sends booking changes to every participant and to booking staff', async () => {
    const { router, sent } = setup([[booking], workers]);
    await router.route({ t: 'booking', bookingId: USER });
    expect(sent).toEqual([
      { to: [customer, owner, workerCanChat, workerMuted], frame: { event: 'booking.updated', data: { bookingId: USER, code: 'DY-1', status: 'paid' } } },
      { to: 'staff:bookings.view', frame: expect.objectContaining({ event: 'booking.updated' }) },
    ]);
  });

  it('keeps chat away from workers who may not message the customer', async () => {
    const { router, sent } = setup([[booking], workers]);
    await router.route({ t: 'chat.typing', bookingId: USER, userId: customer, role: 'customer', name: 'سارة' });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([owner, workerCanChat]); // not the typer, not the muted worker
  });

  it('sends support staff typing to the owner, user typing to staff only', async () => {
    const { router, sent } = setup([]);
    await router.route({ t: 'support.typing', ticketId: USER, ownerUserId: customer, side: 'user', userId: customer, name: null });
    expect(sent.map((s) => s.to)).toEqual(['staff:support.view']);
    sent.length = 0;
    await router.route({ t: 'support.typing', ticketId: USER, ownerUserId: customer, side: 'staff', userId: owner, name: 'نورة' });
    expect(sent.map((s) => s.to)).toEqual([[customer], 'staff:support.view']);
  });

  it('broadcasts provider and config changes to everyone, ids only, without a database read', async () => {
    const { router, sent } = setup([]); // no queued result: a query would fail the test
    await router.route({ t: 'provider.changed', providerId: USER });
    await router.route({ t: 'config.changed' });
    expect(sent).toEqual([
      { to: 'all', frame: { event: 'provider.updated', data: { providerId: USER } } },
      { to: 'all', frame: { event: 'config.updated', data: {} } },
    ]);
  });

  it('does nothing when nobody is connected', async () => {
    const { router, sent } = setup([]);
    (router as unknown as { registry: { connectedUserIds: () => string[] } }).registry.connectedUserIds = () => [];
    await router.route({ t: 'booking', bookingId: USER });
    expect(sent).toEqual([]);
  });
});

import { ConflictException, type INestApplication, Module } from '@nestjs/common';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { ChatService } from '../chat/chat.service.js';
import { RateLimitModule } from '../common/rate-limit.module.js';
import { ENV, type Env } from '../config/env.js';
import { SupportService } from '../support/support.service.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { RealtimeRegistry, type SocketUser } from './realtime.registry.js';
import { RealtimeTickets } from './realtime.tickets.js';

const USER: SocketUser = { id: '11111111-1111-4111-8111-111111111111', name: 'سارة أحمد', staff: null };
const BOOKING = '22222222-2222-4222-8222-222222222222';
const env = { JWT_ACCESS_SECRET: 'k'.repeat(48), NODE_ENV: 'test', WS_ORIGINS: ['https://admin.example.com'], CORS_ORIGINS: [] } as unknown as Env;

/**
 * The real gateway, behind the app's real global guards (authentication,
 * deny-by-default authorization, throttler), over a real socket.
 */
describe('RealtimeGateway (socket)', () => {
  let app: INestApplication;
  let url: string;
  let tickets: RealtimeTickets;
  const chat = { send: vi.fn(), markRead: vi.fn(), typing: vi.fn() };

  beforeAll(async () => {
    @Module({
      providers: [
        RealtimeGateway,
        RealtimeTickets,
        { provide: ENV, useValue: env },
        { provide: ChatService, useValue: chat },
        { provide: SupportService, useValue: {} },
        {
          provide: RealtimeRegistry,
          useFactory: () => {
            const r = new RealtimeRegistry({} as never);
            r.loadUser = async (id) => (id === USER.id ? USER : null);
            return r;
          },
        },
      ],
    })
    class TestRealtimeModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthenticationModule.forRoot({ accessToken: { key: 'a'.repeat(48), alg: 'HS256', issuer: 't', audience: 't' }, refreshToken: false }),
        AuthorizationModule.forRoot(),
        RateLimitModule,
        TestRealtimeModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.listen(0, '127.0.0.1');
    url = `ws://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/ws`;
    tickets = app.get(RealtimeTickets);
  });

  afterAll(async () => {
    app.get(RealtimeRegistry).onApplicationShutdown();
    await app.close();
  });

  function open(ticket: string, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`${url}?ticket=${encodeURIComponent(ticket)}`, { headers });
    const frames: { event: string; data: any }[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw as Buffer)));
      waiters.splice(0).forEach((w) => w());
    });
    const next = (event: string) =>
      new Promise<{ event: string; data: any }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${event}`)), 2_000);
        const check = () => {
          const i = frames.findIndex((f) => f.event === event);
          if (i >= 0) {
            clearTimeout(timer);
            resolve(frames.splice(i, 1)[0]);
          } else waiters.push(check);
        };
        check();
      });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    return { ws, next, closed, send: (event: string, data: unknown) => ws.send(JSON.stringify({ event, data })) };
  }

  it('authenticates with a ticket, answers pings, and runs chat.send with an ack', async () => {
    chat.send.mockResolvedValueOnce({ id: 'm1', seq: 7, text: 'هلا' });
    const c = open(tickets.issue(USER.id).ticket);
    expect((await c.next('ready')).data).toEqual({ userId: USER.id, staff: false });

    c.send('ping', {});
    expect((await c.next('pong')).event).toBe('pong');

    c.send('chat.send', { ref: 'r1', bookingId: BOOKING, text: 'هلا' });
    const ack = await c.next('ack');
    expect(ack.data).toEqual({ ref: 'r1', ok: true, result: { id: 'm1', seq: 7, text: 'هلا' } });
    expect(chat.send).toHaveBeenCalledWith(USER.id, BOOKING, { text: 'هلا' });
    c.ws.close();
  });

  it('returns service errors and validation errors in the ack', async () => {
    chat.send.mockRejectedValueOnce(new ConflictException('Chat opens when the provider accepts and closes after the event'));
    const c = open(tickets.issue(USER.id).ticket);
    await c.next('ready');
    c.send('chat.send', { ref: 'r2', bookingId: BOOKING, text: 'x' });
    expect((await c.next('ack')).data).toMatchObject({ ref: 'r2', ok: false, error: { status: 409 } });
    c.send('chat.send', { ref: 'r3', bookingId: 'not-a-uuid', text: 'x', extra: 1 });
    expect((await c.next('ack')).data).toMatchObject({ ref: 'r3', ok: false, error: { status: 400 } });
    c.ws.close();
  });

  it('closes sockets with a bad or reused ticket, or from a foreign browser origin', async () => {
    expect(await open('nope').closed).toBe(4401);

    const ticket = tickets.issue(USER.id).ticket;
    const first = open(ticket);
    await first.next('ready');
    expect(await open(ticket).closed).toBe(4401);
    first.ws.close();

    expect(await open(tickets.issue(USER.id).ticket, { Origin: 'https://evil.example' }).closed).toBe(4403);
    const admin = open(tickets.issue(USER.id).ticket, { Origin: 'https://admin.example.com' });
    await admin.next('ready');
    admin.ws.close();
  });

  it('ignores messages from a socket that never authenticated', async () => {
    const ws = new WebSocket(url); // no ticket: closed, but anything sent first must not run
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ event: 'chat.send', data: { bookingId: BOOKING, text: 'x' } }));
    expect(await new Promise((r) => ws.on('close', r))).toBe(4401);
    expect(chat.send).toHaveBeenCalledTimes(2); // only the two authenticated sends above
  });
});

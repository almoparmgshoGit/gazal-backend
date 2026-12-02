import { HttpException, Inject, Logger } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { SkipThrottle } from '@nestjs/throttler';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { ChatService, sendMessageSchema } from '../chat/chat.service.js';
import { ENV, type Env } from '../config/env.js';
import { supportText } from '../support/support.schemas.js';
import { SupportService } from '../support/support.service.js';
import { CLOSE, type Frame, RealtimeRegistry, type SocketUser } from './realtime.registry.js';
import { RealtimeTickets } from './realtime.tickets.js';

export const REALTIME_PATH = '/api/ws';

const ref = z.string().max(64).optional();
const seq = z.number().int().min(0).max(2_147_483_647);
const chatSend = z.strictObject({ ref, bookingId: z.uuid(), text: z.string().optional(), fileId: z.uuid().optional() });
const chatRead = z.strictObject({ bookingId: z.uuid(), seq });
const chatTyping = z.strictObject({ bookingId: z.uuid() });
const supportSend = z.strictObject({ ref, ticketId: z.uuid(), text: supportText });
const supportRead = z.strictObject({ ticketId: z.uuid(), seq });
const supportTyping = z.strictObject({ ticketId: z.uuid() });

/** At most one "typing" per person and conversation in this window. */
const TYPING_EVERY_MS = 2_500;
/** Messages sent over the socket: the same budget as POST …/messages (30 a minute). */
const SEND_WINDOW_MS = 60_000;
const SEND_MAX = 30;

/**
 * The one realtime endpoint: `wss://<api>/api/ws?ticket=<ticket>`.
 *
 * Connection: a ticket from `POST /api/v1/realtime/ticket` (single use, 30 s).
 * Guards don't run on connection, so the gateway authenticates it here, and
 * messages skip the HTTP bearer guard (`@Public()`): each handler reads the
 * socket's user from the registry instead, which re-checks the account
 * every minute (and at once on `user.recheck`).
 *
 * Frames both ways are `{ "event": string, "data": object }`; see
 * docs/REALTIME.md for the full list. Sending is also possible over REST; the
 * socket path runs the very same service methods, so the rules are identical.
 */
@Public()
@SkipThrottle() // the HTTP throttler can't read a socket; limits here are per socket (registry) and per user (sendBudget)
@WebSocketGateway({ path: REALTIME_PATH, maxPayload: 16 * 1024 })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly allowedOrigins: string[];
  private readonly typingAt = new Map<string, number>();
  private readonly sends = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly registry: RealtimeRegistry,
    private readonly tickets: RealtimeTickets,
    private readonly chat: ChatService,
    private readonly support: SupportService,
    @Inject(ENV) env: Env,
  ) {
    this.allowedOrigins = env.WS_ORIGINS.length ? env.WS_ORIGINS : env.CORS_ORIGINS;
  }

  /** Never rejects: Nest drops this promise, and an unhandled rejection would end the process. */
  async handleConnection(client: WebSocket, request: IncomingMessage) {
    try {
      if (!this.originAllowed(request)) return client.close(CLOSE.forbidden, 'origin not allowed');
      const url = new URL(request.url ?? '/', 'http://localhost');
      const userId = this.tickets.redeem(url.searchParams.get('ticket'));
      if (!userId) return client.close(CLOSE.unauthorized, 'invalid or expired ticket');
      const user = await this.registry.loadUser(userId);
      if (!user) return client.close(CLOSE.unauthorized, 'account not active');
      if (client.readyState !== WebSocket.OPEN) return; // left while we were checking
      this.registry.add(client, user);
      client.send(JSON.stringify({ event: 'ready', data: { userId: user.id, staff: !!user.staff } } satisfies Frame));
    } catch (error) {
      this.logger.error({ msg: 'realtime connection failed', error: (error as Error).message });
      client.close(1011, 'server error');
    }
  }

  handleDisconnect(client: WebSocket) {
    this.registry.remove(client);
  }

  @SubscribeMessage('ping')
  ping(@ConnectedSocket() client: WebSocket): Frame | undefined {
    if (!this.registry.userOf(client)) return undefined;
    return { event: 'pong', data: { at: Date.now() } };
  }

  // ───────────── Booking chat ─────────────

  @SubscribeMessage('chat.send')
  chatSend(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(client, body, chatSend, async (user, d) => {
      this.sendBudget(user.id);
      const message = sendMessageSchema.parse({ text: d.text, fileId: d.fileId });
      return this.chat.send(user.id, d.bookingId, message);
    });
  }

  @SubscribeMessage('chat.read')
  chatRead(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(client, body, chatRead, (user, d) => this.chat.markRead(user.id, d.bookingId, d.seq), { quiet: true });
  }

  @SubscribeMessage('chat.typing')
  chatTyping(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(
      client,
      body,
      chatTyping,
      async (user, d) => {
        if (this.typingAllowed(`${user.id}:b:${d.bookingId}`)) await this.chat.typing(user.id, d.bookingId);
      },
      { quiet: true },
    );
  }

  // ───────────── Support ─────────────

  @SubscribeMessage('support.send')
  supportSend(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(client, body, supportSend, async (user, d) => {
      this.sendBudget(user.id);
      return user.staff ? this.support.staffSend(user, d.ticketId, d.text) : this.support.userSend(user.id, d.ticketId, d.text);
    });
  }

  @SubscribeMessage('support.read')
  supportRead(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(
      client,
      body,
      supportRead,
      async (user, d) => {
        if (user.staff) {
          if (!user.staff.isOwner && !user.staff.permissions.has('support.view')) return;
          await this.support.staffRead(d.ticketId, d.seq);
        } else {
          await this.support.userRead(user.id, d.ticketId, d.seq);
        }
      },
      { quiet: true },
    );
  }

  @SubscribeMessage('support.typing')
  supportTyping(@ConnectedSocket() client: WebSocket, @MessageBody() body: unknown) {
    return this.run(
      client,
      body,
      supportTyping,
      async (user, d) => {
        if (!this.typingAllowed(`${user.id}:s:${d.ticketId}`)) return;
        await (user.staff ? this.support.staffTyping(user, d.ticketId) : this.support.userTyping(user.id, d.ticketId));
      },
      { quiet: true },
    );
  }

  // ───────────── Internals ─────────────

  /**
   * Validates, runs, and answers `{ event: "ack", data: { ref, ok, result | error } }`.
   * `quiet` handlers (read receipts, typing) answer only on failure.
   */
  private async run<S extends z.ZodType, R>(
    client: WebSocket,
    body: unknown,
    schema: S,
    fn: (user: SocketUser, data: z.infer<S>) => Promise<R>,
    { quiet = false } = {},
  ): Promise<Frame | undefined> {
    const user = this.registry.userOf(client);
    if (!user) return undefined; // not authenticated (yet): ignore
    const refValue = typeof body === 'object' && body !== null && 'ref' in body && typeof body.ref === 'string' ? body.ref.slice(0, 64) : undefined;
    if (!this.registry.allow(client)) {
      return { event: 'ack', data: { ref: refValue, ok: false, error: { status: 429, message: 'Too many messages' } } };
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const message = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      return { event: 'ack', data: { ref: refValue, ok: false, error: { status: 400, message } } };
    }
    try {
      const result = await fn(user, parsed.data);
      return quiet ? undefined : { event: 'ack', data: { ref: refValue, ok: true, result } };
    } catch (error) {
      if (error instanceof HttpException) {
        const res = error.getResponse();
        const message = typeof res === 'object' && res !== null && 'message' in res ? (res as { message: unknown }).message : error.message;
        return { event: 'ack', data: { ref: refValue, ok: false, error: { status: error.getStatus(), message } } };
      }
      if (error instanceof z.ZodError) {
        return { event: 'ack', data: { ref: refValue, ok: false, error: { status: 400, message: error.issues.map((i) => i.message) } } };
      }
      this.logger.error({ msg: 'realtime handler failed', error: (error as Error).message });
      return { event: 'ack', data: { ref: refValue, ok: false, error: { status: 500, message: 'Server error' } } };
    }
  }

  private sendBudget(userId: string) {
    const now = Date.now();
    let w = this.sends.get(userId);
    if (!w || now - w.start > SEND_WINDOW_MS) {
      if (this.sends.size > 10_000) this.sends.clear();
      w = { start: now, count: 0 };
      this.sends.set(userId, w);
    }
    if (++w.count > SEND_MAX) throw new HttpException('Too many messages', 429);
  }

  private typingAllowed(key: string) {
    const now = Date.now();
    if (now - (this.typingAt.get(key) ?? 0) < TYPING_EVERY_MS) return false;
    if (this.typingAt.size > 10_000) this.typingAt.clear();
    this.typingAt.set(key, now);
    return true;
  }

  /**
   * Browsers always send Origin: only the dashboard's (and Expo web's) are let in,
   * so another site can't open a socket with a ticket it got hold of. The
   * mobile apps send none, or their own API origin (React Native sets it to the URL's).
   */
  private originAllowed(request: IncomingMessage) {
    const origin = request.headers.origin;
    if (!origin) return true;
    if (this.allowedOrigins.includes(origin)) return true;
    try {
      return new URL(origin).host === request.headers.host;
    } catch {
      return false;
    }
  }
}

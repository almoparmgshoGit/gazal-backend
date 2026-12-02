import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, inArray } from 'drizzle-orm';
import { WebSocket } from 'ws';
import type { Database } from '../db/database.js';
import { adminRoles, users } from '../db/schema.js';
import { isPermission, type Permission } from '../staff/permissions.js';

export interface SocketUser {
  id: string;
  name: string;
  /** Dashboard staff: their role's permissions. null for app users. */
  staff: { isOwner: boolean; permissions: ReadonlySet<Permission> } | null;
}

interface Conn {
  user: SocketUser;
  connectedAt: number;
  alive: boolean;
  /** Messages in the current rate window. */
  window: { start: number; count: number };
}

/** Server → client frame: the same `{ event, data }` shape clients send. */
export interface Frame {
  event: string;
  data: unknown;
}

const HEARTBEAT_MS = 30_000;
const RECHECK_MS = 60_000;
const MAX_SOCKETS_PER_USER = 10;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 40;

export const CLOSE = {
  unauthorized: 4401,
  forbidden: 4403,
  tooMany: 4429,
  revoked: 4001,
} as const;

/**
 * Who is connected to this instance. Keeps one entry per socket, pings
 * them (dead sockets are dropped), and re-checks every connected account
 * once a minute: a suspended or deleted user, a password change, or a staff
 * member whose role lost a permission is cut off or narrowed without
 * waiting for them to reconnect.
 */
@Injectable()
export class RealtimeRegistry implements OnApplicationShutdown {
  private readonly logger = new Logger(RealtimeRegistry.name);
  private readonly conns = new Map<WebSocket, Conn>();
  private readonly byUser = new Map<string, Set<WebSocket>>();
  private readonly heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS).unref();
  private readonly recheck = setInterval(() => void this.recheckAll(), RECHECK_MS).unref();

  constructor(@InjectDrizzle() private readonly db: Database) {}

  onApplicationShutdown() {
    clearInterval(this.heartbeat);
    clearInterval(this.recheck);
  }

  /** Loads the account behind a ticket; null when it is not active any more. */
  async loadUser(userId: string): Promise<SocketUser | null> {
    const [user] = await this.loadUsers([userId]);
    return user ?? null;
  }

  add(socket: WebSocket, user: SocketUser) {
    const sockets = this.byUser.get(user.id) ?? new Set<WebSocket>();
    if (sockets.size >= MAX_SOCKETS_PER_USER) {
      // Oldest first: a reconnecting client whose old socket isn't dead yet still gets in.
      const oldest = sockets.values().next().value as WebSocket;
      oldest.close(CLOSE.tooMany, 'too many connections');
      this.remove(oldest);
    }
    sockets.add(socket);
    this.byUser.set(user.id, sockets);
    this.conns.set(socket, { user, connectedAt: Date.now(), alive: true, window: { start: Date.now(), count: 0 } });
    socket.on('pong', () => {
      const c = this.conns.get(socket);
      if (c) c.alive = true;
    });
  }

  remove(socket: WebSocket) {
    const conn = this.conns.get(socket);
    if (!conn) return;
    this.conns.delete(socket);
    const sockets = this.byUser.get(conn.user.id);
    sockets?.delete(socket);
    if (sockets?.size === 0) this.byUser.delete(conn.user.id);
  }

  userOf(socket: WebSocket): SocketUser | null {
    return this.conns.get(socket)?.user ?? null;
  }

  /** False once a socket sent more than its share of messages in the window. */
  allow(socket: WebSocket): boolean {
    const conn = this.conns.get(socket);
    if (!conn) return false;
    const now = Date.now();
    if (now - conn.window.start > RATE_WINDOW_MS) conn.window = { start: now, count: 0 };
    return ++conn.window.count <= RATE_MAX_MESSAGES;
  }

  isOnline(userId: string) {
    return this.byUser.has(userId);
  }

  toUsers(userIds: Iterable<string>, frame: Frame) {
    const json = JSON.stringify(frame);
    for (const id of new Set(userIds)) for (const s of this.byUser.get(id) ?? []) send(s, json);
  }

  /** Every connected staff member whose role grants `permission`. */
  toStaff(permission: Permission, frame: Frame, except?: (user: SocketUser) => boolean) {
    const json = JSON.stringify(frame);
    for (const [socket, { user }] of this.conns) {
      if (!user.staff || !(user.staff.isOwner || user.staff.permissions.has(permission))) continue;
      if (except?.(user)) continue;
      send(socket, json);
    }
  }

  /** Every connected app (non-staff) user. */
  toAppUsers(frame: Frame) {
    const json = JSON.stringify(frame);
    for (const [socket, { user }] of this.conns) if (!user.staff) send(socket, json);
  }

  /** Every connected socket (app users and staff). */
  toAll(frame: Frame) {
    const json = JSON.stringify(frame);
    for (const socket of this.conns.keys()) send(socket, json);
  }

  connectedUserIds() {
    return [...this.byUser.keys()];
  }

  /** Re-checks the given accounts now (a `user.recheck` event) instead of at the next minute. */
  async recheckUsers(userIds: string[]) {
    const ids = userIds.filter((id) => this.byUser.has(id));
    if (ids.length === 0) return;
    const fresh = new Map((await this.loadUsers(ids)).map((u) => [u.id, u]));
    for (const id of ids) {
      const user = fresh.get(id);
      for (const socket of this.byUser.get(id) ?? []) {
        const conn = this.conns.get(socket);
        if (!conn) continue;
        if (!user || (user.passwordChangedAt && user.passwordChangedAt.getTime() > conn.connectedAt)) {
          socket.close(CLOSE.revoked, 'session ended');
          this.remove(socket);
        } else {
          conn.user = { id: user.id, name: user.name, staff: user.staff };
        }
      }
    }
  }

  private async recheckAll() {
    try {
      const ids = this.connectedUserIds();
      for (let i = 0; i < ids.length; i += 500) await this.recheckUsers(ids.slice(i, i + 500));
    } catch (error) {
      this.logger.warn({ msg: 'realtime recheck failed', error: (error as Error).message });
    }
  }

  private beat() {
    for (const [socket, conn] of this.conns) {
      if (!conn.alive) {
        socket.terminate();
        this.remove(socket);
        continue;
      }
      conn.alive = false;
      try {
        socket.ping();
      } catch {
        /* closing */
      }
    }
  }

  private async loadUsers(ids: string[]) {
    const rows = await this.db
      .select({
        id: users.id,
        name: users.name,
        isAdmin: users.isAdmin,
        passwordChangedAt: users.passwordChangedAt,
        roleId: adminRoles.id,
        roleIsOwner: adminRoles.isOwner,
        rolePermissions: adminRoles.permissions,
      })
      .from(users)
      .leftJoin(adminRoles, eq(adminRoles.id, users.adminRoleId))
      .where(and(inArray(users.id, ids), eq(users.status, 'active')));
    return rows.map((u) => ({
      id: u.id,
      name: u.name,
      passwordChangedAt: u.passwordChangedAt,
      staff:
        u.isAdmin && u.roleId
          ? { isOwner: u.roleIsOwner === true, permissions: new Set((u.rolePermissions ?? []).filter(isPermission)) as ReadonlySet<Permission> }
          : null,
    }));
  }
}

function send(socket: WebSocket, json: string) {
  if (socket.readyState === WebSocket.OPEN) socket.send(json);
}

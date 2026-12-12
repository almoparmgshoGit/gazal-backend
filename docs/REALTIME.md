# Realtime (WebSocket) and Support API

One WebSocket per signed-in client carries everything live: booking chat, booking status changes, notifications and support conversations. Sending still works over REST; the socket path runs the same service code, so rules, limits and errors are identical.

## Connecting

1. `POST /api/v1/realtime/ticket` (normal `Authorization: Bearer <access token>`) → `200 { ticket, expiresIn: 30, path: "/api/ws" }`.
2. Open `ws(s)://<api host>/api/ws?ticket=<ticket>` within 30 seconds. A ticket works once.
3. The server sends `{ "event": "ready", "data": { "userId", "staff": boolean } }`. Until then, nothing you send is handled.

Close codes: `4401` bad/expired ticket or inactive account (get a new ticket; if that 401s, the session is over), `4403` origin not allowed, `4001` session ended (password changed, suspended: sign out), `4429` too many sockets for this account (oldest dropped), `1001` server restarting, `1011` server error. On any other close, reconnect with backoff (1 s, 2 s, 4 s … max 30 s, plus jitter) and a **new ticket**.

The server pings every 30 s (protocol ping frames; browsers and React Native answer automatically). A socket that misses a ping is dropped. Clients may also send `{ "event": "ping" }` and get `{ "event": "pong" }`.

After (re)connecting, refetch what the screen shows (lists, unread counts, a chat's messages `afterSeq=<last seq>`): events sent while disconnected are not replayed.

Browser origins must be listed in `WS_ORIGINS` (defaults to `CORS_ORIGINS`). Mobile apps send no Origin or their API origin, which is allowed.

## Frames

Every frame, both ways, is JSON `{ "event": string, "data": object }`. Max 16 KB per client frame; 40 frames per 10 s per socket.

### Server → client

| event | data | who receives it |
| --- | --- | --- |
| `ready` | `{ userId, staff }` | the socket, once |
| `booking.updated` | `{ bookingId, code, status }` | customer, provider owner, assigned workers, staff with `bookings.view` |
| `notification.new` | `{ id, role, kind, title, body, bookingId, createdAt }` | the recipient (also staff for `role: "admin"` notifications) |
| `notification.refresh` | `{ roles }` | every app user (an admin broadcast went out: refetch the bell) |
| `catalog.updated` | `{}` | everyone: categories or the services catalog changed (see CATEGORIES.md): refetch them |
| `provider.updated` | `{ providerId }` | everyone: that provider's public data changed (profile, packages, add-ons, staff pricing, schedule, busy dates, gallery, status, services, rating): refetch it and the lists it appears in |
| `config.updated` | `{}` | everyone: `GET /config/public` (integrations) or the platform config changed: refetch it |
| `chat.message` | `{ bookingId, message: { id, seq, senderUserId, senderRole, senderName, type, text, fileId, createdAt } }` | the booking's chat members, sender included (`mine = senderUserId === me`). `text: null` → refetch `afterSeq`. |
| `chat.read` | `{ bookingId, userId, seq }` | chat members |
| `chat.typing` | `{ bookingId, userId, role, name }` | chat members except the typer. Show for ~4 s. |
| `support.ticket` | `{ id, number, userId, role, subject, category, status, assignedToUserId, lastMessageAt, lastMessagePreview }` | the ticket owner and staff with `support.view` (created / status / assignment / new message) |
| `support.message` | `{ ticketId, message: { id, seq, senderKind: "user"\|"staff"\|"system", senderName, senderUserId, text, createdAt } }` | owner and support staff. `text: null` → refetch. |
| `support.read` | `{ ticketId, side: "user"\|"staff", seq }` | owner and support staff |
| `support.typing` | `{ ticketId, side, name }` | staff typing → owner (+ other staff); user typing → staff |
| `ack` | `{ ref, ok: true, result }` or `{ ref, ok: false, error: { status, message } }` | reply to a client frame that carried `ref` (sends) or failed |
| `pong` | `{ at }` | reply to `ping` |

### Client → server

| event | data | reply |
| --- | --- | --- |
| `ping` | `{}` | `pong` |
| `chat.send` | `{ ref?, bookingId, text }` or `{ ref?, bookingId, fileId }` | `ack` with `result` = the message as `POST /bookings/:id/messages` returns it |
| `chat.read` | `{ bookingId, seq }` | none (ack only on error) |
| `chat.typing` | `{ bookingId }` | none; send at most every ~2.5 s while typing |
| `support.send` | `{ ref?, ticketId, text }` | `ack` with the message. App users write to their own tickets; staff (with `support.reply`) to any. |
| `support.read` | `{ ticketId, seq }` | none |
| `support.typing` | `{ ticketId }` | none |

`ref` is any client string (≤ 64 chars) to match the `ack` to the optimistic message. Error `status` values match HTTP (400 validation, 403, 404, 409 chat closed / ticket closed, 429).

## Support REST API

App (any signed-in user, own tickets only):

- `GET /api/v1/support/tickets?status=&page=&limit=` → `{ page, unread, items: Ticket[] }`
- `POST /api/v1/support/tickets` `{ subject (3–80), category, as?: "customer"|"provider"|"worker", bookingId?, text (1–2000) }` → `Ticket`. Max 5 open tickets; 5 new tickets an hour.
- `GET /api/v1/support/tickets/:id` → `Ticket`
- `GET /api/v1/support/tickets/:id/messages?afterSeq=0&limit=50` → `{ status, items: Message[] }`
- `POST /api/v1/support/tickets/:id/messages` `{ text }` → `Message` (409 when closed)
- `POST /api/v1/support/tickets/:id/read` `{ seq }` → 204
- `POST /api/v1/support/tickets/:id/close` → `Ticket`

`Ticket` = `{ id, number, subject, category, role, status: "open"|"answered"|"closed", bookingId, bookingCode, lastMessageAt, lastMessagePreview, unread, staffLastReadSeq, createdAt, closedAt }`. `GET /bookings/:id/messages` also returns `othersReadSeq` (own messages up to it are "seen").
`Message` = `{ id, seq, senderKind, senderName, mine, text, createdAt }`.

Status: `open` = waiting for support, `answered` = support replied, `closed`. A user message sets `open`, a staff reply sets `answered` and notifies the user (`kind: "support_reply"`, push included).

Categories: `booking`, `payment`, `account`, `provider`, `technical`, `other`.

Dashboard (permissions `support.view`, `support.reply`, `support.manage`):

- `GET /api/v1/admin/support/summary` → `{ open, answered, unassigned, mine, unread }`
- `GET /api/v1/admin/support/assignees` → `{ items: [{ id, name, roleName }] }`
- `GET /api/v1/admin/support/tickets?status=&scope=all|mine|unassigned&category=&q=&page=&limit=` → `{ page, items: StaffTicket[] }` (`q`: `#1042`, subject, user name or phone)
- `GET /api/v1/admin/support/tickets/:id` → `StaffTicket`
- `GET /api/v1/admin/support/tickets/:id/messages?afterSeq=&limit=` → `{ status, items: Message[] }`
- `POST /api/v1/admin/support/tickets/:id/messages` `{ text }` (`support.reply`) → `Message`; takes the ticket if unassigned. Replying to a closed ticket reopens it as `answered` (only app users get 409 on closed tickets).
- `POST /api/v1/admin/support/tickets/:id/read` `{ seq }` → 204
- `PATCH /api/v1/admin/support/tickets/:id` `{ status?, assigneeId?: uuid|null }` (`support.reply`; assigning someone else needs `support.manage`) → `StaffTicket`

`StaffTicket` = `Ticket` fields + `user: { id, name, phone|null }` (phone only with `customers.view`), `assignee: { id, name } | null`, `userLastReadSeq`.

## How it works (server)

- Events go through Postgres `NOTIFY` on channel `gazal_realtime` (`RealtimeBus.publish(event, tx)`): sent only when the transaction commits, and heard by every API instance. Booking status and assignment changes are published by database triggers, so every code path is covered.
- The LISTEN connection needs a direct (unpooled) database URL: `DATABASE_LISTEN_URL`, defaulting to `DATABASE_URL` with Neon's `-pooler` removed.
- Each instance keeps its own sockets (`RealtimeRegistry`) and routes events to them (`RealtimeRouter`) with the same access rules as the REST API. Accounts are re-checked every minute: suspended/deleted users and password changes close the socket; staff permission changes apply at once.

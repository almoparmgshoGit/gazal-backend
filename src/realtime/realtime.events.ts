/**
 * Events on the realtime bus. They travel between API instances over
 * Postgres NOTIFY (channel {@link REALTIME_CHANNEL}), so each one must stay
 * under Postgres' 8000-byte payload limit: ids and short previews only; a
 * client refetches anything bigger.
 *
 * The router (realtime.router.ts) decides who receives each event and turns
 * it into the frames clients see (see docs/REALTIME.md).
 */
export const REALTIME_CHANNEL = 'gazal_realtime';

export interface ChatMessagePayload {
  id: string;
  seq: number;
  senderUserId: string | null;
  senderRole: 'customer' | 'provider' | 'worker' | 'system';
  senderName: string | null;
  type: 'text' | 'system' | 'voice' | 'pdf' | 'image' | 'masked_phone';
  /** null when the text was too long for the bus: the client refetches. */
  text: string | null;
  fileId: string | null;
  createdAt: string;
}

export interface SupportMessagePayload {
  id: string;
  seq: number;
  senderKind: 'user' | 'staff' | 'system';
  /** Staff are shown by first name only. */
  senderName: string | null;
  senderUserId: string | null;
  text: string | null;
  createdAt: string;
}

export interface SupportTicketPayload {
  id: string;
  number: number;
  userId: string;
  role: 'customer' | 'provider' | 'worker';
  subject: string;
  category: string;
  status: 'open' | 'answered' | 'closed';
  assignedToUserId: string | null;
  lastMessageAt: string;
  lastMessagePreview: string;
}

export type BusEvent =
  /** From the database triggers: a booking was created, changed status, or its team assignment changed. */
  | { t: 'booking'; bookingId: string }
  | {
      t: 'notification';
      userId: string;
      n: { id: string; role: string; kind: string; title: string; body: string; bookingId: string | null; createdAt: string };
    }
  /** An admin broadcast reached many users at once: connected clients refresh their bell. */
  | { t: 'notification.broadcast'; roles: string[] }
  | { t: 'chat.message'; bookingId: string; message: ChatMessagePayload }
  | { t: 'chat.read'; bookingId: string; userId: string; seq: number }
  | { t: 'chat.typing'; bookingId: string; userId: string; role: string; name: string | null }
  | { t: 'support.ticket'; ticket: SupportTicketPayload }
  | { t: 'support.message'; ticketId: string; ownerUserId: string; message: SupportMessagePayload }
  | { t: 'support.read'; ticketId: string; ownerUserId: string; side: 'user' | 'staff'; seq: number }
  | { t: 'support.typing'; ticketId: string; ownerUserId: string; side: 'user' | 'staff'; userId: string; name: string | null }
  /** Categories or the services catalog changed: caches clear and every client refetches. */
  | { t: 'catalog.changed' }
  /**
   * A provider's public data changed (profile, offer, schedule, busy dates,
   * gallery, status, services, rating): every client refetches that provider
   * and the lists it appears in. Id only, nothing private.
   */
  | { t: 'provider.changed'; providerId: string }
  /** Settings behind `GET /config/public` (or the platform config) changed: caches clear and clients refetch. */
  | { t: 'config.changed' }
  /** A user's access changed (suspended, role edited, password changed): their sockets re-check at once. */
  | { t: 'user.recheck'; userId: string };

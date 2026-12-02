import { z } from 'zod';
import { longTextField, textField } from '../common/text.js';

export const SUPPORT_CATEGORIES = ['booking', 'payment', 'account', 'provider', 'technical', 'other'] as const;
export const SUPPORT_STATUSES = ['open', 'answered', 'closed'] as const;

export const supportText = longTextField(1, 2000);

export const createTicketSchema = z.strictObject({
  subject: textField(3, 80),
  category: z.enum(SUPPORT_CATEGORIES),
  /** Which hat the user wears for this request; checked against their account. */
  as: z.enum(['customer', 'provider', 'worker']).default('customer'),
  bookingId: z.uuid().optional(),
  text: supportText,
});
export type CreateTicket = z.infer<typeof createTicketSchema>;

export const supportMessageSchema = z.strictObject({ text: supportText });
export type SupportMessageInput = z.infer<typeof supportMessageSchema>;

export const supportReadSchema = z.strictObject({ seq: z.number().int().min(0).max(2_147_483_647) });

export const supportMessagesQuery = z.strictObject({
  afterSeq: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SupportMessagesQuery = z.infer<typeof supportMessagesQuery>;

export const myTicketsQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(100).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(SUPPORT_STATUSES).optional(),
});
export type MyTicketsQuery = z.infer<typeof myTicketsQuery>;

export const adminTicketsQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(100).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(SUPPORT_STATUSES).optional(),
  /** mine = assigned to me; unassigned = nobody yet. */
  scope: z.enum(['all', 'mine', 'unassigned']).default('all'),
  category: z.enum(SUPPORT_CATEGORIES).optional(),
  /** Ticket number (#1042 or 1042), subject, or the user's name or phone. */
  q: textField(1, 60).optional(),
});
export type AdminTicketsQuery = z.infer<typeof adminTicketsQuery>;

export const adminUpdateTicketSchema = z
  .strictObject({
    status: z.enum(SUPPORT_STATUSES).optional(),
    /** A staff user id, or null to unassign. Assigning someone else needs `support.manage`. */
    assigneeId: z.uuid().nullable().optional(),
  })
  .refine((v) => v.status !== undefined || v.assigneeId !== undefined, 'nothing to change');
export type AdminUpdateTicket = z.infer<typeof adminUpdateTicketSchema>;

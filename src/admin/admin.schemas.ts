import { z } from 'zod';
import { sarAmount } from '../common/money.js';
import { pageQuery } from '../common/schemas.js';
import { textField } from '../common/text.js';

/** Every setting has sane bounds: an admin typo can't set commission to 100% or timers to zero. */
export const configSchema = z
  .strictObject({
    providerResponseMinutes: z.number().int().min(1).max(120),
    customerPaymentMinutes: z.number().int().min(1).max(120),
    maxCustomerExpiredPayments: z.number().int().min(1).max(20),
    maxProviderRejections30Days: z.number().int().min(0).max(50),
    commissionRatePercent: z.number().min(0).max(50).multipleOf(0.01),
    serviceFee: sarAmount(1000),
    vatRatePercent: z.number().min(0).max(30).multipleOf(0.01),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type ConfigInput = z.infer<typeof configSchema>;

export const reasonSchema = z.strictObject({ reason: textField(3, 300) });

export const customerListQuery = pageQuery.extend({
  status: z.enum(['all', 'active', 'paused', 'suspended']).default('all'),
  q: z.string().trim().min(1).max(60).optional(),
});

export const userListQuery = pageQuery.extend({ q: z.string().trim().min(1).max(60).optional() });

export const payoutListQuery = pageQuery.extend({ status: z.enum(['requested', 'paid', 'failed']).optional() });

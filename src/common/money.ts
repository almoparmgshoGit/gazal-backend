import { z } from 'zod';

/** API amounts are SAR with up to 2 decimals; the database stores integer halalas. */
export const toSar = (halalas: number) => Math.round(halalas) / 100;

/** A SAR amount from a client, bounded, to halalas. Negative and fractional-halala values are rejected. */
export const sarAmount = (max = 1_000_000) =>
  z
    .number()
    .finite()
    .min(0)
    .max(max)
    .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, 'at most 2 decimal places')
    .transform((v) => Math.round(v * 100));

/** Basis-point rate applied to halalas, rounded half up. */
export const applyBps = (halalas: number, bps: number) => Math.round((halalas * bps) / 10_000);

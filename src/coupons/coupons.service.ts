import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, or, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { couponGrants, discountCodes, discountRedemptions } from '../db/schema.js';
import { couponLifecycle } from './coupon-rules.js';
import { walletCouponView } from './coupon.view.js';

export type WalletState = 'available' | 'upcoming' | 'used' | 'expired' | 'used_up';
const ORDER: Record<WalletState, number> = { available: 0, upcoming: 1, used: 2, used_up: 3, expired: 4 };

/** The customer's wallet ("كوبوناتي"): coupons granted to them, saved by them, or featured for everyone. */
@Injectable()
export class CouponsService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async wallet(userId: string) {
    const granted = sql<boolean>`EXISTS (SELECT 1 FROM ${couponGrants} WHERE ${couponGrants.code} = ${discountCodes.code} AND ${couponGrants.userId} = ${userId})`;
    const uses = sql<number>`(SELECT count(*)::int FROM ${discountRedemptions} WHERE ${discountRedemptions.code} = ${discountCodes.code} AND ${discountRedemptions.userId} = ${userId})`;
    const rows = await this.db
      .select({ coupon: discountCodes, granted, uses })
      .from(discountCodes)
      .where(
        and(
          eq(discountCodes.isActive, true),
          or(granted, and(eq(discountCodes.audience, 'public'), eq(discountCodes.showInWallet, true))),
          // Long-expired coupons drop out of the wallet.
          sql`(${discountCodes.validTo} IS NULL OR ${discountCodes.validTo} > now() - interval '30 days')`,
        ),
      )
      .limit(100);

    const now = new Date();
    const items = rows
      .map((r) => {
        const life = couponLifecycle(r.coupon, now);
        const state: WalletState =
          life === 'expired' ? 'expired' : r.uses >= r.coupon.perUserLimit ? 'used' : life === 'used_up' ? 'used_up' : life === 'scheduled' ? 'upcoming' : 'available';
        return { ...walletCouponView(r.coupon, now), state, usesLeft: Math.max(0, r.coupon.perUserLimit - r.uses), gift: r.granted && r.coupon.audience === 'private' };
      })
      .sort((a, b) => ORDER[a.state] - ORDER[b.state] || (a.validTo?.getTime() ?? Infinity) - (b.validTo?.getTime() ?? Infinity));

    return { available: items.filter((i) => i.state === 'available').length, items };
  }

  /** Saves a public code to the customer's wallet. Private codes can only be granted by the platform. */
  async add(userId: string, code: string) {
    const [coupon] = await this.db
      .select({ audience: discountCodes.audience, granted: sql<boolean>`EXISTS (SELECT 1 FROM ${couponGrants} WHERE ${couponGrants.code} = ${discountCodes.code} AND ${couponGrants.userId} = ${userId})` })
      .from(discountCodes)
      .where(and(eq(discountCodes.code, code), eq(discountCodes.isActive, true), sql`(${discountCodes.validTo} IS NULL OR ${discountCodes.validTo} >= now())`))
      .limit(1);
    if (!coupon || (coupon.audience === 'private' && !coupon.granted)) {
      throw new BadRequestException({ message: ['discountCode: invalid'], code: 'coupon_invalid' });
    }
    await this.db.insert(couponGrants).values({ code, userId }).onConflictDoNothing();
    const wallet = await this.wallet(userId);
    return wallet.items.find((i) => i.code === code) ?? null;
  }
}

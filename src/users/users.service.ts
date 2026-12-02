import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { emailSchema } from '../auth/auth.schemas.js';
import { textField } from '../common/text.js';
import { type Database, isUniqueViolation } from '../db/database.js';
import { bookings, favorites, oauthIdentities, providers, teamMembers, users } from '../db/schema.js';
import { FilesService } from '../files/files.service.js';

/** Only these fields are writable by the user: no status, admin flag, phone, counters (mass assignment). */
export const updateMeSchema = z
  .strictObject({
    name: textField(2, 60),
    fullName: textField(2, 120).nullable(),
    email: emailSchema.nullable(),
    city: textField(2, 60),
    district: textField(2, 80).nullable(),
    avatarFileId: z.uuid().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateMe = z.infer<typeof updateMeSchema>;

@Injectable()
export class UsersService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly files: FilesService,
  ) {}

  async me(userId: string) {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new NotFoundException();
    const [provider] = await this.db
      .select({ id: providers.id, status: providers.status, displayName: providers.displayName, category: providers.category })
      .from(providers)
      .where(eq(providers.ownerUserId, userId))
      .limit(1);
    const membershipRows = await this.db
      .select({
        id: teamMembers.id,
        providerId: teamMembers.providerId,
        providerName: providers.displayName,
        roleTitle: teamMembers.roleTitle,
        canViewScheduleAndLocation: teamMembers.canViewScheduleAndLocation,
        canUpdateStatus: teamMembers.canUpdateStatus,
        canMessageCustomer: teamMembers.canMessageCustomer,
        canViewFinancials: teamMembers.canViewFinancials,
      })
      .from(teamMembers)
      .innerJoin(providers, eq(providers.id, teamMembers.providerId))
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, 'active')));
    const memberships = membershipRows.map(
      ({ canViewScheduleAndLocation, canUpdateStatus, canMessageCustomer, canViewFinancials, ...m }) => ({
        ...m,
        permissions: { canViewScheduleAndLocation, canUpdateStatus, canMessageCustomer, canViewFinancials },
      }),
    );
    const [{ pendingInvites }] = await this.db
      .select({ pendingInvites: sql<number>`count(*)::int` })
      .from(teamMembers)
      .where(and(eq(teamMembers.phone, user.phone), eq(teamMembers.status, 'pending_invite')));
    const [{ completed }] = await this.db
      .select({ completed: sql<number>`count(*)::int` })
      .from(bookings)
      .where(and(eq(bookings.customerId, userId), eq(bookings.status, 'completed')));

    const [google] = await this.db
      .select({ email: oauthIdentities.email })
      .from(oauthIdentities)
      .where(and(eq(oauthIdentities.userId, userId), eq(oauthIdentities.provider, 'google')))
      .limit(1);

    const availableModes: ('customer' | 'provider' | 'worker')[] = ['customer'];
    if (provider) availableModes.push('provider');
    if (memberships.length > 0 || pendingInvites > 0) availableModes.push('worker');

    return {
      id: user.id,
      username: user.username,
      phone: user.phone, // the user's own number: shown unmasked to them only
      email: user.email,
      name: user.name,
      fullName: user.fullName,
      city: user.city,
      district: user.district,
      avatarFileId: user.avatarFileId,
      isAdmin: user.isAdmin,
      hasPassword: !!user.passwordHash,
      googleLinked: !!google,
      profileCompleted: !!user.fullName && !!user.city,
      customerPaused: !!user.customerPausedAt,
      expiredPaymentCount: user.expiredPaymentCount,
      completedBookingsCount: completed,
      availableModes,
      provider: provider ?? null,
      workerMemberships: memberships,
      pendingWorkerInvites: pendingInvites,
      createdAt: user.createdAt,
    };
  }

  async update(userId: string, patch: UpdateMe) {
    if (patch.avatarFileId) await this.files.requireOwned(userId, patch.avatarFileId, 'avatar');
    try {
      const [updated] = await this.db.update(users).set(patch).where(eq(users.id, userId)).returning({ fullName: users.fullName, city: users.city });
      if (updated?.fullName && updated.city) {
        await this.db
          .update(users)
          .set({ profileCompletedAt: new Date() })
          .where(and(eq(users.id, userId), sql`${users.profileCompletedAt} IS NULL`));
      }
    } catch (error) {
      if (isUniqueViolation(error, 'users_email_uq')) throw new ConflictException('Email is already in use');
      throw error;
    }
    return this.me(userId);
  }

  async listFavorites(userId: string) {
    const rows = await this.db
      .select({
        id: providers.id,
        displayName: providers.displayName,
        category: providers.category,
        city: providers.city,
        coverFileId: providers.coverFileId,
        ratingSum: providers.ratingSum,
        ratingCount: providers.ratingCount,
      })
      .from(favorites)
      .innerJoin(providers, eq(providers.id, favorites.providerId))
      .where(and(eq(favorites.userId, userId), eq(providers.status, 'approved')))
      .orderBy(desc(favorites.createdAt))
      .limit(200);
    return rows.map(({ ratingSum, ratingCount, ...p }) => ({
      ...p,
      rating: ratingCount ? Math.round((ratingSum / ratingCount) * 10) / 10 : null,
    }));
  }

  async addFavorite(userId: string, providerId: string) {
    const [p] = await this.db
      .select({ id: providers.id })
      .from(providers)
      .where(and(eq(providers.id, providerId), eq(providers.status, 'approved')))
      .limit(1);
    if (!p) throw new NotFoundException('Provider not found');
    await this.db.insert(favorites).values({ userId, providerId }).onConflictDoNothing();
  }

  async removeFavorite(userId: string, providerId: string) {
    await this.db.delete(favorites).where(and(eq(favorites.userId, userId), eq(favorites.providerId, providerId)));
  }
}


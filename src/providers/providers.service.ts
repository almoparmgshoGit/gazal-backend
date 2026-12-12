import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { OtpService } from '../auth/otp.service.js';
import { maskPhone } from '../common/phone.js';
import { and, asc, eq, gt, gte, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { FIELD_CIPHER, type FieldCipher } from '../common/crypto.util.js';
import { toSar } from '../common/money.js';
import { addDays, monthSchema, todayInRiyadh } from '../common/time.js';
import { type Database, type DbOrTx, isUniqueViolation } from '../db/database.js';
import {
  bookingAssignments,
  bookings,
  providerAddOns,
  providerBusyDates,
  providerDocuments,
  providerGallery,
  providerPackages,
  providers,
  providerSchedule,
  users,
} from '../db/schema.js';
import { PlatformConfigService } from '../platform/platform-config.service.js';
import { FilesService } from '../files/files.service.js';
import { AuditService } from '../platform/audit.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type {
  AddOnsInput,
  ApplicationInput,
  BankInput,
  PackagesInput,
  ProfileInput,
  ScheduleInput,
  StaffPricingInput,
} from './providers.schemas.js';
import { CategoriesService } from '../categories/categories.service.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';

export type Provider = typeof providers.$inferSelect;
const MAX_GALLERY = 20;

@Injectable()
export class ProvidersService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(FIELD_CIPHER) private readonly cipher: FieldCipher,
    private readonly files: FilesService,
    private readonly otp: OtpService,
    private readonly audit: AuditService,
    private readonly config: PlatformConfigService,
    private readonly notifications: NotificationsService,
    private readonly categories: CategoriesService,
    private readonly realtime: RealtimeBus,
  ) {}

  /** Tells every client that this provider's public data changed, once `db` commits (at once on the pool). */
  async changed(providerId: string, db: DbOrTx = this.db) {
    await this.realtime.publish({ t: 'provider.changed', providerId }, db);
  }

  /** The caller's own provider profile; 404 when they have none. Optional status gate. */
  async requireOwn(userId: string, statuses?: Provider['status'][], db: DbOrTx = this.db): Promise<Provider> {
    const [p] = await db.select().from(providers).where(eq(providers.ownerUserId, userId)).limit(1);
    if (!p) throw new NotFoundException('No provider profile');
    if (statuses && !statuses.includes(p.status)) {
      throw new ForbiddenException({ message: `Provider profile is ${p.status}`, code: `provider_${p.status}` });
    }
    return p;
  }

  /** `db` lets a caller (admin edits) read its own uncommitted writes inside its transaction. */
  async getOwn(userId: string, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, undefined, db);
    const [packages, addOns, schedule, gallery, documents, [{ rejections }], cfg] = await Promise.all([
      db.select().from(providerPackages).where(and(eq(providerPackages.providerId, p.id), eq(providerPackages.isActive, true))),
      db.select().from(providerAddOns).where(and(eq(providerAddOns.providerId, p.id), eq(providerAddOns.isActive, true))),
      db.select().from(providerSchedule).where(eq(providerSchedule.providerId, p.id)).orderBy(asc(providerSchedule.dayOfWeek)),
      db
        .select({ fileId: providerGallery.fileId })
        .from(providerGallery)
        .where(eq(providerGallery.providerId, p.id))
        .orderBy(asc(providerGallery.sortOrder), asc(providerGallery.fileId)),
      db.select({ kind: providerDocuments.kind, fileId: providerDocuments.fileId }).from(providerDocuments).where(eq(providerDocuments.providerId, p.id)),
      db
        .select({ rejections: sql<number>`count(*)::int` })
        .from(bookings)
        .where(and(eq(bookings.providerId, p.id), eq(bookings.status, 'rejected'), gt(bookings.rejectedAt, new Date(Date.now() - 30 * 24 * 3600_000)))),
      this.config.get(),
    ]);
    return {
      id: p.id,
      status: p.status,
      reviewNote: p.reviewNote,
      category: p.category,
      gender: p.gender,
      subCategories: p.subCategories,
      displayName: p.displayName,
      entityType: p.entityType,
      nationalIdMasked: `•••••••${p.nationalIdLast4}`,
      city: p.city,
      bio: p.bio,
      coverFileId: p.coverFileId,
      pricingModel: p.pricingModel,
      staffPricing: {
        qahwajiCapacity: p.qahwajiCapacity,
        qahwajiUnitPrice: toSar(p.qahwajiUnitPrice),
        sabbabCapacity: p.sabbabCapacity,
        sabbabUnitPrice: toSar(p.sabbabUnitPrice),
      },
      bank: { bankName: p.bankName, accountHolderName: p.accountHolderName, ibanMasked: `SA•• •••• •••• ${p.ibanLast4}` },
      rating: p.ratingCount ? Math.round((p.ratingSum / p.ratingCount) * 10) / 10 : null,
      reviewsCount: p.ratingCount,
      packages: packages.map((k) => ({ id: k.id, name: k.name, hours: k.hours, price: toSar(k.price), description: k.description })),
      addOns: addOns.map((a) => ({
        id: a.id,
        name: a.name,
        quantityLabel: a.quantityLabel,
        price: toSar(a.price),
        hiddenFromCustomer: a.hiddenFromCustomer,
      })),
      schedule: schedule.map((d) => ({ dayOfWeek: d.dayOfWeek, enabled: d.enabled, fromTime: d.fromTime, toTime: d.toTime })),
      galleryFileIds: gallery.map((g) => g.fileId),
      documents,
      // Rejecting more than `maxRejections30Days` requests in 30 days pauses the account.
      rejectionsLast30Days: rejections,
      maxRejections30Days: cfg.maxProviderRejections30Days,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      approvedAt: p.approvedAt,
      pausedAt: p.pausedAt,
    };
  }

  /**
   * Submits (or resubmits after rejection) the provider application. Status
   * always becomes `pending`: only an admin approves. Approved or paused
   * providers edit their profile through the other endpoints.
   */
  async submitApplication(
    userId: string,
    input: ApplicationInput,
    ip?: string,
    db: DbOrTx = this.db,
    opts: { byAdmin?: boolean } = {},
  ) {
    await this.categories.requireActive(input.category);
    for (const doc of input.documents) await this.files.requireOwned(userId, doc.fileId, 'provider_document');

    const values = {
      ownerUserId: userId,
      status: 'pending' as const,
      category: input.category,
      gender: input.gender,
      displayName: input.displayName,
      entityType: input.entityType,
      legalNameEnc: this.cipher.encrypt(input.legalName, 'providers.legal_name'),
      nationalIdEnc: this.cipher.encrypt(input.nationalId, 'providers.national_id'),
      nationalIdLast4: input.nationalId.slice(-4),
      city: input.city,
      bio: input.bio,
      pricingModel: input.pricingModel,
      qahwajiCapacity: input.staffPricing?.qahwajiCapacity ?? 0,
      qahwajiUnitPrice: input.staffPricing?.qahwajiUnitPrice ?? 0,
      sabbabCapacity: input.staffPricing?.sabbabCapacity ?? 0,
      sabbabUnitPrice: input.staffPricing?.sabbabUnitPrice ?? 0,
      bankName: input.bankName,
      accountHolderName: input.accountHolderName,
      ibanEnc: this.cipher.encrypt(input.iban, 'providers.iban'),
      ibanLast4: input.iban.slice(-4),
      reviewNote: null,
    };

    const providerId = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: providers.id, status: providers.status })
        .from(providers)
        .where(eq(providers.ownerUserId, userId))
        .for('update')
        .limit(1);
      if (existing && (existing.status === 'approved' || existing.status === 'paused')) {
        throw new ConflictException('Provider profile already approved; edit it instead');
      }
      let id: string;
      if (existing) {
        await tx.update(providers).set(values).where(eq(providers.id, existing.id));
        id = existing.id;
        await tx.update(providerPackages).set({ isActive: false }).where(eq(providerPackages.providerId, id));
        await tx.update(providerAddOns).set({ isActive: false }).where(eq(providerAddOns.providerId, id));
        await tx.delete(providerDocuments).where(eq(providerDocuments.providerId, id));
      } else {
        try {
          [{ id }] = await tx.insert(providers).values(values).returning({ id: providers.id });
        } catch (error) {
          if (isUniqueViolation(error, 'providers_owner_uq')) throw new ConflictException('Application already submitted');
          throw error;
        }
      }
      if (input.packages.length) await tx.insert(providerPackages).values(input.packages.map((k) => ({ ...k, providerId: id })));
      if (input.addOns.length) await tx.insert(providerAddOns).values(input.addOns.map((a) => ({ ...a, providerId: id })));
      if (input.documents.length) {
        await tx.insert(providerDocuments).values(input.documents.map((d) => ({ providerId: id, kind: d.kind, fileId: d.fileId })));
      }
      // An admin-created profile: the owner did nothing, so the caller writes its own audit row (admin as actor)
      // and there is no application for admins to review.
      if (!opts.byAdmin) {
        await this.audit.record(
          { actorUserId: userId, action: 'provider.application_submitted', entityType: 'provider', entityId: id, ip },
          tx,
        );
        await this.notifications.notifyAdmins(
          {
            kind: 'provider_application',
            title: existing ? `إعادة تقديم طلب: ${input.displayName}` : `طلب انضمام جديد: ${input.displayName}`,
            body: `${input.city} · بانتظار المراجعة`,
          },
          tx,
        );
      }
      return id;
    });
    return { id: providerId, status: 'pending' as const };
  }

  async updateProfile(userId: string, input: ProfileInput, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, ['approved', 'paused', 'pending'], db);
    if (input.coverFileId) await this.files.requireOwned(userId, input.coverFileId, 'provider_cover');
    await db.update(providers).set(input).where(eq(providers.id, p.id));
    await this.changed(p.id, db);
    return this.getOwn(userId, db);
  }

  /**
   * Sends the one-time code that confirms a bank change. It always goes to the
   * phone stored on the caller's account, never to a number from the request,
   * and the code itself is never in the response (not even in development).
   */
  async requestBankOtp(userId: string, ip?: string) {
    await this.requireOwn(userId);
    const phone = await this.ownPhone(userId);
    const { resendAfterSeconds, expiresInSeconds } = await this.otp.request(phone, 'bank_change', ip);
    return { phoneMasked: maskPhone(phone), resendAfterSeconds, expiresInSeconds };
  }

  /**
   * Changes where payouts go, confirmed by a `bank_change` code sent to the
   * account's own phone (account takeover → payout redirection). The code is
   * spent before anything is written; the owner is notified so a change they
   * didn't make is visible.
   */
  async updateBank(userId: string, input: BankInput, ip?: string) {
    const p = await this.requireOwn(userId);
    const phone = await this.ownPhone(userId);
    await this.otp.consumeCode(phone, 'bank_change', input.otpCode);
    const last4 = input.iban.slice(-4);
    await this.db.transaction(async (tx) => {
      await tx
        .update(providers)
        .set({
          bankName: input.bankName,
          accountHolderName: input.accountHolderName,
          ibanEnc: this.cipher.encrypt(input.iban, 'providers.iban'),
          ibanLast4: last4,
        })
        .where(eq(providers.id, p.id));
      await this.notifications.notify(
        {
          userId,
          role: 'provider',
          kind: 'provider_bank_changed',
          title: 'تم تغيير الحساب البنكي',
          body: `تم تغيير الحساب البنكي لاستلام المستحقات إلى الحساب •••• ${last4}. إن لم تقم بهذا التغيير فتواصل مع الدعم فورًا.`,
        },
        tx,
      );
    });
    await this.audit.record({
      actorUserId: userId,
      action: 'provider.bank_changed',
      entityType: 'provider',
      entityId: p.id,
      metadata: { oldLast4: p.ibanLast4, newLast4: last4 },
      ip,
    });
    return { ibanMasked: `SA•• •••• •••• ${last4}` };
  }

  /** The caller's registered phone (where bank-change codes go). */
  private async ownPhone(userId: string) {
    const [u] = await this.db
      .select({ phone: users.phone })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'active')))
      .limit(1);
    if (!u?.phone) throw new BadRequestException('No phone number on this account');
    return u.phone;
  }

  /** Replaces the package list: listed ids are updated (must be this provider's), others deactivated, new ones inserted. */
  async replacePackages(userId: string, input: PackagesInput, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, ['approved', 'paused', 'pending'], db);
    if (p.pricingModel === 'packages' && input.packages.length === 0) {
      throw new BadRequestException(['packages: at least one package is required']);
    }
    // Staff-priced providers can't sell packages (bookings refuse a packageId): don't store offers nobody can buy.
    if (p.pricingModel === 'staff_capacity' && input.packages.length > 0) {
      throw new BadRequestException(['packages: this provider prices by staff']);
    }
    await db.transaction(async (tx) => {
      const keepIds = input.packages.flatMap((k) => (k.id ? [k.id] : []));
      await this.assertOwnedIds(tx, providerPackages, p.id, keepIds);
      await tx
        .update(providerPackages)
        .set({ isActive: false })
        .where(and(eq(providerPackages.providerId, p.id), keepIds.length ? notInArray(providerPackages.id, keepIds) : undefined));
      for (const k of input.packages) {
        const { id, ...fields } = k;
        if (id) {
          await tx.update(providerPackages).set({ ...fields, isActive: true }).where(and(eq(providerPackages.id, id), eq(providerPackages.providerId, p.id)));
        } else {
          await tx.insert(providerPackages).values({ ...fields, providerId: p.id });
        }
      }
    });
    await this.changed(p.id, db);
    return this.getOwn(userId, db);
  }

  async replaceAddOns(userId: string, input: AddOnsInput, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, ['approved', 'paused', 'pending'], db);
    await db.transaction(async (tx) => {
      const keepIds = input.addOns.flatMap((a) => (a.id ? [a.id] : []));
      await this.assertOwnedIds(tx, providerAddOns, p.id, keepIds);
      await tx
        .update(providerAddOns)
        .set({ isActive: false })
        .where(and(eq(providerAddOns.providerId, p.id), keepIds.length ? notInArray(providerAddOns.id, keepIds) : undefined));
      for (const a of input.addOns) {
        const { id, ...fields } = a;
        if (id) {
          await tx.update(providerAddOns).set({ ...fields, isActive: true }).where(and(eq(providerAddOns.id, id), eq(providerAddOns.providerId, p.id)));
        } else {
          await tx.insert(providerAddOns).values({ ...fields, providerId: p.id });
        }
      }
    });
    await this.changed(p.id, db);
    return this.getOwn(userId, db);
  }

  async updateStaffPricing(userId: string, input: StaffPricingInput, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, ['approved', 'paused', 'pending'], db);
    if (p.pricingModel !== 'staff_capacity') throw new BadRequestException('Provider uses package pricing');
    await db.update(providers).set(input).where(eq(providers.id, p.id));
    await this.changed(p.id, db);
    return this.getOwn(userId, db);
  }

  async replaceSchedule(userId: string, input: ScheduleInput, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, undefined, db);
    await db.transaction(async (tx) => {
      await tx.delete(providerSchedule).where(eq(providerSchedule.providerId, p.id));
      await tx.insert(providerSchedule).values(input.days.map((d) => ({ ...d, providerId: p.id })));
    });
    await this.changed(p.id, db);
    return input.days;
  }

  async addBusyDate(userId: string, date: string, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, undefined, db);
    const today = todayInRiyadh();
    if (date < today || date > addDays(today, 365)) throw new BadRequestException(['date: must be within the next year']);
    await db.insert(providerBusyDates).values({ providerId: p.id, date }).onConflictDoNothing();
    await this.changed(p.id, db);
  }

  async removeBusyDate(userId: string, date: string, db: DbOrTx = this.db) {
    const p = await this.requireOwn(userId, undefined, db);
    await db.delete(providerBusyDates).where(and(eq(providerBusyDates.providerId, p.id), eq(providerBusyDates.date, date)));
    await this.changed(p.id, db);
  }

  async calendar(userId: string, month: string) {
    monthSchema.parse(month);
    const p = await this.requireOwn(userId);
    const from = `${month}-01`;
    const [y, m] = month.split('-').map(Number);
    const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const [busy, booked] = await Promise.all([
      this.db
        .select({ date: providerBusyDates.date })
        .from(providerBusyDates)
        .where(and(eq(providerBusyDates.providerId, p.id), gte(providerBusyDates.date, from), lt(providerBusyDates.date, to))),
      this.db
        .select({
          id: bookings.id,
          code: bookings.code,
          date: bookings.eventDate,
          status: bookings.status,
          startTime: bookings.startTime,
          durationHours: bookings.durationHours,
          packageName: bookings.packageName,
          venueName: bookings.venueName,
          districtName: bookings.districtName,
          customerName: users.name,
          assignedCount: sql<number>`(SELECT count(*)::int FROM ${bookingAssignments} WHERE ${bookingAssignments.bookingId} = ${bookings.id})`,
        })
        .from(bookings)
        .innerJoin(users, eq(users.id, bookings.customerId))
        .where(
          and(
            eq(bookings.providerId, p.id),
            inArray(bookings.status, ['pending', 'accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed']),
            gte(bookings.eventDate, from),
            lt(bookings.eventDate, to),
          ),
        )
        .orderBy(asc(bookings.eventDate)),
    ]);
    return {
      month,
      busyDates: busy.map((b) => b.date),
      // Customers appear by first name only (as in the booking view).
      bookings: booked.map(({ customerName, ...b }) => ({ ...b, customerName: customerName.split(' ')[0] ?? '' })),
    };
  }

  async addGalleryImage(userId: string, fileId: string) {
    const p = await this.requireOwn(userId);
    await this.files.requireOwned(userId, fileId, 'provider_gallery');
    const [{ count, next }] = await this.db
      .select({ count: sql<number>`count(*)::int`, next: sql<number>`coalesce(max(${providerGallery.sortOrder}) + 1, 0)::int` })
      .from(providerGallery)
      .where(eq(providerGallery.providerId, p.id));
    if (count >= MAX_GALLERY) throw new BadRequestException(`At most ${MAX_GALLERY} gallery images`);
    // New images go last (count would collide with existing positions after a deletion).
    await this.db.insert(providerGallery).values({ providerId: p.id, fileId, sortOrder: next }).onConflictDoNothing();
    await this.changed(p.id);
  }

  async removeGalleryImage(userId: string, fileId: string) {
    const p = await this.requireOwn(userId);
    await this.db.delete(providerGallery).where(and(eq(providerGallery.providerId, p.id), eq(providerGallery.fileId, fileId)));
    await this.changed(p.id);
  }

  /** Reorders the gallery. The list must be exactly the provider's current images (no adding or removing here). */
  async reorderGallery(userId: string, fileIds: string[]) {
    const p = await this.requireOwn(userId);
    await this.db.transaction(async (tx) => {
      const current = await tx
        .select({ fileId: providerGallery.fileId })
        .from(providerGallery)
        .where(eq(providerGallery.providerId, p.id))
        .for('update');
      const have = new Set(current.map((g) => g.fileId));
      if (current.length !== fileIds.length || fileIds.some((id) => !have.has(id))) {
        throw new BadRequestException(['fileIds: must list every gallery image exactly once']);
      }
      for (const [i, fileId] of fileIds.entries()) {
        await tx
          .update(providerGallery)
          .set({ sortOrder: i })
          .where(and(eq(providerGallery.providerId, p.id), eq(providerGallery.fileId, fileId)));
      }
    });
    await this.changed(p.id);
    return { galleryFileIds: fileIds };
  }

  /** Ids sent by the client must belong to this provider: no editing another provider's rows by id. */
  private async assertOwnedIds(
    tx: DbOrTx,
    table: typeof providerPackages | typeof providerAddOns,
    providerId: string,
    ids: string[],
  ) {
    if (ids.length === 0) return;
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Duplicate ids');
    const rows = await tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.providerId, providerId), inArray(table.id, ids)));
    if (rows.length !== ids.length) throw new BadRequestException('Unknown id in list');
  }
}


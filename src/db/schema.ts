import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/*
 * Money is stored as integer halalas (1 SAR = 100 halalas): no floating point.
 * Rates are basis points (10% = 1000).
 * Times are timestamptz; event dates are calendar dates in Asia/Riyadh.
 */

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const tsz = (name: string) => timestamp(name, { withTimezone: true });

export const userStatus = pgEnum('user_status', ['active', 'suspended']);

/**
 * The app's service categories, managed from the dashboard. `slug` is the
 * stable key every other table refers to (never changes once created);
 * `icon` is a key from CATEGORY_ICONS that both clients map to a picture.
 * Hidden (`isActive = false`) categories disappear from the app and take no
 * new providers or services, but keep everything they already have.
 */
export const categories = pgTable(
  'categories',
  {
    slug: text().primaryKey(),
    name: text().notNull(),
    description: text().notNull().default(''),
    icon: text().notNull().default('sparkles'),
    /** Optional picture (files, purpose category_image): the app shows it instead of the icon. */
    imageFileId: uuid('image_file_id').references((): AnyPgColumn => files.id, { onDelete: 'set null' }),
    sortOrder: smallint('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('categories_name_uq').on(sql`lower(${t.name})`),
    check('categories_slug_ck', sql`${t.slug} ~ '^[a-z][a-z0-9_]{1,39}$'`),
  ],
);
/**
 * Countries the app works in, managed from the dashboard. `code` is ISO
 * 3166-1 alpha-2; `dialCode` is the calling code without "+". Only active
 * countries' numbers may receive sign-in codes, and only their cities show in
 * the app. `nationalMin/MaxLength` bound the digits after the calling code.
 */
export const countries = pgTable(
  'countries',
  {
    code: text().primaryKey(),
    name: text().notNull(),
    dialCode: text('dial_code').notNull(),
    flag: text().notNull().default(''),
    nationalMinLength: smallint('national_min_length').notNull().default(8),
    nationalMaxLength: smallint('national_max_length').notNull().default(10),
    sortOrder: smallint('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('countries_dial_code_uq').on(t.dialCode),
    uniqueIndex('countries_name_uq').on(sql`lower(${t.name})`),
    check('countries_code_ck', sql`${t.code} ~ '^[A-Z]{2}$'`),
    check('countries_dial_code_ck', sql`${t.dialCode} ~ '^[1-9][0-9]{0,3}$'`),
    check(
      'countries_national_length_ck',
      sql`${t.nationalMinLength} BETWEEN 4 AND 14 AND ${t.nationalMaxLength} BETWEEN ${t.nationalMinLength} AND 14`,
    ),
  ],
);

/**
 * Cities customers and providers pick from. `users.city` and `providers.city`
 * keep the name as text, so renaming or hiding a city never breaks old rows.
 */
export const cities = pgTable(
  'cities',
  {
    id: uuid().primaryKey().defaultRandom(),
    countryCode: text('country_code')
      .notNull()
      .references(() => countries.code, { onDelete: 'restrict', onUpdate: 'cascade' }),
    name: text().notNull(),
    region: text().notNull().default(''),
    sortOrder: smallint('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('cities_country_name_uq').on(t.countryCode, sql`lower(${t.name})`), index('cities_country_idx').on(t.countryCode, t.sortOrder)],
);

export const providerStatus = pgEnum('provider_status', ['pending', 'approved', 'rejected', 'paused']);
export const providerGender = pgEnum('provider_gender', ['men', 'women', 'both']);
export const pricingModel = pgEnum('pricing_model', ['packages', 'staff_capacity']);
export const entityType = pgEnum('entity_type', ['freelance', 'company']);
export const teamMemberStatus = pgEnum('team_member_status', ['pending_invite', 'active', 'removed']);
export const bookingStatus = pgEnum('booking_status', [
  'pending',
  'accepted',
  'rejected',
  'expired',
  'paid',
  'onTheWay',
  'arrived',
  'inProgress',
  'completed',
  'cancelled',
]);
export const paymentMethod = pgEnum('payment_method', ['apple_pay', 'mada', 'card', 'tabby']);
export const paymentStatus = pgEnum('payment_status', [
  'initiated',
  'succeeded',
  'failed',
  'refund_pending',
  'refunded',
]);
export const otpPurpose = pgEnum('otp_purpose', ['register', 'login', 'reset_password', 'auth', 'bank_change']);
export const mapsProvider = pgEnum('maps_provider', ['none', 'google', 'mapbox']);
export const messageType = pgEnum('message_type', ['text', 'system', 'voice', 'pdf', 'image', 'masked_phone']);
export const senderRole = pgEnum('sender_role', ['customer', 'provider', 'worker', 'system']);
export const filePurpose = pgEnum('file_purpose', [
  'avatar',
  'provider_cover',
  'provider_gallery',
  'provider_document',
  'chat_attachment',
  'banner',
  'category_image',
]);
export const ledgerType = pgEnum('ledger_type', ['booking_credit', 'booking_reversal', 'payout']);
export const ledgerStatus = pgEnum('ledger_status', ['pending', 'settled', 'cancelled']);
export const payoutStatus = pgEnum('payout_status', ['requested', 'paid', 'failed']);
export const notificationRole = pgEnum('notification_role', ['customer', 'provider', 'worker', 'admin']);

// ───────────────────────────── Users & auth ─────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    phone: text().notNull(), // E.164, verified by OTP at registration
    username: text().notNull(), // lowercase
    email: text(), // lowercase, unverified
    passwordHash: text('password_hash'), // null: phone/Google-only account (no password sign-in)
    name: text().notNull(),
    fullName: text('full_name'),
    city: text(),
    district: text(),
    avatarFileId: uuid('avatar_file_id'),
    /** Dashboard staff. Always paired with `adminRoleId` (check constraint): what they may do comes from the role. */
    isAdmin: boolean('is_admin').notNull().default(false),
    adminRoleId: uuid('admin_role_id').references((): AnyPgColumn => adminRoles.id, { onDelete: 'restrict' }),
    jobTitle: text('job_title'), // staff only: shown in the dashboard ("مشرف عمليات")
    staffSince: tsz('staff_since'),
    status: userStatus().notNull().default('active'),
    expiredPaymentCount: integer('expired_payment_count').notNull().default(0),
    customerPausedAt: tsz('customer_paused_at'),
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: tsz('locked_until'),
    passwordChangedAt: tsz('password_changed_at'),
    profileCompletedAt: tsz('profile_completed_at'),
    lastSeenAt: tsz('last_seen_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_phone_uq').on(t.phone),
    uniqueIndex('users_username_uq').on(t.username),
    uniqueIndex('users_email_uq').on(t.email),
    index('users_admin_role_idx').on(t.adminRoleId),
    check('users_staff_role_ck', sql`${t.isAdmin} = (${t.adminRoleId} IS NOT NULL)`),
  ],
);

/**
 * Dashboard roles. `permissions` holds keys from staff/permissions.ts. The
 * single owner role (`is_owner`) implicitly has every permission, can't be
 * edited or deleted, and only an owner can grant it.
 */
export const adminRoles = pgTable(
  'admin_roles',
  {
    id: uuid().primaryKey().defaultRandom(),
    name: text().notNull(),
    description: text(),
    color: text().notNull().default('amber'),
    permissions: text().array().notNull().default(sql`'{}'::text[]`),
    isOwner: boolean('is_owner').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('admin_roles_name_uq').on(sql`lower(${t.name})`),
    uniqueIndex('admin_roles_single_owner_uq')
      .on(t.isOwner)
      .where(sql`${t.isOwner}`),
  ],
);

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text().primaryKey(), // SHA-256 of the token: the token itself is never stored
    familyId: text('family_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: tsz('created_at').notNull(),
    expiresAt: tsz('expires_at').notNull(),
    familyExpiresAt: tsz('family_expires_at').notNull(),
    usedAt: tsz('used_at'),
    claims: jsonb().$type<Record<string, unknown>>(),
  },
  (t) => [index('refresh_tokens_user_idx').on(t.userId), index('refresh_tokens_family_idx').on(t.familyId)],
);

export const revokedTokenFamilies = pgTable('revoked_token_families', {
  familyId: text('family_id').primaryKey(),
  revokedAt: createdAt(),
});

/** A verified external identity (Google) linked to an account. Matched on the provider's subject id, never on email. */
export const oauthIdentities = pgTable(
  'oauth_identities',
  {
    provider: text().notNull(), // 'google'
    subject: text().notNull(), // the provider's stable user id ('sub')
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: text(),
    createdAt: createdAt(),
    lastUsedAt: tsz('last_used_at'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), uniqueIndex('oauth_user_provider_uq').on(t.userId, t.provider)],
);

/**
 * A verified Google sign-in waiting for a verified phone (new accounts must
 * prove a phone too). Single use, 15 minutes; only its hash is stored.
 */
export const oauthPending = pgTable('oauth_pending', {
  tokenHash: text('token_hash').primaryKey(),
  provider: text().notNull(),
  subject: text().notNull(),
  email: text(),
  name: text(),
  expiresAt: tsz('expires_at').notNull(),
  usedAt: tsz('used_at'),
  createdAt: createdAt(),
});

export const otpCodes = pgTable(
  'otp_codes',
  {
    id: uuid().primaryKey().defaultRandom(),
    phone: text().notNull(),
    purpose: otpPurpose().notNull(),
    codeHash: text('code_hash').notNull(), // HMAC-SHA256(pepper, phone|purpose|code)
    delivered: boolean().notNull(), // false: an indistinguishable decoy (unknown/ineligible phone)
    attempts: smallint().notNull().default(0),
    expiresAt: tsz('expires_at').notNull(),
    consumedAt: tsz('consumed_at'),
    ticketHash: text('ticket_hash'), // one-time verification ticket issued after a correct code
    ticketExpiresAt: tsz('ticket_expires_at'),
    ticketUsedAt: tsz('ticket_used_at'),
    requestIp: text('request_ip'),
    createdAt: createdAt(),
  },
  (t) => [
    index('otp_phone_purpose_idx').on(t.phone, t.purpose, t.createdAt),
    uniqueIndex('otp_ticket_uq').on(t.ticketHash),
  ],
);

// ───────────────────────────── Files ─────────────────────────────

export const files = pgTable(
  'files',
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: filePurpose().notNull(),
    bookingId: uuid('booking_id'),
    storageKey: text('storage_key').notNull(), // random name on disk, never user-controlled
    mimeType: text('mime_type').notNull(), // detected from content, not from the client
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('files_storage_key_uq').on(t.storageKey), index('files_owner_idx').on(t.ownerUserId)],
);

// ───────────────────────────── Providers ─────────────────────────────

export const providers = pgTable(
  'providers',
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: providerStatus().notNull().default('pending'),
    /** categories.slug */
    category: text()
      .notNull()
      .references((): AnyPgColumn => categories.slug, { onDelete: 'restrict', onUpdate: 'cascade' }),
    gender: providerGender().notNull().default('both'),
    subCategories: text('sub_categories').array().notNull().default(sql`'{}'::text[]`),
    displayName: text('display_name').notNull(),
    entityType: entityType('entity_type').notNull(),
    legalNameEnc: text('legal_name_enc').notNull(),
    nationalIdEnc: text('national_id_enc').notNull(),
    nationalIdLast4: text('national_id_last4').notNull(),
    city: text().notNull(),
    bio: text().notNull().default(''),
    coverFileId: uuid('cover_file_id'),
    pricingModel: pricingModel('pricing_model').notNull(),
    qahwajiCapacity: integer('qahwaji_capacity').notNull().default(0),
    qahwajiUnitPrice: integer('qahwaji_unit_price').notNull().default(0),
    sabbabCapacity: integer('sabbab_capacity').notNull().default(0),
    sabbabUnitPrice: integer('sabbab_unit_price').notNull().default(0),
    bankName: text('bank_name').notNull(),
    accountHolderName: text('account_holder_name').notNull(),
    ibanEnc: text('iban_enc').notNull(),
    ibanLast4: text('iban_last4').notNull(),
    ratingSum: integer('rating_sum').notNull().default(0),
    ratingCount: integer('rating_count').notNull().default(0),
    availableBalance: integer('available_balance').notNull().default(0),
    pendingBalance: integer('pending_balance').notNull().default(0),
    reviewNote: text('review_note'),
    approvedAt: tsz('approved_at'),
    pausedAt: tsz('paused_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('providers_owner_uq').on(t.ownerUserId),
    index('providers_listing_idx').on(t.status, t.category, t.city),
    check('providers_balances_nonneg', sql`${t.availableBalance} >= 0 AND ${t.pendingBalance} >= 0`),
  ],
);

export const providerPackages = pgTable(
  'provider_packages',
  {
    id: uuid().primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    hours: smallint().notNull(),
    price: integer().notNull(),
    description: text().notNull().default(''),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    index('packages_provider_idx').on(t.providerId),
    check('packages_price_pos', sql`${t.price} > 0 AND ${t.hours} > 0`),
  ],
);

export const providerAddOns = pgTable(
  'provider_add_ons',
  {
    id: uuid().primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    quantityLabel: text('quantity_label').notNull().default(''),
    price: integer().notNull(),
    hiddenFromCustomer: boolean('hidden_from_customer').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('addons_provider_idx').on(t.providerId), check('addons_price_nonneg', sql`${t.price} >= 0`)],
);

export const providerGallery = pgTable(
  'provider_gallery',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    sortOrder: smallint('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.fileId] })],
);

export const providerDocuments = pgTable(
  'provider_documents',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    kind: text().notNull(), // 'freelance_certificate' | 'tax_certificate' | 'commercial_register'
  },
  (t) => [primaryKey({ columns: [t.providerId, t.kind] })],
);

export const providerSchedule = pgTable(
  'provider_schedule',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    dayOfWeek: smallint('day_of_week').notNull(), // 0 = Sunday
    enabled: boolean().notNull(),
    fromTime: text('from_time').notNull(), // HH:MM
    toTime: text('to_time').notNull(),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.dayOfWeek] })],
);

export const providerBusyDates = pgTable(
  'provider_busy_dates',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    date: date({ mode: 'string' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.date] })],
);

export const teamMembers = pgTable(
  'team_members',
  {
    id: uuid().primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    phone: text().notNull(),
    name: text().notNull(),
    roleTitle: text('role_title').notNull(),
    status: teamMemberStatus().notNull().default('pending_invite'),
    canViewScheduleAndLocation: boolean('can_view_schedule_and_location').notNull().default(true),
    canUpdateStatus: boolean('can_update_status').notNull().default(true),
    canMessageCustomer: boolean('can_message_customer').notNull().default(false),
    canViewFinancials: boolean('can_view_financials').notNull().default(false),
    invitedAt: createdAt(),
    acceptedAt: tsz('accepted_at'),
  },
  (t) => [
    uniqueIndex('team_provider_phone_uq').on(t.providerId, t.phone),
    index('team_user_idx').on(t.userId),
    index('team_phone_idx').on(t.phone),
  ],
);

// ───────────────────────────── Bookings ─────────────────────────────

export interface BookingAddOnSnapshot {
  id: string;
  name: string;
  price: number;
}

export const bookings = pgTable(
  'bookings',
  {
    id: uuid().primaryKey().defaultRandom(),
    code: text().notNull(), // human reference, e.g. DY-482139
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'restrict' }),
    status: bookingStatus().notNull().default('pending'),
    idempotencyKey: text('idempotency_key'),

    eventDate: date('event_date', { mode: 'string' }).notNull(),
    startTime: text('start_time').notNull(),
    durationHours: smallint('duration_hours').notNull(),
    venueName: text('venue_name').notNull(),
    districtName: text('district_name').notNull(),
    // Optional pin the customer dropped on the venue (WGS84 degrees); both or neither.
    venueLat: doublePrecision('venue_lat'),
    venueLng: doublePrecision('venue_lng'),
    notes: text().notNull().default(''),
    guestCount: integer('guest_count'),
    gender: providerGender(),
    qahwajiCount: smallint('qahwaji_count').notNull().default(0),
    sabbabCount: smallint('sabbab_count').notNull().default(0),
    packageId: uuid('package_id'),
    packageName: text('package_name'),
    addOns: jsonb('add_ons').$type<BookingAddOnSnapshot[]>().notNull().default([]),

    discountCode: text('discount_code'),
    discountAmount: integer('discount_amount').notNull().default(0),
    subtotal: integer().notNull(),
    serviceFee: integer('service_fee').notNull(),
    vatAmount: integer('vat_amount').notNull(),
    totalAmount: integer('total_amount').notNull(),
    platformCommission: integer('platform_commission').notNull(),
    providerNetPayout: integer('provider_net_payout').notNull(),
    paymentMethod: paymentMethod('payment_method'),

    rejectionReason: text('rejection_reason'),
    cancellationReason: text('cancellation_reason'),
    cancelledBy: text('cancelled_by'),
    responseDeadline: tsz('response_deadline').notNull(),
    paymentDeadline: tsz('payment_deadline'),
    acceptedAt: tsz('accepted_at'),
    rejectedAt: tsz('rejected_at'),
    paidAt: tsz('paid_at'),
    onTheWayAt: tsz('on_the_way_at'),
    arrivedAt: tsz('arrived_at'),
    startedAt: tsz('started_at'),
    completedAt: tsz('completed_at'),
    cancelledAt: tsz('cancelled_at'),
    expiredAt: tsz('expired_at'),
    settledAt: tsz('settled_at'),
    rated: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('bookings_code_uq').on(t.code),
    uniqueIndex('bookings_idem_uq').on(t.customerId, t.idempotencyKey),
    index('bookings_customer_idx').on(t.customerId, t.createdAt),
    index('bookings_provider_idx').on(t.providerId, t.status, t.eventDate),
    index('bookings_deadlines_idx').on(t.status, t.responseDeadline),
    // A provider can hold only one confirmed booking per day: two accepts racing for the same day can't both win.
    uniqueIndex('bookings_provider_day_confirmed_uq')
      .on(t.providerId, t.eventDate)
      .where(sql`status IN ('accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed')`),
    check(
      'bookings_amounts_valid',
      sql`${t.subtotal} >= 0 AND ${t.totalAmount} >= 0 AND ${t.discountAmount} >= 0 AND ${t.providerNetPayout} >= 0`,
    ),
  ],
);

export const bookingAssignments = pgTable(
  'booking_assignments',
  {
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    teamMemberId: uuid('team_member_id')
      .notNull()
      .references(() => teamMembers.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.bookingId, t.teamMemberId] }), index('assign_member_idx').on(t.teamMemberId)],
);

export const reviews = pgTable(
  'reviews',
  {
    id: uuid().primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    rating: smallint().notNull(),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    comment: text().notNull().default(''),
    anonymous: boolean().notNull().default(false),
    // Moderation: a hidden review is not shown to customers and is not counted in the provider's rating.
    hiddenAt: tsz('hidden_at'),
    hiddenBy: uuid('hidden_by'),
    hiddenReason: text('hidden_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('reviews_booking_uq').on(t.bookingId), // one review per booking
    index('reviews_provider_idx').on(t.providerId, t.createdAt),
    check('reviews_rating_range', sql`${t.rating} BETWEEN 1 AND 5`),
  ],
);

export const favorites = pgTable(
  'favorites',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.providerId] })],
);

// ───────────────────────────── Discounts ─────────────────────────────

export const discountKind = pgEnum('discount_kind', ['fixed', 'percent']);
/** public: anyone holding the code. private: only customers it was granted to (coupon_grants). */
export const discountAudience = pgEnum('discount_audience', ['public', 'private']);

export const discountCodes = pgTable(
  'discount_codes',
  {
    code: text().primaryKey(), // uppercase
    title: text(), // shown to customers in the app ("خصم العيد")
    description: text(),
    kind: discountKind().notNull().default('fixed'),
    amount: integer().notNull().default(0), // fixed: halalas off
    percentBps: integer('percent_bps'), // percent: share of the subtotal off, in basis points
    maxDiscount: integer('max_discount'), // percent: cap in halalas (null = no cap)
    audience: discountAudience().notNull().default('public'),
    showInWallet: boolean('show_in_wallet').notNull().default(false), // public codes listed in every customer's wallet
    firstBookingOnly: boolean('first_booking_only').notNull().default(false),
    /** categories.slug values (an array can't carry an FK: the coupons service checks them). null = every category. */
    categories: text().array(),
    maxUses: integer('max_uses').notNull(),
    perUserLimit: integer('per_user_limit').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    minSubtotal: integer('min_subtotal').notNull().default(0),
    validFrom: tsz('valid_from'),
    validTo: tsz('valid_to'),
    isActive: boolean('is_active').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'discount_value_valid',
      sql`(${t.kind} = 'fixed' AND ${t.amount} > 0) OR (${t.kind} = 'percent' AND ${t.percentBps} BETWEEN 1 AND 10000)`,
    ),
    check('discount_max_discount_pos', sql`${t.maxDiscount} IS NULL OR ${t.maxDiscount} > 0`),
    check('discount_per_user_limit', sql`${t.perUserLimit} >= 1`),
    check('discount_usage_bounds', sql`${t.usedCount} >= 0 AND ${t.usedCount} <= ${t.maxUses}`),
  ],
);

export const discountRedemptions = pgTable(
  'discount_redemptions',
  {
    code: text()
      .notNull()
      .references(() => discountCodes.code, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bookingId: uuid('booking_id')
      .primaryKey()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  // One redemption per booking; how many per customer is the code's per_user_limit
  // (counted under the customer's booking lock). A released reservation frees its use again.
  (t) => [index('redemption_code_user_idx').on(t.code, t.userId)],
);

/** A private coupon handed to a customer by an admin (or a public one pinned to their wallet). */
export const couponGrants = pgTable(
  'coupon_grants',
  {
    code: text()
      .notNull()
      .references(() => discountCodes.code, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    note: text(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.code, t.userId] }), index('coupon_grants_user_idx').on(t.userId)],
);

// ───────────────────────────── Payments & money ─────────────────────────────

export const payments = pgTable(
  'payments',
  {
    id: uuid().primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    amount: integer().notNull(),
    currency: text().notNull().default('SAR'),
    method: paymentMethod().notNull(),
    status: paymentStatus().notNull().default('initiated'),
    gatewayRef: text('gateway_ref').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('payments_gateway_ref_uq').on(t.gatewayRef),
    uniqueIndex('payments_idem_uq').on(t.customerId, t.idempotencyKey),
    // Only one successful payment per booking: a double charge can't be recorded twice.
    uniqueIndex('payments_one_success_uq')
      .on(t.bookingId)
      .where(sql`status IN ('succeeded', 'refund_pending', 'refunded')`),
    check('payments_amount_pos', sql`${t.amount} > 0`),
  ],
);

export const webhookEvents = pgTable('webhook_events', {
  id: text().primaryKey(), // the gateway's event id: a replayed event is a duplicate key
  receivedAt: createdAt(),
});

export const providerLedger = pgTable(
  'provider_ledger',
  {
    id: uuid().primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
    payoutId: uuid('payout_id'),
    type: ledgerType().notNull(),
    amount: integer().notNull(), // signed halalas
    status: ledgerStatus().notNull(),
    description: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_provider_idx').on(t.providerId, t.createdAt),
    uniqueIndex('ledger_booking_type_uq').on(t.bookingId, t.type),
  ],
);

export const payouts = pgTable(
  'payouts',
  {
    id: uuid().primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'restrict' }),
    amount: integer().notNull(),
    status: payoutStatus().notNull().default('requested'),
    ibanLast4: text('iban_last4').notNull(),
    processedAt: tsz('processed_at'),
    createdAt: createdAt(),
  },
  (t) => [index('payouts_provider_idx').on(t.providerId, t.createdAt), check('payouts_amount_pos', sql`${t.amount} > 0`)],
);

// ───────────────────────────── Chat & notifications ─────────────────────────────

export const messages = pgTable(
  'messages',
  {
    id: uuid().primaryKey().defaultRandom(),
    seq: integer().generatedAlwaysAsIdentity(), // monotonic cursor for polling
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
    senderRole: senderRole('sender_role').notNull(),
    type: messageType().notNull(),
    body: text().notNull(),
    fileId: uuid('file_id').references(() => files.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('messages_booking_seq_idx').on(t.bookingId, t.seq)],
);

export const messageReads = pgTable(
  'message_reads',
  {
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.bookingId, t.userId] })],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: notificationRole().notNull(),
    kind: text().notNull(),
    title: text().notNull(),
    body: text().notNull(),
    bookingId: uuid('booking_id'),
    /** Set from an admin broadcast; null for event notifications. */
    broadcastId: uuid('broadcast_id'),
    readAt: tsz('read_at'),
    /** Push delivery outbox: null = not handed to the push service yet. */
    pushedAt: tsz('pushed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('notifications_user_idx').on(t.userId, t.createdAt),
    index('notifications_unpushed_idx')
      .on(t.createdAt)
      .where(sql`${t.pushedAt} IS NULL`),
    index('notifications_broadcast_idx').on(t.broadcastId),
  ],
);

/** Expo push tokens, one row per device. A token moves to whoever signs in on that device last. */
export const pushTokens = pgTable(
  'push_tokens',
  {
    token: text().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    platform: text().notNull(), // ios | android
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('push_tokens_user_idx').on(t.userId)],
);

/** Notifications the admin sent from the dashboard to whole audiences. */
export const notificationBroadcasts = pgTable('notification_broadcasts', {
  id: uuid().primaryKey().defaultRandom(),
  sentByUserId: uuid('sent_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  audiences: notificationRole().array().notNull(),
  title: text().notNull(),
  body: text().notNull(),
  recipients: integer().notNull().default(0),
  createdAt: createdAt(),
});

// ───────────────────────────── Support (help desk) ─────────────────────────────

export const supportStatus = pgEnum('support_status', ['open', 'answered', 'closed']);
export const supportCategory = pgEnum('support_category', ['booking', 'payment', 'account', 'provider', 'technical', 'other']);
export const supportRole = pgEnum('support_role', ['customer', 'provider', 'worker']);
export const supportSenderKind = pgEnum('support_sender_kind', ['user', 'staff', 'system']);

/**
 * A conversation between one app user and the support team. `open` = waiting
 * for support, `answered` = support replied and waits for the user, `closed`.
 * The last seq written by each side is kept on the ticket, so unread state is
 * a column comparison (no subquery per row in the inbox).
 */
export const supportTickets = pgTable(
  'support_tickets',
  {
    id: uuid().primaryKey().defaultRandom(),
    /** Human reference shown as #1042. */
    number: integer().generatedAlwaysAsIdentity({ startWith: 1001 }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: supportRole().notNull(),
    subject: text().notNull(),
    category: supportCategory().notNull(),
    bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
    status: supportStatus().notNull().default('open'),
    assignedToUserId: uuid('assigned_to_user_id').references(() => users.id, { onDelete: 'set null' }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
    lastMessagePreview: text('last_message_preview').notNull().default(''),
    lastUserSeq: integer('last_user_seq').notNull().default(0),
    lastStaffSeq: integer('last_staff_seq').notNull().default(0),
    userLastReadSeq: integer('user_last_read_seq').notNull().default(0),
    staffLastReadSeq: integer('staff_last_read_seq').notNull().default(0),
    closedAt: tsz('closed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('support_tickets_number_uq').on(t.number),
    index('support_tickets_user_idx').on(t.userId, t.lastMessageAt),
    index('support_tickets_status_idx').on(t.status, t.lastMessageAt),
    index('support_tickets_assignee_idx').on(t.assignedToUserId, t.status),
  ],
);

export const supportMessages = pgTable(
  'support_messages',
  {
    id: uuid().primaryKey().defaultRandom(),
    seq: integer().generatedAlwaysAsIdentity(),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => supportTickets.id, { onDelete: 'cascade' }),
    senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
    senderKind: supportSenderKind('sender_kind').notNull(),
    body: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('support_messages_ticket_seq_idx').on(t.ticketId, t.seq)],
);

// ───────────────────────────── Platform ─────────────────────────────

export const platformConfig = pgTable(
  'platform_config',
  {
    id: smallint().primaryKey().default(1),
    providerResponseMinutes: smallint('provider_response_minutes').notNull().default(5),
    customerPaymentMinutes: smallint('customer_payment_minutes').notNull().default(7),
    maxCustomerExpiredPayments: smallint('max_customer_expired_payments').notNull().default(3),
    maxProviderRejections30Days: smallint('max_provider_rejections_30_days').notNull().default(2),
    commissionRateBps: integer('commission_rate_bps').notNull().default(1000),
    serviceFee: integer('service_fee').notNull().default(9000),
    vatRateBps: integer('vat_rate_bps').notNull().default(1500),
    updatedAt: updatedAt(),
  },
  (t) => [check('platform_config_singleton', sql`${t.id} = 1`)],
);

export interface GoogleAuthSettings {
  enabled?: boolean;
  webClientId?: string;
  androidClientId?: string;
  iosClientId?: string;
}
export interface MapsPublicSettings {
  google?: { browserKey?: string; androidKey?: string; iosKey?: string; mapId?: string };
  mapbox?: { publicToken?: string; styleUrl?: string };
}
export interface MapsSecretSettings {
  googleServerKey?: string;
  mapboxServerToken?: string;
}

/**
 * Third-party keys the owner manages from the dashboard. Public identifiers
 * (OAuth client ids, browser/mobile map keys) are plain JSON; server secrets
 * are one AES-256-GCM blob that never leaves the server.
 */
export const integrationSettings = pgTable(
  'integration_settings',
  {
    id: smallint().primaryKey().default(1),
    googleAuth: jsonb('google_auth').$type<GoogleAuthSettings>().notNull().default({}),
    mapsProvider: mapsProvider('maps_provider').notNull().default('none'),
    mapsPublic: jsonb('maps_public').$type<MapsPublicSettings>().notNull().default({}),
    mapsSecretsEnc: text('maps_secrets_enc'),
    updatedAt: updatedAt(),
  },
  (t) => [check('integration_settings_singleton', sql`${t.id} = 1`)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid().primaryKey().defaultRandom(),
    actorUserId: uuid('actor_user_id'),
    action: text().notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ip: text(),
    createdAt: createdAt(),
  },
  (t) => [index('audit_created_idx').on(t.createdAt), index('audit_entity_idx').on(t.entityType, t.entityId)],
);

// ───────────────────────────── Services catalog (owner: gazal-3c) ─────────────────────────────

/**
 * Services the platform offers inside a category (e.g. "تصوير زفاف" under photographers),
 * managed from the dashboard and assigned to providers (many-to-many).
 * `category` is the category slug (FK to categories.slug). A service can move to
 * another category (ServiceCatalogService.move).
 * Archived (`isActive = false`) services keep their assignments but can't get new ones.
 */
export const services = pgTable(
  'services',
  {
    id: uuid().primaryKey().defaultRandom(),
    category: text()
      .notNull()
      .references((): AnyPgColumn => categories.slug, { onDelete: 'restrict', onUpdate: 'cascade' }),
    name: text().notNull(),
    description: text().notNull().default(''),
    isActive: boolean('is_active').notNull().default(true),
    sortOrder: smallint('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('services_category_name_uq').on(t.category, t.name), index('services_category_idx').on(t.category, t.sortOrder)],
);

export const providerServices = pgTable(
  'provider_services',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    assignedBy: uuid('assigned_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.serviceId] }), index('provider_services_service_idx').on(t.serviceId)],
);

// ───────────────────────────── Banners (owner: gazal-83) ─────────────────────────────

export const bannerPlacement = pgEnum('banner_placement', ['home_hero', 'home_secondary', 'category_top']);
export const bannerTarget = pgEnum('banner_target', ['none', 'provider', 'category', 'service', 'url']);

/**
 * Promotional banners shown in the app, managed from the dashboard.
 * Visible when `isActive` and now is inside [startsAt, endsAt) (null = open-ended).
 * `targetId` is a provider/service uuid or a category slug, by `targetType`;
 * `targetUrl` is https only. `category` limits a `category_top` banner to one
 * category (null = every category). Counters are approximate statistics.
 */
export const banners = pgTable(
  'banners',
  {
    id: uuid().primaryKey().defaultRandom(),
    title: text().notNull(),
    subtitle: text().notNull().default(''),
    imageFileId: uuid('image_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'restrict' }),
    placement: bannerPlacement().notNull().default('home_hero'),
    category: text().references((): AnyPgColumn => categories.slug, { onDelete: 'restrict', onUpdate: 'cascade' }),
    targetType: bannerTarget('target_type').notNull().default('none'),
    targetId: text('target_id'),
    targetUrl: text('target_url'),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    isActive: boolean('is_active').notNull().default(true),
    sortOrder: smallint('sort_order').notNull().default(0),
    impressions: integer().notNull().default(0),
    clicks: integer().notNull().default(0),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('banners_placement_idx').on(t.placement, t.isActive, t.sortOrder),
    check('banners_window_ck', sql`${t.endsAt} IS NULL OR ${t.startsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`),
    check(
      'banners_target_ck',
      sql`(${t.targetType} = 'none' AND ${t.targetId} IS NULL AND ${t.targetUrl} IS NULL) OR (${t.targetType} = 'url' AND ${t.targetId} IS NULL AND ${t.targetUrl} ~ '^https://') OR (${t.targetType} IN ('provider', 'category', 'service') AND ${t.targetId} IS NOT NULL AND ${t.targetUrl} IS NULL)`,
    ),
    check('banners_counters_ck', sql`${t.impressions} >= 0 AND ${t.clicks} >= 0`),
  ],
);

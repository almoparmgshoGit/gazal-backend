# Admin: provider management (contract)

Owner: gazal-3c. Extends the read endpoints in `API-PROVIDERS-BOOKINGS.md`
(`GET /admin/providers`, `GET /admin/providers/:id`, approve/reject/pause/unpause).
All paths are under `/api/v1/admin/providers/:id/…`. `:id` is the provider id (UUID;
anything else = 404). Unknown provider = 404. Every route: `@Can(RolesPolicy, 'admin')`
+ `@Requires(<key>)`. Bodies are Zod `strictObject` (unknown keys = 400). Money in SAR.

## Rules for every write
- `reason` (3–300 chars, cleaned text) is **required** on every write: it goes to the audit log.
- Audit: `admin.provider_<action>` with `entityType: 'provider'`, `entityId`, metadata = changed
  **field names** + reason (never values of bank/identity fields).
- The provider owner gets an in-app notification (`role: 'provider'`) for profile, pricing,
  schedule and team changes (`NotificationsService.notify(..., tx)`).
- Business rules are the provider-side ones: writes call `ProvidersService` methods with the
  provider's `ownerUserId` (same validation: ids must belong to the provider, soft-deactivate,
  packages need `pricingModel = packages`, capacity > 0 needs a price, …). No duplicated logic.
- Out of scope on purpose: editing bank/IBAN or identity (insider payout redirection),
  manual balance adjustments, inviting team members, uploading files for the provider.

## Reads

| Method | Path | Permission | Response |
|---|---|---|---|
| GET | `bookings?status=&page=&limit=` | `providers.view` | `{ page, total, items: AdminProviderBooking[] }` |
| GET | `finance` | `finance.view` | `{ availableBalance, pendingBalance, ledger: LedgerEntry[] (latest 50), payouts: Payout[] (latest 20) }` |
| GET | `reviews?page=&limit=` | `reviews.view` | `{ page, total, items: AdminProviderReview[] }` (hide/unhide: existing `POST /admin/reviews/:id/hide|unhide`) |
| GET | `activity?page=&limit=` | `audit.view` | `{ page, total, items: ActivityEntry[] }` — audit log rows for this provider, newest first |
| GET | `notes` | `providers.view` | `{ items: Note[] }` (latest 100) |
| GET | `calendar?month=YYYY-MM` | `providers.view` | `{ month, busyDates: string[], bookings: { id, code, date, status, startTime }[] }` |

```ts
type AdminProviderBooking = { id: string; code: string; status: BookingStatus; eventDate: string; startTime: string;
  customerName: string /* first name */; totalAmount: number; providerNetPayout: number; createdAt: string };
type LedgerEntry = { id: string; type: 'booking_credit' | 'booking_reversal' | 'payout'; amount: number;
  status: 'pending' | 'settled' | 'cancelled'; description: string; bookingId: string | null; payoutId: string | null; createdAt: string };
type Payout = { id: string; amount: number; status: 'requested' | 'paid' | 'failed'; ibanLast4: string; createdAt: string; processedAt: string | null };
type AdminProviderReview = { id: string; rating: number; tags: string[]; comment: string; anonymous: boolean;
  authorName: string /* real first name, admins only */; bookingCode: string; hidden: boolean; hiddenReason: string | null; createdAt: string };
type ActivityEntry = { id: string; action: string; actorName: string | null; metadata: Record<string, unknown>; createdAt: string };
type Note = { id: string; text: string; authorName: string | null; createdAt: string };
```

Notes are stored as audit-log rows (`action: 'admin.provider_note'`, `metadata.text`): no schema change.

## Writes (204 No Content unless stated)

| Method | Path | Permission | Body (+ `reason` always) |
|---|---|---|---|
| PATCH | `profile` | `providers.manage` | any of `{ displayName, bio, city, gender, subCategories, category }` (category via `categorySchema` from providers.schemas) |
| PUT | `packages` | `providers.manage` | `{ packages: PackageInput[] }` (provider-side `packagesSchema`) |
| PUT | `add-ons` | `providers.manage` | `{ addOns: AddOnInput[] }` (provider-side `addOnsSchema`) |
| PUT | `staff-pricing` | `providers.manage` | provider-side `staffPricingSchema` |
| PUT | `schedule` | `providers.manage` | `{ days: 7 × { dayOfWeek, enabled, fromTime, toTime } }` |
| POST | `busy-dates` | `providers.manage` | `{ date: 'YYYY-MM-DD' }` |
| DELETE | `busy-dates/:date` | `providers.manage` | body `{ reason }` |
| POST | `notes` | `providers.manage` | `{ text: 1–1000 chars }` (no `reason`) → 201 `Note` |
| PATCH | `team/:memberId/permissions` | `providers.manage` | any of the 4 permission booleans → `TeamService.updatePermissionsForProvider(providerId, memberId, input)` |
| POST | `team/:memberId/remove` | `providers.manage` | `{}` → `TeamService.removeForProvider(providerId, memberId)` (drops open-booking assignments) |

Team routes: TeamService (owned by gazal-c7) exports the provider-scoped methods above; the body
is validated with the provider-side `permissionsSchema` (+ `reason`). Removed members, or members of
another provider, are 404. Phones shown in admin team views are masked.

Errors: 400 validation (`message: string[]`), 403 permission, 404 provider/member not found,
409 state conflict (e.g. packages on a staff-pricing provider), 429 throttled (writes: 30/min per admin).

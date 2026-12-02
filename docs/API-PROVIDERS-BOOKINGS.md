# Gazal API: providers, catalog, bookings, payments, files, admin operations

Derived from the code in `backend/src` (providers, catalog, bookings, payments, files, admin). Where this file and the code disagree, the code is right; please report the mismatch.

## Conventions

- **Base URL**: `/api/v1` (for example `GET /api/v1/providers`). Health checks (`/health`, `/ready`) have no prefix.
- **Auth**: `Authorization: Bearer <accessToken>`.
  - **Public**: no token needed.
  - **User**: any signed-in account (customer, provider owner or worker; the role is resolved per record in the service).
  - **Admin(perm)**: a dashboard staff account whose role grants `perm`. Admin routes check `isAdmin` and the permission. The owner role has every permission.
- **Money**: every amount in requests and responses is **SAR** (a number with at most 2 decimals, e.g. `1483.5`). The database stores integer halalas. Clients never send prices, totals, fees, statuses or balances.
- **Dates**: `YYYY-MM-DD` is a calendar date in Asia/Riyadh. `HH:MM` is 24-hour. Timestamps are ISO-8601 UTC strings.
- **Validation**: every body and query is strict, so unknown keys cause a 400. Free text is NFC-normalised, and control and bidi characters are stripped.
- **Ids**: a path id that is not a UUID answers **404**, never 400.
- **Other people's records answer 404**, never 403, so ids can't be probed.
- **Pagination**: `?page=1..100&limit=1..50` (default `page=1`, `limit=20`). Lists answer `{ page, items, ... }`. Admin lists also return `limit` and `total`.

### Error body

```json
{ "statusCode": 409, "code": "provider_paused", "message": "Provider profile is paused", "requestId": "…" }
```

- `message` is a string, or an array of `"field: problem"` strings for validation errors.
- `code` appears only for machine-readable cases:
  - `customer_paused`
  - `provider_pending`, `provider_rejected`, `provider_paused`, `provider_approved`
- Status codes:

| Code | Meaning |
|---|---|
| 400 | Validation or business-rule error |
| 401 | No token, or an invalid one |
| 403 | Role or policy denied (also `customer_paused` and `provider_*`) |
| 404 | Not found, or not yours |
| 409 | State conflict (wrong status, already done, date taken) |
| 413 | Too large |
| 415 | File type not allowed |
| 429 | Rate limited (default 120 requests per minute; some routes are tighter, see below) |
| 503 | Database busy (`Retry-After: 2`) |

### Enums

- **category**: `photographers | qahwajis_men | qahwajis_women | party_shops | corners`. This is a fixed list; categories can't be created through the API.
- **provider status**: `pending | approved | rejected | paused`
- **pricingModel**: `packages | staff_capacity`
- **booking status**: `pending → accepted → paid → onTheWay → arrived → inProgress → completed`. Terminal states: `rejected | expired | cancelled`.
- **payment method**: `apple_pay | mada | card | tabby`
- **payment status**: `initiated | succeeded | failed | refund_pending | refunded`
- **team member status**: `pending_invite | active | removed`
- **ledger type**: `booking_credit | booking_reversal | payout`. **Ledger status**: `pending | settled | cancelled`.
- **payout status**: `requested | paid | failed`
- **file purpose**: `avatar | provider_cover | provider_gallery | provider_document | chat_attachment`
- **document kind**: `freelance_certificate | tax_certificate | commercial_register`

---

## 1. Files

### POST /files — User · 20/min

Multipart form fields:

- `file`: required, max 10 MB.
- `purpose`: required, one of the file purposes.
- `bookingId`: uuid; only for `chat_attachment`, where it is required.

The type is detected from the file's content:

| Purpose | Allowed | Max size | Public |
|---|---|---|---|
| `avatar`, `provider_cover`, `provider_gallery` | images (jpeg, png, webp) | 5 MB | yes |
| `provider_document` | pdf or image | 10 MB | no |
| `chat_attachment` | pdf, image or audio | 10 MB | no |

Response `201`:

```json
{ "id": "uuid", "mimeType": "image/jpeg", "sizeBytes": 183422, "purpose": "provider_cover" }
```

Errors:

- 400 `file: is required`, `bookingId: …`
- 404 when the chat booking isn't yours
- 413, 415
- 429 after 200 uploads per day

**Upload, then link.** Upload first, then pass the returned `id` to the linking endpoint:

- Cover: `PATCH /provider/profile {coverFileId}` with purpose `provider_cover`.
- Gallery: `POST /provider/gallery {fileId}` with purpose `provider_gallery`.
- Documents: `POST /provider/application documents[]` with purpose `provider_document`.
- Chat: `POST /bookings/:id/messages {fileId}` with purpose `chat_attachment`.

A linked file must be the caller's own and have the right purpose; otherwise the link answers 400 `fileId: unknown file`.

### GET /files/:id — Public (an optional token unlocks private files)

Streams the bytes.

- Public purposes are cacheable for 1 day.
- `provider_document`: readable by its owner, or by staff with `providers.view` or `applications.review`.
- `chat_attachment`: readable by the booking's customer, the provider owner, or an assigned worker **with `canMessageCustomer`**.
- Anything else answers 404.

---

## 2. Catalog (public browsing)

Only **approved** providers are visible. Every other status answers 404.

### GET /categories — Public

```json
[{ "slug": "photographers", "name": "المصورين" }, { "slug": "qahwajis_men", "name": "القهوجيين" }, …]
```

### GET /providers — Public

Query parameters (plus `page`, `limit`):

- `category`: a category slug
- `gender`: `men|women`; providers marked `both` also match
- `city`: exact match
- `q`: matches the display name or bio
- `minRating`: 0–5
- `maxPrice`: SAR, compared to `startingPrice`
- `sort`: `rating` (default), `price_asc`, `price_desc` or `newest`

```json
{
  "page": 1,
  "items": [{
    "id": "uuid", "displayName": "عدسة فهد", "category": "photographers", "gender": "both", "city": "الرياض",
    "coverFileId": "uuid|null", "pricingModel": "packages",
    "rating": 4.8, "reviewsCount": 120, "startingPrice": 900
  }]
}
```

- `rating` is `null` when the provider has no reviews.
- `startingPrice` is the cheapest active package, or the cheapest staff unit price. It is `null` when nothing is priced.

### GET /providers/:id — Public

```json
{
  "id": "uuid", "displayName": "…", "category": "qahwajis_men", "gender": "men", "subCategories": ["…"],
  "city": "الرياض", "bio": "…", "coverFileId": "uuid|null", "galleryFileIds": ["uuid"],
  "verified": true, "rating": 4.9, "reviewsCount": 87, "completedBookings": 140,
  "pricingModel": "staff_capacity",
  "packages": [{ "id": "uuid", "name": "باقة ذهبية", "hours": 4, "price": 900, "description": "…" }],
  "staffConfig": { "qahwajiCapacity": 6, "qahwajiUnitPrice": 250, "sabbabCapacity": 10, "sabbabUnitPrice": 150 },
  "addOns": [{ "id": "uuid", "name": "بخور", "quantityLabel": "علبة", "price": 50 }]
}
```

- `packages` is always `[]` for `staff_capacity` providers.
- `staffConfig` is `null` for `packages` providers.
- `addOns` never includes hidden or inactive add-ons.
- `galleryFileIds` is in the provider's chosen order.
- No legal, bank or owner data is ever returned.

### GET /providers/:id/availability — Public

```json
{
  "from": "2026-12-01", "to": "2027-03-01",
  "unavailableDates": ["2026-12-05", "2026-12-12"],
  "weeklySchedule": [{ "dayOfWeek": 0, "enabled": true, "fromTime": "16:00", "toTime": "23:00" }]
}
```

- `unavailableDates` combines busy days and days that already have a confirmed booking (accepted through completed), for the next 90 days.
- `weeklySchedule`: `dayOfWeek` 0 is Sunday. A request must start on an `enabled` day, with `fromTime ≤ startTime < toTime`.
- An empty `weeklySchedule` means the provider set no hours, and any time is accepted.

### GET /providers/:id/reviews — Public

Paginated. Hidden (moderated) reviews are excluded.

```json
{
  "page": 1,
  "items": [{
    "id": "uuid", "authorName": "نورة", "authorInitial": "ن", "rating": 5,
    "tags": ["…"], "comment": "…", "eventDate": "2026-11-20", "createdAt": "…"
  }]
}
```

`authorName` is the first name only, or `"عميل جزل"` for anonymous reviews.

---

## 3. Provider self-service (`/provider/*`)

Every route is **User** and resolves the profile from the caller; there is no provider id in these paths.

- Routes answer 404 `No provider profile` when the caller has no profile.
- Status gates answer 403 with `code: provider_<status>`.

### GET /provider — User

```json
{
  "id": "uuid", "status": "approved", "reviewNote": null,
  "category": "photographers", "gender": "both", "subCategories": [], "displayName": "…", "entityType": "freelance",
  "nationalIdMasked": "•••••••4321", "city": "الرياض", "bio": "…", "coverFileId": "uuid|null",
  "pricingModel": "packages",
  "staffPricing": { "qahwajiCapacity": 0, "qahwajiUnitPrice": 0, "sabbabCapacity": 0, "sabbabUnitPrice": 0 },
  "bank": { "bankName": "الراجحي", "accountHolderName": "…", "ibanMasked": "SA•• •••• •••• 7519" },
  "rating": 4.8, "reviewsCount": 12,
  "packages": [{ "id": "uuid", "name": "…", "hours": 4, "price": 900, "description": "" }],
  "addOns": [{ "id": "uuid", "name": "…", "quantityLabel": "", "price": 50, "hiddenFromCustomer": false }],
  "schedule": [{ "dayOfWeek": 0, "enabled": true, "fromTime": "16:00", "toTime": "23:00" }],
  "galleryFileIds": ["uuid"], "documents": [{ "kind": "commercial_register", "fileId": "uuid" }],
  "rejectionsLast30Days": 1, "maxRejections30Days": 2,
  "createdAt": "…", "updatedAt": "…", "approvedAt": "…|null", "pausedAt": "…|null"
}
```

- `packages` and `addOns` list active items only. Add-ons include hidden ones, flagged by `hiddenFromCustomer`.
- `galleryFileIds` is ordered.
- A provider whose `rejectionsLast30Days` goes above `maxRejections30Days` is paused automatically.
- `reviewNote` is the admin's rejection or pause reason.
- `createdAt` is when the application was first submitted; `updatedAt` is the last change.

### POST /provider/application — User · 5/min

Submits a new application, or resubmits after a rejection. The status always becomes `pending`.

Body:

```json
{
  "category": "qahwajis_men", "gender": "men",
  "entityType": "freelance",
  "legalName": "3–120 chars", "nationalId": "10 digits starting 1 or 2 (Arabic digits ok)",
  "displayName": "2–60", "city": "2–60", "bio": "0–1000",
  "bankName": "2–60", "accountHolderName": "3–120", "iban": "SA + 22 digits, checksum-valid (spaces ok)",
  "pricingModel": "packages",
  "staffPricing": { "qahwajiCapacity": 0, "qahwajiUnitPrice": 0, "sabbabCapacity": 0, "sabbabUnitPrice": 0 },
  "packages": [{ "name": "2–60", "hours": 1, "price": 900, "description": "0–300" }],
  "addOns": [{ "name": "2–60", "quantityLabel": "0–40", "price": 0, "hiddenFromCustomer": false }],
  "documents": [{ "kind": "commercial_register", "fileId": "uuid" }]
}
```

Field rules:

- `gender` defaults to `both`.
- `entityType`: `freelance | company`.
- `pricingModel: "packages"` needs at least 1 package (max 10).
- `pricingModel: "staff_capacity"` needs `staffPricing`, and **`packages` must be empty**.
- `staffPricing` constraints:
  - total capacity must be above 0
  - a role with capacity above 0 needs a unit price above 0
  - `qahwajiCapacity` is 0–100, `sabbabCapacity` 0–200
  - unit prices are at most 20,000 SAR
- Package `hours` is 1–24, and `price` is above 0 and at most 100,000.
- Add-ons: up to 20; `price` is 0–50,000.
- Documents: up to 3, each the caller's own `provider_document` upload.

Response `201`: `{ "id": "uuid", "status": "pending" }`.

Errors:

- 400 for validation, or an unknown document file
- 409 `Provider profile already approved; edit it instead` (for approved or paused providers)

### PATCH /provider/profile — User (pending, approved or paused)

Body: a partial update with at least 1 key:

```json
{ "displayName": "…", "bio": "…", "city": "…", "gender": "men|women|both", "subCategories": ["2–40", "… max 10"], "coverFileId": "uuid|null" }
```

- **`category`, `pricingModel`, `status` and every other field are rejected (400).** The category can't be changed.
- `coverFileId` must be the caller's own `provider_cover` upload.

Response: the same body as `GET /provider`.

Changing where payouts go is confirmed by a one-time SMS code sent to the account's **own registered phone** (works for every account, with or without a password). Two steps: `POST /provider/bank/otp`, then `PUT /provider/bank` with the code.

### POST /provider/bank/otp — User with a provider profile · 3 per 10 min

No body. Sends a 4-digit `bank_change` code to the phone stored on the caller's account. There is no phone in the request: the number can't be chosen.

Response 200:

```json
{ "phoneMasked": "+966 55 ••• 931", "resendAfterSeconds": 60, "expiresInSeconds": 300 }
```

- The code is never in the response (no `devCode`, even in development; with the console SMS sender it is printed in the server log).
- The code is valid 5 minutes, 5 guesses, single use. It is bound to the `bank_change` purpose: sign-in codes don't work here, and this code doesn't sign in.
- Same SMS limits as sign-in codes: 60 s cooldown per phone, 5 codes/hour per phone (all purposes), 20/hour per IP.

Errors: 404 `No provider profile`; 400 `No phone number on this account`; 429 `Too many code requests, try again later` with `retryAfterSeconds`.

### PUT /provider/bank — User · 5/min

Body:

```json
{ "bankName": "…", "accountHolderName": "…", "iban": "SA…", "otpCode": "123456" }
```

Response: `{ "ibanMasked": "SA•• •••• •••• 1234" }`.

- The code is checked against the latest unused `bank_change` code of the account's phone; a wrong guess counts an attempt, a correct one is consumed by one conditional UPDATE (it can't be reused).
- Audited as `provider.bank_changed` (old and new last 4 digits); the IBAN is stored encrypted. The owner gets a notification (`kind: provider_bank_changed`) so a change they didn't make is visible.
- `currentPassword` is no longer accepted (400, unknown key).

Errors (400, never 401, so the app doesn't read them as an expired session): `Verification code is incorrect`, `Verification code expired, request a new one` (also for a used code or when none was requested), `Too many wrong attempts, request a new code`; 404 `No provider profile`.

Payout requests snapshot only `ibanLast4`. The bank name and holder shown in the admin payout list are read live from the provider, so a change made while a payout is pending shows the new name/holder next to the old last 4.

### PUT /provider/packages — User (pending, approved or paused)

Body: `{ "packages": [{ "id": "uuid?", "name", "hours", "price", "description" }] }` (max 10).

Replaces the whole list:

- An item with `id` updates that package (and reactivates it).
- An item without `id` creates a package.
- Packages missing from the list are **deactivated**, not deleted. Existing bookings keep their name and price snapshot.

Response: the same body as `GET /provider`.

Errors (400):

- `packages: at least one package is required` (packages model)
- `packages: this provider prices by staff` (staff model, non-empty list)
- `Unknown id in list` (an id that isn't yours)
- `Duplicate ids`

### PUT /provider/add-ons — User (pending, approved or paused)

Body: `{ "addOns": [{ "id": "uuid?", "name", "quantityLabel", "price", "hiddenFromCustomer" }] }` (max 20).

Uses the same replace semantics as packages. **Hidden add-ons are never shown in the catalog and can't be booked.**

Response: the same body as `GET /provider`.

### PUT /provider/staff-pricing — User (pending, approved or paused)

Body: `{ "qahwajiCapacity", "qahwajiUnitPrice", "sabbabCapacity", "sabbabUnitPrice" }`. The same rules as `staffPricing` in the application apply.

Response: the same body as `GET /provider`.

Errors: 400 `Provider uses package pricing`.

### PUT /provider/schedule — User

Body: `{ "days": [7 × { "dayOfWeek": 0..6, "enabled": true, "fromTime": "HH:MM", "toTime": "HH:MM" }] }`

- Each day appears exactly once.
- `fromTime` must be before `toTime`.

Response: the `days` array.

### GET /provider/calendar?month=YYYY-MM — User

```json
{
  "month": "2026-12",
  "busyDates": ["2026-12-05"],
  "bookings": [{
    "id": "uuid", "code": "DY-482139", "date": "2026-12-12", "status": "paid", "startTime": "19:00",
    "durationHours": 4, "packageName": "باقة ذهبية", "venueName": "…", "districtName": "…",
    "customerName": "نورة", "assignedCount": 2
  }]
}
```

`bookings` includes statuses from pending through completed. `customerName` is the first name only.

### POST /provider/busy-dates — User · 204

Body: `{ "date": "YYYY-MM-DD" }`. The date must be between today and 365 days ahead. Adding a date that is already busy does nothing.

### DELETE /provider/busy-dates/:date — User · 204

### POST /provider/gallery — User · 204

Body: `{ "fileId": "uuid" }`. The file must be the caller's own `provider_gallery` upload.

- New images go to the end of the gallery. The maximum is 20 (400 beyond that).
- Allowed in any provider status, including pending.

### PUT /provider/gallery/order — User (**new**)

Body: `{ "fileIds": ["uuid", …] }`. The list must contain exactly the current gallery, each image once, in the new order.

Response: `{ "galleryFileIds": [ … ] }`.

Errors: 400 `fileIds: must list every gallery image exactly once`.

### DELETE /provider/gallery/:fileId — User · 204

### Team

#### GET /provider/team — User

```json
[{
  "id": "uuid", "name": "…", "initial": "…", "phoneMasked": "+966 55 ••• 931", "roleTitle": "مصوّر",
  "status": "pending_invite|active", "tasksCount": 3,
  "permissions": { "canViewScheduleAndLocation": true, "canUpdateStatus": true, "canMessageCustomer": false, "canViewFinancials": false },
  "invitedAt": "…", "acceptedAt": "…|null"
}]
```

#### POST /provider/team — User (pending, approved or paused) · 10/min

Body: `{ "name": "2–60", "phone": "Saudi mobile", "roleTitle": "2–40" }`

Response: a member object.

Errors:

- 400 when inviting yourself, or beyond the maximum of 50 members
- 409 `Already on your team`

#### PATCH /provider/team/:id/permissions — User

Body: a partial update with at least 1 of the 4 permission booleans.

Response: a member object (its `tasksCount` is 0). Errors: 404.

#### DELETE /provider/team/:id — User · 204

Removes the member and unassigns them from unfinished bookings.

**What worker permissions control:**

| Permission | Effect |
|---|---|
| `canUpdateStatus` | Required for `POST /bookings/:id/status` |
| `canMessageCustomer` | Required to read or send chat messages and to download chat files |
| `canViewScheduleAndLocation` | Without it, the booking view returns `venueName` and `districtName` as `null` |
| `canViewFinancials` | Without it, add-on prices and `pricing` are hidden |

A worker only sees bookings they are assigned to, and only while their membership is `active`.

### Earnings

#### GET /provider/earnings — User

```json
{
  "availableBalance": 5400, "pendingBalance": 1200,
  "monthCredits": 8100, "monthCommission": 900, "minimumPayout": 50,
  "ledger": [{
    "id": "uuid", "type": "booking_credit", "amount": 810, "status": "pending",
    "description": "حجز DY-482139", "bookingId": "uuid|null", "payoutId": "uuid|null", "createdAt": "…"
  }],
  "payouts": [{ "id": "uuid", "amount": 5400, "status": "requested", "ibanLast4": "7519", "createdAt": "…", "processedAt": null }]
}
```

- `monthCredits` and `monthCommission` cover the current month, which starts at midnight Riyadh time. Cancelled credits are excluded.
- `ledger` holds the latest 50 entries, and `payouts` the latest 20.
- Ledger amounts are signed: a payout is negative.

#### GET /provider/earnings/ledger — User (**new**)

Query: `page`, `limit` (max 50), and an optional `type`.

Response: `{ "page": 1, "total": 132, "items": [ledger entry, …] }`, newest first. Use this for the full account statement.

#### POST /provider/payouts — User (approved or paused) · 3/min

Pays out the whole available balance.

Response: `{ "id", "amount", "status": "requested", "ibanLast4" }`.

Errors: 400 when the balance is below 50 SAR.

---

## 4. Bookings

### Booking view

`GET /bookings/:id` returns this shape, and the booking lists return items of the same shape. It is shaped for the caller's role.

```json
{
  "id": "uuid", "code": "DY-482139", "status": "accepted", "viewerRole": "customer|provider|worker",
  "provider": { "id": "uuid", "name": "…", "category": "photographers", "coverFileId": "uuid|null" },
  "customer": { "name": "نورة", "initial": "ن" },
  "eventDate": "2026-12-12", "startTime": "19:00", "durationHours": 4,
  "venueName": "…|null", "districtName": "…|null", "notes": "…", "guestCount": 80, "gender": "women|men|null",
  "qahwajiCount": 0, "sabbabCount": 0, "packageName": "باقة ذهبية|null",
  "addOns": [{ "id": "uuid", "name": "…", "price": 50 }],
  "pricing": {
    "subtotal": 950,
    "serviceFee": 90, "discountCode": "EID", "discountAmount": 100, "vatAmount": 141, "totalAmount": 1081,
    "platformCommission": 95, "providerNetPayout": 855
  },
  "paymentMethod": "mada|null",
  "assignedWorkers": [{ "id": "uuid", "name": "first name", "roleTitle": "…" }],
  "rejectionReason": null, "cancellationReason": null,
  "responseDeadline": "…|null", "paymentDeadline": "…|null",
  "timeline": {
    "createdAt": "…", "acceptedAt": null, "paidAt": null, "onTheWayAt": null, "arrivedAt": null,
    "startedAt": null, "completedAt": null, "cancelledAt": null, "rejectedAt": null, "expiredAt": null
  },
  "rated": false
}
```

What each role sees:

| Field | Customer | Provider | Worker |
|---|---|---|---|
| `customer` | omitted | first name and initial (never a phone) | first name and initial (never a phone) |
| `pricing` | `subtotal`, `serviceFee`, `discountCode`, `discountAmount`, `vatAmount`, `totalAmount` | `subtotal`, `platformCommission`, `providerNetPayout` | like the provider, only with `canViewFinancials`; otherwise `null` |
| add-on `price` | shown | shown | only with `canViewFinancials` |
| `venueName`, `districtName` | shown | shown | only with `canViewScheduleAndLocation`; otherwise `null` |

- `responseDeadline` is set only while the booking is pending, and `paymentDeadline` only while it is accepted.
- The end time is `startTime + durationHours`.

### POST /bookings/quote — User · 200

Takes the same body as create and returns the price without reserving anything:

```json
{ "subtotal": 950, "serviceFee": 90, "discountAmount": 100, "vatAmount": 141, "totalAmount": 1081 }
```

### POST /bookings — User · 10/min

Header: `Idempotency-Key: [A-Za-z0-9_-]{16,64}` (optional, recommended). Replaying a request with the same key returns the same booking.

Body:

```json
{
  "providerId": "uuid", "eventDate": "YYYY-MM-DD", "startTime": "HH:MM",
  "packageId": "uuid", "durationHours": 4,
  "qahwajiCount": 0, "sabbabCount": 0,
  "guestCount": 80, "gender": "men|women",
  "addOnIds": ["uuid"], "venueName": "2–100", "districtName": "2–100", "notes": "0–500",
  "discountCode": "A–Z0–9 3–20"
}
```

- `packageId` is required for `packages` providers and forbidden for `staff_capacity` providers.
- `durationHours` (1–12) applies to staff pricing only; the default is 4.
- `qahwajiCount` (0–100) and `sabbabCount` (0–200) apply to staff pricing; their sum must be at least 1, and each must be within the provider's capacity.
- `guestCount` is 1–5000.
- `addOnIds`: up to 20 unique ids, all active, not hidden, and belonging to this provider.

The server computes every amount from its own data. Booking checks:

- The provider must be **approved**; any other status answers 404.
- You can't book your own provider.
- The date must be between today and 365 days ahead. Same-day bookings need at least 3 hours' notice.
- The date must not be a busy day or already confirmed for another booking.
- The start time must fit the weekly schedule.
- A customer can have at most 5 open requests (pending or accepted), and only one open request per provider per date.

Response `201`: the booking view, with status `pending` and a `responseDeadline`.

Errors:

- 400 for validation, `packageId: …`, `addOnIds: unknown add-on`, `discountCode: …`, or `This selection cannot be priced`
- 403 `customer_paused`
- 404 provider
- 409: date unavailable, outside working hours, too many open requests, a duplicate request, or `Another booking request is in progress` (retry)

Discount codes: their validity rules are owned by the coupon module (see its docs).

### GET /bookings?group=active|past|all — User (as customer)

Paginated. Response: `{ "page", "items": [booking view] }`, newest first.

### GET /bookings/:id — User

Returns the booking view for the customer, the provider owner, or an assigned active worker. Anyone else gets 404.

### GET /provider/bookings — User (provider owner)

Query parameters:

- `status`: one booking status
- `group`: `upcoming` (open statuses from today on, soonest first) or `past` (terminal statuses or earlier dates, newest first)
- `from`, `to`: an event-date range (`from ≤ to`)
- `page`, `limit`

```json
{
  "page": 1, "pendingCount": 2,
  "counts": { "pending": 2, "accepted": 5, "paid": 3, "completed": 89, "rejected": 1 },
  "items": [booking view]
}
```

`counts` covers all of the provider's bookings by status. Statuses with no bookings are absent.

Errors: 403 `No provider profile`.

### POST /bookings/:id/accept — Provider owner (status must be **approved**)

Response: the booking view, now `accepted` with a `paymentDeadline`.

Errors:

- 403 `provider_<status>`
- 404
- 409: not pending, the response time expired, or `You already have a confirmed booking on this date` (double booking is blocked by a unique index)

### POST /bookings/:id/reject — Provider owner

Body: `{ "reason": "3–300", "markDayBusy": false }`

Response: the booking view plus `providerPaused: boolean` and `rejectionsLast30Days: number`. The provider is paused when rejections in 30 days exceed the platform maximum.

Errors: 404, 409.

### POST /bookings/:id/status — Provider owner, or a worker with `canUpdateStatus`

Body: `{ "status": "onTheWay|arrived|inProgress|completed" }`

Moves exactly one step from the current status (`paid` → `onTheWay` → `arrived` → `inProgress` → `completed`). `onTheWay` is allowed only on or after the event date.

Response: the booking view.

Errors:

- 403 for the customer, or a worker without permission
- 404
- 409 `Booking must be X to become Y`, or `The event has not started yet`

### POST /bookings/:id/assignments — Provider owner

Body: `{ "teamMemberIds": ["uuid"] }` (max 20, unique). This replaces the current assignment. Allowed while the booking is accepted, paid or onTheWay, and only for your **active** members.

Response: the booking view.

Errors: 400 `teamMemberIds: unknown or inactive member`, 404, 409.

### POST /bookings/:id/cancel — Customer

Body: `{ "reason": "3–300" }`

- Pending or accepted bookings can always be cancelled.
- A paid booking can be cancelled only until 2 days before the event. The payment becomes `refund_pending` and the provider's pending credit is reversed.

Response: the booking view.

Errors: 404, 409.

### POST /bookings/:id/rating — Customer (completed bookings only, once)

Body: `{ "rating": 1..5, "tags": ["2–30", "… max 6"], "comment": "0–500", "anonymous": false }`

Response: `{ "ok": true }`.

Errors: 404, 409 `Already rated` or `Only completed bookings can be rated`.

### GET /worker/tasks — User (worker)

Paginated: the bookings assigned to the caller (statuses other than pending), as booking views.

### Worker invites

- `GET /worker/invites` returns `[{ id, providerName, category, roleTitle, invitedAt, permissions }]`.
- `POST /worker/invites/:id/accept` returns `{ id, status: "active" }`.
- `POST /worker/invites/:id/decline` answers 204.

### Chat (for reference)

| Route | Details |
|---|---|
| `GET /conversations` | Inbox: `[{ bookingId, code, status, title, lastText, lastAt, unread, chatOpen }]` |
| `GET /bookings/:id/messages?afterSeq=&limit=` | `{ chatOpen, items: [{ id, seq, senderRole, senderName, mine, type, text, fileId, createdAt }] }` |
| `POST /bookings/:id/messages` | Body: `{ "text" }` or `{ "fileId" }`. 30/min. Chat is open from accepted through inProgress. |
| `POST /bookings/:id/messages/read` | Body: `{ "seq" }`. Answers 204. |

---

## 5. Payments

### POST /bookings/:id/payments — Customer · 10/min

Header: `Idempotency-Key` (**required**). Body: `{ "method": "apple_pay|mada|card|tabby" }`.

The booking must be `accepted`, before its `paymentDeadline`. The amount is the booking's total, computed by the server.

Response `201`:

```json
{
  "id": "uuid", "bookingId": "uuid", "amount": 1081, "currency": "SAR", "method": "mada", "status": "initiated",
  "checkout": { "type": "mock", "confirmPath": "/api/v1/payments/<id>/mock-confirm" },
  "createdAt": "…"
}
```

- `checkout` is gateway-specific and is only present on the first response.
- The booking becomes `paid` only through the gateway's signed webhook, never because the app says so.
- A payment that completes after the booking expired becomes `refund_pending`.

Errors:

- 400 when the header is missing or invalid
- 404
- 409: the booking isn't accepted, the payment time expired, or the key was already used for another booking

### GET /payments/:id — Customer (own payments)

Returns the payment object (without `checkout`). Poll it after checkout.

### POST /payments/webhook — Public (HMAC `X-Gazal-Signature`)

For the gateway only.

### POST /payments/:id/mock-confirm — Customer

Development only. Answers 404 when the mock gateway isn't in use.

---

## 6. Admin

All admin routes answer 401 or 403 unless the caller is staff with the listed permission. Every mutation is written to the audit log.

### GET /admin/overview — Admin(overview.view)

Returns the dashboard home. The shape is unchanged: `generatedAt`, `config`, `kpis`, `monthly[12]`, `daily[30]`, `pipeline`, `byCategory`, `attention`, `topProviders`, `applications`, `activity`. See `src/admin/overview.service.ts`; the shape is already typed in `gazal-admin/src/app/(dashboard)/page.tsx`.

### GET /admin/providers — Admin(providers.view) (**reworked**)

This also serves the applications screen, using `status=pending`.

Query parameters (plus `page`, `limit`):

- `status`: `pending|approved|rejected|paused`
- `category`: a category slug
- `city`: exact match
- `q`: matches the display name or the owner's name

```json
{
  "page": 1, "limit": 20, "total": 42,
  "counts": { "all": 50, "pending": 4, "approved": 40, "rejected": 2, "paused": 4 },
  "categoryCounts": { "photographers": 12, "qahwajis_men": 10, "qahwajis_women": 8, "party_shops": 6, "corners": 4 },
  "stats": { "averageRating": 4.7, "nearPause": 3 },
  "maxProviderRejections30Days": 2,
  "items": [{
    "id": "uuid", "displayName": "…", "category": "photographers", "gender": "both", "city": "الرياض",
    "status": "approved", "entityType": "freelance", "pricingModel": "packages", "coverFileId": "uuid|null",
    "owner": { "id": "uuid", "name": "…", "phone": "+9665…" },
    "rating": 4.8, "reviewsCount": 120, "completedBookings": 140, "startingPrice": 900,
    "rejectionsLast30Days": 1, "avgResponseMinutes": 3,
    "documentKinds": ["commercial_register"], "galleryCount": 6,
    "reviewNote": null, "createdAt": "…", "updatedAt": "…", "approvedAt": "…", "pausedAt": null
  }]
}
```

- `counts` ignores the `status` filter, so the tabs can show every status. `categoryCounts` ignores the `category` filter.
- `stats` is platform-wide. `nearPause` counts approved providers whose 30-day rejections are at or above the maximum (one more rejection pauses them).
- `avgResponseMinutes` is the average time from request to accept or reject over the last 90 days; it is `null` when there are none.
- Pending providers are sorted oldest first; all other lists newest first.
- Applications screen:
  - **Document checks** come from `documentKinds`.
  - **Portfolio** means `galleryCount > 0`.
  - **Bank** is always present, because the IBAN is required at application.

### GET /admin/providers/:id — Admin(providers.view)

Each view is audited as `admin.viewed_provider_pii`.

```json
{
  "id": "uuid", "status": "pending", "reviewNote": null,
  "displayName": "…", "category": "qahwajis_men", "gender": "men", "subCategories": [], "entityType": "company",
  "city": "…", "bio": "…", "coverFileId": "uuid|null",
  "legalName": "decrypted", "nationalId": "decrypted",
  "owner": { "id": "uuid", "name": "…", "phone": "+9665…" },
  "bank": { "bankName": "…", "accountHolderName": "…", "ibanLast4": "7519", "ibanMasked": "SA•• •••• •••• 7519" },
  "pricingModel": "staff_capacity", "startingPrice": 150,
  "packages": [{ "id", "name", "hours", "price", "description" }],
  "addOns": [{ "id", "name", "quantityLabel", "price", "hiddenFromCustomer" }],
  "staffPricing": { "qahwajiCapacity": 6, "qahwajiUnitPrice": 250, "sabbabCapacity": 10, "sabbabUnitPrice": 150 },
  "schedule": [{ "dayOfWeek", "enabled", "fromTime", "toTime" }],
  "galleryFileIds": ["uuid"], "documents": [{ "kind": "commercial_register", "fileId": "uuid" }],
  "team": [{
    "id", "name", "initial", "phone", "roleTitle", "status", "tasksCount",
    "permissions": { … }, "invitedAt", "acceptedAt"
  }],
  "rating": 4.9, "reviewsCount": 87, "ratingDistribution": { "5": 70, "4": 12, "3": 3, "2": 1, "1": 1 },
  "stats": {
    "bookings": 160, "completedBookings": 140, "paidBookings": 150,
    "revenue": 210000, "providerNet": 170000, "platformCommission": 19000,
    "monthRevenue": 18000, "monthProviderNet": 14500,
    "rejectionsLast30Days": 1, "maxRejections30Days": 2, "avgResponseMinutes": 3
  },
  "balances": { "available": 5400, "pending": 1200 },
  "recentBookings": [{
    "id", "code", "status", "eventDate", "startTime", "customerName", "totalAmount", "providerNetPayout", "createdAt"
  }],
  "createdAt": "…", "updatedAt": "…", "approvedAt": null, "pausedAt": null
}
```

- **The full IBAN is no longer returned** (this changed from the previous version).
- `packages` and `addOns` list active items; add-ons include hidden ones.
- `staffPricing` is `null` for `packages` providers.
- `team` excludes removed members.
- `ratingDistribution` counts visible reviews only.
- `revenue`, `providerNet` and `platformCommission` are totals over paid bookings (paid through completed).
- `monthRevenue` and `monthProviderNet` cover the current Riyadh month, by payment date.
- `recentBookings` holds the latest 8, with the customer's full name.
- Document files open through `GET /files/:id`.

Errors: 404.

### POST /admin/providers/:id/approve | reject | pause | unpause

These routes are unchanged:

| Route | Permission | Body | Allowed from |
|---|---|---|---|
| `approve` | `applications.review` | none | pending, rejected |
| `reject` | `applications.review` | `{ "reason": "3–300" }` | pending |
| `pause` | `providers.manage` | `{ "reason": "3–300" }` | approved |
| `unpause` | `providers.manage` | none | paused |

Response: `{ "id", "status" }`. Errors: 404, 409 `Cannot <action> a <status> provider`.

### GET /admin/bookings — Admin(bookings.view) (**new**)

Query parameters (plus `page`, `limit`):

- `status`: one booking status, or `group`: `waiting|confirmed|live|completed|closed` (not both)
- `providerId`, `customerId`
- `category`
- `from`, `to`: an event-date range
- `q`: matches the booking code (a leading `#` is ignored), the customer's name or the provider's name

The groups map to statuses as follows:

| Group | Statuses |
|---|---|
| `waiting` | pending, accepted |
| `confirmed` | paid |
| `live` | onTheWay, arrived, inProgress |
| `completed` | completed |
| `closed` | rejected, expired, cancelled |

```json
{
  "page": 1, "limit": 20, "total": 64,
  "counts": {
    "all": 64, "byStatus": { "pending": 3, "completed": 30 },
    "waiting": 5, "confirmed": 6, "live": 2, "completed": 30, "closed": 21
  },
  "stats": { "activeValue": 84000, "closedRate": 0.33 },
  "items": [{
    "id": "uuid", "code": "DY-482139", "status": "paid", "eventDate": "…", "startTime": "19:00", "durationHours": 4,
    "venueName": "…", "districtName": "…", "packageName": "…|null",
    "customer": { "id": "uuid", "name": "…", "initial": "…" },
    "provider": { "id": "uuid", "name": "…", "category": "…", "coverFileId": "uuid|null" },
    "totalAmount": 1081, "paymentMethod": "mada|null",
    "responseDeadline": "…|null", "paymentDeadline": "…|null", "createdAt": "…"
  }]
}
```

- `counts` and `stats` apply every filter except `status` and `group`.
- `stats.activeValue` is the total of bookings that aren't rejected, expired or cancelled. `stats.closedRate` is `null` when there are no bookings.
- Items are sorted newest first.

### GET /admin/bookings/:id — Admin(bookings.view) (**new**)

```json
{
  "id", "code", "status", "eventDate", "startTime", "endTime": "23:00", "durationHours",
  "venueName", "districtName", "notes", "guestCount", "gender", "qahwajiCount", "sabbabCount",
  "packageId", "packageName",
  "addOns": [{ "id", "name", "price" }],
  "customer": {
    "id", "name", "initial", "phone", "memberSince": "…", "bookingsCount": 7, "completedBookings": 5
  },
  "provider": { "id", "name", "category", "coverFileId", "status", "rating": 4.8 },
  "pricing": {
    "subtotal", "discountCode", "discountAmount", "serviceFee", "vatAmount", "vatRatePercent": 15,
    "totalAmount", "platformCommission", "providerNetPayout"
  },
  "paymentMethod": "mada|null",
  "payments": [{ "id", "amount", "currency", "method", "status", "failureReason", "createdAt", "updatedAt" }],
  "assignedWorkers": [{ "id", "name", "roleTitle", "status" }],
  "rejectionReason", "cancellationReason", "cancelledBy": "customer|admin|null", "rated",
  "responseDeadline", "paymentDeadline", "settledAt",
  "timeline": { "createdAt", "acceptedAt", "paidAt", "onTheWayAt", "arrivedAt", "startedAt", "completedAt", "cancelledAt", "rejectedAt", "expiredAt" },
  "createdAt", "updatedAt"
}
```

- `addOns` is the snapshot taken at booking time.
- `vatRatePercent` is the current platform rate; the booking stores amounts, not the rate.

Errors: 404.

### POST /admin/bookings/:id/cancel — Admin(bookings.manage) (**new**)

Body: `{ "reason": "3–300" }`. Allowed from pending, accepted, paid, onTheWay, arrived and inProgress; never for completed bookings.

The cancellation is one guarded update, with `cancelledBy = "admin"`. If the booking was paid:

- the successful payment becomes `refund_pending`, and appears in `GET /admin/refunds`
- the provider's pending credit is reversed

The discount use is released, the customer and the provider are notified, and the action is audited as `admin.booking_cancelled`.

Response:

```json
{ "id": "uuid", "status": "cancelled", "refundPending": true, "creditReversed": true }
```

Errors: 404, 409 `A completed booking cannot be cancelled`.

The admin booking page's partial-refund button for completed bookings is **not supported**.

### GET /admin/categories — Admin(categories.view) (**new**)

Returns stats only; categories are the fixed enum.

```json
[{
  "slug": "photographers", "name": "المصورين",
  "approvedProviders": 12, "pendingApplications": 2, "pausedProviders": 1,
  "bookings": 300, "paidBookings": 250, "completedBookings": 220,
  "revenue": 380000, "platformCommission": 33000, "minStartingPrice": 600
}]
```

- `revenue` is the customers' total over paid bookings.
- `minStartingPrice` is the lowest among approved providers, or `null`.

### GET /admin/reviews — Admin(reviews.view) (**new**)

Query parameters (plus `page`, `limit`):

- `visibility`: `all` (default), `visible` or `hidden`
- `providerId`
- `rating`: 1–5
- `withComment`: `true|false`

```json
{
  "page": 1, "limit": 20, "total": 120,
  "summary": {
    "average": 4.7, "visible": 118, "hidden": 2, "withComment": 80,
    "distribution": { "5": 90, "4": 20, "3": 5, "2": 2, "1": 1 }
  },
  "items": [{
    "id": "uuid", "rating": 5, "tags": [], "comment": "…", "anonymous": false,
    "author": { "id": "uuid", "name": "full name", "initial": "…" }, "shownAs": "نورة",
    "provider": { "id": "uuid", "name": "…", "category": "…" },
    "booking": { "id": "uuid", "code": "DY-…", "eventDate": "…" },
    "hidden": false, "hiddenAt": null, "hiddenReason": null, "createdAt": "…"
  }]
}
```

`summary` covers the whole platform and counts visible reviews only, except for the `hidden` count.

### POST /admin/reviews/:id/hide — Admin(reviews.manage) (**new**)

Body: `{ "reason": "3–300" }`. The review disappears from the catalog and is removed from the provider's rating and review count.

Response: `{ "id", "hidden": true, "hiddenAt", "hiddenReason" }`.

Errors: 404, 409 `Review is already hidden`.

### POST /admin/reviews/:id/unhide — Admin(reviews.manage) (**new**)

No body. The review is restored, and the provider's rating is recomputed to include it again.

Response: `{ "id", "hidden": false, "hiddenAt": null, "hiddenReason": null }`.

Errors: 404, 409 `Review is already visible`.

### GET /admin/teams — Admin(teams.view) (**new**)

Query parameters (plus `page`, `limit`):

- `status`: `pending_invite|active|removed`; by default, removed members are excluded
- `providerId`
- `q`: matches the member's name or the provider's name

```json
{
  "page": 1, "limit": 20, "total": 30,
  "stats": { "total": 30, "active": 24, "pendingInvites": 6, "busy": 3 },
  "items": [{
    "id": "uuid", "name": "…", "initial": "…", "phone": "+9665…", "roleTitle": "مصوّر",
    "status": "active", "busy": false,
    "provider": { "id": "uuid", "name": "…", "category": "photographers" },
    "linkedUserId": "uuid|null", "tasksCount": 12, "completedTasks": 10,
    "permissions": { "canViewScheduleAndLocation": true, "canUpdateStatus": true, "canMessageCustomer": false, "canViewFinancials": false },
    "invitedAt": "…", "acceptedAt": "…|null"
  }]
}
```

- `busy` means the member is assigned to a booking that is onTheWay, arrived or inProgress.
- There is no worker rating or commitment percentage in the data model.

### GET /admin/finance?from=&to= — Admin(finance.view) (**new**)

`from` and `to` filter by payment date (Riyadh).

```json
{
  "range": { "from": null, "to": null },
  "config": { "commissionRatePercent": 10, "serviceFee": 90, "vatRatePercent": 15 },
  "collected": {
    "paidBookings": 250, "gross": 380000, "providerNet": 300000, "platformCommission": 33000,
    "serviceFees": 22500, "vat": 49000, "discounts": 1500, "platformRevenue": 54000
  },
  "paymentMethods": [{ "method": "mada", "count": 120, "amount": 180000 }],
  "payouts": { "requestedCount": 3, "requestedAmount": 12000, "paidAmount": 250000 },
  "providerBalances": { "available": 30000, "pending": 12000 },
  "refundsPending": { "count": 1, "amount": 1081 }
}
```

- `collected` sums bookings that are paid through completed.
- `platformRevenue` = commission + service fees − discounts.
- Payouts, balances and refunds are current totals; they ignore `from` and `to`.
- The monthly commission chart uses `GET /admin/overview` (`monthly`).

### Payouts and refunds

These routes are unchanged, except that payout items now include `bankName` and `accountHolderName`.

| Route | Permission | Details |
|---|---|---|
| `GET /admin/payouts?status=requested\|paid\|failed` | `finance.view` | Paginated; see the item shape below |
| `POST /admin/payouts/:id/mark-paid` | `finance.payouts` | Response: `{ id, status }`. 409 when the payout was already processed. |
| `POST /admin/payouts/:id/mark-failed` | `finance.payouts` | The money returns to the provider's available balance. Response: `{ id, status }`. |
| `GET /admin/refunds` | `finance.view` | `[{ id, bookingId, amount, method, reason, updatedAt }]` (payments in `refund_pending`) |
| `POST /admin/payments/:id/mark-refunded` | `finance.refunds` | Response: `{ id, status: "refunded" }`. 409 when the payment isn't awaiting a refund. |

`GET /admin/payouts` items:

```json
{ "id", "providerId", "amount", "status", "ibanLast4", "processedAt", "createdAt", "providerName", "bankName", "accountHolderName" }
```

There is no "processing" payout status; only requested, paid and failed exist.

### Discounts

Owned by the coupon session. See `src/coupons/` and their documentation; they are not specified here.

---

## Not provided (known gaps)

- **Partial refunds** of completed bookings (the admin booking page button). Refunds are full, and only via cancellation.
- **Category CRUD, visibility and order.** Categories are a fixed enum.
- **Provider self-pause** ("receiving requests" toggle), a **provider avatar** separate from the cover, an **event type** field, and **worker availability conflicts** when assigning.
- **Worker rating and commitment percentage**, and team-wide default permissions.
- **Bank snapshot on payouts**: a payout stores only `ibanLast4`; bank name, holder (and the encrypted IBAN) are read live from the provider.

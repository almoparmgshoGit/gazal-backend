# Categories and moving services

Categories used to be a fixed Postgres enum. They are now the `categories` table, managed from the dashboard. Every table that names a category stores its `slug` (providers and services through a foreign key; coupons in a text array checked by the service).

## Category

```ts
{ slug: string; name: string; description: string; icon: CategoryIcon; sortOrder: number; isActive: boolean }
```

- `slug`: `^[a-z][a-z0-9_]{1,39}$`, chosen at creation, never changes (URLs, filters and other tables use it).
- `icon`: one of `camera, video, coffee, cup, party, flower, cake, gift, music, mic, utensils, chef, tent, chair, lights, balloon, dress, scissors, ring, crown, car, star, heart, sparkles` (`GET /api/v1/admin/categories/icons`). Clients map each key to their own icon; unknown keys should fall back to `sparkles`.
- `isActive: false` (hidden): gone from the app, no new providers or services, but everything it has stays.
- The existing five keep their slugs: `photographers` (camera), `qahwajis_men` (coffee), `qahwajis_women` (cup), `party_shops` (party), `corners` (flower).

## App (public)

`GET /api/v1/categories` → visible categories in display order: `[{ slug, name, description, icon }]`. Cache it; refetch on the realtime event `catalog.updated` (sent to every connected socket after any category or catalog change) and on reconnect.

## Dashboard

| | Permission | |
| --- | --- | --- |
| `GET /admin/categories` | `categories.view` | All categories (hidden too) in order, with stats: `slug, name, description, icon, sortOrder, isActive, services, activeServices, approvedProviders, pendingApplications, pausedProviders, bookings, paidBookings, completedBookings, revenue, platformCommission, minStartingPrice` |
| `GET /admin/categories/all` | any staff | Every category (hidden too), no stats: `Category[]` in order. Cheap; use it for names and icons. |
| `GET /admin/categories/icons` | `categories.view` | `{ items: CategoryIcon[] }` |
| `POST /admin/categories` | `categories.manage` | `{ slug, name (2–40), description?, icon?, isActive? }` → 201 Category (added last). 409 if the slug or name exists. |
| `PATCH /admin/categories/:slug` | `categories.manage` | `{ name?, description?, icon?, isActive? }` → Category |
| `PUT /admin/categories/order` | `categories.manage` | `{ slugs: string[] }` (every category exactly once, new order) → Category[] |
| `DELETE /admin/categories/:slug` | `categories.manage` | 204. 409 while providers or services or a discount code still use it: move them, or hide it instead. |
| `POST /admin/services/move` | `categories.manage` | see below |

### Moving services

`POST /api/v1/admin/services/move`

```json
{
  "serviceIds": ["…"],          // these services, and/or
  "fromCategory": "corners",    // every service of this category (merge / empty a category)
  "toCategory": "party_shops",
  "providers": "detach",        // "detach" (default) | "keep"
  "reason": "إعادة تنظيم الأقسام", // optional, 3–300, shown to affected providers
  "dryRun": true                // report only
}
```

→ `{ toCategory, services, conflicts: string[], detachedAssignments, affectedProviders, keptOutsideCategory }`

- A provider only offers services of its own category. With `providers: "detach"`, assignments of providers outside the target category are removed and each affected provider gets one notification (`kind: "services_updated"`). With `"keep"` they stay.
- A service name already used in the target category (or two moving services with the same name) stops the whole move: 409 listing the names. `dryRun` returns them in `conflicts` instead.
- Suggested UI: select services (or "move all of this category"), pick the target, call with `dryRun: true`, show "N services move, M providers lose them, conflicts: …", then confirm without `dryRun`.
- Everything is one transaction, audited as `admin.services_moved`.

Moving a provider to another category stays on `PATCH /admin/providers/:id/profile` `{ category, reason }`.

Error codes (`code` in the error body): `category_slug_taken`, `category_name_taken` (409), `category_in_use`, `category_used_by_coupon` (409 on delete), `category_order_stale` (400 on reorder: refetch), `service_name_conflict` (409 on move).

## Category pictures (gazal-83, migration `20261202093928_category_images`)

- `categories.image_file_id` (nullable, FK `files.id` ON DELETE SET NULL). Optional; when set the app shows the picture instead of the icon (the icon stays as fallback).
- Upload: `POST /files` multipart `purpose=category_image` (public image, JPEG/PNG/WebP ≤ 5 MB, needs `categories.manage`, else 403). Square ~512×512 recommended.
- `POST /admin/categories` and `PATCH /admin/categories/:slug` accept `imageFileId: uuid | null` (null on PATCH removes the picture). The file must have purpose `category_image` → otherwise 400 `imageFileId: unknown image`. Writes go through the same transaction + audit + `catalog.changed` as other category edits.
- `GET /categories` (public) items: `{ slug, name, description, icon, imageUrl }`, `imageUrl` = `/files/<id>` (relative to the API base) or null.
- `GET /admin/categories` adds `imageFileId` and `imageUrl`; `GET /admin/categories/all` returns rows incl. `imageFileId`.
- Deleting a category keeps its image file (files are never hard-deleted); nothing else references it.

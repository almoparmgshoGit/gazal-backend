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

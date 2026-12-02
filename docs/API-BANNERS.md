# Banners API (owner: gazal-83)

Promotional banners in the app, managed from the dashboard. Table `banners`
(migration `20261202085720_banners`, applied). Images are files with purpose
`banner` (public, images only, ≤ 5 MB; uploading needs `banners.manage`).

Permissions: `banners.view` (list, details, stats) and `banners.manage` (every write).

## Model (admin view)

```jsonc
{
  "id": "uuid",
  "title": "string 2–60",            // shown on the banner
  "subtitle": "string 0–120",        // "" when none
  "imageFileId": "uuid",
  "imageUrl": "/files/<uuid>",       // relative to the API base
  "placement": "home_hero" | "home_secondary" | "category_top",
  "category": "slug" | null,         // category_top only: one category, or null = all
  "targetType": "none" | "provider" | "category" | "service" | "url",
  "targetId": "string" | null,       // provider uuid / service uuid / category slug
  "targetUrl": "https://…" | null,   // targetType = url only
  "targetLabel": "string" | null,    // admin only: provider/service/category name
  "targetValid": true,               // admin only: false if the target is gone, hidden, or paused (the app skips such banners)
  "startsAt": "ISO" | null,
  "endsAt": "ISO" | null,            // must be after startsAt
  "isActive": true,
  "status": "live" | "scheduled" | "expired" | "inactive",  // computed server-side
  "sortOrder": 10,
  "impressions": 0,
  "clicks": 0,
  "ctr": 0.0,                        // clicks / impressions, 0 when no impressions
  "createdAt": "ISO",
  "updatedAt": "ISO",
  "createdBy": { "id": "uuid", "name": "string" } | null,
  "updatedBy": { "id": "uuid", "name": "string" } | null
}
```

## Admin (`@Can(RolesPolicy,'admin')`)

| Method | Path | Perm | Body / query | Answer |
|---|---|---|---|---|
| GET | `/admin/banners` | banners.view | `?placement=&status=live\|scheduled\|expired\|inactive&q=` | `{ items: Banner[], counts: { live, scheduled, expired, inactive, total } }` ordered by placement, sortOrder |
| GET | `/admin/banners/:id` | banners.view | — | `Banner` (404 if unknown) |
| POST | `/admin/banners` | banners.manage | create body | 201 `Banner` (goes last in its placement) |
| PATCH | `/admin/banners/:id` | banners.manage | any subset of create body (≥ 1 key) | `Banner` |
| PUT | `/admin/banners/order` | banners.manage | `{ placement, ids: uuid[] }`: every banner of that placement exactly once | `{ items: Banner[] }` of that placement; 400 `code: banner_order_stale` otherwise |
| POST | `/admin/banners/:id/duplicate` | banners.manage | — | 201 `Banner` copy, `isActive:false`, counters 0 |
| POST | `/admin/banners/:id/reset-stats` | banners.manage | — | `Banner` |
| DELETE | `/admin/banners/:id` | banners.manage | — | 204 |

Create body (Zod strictObject):

```jsonc
{
  "title": "textField(2,60)", "subtitle": "textField(0,120)?",
  "imageFileId": "uuid",                       // must be a file with purpose 'banner'
  "placement": "home_hero" (default),
  "category": "slug | null",                   // only with placement category_top, must exist
  "targetType": "none" (default),
  "targetId": "string | null",                 // required for provider/service (uuid, must exist) and category (slug, must exist)
  "targetUrl": "https URL ≤ 500 | null",       // required for url; https only, no credentials, no javascript:/data:
  "startsAt": "ISO | null", "endsAt": "ISO | null",
  "isActive": true (default)
}
```

Every write is in one transaction with an audit record (`admin.banner_created|updated|deleted|reordered|duplicated|stats_reset`)
and publishes `{ t: 'catalog.changed' }` on the RealtimeBus (clients refetch).
Writes throttled 30/min. Validation errors are 400 with `message: string[]`.

Upload an image: `POST /files` multipart `purpose=banner`, `file=<image>` → `{ id, mimeType, sizeBytes, purpose }` (403 without banners.manage).
Recommended size 1200×500 (2.4:1); shown with `cover`.

## Public (app)

| Method | Path | Auth | Query | Answer |
|---|---|---|---|---|
| GET | `/banners` | public (optional auth) | `placement` (default home_hero), `category` (slug, for category_top) | `{ items: PublicBanner[] }`, max 10, `Cache-Control: public, max-age=60` |
| POST | `/banners/:id/click` | public | — | 204 (throttled 30/min per IP; unknown/hidden id → 204 too, no oracle) |
| POST | `/banners/impressions` | public | `{ ids: uuid[] (1–10, unique) }` | 204 (throttled 20/min per IP) |

Only banners that are active, inside their window, and whose target is still
valid (provider approved, service active, category active) are returned.

```jsonc
// PublicBanner
{ "id": "uuid", "title": "…", "subtitle": "…", "imageUrl": "/files/<uuid>",
  "target": { "type": "none" } | { "type": "provider", "providerId": "uuid" }
          | { "type": "category", "slug": "…" } | { "type": "service", "serviceId": "uuid", "category": "slug" }
          | { "type": "url", "url": "https://…" } }
```

# Admin: services catalog + creating providers (contract)

Owner: gazal-3c. Tables: `services`, `provider_services` (migration `20261201205645_services_catalog`,
applied). Paths under `/api/v1`. Every route: `@Can(RolesPolicy, 'admin')` + `@Requires(<key>)`.
Bodies are Zod `strictObject`. UUID path ids via `parseId` (else 404). Writes throttled 30/min.
Every write → `AuditService.record` in the same transaction as the change.

## Services

A service belongs to one category (slug, validated with `categorySchema` from
`providers/providers.schemas.ts`, never inline the slugs). It is assigned to many providers;
a provider has many services. **A provider can only get services of its own category.**
`isActive = false` archives (assignments are kept, but no new assignment to an archived
service). `DELETE` removes a service for good, with its assignments (the owners are notified);
a service a banner still targets answers 409 `{ code: 'service_in_use', usedBy: 'banner', bannerId }`
(Arabic `message`), as does any foreign key that refuses the delete: archive it instead.
Packages and bookings belong to a provider and never reference catalog services.
`category` is immutable after creation.

```ts
type Service = { id: string; category: string; name: string; description: string; isActive: boolean;
  sortOrder: number; providersCount: number; createdAt: string; updatedAt: string };
type ServiceProvider = { id: string; displayName: string; category: string; city: string;
  status: 'pending' | 'approved' | 'rejected' | 'paused'; assignedAt: string };
```

| Method | Path | Permission | Body / query | Response |
|---|---|---|---|---|
| GET | `admin/services` | `categories.view` | `?category=&q=&status=active\|archived\|all (default active)&page=&limit=` | `{ page, total, items: Service[], countsByCategory: Record<slug, number> }` |
| POST | `admin/services` | `categories.manage` | `{ category, name (2–80), description? (0–500), sortOrder? (0–999) }` | 201 `Service` · 409 duplicate name in category |
| GET | `admin/services/:id` | `categories.view` | — | `Service & { providers: ServiceProvider[] }` |
| PATCH | `admin/services/:id` | `categories.manage` | any of `{ name, description, sortOrder, isActive }` | `Service` · 409 duplicate name |
| DELETE | `admin/services/:id` | `categories.manage` | — | 204 · 404 · 409 `service_in_use` (audit `admin.service_deleted`, metadata `{ category, name, detachedAssignments, providerIds }`) |
| PUT | `admin/services/:id/providers` | `providers.manage` | `{ add?: uuid[] (≤100), remove?: uuid[] (≤100), reason }` (at least one id) | `{ added: number, removed: number }` |
| GET | `admin/providers/:id/services` | `providers.view` | — | `{ items: (Service & { assignedAt: string })[] }` |
| PUT | `admin/providers/:id/services` | `providers.manage` | `{ serviceIds: uuid[] (≤100, unique), reason }` — the full set | `{ added: number, removed: number }` |

Assignment rules (both directions): providers must exist and not be `rejected`; newly added
services must be active and in the provider's category, otherwise 400 with
`message: ["…"]` naming the offending ids; already-assigned pairs are a no-op
(`ON CONFLICT DO NOTHING`); `assigned_by` = the admin. The provider owner gets an in-app
notification (`role: 'provider'`) when their services change. Audit: `admin.service_created`,
`admin.service_updated` (entityType `service`), `admin.service_assignments` (entityType
`service`, metadata `{ added: ids, removed: ids, reason }`), `admin.provider_services`
(entityType `provider`, same metadata).

## Creating a provider from the dashboard

| Method | Path | Permission | Response |
|---|---|---|---|
| POST | `admin/providers` | `providers.manage` (+ `applications.review` when `status: 'approved'`, checked in the service → 403) | 201 `{ id, ownerUserId, ownerCreated: boolean, status }` |

Body: `{ owner: { phone, name (2–60) }, status: 'pending' | 'approved', reason, ...application }` where
`application` = the provider-side `applicationSchema` fields **without `documents`** (category,
gender, entityType, legalName, nationalId, displayName, city, bio, bankName,
accountHolderName, iban, pricingModel, staffPricing?, packages, addOns).

Rules:
- Owner by phone (`phoneSchema`): an existing account is used if it is active, is not dashboard
  staff (`is_admin`), and has no provider yet (else 409 with a clear message). Otherwise a new
  passwordless account is created (`username u_<hex>`, the given name); the person signs in to
  the app with that phone by SMS code.
- The provider is created through `ProvidersService.submitApplication(ownerUserId, input, ip, tx)`
  (same validation and AES-GCM encryption of identity/IBAN), all in one transaction with the user
  creation, the optional approval (guarded UPDATE pending → approved, `approvedAt`), the audit row
  (`admin.provider_created`, metadata `{ ownerCreated, status, reason }`; never identity/bank values)
  and the owner's notification.
- Documents are uploaded later by the provider from the app.

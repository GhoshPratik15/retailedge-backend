# SPEC.md â€” Cart Abandonment Recovery System

Status: Draft for tech lead review. All rules in `CLAUDE.md` apply (layered architecture, Decimal money, DTO whitelisting, BOLA checks, cursor pagination, RS256 JWT, Winston logging, no PII in logs, no raw SQL).

Each section ends with an **Engineering judgment** note listing decisions made beyond the brief. Items that need a product decision are collected in section 9.

---

## 1. Feature overview and business objective

### Overview
A customer adds items to a cart and leaves without checking out. When a cart has had no activity for **30 minutes** (configurable) the system flags it as abandoned and:

1. sends a personalised notification (email or push) through the notification service;
2. optionally attaches a **one-time discount voucher** if the cart value exceeds a configurable threshold;
3. records the event for analytics.

If the customer completes a purchase within **24 hours** (configurable) of the abandonment flag, the recovery is marked **converted**. Otherwise it is marked **expired**.

### Business objective
Recover revenue from abandoned carts and measure how well recovery works. Success metrics: recovery rate (converted / notified), recovered revenue, and voucher redemption rate.

### Scope
- In scope: detection scan, notification trigger, voucher eligibility and generation, conversion tracking, expiry, recovery status API, admin analytics API.
- Out of scope: building the notification, voucher and analytics services themselves (external); cart creation and editing (owned by the cart module, which feeds this feature); email/push template content.

### Layout
`src/cart/` follows the mandatory layers: `cart-abandonment.entity.ts` (model), `cart-abandonment.repository.ts`, `cart-abandonment-detection.service.ts`, `recovery-tracking.service.ts`, `cart-abandonment.controller.ts`, plus `dto/`.

> **Engineering judgment:** the brief gives no success metrics, so I proposed the three above to make the analytics endpoint's purpose concrete. Thresholds (30 minutes, 24 hours, voucher threshold) are configuration values, not constants, so the product team can tune them without a deploy.

---

## 2. Data models

### 2.1 AbandonedCart entity (table `abandoned_cart`)

| Field | Type | Constraints |
|-------|------|-------------|
| `id` | UUID | Primary key, generated |
| `customer_id` | string (varchar 64) | NOT NULL. Must equal the authenticated user's id for any customer-facing access |
| `store_id` | string (varchar 64) | NOT NULL. Added by me, see judgment note |
| `session_id` | string (varchar 128) | NOT NULL |
| `items` | JSONB array | NOT NULL, 1 to 100 elements. Each element: `product_id` string (1â€“64 chars), `quantity` integer (â‰¥ 1), `unit_price` **Decimal stored as a string** (non-negative, max 4 decimal places) |
| `cart_total` | DECIMAL(12,4) | NOT NULL, CHECK `cart_total >= 0`. Never float. Mapped to `Decimal` in code through a TypeORM transformer |
| `currency` | string (char 3) | NOT NULL, ISO 4217 upper case, e.g. `USD`. CHECK `currency = upper(currency)` |
| `abandonment_timestamp` | Date (timestamptz) | Nullable. Set when the cart is flagged as abandoned |
| `recovery_status` | enum `pending` / `notified` / `converted` / `expired` | NOT NULL, default `pending` |
| `voucher_code` | string (varchar 64) | Nullable. Unique when not null (partial unique index) |
| `recovery_timestamp` | Date (timestamptz) | Nullable. Set when the cart becomes `converted` |
| `version` | integer | NOT NULL, default 1. `@VersionColumn()` for optimistic concurrency control |
| `created_at` | Date (timestamptz) | NOT NULL, set on insert |
| `updated_at` | Date (timestamptz) | NOT NULL, set on every update |

Additional table-level checks:
- `recovery_status = 'converted'` requires `recovery_timestamp IS NOT NULL`.
- `recovery_status IN ('notified','converted','expired')` with a notification sent requires `abandonment_timestamp IS NOT NULL` (see the superseded carts rule in 7.2 for the one exception).

### 2.2 Status lifecycle

```
pending â”€â”€(flagged + notified)â”€â”€> notified â”€â”€(order within 24h)â”€â”€> converted
   â”‚                                   â””â”€â”€(older than 24h)â”€â”€â”€â”€â”€â”€> expired
   â””â”€â”€(superseded by a newer pending cart, see 7.2)â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€> expired
```
`converted` and `expired` are terminal. Any other transition is rejected.

### 2.3 Money rules
- `cart_total` is recomputed on write as the sum of `unit_price Ã— quantity` using `Decimal`, and must equal the stored value, otherwise the write fails with `INVALID_PRICE`.
- Item `unit_price` is parsed from its string with `new Decimal(value)`. No `number` is used for money anywhere in the feature.
- JSON responses serialise money as strings.

> **Engineering judgment:**
> - **`store_id` added.** CLAUDE.md requires `store_id` in all customer-facing queries, and the brief's entity has none. I added it as NOT NULL and all repository queries include it. This is escalated in section 9.
> - **Inactivity clock.** The brief has no `last_activity_at` field, so the 30-minute rule uses `updated_at`. The cart module must therefore touch `updated_at` on every cart change. Escalated in section 9.
> - **Lifecycle and checks.** I defined the allowed transitions and the CHECK constraints so illegal states cannot be stored, even if a service has a bug.
> - **Unique voucher code.** A partial unique index stops the same voucher being attached to two carts.

---

## 3. Database index declarations

All indexes are declared with `@Index` in `cart-abandonment.entity.ts` and listed here. Minimum required is 2; I declare 4.

| # | Columns | Type | Query it supports |
|---|---------|------|-------------------|
| 1 | `(customer_id, recovery_status, created_at)` | Composite B-tree | The "multiple pending carts" rule and per-customer lookups: `WHERE customer_id = :customerId AND recovery_status = 'pending' ORDER BY created_at DESC` (most recent first) |
| 2 | `(recovery_status, abandonment_timestamp)` | B-tree | The expiry scan that finds notified carts older than 24 hours: `WHERE recovery_status = 'notified' AND abandonment_timestamp <= :cutoff ORDER BY abandonment_timestamp ASC, id ASC` |
| 3 | `(id, updated_at)` **WHERE `recovery_status = 'pending'`** | Partial B-tree | The abandonment detection scan with an id cursor: `WHERE recovery_status = 'pending' AND updated_at <= :cutoff AND id > :cursor ORDER BY id ASC LIMIT :batchSize` |
| 4 | `(created_at, id)` | B-tree | The admin analytics list with cursor paging: `WHERE (created_at, id) < (:cursorTime, :cursorId) ORDER BY created_at DESC, id DESC LIMIT :limit` |
| 5 | `(voucher_code)` **WHERE `voucher_code IS NOT NULL`** | Partial unique B-tree | Guarantees one-time voucher uniqueness and supports voucher lookups |

Notes on Index 1: its leading column is `customer_id`, so it serves per-customer queries. It does **not** efficiently serve the global "all pending carts inactive 30+ minutes" scan, because that scan has no `customer_id` filter. Index 3 serves that scan.

> **Engineering judgment:** the brief says Index 1 supports "the abandonment detection scan query filtering by status and ordering by recency". With `customer_id` first, that is only true for one customer at a time. I kept Index 1 as written (it is needed for the "most recent cart per customer" rule) and added the partial Index 3 for the global scan, plus Index 4 for analytics paging and Index 5 for voucher uniqueness. Partial indexes stay small because most rows end in a terminal status.

---

## 4. Service layer responsibilities

Services contain business logic only: no Express imports, no TypeORM imports. Repositories and external ports are injected as interfaces. Transactions are provided to the service through an injected `UnitOfWork` interface (implemented in the repository layer), so the service never touches the database API.

### 4.1 CartAbandonmentDetectionService

**`detectAbandonedCarts(batchSize: number, cursor?: string): Promise<ScanResult>`**
1. Validate `batchSize` (integer, 1 to 1000, default 100) and decode `cursor` (opaque value, see 6).
2. Loop: open a unit of work (transaction); fetch up to `batchSize` rows where `recovery_status = 'pending'` and `updated_at <= now - inactivityMinutes`, ordered by `id` after the cursor, locking them with skip-locked so concurrent scans never process the same row.
3. For each row, check whether the customer has a **newer cart** (higher `created_at`, ties broken by `id`, same store). Only a customer's most recent cart triggers recovery. Older carts are skipped and left `pending` (see 7.2).
4. For each triggering cart: evaluate voucher eligibility, optionally generate a voucher, set `recovery_status = 'notified'` and `abandonment_timestamp = now` using the version check, and write the notification and analytics events to the outbox in the **same transaction**.
5. Commit the batch. Only after the commit, advance the cursor to the last row of that batch.
6. Return `{ processed, nextCursor, hasMore }`. `nextCursor` is the last committed position, so a failed scan can resume there.

**`evaluateVoucherEligibility(cartTotal: Decimal, threshold: Decimal): boolean`**
Returns `cartTotal.greaterThan(threshold)`. Strictly "exceeds". Decimal comparison only; both values must have the same currency (see 7.3).

> The brief's signature says the function returns `Decimal`. A comparison naturally returns a boolean, so I return `boolean`. See judgment note below.

**`generateVoucher(cartId: string): Promise<string>`**
Calls the voucher generation service to create a one-time code for the cart. **Idempotent per cart**: if the cart already has a `voucher_code`, return it instead of creating another.

**`triggerNotificationEvent(cart, voucher?)`**
Emits a notification event containing `cart_id`, `customer_id`, `store_id`, item count, `cart_total` and `currency` as strings, and the voucher code if present. It never includes or logs the customer's email, name or phone: the notification service resolves contact details from `customer_id` itself. The event carries an idempotency key `cart_id:version` so a retry does not send a duplicate message.

> **Engineering judgment:**
> - **Return type.** `evaluateVoucherEligibility` returns `boolean`, because the brief's `Decimal` return type cannot express yes or no.
> - **Outbox.** Calling the notification service inside the database transaction would send messages for rows that later roll back, or lose messages if the commit succeeds and the call then fails. I specify a transactional outbox: the events are written in the same transaction as the status change and delivered by a separate relay. If the team has no outbox mechanism, the fallback is to emit after commit with the idempotency key. Escalated in section 9.
> - **No contact data in events.** Passing only `customer_id` keeps PII out of this service entirely.
> - **Concurrency.** Skip-locked row locking plus the version check stop two overlapping scans from notifying the same cart twice.
> - **Scan order.** The scan processes the oldest inactive carts first.

### 4.2 RecoveryTrackingService

**`handleOrderCompletion(orderId: string, customerId: string, requestingUserId: string)`**
1. **BOLA check first**: `requestingUserId` must equal `customerId`, otherwise throw `FORBIDDEN_RESOURCE` (403) before any data is read.
2. Find the customer's most recent cart with `recovery_status = 'notified'` (store-scoped).
3. If none, return without error (the order was not recovery-related).
4. If `now - abandonment_timestamp <= recoveryWindowHours` (24h), set `recovery_status = 'converted'` and `recovery_timestamp = now` (version-checked) and emit an analytics event with `orderId`.
5. If the window has passed, set `expired` instead (the expiry job simply has not reached it yet). Never mark converted outside the window.
6. Idempotent: a repeated call for the same order on an already converted cart changes nothing.

**`expireStaleRecoveries(batchSize?: number): Promise<{ expired: number }>`**
Marks `notified` carts with `abandonment_timestamp <= now - recoveryWindowHours` as `expired`. Runs in batches, each batch in its own transaction, until no stale carts remain. Safe to run repeatedly and to run concurrently with order completion thanks to the version check.

**`getRecoveryStatus(cartId: string, requestingUserId: string, storeId: string)`**
Loads the cart (store-scoped), then **BOLA check before returning anything**: `cart.customer_id` must equal `requestingUserId`, otherwise `FORBIDDEN_RESOURCE` (403). Returns `cart_id`, `recovery_status`, `abandonment_timestamp`, `recovery_timestamp`, and whether a voucher was issued (`has_voucher`), not the voucher code itself unless the caller is the owner.

> **Engineering judgment:**
> - **Order of checks.** BOLA before any lookup in `handleOrderCompletion`, as the brief says, and before returning data in `getRecoveryStatus`.
> - **Window enforced in code.** `handleOrderCompletion` checks the 24-hour window itself rather than trusting the expiry job's timing, so a late order is never counted as a recovery.
> - **Expiry in batches.** I gave `expireStaleRecoveries` a `batchSize` so it follows the same independent-batch rule as the scan.
> - **Admin access.** Admins do not bypass the owner check in `getRecoveryStatus`; they use the analytics endpoint instead. Escalated in section 9.

---

## 5. API endpoints

All routes require the JWT middleware (RS256 pinned, `exp`/`iat`/`nbf` validated, `401 TOKEN_EXPIRED` on failure). `customer_id` and `role` come from the token, never from the request body. Every write endpoint uses a whitelisting DTO (`whitelist: true`, `forbidNonWhitelisted: true`).

### 5.1 POST /scan/abandoned-carts
- **Access:** admin only. A non-admin token gets `403` with code `FORBIDDEN_ADMIN_ONLY`.
- **Request DTO `ScanAbandonedCartsDto`:** `batchSize` (optional integer, 1 to 1000, default 100), `cursor` (optional string, opaque).
- **Response 200:** `{ "processed": number, "nextCursor": string | null, "hasMore": boolean }`
- **Errors:** `400 VALIDATION_FAILED` (bad batchSize or cursor), `401 TOKEN_EXPIRED` / `UNAUTHORIZED`, `403 FORBIDDEN_ADMIN_ONLY`, `500 SCAN_BATCH_FAILED` with `{ code, processed, nextCursor }` where `nextCursor` is the last committed position.

### 5.2 GET /carts/:id/recovery
- **Access:** authenticated customer who owns the cart. BOLA check required.
- **Path:** `id` must be a UUID, else `400 VALIDATION_FAILED`.
- **Response 200:** `{ cartId, recoveryStatus, abandonmentTimestamp, recoveryTimestamp, hasVoucher }`
- **Errors:** `403 FORBIDDEN_RESOURCE` (cart belongs to another customer), `404 CART_NOT_FOUND`, `401`.

### 5.3 GET /analytics/recovery
- **Access:** admin only (`403 FORBIDDEN_ADMIN_ONLY` otherwise).
- **Query DTO `RecoveryAnalyticsQueryDto`:** `cursor` (optional), `limit` (optional integer, 1 to 100, default 50), `status` (optional enum filter).
- **Response 200:** `{ items: [...], nextCursor: string | null, hasMore: boolean }`. Each item: `cartId`, `recoveryStatus`, `cartTotal` (string), `currency`, `abandonmentTimestamp`, `recoveryTimestamp`, `hasVoucher`. No email, name or phone, and no `customer_id`.
- **Pagination:** cursor-based only. No offset, skip or page parameters; they are rejected by the whitelist.

### 5.4 Internal (not HTTP)
`handleOrderCompletion` is called by the order module when an order completes, and `expireStaleRecoveries` by a scheduled job. They have no public route.

> **Engineering judgment:**
> - **Error codes.** I added `SCAN_BATCH_FAILED` and `CART_NOT_FOUND` so no error is generic. `FORBIDDEN_ADMIN_ONLY` is used as the brief states.
> - **Failure response.** A failed scan returns the last committed cursor so an operator or scheduler can resume with it.
> - **Analytics shape.** I excluded `customer_id` from analytics rows as a privacy default; analytics rarely needs it.
> - **Voucher visibility.** The status endpoint returns a boolean `hasVoucher` rather than the code.

---

## 6. Batch processing specification

| Aspect | Rule |
|--------|------|
| Batch size | Configurable `batchSize` parameter (1 to 1000, default 100). A server-side maximum protects the database |
| Transactions | Each batch runs in **its own transaction** and **commits before the next batch begins**. A failure rolls back only the current batch |
| Restartability | The service returns the cursor of the **last successfully committed** batch. Passing it back resumes the scan with no gaps and no reprocessing |
| Cursor | The `id` (UUID) of the last row of the last committed batch. Matches the sort key of Index 3. Invalid cursors return `400 VALIDATION_FAILED` |
| `hasMore` | `true` if at least one more matching row exists after the last row of the batch (fetch `batchSize + 1` rows to know) |
| Idempotency | Re-running a batch is safe: rows already `notified` no longer match the `pending` filter, and the notification idempotency key (`cart_id:version`) prevents duplicate messages |
| Concurrency | Row locks with skip-locked plus the version check make overlapping scans safe |
| Termination | A single request may process more than one batch up to a configured `maxBatchesPerRequest` (default 10), then returns with `hasMore: true` so a long scan cannot hold one HTTP request open indefinitely |

> **Engineering judgment:**
> - **Per-request cap.** Without `maxBatchesPerRequest`, one call could run for hours and time out at the gateway. Returning `hasMore` lets a scheduler loop.
> - **Cursor is the last id.** A plain id cursor is simple to validate and stays stable while rows leave the `pending` set.

---

## 7. Edge cases and validation rules

### 7.1 Input validation
- `batchSize`: integer 1 to 1000; `limit`: integer 1 to 100; `cursor`: must decode to a valid timestamp and UUID.
- Path ids must be UUIDs.
- Unknown request fields are rejected (mass assignment prevention).
- Money values are decimal strings with at most 4 decimal places, never negative.

### 7.2 Business edge cases
| Case | Behaviour |
|------|-----------|
| Customer has several pending carts | Only the most recent (highest `created_at`) triggers recovery. Older ones are left `pending` and skipped. They are re-checked on every scan until the product team decides their fate (see judgment note and section 9, question 3) |
| Empty cart (`items` empty) or `cart_total` of 0 | Never flagged as abandoned; skipped. Marked `expired` so it leaves the scan |
| Customer returns and adds items before 30 minutes | `updated_at` moves forward and the cart is no longer matched by the scan |
| Customer returns after notification but before checkout | Status stays `notified`; an order within 24h converts it |
| Order completes after 24h but before the expiry job | `handleOrderCompletion` marks the cart `expired`, not `converted` |
| Order completion repeated for the same order | Idempotent, no second transition |
| Version conflict (another process changed the row) | Reload once and retry; if the status already changed, skip the row |
| Cart total at exactly the voucher threshold | No voucher (rule is "exceeds") |
| Scan interrupted mid-run | Resume with the returned cursor; committed batches are not repeated |
| Voucher service fails | The cart is still notified without a voucher, and the failure is logged without PII. The cart is not left in a half-processed state |
| Notification service fails | Event stays in the outbox and is retried; the cart status is not reverted |
| Cursor points past all data | Returns `{ processed: 0, nextCursor: null, hasMore: false }` |
| Currency differs from the threshold's currency | No voucher unless a threshold is configured for that currency |
| Invalid state transition (e.g. `converted` to `notified`) | Rejected with a domain error |

### 7.3 Security rules
- A valid JWT is not enough: owners only on `GET /carts/:id/recovery`, mismatch returns `403 FORBIDDEN_RESOURCE`.
- Admin endpoints return `403 FORBIDDEN_ADMIN_ONLY` for non-admin tokens.
- Logs contain cart ids, statuses, counts and batch sizes only. Never email, name, phone, voucher codes, unit prices or cart totals.
- No raw SQL; TypeORM query builder or repository methods only.

> **Engineering judgment:** the brief does not say what happens to older pending carts, empty carts, late orders, or service outages. I chose defaults that keep the scan finite and never over-count recoveries. Superseded carts are left `pending` (as instructed for the build), which means they are re-scanned on every run. Expiring them would skew analytics, so a `superseded` status is the cleaner fix; escalated in section 9.

---

## 8. External dependencies

All three are external and **must be mocked in tests**. Each is accessed through an interface (port) injected into the service.

| Dependency | Port | Used for | Failure handling |
|------------|------|----------|------------------|
| Notification service | `INotificationService.send(event)` | Email or push to the customer. Receives `customer_id`, not contact details | Retry from the outbox; never blocks a batch commit |
| Voucher generation service | `IVoucherService.generate(cartId)` | One-time voucher code | If it fails the cart is notified without a voucher |
| Analytics event log | `IAnalyticsLog.record(event)` | Recovery events: flagged, notified, converted, expired | Retry from the outbox; failures never fail the scan |

Configuration (environment variables, no hardcoded values or secrets): `ABANDONMENT_INACTIVITY_MINUTES` (30), `RECOVERY_WINDOW_HOURS` (24), `VOUCHER_THRESHOLD_<CURRENCY>` (decimal string), `SCAN_MAX_BATCH_SIZE` (1000), `SCAN_MAX_BATCHES_PER_REQUEST` (10), `JWT_PUBLIC_KEY`, `JWT_ISSUER`, `JWT_AUDIENCE`.

### Test plan (summary)
Minimum 8 tests for this feature; each independent with no shared state, and all three external ports mocked:
1. Cart inactive for 30+ minutes is flagged and notified.
2. Cart inactive for less than 30 minutes is not flagged.
3. Voucher attached when `cartTotal` exceeds the threshold (Decimal comparison).
4. No voucher at exactly the threshold.
5. Multiple pending carts for one customer: only the most recent triggers.
6. Order within 24h marks the cart `converted`.
7. Order after 24h marks the cart `expired`, not converted.
8. `expireStaleRecoveries` expires notified carts older than 24h.
9. Batch commits independently: a failure in batch 2 leaves batch 1 committed, and the returned cursor resumes correctly.
10. **BOLA:** user A's token on user B's cart returns `403 FORBIDDEN_RESOURCE`.
11. **Admin 403:** non-admin token on `POST /scan/abandoned-carts` returns `403 FORBIDDEN_ADMIN_ONLY`.
12. Expired token returns `401 TOKEN_EXPIRED`.

> **Engineering judgment:** I abstracted every external call behind an interface so tests need no network, and listed 12 tests (4 more than the minimum) to cover BOLA, the admin check, the 24-hour boundary and batch restart.

---

## 9. Assumptions and open questions to escalate to the product team

### Assumptions
1. A cart row exists in `abandoned_cart` for each active cart, created by the cart module, and the cart module updates `updated_at` on every change.
2. "Inactive" means no cart change for 30 minutes (server time, UTC).
3. The 24-hour window starts at `abandonment_timestamp` (the time the cart was flagged and notified).
4. The caller of `handleOrderCompletion` is the authenticated customer (or the order module acting with that customer's identity).
5. Customer contact details are held by the notification service and resolved from `customer_id`.
6. The JWT carries `sub` (customer id), `store_id` and `role`.

### Open questions
1. **`store_id`:** may we add `store_id` to the entity? The brief omits it, but CLAUDE.md requires it on customer-facing queries.
2. **Inactivity field:** can the cart module provide a dedicated `last_activity_at`, so we do not rely on `updated_at`?
3. **Superseded carts:** should older pending carts of the same customer be `expired`, or should the enum get a `superseded` value so analytics are not skewed?
4. **What counts as a conversion:** any completed order by the customer in the window, or only an order containing the abandoned cart's items?
5. **Window start:** should the 24 hours run from the flag time or from the moment the notification is actually delivered?
6. **Voucher rules:** is the threshold per currency? Expiry date and value of the voucher? Can one customer receive several vouchers across several carts?
7. **Channel choice:** email or push, and who decides (customer preference, or our service)?
8. **Outbox:** does the platform provide a transactional outbox, or should we emit events after commit?
9. **Admin read access:** may admins or support staff read any cart's recovery status, or only the owner?
10. **Notification limits:** is there a cap on how many abandonment messages one customer may receive in a period?
11. **Data retention:** how long do terminal carts (`converted`, `expired`) stay in the table, and what is the analytics retention?
12. **Scan schedule:** who triggers `POST /scan/abandoned-carts`, how often, and with what batch size?

> **Engineering judgment:** the assumptions are the ones that most change the design if wrong (items 1, 3 and 4). I listed the questions in order of impact so the product team can answer the first few before development starts.


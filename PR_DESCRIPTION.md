# PR: Cart Abandonment Recovery System and Inventory remediation

## Summary

This PR delivers the Cart Abandonment Recovery System for RetailEdge: a batch scan that flags carts inactive for 30 minutes, notifies the customer with an optional one-time voucher when the cart total exceeds a configurable threshold, and tracks whether the customer buys within 24 hours (converted) or not (expired). It matters because abandoned carts are recoverable revenue, and the feature needs to be correct with money (Decimal, never float) and safe with customer data (BOLA checks, no PII in logs). Modules delivered: the `AbandonedCart` entity and repository, the detection service, the recovery tracking service, the cart API controller with an RS256 JWT middleware, and an 8-case Jest suite. The PR also includes the earlier remediation of the Inventory module (entity, repository, service, controller, DTOs) to the CLAUDE.md standards, and `SPEC.md` for the cart feature.

## AI Tool Disclosure

**Claude invocation methods used**
- Claude Code in the VS Code extension chat: used for the whole build. It produced `SPEC.md`, the inventory remediation, the cart entity, repository, both services, the controller, the tests and the documents.
- `claude` (CLI, started inside `retailedge-backend`): used to show Claude Code running in the project directory.
- `claude --continue` / `claude --resume`: **author to confirm.** Replace this line with what each produced if you used them, or "not used; the build ran in one session".

**Accepted as-is**
- The decimal transformer, the Winston logger setup and the `AppError` class (a coded error type with HTTP mapping in the controllers).
- The in-memory repository test double and the test fixtures using `Decimal` for all money.
- The `ScanTriggerDto` validators (`@IsInt @Min(1) @Max(1000)`, `@IsUUID` cursor).

**Overridden or corrected**
- The prompt asked the detection scan to use the `(customer_id, recovery_status, created_at)` index. That index starts with `customer_id`, so it cannot serve a scan across all customers. It is used for per-customer lookups, and a partial index on `(id, updated_at)` where status is pending serves the scan.
- `getRecoveryStatus` was specified with two arguments. A third (the caller's store) was added so a cart from another store is also rejected with 403 `FORBIDDEN_RESOURCE`.
- After review, the JWT middleware gained issuer and audience verification, the inventory stock update was scoped by store in its WHERE clause, and the inventory DTOs got a `@Max(2147483647)` bound to match the Postgres `int` range. Without these, the middleware would accept a validly signed token meant for another service, and an oversized quantity would reach the database and fail there.
- The analytics endpoint returns summary rows (no customer or session identifiers) instead of full `AbandonedCart` records.

**AI-generated vs hand-written (estimate)**
About 95% AI-generated and 5% hand-written. The hand-written parts are the prompts, project setup, README, review decisions and the post-review hardening edits listed above. Adjust this to your own honest estimate.

**How CLAUDE.md improved the output**
The first, unreviewed inventory code used `@Column("float")` for price, accepted `data: any`, and had no ownership check. With CLAUDE.md in the project, the cart entity came out with `DECIMAL(12,4)` and a Decimal transformer, a `@VersionColumn`, indexes declared with comments, and services that use injected repositories instead of the database. The "never float" and "no raw SQL" rules were applied without being repeated in each prompt.

**How the four security rules were verified, and what would have happened without them**

| Rule | How it was verified | Without the CLAUDE.md rule |
|------|---------------------|----------------------------|
| JWT algorithm pinned to RS256 | Code review of `src/auth/jwt.middleware.ts`: header `alg` is checked, then `verify()` runs with `algorithms: ["RS256"]`. Test 8 runs a real RS256 token through it. **No automated test yet for `alg: none` or HS256.** | The first inventory code had no JWT check at all. A typical generated middleware calls `jwt.verify(token, secret)` with no algorithm list, which allows `alg: none` or an HS256 token signed with the public key. |
| DTO whitelisting | `validateDto` runs `whitelist` and `forbidNonWhitelisted`; the scan body and the inventory bodies use DTO classes. **No automated test yet.** | The first inventory service took `data: any` and saved it, so a client could set `id`, `price` or `stock` (mass assignment). |
| Token expiry (`exp`, `iat`, `nbf`) | Code review: `exp` and `nbf` are checked by `verify()`, and all three claims must be present and consistent, otherwise 401 `TOKEN_EXPIRED`. **No automated test yet.** | Generated middleware usually checks the signature only, so an expired or not-yet-valid token would still be accepted. |
| BOLA | Unit test 7 (customer A on customer B's cart returns `FORBIDDEN_RESOURCE` and no data) and code review of every by-ID path. | The first inventory code returned any record to any caller. A valid token would have been enough to read another customer's cart and voucher status. |

## Testing

`npx jest`: 8 tests, 8 passing. External services (notification, voucher, analytics) are mocked; each test builds its own fixtures with no shared state.

| # | Test | Covers |
|---|------|--------|
| 1 | should flag cart as abandoned after 30 minutes of inactivity | Detection scan; status becomes `notified`; `abandonment_timestamp` set; notification sent; logs contain the cart id but not the customer id |
| 2 | should generate a voucher when cart total exceeds the threshold | `evaluateVoucherEligibility` returns true (Decimal 150.00 vs 100.00); `generateVoucher` returns a non-empty code |
| 3 | should NOT generate a voucher when cart total is below the threshold | `evaluateVoucherEligibility` returns false (Decimal 50.00 vs 100.00) |
| 4 | should mark recovery as converted when order completed within 24 hours | `handleOrderCompletion` inside the window sets `converted` and `recovery_timestamp` |
| 5 | should mark recovery as expired when 24-hour window has lapsed | `expireStaleRecoveries` marks a 25-hour-old notified cart `expired` and returns the count |
| 6 | should only trigger recovery for the most recent cart when customer has multiple abandoned carts | Newer cart notified, older cart stays `pending` |
| 7 | should return 403 when customer A token attempts to access customer B cart recovery status | **BOLA test**: `FORBIDDEN_RESOURCE`, no data returned |
| 8 | should return 403 with FORBIDDEN_ADMIN_ONLY when non-admin token calls the scan trigger endpoint | **Admin 403 test**: real HTTP request with a real RS256-signed token returns 403 and `{ error: 'FORBIDDEN_ADMIN_ONLY' }` |

**Confirmed:** the BOLA test (7) and the admin 403 test (8) are both included.

**Known gaps**
- No integration test against a real PostgreSQL database. The CHECK constraints, partial indexes, skip-locked queries and version-checked updates have only been type-checked, not executed.
- No test for batch restartability (cursor resume) or for a failed batch rolling back. The in-memory repository does not simulate rollback.
- No JWT negative tests: `alg: none`, HS256, expired token (`TOKEN_EXPIRED`), `nbf` in the future, wrong issuer.
- No test that the DTO whitelist rejects unknown fields.
- No tests for the analytics endpoint's cursor paging, the voucher being attached to the cart, the version-conflict path, or the empty-cart branch.
- The Inventory module has no tests.

## Risks and Trade-offs

1. **Notifications are sent after the batch commits, with no outbox.** If the commit succeeds and the notification service fails, the cart is already `notified` and the customer is never contacted. The failure is logged, and an idempotency key (`cartId:version`) makes retries safe, but nothing retries yet. A transactional outbox would close this gap.
2. **Voucher generation runs inside the batch transaction.** A slow voucher service would hold row locks and a connection for the length of the call. It relies on the voucher service returning the same code for the same cart id.
3. **Older pending carts are never closed.** Only a customer's newest cart is processed; older ones stay `pending` and are re-checked on every scan, so scan cost grows with them. A `superseded` status (open question in `SPEC.md`) would fix it.
4. **Inactivity is measured on `updated_at`.** The cart module must touch it on every change, or the 30-minute rule is wrong. A dedicated `last_activity_at` is recommended.
5. **Optimistic locking skips conflicts instead of retrying them.** A cart changed by another process mid-scan is skipped and picked up on the next scan. That is safe, but delays notification by one scan interval.
6. **Nothing wires the app together yet.** There is no `server.ts`, so the routers are not mounted, and the JWT public key, issuer and audience must be supplied through configuration.

## Self-Review Checklist

- [x] No hardcoded secrets or PII in code (the JWT key, issuer and audience come from configuration; tests generate their own key pair)
- [x] All inputs validated via class-validator (request bodies use DTOs; path ids use `isUUID`; the analytics `limit` and inventory `productId` are checked by hand, not through a DTO class)
- [x] Error handling uses specific error codes, not catch-all (unknown errors map to `INTERNAL_ERROR` with a fixed message)
- [x] Code follows all CLAUDE.md standards (TypeORM index and CHECK `where` fragments are written as strings in decorators, which is the TypeORM API and not raw SQL)
- [ ] All Claude output reviewed before accepting (author to confirm after reading every file)
- [x] Tests cover happy path, edge cases, and error scenarios (see the gaps listed under Testing)
- [x] JWT algorithm pinned to RS256, `alg: none` rejected (implemented in middleware; no automated negative test yet)
- [x] All write endpoints use DTO whitelisting, no direct `req.body` binding
- [x] Token expiry claims (`exp`, `iat`, `nbf`) validated in middleware (no automated test yet)
- [x] BOLA check on all resource fetch endpoints
- [x] Decimal type used for all monetary values, no float
- [x] Cursor-based pagination on all list endpoints

## Peer Review Simulation

**Comment 1 (security, BOLA): `src/cart/recovery-tracking.service.ts`, `handleOrderCompletion`**
*What should change:* The ownership check compares two arguments, `requestingUserId !== customerId`, so it is only as strong as the caller. If the order module passes the same variable twice, the check always passes. Derive the identity from the verified token context (pass the `AuthContext`, not two strings), and also scope `findLatestNotifiedByCustomer` by `store_id`.
*Why it matters:* The lookup finds a cart by `customer_id` alone. A customer who shops in two stores could have an order in one store convert (or expire) a cart in the other, and a caller who controls the arguments could close another customer's recovery. This is the kind of authorisation bug that passes every "valid token" test and is invisible without an explicit rule.

**Comment 2 (reliability): `src/cart/cart-abandonment-detection.service.ts`, `processBatch` / `maybeGenerateVoucher`**
*What should change:* The voucher service call happens inside `runInTransaction`, while the batch rows are locked. Generate vouchers before opening the transaction, or write the voucher request to an outbox and fulfil it after commit.
*Why it matters:* A slow or hung voucher service would hold row locks and a database connection for up to the batch size times the call latency, blocking other scans and exhausting the pool. Network calls do not belong inside a database transaction.

**Comment 3 (tests): `tests/cart-abandonment.test.ts`**
*What should change:* Add tests for the cursor restart (run with `batchSize` 1, then resume from `nextCursor`), a failed second batch leaving the first committed, and JWT rejection cases (`alg: none`, expired token returning 401 `TOKEN_EXPIRED`). The in-memory repository should also simulate rollback so batch independence can be tested.
*Why it matters:* Restartability and token validation are the two claims this feature makes about being safe to run in production, and today they are verified only by reading the code.

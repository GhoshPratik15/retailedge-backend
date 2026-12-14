# CLAUDE.md — RetailEdge Backend

Standing instructions for Claude Code. Read at the start of every session. These rules are mandatory unless the user explicitly overrides them.

## 1. Technology Stack

- Runtime: Node.js 20
- Language: TypeScript 5, `strict` mode
- Framework: Express.js
- ORM: TypeORM
- Database: PostgreSQL
- Auth: JWT, RS256
- Validation: class-validator
- Logging: Winston
- Testing: Jest (ts-jest)

## 2. Architecture — Layered (mandatory for every feature)

| Layer      | Responsibility            | Must NOT                                  |
|------------|---------------------------|-------------------------------------------|
| Model      | TypeORM entity only       | Contain logic or HTTP/service imports     |
| Repository | Data access only          | Contain business logic                    |
| Service    | Business logic only       | Import HTTP (Express) or DB (TypeORM) code |
| Controller | HTTP handling only        | Import DB code or repositories directly   |

Dependency direction: Controller → Service → Repository → Model. Services receive repositories via injection (interfaces), never `DataSource`/`EntityManager`.

Layout: `src/<feature>/{model,repository,service,controller,dto}` — features live under `src/inventory` and `src/cart`; tests in `tests/`.

## 3. Retail Domain Rules

- All monetary values (`unit_price`, `cart_total`, discounts) MUST use `Decimal` (decimal.js). NEVER use `float` or `number` for money.
- Currency is stored as `DECIMAL(12,4)` in the database (use a TypeORM transformer to/from `Decimal`).
- `store_id` MUST be included in all inventory and customer-facing queries.
- `customer_id` MUST be validated against the authenticated user before any data access.
- Customer PII (email, name, phone) MUST NEVER appear in log output.
- Negative stock levels are prohibited — enforce with a DB `CHECK (stock >= 0)` constraint AND service-layer validation.

## 4. Security Rules

### JWT
- Algorithm MUST be explicitly pinned to `RS256` (`algorithms: ['RS256']`). Never use HS256 or allow `alg: none`.
- Middleware MUST validate `exp`, `iat`, and `nbf` claims. Return `401` with code `TOKEN_EXPIRED` if `exp` is invalid.
- Any JWT without a pinned algorithm MUST be rejected at the middleware layer.

### DTO Whitelisting
- ALL write endpoints (POST, PUT, PATCH) MUST use a DTO class that explicitly whitelists fields.
- Direct model binding from `req.body` is PROHIBITED.
- Mass assignment MUST be prevented on every write endpoint (e.g. `whitelist: true`, `forbidNonWhitelisted: true`).

### Broken Object Level Authorisation (BOLA)
- Every endpoint that fetches a resource by ID MUST verify the requesting user owns that resource.
- A valid JWT alone is NOT sufficient — the ownership check is mandatory.
- Cross-customer data access MUST return `403` with code `FORBIDDEN_RESOURCE`.

## 5. Performance Rules

- All list endpoints MUST use cursor-based pagination: `cursor` + `limit` in the request; `nextCursor` + `hasMore` in the response.
- `offset` / `skip` / `page`-based pagination is PROHIBITED.
- The abandonment detection scan MUST accept a configurable `batchSize`.
- Each batch MUST commit independently in its own transaction.
- The scan MUST be restartable from the last successfully processed cursor.

## 6. Database Indexes

- Declare all indexes in BOTH `SPEC.md` and the ORM model definitions.
- For each index specify: column(s), index type (B-tree, composite, or partial), and the query it supports.
- Minimum 2 indexes per feature.

## 7. Testing Expectations

- Minimum 8 test cases for the Cart Abandonment feature.
- Mock all external services (notification, voucher, analytics).
- Every test MUST be independent — no shared state.
- MUST include a BOLA test: user A's token accessing user B's resource returns `403`.
- MUST include an admin `403` test: a non-admin token on an admin-only endpoint returns `403`.

## 8. Prohibited Patterns

- No hardcoded secrets, API keys, or credentials.
- No raw SQL strings — use the TypeORM query builder or repository methods only.
- No `console.log` — use the Winston logger.
- No `float` or `number` type for monetary values.
- No catch-all error handlers without specific error codes.

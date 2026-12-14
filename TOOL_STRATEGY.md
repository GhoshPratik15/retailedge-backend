# TOOL_STRATEGY.md — Claude Code tool strategy for the RetailEdge assessment

## 1. Feature Usage Log

Entries are drawn from this assessment. Where a column says **(confirm)**, check it against what you actually did before submitting.

| # | Where in the case study | Claude Code feature / invocation method | Why this method over another | What was produced, and was it accepted, modified or rejected? |
|---|-------------------------|-----------------------------------------|------------------------------|---------------------------------------------------------------|
| 1 | Project setup: Node.js and TypeScript install, folder scaffold | Claude Code VS Code extension chat, running shell commands for me | The setup was a sequence of terminal commands whose failures needed diagnosing (a dependency conflict between TypeScript 7 and ts-jest). Having the agent run and read the output was quicker than copying errors back and forth. | Folder structure, `package.json`, installed packages. **Modified:** my first install resolved TypeScript 7.0.2, which ts-jest does not support, so it was pinned to 6.0.3. |
| 2 | CLAUDE.md creation | Claude Code VS Code extension chat | CLAUDE.md is a file the tool reads at the start of every session, so writing it from a structured prompt in the chat put the project rules where later sessions would load them automatically. | `CLAUDE.md` with eight sections (stack, layering, retail rules, security rules, performance, indexes, testing, prohibited patterns). **Accepted** with a small addition: a dependency direction line and a feature layout under Architecture. |
| 3 | Unreviewed inventory generation (Phase 3) | Claude Code VS Code extension chat, with the exact low-effort prompt | The exercise needed a realistic first-draft output. A single short prompt, saved without review, shows what the tool produces when the instructions are thin. | `inventory.model.ts` and `inventory.service.ts`. **Accepted unchanged on purpose**, then reviewed. They used a float price, `data: any`, no authentication, no store scoping and no error codes. |
| 4 | Inventory security and architecture review (Phase 4) | Claude Code VS Code extension chat with the inventory files open and attached as context | The review prompts named seven specific checks, so attaching the files and asking for a severity-ranked list gave a structured finding table. A human pass was then needed for what the AI missed. | `REVIEW.md` with 12 findings (severity, location, impact, fix), plus response 3A. **Modified:** I re-categorised findings and added the lost-update race, which the checklist prompt did not ask about. |
| 5 | Inventory remediation and `SPEC.md` (Phases 5 and 6) | Claude Code VS Code extension chat; the prompt pointed at `CLAUDE.md` and `SPEC.md` | Multi-file changes with a type-check afterwards suit an agent that can read the rules file, write several files and run `tsc`. The proposed file changes could be reviewed before accepting. | Entity, repository, service, controller, DTOs and JWT middleware for inventory, and the cart `SPEC.md`. **Modified after review:** issuer and audience verification, store-scoped updates and `@Max` bounds were added. |
| 6 | Cart Abandonment build, tests and PR documents (Phases 7 and 8) | Claude Code VS Code extension chat, one prompt per file (entity, detection service, recovery service, controller, tests); the `claude` CLI was started in the project folder for the session screenshot. `claude --continue` / `claude --resume`: **(confirm)** state whether used. | One file per prompt kept each output small enough to review. Later prompts could rely on earlier files already being in the session. Running the Jest suite after generation gave an objective check, not just a read-through. | Eight cart files and 8 passing tests, plus `PR_DESCRIPTION.md`. **Modified:** the scan uses a partial index instead of the customer-first index requested, `getRecoveryStatus` gained a store argument, and the analytics endpoint returns summaries, not full records. |

## 2. Scenario Responses

**1. Understanding a legacy 600-line cart service before modifying it for abandonment logic.**
Use plan mode (read-only) with an Explore-style read of the file and its callers, and ask for a written summary of the methods, data flow and side effects before any edit. Reading without write access means nothing can be changed by accident, and the summary gives a checkable description to confirm against the code before the abandonment logic is added.

**2. Adding cursor-based pagination consistently across 10 existing list endpoints in one session.**
Put the pagination rule in CLAUDE.md (`cursor` and `limit` in, `nextCursor` and `hasMore` out, no offset), then ask for a plan, implement one endpoint as the reference, and repeat the same pattern for the other nine while tracking them in a checklist. One session keeps the pattern and the shared types in context, so all ten come out the same. If the session is interrupted, `claude --continue` resumes it with that context intact.

**3. Verifying that a discount calculation handles Decimal currency values correctly and never uses float.**
Write Jest tests with Decimal fixtures at the awkward values (10.1 + 0.2, a total exactly at the threshold), run them, and use a content search over the module for `number`, `parseFloat` and `Number(` applied to money. Tests prove behaviour and the search proves absence of float. Asking Claude to "check it" without running either only gets an opinion.

**4. Enforcing that all engineers on the team get retail-domain-aware output automatically across all sessions.**
Commit `CLAUDE.md` at the repository root with the retail rules (Decimal money, `store_id` scoping, no PII in logs), and back the critical ones with hooks in the project `settings.json` that run automatically. CLAUDE.md is read at the start of every session, so every engineer gets the rules without having to remember a prompt. Hooks make the most important rules enforced by the harness rather than left to the model's discretion.

**5. Reviewing AI-generated JWT authentication middleware for algorithm pinning and token expiry vulnerabilities before it reaches production.**
Run the security-review skill on the diff in a fresh session or a separate subagent, give it the exact checks (pinned algorithm, `alg: none` rejected, `exp`, `iat` and `nbf` validated, issuer and audience), and require negative tests for each. A fresh reviewer is not anchored on the author's reasoning, and tests that send a forged `alg: none` token and an expired token turn "looks right" into evidence.

**6. Generating boilerplate repository layer code for 4 new data models consistently with DTO whitelisting.**
Define the repository and Data Transfer Object pattern once as a reusable template (a project skill or custom slash command, together with the CLAUDE.md layering rule), then generate the four models from it, optionally in parallel with subagents. A shared template makes the four outputs structurally identical, and the whitelisting rule travels with the template instead of depending on each prompt repeating it.

## 3. Security Review: three AI-specific risks

### Risk 1: JSON Web Token algorithm confusion
**Description.** A JSON Web Token carries a header that names the algorithm used to sign it. If the verifying code reads that algorithm from the token instead of fixing it, an attacker can set the algorithm to `none` (no signature at all) or switch an asymmetric RS256 token to HS256 and sign it using the public key as the shared secret. AI tools often generate `jwt.verify(token, key)` without an algorithm list because it is the shortest working example.
**Impact in a retail system.** An attacker could forge a token for any customer or an administrator. They could then read other customers' carts and voucher status, trigger the abandonment scan, change stock levels or prices, and delete inventory.
**Mitigation applied.** `src/auth/jwt.middleware.ts` decodes the header and rejects any token whose algorithm is not RS256, then calls `verify()` with `algorithms: ["RS256"]`. It also requires `exp`, `iat` and `nbf`, and checks issuer and audience. Configuration supplies the public key, so no secret is in the code. Test 8 runs a real RS256 token through it; automated tests for `alg: none` and HS256 are still a gap.

### Risk 2: Mass assignment through missing Data Transfer Object whitelisting
**Description.** When a request body is bound straight onto a model or saved directly, a client can include extra fields (an `id`, a `price`, a status or a store) that overwrite properties the client should never control. AI-generated code does this readily, because `repo.save(req.body)` is the shortest implementation.
**Impact in a retail system.** A customer or a compromised client could set a product price to zero, set stock to a large number, move a record to another store, or flip a cart's recovery status to `converted`. These create financial loss and corrupt inventory and analytics.
**Mitigation applied.** Every write endpoint uses a Data Transfer Object class with explicit validators, run through `validateDto` with `whitelist: true` and `forbidNonWhitelisted: true`, so unknown fields are rejected instead of ignored. `store_id` is never accepted from the body; it comes from the verified token. A test that proves unknown fields are rejected is still a gap.

### Risk 3: Broken Object Level Authorisation
**Description.** The code confirms who the caller is (authentication) but never checks that the caller is allowed to access the specific record named in the request. A valid token is treated as enough. AI tools write correct authentication code, but ownership checks need knowledge of the data model and the business, so they are left out unless explicitly required.
**Impact in a retail system.** Any logged-in customer could change an identifier and read another customer's abandoned cart, its totals and its voucher, or act on another store's inventory. That exposes private shopping data and lets someone use another customer's one-time voucher.
**Mitigation applied.** `getRecoveryStatus` and `handleOrderCompletion` compare the cart's customer with the verified identity and throw `FORBIDDEN_RESOURCE` (HTTP 403) on a mismatch, and inventory operations compare the record's store with the token's store. Test 7 proves a customer A token on customer B's cart returns 403 and no data. A review comment still flags that `handleOrderCompletion` trusts two caller-supplied strings and lacks store scoping.

## 4. Limitations Encountered

### Limitation 1 (retail-specific): float used for money
- **What I prompted:** "Generate an Inventory model and an Inventory service with create, update-stock, get-by-product, and delete functions. Use a database."
- **What Claude produced:** a `price` column declared as `float` and typed as a JavaScript `number`, with stock accepting any number including negatives.
- **How I detected it:** reading the generated model in the review step and checking it against the CLAUDE.md retail rules. The code compiled and ran, so nothing failed.
- **How I fixed it:** the remediation used a `DECIMAL(12,4)` column with a Decimal transformer, decimal strings in the Data Transfer Objects, a `CHECK (quantity_on_hand >= 0)` constraint and service-level validation.
- **What I would do differently:** state the money rule in the very first prompt as well as in CLAUDE.md, and add an automated check (a test or search) for `float` and `number` on price fields so it is caught without a manual read.

### Limitation 2 (security): authentication without ownership, and an incomplete middleware
- **What I prompted:** the Step 9 and Step 14 prompts asked for a JWT middleware that pins RS256 and validates `exp`, `iat` and `nbf`, and for a BOLA check in the services.
- **What Claude produced:** a middleware that pinned the algorithm and checked the three time claims, but did not verify issuer or audience, so a validly signed token meant for another service would be accepted. The recovery service's ownership check also compared two caller-supplied strings and looked carts up by customer alone, with no store scope.
- **How I detected it:** a post-generation review of the middleware against the token checks, and the peer review simulation of the services, asking who can call this and what stops them naming someone else's record.
- **How I fixed it:** issuer and audience verification were added to the middleware, store scoping was added to by-ID operations, and `getRecoveryStatus` now takes the caller's store. The `handleOrderCompletion` weakness is recorded as a review comment to fix, not yet fixed.
- **What I would do differently:** list issuer, audience and store scoping in CLAUDE.md alongside the pinned algorithm, and write the negative tests (wrong audience, cross-store access, `alg: none`) before accepting the middleware.

### Limitation 3 (incomplete or incorrect output): index and dependency instructions that did not hold up
- **What I prompted:** the detection-service prompt said to scan using the composite index on `(customer_id, recovery_status, created_at)`. Separately, the setup commands installed TypeScript without a version.
- **What Claude produced and what happened:** the requested index starts with `customer_id`, so it cannot serve a scan across all customers, and the first install resolved TypeScript 7.0.2, which ts-jest does not support, so the follow-up package install failed.
- **How I detected it:** reasoning about the index's leading column against the query it was meant to serve, and reading the `ERESOLVE` error from the failed install.
- **How I fixed it:** a partial index on `(id, updated_at)` where the status is pending serves the scan, the customer-first index serves per-customer lookups, `SPEC.md` was updated to match, and TypeScript was pinned to 6.0.3.
- **What I would do differently:** ask Claude to explain which index each query will use before generating code, pin tool versions in the first setup command, and re-run the type-check and tests after every dependency change.

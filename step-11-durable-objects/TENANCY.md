# Multi-Tenancy Decision Record

This document explains the isolation model chosen for Stockroom's MCP server, compares the alternatives, and lists every place in the codebase that touches company data so you can verify — and later extend — the tenant boundary.

---

## What "tenant" means here

Stockroom sells its AI back-office software to small distributors and retailers. Each customer is a **tenant**: a company with its own users, products, orders, and customers. When Alice at Acme Corp calls `list_orders`, she must see only Acme's orders — never Globex's, even though both companies live in the same database.

Three rules follow from this:

1. **The company comes from the verified token only.** No tool, resource, or prompt ever takes a company ID as input. The user chose their company when they signed in; the signed token carries that choice.
2. **Membership is re-checked on every request.** A user removed from an org stops seeing its data on the next call, not the next login.
3. **Every database transaction is scoped to one company.** A query that forgets to scope itself returns zero rows — it never leaks another company's data.

---

## Three isolation models

Postgres and Neon give you three ways to keep tenants apart. Here is how they compare on the dimensions that matter for a client-ready product.

### Model A — Shared schema with row-level security

One Neon project, one set of tables (`products`, `orders`, etc.), all tenants in the same rows. Every business table has an `org_id TEXT NOT NULL` column. A Postgres GUC variable (`app.tenant_id`) is set at the start of every transaction; RLS policies enforce that only rows whose `org_id` matches that variable are visible or writable.

| Dimension | How it plays out |
|-----------|-----------------|
| **Isolation** | Database-engine level. The `tenant_isolation` policy on every table reads `current_setting('app.tenant_id', true)`. If the GUC is not set, `current_setting` returns `NULL`; `org_id = NULL` is never true; the query returns zero rows. The server fails closed rather than open. `FORCE ROW LEVEL SECURITY` means even the table owner — the migration user — is subject to the policy, not just the connector role. |
| **Cost** | One Neon project. All tenants share the compute and storage bill. At dozens or hundreds of SMB customers, this is by far the cheapest option. |
| **Migrations** | Run once against the branch; every tenant picks up the change automatically. No per-tenant migration loop. |
| **Noisy neighbours** | A tenant running a heavy analytical query shares CPU and I/O with everyone else. Neon autoscales, but there is no per-tenant isolation of resources. |
| **Backups** | Neon's point-in-time recovery (PITR) covers the whole project. You cannot restore one company to yesterday without also rolling back every other company. |
| **Compliance** | All tenants' data lives in the same Postgres tables and the same Neon region. GDPR data residency (e.g., EU data must stay in the EU) is hard to satisfy without moving the whole project. Acceptable for most SMBs; not for regulated enterprise customers. |

**How the guarantee works in this server:**

```
forTenant(pool, orgId, fn)
  → BEGIN
  → SELECT set_config('app.tenant_id', orgId, true)   -- transaction-local
  → fn(client)   -- all queries here see only orgId's rows
  → COMMIT
  -- GUC is cleared automatically when the transaction ends.
  -- The pooled connection never carries one company's context into the next request.
```

The `true` in `set_config(..., true)` makes the setting **transaction-local**: it is cleared as soon as the transaction commits or rolls back. A pooled connection returned to the pool carries no tenant context.

### Model B — Schema per tenant

One Neon project; one Postgres schema per company (e.g., `acme.products`, `globex.orders`). The `search_path` is set to the tenant's schema at connection time. No `org_id` column is needed because the schema itself is the namespace.

| Dimension | How it plays out |
|-----------|-----------------|
| **Isolation** | Schema namespace within the same Postgres process. Better than a shared table with no RLS; weaker than a separate process. |
| **Cost** | Same as Model A — one project. Schema management adds minor operational overhead. |
| **Migrations** | Every schema must be migrated individually. With 100 tenants you run each migration 100 times; with 1,000 tenants this becomes a maintenance job in its own right. |
| **Noisy neighbours** | Same as Model A — shared compute. |
| **Backups** | Neon PITR covers the whole project; you cannot restore a single schema. |
| **Compliance** | Data is still in the same Postgres process and the same Neon region. Marginally better logical separation, not better physical separation. |

**Why we don't use it:** Schema-per-tenant multiplies migration complexity without meaningfully improving isolation over RLS. It also does not fit Neon's branching model well — a Neon branch contains all schemas, so you cannot branch a single tenant. The added cost (N × migration runs, search-path bugs) is not worth the marginal isolation benefit.

### Model C — Dedicated Neon database per tenant

Each tenant gets its own Neon branch or project. The server connects to the right database based on the tenant's tier, resolved from a KV config key.

| Dimension | How it plays out |
|-----------|-----------------|
| **Isolation** | Full process isolation. Separate Postgres compute, separate WAL, separate connection pool. One tenant's runaway query cannot affect another. |
| **Cost** | Neon charges per project. At 10 enterprise tenants this is manageable; at 100 it is significant. Reserve for enterprise accounts that pay for the isolation. |
| **Migrations** | Must run against every tenant database. You need a migration orchestrator — a script that iterates over all tenant connection strings and applies unapplied migrations. |
| **Noisy neighbours** | None. The tenant owns its entire Postgres process. |
| **Backups** | Per-tenant PITR. You can restore Acme to yesterday without touching Globex. This is often a contractual requirement for enterprise customers. |
| **Compliance** | Easiest to satisfy. Each tenant's Neon project can be placed in a specific region. GDPR, HIPAA, and financial-services data-residency requirements can all be met per tenant. |

---

## Recommendation

| Tier | Model | When |
|------|-------|------|
| **Shared** | Model A — shared schema + RLS | Default for all companies. All SMB customers on Stockroom's standard plans. |
| **Enterprise** | Model C — dedicated Neon database | Large customers who need compliance guarantees, contractual isolation, per-tenant PITR, or GDPR data residency. Charged at a higher plan tier to cover the per-project Neon cost. |

**The golden rule: tools are tier-unaware.**

The `tenant.ts` module resolves the tenant context (including tier) once per request and returns a pool connected to the right database. Tools call `forTenant(pool, orgId, fn)` identically whether the company is on the shared tier or the enterprise tier. Tier routing is an infrastructure decision; it must never leak into business logic.

```
Bearer token
  → verifyMcpToken()                      src/auth.ts    → userId
  → resolveTenant(env, userId)             src/index.ts  → { orgId, role, tier }
  → tenant.ts picks pool for tier
      shared tier:    env.HYPERDRIVE.connectionString   (shared Neon via Hyperdrive)
      enterprise tier: KV key org:<orgId>:db  →  dedicated connection string
  → createServer(env, userId, orgId, role, pool)
      → tools call forTenant(pool, orgId, fn)
          → Postgres GUC app.tenant_id = orgId
          → RLS: org_id = current_setting('app.tenant_id', true)
```

---

## Tenant data touchpoint audit

Every place in the server that reads or writes company data, with how it gets its tenant context today and what step-07 changes.

### Auth and routing

| # | Layer | File | How orgId arrives | Tenant-scoped? | Step-07 change |
|---|-------|------|--------------------|----------------|----------------|
| 1 | Token validation | `src/auth.ts:verifyMcpToken` | Verifies Bearer token; extracts `userId` from claims. The `userId` is the source of truth for all tenant resolution. | Produces the seed; does not scope yet | None |
| 2 | Tenant resolution | `src/index.ts:resolveTenant` | Queries D1 `member` table: `SELECT organizationId, role FROM member WHERE userId = ?`. Re-runs on every request so a removed member is locked out immediately. | Yes — D1 WHERE userId | Gains a `tier` field: reads `org:<orgId>:config` from KV to determine shared vs enterprise |
| 3 | Auto-org creation | `src/index.ts:resolveTenant` | On first sign-in with no existing membership: INSERTs into `organization` and `member` in D1. | Yes | None; new orgs always start on the shared tier |
| 4 | MCP dispatch | `src/index.ts` fetch handler | Passes `userId`, `orgId`, `role` (and in step-07, `tier`) to `createServer`. | Routes context | Add `tier` parameter |

### Database layer

| # | Layer | File | How orgId arrives | Tenant-scoped? | Step-07 change |
|---|-------|------|--------------------|----------------|----------------|
| 5 | Neon pool | `src/db.ts:createPool` | None — module-level singleton keyed on a single connection string. All tenants share one pool. | No pool isolation | Change to a `Map<string, Pool>` keyed on connection string, so shared and dedicated tenants each have their own pool without interfering with each other |
| 6 | `forTenant` | `src/db.ts:forTenant` | `orgId` parameter → `set_config('app.tenant_id', orgId, true)`. Makes the GUC transaction-local. | Yes — per transaction | None |

### Sales tools

All seven sales tools receive `orgId` via closure from `registerSales(server, pool, orgId)`. None accept a company ID as a tool argument.

| # | Tool | File | Tenant mechanism | Step-07 change |
|---|------|------|-----------------|----------------|
| 7 | `list_products` | `src/tools/sales.ts` | `forTenant(pool, orgId, fn)` → RLS on `products`, `categories` | None |
| 8 | `get_product` | `src/tools/sales.ts` | `forTenant(pool, orgId, fn)` → RLS on `products`, `categories` | None |
| 9 | `create_order` | `src/tools/sales.ts` | `forTenant(pool, orgId, fn)` → RLS on `customers`, `products`, `orders`, `order_items` | None |
| 10 | `list_orders` | `src/tools/sales.ts` | `forTenant(pool, orgId, fn)` → RLS on `orders`, `customers`, `order_items`, `products` | None |
| 11 | `get_sales_summary` | `src/tools/sales.ts` | `forTenant(pool, orgId, fn)` → RLS on all five tables | None |
| 12 | `list_company_members` | `src/tools/sales.ts` | `orgId` → D1 query on `member` WHERE `organizationId = orgId`. No Neon involved. Admin-only. | None |

### Schema tools

All three schema tools receive `orgId` via closure from `registerSchemaTools(server, pool, orgId)`.

| # | Tool | File | Tenant mechanism | Step-07 change |
|---|------|------|-----------------|----------------|
| 13 | `describe_schema` | `src/tools/schema.ts` | `forTenant(pool, orgId, fn)` wraps `information_schema` queries. The schema metadata is not tenant-specific, but wrapping it keeps the pattern consistent and ensures the query uses the connector role. | None |
| 14 | `answer_business_question` | `src/tools/schema.ts` | `forTenant(pool, orgId, fn)` → RLS on all five business tables. Ten named sub-queries, all scoped. | None |
| 15 | `compare_designs` (normalized path) | `src/tools/schema.ts` | `forTenant(pool, orgId, fn)` → RLS on business tables | None |
| 16 | `compare_designs` (flat path) | `src/tools/schema.ts` | Queries `staging.flat_sales`. That table holds example data for teaching and has **no `org_id` column**. The `forTenant` wrapper is called but the GUC has no effect on staging — by design. Migration 008 grants `stockroom_connector` SELECT on the staging schema. | None — intentionally unscoped teaching data |

### Infrastructure

| # | Layer | File | Current state | Step-07 change |
|---|-------|------|--------------------|----------------|
| 17 | Workers KV | — | No KV binding exists. | Add a `CONFIG` KV namespace (`learn-mcp-step-07-config`). Store per-company config at key `org:<orgId>:config` as JSON `{ tier: "shared" \| "enterprise" }`. Cache it in KV so `resolveTenant` does not hit D1 on every request for the tier lookup. |
| 18 | Structured logs | — | No log statements today. `console.error` on auth failures only. | Add `{ orgId, requestId }` to every log line so Cloudflare's log tail and Workers Analytics Engine can filter by company. |

---

## Cross-tenant test checklist

The following isolation invariants are verified by `test/stateless.test.ts`. A cross-tenant leak fails the step outright.

**Already passing:**

- `list_products` as org B returns none of org A's products
- `get_product` as org B returns not-found for org A's SKU
- `list_orders` as org B returns none of org A's orders
- `get_sales_summary` as org B shows zero revenue
- `create_order` as org B fails with not-found for org A's customer and SKU
- Org A can see its own data (guards against a tool accidentally running outside `forTenant`)
- `WITH CHECK` policy rejects an INSERT where `org_id` ≠ `app.tenant_id` (Bug 1 guard)
- Query audit: every SQL block in `sales.ts` that touches a business table contains `org_id` (Bug 3 guard)
- `stockroom_connector` does not have `BYPASSRLS`
- `stockroom_connector` cannot `TRUNCATE` any business table
- No `SECURITY DEFINER` functions or views without `security_invoker=on` in the public schema

**Added in step-07:**

- Tier routing: when a company's KV config sets `tier: "enterprise"`, tools receive a pool connected to the dedicated database, not the shared HYPERDRIVE pool
- Pool isolation: a shared-tier company and an enterprise-tier company each get separate `Pool` instances from `createPool`; the enterprise pool's connection string never appears in the shared pool's idle connections

---

## Org-level SSO

### How it works

The `link_sso_provider` tool (admin-only) registers an OIDC identity provider for the current
organization. It writes directly to the `ssoProvider` D1 table that `@better-auth/sso` manages,
the same way `invite_member` and `remove_member` write to the `invitation` and `member` tables
directly (the SSO plugin's `/sso/register` HTTP endpoint uses `sessionMiddleware` and expects a
browser session cookie, not the connector's OAuth Bearer token, so the tool bypasses it).

Once a provider is registered:

1. A staff member opens the server's `/sign-in` page and clicks **Company SSO**.
2. They enter their company email (e.g. `alice@acme-corp.com`).
3. The browser calls `POST /api/auth/sign-in/sso` with `{ email }`. The SSO plugin looks up the
   provider whose `domain` matches the email domain.
4. The plugin runs OIDC discovery from `{issuer}/.well-known/openid-configuration` to resolve the
   authorization endpoint (this fetch happens at sign-in time; we do not store the endpoints).
5. The browser is redirected to the IdP's authorization page.
6. After the user authenticates, the IdP redirects back to `/api/auth/sso/callback/:providerId`.
7. Better Auth validates the ID token and finds or creates a user account.
8. The SSO plugin's `organizationProvisioning` callback runs. Because the provider has an
   `organizationId`, it adds the user to that organization as a **member** (the configured
   `defaultRole`), unless they are already a member.
9. The user gets a session and is redirected to the callback URL.

```
Staff browser
  → GET /sign-in → "Company SSO" tab
  → POST /api/auth/sign-in/sso { email: "alice@acme-corp.com" }
  → SSO plugin: lookup provider by domain "acme-corp.com"
  → OIDC discovery: GET {issuer}/.well-known/openid-configuration
  → 302 → IdP authorization URL
  → IdP authenticates Alice
  → GET /api/auth/sso/callback/:providerId?code=…
  → SSO plugin: exchange code, validate ID token
  → organizationProvisioning: INSERT member (orgId, alice.id, "member")
  → 302 → callbackURL ("/")
```

### How this differs from step 4

| Dimension | Step 4: global OAuth social providers | Step 7: org-level OIDC SSO |
|-----------|--------------------------------------|---------------------------|
| **Scope** | App-wide. Any user can sign in with the configured social provider (e.g. Google, GitHub). | Per-organization. Each company links its own IdP (e.g. Google Workspace, Okta, Azure AD). |
| **Configuration** | Social providers are hard-coded in `createAuth()` with app-level client credentials. | Each org's admin registers their own `issuer`, `domain`, `clientId` and `clientSecret` at run time. |
| **Identity proof** | User authenticates with their personal Google / GitHub account. The company is resolved afterward by `resolveTenant`. | User authenticates with their company's IdP. The company is known upfront from the provider's `organizationId`. |
| **Provisioning** | No automatic org membership. The user's first org is created by `resolveTenant` on sign-in. | Automatic. `organizationProvisioning` adds the user to the linked org as a member right after authentication. |
| **Who controls it** | The app operator (via code and secrets). | Each company's admin (via the `link_sso_provider` tool at run time). |

**In short:** step 4 gives users a convenient way to sign in; step 7 gives enterprises a way to
enforce that *only* staff with valid company IdP credentials get into their organization.

### What happens when someone belongs to two companies

A user can be a member of multiple organizations. `resolveTenant` picks the **first** membership
row found for a given `userId` (`LIMIT 1`). This means:

- If Alice authenticates through Acme Corp's OIDC provider and is provisioned as a member of
  Acme, but was already a member of Globex (via email/password), `resolveTenant` returns one of
  the two memberships — whichever the query returns first.
- The user then works in that company for the life of their token.
- To work in the other company they call `list_my_companies` (which shows all memberships and
  explains the reconnect step), disconnect, and reconnect to the server so the new OAuth flow
  issues a fresh token for the other company.
- No tool changes the company a token speaks for. The token is bound to one org for its lifetime.

This is by design (see `## Where the tenant comes from` above). The only way to pick a specific
company at sign-in is to sign in through that company's OIDC provider, which routes directly to
the linked org, or to sign in with email/password and rely on whatever `resolveTenant` returns.
A future improvement could add a company-picker step to the sign-in page (before redirecting to
the IdP) for users with multiple memberships; that is out of scope for this step.

---

## Invitation acceptance limits

The `invite_member` tool creates a pending invitation in D1 and returns an accept URL. The server **does not send email**. The admin must share the URL with the invitee out-of-band (paste it in Slack, email it themselves, etc.).

Acceptance is enforced at `/accept-invitation`:

| Condition | Behaviour |
|-----------|-----------|
| Visitor is not signed in | Redirected to `/sign-in?callbackURL=...`; session cookie proves identity |
| Signed-in user's email ≠ invitation email | 403 — wrong account |
| Invitation status ≠ `'pending'` | 409 — already accepted/rejected/cancelled |
| Invitation is expired (> 7 days old) | 410 — expired |
| User is already a member | 409 — already a member |

**Why sign-in proves email ownership:** Better Auth's email+password flow does not send a verification email in this step's configuration, so `emailVerified` may be `0`. Signing in with the correct password is the proof of email ownership that the server relies on. If you enable email verification later (or add an OAuth provider), email ownership is proven more strongly. The check is `session.user.email === invitation.email` (case-insensitive); no additional `emailVerified` flag is required.

**Why not use Better Auth's HTTP API endpoints directly:** Better Auth's organization plugin endpoints (e.g. `POST /api/auth/organization/create-invitation`) expect a browser session cookie, not the connector's OAuth Bearer token. The tools write directly to D1 using the same schema that Better Auth manages, checking the caller's admin role themselves. This keeps the tool layer authoritative and avoids a second HTTP round-trip through the same Worker.

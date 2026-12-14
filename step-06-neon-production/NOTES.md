# Step 06 — NOTES

## Live server URL

https://learn-mcp-step-06.husnainahmed.workers.dev/mcp

## Screenshots

<!-- place claude.png and chatgpt.png in this folder -->

---

## RLS bug taxonomy (data matrix — lesson 19.12)

Three bugs were planted in this step, each caught (or not) by a different kind of
check. The table below summarises the results; the sections that follow explain the
reasoning.

| # | Bug | Matrix read tests (orgB perspective) | orgA perspective test | Direct-INSERT test | Source query audit |
|---|-----|--------------------------------------|----------------------|-------------------|-------------------|
| 1 | `WITH CHECK (true)` on `order_items` | Does not catch (reads still isolated) | Does not catch | **Catches** | Does not catch |
| 2 | Tool query runs outside `forTenant` | Does not catch (0 rows = correct for orgB) | **Catches** | Does not catch | Does not catch |
| 3 | `org_id` missing from a query's `WHERE` | Does not catch (RLS hides rows anyway) | Does not catch | Does not catch | **Catches** |

---

### Bug 1 — `WITH CHECK (true)` on a business table

**What was planted.** The write-side policy on `order_items` was changed to
`WITH CHECK (true)`, making the write check unconditional. The read-side `USING`
clause was correct.

**Why the matrix read tests miss it.** The `USING` clause was untouched. OrgB's
`list_orders` and `get_sales_summary` calls still return only orgB's rows. The bug
only affects writes.

**What catches it.** The direct-INSERT test (`WITH CHECK policy blocks a direct
cross-org insert into order_items`) in `test/stateless.test.ts`. It sets
`app.tenant_id = orgB`, then attempts to insert a row with `org_id = orgA`. With the
correct policy the INSERT is rejected; with Bug 1 planted the INSERT succeeds, and
the `.rejects.toThrow()` assertion fails.

**Why `WITH CHECK` without a clause is not the same bug.** PostgreSQL falls back to
the `USING` expression for the write check when `WITH CHECK` is omitted entirely.
Migration 007 always supplies both to be explicit.

---

### Bug 2 — Tool query runs outside `forTenant`

**What was planted.** The `forTenant` wrapper was removed from one tool. Its queries
ran without a transaction and without calling `set_config('app.tenant_id', ...)`.

**Why the orgB cross-contamination tests miss it.** `app.tenant_id` is unset, so
`current_setting('app.tenant_id', true)` returns `NULL`. The USING policy
`org_id = NULL` matches no rows — the policy fails *closed*. OrgB's calls return
empty results, which is indistinguishable from correct isolation behaviour. Every
orgB-perspective assertion (`expect(sc.products.some(...)).toBe(false)`) still passes.

**What catches it.** The orgA-perspective test (`orgA can see its own products`) in
the data matrix suite. OrgA should see `MATRIX-DRILL` in `list_products`. Without
`forTenant`, orgA's call also returns empty — and the
`expect(...).toBe(true)` assertion fails.

**Lesson.** A matrix that only tests "the other company's data is hidden" will miss
this entire class of bug. Every data matrix must also verify that the *correct*
company can see *its own* data.

---

### Bug 3 — `org_id` missing from a query's `WHERE` clause

**What was planted.** The `org_id = $1` condition was removed from one business-table
query, e.g. `WHERE sku = $2` instead of `WHERE org_id = $1 AND sku = $2`.

**Why all runtime tests miss it.** `forTenant` still sets `app.tenant_id`. The USING
policy `org_id = current_setting('app.tenant_id', true)` still filters every row.
OrgB's calls see none of orgA's rows. OrgA's calls see only orgA's rows. Every matrix
assertion passes, even though the defence-in-depth `org_id` guard is gone.

**When the missing guard matters.** If RLS is ever accidentally disabled — for
example, the owner role runs a one-off query without setting `app.tenant_id`, or a
future step adds a Postgres function with `SECURITY DEFINER` and the definer has
`BYPASSRLS` — the missing column-level guard would allow cross-tenant reads. It is
defence-in-depth: RLS is the primary control, `org_id` in `WHERE` is the second.

**What catches it.** The source-level query audit (`query audit: every business-table
SQL block in sales.ts contains org_id`) in `test/stateless.test.ts`. It reads
`src/tools/sales.ts` as text, extracts SQL template literals with a regex, and fails
if any block that mentions a business table omits `org_id`. This is a static check
that cannot be fooled by RLS: it reads source code, not query results.

---

## Other security invariants (lesson 19.10)

### "Not found" is the same whether the row is missing or in another company

RLS makes another company's rows invisible before they reach the tool. A query for
`sku = 'EXCL-001'` with `app.tenant_id = orgB` returns 0 rows whether `EXCL-001`
doesn't exist at all or belongs to orgA. The tool's "not found" error message is
therefore identical in both cases — by construction, not by extra effort.

### TRUNCATE bypasses RLS

Postgres does not apply row-level security to `TRUNCATE` (§5.8). Migration 006
grants only `SELECT, INSERT, UPDATE, DELETE` to `stockroom_connector` — never
`TRUNCATE`. The connector role suite (`connector role cannot TRUNCATE any business
table`) verifies this on every CI run.

### SECURITY DEFINER functions and views without `security_invoker`

A `SECURITY DEFINER` function runs with its definer's rights. If the definer has
`BYPASSRLS`, everyone who calls the function inherits the bypass. Similarly, a view
that is not `SECURITY INVOKER` runs with the view owner's rights; `ALTER DEFAULT
PRIVILEGES` in migration 006 grants `SELECT` on new tables and views to the connector
role automatically, so a view added without `security_invoker=on` would immediately be
accessible and could expose all tenants' data. The connector role suite (`no SECURITY
DEFINER functions or views without security_invoker`) queries `pg_proc` and `pg_class`
and fails if any such object appears in the public schema.

### Row data out of logs and errors

The `errorMessage()` helper in `sales.ts` uses `err instanceof Error ? err.message :
String(err)`. The Node.js `pg` driver's `DatabaseError` stores column values in
`err.detail`, not in `err.message`. Since only `err.message` is forwarded to the
tool's error response, Postgres constraint details (which may contain user-supplied
values) are never sent to the client. Full errors are logged server-side only.

---

## Reflection

What I learned: i learned how to use hyperdrive and connection pooling and row level security

What was hard and how I got past it: it was a but tricky to learn about hyperdrive and how the connection pooling actualy (in code) wait for a request and comeback 

What I will learn next on my own: i will learn how multi tenancy can be handled using connection pooling

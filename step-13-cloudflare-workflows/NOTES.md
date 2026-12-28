# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.husnainahmed.workers.dev/mcp

## What I built and how to run it

Added two Cloudflare Workflows to the MCP server and four tools to drive them. The main
workflow (`GenerateSalesReportWorkflow`) runs a paginated Neon aggregation job, saves the
result to the `reports` table, then parks itself waiting for an admin's approval before
publishing. The second workflow (`SalesReportWorkflow`) is an earlier, simpler version
(no Neon persistence, no approval step) kept for demonstration but not exposed as tools
after the ChatGPT 32-tool cap was hit — see **My decisions** below.

**Four MCP tools:**

- `generate_sales_report` — creates a `GenerateSalesReportWorkflow` instance with a full
  tenant envelope and returns `instance_id` immediately. The instance ID is prefixed
  `gen-<orgId>-` so the status and approve tools can enforce tenant isolation without
  storing anything extra.

- `get_generated_report_status` — fetches the Workflow instance by ID, calls `.status()`,
  and returns the current phase. When `status === "complete"` the full report JSON is
  included (monthly totals, top-10 products, top-10 customers). The report also survives
  in the `reports` table so it is queryable after the Workflow expires.

- `list_reports` — queries the `reports` table for the signed-in company's most recent
  reports (up to 50). Returns `reportId`, date range, format, status and completion time.
  Status values: `pending`, `complete`, `published`, `refused`, `failed`.

- `approve_report` — admin-only. Pre-flight check refuses non-admins immediately. Sends a
  `report-approved` event to the waiting Workflow via `instance.sendEvent()`. The Workflow
  then re-checks the approver's current role and the requester's current membership in D1
  before writing `status = 'published'` to Neon — it does not trust the role captured
  when the event was sent.

**Seven named steps in `GenerateSalesReportWorkflow`:**

| Step | What it does | Why it is idempotent |
|---|---|---|
| `create report record` | INSERT with `ON CONFLICT DO NOTHING`, then SELECT | A re-run after a crash finds the row already there; SELECT returns the same ID |
| `count order pages` | SELECT COUNT — determines how many pages to fetch | Pure read on a fixed past date range; the count is stable |
| `fetch orders page N` | One step per 200-order page; paginated join of orders → customers → order\_items → products | Pure SELECT with LIMIT/OFFSET on past data; same offset returns same rows |
| `aggregate` | In-memory arithmetic over all pages; no network calls | Pure function of the checkpointed page data; no side effects |
| `save report` | UPDATE reports SET status='complete', report\_data=... WHERE (org\_id, request\_id) | Targets a single row; running twice sets the same values |
| _(step.waitForEvent)_ | Parks the Workflow until an admin sends `report-approved` | Not wrapped in step.do — approval identity must not be cached |
| `publish report` | Re-checks approver role and requester membership in D1; UPDATE to 'published' or 'refused' | UPDATE targets a single row keyed by (org\_id, request\_id) |

**Migrations:**

- `016_reports.sql` — creates the `reports` table with RLS (`org_id = current_setting(...)`)
  and a `stockroom_connector` grant.
- `017_report_publish.sql` — extends the `status` check constraint to include `published`
  and `refused`; adds `approved_by`, `published_at`, `refused_at`, `refusal_reason` columns.

**To run:**

```bash
cd step-13-cloudflare-workflows
npm install
npm run dev        # local Worker on port 8787
npm test           # Vitest suite in Workers runtime
npm run deploy     # builds widgets then deploys
```

```bash
# Apply new migrations to Neon step-13 branch:
psql "$DATABASE_URL" -f db/migrations/016_reports.sql
psql "$DATABASE_URL" -f db/migrations/017_report_publish.sql

# Watch workflow runs live:
npx cf workflows instances list learn-mcp-step-13-generate-sales-report
npx cf workflows instances get  learn-mcp-step-13-generate-sales-report gen-<orgId>-<uuid>
# The get output shows each step, its status (completed / waiting / errored),
# how many attempts it made, and the error message if it failed.
# While the Workflow parks at step.waitForEvent the status shows "waiting".

# Inject a one-shot retry fault (see My decisions for the full pattern):
npx cf kv key put --binding SETTINGS_CACHE "org:<orgId>:fault:page-fetch" "1" --remote
# Start a new report — the first attempt of the page-fetch step throws, the KV key
# self-deletes, and the step retries automatically. cf instances get then shows
# attempts: 2 for that step.
```

## My decisions

**Paginated fetching instead of one big query.**
A full-year report on a large tenant could return tens of thousands of rows. A single
SELECT that large would exceed Cloudflare Workflows' 1 MB per-step output limit and
would also time out the Neon connection. Fetching 200 orders per step keeps each
checkpoint well under the limit (~200 KB), and each page step can be retried
independently if Neon drops the connection mid-fetch.

**`step.waitForEvent` is not wrapped in `step.do`.**
`step.do` caches its return value to durable storage. If the approval event were inside
`step.do`, the approver's identity would be frozen at first execution and re-checked
only on retry — not on a fresh approval. `waitForEvent` is itself a durable checkpoint:
Cloudflare persists the pending state, the Worker isolate is released entirely (no CPU,
no memory, zero cost), and when the event arrives the Workflow wakes, replays all prior
steps from the cache (each in under 1 ms), and continues with the live event payload.

**Authority re-checks happen in `publish report`, not in `approve_report`.**
`approve_report` checks the caller's current role as a fast pre-flight rejection, but it
does not perform the authoritative check — it only sends an event. The publish step runs
asynchronously, potentially seconds or hours later, so AGENTS.md's rule — "re-check
right before each consequential action" — requires a fresh D1 query at that point. If
the approver's role has been downgraded between sending the event and the step running,
the step writes `status = 'refused'` and throws `NonRetryableError` so it does not retry.

**`NonRetryableError` for all auth and data failures.**
If the approver is no longer an admin, or the requester is no longer a member, retrying
will not fix it — it is a policy decision, not a transient fault. `NonRetryableError`
skips all retries, the Workflow errors immediately, and the `reports` row already carries
the reason in `refusal_reason`. Neon connection drops and timeouts, by contrast, throw
plain `Error` and are retried up to 3 times with exponential back-off via `NEON_RETRIES`.

**Removed `start_sales_report` and `get_report_status` after hitting ChatGPT's 32-tool cap.**
Step-13 had accumulated 34 tools (6 in sales, 3 schema, 1 auth, 3 search, 7 companies, 1
playbook, 4 draft, 3 import, 2 from `registerReportTools`, 4 from `registerGenerateReportTools`).
ChatGPT's MCP connector truncates the list at 32, cutting the last two: `list_reports`
and `approve_report`. The `start_sales_report` and `get_report_status` tools are
superseded by `generate_sales_report` and `get_generated_report_status` (which also
persist results to Neon and support the approval step), so removing them dropped the
count to 32 and made all four report tools visible in ChatGPT.

**`completed_at` is set from `generatedAt` (a captured timestamp), not `now()`.**
The save-report step can retry up to 3 times. `now()` inside a retried UPDATE would drift
the `completed_at` value on each attempt. Capturing the timestamp before the step and
passing it as a parameter means every retry writes the same value — the step stays
idempotent.

**Instance ID prefix encodes the company.**
`gen-<orgId>-<uuid>` is validated by `get_generated_report_status` and `approve_report`
before they call the Workflow API. Any ID that does not start with `gen-<orgId>-` is
rejected with a generic "not found" so users cannot enumerate or probe other companies'
instances. The `SalesReportWorkflow` uses `rpt-<orgId>-` by the same pattern.

## Tenant isolation

Every Workflow instance carries the full tenant envelope in its params: `orgId`, `userId`,
`requestId`, `bindingName`. The Workflow uses these to:

- Route every Neon query through `forTenant(pool, orgId, ...)`, which calls
  `set_config('app.tenant_id', orgId, true)` and enforces RLS on every table in the
  transaction.
- Name the `reports` row with `org_id = orgId` so list and status tools can filter by
  the caller's own company.
- Encode `orgId` in the instance ID prefix so tools can reject cross-company IDs before
  touching the Workflow API.

The publish step queries D1 directly for `member WHERE userId = ? AND organizationId = ?`
rather than trusting any value from the event payload. The approver's `role` in the event
is used only for the tool's response text; the authoritative value comes from the live
D1 read. A user removed between event send and step execution is refused, not published.

A cross-tenant test: sign in as alice (Brightline), generate a report, copy the
`instance_id`, sign in as bob (Cedar Ridge), and pass alice's instance\_id to
`get_generated_report_status` or `approve_report`. Both tools return "not found" because
the `gen-<brightlineOrgId>-` prefix does not match bob's orgId.

## Practice

Practice: (answers to be filled in after attempting the practice questions)

## Reflection

- What I learned: A Workflow is not just a background job — it is a checkpoint ledger.
  Every `step.do` call writes its return value to durable storage, so a crash or cold
  start does not redo completed work; it just replays from the last checkpoint in memory.
  The hardest part to internalise is that `step.do` caches the result, which makes it
  wrong for the approval identity — that is exactly when to reach for `step.waitForEvent`
  instead, which is a durable checkpoint itself but delivers a live payload each time.

- What was hard, and how I got past it: Two things. First, understanding where to put the
  authority re-check: it felt natural to put it in the tool that sends the event, but
  AGENTS.md is clear that the check must happen "right before each consequential action",
  which is the publish step — the tool is just a messenger. Second, the ChatGPT 32-tool
  cap: Claude Desktop showed all tools and worked fine, so it was not obvious the problem
  was tool count. The giveaway was that ChatGPT called `start_sales_report` (ID prefix
  `rpt-`) even after I asked it to call `generate_sales_report`, which meant it could not
  see the generate tools at all — the list was truncated, not stale.

- What I will learn next on my own: MCP Tasks (step 14) uses a Workflow as the engine
  for a long-running task that the client can poll and cancel through the Tasks extension.
  I want to understand how `resultType: "task"` ties into the Workflow's status so the
  client knows when to show a progress indicator versus a completed result.

# Step 12 notes: Background Bulk Imports with Queues

Live server: https://learn-mcp-step-12.husnainahmed.workers.dev/mcp
Route: On my own
Hours: in class — · at home 8 · total 8

## What I built and how to run it

Added Cloudflare Queues to the MCP server so bulk order imports run in the background instead of blocking a tool call.

**Two import entry points:**

- `bulk_import_orders` — accepts a CSV string (header: `customer_name,sku,quantity`), validates the header and row count (max 500), records a new import job in `import_batches`, splits rows into batches of 50 and sends them to the queue, then returns an `import_id` immediately.
- `enqueue_bulk_order_import` — accepts a structured JSON array of orders (up to 500), does the same thing. Useful when the caller already has structured data.

**Queue consumer** (`src/import-consumer.ts`): processes one message at a time within each batch. For each message it:
1. Validates the message shape — malformed messages are acked immediately with no retry.
2. Re-checks in D1 that the user who started the import is still a member of the company with a write role. If not, it marks the row `refused` and acks (no retry — the authority is gone).
3. Runs an idempotency upsert into `import_rows` via `ON CONFLICT DO UPDATE` with a `CASE` expression that keeps `done`, `refused`, and `cancelled` rows from being overwritten by a re-delivered message.
4. Looks up the customer and SKUs inside a `forTenant` transaction (RLS enforced). Missing customer or SKU → `failed` + ack (data error, retrying won't help).
5. Inserts the order and its line items, then marks the row `done` — all in the same transaction.
6. Any unexpected error (DB timeout, network blip) → `failed` + `retry({ delaySeconds: 60 })`.

**DLQ consumer**: messages that exhaust their 3 retries land here. The DLQ consumer marks each row `failed` with "All retries exhausted" so the import finishes instead of silently waiting for the queue's 4-day retention to expire.

**`get_import_status`**: scoped to the signed-in user's own imports (`org_id + user_id` filter). Returns `done`, `failed`, `refused`, `pending`, `finished`, and failure groups (grouped by status + reason, capped at 10 groups). Pending is calculated as `total_rows − terminal_counts` without scanning `import_rows` for in-progress rows.

**Migrations:**
- `014_import_tables.sql` — creates `import_batches` and `import_rows` with RLS policies and grants to `stockroom_connector`.
- `015_import_refused_status.sql` — adds `refused` to the `import_rows` status check constraint, as a terminal state distinct from `failed`.

**To run:**
```bash
cd step-12-queues
npm install
npm run dev        # local Worker on port 8787
npm test           # Vitest suite in Workers runtime
npm run deploy     # builds widgets then deploys
```

```bash
# Create queues (once, in your terminal):
npx cf queues create --queue-name learn-mcp-step-12-order-imports
npx cf queues create --queue-name learn-mcp-step-12-order-imports-dlq

# Apply migrations to Neon:
npm run db:migrate

# Seed test users and organizations:
npm run seed:users
# alice@brightline.com / Brightline123!
# bob@cedar-ridge.com  / CedarRidge123!

# Check queue metrics (use queue UUID, not name):
npx cf queues metrics get <queue-id>
```

## My decisions

**Two entry points (CSV and JSON).**
Claude users naturally paste CSV from spreadsheets, so `bulk_import_orders` takes a CSV string — lower friction for the common case. `enqueue_bulk_order_import` takes a JSON array for callers that already have structured data or are using the tool programmatically. Both share the same queue, consumer, and tracking tables.

**Batch size 50, not the queue maximum of 100.**
The queue's `sendBatch` accepts up to 100 messages, but keeping it at 50 means each batch maps to at most 50 Neon inserts, which is comfortably within a single transaction. At 100 there is a real risk of hitting Neon's statement timeout under load.

**`refused` as a separate terminal status.**
When the consumer finds that the user who started the import has since been removed from the company, it should not retry — retrying a removed user's work would just fail again and waste queue capacity. `refused` signals "stopped by policy" cleanly, so `get_import_status` can explain it separately from a data error (`failed`) or a transient error (which retries and may eventually become `done`).

**ON CONFLICT DO UPDATE with CASE to protect terminal states.**
At-least-once delivery means the same message can arrive twice. The upsert uses a `CASE` expression to only allow the transition from non-terminal states (`pending`, `processing`, `failed`) to `processing`. A row that is already `done`, `refused`, or `cancelled` keeps its status — a re-delivered message can't downgrade a successful row.

**Error classification: ack vs retry.**
Three kinds of errors, three responses:
- Auth/permission error (user removed, wrong role) → mark `refused`, ack. No point retrying.
- Data error (customer not found, SKU not found) → mark `failed`, ack. The data won't change until a human fixes it.
- Transient error (DB timeout, network, Worker crash) → mark `failed` tentatively, `retry({ delaySeconds: 60 })`. The retry may succeed once the blip passes.

**DLQ always acks, never retries.**
If the main consumer exhausted 3 retries and the message landed in the DLQ, there is nothing to gain from retrying again. The DLQ consumer marks the row `failed` with a clear reason and acks. Without a DLQ consumer, dead messages sit for 4 days and then vanish, leaving the import's `pending` count stuck above zero forever.

**Failure groups instead of per-row arrays.**
An import of 500 rows could have 200 failures, which as individual rows would overflow the model's context. The status tool returns `GROUP BY (status, error_message)` aggregates instead — typically just 2–4 distinct failure reasons — capped at 10 groups. `failure_groups_truncated` flags the rare case where there are more than 10 distinct reasons.

**Re-checking membership in the consumer (authority at run time).**
The consumer runs asynchronously, potentially minutes or hours after the tool call. The user may have been removed or demoted in the meantime. The consumer re-checks D1 membership and role before every write. If the right is gone, it refuses the remaining messages and records a reason — it never trusts the role captured at enqueue time.

## Tenant isolation

Every queue message carries the full tenant envelope: `orgId`, `userId`, `requestId`, `bindingName`. The consumer uses these to:
- Re-check D1 membership (the user must still belong to `orgId` with a write role).
- Route the Neon write through `forTenant(pool, orgId, ...)`, which sets `app.tenant_id` per transaction and enforces RLS on every table.
- Name the `import_batches` and `import_rows` rows with `org_id = orgId`, so a user can only query their own company's imports.

`get_import_status` filters by both `org_id` (from the verified token) and `user_id`, so a user cannot see imports started by a colleague in the same company, and certainly not imports from a different company.

A removal mid-import is handled by the consumer's re-check: once the user is removed from D1, all subsequent messages for that import are marked `refused` and acked. No data from that point onward is written to Neon.

## File uploads note

In this step the CSV travels as plain text inside the tool call, which passes through the model's context. The 500-row / 500 KB limit exists because of this constraint, not because of any limitation in the queue or Neon.

Once clients support the [MCP File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads) (experimental as of November 2026), `bulk_import_orders` would change as follows: instead of accepting a `csv` string, it would return a pre-signed upload URL pointing at a Cloudflare R2 object under an `org:<orgId>:imports:<importId>:` key. The client would PUT the CSV file directly to R2 over HTTPS, bypassing the model's context entirely. The tool would then trigger a Cloudflare Workflow (step 13) that streams the R2 object in chunks, parses rows in memory, and enqueues them — removing both the size limit and the in-context data exposure.

## Practice

Practice: (answers to be filled in after attempting the practice questions)

## Reflection

- What I learned: Queues decouple the tool call from the work. The tool call returns in milliseconds; the actual inserts happen later, in parallel, at whatever pace Neon can handle. The tricky part is not sending messages — it is making the consumer correct: idempotent writes so retries are safe, error classification so only transient errors retry, a DLQ consumer so nothing gets stuck, and authority re-checks so a removed user's mid-flight work stops cleanly.
- What was hard, and how I got past it: The idempotency upsert took several iterations. The first version used `ON CONFLICT DO NOTHING`, which silently skipped re-delivered messages but also skipped legitimate retries of `failed` rows. Switching to `ON CONFLICT DO UPDATE SET status = CASE WHEN ... THEN ... END` let the transition logic live in the database where it is atomic, rather than in application code where a race condition between read and write could slip through.
- What I will learn next on my own: How Cloudflare Workflows differ from Queues for jobs that need ordered steps, waits, and a checkable status — which is what step 13 covers.

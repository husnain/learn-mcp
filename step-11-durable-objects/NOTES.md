# Step 11 notes: Per-User State with Durable Objects

Live server: https://learn-mcp-step-11.husnainahmed.workers.dev/mcp
Route: On my own
Hours: in class — · at home 6 · total 6

## What I built and how to run it

Added a `UserState` Durable Object — one SQLite-backed instance per authenticated user, named `org:<orgId>:user:<userId>` — that holds two things: a draft order the user builds across multiple tool calls, and a per-minute write-tool counter.

**Draft order tools** (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`): a rep adds items by SKU over several messages, reviews the draft, and submits it as a real order in Neon — all without losing state between turns. `submit_draft` validates stock and customer name, inserts the order transactionally, and clears the draft only after the commit succeeds.

**Rate limit** (`checkWriteRateLimit`): every write tool calls this first. The DO's `checkAndIncrement` method tracks a rolling 60-second window in a `rate_limit` SQLite table keyed by `window_key`. Correctness comes from the `reset_at` column, not the alarm — the alarm is storage housekeeping only. When the limit is exceeded the tool returns a recoverable error that tells the model exactly when the window resets.

**24-hour draft expiry alarm**: `upsertDraftItem` calls `ctx.storage.setAlarm(now + 24h)` on every write to reset the idle timer. The `alarm()` handler is two-stage: it first purges expired rate-limit rows, then checks `MAX(updated_at) + 24h`. If the draft is fresh (the alarm fired early for rate-limit cleanup) it reschedules to the real expiry time. If the draft is stale it deletes all items and lets the alarm lapse so the DO can be evicted.

**To run:**
```bash
cd step-11-durable-objects
npm install
npm run dev        # local Worker on port 8787
npm test           # Vitest suite in Workers runtime
npm run deploy     # builds widgets then deploys
```

```bash
# After deploy, show the DO namespace:
npx cf durable-objects namespaces list
```

## My decisions

**DO naming: `org:<orgId>:user:<userId>` from verified token only.**
Both parts come from `resolveTenant()`, which checks D1 membership on every request. No tool or external caller can influence the name, so a user cannot cross into another company's instance even if they guess a UUID.

**Rate limiting in DO SQLite, not Cloudflare's rate-limit binding.**
Cloudflare's built-in rate-limit binding keeps approximate counts per edge location, which makes it too loose for an exact per-user limit. The DO is strongly consistent for a single user, so the counter is exact. The `reset_at` column carries correctness — if the cleanup alarm is delayed or fires early, the window boundary is still right.

**Single alarm for two jobs (rate-limit cleanup and draft expiry).**
A DO has only one alarm. The two callers — `checkAndIncrement` (schedules in ~60 s) and `upsertDraftItem` (schedules in 24 h) — race; whichever runs last wins. The `alarm()` handler resolves this: it always purges expired rate-limit rows first, then checks draft idleness. If it fires early (rate-limit cleanup won the race), it reschedules for the draft's real expiry, so the draft timer is never silently lost.

**`checkWriteRateLimit` inside the try/catch.**
Initially the rate-limit call was placed before the `try` block in every write tool. Under parallel load (Claude batching 7 tool calls at once), if any call timed out waiting in the DO's internal queue, the exception escaped uncaught and Cloudflare returned a 502 "Bad Gateway". Moved inside `try` so any failure — including a DO timeout — returns a recoverable `isError: true` tool response instead of crashing the request.

**Rate limit test uses both sequential and simultaneous calls.**
The sequential test (20 calls, then check the 21st) proves correctness under normal use. A second test fires 25 calls with `Promise.all` to prove the limit holds under concurrent pressure: the DO serialises them internally, so exactly 20 are allowed and 5 are blocked.

## Tenant isolation

Every DO instance name starts with `org:<orgId>:`, so two users who share the same `userId` but belong to different companies land on entirely separate instances. The `orgId` comes exclusively from the verified token — `resolveTenant()` re-checks D1 membership on every request, so removal or demotion takes effect on the next call. No tool accepts a company or user ID as input.

The cross-tenant suite in `test/stateless.test.ts` creates two tenants for the same userId and asserts that their DO stub IDs differ, confirming no shared state.

## Practice

Practice: (answers to be filled in after attempting the practice questions)

## Reflection

- What I learned: Durable Objects are the right place for state that must be strongly consistent per user but doesn't belong in the business database — draft orders, rate-limit counters, live sessions. The single-alarm constraint is a real design constraint: you have to reason carefully about which caller wins and what the handler does when it fires earlier than expected.
- What was hard, and how I got past it: The 502 "Bad Gateway" errors under parallel load were confusing at first because individual calls worked fine. The key was realising that `checkWriteRateLimit` was outside the try/catch — when the DO queued concurrent requests and one timed out, the exception escaped entirely. Moving the rate-limit check inside the try turned the crash into a recoverable tool error.
- What I will learn next on my own: Durable Object Hibernation API — how to hold a WebSocket connection open without burning CPU time, which is the foundation for the live-session subscription pattern used in step 15 (Events).

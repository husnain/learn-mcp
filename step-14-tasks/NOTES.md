# Step 14 notes: Long-running work with Tasks

Live server: https://learn-mcp-step-14.husnainahmed.workers.dev/mcp
Route: FDE Hackathon
Hours: in class — · at home — · total —

## What I built and how to run it

Step 14 makes `generate_sales_report` task-based. Calling the tool now creates a `GenerateSalesReportWorkflow` instance and returns a task handle immediately via `resultType: "task"` (the MCP Tasks extension). Clients that support Tasks track progress through `tasks/get`, cancel via `tasks/cancel`, and confirm large ranges through `tasks/update`. Clients without Tasks support (ChatGPT) fall back to `get_generated_report_status`, which polls the same KV progress keys.

The Workflow reports its current step by writing the step name to a KV key (`org:<orgId>:run:<instanceId>:progress`) at the start of each `step.do` callback, so the step name shown to the user reflects what is actually executing rather than a replayed checkpoint. When a report spans more than 365 days, the Workflow counts the pages first (a checkpointed step), writes a `ConfirmationContext` to KV, sets the progress key to `"input_required"`, and then calls `step.waitForEvent`. Clients send the confirmation via `tasks/update`; the widget sends it via `submit_report_confirmation`, a plain MCP tool (because `callServerTool` in MCP Apps widgets cannot reach protocol-level methods).

A `TaskStatus` widget is wired to `generate_sales_report` via `_meta: { ui: { resourceUri: "ui://widgets/task-status" } }`. The widget polls `get_generated_report_status` every 5 seconds, shows a spinner and step name while working, shows a size-aware confirmation form for large ranges, and renders full report tables (KPI cards, monthly breakdown, top products, top customers) when complete.

**Commands:**
```
npm run dev          # local Worker (cf dev)
npm test             # Vitest in Workers runtime
npm run deploy       # build widgets then cf deploy
```

## My decisions

**KV as the disambiguation layer.** The Workflow's `status()` returns `"waiting"` for both `step.sleep` and `step.waitForEvent`. Writing the sentinel string `"input_required"` to the KV progress key before `step.waitForEvent` lets `tasks/get` and `get_generated_report_status` distinguish the two cases without any changes to the Tasks extension spec.

**Count pages before the confirmation gate.** The confirmation message needs to state the actual order count (not just the day count). Moving "count order pages" to a checkpointed step before `step.waitForEvent` gives the Workflow the count it needs, and Cloudflare only runs the callback once so the query is not duplicated after the user confirms.

**`submit_report_confirmation` as a tool, not `tasks/update`.** MCP Apps widgets call `callServerTool`, which maps to `tools/call`. Protocol methods like `tasks/update` are unreachable from a widget. The tool enforces the same three guards as `tasks/update`: prefix check, same-user check (KV), and re-authority check (D1 membership re-query).

**Task ID pattern `gen-<orgId>-<uuid>`.** Embedding the company ID in the prefix lets every tool and protocol handler reject cross-tenant access with a single `startsWith` check, before opening any KV or Workflow connection.

**Re-authority on every `tasks/update`.** `resolveTenant` queries D1 on every confirmation attempt. If the user was removed from the org while the Workflow was waiting, the handler terminates the Workflow and writes a clear cancel-reason to KV rather than acting on stale membership.

## Tenant isolation

- Task IDs encode the caller's `orgId` as a prefix (`gen-<orgId>-`). Every handler checks this prefix before touching KV or the Workflow binding.
- KV keys follow `org:<orgId>:run:<instanceId>:<suffix>` so no cross-tenant key collision is possible.
- `tasks/update` and `submit_report_confirmation` both re-query D1 membership on each call (guard 3), so a user removed mid-wait cannot confirm or cancel another company's task.
- Two automated tests cover the cross-tenant case: `get_generated_report_status` and `submit_report_confirmation` both return a generic "not found" error when given another company's task ID.

## Tests added in this step

- `generate_sales_report: cross-tenant isolation` — verifies that `get_generated_report_status` and `submit_report_confirmation` refuse task IDs from another company.
- `generate_sales_report cancel: terminates the Workflow run` — verifies that `submit_report_confirmation(false)` writes the cancel-reason to KV and that `get_generated_report_status` returns `status: "terminated"` after the Workflow is terminated.

## Practice

Practice: (not yet attempted)

## Reflection

- What I learned: How the Tasks extension maps onto Cloudflare Workflows; why KV is needed to disambiguate `step.waitForEvent` from `step.sleep`; that `callServerTool` in MCP Apps widgets only reaches `tools/call` and cannot call protocol extensions directly.
- What was hard, and how I got past it: Building the confirmation flow end-to-end required coordinating three surfaces (the Workflow, the Tasks extension handlers, and the widget), each with a different mechanism for reading and writing state. Working through the data flow from the Workflow's `step.waitForEvent` to the widget's confirmation form and back clarified where each piece of state had to live.
- What I will learn next on my own: How the Events extension (step 15) can push task-status changes to the client instead of requiring the client to poll.

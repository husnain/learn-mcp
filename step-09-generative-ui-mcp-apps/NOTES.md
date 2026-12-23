# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.husnainahmed.workers.dev/mcp
Route: On my own

## What I built and how to run it

This step added MCP Apps (`io.modelcontextprotocol/apps`) to the sales server built in step 08. Three React widgets now render directly inside the chat in Claude and ChatGPT when the relevant tool is called:

**`orders-table`** — renders when `list_orders` is called. Displays order rows (ID, customer, status, total, date) in a sortable table. The widget receives its data as JSON in the tool result and renders it without a round trip back to the server.

**`sales-chart`** — renders when `get_sales_summary` is called with `group_by: "month"`. Displays revenue and order count as a bar chart. The model calls the tool and the host renders the widget automatically.

**`order-form`** — renders when `get_order_form_context` is called. Shows a form with the current product catalogue and customer list so the user can pick items interactively. When the user submits, the widget sends a natural language message back to Claude, which then calls `create_order` with the chosen items.

Each widget is a self-contained React component bundled into a single HTML file (Vite SSR build), registered as a `ui://widgets/<name>` resource, and pointed to from the tool result via `_meta.ui.resourceUri`. Clients that do not support MCP Apps ignore the `_meta` field and display the text content instead.

Commands:

```bash
cd step-09-generative-ui-mcp-apps
npm install
npm run build:widgets   # bundles React widgets into src/widgets-dist/
npm run dev             # local Worker on http://localhost:8787
npm test                # run tests
npm run deploy          # build widgets then deploy to Cloudflare
```

## My decisions

**Three widgets, one per intent.** `list_orders` → table (scanning rows), `get_sales_summary` month breakdown → chart (trend over time), `get_order_form_context` → form (interactive input). Each widget matches how the data is best consumed: a table for filtering and scanning, a chart for spotting trends, a form for structured input.

**Widget data is embedded in the tool result, not fetched separately.** The orders-table and sales-chart widgets receive their data as a JSON payload in the tool result text. This avoids a second round trip from the widget iframe back to the server and keeps the widget stateless — it renders once from what the tool returned.

**Order form uses a natural-language submit, not a direct tool call.** When the user clicks Submit on the order form, the widget sends a natural-language message (e.g., "Place an order for 2× SKU-001 and 1× SKU-004 for Brightline Retail") back to Claude via `postMessage`. Claude then calls `create_order`. This keeps the widget side-effect-free (the iframe cannot call tools directly) and lets Claude validate the order before submitting.

**Widgets bundled as `?raw` imports.** The Vite config treats each widget's compiled HTML as a raw string imported at build time. The Worker embeds the HTML directly in the resource response — no external URL, no CDN, no separate fetch at runtime.

**Tenant isolation in widgets.** Each tool that returns a widget result is scoped to the caller's `orgId` through `forTenant`. The widget only renders what the tool returned; it has no credentials and cannot query Neon directly. A user from company A cannot see company B's orders or products because the tool never returns them.

## Tenant isolation

- Every tool that feeds a widget (`list_orders`, `get_sales_summary`, `get_order_form_context`) runs inside `forTenant(pool, orgId, ...)`, which sets `app.tenant_id` so Neon's row-level security filters all rows to the caller's company.
- The widget iframe has no auth token and no server access — it only renders the data the tool already returned.
- `get_order_form_context` returns only the products and customers belonging to the caller's company, so the order form never shows another company's catalogue.
- `create_order` (called after the form submit) also runs inside `forTenant` and validates that the customer name belongs to the caller's company.


## Reflection

- What I learned: it was interesting concept and i learnt how widget can be built and shown in the chat
- What was hard, and how I got past it: nothing was much hard becuase the documentation was pretty clear about it
- What I will learn next on my own:

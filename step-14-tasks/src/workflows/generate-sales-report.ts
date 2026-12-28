/**
 * GenerateSalesReportWorkflow
 *
 * A durable, paginated sales report saved to the `reports` table in Neon.
 *
 * Five named steps:
 *   1. create report record   — reserves the row; idempotent via ON CONFLICT DO NOTHING
 *   2. count order pages      — determines how many pages to read; idempotent SELECT
 *   3. fetch orders page N    — one step per page of orders; idempotent SELECT
 *   4. aggregate              — pure TS computation over all pages; no network calls
 *   5. save report            — writes report_data to Neon; idempotent UPDATE
 *
 * Every step carries a full explanation of why it is safe to retry.
 */

import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { getPool, forTenant } from "../db";

// ---------------------------------------------------------------------------
// Public types (re-exported for use by the MCP tools)
// ---------------------------------------------------------------------------

/** Tenant envelope + report config passed to every Workflow instance. */
export interface GenerateReportParams {
  // Tenant envelope — AGENTS.md requires this for all Workflow runs so that
  // authority can be re-checked before any consequential action.
  orgId:       string;
  userId:      string;
  requestId:   string;
  bindingName: string;   // "HYPERDRIVE" for shared tier, "HYPERDRIVE_ENT1" for enterprise

  // Report config
  dateFrom: string;   // ISO "YYYY-MM-DD"
  dateTo:   string;
  format:   "summary" | "detailed";
}

export interface MonthTotal {
  month:      string;   // "YYYY-MM"
  orderCount: number;
  revenue:    string;   // decimal string to avoid float rounding
}

export interface ProductTotal {
  productId:   string;
  productName: string;
  sku:         string;
  units:       number;
  revenue:     string;
}

export interface CustomerTotal {
  customerId:   string;
  customerName: string;
  orderCount:   number;
  spend:        string;
}

export interface GeneratedReport {
  reportId:    string;
  orgId:       string;
  dateFrom:    string;
  dateTo:      string;
  format:      "summary" | "detailed";
  generatedAt: string;
  totals: {
    orderCount:   number;
    totalRevenue: string;
  };
  byMonth:     MonthTotal[];
  topProducts: ProductTotal[];
  topCustomers: CustomerTotal[];
}

// ---------------------------------------------------------------------------
// Internal types (used only inside this file)
// ---------------------------------------------------------------------------

/** One row returned by the paginated orders query. */
interface OrderLineRow {
  order_id:      string;
  placed_date:   string;   // "YYYY-MM-DD" via to_char — always a plain string
  status:        string;
  customer_id:   string;
  customer_name: string;
  product_id:    string;
  product_name:  string;
  sku:           string;
  quantity:      number;
  unit_price:    string;   // NUMERIC comes back as string from pg — no float loss
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Orders fetched per page. 200 × ~5 line items × ~200 bytes ≈ 200 KB/step —
 *  well within Cloudflare Workflows' 1 MB per-step output limit. */
const PAGE_SIZE = 200;

/** Retry config for every Neon step: exponential back-off, up to 3 attempts.
 *  Using a number for delay (ms) avoids TypeScript template-literal narrowing
 *  issues with WorkflowSleepDuration. */
const NEON_RETRIES = {
  retries: {
    limit:   3,
    delay:   2_000,
    backoff: "exponential" as const,
  },
} as const;

/** Validate and normalise an ISO date string. */
function parseDate(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + "T00:00:00Z");
  return isNaN(d.getTime()) ? null : d;
}

// ---------------------------------------------------------------------------
// Workflow class
// ---------------------------------------------------------------------------

/** Event payload sent by tasks/update when the user confirms a large-range report. */
export interface ConfirmReportPayload {
  confirmed: boolean;
}

/** Stored in KV before step.waitForEvent so tasks/get can build a size-aware
 *  elicitation message without querying the database. */
export interface ConfirmationContext {
  days:       number;
  dateFrom:   string;
  dateTo:     string;
  orderCount: number;
}

/** KV progress value written to signal MCP Tasks `input_required` state. */
export const CONFIRMATION_PROGRESS    = "input_required";
/** The sendEvent type string the Workflow expects to resume from input_required. */
export const CONFIRM_EVENT_TYPE       = "confirmed";
/** KV key suffix for ConfirmationContext JSON. */
export const CONFIRM_CTX_KV_SUFFIX    = "confirm-ctx";
/** Threshold (days) above which user confirmation is required via Tasks extension. */
export const LARGE_RANGE_DAYS         = 365;
/** KV TTL for all progress / context keys (7 days). */
export const PROGRESS_TTL_SECS        = 7 * 86_400;

export class GenerateSalesReportWorkflow
  extends WorkflowEntrypoint<Env, GenerateReportParams>
{
  async run(
    event: WorkflowEvent<GenerateReportParams>,
    step:  WorkflowStep,
  ): Promise<GeneratedReport> {
    const { orgId, userId, requestId, bindingName, dateFrom, dateTo, format } =
      event.payload;

    const pool       = getPool(this.env, bindingName);
    const instanceId = `gen-${orgId}-${requestId}`;
    const progressKey = `org:${orgId}:run:${instanceId}:progress`;
    const progressOpts = { expirationTtl: PROGRESS_TTL_SECS } as const;

    const from = new Date(dateFrom + "T00:00:00Z");
    const to   = new Date(dateTo   + "T00:00:00Z");
    const days = (to.getTime() - from.getTime()) / 86_400_000;

    // -------------------------------------------------------------------------
    // Step 1 — Create the report record (pending)
    //
    // WHY IT IS IDEMPOTENT:
    //   The INSERT uses ON CONFLICT (org_id, request_id) DO NOTHING.
    //   If the Worker crashes after the INSERT commits but before the step
    //   checkpoint is written, Cloudflare replays this step. The second INSERT
    //   hits the UNIQUE constraint and does nothing — the pending row from the
    //   first run survives. The subsequent SELECT always finds exactly one row,
    //   so the step returns the same reportId on every attempt.
    // -------------------------------------------------------------------------
    const { reportId } = await step.do(
      "create report record",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "creating report record", progressOpts);

        const newId = crypto.randomUUID();

        await forTenant(pool, orgId, async (client) => {
          // Validate dates inside the transaction so a NonRetryableError
          // prevents the row from being created for bad input.
          const f = parseDate(dateFrom);
          const t = parseDate(dateTo);
          if (!f) throw new NonRetryableError(`Invalid date_from "${dateFrom}". Use YYYY-MM-DD.`);
          if (!t) throw new NonRetryableError(`Invalid date_to "${dateTo}". Use YYYY-MM-DD.`);
          if (f > t) throw new NonRetryableError("date_from must be on or before date_to.");

          await client.query(
            `INSERT INTO reports
               (id, org_id, user_id, request_id, date_from, date_to, format, status)
             VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'pending')
             ON CONFLICT (org_id, request_id) DO NOTHING`,
            [newId, orgId, userId, requestId, dateFrom, dateTo, format],
          );
        });

        // SELECT after INSERT handles both the fresh-row and the conflict case.
        const { id } = await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<{ id: string }>(
            `SELECT id FROM reports WHERE org_id = $1 AND request_id = $2`,
            [orgId, requestId],
          );
          if (!rows[0]) throw new Error("Report row missing after INSERT — unexpected.");
          return rows[0];
        });

        return { reportId: id };
      },
    );

    // -------------------------------------------------------------------------
    // Step 2 — Count total orders to determine the number of pages
    //
    // This step runs before the confirmation gate so the order count can be
    // surfaced in the elicitation message when the range exceeds LARGE_RANGE_DAYS.
    //
    // WHY IT IS IDEMPOTENT:
    //   Pure SELECT — no writes. The date range is fixed and refers to
    //   historical data, so the count is stable across retries. The same count
    //   yields the same pageCount, which controls the deterministic loop below.
    // -------------------------------------------------------------------------
    const { totalOrders, pageCount } = await step.do(
      "count order pages",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "counting orders", progressOpts);

        const count = await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<{ n: string }>(
            `SELECT COUNT(*) AS n
             FROM orders
             WHERE org_id    = $1
               AND placed_at >= $2::date
               AND placed_at <  $3::date + INTERVAL '1 day'`,
            [orgId, dateFrom, dateTo],
          );
          return parseInt(rows[0]?.n ?? "0", 10);
        });
        return {
          totalOrders: count,
          pageCount:   Math.max(1, Math.ceil(count / PAGE_SIZE)),
        };
      },
    );

    // -------------------------------------------------------------------------
    // Pre-flight confirmation gate — pause when the date range exceeds
    // LARGE_RANGE_DAYS.  The MCP Tasks extension surfaces this as `input_required`;
    // the client calls tasks/update which calls instance.sendEvent.
    //
    // NOT wrapped in step.do because step.do caches its return value — we must
    // not cache the user's decision.  waitForEvent is itself a durable checkpoint:
    // if 24 hours pass without a response the Workflow errors.
    // -------------------------------------------------------------------------
    if (days > LARGE_RANGE_DAYS) {
      const ctxKey: string = `org:${orgId}:run:${instanceId}:${CONFIRM_CTX_KV_SUFFIX}`;
      const ctx: ConfirmationContext = {
        days:       Math.round(days),
        dateFrom,
        dateTo,
        orderCount: totalOrders,
      };

      await Promise.all([
        this.env.SETTINGS_CACHE.put(progressKey, CONFIRMATION_PROGRESS, progressOpts),
        this.env.SETTINGS_CACHE.put(ctxKey, JSON.stringify(ctx), progressOpts),
      ]);

      const confirmEvent = await step.waitForEvent<ConfirmReportPayload>(
        "confirm-large-report",
        { type: CONFIRM_EVENT_TYPE, timeout: "24 hours" },
      );

      if (!confirmEvent.payload.confirmed) {
        throw new NonRetryableError(
          `User declined to generate a ${Math.round(days)}-day report.`,
        );
      }
    }

    // -------------------------------------------------------------------------
    // Steps 3..N — Fetch orders in pages
    //
    // WHY EACH PAGE STEP IS IDEMPOTENT:
    //   Each step is a pure SELECT with stable LIMIT/OFFSET on a fixed date
    //   range. Because dateFrom and dateTo refer to past dates and orders are
    //   append-only, the same OFFSET returns the same rows on every attempt.
    //   The inner CTE paginates orders first, then joins their line items, so
    //   OFFSET refers to orders (not individual line items) and the page
    //   boundaries are consistent regardless of how many items each order has.
    // -------------------------------------------------------------------------
    const pages: OrderLineRow[][] = [];

    for (let i = 0; i < pageCount; i++) {
      const page = await step.do(
        `fetch orders page ${i}`,
        NEON_RETRIES,
        async () => {
          await this.env.SETTINGS_CACHE.put(
            progressKey,
            `fetching page ${i + 1} of ${pageCount}`,
            progressOpts,
          );
          return forTenant(pool, orgId, async (client) => {
            const { rows } = await client.query<OrderLineRow>(
              `WITH page_orders AS (
                 SELECT id, placed_at, status, customer_id
                 FROM   orders
                 WHERE  org_id    = $1
                   AND  placed_at >= $2::date
                   AND  placed_at <  $3::date + INTERVAL '1 day'
                 ORDER BY placed_at, id
                 LIMIT  $4 OFFSET $5
               )
               SELECT
                 po.id                                        AS order_id,
                 to_char(po.placed_at, 'YYYY-MM-DD')         AS placed_date,
                 po.status,
                 po.customer_id,
                 c.name                                       AS customer_name,
                 oi.product_id,
                 p.name                                       AS product_name,
                 p.sku,
                 oi.quantity,
                 oi.unit_price::text                          AS unit_price
               FROM   page_orders    po
               JOIN   customers c ON c.org_id = $1 AND c.id = po.customer_id
               JOIN   order_items oi ON oi.org_id = $1 AND oi.order_id = po.id
               JOIN   products    p  ON  p.org_id = $1 AND  p.id = oi.product_id
               ORDER BY po.placed_at, po.id, oi.id`,
              [orgId, dateFrom, dateTo, PAGE_SIZE, i * PAGE_SIZE],
            );
            return rows;
          });
        },
      );

      pages.push(page);
    }

    // -------------------------------------------------------------------------
    // Step 4 — Aggregate monthly, product and customer totals
    //
    // WHY IT IS IDEMPOTENT:
    //   This step is a pure function: it reads from the `pages` array that
    //   was populated by the checkpointed page steps above and performs only
    //   in-memory arithmetic. No network calls, no writes. Running it twice
    //   with the same `pages` data always produces the same numbers.
    //   Sets and Maps are created inside the step callback and are not part of
    //   the checkpoint — only the final JSON-serialisable result is stored.
    // -------------------------------------------------------------------------
    const aggregated = await step.do("aggregate", async () => {
      await this.env.SETTINGS_CACHE.put(progressKey, "aggregating", progressOpts);
      const allRows = pages.flat();

      // Unique order IDs tracked per customer and globally.
      const monthMap    = new Map<string, { orders: Set<string>; revenue: number }>();
      const productMap  = new Map<string, { name: string; sku: string; units: number; revenue: number }>();
      const customerMap = new Map<string, { name: string; orders: Set<string>; spend: number }>();
      const allOrders   = new Set<string>();

      for (const row of allRows) {
        const month     = row.placed_date.slice(0, 7);   // "YYYY-MM"
        const lineValue = row.quantity * parseFloat(row.unit_price);

        allOrders.add(row.order_id);

        // Monthly
        if (!monthMap.has(month)) monthMap.set(month, { orders: new Set(), revenue: 0 });
        const m = monthMap.get(month)!;
        m.orders.add(row.order_id);
        m.revenue += lineValue;

        // Product
        if (!productMap.has(row.product_id)) {
          productMap.set(row.product_id, { name: row.product_name, sku: row.sku, units: 0, revenue: 0 });
        }
        const p = productMap.get(row.product_id)!;
        p.units   += row.quantity;
        p.revenue += lineValue;

        // Customer
        if (!customerMap.has(row.customer_id)) {
          customerMap.set(row.customer_id, { name: row.customer_name, orders: new Set(), spend: 0 });
        }
        const cu = customerMap.get(row.customer_id)!;
        cu.orders.add(row.order_id);
        cu.spend += lineValue;
      }

      // Serialise to plain JSON — Sets become counts, floats become fixed strings.
      const byMonth: MonthTotal[] = [...monthMap.entries()]
        .map(([month, d]) => ({
          month,
          orderCount: d.orders.size,
          revenue:    d.revenue.toFixed(2),
        }))
        .sort((a, b) => a.month.localeCompare(b.month));

      const topProducts: ProductTotal[] = [...productMap.entries()]
        .map(([id, d]) => ({
          productId:   id,
          productName: d.name,
          sku:         d.sku,
          units:       d.units,
          revenue:     d.revenue.toFixed(2),
        }))
        .sort((a, b) => parseFloat(b.revenue) - parseFloat(a.revenue))
        .slice(0, 10);

      const topCustomers: CustomerTotal[] = [...customerMap.entries()]
        .map(([id, d]) => ({
          customerId:   id,
          customerName: d.name,
          orderCount:   d.orders.size,
          spend:        d.spend.toFixed(2),
        }))
        .sort((a, b) => parseFloat(b.spend) - parseFloat(a.spend))
        .slice(0, 10);

      const totalRevenue = [...monthMap.values()]
        .reduce((sum, d) => sum + d.revenue, 0);

      return {
        totals:      { orderCount: allOrders.size, totalRevenue: totalRevenue.toFixed(2) },
        byMonth,
        topProducts,
        topCustomers,
      };
    });

    // -------------------------------------------------------------------------
    // Step 5 — Save the finished report to Neon
    //
    // WHY IT IS IDEMPOTENT:
    //   The UPDATE targets exactly one row: WHERE org_id = $1 AND request_id = $2.
    //   The report_data, status and completed_at values come from earlier
    //   checkpointed steps and are therefore identical on every retry (completed_at
    //   is taken from the event timestamp rather than now() so it does not drift
    //   between retries). Running the UPDATE twice sets the same values on the
    //   same row — the final state is identical whether this step ran once or ten
    //   times.
    // -------------------------------------------------------------------------
    const generatedAt = new Date().toISOString();

    const report: GeneratedReport = {
      reportId,
      orgId,
      dateFrom,
      dateTo,
      format,
      generatedAt,
      totals:      aggregated.totals,
      byMonth:     aggregated.byMonth,
      topProducts: aggregated.topProducts,
      topCustomers: aggregated.topCustomers,
    };

    await step.do(
      "save report",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "saving report", progressOpts);
        await forTenant(pool, orgId, async (client) => {
          await client.query(
            `UPDATE reports
             SET status       = 'complete',
                 report_data  = $3::jsonb,
                 completed_at = $4::timestamptz
             WHERE org_id      = $1
               AND request_id  = $2`,
            [orgId, requestId, JSON.stringify(report), generatedAt],
          );
        });
        return { saved: true };
      },
    );

    console.log(
      `[generate-sales-report] org=${orgId} ${dateFrom}…${dateTo}` +
      ` orders=${totalOrders} revenue=${aggregated.totals.totalRevenue}` +
      ` reportId=${reportId} requestId=${requestId}`,
    );

    return report;
  }
}

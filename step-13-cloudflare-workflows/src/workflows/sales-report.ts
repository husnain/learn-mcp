import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { getPool, forTenant } from "../db";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Parameters passed to every SalesReportWorkflow instance.
 *
 * The tenant envelope (orgId, userId, requestId, bindingName) is required by
 * AGENTS.md for all Workflow runs so the job can be audited and re-checked
 * against current membership before writing any data.
 */
export interface SalesReportParams {
  // Tenant envelope
  orgId:       string;
  userId:      string;
  requestId:   string;
  bindingName: string;
  // Report config
  dateFrom: string;  // ISO "YYYY-MM-DD"
  dateTo:   string;
  format:   "summary" | "detailed";
}

/** Grand-total numbers that span all order statuses. */
export interface SalesReportTotals {
  orderCount:   number;
  totalRevenue: string;   // NUMERIC cast to text to avoid float rounding
}

/** Per-status breakdown stored by step 2. */
export interface StatusRow {
  status:  string;
  count:   number;
  revenue: string;
}

export interface TopProduct {
  sku:     string;
  name:    string;
  units:   number;
  revenue: string;
}

export interface TopCustomer {
  name:   string;
  orders: number;
  spend:  string;
}

/** Final report structure returned as the Workflow output. */
export interface SalesReport {
  orgId:       string;
  dateFrom:    string;
  dateTo:      string;
  format:      "summary" | "detailed";
  generatedAt: string;
  totals:      SalesReportTotals;
  byStatus:    StatusRow[];
  topProducts: TopProduct[];
  topCustomers: TopCustomer[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Use millisecond numbers for the delay to avoid string template-literal
// narrowing issues with WorkflowSleepDuration.
const NEON_RETRIES = {
  retries: {
    limit:   3,
    delay:   2_000,       // 2 seconds between retries
    backoff: "exponential" as const,
  },
} as const;

function parseDate(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + "T00:00:00Z");
  return isNaN(d.getTime()) ? null : d;
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(
    event: WorkflowEvent<SalesReportParams>,
    step: WorkflowStep,
  ): Promise<SalesReport> {
    const { orgId, userId, bindingName, requestId } = event.payload;

    // Instance IDs follow the same pattern used by start_sales_report so the
    // tool can derive the correct KV key from the run_id the caller passes in.
    const instanceId   = `rpt-${orgId}-${requestId}`;
    // KV key: org:<orgId>:run:<instanceId>:progress
    // Naming follows AGENTS.md § "Names" — all KV keys start with org:<orgId>:.
    // 24-hour TTL covers the longest realistic Workflow run; the tool reads this
    // key to show which step is currently in flight.
    const progressKey  = `org:${orgId}:run:${instanceId}:progress`;
    const progressOpts = { expirationTtl: 86_400 } as const;

    // ------------------------------------------------------------------
    // Step 1 — Validate parameters
    // Throws NonRetryableError for bad input (retrying will never fix it).
    // ------------------------------------------------------------------
    const validated = await step.do("validate", async () => {
      // Write before the main work so get_report_status sees this step name
      // while the callback is running. The write is a side effect inside
      // step.do; on replay Cloudflare skips the callback and returns the
      // cached result, so this only fires when the step is actually executing.
      await this.env.SETTINGS_CACHE.put(progressKey, "validate", progressOpts);

      const from = parseDate(event.payload.dateFrom);
      const to   = parseDate(event.payload.dateTo);

      if (!from) throw new NonRetryableError(`Invalid date_from "${event.payload.dateFrom}". Use YYYY-MM-DD.`);
      if (!to)   throw new NonRetryableError(`Invalid date_to "${event.payload.dateTo}". Use YYYY-MM-DD.`);
      if (from > to) throw new NonRetryableError("date_from must be on or before date_to.");

      const days = (to.getTime() - from.getTime()) / 86_400_000;
      if (days > 366) throw new NonRetryableError("Date range exceeds 366 days. Narrow the range and try again.");

      return {
        dateFrom: event.payload.dateFrom,
        dateTo:   event.payload.dateTo,
        format:   event.payload.format,
      };
    });

    const pool = getPool(this.env, bindingName);

    // ------------------------------------------------------------------
    // Step 2 — Fetch order totals grouped by status
    // Retried up to 3× on transient Neon errors.
    // ------------------------------------------------------------------
    const orderTotals = await step.do(
      "fetch order totals",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "fetch order totals", progressOpts);
        const rows = await forTenant(pool, orgId, async (client) => {
          const { rows: r } = await client.query<StatusRow>(
            `SELECT
               o.status,
               COUNT(DISTINCT o.id)::int                           AS count,
               COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text AS revenue
             FROM orders o
             LEFT JOIN order_items oi
               ON oi.org_id = o.org_id AND oi.order_id = o.id
             WHERE o.org_id = $1
               AND o.placed_at >= $2::date
               AND o.placed_at <  $3::date + INTERVAL '1 day'
             GROUP BY o.status
             ORDER BY o.status`,
            [orgId, validated.dateFrom, validated.dateTo],
          );
          return r;
        });
        return { byStatus: rows };
      },
    );

    // ------------------------------------------------------------------
    // Step 3 — Fetch top 10 products by revenue
    // ------------------------------------------------------------------
    const topProducts = await step.do(
      "fetch top products",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "fetch top products", progressOpts);
        return forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<TopProduct>(
            `SELECT
               p.sku,
               p.name,
               SUM(oi.quantity)::int                      AS units,
               SUM(oi.quantity * oi.unit_price)::text     AS revenue
             FROM order_items oi
             JOIN orders   o ON  o.org_id = oi.org_id AND  o.id = oi.order_id
             JOIN products p ON  p.org_id = oi.org_id AND  p.id = oi.product_id
             WHERE oi.org_id = $1
               AND o.placed_at >= $2::date
               AND o.placed_at <  $3::date + INTERVAL '1 day'
             GROUP BY p.sku, p.name
             ORDER BY SUM(oi.quantity * oi.unit_price) DESC
             LIMIT 10`,
            [orgId, validated.dateFrom, validated.dateTo],
          );
          return rows;
        });
      },
    );

    // ------------------------------------------------------------------
    // Step 4 — Fetch top 10 customers by spend
    // ------------------------------------------------------------------
    const topCustomers = await step.do(
      "fetch top customers",
      NEON_RETRIES,
      async () => {
        await this.env.SETTINGS_CACHE.put(progressKey, "fetch top customers", progressOpts);
        return forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<TopCustomer>(
            `SELECT
               c.name,
               COUNT(DISTINCT o.id)::int              AS orders,
               SUM(oi.quantity * oi.unit_price)::text AS spend
             FROM orders      o
             JOIN customers   c  ON  c.org_id = o.org_id AND  c.id = o.customer_id
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.id
             WHERE o.org_id = $1
               AND o.placed_at >= $2::date
               AND o.placed_at <  $3::date + INTERVAL '1 day'
             GROUP BY c.name
             ORDER BY SUM(oi.quantity * oi.unit_price) DESC
             LIMIT 10`,
            [orgId, validated.dateFrom, validated.dateTo],
          );
          return rows;
        });
      },
    );

    // ------------------------------------------------------------------
    // Step 5 — Assemble final report
    // Pure computation — no network call, no retry needed.
    // ------------------------------------------------------------------
    const report = await step.do("assemble report", async () => {
      await this.env.SETTINGS_CACHE.put(progressKey, "assemble report", progressOpts);
      const totalRevenue = orderTotals.byStatus
        .reduce((sum: number, row: StatusRow) => sum + parseFloat(row.revenue || "0"), 0)
        .toFixed(2);

      const totalOrders = orderTotals.byStatus.reduce(
        (sum: number, row: StatusRow) => sum + row.count, 0,
      );

      const assembled: SalesReport = {
        orgId,
        dateFrom:    validated.dateFrom,
        dateTo:      validated.dateTo,
        format:      validated.format,
        generatedAt: new Date().toISOString(),
        totals:      { orderCount: totalOrders, totalRevenue },
        byStatus:    orderTotals.byStatus,
        topProducts,
        topCustomers,
      };
      return assembled;
    });

    // Log for observability (visible in Cloudflare's Workers Logs).
    console.log(
      `[sales-report] org=${orgId} ${validated.dateFrom}…${validated.dateTo}` +
      ` orders=${report.totals.orderCount} revenue=${report.totals.totalRevenue}` +
      ` requestId=${requestId} userId=${userId}`,
    );

    return report;
  }
}

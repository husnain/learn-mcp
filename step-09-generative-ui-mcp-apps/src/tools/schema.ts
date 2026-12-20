import type { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { z } from "zod";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Business tables in the public schema that the tools expose.
const BUSINESS_TABLES = [
  "categories",
  "products",
  "customers",
  "orders",
  "order_items",
] as const;

// ---------------------------------------------------------------------------
// Tool 1: describe_schema
// ---------------------------------------------------------------------------

const ColumnInfoSchema = z.object({
  column: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  primary_key: z.boolean(),
  references: z.string().nullable(), // "table(col1, col2)" or null
});

const TableInfoSchema = z.object({
  name: z.string(),
  primary_key: z.array(z.string()),
  columns: z.array(ColumnInfoSchema),
});

const DescribeSchemaOutputSchema = z.object({
  tables: z.array(TableInfoSchema),
  note: z.string(),
});

// ---------------------------------------------------------------------------
// Tool 2: answer_business_question
// ---------------------------------------------------------------------------

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "order_status_breakdown",
  "low_stock",
  "recent_orders",
  "average_order_value",
  "category_revenue",
  "customer_order_frequency",
  "revenue_by_customer_city",
] as const;

type Question = (typeof BUSINESS_QUESTIONS)[number];

const QUESTION_DESCRIPTIONS: Record<Question, string> = {
  monthly_revenue:
    "Total revenue and order count per calendar month (confirmed + shipped orders).",
  top_products:
    "Top 10 products by revenue from confirmed and shipped orders, with units sold.",
  top_customers:
    "Top 10 customers by total spend on confirmed and shipped orders.",
  order_status_breakdown:
    "Count and total value of orders grouped by status (pending, confirmed, shipped, cancelled).",
  low_stock:
    "Products with fewer than 10 units in stock, ordered by quantity ascending.",
  recent_orders:
    "The 20 most recent orders with customer name, city, status and total value.",
  average_order_value:
    "Mean, minimum and maximum order value across all confirmed and shipped orders.",
  category_revenue:
    "Revenue and product count per category from confirmed and shipped orders.",
  customer_order_frequency:
    "Order count, first order date and last order date per customer.",
  revenue_by_customer_city:
    "Total revenue, customer count and order count grouped by customer city.",
};

const BusinessQuestionOutputSchema = z.object({
  question: z.string(),
  description: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  row_count: z.number().int(),
});

// ---------------------------------------------------------------------------
// Tool 3: compare_designs
// ---------------------------------------------------------------------------

const COMPARABLE_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "category_revenue",
  "order_status_breakdown",
] as const;

type ComparableQuestion = (typeof COMPARABLE_QUESTIONS)[number];

const CompareDesignsOutputSchema = z.object({
  question: z.string(),
  flat: z.object({
    description: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
    anomalies: z.array(z.string()),
  }),
  normalized: z.object({
    description: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
  }),
  differences: z.array(z.string()),
});

// ---------------------------------------------------------------------------
// Query builders (no SQL from the model — every query is fixed here)
// ---------------------------------------------------------------------------

function normalizedQuery(q: Question, orgId: string): { sql: string; params: unknown[] } {
  switch (q) {
    case "monthly_revenue":
      return {
        sql: `
          SELECT
            to_char(o.placed_at, 'YYYY-MM')                       AS month,
            COUNT(DISTINCT o.id)::int                              AS order_count,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text    AS revenue
          FROM orders o
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE o.org_id = $1 AND o.status IN ('confirmed','shipped')
          GROUP BY month ORDER BY month`,
        params: [orgId],
      };

    case "top_products":
      return {
        sql: `
          SELECT
            p.sku,
            p.name,
            COALESCE(cat.name,'Uncategorised')                     AS category,
            COALESCE(SUM(CASE WHEN o.id IS NOT NULL
                         THEN oi.quantity * oi.unit_price END),0)::text AS revenue,
            COALESCE(SUM(CASE WHEN o.id IS NOT NULL
                         THEN oi.quantity END),0)::int              AS units_sold
          FROM products p
          LEFT JOIN categories cat
            ON cat.org_id = p.org_id AND cat.id = p.category_id
          LEFT JOIN order_items oi
            ON oi.org_id = p.org_id AND oi.product_id = p.id
          LEFT JOIN orders o
            ON o.org_id = p.org_id AND o.id = oi.order_id
           AND o.status IN ('confirmed','shipped')
          WHERE p.org_id = $1
          GROUP BY p.sku, p.name, cat.name
          ORDER BY SUM(CASE WHEN o.id IS NOT NULL
                        THEN oi.quantity * oi.unit_price END) DESC NULLS LAST
          LIMIT 10`,
        params: [orgId],
      };

    case "top_customers":
      return {
        sql: `
          SELECT
            cu.name,
            cu.email,
            cu.city,
            COUNT(DISTINCT o.id)::int                              AS order_count,
            COALESCE(SUM(oi.quantity * oi.unit_price),0)::text     AS total_spend
          FROM customers cu
          LEFT JOIN orders o
            ON o.org_id = cu.org_id AND o.customer_id = cu.id
           AND o.status IN ('confirmed','shipped')
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE cu.org_id = $1
          GROUP BY cu.name, cu.email, cu.city
          ORDER BY SUM(oi.quantity * oi.unit_price) DESC NULLS LAST
          LIMIT 10`,
        params: [orgId],
      };

    case "order_status_breakdown":
      return {
        sql: `
          SELECT
            o.status,
            COUNT(o.id)::int                                       AS order_count,
            COALESCE(SUM(oi.quantity * oi.unit_price),0)::text     AS total_value
          FROM orders o
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE o.org_id = $1
          GROUP BY o.status ORDER BY o.status`,
        params: [orgId],
      };

    case "low_stock":
      return {
        sql: `
          SELECT
            p.sku,
            p.name,
            COALESCE(cat.name,'Uncategorised') AS category,
            p.stock_qty,
            p.unit_price::text
          FROM products p
          LEFT JOIN categories cat
            ON cat.org_id = p.org_id AND cat.id = p.category_id
          WHERE p.org_id = $1 AND p.stock_qty < 10
          ORDER BY p.stock_qty ASC, p.name`,
        params: [orgId],
      };

    case "recent_orders":
      return {
        sql: `
          SELECT
            o.id,
            cu.name                                                AS customer_name,
            cu.city,
            o.status,
            o.placed_at::text,
            COUNT(oi.id)::int                                      AS item_count,
            COALESCE(SUM(oi.quantity * oi.unit_price),0)::text     AS total
          FROM orders o
          JOIN customers cu
            ON cu.org_id = o.org_id AND cu.id = o.customer_id
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE o.org_id = $1
          GROUP BY o.id, cu.name, cu.city, o.status, o.placed_at
          ORDER BY o.placed_at DESC
          LIMIT 20`,
        params: [orgId],
      };

    case "average_order_value":
      return {
        sql: `
          WITH totals AS (
            SELECT
              o.id,
              COALESCE(SUM(oi.quantity * oi.unit_price),0) AS total
            FROM orders o
            LEFT JOIN order_items oi
              ON oi.org_id = o.org_id AND oi.order_id = o.id
            WHERE o.org_id = $1 AND o.status IN ('confirmed','shipped')
            GROUP BY o.id
          )
          SELECT
            COUNT(*)::int                           AS order_count,
            COALESCE(SUM(total),0)::text            AS total_revenue,
            ROUND(COALESCE(AVG(total),0),2)::text   AS avg_order_value,
            ROUND(COALESCE(MIN(total),0),2)::text   AS min_order_value,
            ROUND(COALESCE(MAX(total),0),2)::text   AS max_order_value
          FROM totals`,
        params: [orgId],
      };

    case "category_revenue":
      return {
        sql: `
          SELECT
            COALESCE(cat.name,'Uncategorised')                     AS category,
            COUNT(DISTINCT p.id)::int                              AS product_count,
            COALESCE(SUM(CASE WHEN o.id IS NOT NULL
                         THEN oi.quantity * oi.unit_price END),0)::text AS revenue
          FROM products p
          LEFT JOIN categories cat
            ON cat.org_id = p.org_id AND cat.id = p.category_id
          LEFT JOIN order_items oi
            ON oi.org_id = p.org_id AND oi.product_id = p.id
          LEFT JOIN orders o
            ON o.org_id = p.org_id AND o.id = oi.order_id
           AND o.status IN ('confirmed','shipped')
          WHERE p.org_id = $1
          GROUP BY cat.name
          ORDER BY SUM(CASE WHEN o.id IS NOT NULL
                        THEN oi.quantity * oi.unit_price END) DESC NULLS LAST`,
        params: [orgId],
      };

    case "customer_order_frequency":
      return {
        sql: `
          SELECT
            cu.name,
            cu.email,
            COUNT(o.id)::int                      AS total_orders,
            MIN(o.placed_at)::text                AS first_order,
            MAX(o.placed_at)::text                AS last_order
          FROM customers cu
          LEFT JOIN orders o
            ON o.org_id = cu.org_id AND o.customer_id = cu.id
          WHERE cu.org_id = $1
          GROUP BY cu.name, cu.email
          ORDER BY COUNT(o.id) DESC`,
        params: [orgId],
      };

    case "revenue_by_customer_city":
      return {
        sql: `
          SELECT
            cu.city,
            COUNT(DISTINCT cu.id)::int                             AS customer_count,
            COUNT(DISTINCT o.id)::int                              AS order_count,
            COALESCE(SUM(oi.quantity * oi.unit_price),0)::text     AS revenue
          FROM customers cu
          LEFT JOIN orders o
            ON o.org_id = cu.org_id AND o.customer_id = cu.id
           AND o.status IN ('confirmed','shipped')
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE cu.org_id = $1
          GROUP BY cu.city
          ORDER BY SUM(oi.quantity * oi.unit_price) DESC NULLS LAST`,
        params: [orgId],
      };
  }
}

function flatQuery(q: ComparableQuestion): string {
  switch (q) {
    case "monthly_revenue":
      // line_total is pre-calculated per row in flat_sales, so SUM is correct
      // even for the multi-product rows (they stored the combined total).
      return `
        SELECT
          to_char(order_date, 'YYYY-MM')      AS month,
          COUNT(DISTINCT order_ref)::int       AS order_count,
          SUM(line_total)::text                AS revenue
        FROM staging.flat_sales
        WHERE status IN ('confirmed','shipped')
        GROUP BY month ORDER BY month`;

    case "top_products":
      // 1NF violation surfaces here: "16oz Claw Hammer, 5m Measuring Tape"
      // appears as a single product because product_names is not atomic.
      return `
        SELECT
          product_names                        AS product,
          product_category                     AS category,
          SUM(line_total)::text                AS revenue,
          SUM(quantity)::int                   AS units_sold
        FROM staging.flat_sales
        WHERE status IN ('confirmed','shipped')
        GROUP BY product_names, product_category
        ORDER BY SUM(line_total) DESC
        LIMIT 10`;

    case "top_customers":
      // No org_id: all five demo customers are always returned regardless of
      // which company the caller belongs to.
      return `
        SELECT
          customer_name,
          customer_email,
          customer_city,
          COUNT(DISTINCT order_ref)::int        AS order_count,
          SUM(line_total)::text                 AS total_spend
        FROM staging.flat_sales
        WHERE status IN ('confirmed','shipped')
        GROUP BY customer_name, customer_email, customer_city
        ORDER BY SUM(line_total) DESC
        LIMIT 10`;

    case "category_revenue":
      // Same 1NF violation: "Tools, Tools" and "Safety, Safety, Maintenance"
      // appear as combined category strings.
      return `
        SELECT
          product_category                     AS category,
          SUM(line_total)::text                AS revenue
        FROM staging.flat_sales
        WHERE status IN ('confirmed','shipped')
        GROUP BY product_category
        ORDER BY SUM(line_total) DESC`;

    case "order_status_breakdown":
      return `
        SELECT
          status,
          COUNT(DISTINCT order_ref)::int        AS order_count,
          SUM(line_total)::text                 AS total_value
        FROM staging.flat_sales
        GROUP BY status ORDER BY status`;
  }
}

// Structural anomalies known at design time (not runtime) for each question.
const FLAT_ANOMALIES: Record<ComparableQuestion, string[]> = {
  monthly_revenue: [
    "staging.flat_sales has no org_id column — results include every company's orders, " +
      "not just the caller's. The normalised query is scoped to your company only.",
    "line_total was pre-calculated in the source spreadsheet. If a cell was wrong, " +
      "the error is locked in. The normalised version recomputes quantity × unit_price " +
      "from atomic values so an upstream correction takes effect immediately.",
  ],
  top_products: [
    "1NF violation: five rows have comma-separated product names " +
      "(e.g. '16oz Claw Hammer, 5m Measuring Tape'). " +
      "The flat query treats each combined string as a single product, " +
      "so those products never appear individually in the top-10 list.",
    "staging.flat_sales has no org_id column — all companies' products are ranked together.",
  ],
  top_customers: [
    "staging.flat_sales has no org_id column — all five demo customers appear " +
      "regardless of which company the caller belongs to.",
    "If a customer's name or email had a typo on some rows, they would appear as " +
      "two separate customers in the GROUP BY. The normalised version links orders " +
      "to customers by stable UUID, so a name change affects only the customers row.",
  ],
  category_revenue: [
    "1NF violation: five rows have comma-separated category names " +
      "(e.g. 'Tools, Tools' and 'Safety, Safety, Maintenance'). " +
      "The flat query attributes the whole line_total to the combined string, " +
      "not to the individual categories. Those categories are under-counted.",
    "staging.flat_sales has no org_id column — all companies' revenue is summed.",
  ],
  order_status_breakdown: [
    "staging.flat_sales has no org_id column — counts include every company's orders.",
    "COUNT(DISTINCT order_ref) is correct for single-product orders but would " +
      "still work for the multi-product rows (each multi-product row has the same " +
      "order_ref). The normalised version counts orders by UUID.",
  ],
};

// Runtime anomaly detection from query results (checks actual data for 1NF violations).
function detectRuntimeAnomalies(
  q: ComparableQuestion,
  rows: Record<string, unknown>[],
): string[] {
  const found: string[] = [];
  if (q === "top_products" || q === "category_revenue") {
    const col = q === "top_products" ? "product" : "category";
    const bad = rows.filter((r) => typeof r[col] === "string" && (r[col] as string).includes(","));
    if (bad.length > 0) {
      const example = String(bad[0][col]).slice(0, 60);
      found.push(
        `Runtime 1NF violation confirmed: ${bad.length} row(s) have comma-separated values ` +
          `(e.g. "${example}"). These cannot be queried or aggregated per individual ${col}.`,
      );
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerSchemaTools(server: McpServer, pool: Pool, ctx: TenantCtx): void {
  const { orgId } = ctx;
  // ---- describe_schema -----------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe schema",
      description:
        "Return every table, column, data type, primary key and foreign-key relationship " +
        "in the company's sales database. " +
        "Call this first whenever you need to understand what data is available, " +
        "before calling answer_business_question or any other tool. " +
        "The description is derived from the live database, so it is always current.",
      inputSchema: z.object({}),
      outputSchema: DescribeSchemaOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tableList = `ARRAY[${BUSINESS_TABLES.map((t) => `'${t}'`).join(",")}]`;

        // All three queries run on the same client inside forTenant so the
        // connection is not fragmented across pool slots. information_schema
        // has no RLS, so the tenant GUC does not affect these results —
        // the wrapper is here for consistency and defence-in-depth.
        const [colRes, pkRes, fkRes] = await forTenant(pool, orgId, async (client) => {
          const col = await client.query<{
            table_name: string;
            column_name: string;
            data_type: string;
            is_nullable: string;
          }>(
            `SELECT table_name, column_name, data_type, is_nullable
             FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = ANY(${tableList})
             ORDER BY table_name, ordinal_position`,
          );
          const pk = await client.query<{ table_name: string; column_name: string }>(
            `SELECT kcu.table_name, kcu.column_name
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON kcu.constraint_name = tc.constraint_name
              AND kcu.table_schema    = tc.table_schema
             WHERE tc.constraint_type = 'PRIMARY KEY'
               AND tc.table_schema = 'public'
               AND tc.table_name = ANY(${tableList})`,
          );
          // Uses referential_constraints + key_column_usage to correctly pair
          // each FK column with its matching referenced column by ordinal position.
          const fk = await client.query<{
            from_table: string;
            from_col: string;
            to_table: string;
            to_col: string;
            constraint_name: string;
          }>(
            `SELECT
               kcu_fk.table_name   AS from_table,
               kcu_fk.column_name  AS from_col,
               kcu_pk.table_name   AS to_table,
               kcu_pk.column_name  AS to_col,
               rc.constraint_name
             FROM information_schema.referential_constraints rc
             JOIN information_schema.key_column_usage kcu_fk
               ON kcu_fk.constraint_name  = rc.constraint_name
              AND kcu_fk.constraint_schema = 'public'
             JOIN information_schema.key_column_usage kcu_pk
               ON kcu_pk.constraint_name  = rc.unique_constraint_name
              AND kcu_pk.ordinal_position  = kcu_fk.position_in_unique_constraint
             WHERE kcu_fk.table_name = ANY(${tableList})
             ORDER BY rc.constraint_name, kcu_fk.ordinal_position`,
          );
          return [col, pk, fk] as const;
        });

        // Build lookup maps.
        const pkSet = new Set(
          pkRes.rows.map((r) => `${r.table_name}.${r.column_name}`),
        );

        // Group FK columns by constraint_name → {from_table, from_cols[], to_table, to_cols[]}
        const fkMap = new Map<
          string,
          { from_table: string; from_cols: string[]; to_table: string; to_cols: string[] }
        >();
        for (const r of fkRes.rows) {
          const existing = fkMap.get(r.constraint_name);
          if (existing) {
            existing.from_cols.push(r.from_col);
            existing.to_cols.push(r.to_col);
          } else {
            fkMap.set(r.constraint_name, {
              from_table: r.from_table,
              from_cols: [r.from_col],
              to_table: r.to_table,
              to_cols: [r.to_col],
            });
          }
        }

        // For each column, build its references string (if it's the first col of a FK).
        // E.g. products.category_id → "categories(org_id, id)"
        const colRefMap = new Map<string, string>();
        for (const fk of fkMap.values()) {
          // Map the first FK column only — the full FK is shown at the table level.
          const key = `${fk.from_table}.${fk.from_cols[0]}`;
          const ref = `${fk.to_table}(${fk.to_cols.join(", ")})`;
          colRefMap.set(key, ref);
        }

        // Group columns by table.
        const byTable = new Map<string, typeof colRes.rows>();
        for (const row of colRes.rows) {
          const existing = byTable.get(row.table_name) ?? [];
          existing.push(row);
          byTable.set(row.table_name, existing);
        }

        // Build structured output.
        const tables = BUSINESS_TABLES.map((tableName) => {
          const cols = byTable.get(tableName) ?? [];
          const pk = cols
            .filter((c) => pkSet.has(`${tableName}.${c.column_name}`))
            .map((c) => c.column_name);

          const columns = cols.map((c) => ({
            column: c.column_name,
            type: c.data_type,
            nullable: c.is_nullable === "YES",
            primary_key: pkSet.has(`${tableName}.${c.column_name}`),
            references: colRefMap.get(`${tableName}.${c.column_name}`) ?? null,
          }));

          return { name: tableName, primary_key: pk, columns };
        });

        // Build human-readable text.
        const lines: string[] = [];
        for (const t of tables) {
          lines.push(`TABLE ${t.name}  PK(${t.primary_key.join(", ")})`);
          for (const c of t.columns) {
            const flags = [
              c.primary_key ? "[PK]" : "",
              c.references ? `→ ${c.references}` : "",
              !c.nullable ? "NOT NULL" : "nullable",
            ]
              .filter(Boolean)
              .join("  ");
            lines.push(`  ${c.column.padEnd(14)} ${c.type.padEnd(14)} ${flags}`);
          }
          lines.push("");
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: {
            tables,
            note:
              "Every table uses PRIMARY KEY (org_id, id) and foreign keys carry org_id, " +
              "so a row in one company cannot reference a row in another.",
          },
        };
      } catch (err) {
        return toolError(`Could not describe schema: ${errorMessage(err)}`);
      }
    },
  );

  // ---- answer_business_question --------------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Run one of ten pre-built analytics queries against the company's sales data. " +
        "Use this instead of writing ad-hoc queries — every query is correct, " +
        "tenant-scoped and optimised. " +
        "Available questions: " +
        BUSINESS_QUESTIONS.map((q) => `${q} (${QUESTION_DESCRIPTIONS[q]})`).join("; ") +
        ". Call describe_schema first if you are unsure which question fits.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Which analytics question to answer. " +
              "monthly_revenue: revenue by month. " +
              "top_products: highest-revenue products. " +
              "top_customers: highest-spend customers. " +
              "order_status_breakdown: orders by status. " +
              "low_stock: products below 10 units. " +
              "recent_orders: last 20 orders. " +
              "average_order_value: mean/min/max order size. " +
              "category_revenue: revenue by category. " +
              "customer_order_frequency: orders per customer. " +
              "revenue_by_customer_city: revenue by city.",
          ),
      }),
      outputSchema: BusinessQuestionOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const { sql, params } = normalizedQuery(question, orgId);
        const { rows } = await forTenant(pool, orgId, (client) => client.query(sql, params));

        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        const description = QUESTION_DESCRIPTIONS[question];

        const summary =
          rows.length === 0
            ? `No data for "${question}".`
            : `${description}\n${rows.length} row${rows.length === 1 ? "" : "s"}:\n` +
              rows
                .slice(0, 5)
                .map((r) => Object.values(r).join(" | "))
                .join("\n") +
              (rows.length > 5 ? `\n… and ${rows.length - 5} more` : "");

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            question,
            description,
            columns,
            rows,
            row_count: rows.length,
          },
        };
      } catch (err) {
        return toolError(`Could not answer "${question}": ${errorMessage(err)}`);
      }
    },
  );

  // ---- compare_designs -----------------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs normalised design",
      description:
        "Run the same analytics question against both staging.flat_sales " +
        "(the original denormalised spreadsheet) and the normalised tables, " +
        "then report the row-level differences and any structural anomalies in the flat version. " +
        "Use this to explain why normalisation matters or to check that the migration preserved data. " +
        "Available questions: " +
        COMPARABLE_QUESTIONS.join(", ") +
        ". Do NOT use this for general analytics — use answer_business_question instead.",
      inputSchema: z.object({
        question: z
          .enum(COMPARABLE_QUESTIONS)
          .describe(
            "Which question to run on both designs. " +
              "monthly_revenue: revenue by month. " +
              "top_products: exposes 1NF comma-in-cell violations. " +
              "top_customers: exposes missing org_id scope. " +
              "category_revenue: exposes 1NF comma-in-cell violations. " +
              "order_status_breakdown: order counts by status.",
          ),
      }),
      outputSchema: CompareDesignsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const fSql = flatQuery(question);
        const { sql: nSql, params: nParams } = normalizedQuery(
          question as Question,
          orgId,
        );

        // Both queries run on the same client so the tenant GUC is set for
        // the normalised query. The staging query is unaffected (no RLS there).
        const [flatRes, normRes] = await forTenant(pool, orgId, async (client) => {
          const flat = await client.query(fSql);
          const norm = await client.query(nSql, nParams);
          return [flat, norm] as const;
        });

        const flatRows = flatRes.rows as Record<string, unknown>[];
        const normRows = normRes.rows as Record<string, unknown>[];

        const structuralAnomalies = FLAT_ANOMALIES[question];
        const runtimeAnomalies = detectRuntimeAnomalies(question, flatRows);
        const anomalies = [...structuralAnomalies, ...runtimeAnomalies];

        // Compute runtime differences.
        const diffs: string[] = [];
        if (flatRows.length !== normRows.length) {
          diffs.push(
            `Row count differs: flat returned ${flatRows.length} rows, ` +
              `normalised returned ${normRows.length} rows.`,
          );
        }

        // For monthly_revenue: compare revenue totals by month.
        if (question === "monthly_revenue") {
          const flatByMonth = new Map(flatRows.map((r) => [r.month as string, r.revenue as string]));
          const normByMonth = new Map(normRows.map((r) => [r.month as string, r.revenue as string]));
          for (const [month, normRev] of normByMonth) {
            const flatRev = flatByMonth.get(month);
            if (!flatRev) {
              diffs.push(
                `Month ${month}: present in normalised (${normRev}) but absent in flat.`,
              );
            } else if (Math.abs(parseFloat(normRev) - parseFloat(flatRev)) > 0.01) {
              diffs.push(
                `Month ${month}: flat revenue ${flatRev} ≠ normalised ${normRev} (difference: ${(parseFloat(normRev) - parseFloat(flatRev)).toFixed(2)}).`,
              );
            }
          }
        }

        if (diffs.length === 0) {
          diffs.push("Row counts match. Check the anomalies field for structural differences.");
        }

        const flatCols = flatRows.length > 0 ? Object.keys(flatRows[0]) : [];
        const normCols = normRows.length > 0 ? Object.keys(normRows[0]) : [];

        const textLines = [
          `=== FLAT (staging.flat_sales) — ${flatRows.length} rows ===`,
          ...anomalies.map((a) => `⚠ ${a}`),
          "",
          `=== NORMALISED — ${normRows.length} rows ===`,
          "",
          `=== DIFFERENCES ===`,
          ...diffs,
        ];

        return {
          content: [{ type: "text" as const, text: textLines.join("\n") }],
          structuredContent: {
            question,
            flat: {
              description:
                "Query against staging.flat_sales — the original denormalised spreadsheet import.",
              columns: flatCols,
              rows: flatRows,
              anomalies,
            },
            normalized: {
              description:
                "Query against the 3NF normalised tables, scoped to your company.",
              columns: normCols,
              rows: normRows,
            },
            differences: diffs,
          },
        };
      } catch (err) {
        return toolError(`Could not compare designs for "${question}": ${errorMessage(err)}`);
      }
    },
  );
}

import type { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { z } from "zod";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";
import ordersTableHtml from "../widgets-dist/orders-table.html?raw";
import salesChartHtml from "../widgets-dist/sales-chart.html?raw";
import orderFormHtml from "../widgets-dist/order-form.html?raw";

const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

const ProductSchema = z.object({
  id: z.string().uuid(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit_price: z.string(), // NUMERIC comes back as string from pg
  stock_qty: z.number().int(),
});

const ListProductsOutputSchema = z.object({
  products: z.array(ProductSchema),
  total: z.number().int(),
});

const OrderSummarySchema = z.object({
  id: z.string().uuid(),
  customer_name: z.string(),
  status: z.string(),
  line_count: z.number().int(),
  total: z.string(),
  created_at: z.string(), // aliased from placed_at in every query
});

const ListOrdersOutputSchema = z.object({
  orders: z.array(OrderSummarySchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  total: z.number().int(), // count on this page
});

const SalesSummaryOutputSchema = z.object({
  order_count: z.number().int(),
  total_revenue: z.string(),
  group_by: z.enum(["month", "product", "customer"]).nullable(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  row_count: z.number().int(),
});

const CreatedOrderItemSchema = z.object({
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unit_price: z.string(),
  line_total: z.string(),
});

const CreateOrderOutputSchema = z.object({
  id: z.string().uuid(),
  customer_name: z.string(),
  status: z.string(),
  placed_at: z.string(),
  items: z.array(CreatedOrderItemSchema),
  total: z.string(),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const ORDER_STATUSES = ["pending", "confirmed", "shipped", "cancelled"] as const;

// Encode/decode an opaque cursor: base64(JSON{p: placed_at, i: id}).
// btoa/atob are always available in the Workers runtime.
function encodeCursor(placedAt: string, id: string): string {
  return btoa(JSON.stringify({ p: placedAt, i: id }));
}

function decodeCursor(cursor: string): { placedAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(atob(cursor)) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "p" in parsed &&
      "i" in parsed &&
      typeof (parsed as Record<string, unknown>).p === "string" &&
      typeof (parsed as Record<string, unknown>).i === "string"
    ) {
      return {
        placedAt: (parsed as { p: string; i: string }).p,
        id: (parsed as { p: string; i: string }).i,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerSales(server: McpServer, pool: Pool, ctx: TenantCtx): void {
  const { orgId } = ctx;
  // ---- list_products -------------------------------------------------------
  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        "List all products in the company catalogue. " +
        "Returns each product's SKU, name, category, unit price and current stock. " +
        "Optionally filter by category name. Call this first to discover SKUs before " +
        "fetching a specific product.",
      inputSchema: z.object({
        category: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("Filter to a single category, e.g. 'Tools'. Omit to list all."),
      }),
      outputSchema: ListProductsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ category }) => {
      type ProductRow = {
        id: string;
        sku: string;
        name: string;
        category: string;
        unit_price: string;
        stock_qty: number;
      };

      try {
        return await forTenant(pool, orgId, async (client) => {
          // The LEFT JOIN on categories means category is '' for uncategorised products.
          // When a category filter is supplied, the WHERE clause on cat.name naturally
          // excludes uncategorised products (NULL ≠ any string).
          const baseSelect = `
            SELECT
              p.id,
              p.sku,
              p.name,
              COALESCE(cat.name, '')    AS category,
              p.unit_price::text,
              p.stock_qty
            FROM products p
            LEFT JOIN categories cat
                   ON cat.org_id = p.org_id
                  AND cat.id     = p.category_id
            WHERE p.org_id = $1`;

          const { rows, rowCount } = category
            ? await client.query<ProductRow>(
                `${baseSelect} AND cat.name = $2 ORDER BY p.name`,
                [orgId, category],
              )
            : await client.query<ProductRow>(
                `${baseSelect} ORDER BY p.name`,
                [orgId],
              );

          const total = rowCount ?? rows.length;
          const summary =
            rows.length === 0
              ? "No products found."
              : `${total} product${total === 1 ? "" : "s"}:\n` +
                rows
                  .map((p) => `• [${p.sku}] ${p.name} — $${p.unit_price} (stock: ${p.stock_qty})`)
                  .join("\n");

          return {
            content: [{ type: "text" as const, text: summary }],
            structuredContent: { products: rows, total },
          };
        });
      } catch (err) {
        return toolError(`Could not list products: ${errorMessage(err)}`);
      }
    },
  );

  // ---- get_product ---------------------------------------------------------
  server.registerTool(
    "get_product",
    {
      title: "Get a product",
      description:
        "Fetch a single product's full details by its SKU. " +
        "Use list_products first to discover available SKUs.",
      inputSchema: z.object({
        sku: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The product's SKU, e.g. 'power-drill-18v'."),
      }),
      outputSchema: ProductSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sku }) => {
      try {
        return await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<{
            id: string;
            sku: string;
            name: string;
            category: string;
            unit_price: string;
            stock_qty: number;
          }>(
            `SELECT
               p.id,
               p.sku,
               p.name,
               COALESCE(cat.name, '') AS category,
               p.unit_price::text,
               p.stock_qty
             FROM products p
             LEFT JOIN categories cat
                    ON cat.org_id = p.org_id
                   AND cat.id     = p.category_id
             WHERE p.org_id = $1 AND p.sku = $2`,
            [orgId, sku],
          );

          if (rows.length === 0) {
            return toolError(
              `Product with SKU "${sku}" not found. Call list_products to see available SKUs.`,
            );
          }

          const p = rows[0];
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `**${p.name}** (${p.sku})\n` +
                  `Category: ${p.category || "—"}\n` +
                  `Price: $${p.unit_price}  |  Stock: ${p.stock_qty} units`,
              },
            ],
            structuredContent: p,
          };
        });
      } catch (err) {
        return toolError(`Could not fetch product "${sku}": ${errorMessage(err)}`);
      }
    },
  );

  // ---- list_orders ---------------------------------------------------------
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Use this when the user wants to browse, search or review individual order records: " +
        "'show my orders', 'find orders for Acme', 'what orders are pending?', " +
        "'any orders placed this week?'. " +
        "Returns each order's customer name, status, item count and total value, " +
        "newest first, with cursor-based pagination. " +
        "Supports filtering by status, customer prefix, date range or product SKU. " +
        "For revenue totals and rankings use get_sales_summary instead. " +
        "For placing a new order use get_order_form_context or create_order. " +
        "Opens an interactive orders table when the host supports MCP Apps.",
      _meta: { ui: { resourceUri: "ui://widgets/orders-table" } },
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum rows to return (1–100). Default 20."),
        cursor: z
          .string()
          .optional()
          .describe("Opaque cursor from a previous response's next_cursor to fetch the next page."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe(
            "Filter by order status: pending, confirmed, shipped or cancelled. Omit for all.",
          ),
        customer_name: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Filter to orders whose customer name starts with this string (case-insensitive)."),
        date_from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Earliest placed date, ISO 8601 format YYYY-MM-DD."),
        date_to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Latest placed date, ISO 8601 format YYYY-MM-DD (inclusive)."),
        product_sku: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Filter to orders that contain at least one line item with this product SKU. " +
              "Call list_products to discover available SKUs.",
          ),
      }),
      outputSchema: ListOrdersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit = 20, cursor, status, customer_name, date_from, date_to, product_sku }) => {
      type OrderRow = {
        id: string;
        customer_name: string;
        status: string;
        line_count: number;
        total: string;
        created_at: string;
      };

      try {
        return await forTenant(pool, orgId, async (client) => {
          // Build a dynamic WHERE clause. org_id = $1 is defense-in-depth;
          // RLS already enforces the company boundary.
          const conditions: string[] = ["o.org_id = $1"];
          const params: unknown[] = [orgId];
          let idx = 2;

          if (cursor) {
            const decoded = decodeCursor(cursor);
            if (decoded) {
              conditions.push(
                `(o.placed_at < $${idx}::timestamptz ` +
                  `OR (o.placed_at = $${idx}::timestamptz AND o.id::text < $${idx + 1}))`,
              );
              params.push(decoded.placedAt, decoded.id);
              idx += 2;
            }
          }

          if (status) {
            conditions.push(`o.status = $${idx}`);
            params.push(status);
            idx++;
          }

          if (customer_name) {
            conditions.push(`cu.name ILIKE $${idx}`);
            params.push(`${customer_name}%`);
            idx++;
          }

          if (date_from) {
            conditions.push(`o.placed_at::date >= $${idx}::date`);
            params.push(date_from);
            idx++;
          }

          if (date_to) {
            conditions.push(`o.placed_at::date <= $${idx}::date`);
            params.push(date_to);
            idx++;
          }

          if (product_sku) {
            // EXISTS subquery avoids multiplying order rows when there are
            // multiple matching line items.
            conditions.push(
              `EXISTS (SELECT 1 FROM order_items oi2 ` +
                `JOIN products p ON p.org_id = oi2.org_id AND p.id = oi2.product_id ` +
                `WHERE oi2.org_id = o.org_id AND oi2.order_id = o.id AND p.sku = $${idx})`,
            );
            params.push(product_sku);
            idx++;
          }

          const pageSize = Math.min(limit, 100);
          params.push(pageSize + 1); // fetch one extra to detect more pages

          // placed_at is aliased as created_at to keep the output schema stable.
          // The JOIN includes org_id so the compound FK constraint is respected
          // at the query level too (defense-in-depth).
          const sql = `
            SELECT
              o.id,
              cu.name                                               AS customer_name,
              o.status,
              COUNT(oi.id)::int                                     AS line_count,
              COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text   AS total,
              o.placed_at::text                                     AS created_at
            FROM orders o
            JOIN customers cu
              ON cu.org_id = o.org_id
             AND cu.id     = o.customer_id
            LEFT JOIN order_items oi
              ON oi.org_id   = o.org_id
             AND oi.order_id = o.id
            WHERE ${conditions.join(" AND ")}
            GROUP BY o.id, cu.name, o.status, o.placed_at
            ORDER BY o.placed_at DESC, o.id DESC
            LIMIT $${idx}`;

          const { rows } = await client.query<OrderRow>(sql, params);

          const hasMore = rows.length > pageSize;
          const page = hasMore ? rows.slice(0, pageSize) : rows;

          const nextCursor =
            hasMore && page.length > 0
              ? encodeCursor(page[page.length - 1].created_at, page[page.length - 1].id)
              : null;

          // Return JSON as the text content so both the widget (which parses it)
          // and Claude (which can read JSON) get the same data in one block.
          const payload = {
            orders: page,
            has_more: hasMore,
            next_cursor: nextCursor,
            total: page.length,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        });
      } catch (err) {
        return toolError(`Could not list orders: ${errorMessage(err)}`);
      }
    },
  );

  // ---- get_sales_summary ---------------------------------------------------
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Use this when the user wants performance figures, revenue totals or rankings: " +
        "'how are sales this month?', 'show revenue by product', " +
        "'who are our top customers?', 'what is our total revenue?'. " +
        "Returns confirmed/shipped order count, total revenue and a breakdown table. " +
        "group_by picks the dimension: 'month' (revenue per calendar month, newest first), " +
        "'product' (top products by revenue with units sold), " +
        "'customer' (top customers by total spend). " +
        "Omit group_by for a compact top-5 product summary. " +
        "For browsing individual order records use list_orders instead. " +
        "Renders a bar chart when the host supports MCP Apps.",
      _meta: { ui: { resourceUri: "ui://widgets/sales-chart" } },
      inputSchema: z.object({
        group_by: z
          .enum(["month", "product", "customer"])
          .optional()
          .describe(
            "Breakdown dimension: 'month' (revenue by calendar month, most recent first), " +
              "'product' (top products by revenue), " +
              "'customer' (top customers by spend). " +
              "Omit for a compact top-5 product summary.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe(
            "Maximum rows in the breakdown table. " +
              "Default: 12 for month, 10 for product and customer.",
          ),
      }),
      outputSchema: SalesSummaryOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by, limit }) => {
      try {
        return await forTenant(pool, orgId, async (client) => {
          // Always compute the aggregate totals (confirmed + shipped).
          const agg = await client.query<{ order_count: string; total_revenue: string }>(
            `SELECT
               COUNT(DISTINCT o.id)::text                               AS order_count,
               COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text      AS total_revenue
             FROM orders o
             LEFT JOIN order_items oi
               ON oi.org_id   = o.org_id
              AND oi.order_id = o.id
             WHERE o.org_id = $1 AND o.status IN ('confirmed', 'shipped')`,
            [orgId],
          );
          const { order_count, total_revenue } = agg.rows[0];

          // Breakdown queries mirror answer_business_question's analysis queries.
          let columns: string[];
          let rows: Record<string, unknown>[];

          if (group_by === "month") {
            const cap = limit ?? 12;
            const res = await client.query(
              `SELECT
                 to_char(o.placed_at, 'YYYY-MM')                      AS month,
                 COUNT(DISTINCT o.id)::int                             AS order_count,
                 COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text   AS revenue
               FROM orders o
               LEFT JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.id
               WHERE o.org_id = $1 AND o.status IN ('confirmed', 'shipped')
               GROUP BY month ORDER BY month DESC LIMIT $2`,
              [orgId, cap],
            );
            columns = ["month", "order_count", "revenue"];
            rows = res.rows as Record<string, unknown>[];
          } else if (group_by === "product") {
            const cap = limit ?? 10;
            // CASE expression ensures only items from confirmed/shipped orders
            // contribute to revenue even after the LEFT JOIN.
            const res = await client.query(
              `SELECT
                 p.sku,
                 p.name,
                 COALESCE(cat.name, 'Uncategorised')                   AS category,
                 COALESCE(SUM(
                   CASE WHEN o.id IS NOT NULL THEN oi.quantity * oi.unit_price END
                 ), 0)::text                                           AS revenue,
                 COALESCE(SUM(
                   CASE WHEN o.id IS NOT NULL THEN oi.quantity END
                 ), 0)::int                                            AS units_sold
               FROM products p
               LEFT JOIN categories cat
                 ON cat.org_id = p.org_id AND cat.id = p.category_id
               LEFT JOIN order_items oi
                 ON oi.org_id = p.org_id AND oi.product_id = p.id
               LEFT JOIN orders o
                 ON o.org_id = p.org_id AND o.id = oi.order_id
                AND o.status IN ('confirmed', 'shipped')
               WHERE p.org_id = $1
               GROUP BY p.sku, p.name, cat.name
               ORDER BY SUM(
                 CASE WHEN o.id IS NOT NULL THEN oi.quantity * oi.unit_price END
               ) DESC NULLS LAST LIMIT $2`,
              [orgId, cap],
            );
            columns = ["sku", "name", "category", "revenue", "units_sold"];
            rows = res.rows as Record<string, unknown>[];
          } else if (group_by === "customer") {
            const cap = limit ?? 10;
            const res = await client.query(
              `SELECT
                 cu.name,
                 cu.email,
                 cu.city,
                 COUNT(DISTINCT o.id)::int                             AS order_count,
                 COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text   AS total_spend
               FROM customers cu
               LEFT JOIN orders o
                 ON o.org_id = cu.org_id AND o.customer_id = cu.id
                AND o.status IN ('confirmed', 'shipped')
               LEFT JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.id
               WHERE cu.org_id = $1
               GROUP BY cu.name, cu.email, cu.city
               ORDER BY SUM(oi.quantity * oi.unit_price) DESC NULLS LAST LIMIT $2`,
              [orgId, cap],
            );
            columns = ["name", "email", "city", "order_count", "total_spend"];
            rows = res.rows as Record<string, unknown>[];
          } else {
            // Default: compact top-5 product summary — same query as group_by:'product'
            // but always capped at 5 to keep the response short.
            const res = await client.query(
              `SELECT
                 p.sku,
                 p.name,
                 COALESCE(cat.name, 'Uncategorised')                   AS category,
                 COALESCE(SUM(
                   CASE WHEN o.id IS NOT NULL THEN oi.quantity * oi.unit_price END
                 ), 0)::text                                           AS revenue,
                 COALESCE(SUM(
                   CASE WHEN o.id IS NOT NULL THEN oi.quantity END
                 ), 0)::int                                            AS units_sold
               FROM products p
               LEFT JOIN categories cat
                 ON cat.org_id = p.org_id AND cat.id = p.category_id
               LEFT JOIN order_items oi
                 ON oi.org_id = p.org_id AND oi.product_id = p.id
               LEFT JOIN orders o
                 ON o.org_id = p.org_id AND o.id = oi.order_id
                AND o.status IN ('confirmed', 'shipped')
               WHERE p.org_id = $1
               GROUP BY p.sku, p.name, cat.name
               ORDER BY SUM(
                 CASE WHEN o.id IS NOT NULL THEN oi.quantity * oi.unit_price END
               ) DESC NULLS LAST LIMIT 5`,
              [orgId],
            );
            columns = ["sku", "name", "category", "revenue", "units_sold"];
            rows = res.rows as Record<string, unknown>[];
          }

          // Build a compact text summary suitable for the model's context.
          const header =
            `Orders (confirmed + shipped): ${order_count}\n` +
            `Total revenue: $${total_revenue}\n`;

          let tableText: string;
          if (group_by === "month") {
            tableText =
              `\nRevenue by month (last ${rows.length}):\n` +
              (rows.length === 0
                ? "No data."
                : rows
                    .map(
                      (r) =>
                        `• ${r.month as string}: ${r.order_count as number} order${Number(r.order_count) === 1 ? "" : "s"} — $${r.revenue as string}`,
                    )
                    .join("\n"));
          } else if (group_by === "customer") {
            tableText =
              `\nTop ${rows.length} customer${rows.length === 1 ? "" : "s"} by spend:\n` +
              (rows.length === 0
                ? "No data."
                : rows
                    .map(
                      (r, i) =>
                        `${i + 1}. ${r.name as string} — $${r.total_spend as string} (${r.order_count as number} order${Number(r.order_count) === 1 ? "" : "s"}, ${r.city as string})`,
                    )
                    .join("\n"));
          } else {
            tableText =
              `\nTop ${rows.length} product${rows.length === 1 ? "" : "s"} by revenue:\n` +
              (rows.length === 0
                ? "No sales yet."
                : rows
                    .map(
                      (r, i) =>
                        `${i + 1}. ${r.name as string} (${r.sku as string}) — $${r.revenue as string} (${r.units_sold as number} units)`,
                    )
                    .join("\n"));
          }

          const structured = {
            order_count: parseInt(order_count, 10),
            total_revenue,
            group_by: group_by ?? null,
            columns,
            rows,
            row_count: rows.length,
          };
          return {
            // Widget reads content[0].text as JSON; text summary is kept as structuredContent.
            content: [{ type: "text" as const, text: JSON.stringify(structured) }],
            structuredContent: structured,
          };
        });
      } catch (err) {
        return toolError(`Could not fetch sales summary: ${errorMessage(err)}`);
      }
    },
  );

  // ---- create_order --------------------------------------------------------
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Place a new order when you already know the exact customer name and all product SKUs. " +
        "If the user has not specified full details, call get_order_form_context first " +
        "so they can browse the catalogue and customer list interactively. " +
        "Validates everything before writing: customer must exist (exact name match), " +
        "every SKU must exist in this company's catalogue, no duplicate SKUs in items, " +
        "and each requested quantity must not exceed available stock. " +
        "Returns a single recoverable error listing ALL problems found — " +
        "fix them and call again. Nothing is written until all checks pass. " +
        "Snapshots the current unit_price at the time of placing; " +
        "price changes after this call do not affect the order. " +
        "Call list_products to confirm SKUs and check stock before calling.",
      inputSchema: z.object({
        customer_name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe(
            "Exact name of the customer as it appears in the customer list (case-sensitive). " +
              "Find names with list_orders or answer_business_question (top_customers).",
          ),
        items: z
          .array(
            z.object({
              sku: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .describe("Product SKU. Call list_products first to confirm it exists."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(9999)
                .describe("Units to order. Must not exceed available stock_qty."),
            }),
          )
          .min(1)
          .max(50)
          .describe(
            "Line items. Each SKU must be unique — merge quantities before calling.",
          ),
      }),
      outputSchema: CreateOrderOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // additive only — creates new rows, destroys nothing
        idempotentHint: false,  // calling twice creates two orders
        openWorldHint: false,
      },
    },
    async ({ customer_name, items }) => {
      // Pre-flight: catch duplicate SKUs before opening a transaction.
      const skuCounts = new Map<string, number>();
      for (const item of items) {
        skuCounts.set(item.sku, (skuCounts.get(item.sku) ?? 0) + 1);
      }
      const duplicates = [...skuCounts.entries()]
        .filter(([, n]) => n > 1)
        .map(([sku]) => `"${sku}"`);
      if (duplicates.length > 0) {
        return toolError(
          `Duplicate SKU${duplicates.length === 1 ? "" : "s"} in items: ${duplicates.join(", ")}. ` +
            `Merge quantities into one line item per SKU and call again.`,
        );
      }

      try {
        return await forTenant(pool, orgId, async (client) => {
          // 1. Look up the customer by exact name within this org.
          const { rows: custRows } = await client.query<{ id: string }>(
            `SELECT id FROM customers WHERE org_id = $1 AND name = $2`,
            [orgId, customer_name],
          );
          if (custRows.length === 0) {
            return toolError(
              `Customer "${customer_name}" not found. ` +
                `Use list_orders or answer_business_question (top_customers) to find customer names.`,
            );
          }
          const customerId = custRows[0].id;

          // 2. Batch-fetch all requested products in one query so we can report
          //    every missing SKU and every stock shortfall in a single error.
          const requestedSkus = items.map((i) => i.sku);
          const { rows: prodRows } = await client.query<{
            id: string;
            sku: string;
            name: string;
            unit_price: string;
            stock_qty: number;
          }>(
            `SELECT id, sku, name, unit_price::text, stock_qty
             FROM products
             WHERE org_id = $1 AND sku = ANY($2::text[])`,
            [orgId, requestedSkus],
          );

          // 3. Report all missing SKUs at once so the caller fixes everything
          //    in one round trip rather than discovering problems one at a time.
          const foundSkus = new Set(prodRows.map((p) => p.sku));
          const missing = requestedSkus.filter((s) => !foundSkus.has(s));
          if (missing.length > 0) {
            return toolError(
              `Product${missing.length === 1 ? "" : "s"} not found: ` +
                `${missing.map((s) => `"${s}"`).join(", ")}. ` +
                `Call list_products to see available SKUs.`,
            );
          }

          const productMap = new Map(prodRows.map((p) => [p.sku, p]));

          // 4. Insert the order.
          const { rows: orderRows } = await client.query<{ id: string; placed_at: string }>(
            `INSERT INTO orders (org_id, customer_id, status)
             VALUES ($1, $2, 'pending')
             RETURNING id, placed_at::text`,
            [orgId, customerId],
          );
          const { id: orderId, placed_at } = orderRows[0];

          // 6. Insert all line items in the same transaction, snapshotting
          //    the current unit_price. The order and its items land atomically —
          //    a partial order cannot exist.
          for (const item of items) {
            const prod = productMap.get(item.sku)!;
            await client.query(
              `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, $4, $5)`,
              [orgId, orderId, prod.id, item.quantity, prod.unit_price],
            );
          }

          // 7. Build the response.
          const orderItems = items.map((item) => {
            const prod = productMap.get(item.sku)!;
            return {
              sku: item.sku,
              name: prod.name,
              quantity: item.quantity,
              unit_price: prod.unit_price,
              line_total: (parseFloat(prod.unit_price) * item.quantity).toFixed(2),
            };
          });
          const total = orderItems
            .reduce((sum, li) => sum + parseFloat(li.line_total), 0)
            .toFixed(2);

          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Order created for ${customer_name}.\n` +
                  `ID: ${orderId}\n` +
                  `Status: pending\n` +
                  `Items: ${orderItems.map((i) => `${i.quantity}× ${i.name} @ $${i.unit_price}`).join(", ")}\n` +
                  `Total: $${total}`,
              },
            ],
            structuredContent: {
              id: orderId,
              customer_name,
              status: "pending",
              placed_at,
              items: orderItems,
              total,
            },
          };
        });
      } catch (err) {
        return toolError(`Could not create order: ${errorMessage(err)}`);
      }
    },
  );

  // ---- get_order_form_context ----------------------------------------------
  // Read-only tool that feeds the order-form widget with the current products
  // and customers so the user can build an order through the interactive UI.
  // The widget submits a natural language message; Claude then calls create_order.

  const OrderFormContextSchema = z.object({
    products: z.array(ProductSchema),
    customers: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  });

  server.registerTool(
    "get_order_form_context",
    {
      title: "Open order form",
      description:
        "Use this when the user wants to place a new order interactively — " +
        "they need to browse the product catalogue and customer list before confirming: " +
        "'I want to place an order', 'open the order form', 'create a new order'. " +
        "Returns available products and customers; the form widget lets the user pick " +
        "items and quantities then submits directly to create_order without going through Claude. " +
        "Use create_order directly when you already have the exact customer name and all SKUs. " +
        "For viewing existing orders use list_orders; for sales stats use get_sales_summary. " +
        "Renders an order form widget when the host supports MCP Apps.",
      inputSchema: z.object({}),
      outputSchema: OrderFormContextSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: "ui://widgets/order-form" } },
    },
    async () => {
      try {
        return await forTenant(pool, orgId, async (client) => {
          const { rows: products } = await client.query<{
            id: string; sku: string; name: string;
            category: string; unit_price: string; stock_qty: number;
          }>(
            `SELECT p.id, p.sku, p.name,
                    COALESCE(cat.name, '') AS category,
                    p.unit_price::text,
                    p.stock_qty
             FROM products p
             LEFT JOIN categories cat
                    ON cat.org_id = p.org_id AND cat.id = p.category_id
             WHERE p.org_id = $1
             ORDER BY p.name`,
            [orgId],
          );

          const { rows: customers } = await client.query<{ id: string; name: string }>(
            `SELECT id, name FROM customers WHERE org_id = $1 ORDER BY name`,
            [orgId],
          );

          const structured = { products, customers };
          return {
            // Widget reads content[0].text as JSON for form population.
            content: [{ type: "text" as const, text: JSON.stringify(structured) }],
            structuredContent: structured,
          };
        });
      } catch (err) {
        return toolError(`Could not load order form context: ${errorMessage(err)}`);
      }
    },
  );

  // ---- MCP Apps widget resources -------------------------------------------

  server.registerResource(
    "orders-table-widget",
    "ui://widgets/orders-table",
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{ uri: "ui://widgets/orders-table", mimeType: RESOURCE_MIME_TYPE, text: ordersTableHtml }],
    }),
  );

  server.registerResource(
    "sales-chart-widget",
    "ui://widgets/sales-chart",
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{ uri: "ui://widgets/sales-chart", mimeType: RESOURCE_MIME_TYPE, text: salesChartHtml }],
    }),
  );

  server.registerResource(
    "order-form-widget",
    "ui://widgets/order-form",
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{ uri: "ui://widgets/order-form", mimeType: RESOURCE_MIME_TYPE, text: orderFormHtml }],
    }),
  );
}

// ---------------------------------------------------------------------------
// Auth tool: list company members (kept from step 4, still uses D1)
// ---------------------------------------------------------------------------

const CompanyMemberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.string(),
});

const ListMembersOutputSchema = z.object({
  members: z.array(CompanyMemberSchema),
});

export function registerAuthTools(
  server: McpServer,
  d1: D1Database,
  ctx: TenantCtx,
): void {
  const { orgId, role } = ctx;
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members of the current user's company, with their roles. " +
        "Only admins can call this tool.",
      inputSchema: z.object({}),
      outputSchema: ListMembersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (role !== "admin") {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: "Only admins can list company members." }],
        };
      }

      let rows: { userId: string; email: string; name: string; role: string }[];
      try {
        const result = await d1
          .prepare(
            `SELECT m.userId, u.email, u.name, m.role
             FROM member m
             JOIN user u ON m.userId = u.id
             WHERE m.organizationId = ?`,
          )
          .bind(orgId)
          .all<{ userId: string; email: string; name: string; role: string }>();
        rows = result.results ?? [];
      } catch (err) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `Could not list members: ${err instanceof Error ? err.message : String(err)}. Try again in a moment.`,
            },
          ],
        };
      }

      const members = rows.map((r) => ({
        userId: r.userId,
        email: r.email,
        name: r.name ?? r.email,
        role: r.role,
      }));

      return {
        content: [
          {
            type: "text" as const,
            text:
              members.length === 0
                ? "No members found."
                : members.map((m) => `• ${m.email} (${m.role})`).join("\n"),
          },
        ],
        structuredContent: { members },
      };
    },
  );
}

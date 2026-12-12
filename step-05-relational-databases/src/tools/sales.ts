import type { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { z } from "zod";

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
  total: z.number().int(),
});

const TopProductSchema = z.object({
  sku: z.string(),
  name: z.string(),
  revenue: z.string(),
  units_sold: z.number().int(),
});

const SalesSummaryOutputSchema = z.object({
  order_count: z.number().int(),
  total_revenue: z.string(),
  top_products: z.array(TopProductSchema),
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

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerSales(server: McpServer, pool: Pool, orgId: string): void {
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

      try {
        const { rows, rowCount } = category
          ? await pool.query<ProductRow>(
              `${baseSelect} AND cat.name = $2 ORDER BY p.name`,
              [orgId, category],
            )
          : await pool.query<ProductRow>(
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
        const { rows } = await pool.query<{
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
        "List the company's orders, newest first. " +
        "Each row includes the customer name, status, number of line items and total value. " +
        "Optionally filter by status. Results are capped at 50.",
      inputSchema: z.object({
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe(
            "Filter by order status: pending, confirmed, shipped or cancelled. Omit for all.",
          ),
      }),
      outputSchema: ListOrdersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status }) => {
      const LIMIT = 50;
      type OrderRow = {
        id: string;
        customer_name: string;
        status: string;
        line_count: number;
        total: string;
        created_at: string;
      };

      // placed_at is aliased as created_at to keep the output schema stable.
      // The JOIN includes org_id so the compound FK constraint is respected
      // at the query level too (defense-in-depth).
      const baseQuery = `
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
        WHERE o.org_id = $1`;

      try {
        const { rows, rowCount } = status
          ? await pool.query<OrderRow>(
              `${baseQuery} AND o.status = $2
               GROUP BY o.id, cu.name, o.status, o.placed_at
               ORDER BY o.placed_at DESC
               LIMIT $3`,
              [orgId, status, LIMIT],
            )
          : await pool.query<OrderRow>(
              `${baseQuery}
               GROUP BY o.id, cu.name, o.status, o.placed_at
               ORDER BY o.placed_at DESC
               LIMIT $2`,
              [orgId, LIMIT],
            );

        const total = rowCount ?? rows.length;
        const summary =
          rows.length === 0
            ? "No orders found."
            : `${rows.length} order${rows.length === 1 ? "" : "s"}` +
              (rows.length === LIMIT ? " (capped at 50; there may be more)" : "") +
              ":\n" +
              rows
                .map(
                  (o) =>
                    `• [${o.id.slice(0, 8)}…] ${o.customer_name} — ${o.status} — $${o.total}`,
                )
                .join("\n");

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: { orders: rows, total },
        };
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
        "Return aggregate sales figures for the company: total confirmed/shipped order count, " +
        "total revenue, and the top 5 products by revenue. " +
        "Only confirmed and shipped orders are counted.",
      inputSchema: z.object({}),
      outputSchema: SalesSummaryOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const [countRes, topRes] = await Promise.all([
          pool.query<{ order_count: string; total_revenue: string }>(
            `SELECT
               COUNT(DISTINCT o.id)::text                               AS order_count,
               COALESCE(SUM(oi.quantity * oi.unit_price), 0)::text      AS total_revenue
             FROM orders o
             LEFT JOIN order_items oi
               ON oi.org_id   = o.org_id
              AND oi.order_id = o.id
             WHERE o.org_id = $1
               AND o.status IN ('confirmed', 'shipped')`,
            [orgId],
          ),
          // The CASE expression ensures only items from confirmed/shipped orders
          // contribute to revenue — a plain LEFT JOIN condition would still count
          // items from pending orders because the order_items join happens first.
          pool.query<{ sku: string; name: string; revenue: string; units_sold: string }>(
            `SELECT
               p.sku,
               p.name,
               COALESCE(SUM(
                 CASE WHEN o.id IS NOT NULL
                      THEN oi.quantity * oi.unit_price END
               ), 0)::text AS revenue,
               COALESCE(SUM(
                 CASE WHEN o.id IS NOT NULL THEN oi.quantity END
               ), 0)::text AS units_sold
             FROM products p
             LEFT JOIN order_items oi
               ON oi.org_id    = p.org_id
              AND oi.product_id = p.id
             LEFT JOIN orders o
               ON o.org_id = p.org_id
              AND o.id     = oi.order_id
              AND o.status IN ('confirmed', 'shipped')
             WHERE p.org_id = $1
             GROUP BY p.sku, p.name
             ORDER BY SUM(
               CASE WHEN o.id IS NOT NULL THEN oi.quantity * oi.unit_price END
             ) DESC NULLS LAST
             LIMIT 5`,
            [orgId],
          ),
        ]);

        const { order_count, total_revenue } = countRes.rows[0];
        const top_products = topRes.rows.map((r) => ({
          ...r,
          units_sold: parseInt(r.units_sold, 10),
        }));

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Orders (confirmed + shipped): ${order_count}\n` +
                `Total revenue: $${total_revenue}\n\n` +
                `Top products by revenue:\n` +
                (top_products.length === 0
                  ? "No sales yet."
                  : top_products
                      .map(
                        (p, i) =>
                          `${i + 1}. ${p.name} (${p.sku}) — $${p.revenue} (${p.units_sold} units)`,
                      )
                      .join("\n")),
            },
          ],
          structuredContent: {
            order_count: parseInt(order_count, 10),
            total_revenue,
            top_products,
          },
        };
      } catch (err) {
        return toolError(`Could not fetch sales summary: ${errorMessage(err)}`);
      }
    },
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
  orgId: string,
  role: string,
): void {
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

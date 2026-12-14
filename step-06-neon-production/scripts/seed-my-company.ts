/**
 * Copy the demo company's data into your own company.
 *
 * Find your orgId after signing in by running:
 *   cf d1 execute <db-id> --command "SELECT id,name FROM organization" --local
 *
 * Usage:
 *   npm run db:seed -- <orgId>
 *   DATABASE_URL=<url> npx tsx scripts/seed-my-company.ts <orgId>
 *
 * DATABASE_URL must be the OWNER role connection string (not the connector role),
 * because the script reads from the demo org and writes to the target org.
 * After migration 007 (FORCE RLS), each database phase uses a separate connection
 * with the matching app.tenant_id set for that transaction.
 *
 * The script clears all existing data for the target org before copying,
 * so it is safe to run more than once.
 */

import { Pool, PoolClient } from "pg";
import { readFileSync } from "fs";

// Auto-load .dev.vars if DATABASE_URL is not already in the environment.
if (!process.env["DATABASE_URL"]) {
  try {
    for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
      if (line.startsWith("#") || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (key && !process.env[key]) process.env[key] = val;
    }
  } catch { /* .dev.vars absent */ }
}

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: npm run db:seed -- <orgId>");
  process.exit(1);
}
const url = process.env["DATABASE_URL"];
if (!url) {
  console.error("DATABASE_URL env var required (set it in .dev.vars or the environment).");
  process.exit(1);
}

// Run fn inside a BEGIN/set_config/COMMIT transaction for a specific tenant.
async function withTenant<T>(
  client: PoolClient,
  tenant: string,
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
  try {
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

type DemoData = {
  categories: Array<{ id: string; name: string; description: string | null }>;
  products: Array<{
    demo_id: string;
    sku: string;
    name: string;
    cat_name: string | null;
    unit_price: string;
    stock_qty: number;
  }>;
  customers: Array<{
    demo_id: string;
    name: string;
    email: string | null;
    city: string;
  }>;
  orders: Array<{
    demo_id: string;
    customer_id: string;
    status: string;
    placed_at: string;
  }>;
  orderItems: Array<{
    demo_order_id: string;
    sku: string;
    quantity: number;
    unit_price: string;
  }>;
};

async function run(connectionString: string, target: string): Promise<void> {
  const pool = new Pool({ connectionString });
  pool.on("error", (err) => console.error("[pg pool]", err.message));

  // ── Phase 1: read demo data (tenant = 'demo') ───────────────────────────
  // After migration 007 (FORCE RLS) even the owner role needs app.tenant_id set.
  const readClient = await pool.connect();
  let demo: DemoData;
  try {
    demo = await withTenant(readClient, "demo", async (c) => {
      const { rows: categories } = await c.query<{
        id: string;
        name: string;
        description: string | null;
      }>(
        "SELECT id, name, description FROM categories WHERE org_id = 'demo'",
      );

      const { rows: products } = await c.query<{
        demo_id: string;
        sku: string;
        name: string;
        cat_name: string | null;
        unit_price: string;
        stock_qty: number;
      }>(
        `SELECT
           p.id          AS demo_id,
           p.sku,
           p.name,
           cat.name      AS cat_name,
           p.unit_price::text,
           p.stock_qty
         FROM products p
         LEFT JOIN categories cat
                ON cat.org_id = p.org_id
               AND cat.id     = p.category_id
         WHERE p.org_id = 'demo'`,
      );

      const { rows: customers } = await c.query<{
        demo_id: string;
        name: string;
        email: string | null;
        city: string;
      }>(
        "SELECT id AS demo_id, name, email, city FROM customers WHERE org_id = 'demo'",
      );

      const { rows: orders } = await c.query<{
        demo_id: string;
        customer_id: string;
        status: string;
        placed_at: string;
      }>(
        `SELECT id AS demo_id, customer_id, status, placed_at
         FROM orders WHERE org_id = 'demo' ORDER BY placed_at`,
      );

      // Fetch order_items with the product SKU (not the demo product ID).
      // This lets us remap to target product IDs by SKU in the write phase,
      // without needing to cross-query demo product rows there.
      const { rows: orderItems } = await c.query<{
        demo_order_id: string;
        sku: string;
        quantity: number;
        unit_price: string;
      }>(
        `SELECT
           oi.order_id    AS demo_order_id,
           p.sku,
           oi.quantity,
           oi.unit_price::text
         FROM order_items oi
         JOIN products p
           ON p.org_id = oi.org_id
          AND p.id     = oi.product_id
         WHERE oi.org_id = 'demo'`,
      );

      return { categories, products, customers, orders, orderItems };
    });
  } finally {
    readClient.release();
  }

  // ── Phase 2: write to target (tenant = target) ──────────────────────────
  const writeClient = await pool.connect();
  let catCount = 0;
  let prodCount = 0;
  let custCount = 0;
  let ordCount = 0;
  try {
    await withTenant(writeClient, target, async (c) => {
      // Clear existing data. org_id = $1 is redundant with RLS but kept for clarity.
      // ON DELETE CASCADE from orders → order_items, so deleting orders is enough.
      await c.query("DELETE FROM orders     WHERE org_id = $1", [target]);
      await c.query("DELETE FROM customers  WHERE org_id = $1", [target]);
      await c.query("DELETE FROM products   WHERE org_id = $1", [target]);
      await c.query("DELETE FROM categories WHERE org_id = $1", [target]);

      // 1. categories
      const catByName = new Map<string, string>();
      for (const cat of demo.categories) {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO categories (org_id, name, description)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [target, cat.name, cat.description],
        );
        catByName.set(cat.name, rows[0].id);
        catCount++;
      }

      // 2. products → track SKU → target_id mapping
      const prodBySkU = new Map<string, string>();
      for (const p of demo.products) {
        const catId = p.cat_name ? (catByName.get(p.cat_name) ?? null) : null;
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO products (org_id, sku, name, category_id, unit_price, stock_qty)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [target, p.sku, p.name, catId, p.unit_price, p.stock_qty],
        );
        prodBySkU.set(p.sku, rows[0].id);
        prodCount++;
      }

      // 3. customers → track demo_id → target_id mapping
      const custByDemoId = new Map<string, string>();
      for (const cu of demo.customers) {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO customers (org_id, name, email, city)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [target, cu.name, cu.email, cu.city],
        );
        custByDemoId.set(cu.demo_id, rows[0].id);
        custCount++;
      }

      // 4. orders and order_items
      const orderByDemoId = new Map<string, string>();
      for (const o of demo.orders) {
        const targetCustId = custByDemoId.get(o.customer_id);
        if (!targetCustId) continue;
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO orders (org_id, customer_id, status, placed_at)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [target, targetCustId, o.status, o.placed_at],
        );
        orderByDemoId.set(o.demo_id, rows[0].id);
        ordCount++;
      }

      for (const oi of demo.orderItems) {
        const targetOrderId = orderByDemoId.get(oi.demo_order_id);
        const targetProdId = prodBySkU.get(oi.sku);
        if (!targetOrderId || !targetProdId) continue;
        await c.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5)`,
          [target, targetOrderId, targetProdId, oi.quantity, oi.unit_price],
        );
      }
    });
  } finally {
    writeClient.release();
  }

  await pool.end();

  console.log(`Seeded org "${target}" from demo data:`);
  console.log(`  Categories : ${catCount}`);
  console.log(`  Products   : ${prodCount}`);
  console.log(`  Customers  : ${custCount}`);
  console.log(`  Orders     : ${ordCount}`);
}

run(url, orgId).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

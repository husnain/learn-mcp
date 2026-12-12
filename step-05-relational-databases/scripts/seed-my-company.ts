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
 * The script clears all existing data for the target org before copying,
 * so it is safe to run more than once.
 */

import { Pool } from "pg";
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

async function run(connectionString: string, target: string): Promise<void> {
  const pool = new Pool({ connectionString });
  pool.on("error", (err) => console.error("[pg pool]", err.message));

  try {
    await pool.query("BEGIN");

    // ── Clear existing data for this org ─────────────────────────────────────
    // ON DELETE CASCADE from orders → order_items, so deleting orders is enough.
    await pool.query("DELETE FROM orders     WHERE org_id = $1", [target]);
    await pool.query("DELETE FROM customers  WHERE org_id = $1", [target]);
    await pool.query("DELETE FROM products   WHERE org_id = $1", [target]);
    await pool.query("DELETE FROM categories WHERE org_id = $1", [target]);

    // ── 1. categories ────────────────────────────────────────────────────────
    const { rows: catRows } = await pool.query<{ id: string; name: string }>(
      `INSERT INTO categories (org_id, name, description)
         SELECT $1, name, description FROM categories WHERE org_id = 'demo'
       RETURNING id, name`,
      [target],
    );
    const catByName = new Map<string, string>(catRows.map((c) => [c.name, c.id]));

    // ── 2. products ──────────────────────────────────────────────────────────
    // Fetch demo products with their category names (not IDs, which belong to demo).
    const { rows: prodRows } = await pool.query<{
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

    const prodByDemoId = new Map<string, string>();
    for (const p of prodRows) {
      const catId = p.cat_name ? (catByName.get(p.cat_name) ?? null) : null;
      const { rows: inserted } = await pool.query<{ id: string }>(
        `INSERT INTO products (org_id, sku, name, category_id, unit_price, stock_qty)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [target, p.sku, p.name, catId, p.unit_price, p.stock_qty],
      );
      prodByDemoId.set(p.demo_id, inserted[0].id);
    }

    // ── 3. customers ─────────────────────────────────────────────────────────
    const { rows: custRows } = await pool.query<{
      demo_id: string;
      name: string;
      email: string | null;
      city: string;
    }>(
      "SELECT id AS demo_id, name, email, city FROM customers WHERE org_id = 'demo'",
    );

    const custByDemoId = new Map<string, string>();
    for (const cu of custRows) {
      const { rows: inserted } = await pool.query<{ id: string }>(
        `INSERT INTO customers (org_id, name, email, city)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [target, cu.name, cu.email, cu.city],
      );
      custByDemoId.set(cu.demo_id, inserted[0].id);
    }

    // ── 4. orders and order_items ────────────────────────────────────────────
    const { rows: orderRows } = await pool.query<{
      demo_id: string;
      customer_id: string;
      status: string;
      placed_at: string;
    }>(
      `SELECT id AS demo_id, customer_id, status, placed_at
       FROM orders WHERE org_id = 'demo' ORDER BY placed_at`,
    );

    for (const o of orderRows) {
      const targetCustId = custByDemoId.get(o.customer_id);
      if (!targetCustId) continue;

      const { rows: ordInserted } = await pool.query<{ id: string }>(
        `INSERT INTO orders (org_id, customer_id, status, placed_at)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [target, targetCustId, o.status, o.placed_at],
      );
      const targetOrderId = ordInserted[0].id;

      // Remap product IDs via SKU join so this works even after a re-seed.
      await pool.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, $2, p_target.id, oi.quantity, oi.unit_price
         FROM   order_items oi
         JOIN   products p_demo   ON p_demo.org_id   = 'demo'   AND p_demo.id    = oi.product_id
         JOIN   products p_target ON p_target.org_id = $1       AND p_target.sku = p_demo.sku
         WHERE  oi.org_id = 'demo' AND oi.order_id = $3`,
        [target, targetOrderId, o.demo_id],
      );
    }

    await pool.query("COMMIT");

    console.log(`Seeded org "${target}" from demo data:`);
    console.log(`  Categories : ${catRows.length}`);
    console.log(`  Products   : ${prodRows.length}`);
    console.log(`  Customers  : ${custRows.length}`);
    console.log(`  Orders     : ${orderRows.length}`);
  } catch (err) {
    await pool.query("ROLLBACK");
    throw err;
  } finally {
    await pool.end();
  }
}

run(url, orgId).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

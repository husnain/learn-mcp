import { env, runDurableObjectAlarm } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
// ?raw import bundles the source text at build time, making it accessible in
// Worker context (Miniflare's virtual FS does not expose arbitrary disk paths).
import salesSrc from "../src/tools/sales.ts?raw";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "../src/server";
import { fetchClientMetadataResource } from "../src/auth";
import { forTenant } from "../src/db";
import { resolveTenant, tenantKey, tenantObjectName } from "../src/tenant";
import type { TenantCtx, TenantEnvelope } from "../src/tenant";
import { getUserState } from "../src/user-state";
import { getPool } from "../src/db";

// HYPERDRIVE_LOCAL_URL must be set in .dev.vars to run the sales and isolation suites.
// Without it those suites are skipped so the auth/security tests still run.
// DATABASE_URL (owner role) is used by vitest.setup.ts for migrations.
//
// DB_URL drives the skipIf check: truthy when HYPERDRIVE is configured.
// CONNECTOR_URL must be read lazily (inside hooks/tests, not at module level)
// because test files run in Worker context where env is only populated during
// test execution. Newer @cloudflare/vitest-plugin returns *.hyperdrive.local
// from env.HYPERDRIVE.connectionString — that proxy only works inside Worker
// fetch context, so direct new Pool() calls use HYPERDRIVE_LOCAL_URL instead.
const hyperdrive = (env as unknown as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE;
const DB_URL = hyperdrive?.connectionString;

/** Read the stockroom_connector direct URL from env at call time (lazy). */
function connectorUrl(): string | undefined {
  return (env as Env).HYPERDRIVE_LOCAL_URL || undefined;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const worker = exports.default!;

/** Reads a JSON-RPC response whether the server answered as plain JSON or as an SSE stream. */
async function readJsonRpc(response: Response): Promise<unknown> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice("data: ".length))
      .join("");
    return JSON.parse(data);
  }
  return JSON.parse(body);
}

function makeMcpHandler(
  userId: string,
  orgId: string,
  role: string,
  bindingName: string = "HYPERDRIVE",
) {
  const testEnv = {
    ...env,
    BETTER_AUTH_SECRET: "test-secret",
    BETTER_AUTH_URL: "http://localhost:8787",
  } as Env;

  const handler = createMcpHandler(
    () => createServer(testEnv, { userId, orgId, role, tier: "shared", bindingName }),
    { route: "/mcp" },
  );

  return (body: object) =>
    handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      }),
      testEnv,
      {} as ExecutionContext,
    );
}

async function toolResult(
  call: (body: object) => Promise<Response>,
  id: number,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await call({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const msg = await readJsonRpc(res) as {
    id: number;
    result: {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };
  expect(msg.id).toBe(id);
  return msg.result;
}

// Each suite gets a unique orgId so its rows never collide with other suites,
// even when tests run in parallel across files.
function testOrg(label: string) {
  return `test-${label}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Auth infrastructure (tested via the full Worker HTTP layer)
// ---------------------------------------------------------------------------

describe("auth infrastructure", () => {
  it("POST /mcp without a Bearer token returns 401 with WWW-Authenticate containing resource_metadata", async () => {
    const res = await worker.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");
  });

  it("GET /sign-in returns an HTML sign-in page", async () => {
    const res = await worker.fetch("http://localhost/sign-in");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<form");
    expect(html).toContain("email");
  });

  it("GET /consent returns an HTML consent page", async () => {
    const res = await worker.fetch(
      "http://localhost/consent?code=testcode&client_id=test-client&scope=mcp",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Authorize");
  });
});

// ---------------------------------------------------------------------------
// Sales tools (require HYPERDRIVE_LOCAL_URL in .dev.vars)
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("sales tools", () => {
  const orgId = testOrg("sales");
  const call = makeMcpHandler("test-user", orgId, "admin");

  let pool: Pool;

  beforeAll(async () => {
    if (!DB_URL) return;
    const url = connectorUrl();
    if (!url) return;
    pool = new Pool({ connectionString: url });

    // Seed: one category, one product linked to it, and one customer.
    // After migration 007 (FORCE RLS), every DML must run inside forTenant.
    await forTenant(pool, orgId, async (c) => {
      const { rows: cats } = await c.query<{ id: string }>(
        `INSERT INTO categories(org_id, name) VALUES ($1, 'widgets') RETURNING id`,
        [orgId],
      );
      await c.query(
        `INSERT INTO products(org_id, sku, name, category_id, unit_price, stock_qty)
         VALUES ($1, 'WIDGET-001', 'Super Widget', $2, 49.99, 100)`,
        [orgId, cats[0].id],
      );
      await c.query(
        `INSERT INTO customers(org_id, name, email)
         VALUES ($1, 'Acme Corp', 'acme@example.com')`,
        [orgId],
      );
    });
  });

  afterAll(async () => {
    if (!pool) return;
    await forTenant(pool, orgId, async (c) => {
      // ON DELETE CASCADE from orders → order_items; delete orders first.
      await c.query("DELETE FROM orders    WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM products  WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
    });
    await pool.end();
  });

  it("list_products returns the seeded product", async () => {
    const result = await toolResult(call, 1, "list_products", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { products: Array<{ sku: string }> };
    expect(sc.products.some((p) => p.sku === "WIDGET-001")).toBe(true);
  });

  it("list_products filters by category", async () => {
    const result = await toolResult(call, 2, "list_products", { category: "widgets" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { products: Array<{ sku: string }> };
    expect(sc.products.every((p) => p.sku === "WIDGET-001")).toBe(true);

    const none = await toolResult(call, 3, "list_products", { category: "nonexistent" });
    expect(none.isError).toBeFalsy();
    const scNone = none.structuredContent as { products: unknown[] };
    expect(scNone.products).toHaveLength(0);
  });

  it("get_product returns correct details for a known SKU", async () => {
    const result = await toolResult(call, 4, "get_product", { sku: "WIDGET-001" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { sku: string; name: string; unit_price: string };
    expect(sc.sku).toBe("WIDGET-001");
    expect(sc.name).toBe("Super Widget");
    expect(parseFloat(sc.unit_price)).toBeCloseTo(49.99);
  });

  it("get_product returns isError for an unknown SKU", async () => {
    const result = await toolResult(call, 5, "get_product", { sku: "NO-SUCH-SKU" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("list_orders returns empty when no orders exist", async () => {
    const result = await toolResult(call, 6, "list_orders", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { orders: unknown[] };
    expect(sc.orders).toHaveLength(0);
  });

  it("create_order places an order for a known customer and SKU", async () => {
    const result = await toolResult(call, 11, "create_order", {
      customer_name: "Acme Corp",
      items: [{ sku: "WIDGET-001", quantity: 3 }],
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      id: string;
      customer_name: string;
      status: string;
      items: Array<{ sku: string; quantity: number; line_total: string }>;
      total: string;
    };
    expect(sc.customer_name).toBe("Acme Corp");
    expect(sc.status).toBe("pending");
    expect(sc.items).toHaveLength(1);
    expect(sc.items[0].sku).toBe("WIDGET-001");
    expect(sc.items[0].quantity).toBe(3);
    expect(parseFloat(sc.total)).toBeCloseTo(149.97);
  });

  it("create_order returns isError for an unknown customer", async () => {
    const result = await toolResult(call, 12, "create_order", {
      customer_name: "No Such Customer",
      items: [{ sku: "WIDGET-001", quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });

  it("create_order returns isError for an unknown SKU", async () => {
    const result = await toolResult(call, 13, "create_order", {
      customer_name: "Acme Corp",
      items: [{ sku: "NO-SUCH-SKU", quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });

  it("create_order reports all missing SKUs in one error", async () => {
    const result = await toolResult(call, 21, "create_order", {
      customer_name: "Acme Corp",
      items: [
        { sku: "MISSING-A", quantity: 1 },
        { sku: "MISSING-B", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("MISSING-A");
    expect(result.content[0].text).toContain("MISSING-B");
  });

  it("create_order returns isError for duplicate SKUs", async () => {
    const result = await toolResult(call, 22, "create_order", {
      customer_name: "Acme Corp",
      items: [
        { sku: "WIDGET-001", quantity: 1 },
        { sku: "WIDGET-001", quantity: 2 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("duplicate");
    expect(result.content[0].text).toContain("WIDGET-001");
  });

  it("create_order returns isError when quantity exceeds stock", async () => {
    // WIDGET-001 has stock_qty=100; requesting 101 should fail.
    const result = await toolResult(call, 23, "create_order", {
      customer_name: "Acme Corp",
      items: [{ sku: "WIDGET-001", quantity: 101 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("stock");
    expect(result.content[0].text).toContain("WIDGET-001");
  });

  it("list_orders and get_sales_summary reflect a seeded order", async () => {
    if (!pool) return;

    // Find the seeded customer and product IDs using forTenant.
    const { customers, products } = await forTenant(pool, orgId, async (c) => {
      const { rows: cs } = await c.query<{ id: string }>(
        "SELECT id FROM customers WHERE org_id = $1",
        [orgId],
      );
      const { rows: ps } = await c.query<{ id: string }>(
        "SELECT id FROM products WHERE org_id = $1 AND sku = 'WIDGET-001'",
        [orgId],
      );
      return { customers: cs, products: ps };
    });

    // Insert a confirmed order with one line item.
    const { orderId } = await forTenant(pool, orgId, async (c) => {
      const { rows: orderRows } = await c.query<{ id: string }>(
        `INSERT INTO orders(org_id, customer_id, status)
         VALUES ($1, $2, 'confirmed') RETURNING id`,
        [orgId, customers[0].id],
      );
      const oid = orderRows[0].id;
      await c.query(
        `INSERT INTO order_items(org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, 2, 49.99)`,
        [orgId, oid, products[0].id],
      );
      return { orderId: oid };
    });

    // list_orders should include this order.
    const listResult = await toolResult(call, 7, "list_orders", {});
    expect(listResult.isError).toBeFalsy();
    const sc = listResult.structuredContent as {
      orders: Array<{ id: string; status: string; total: string }>;
    };
    const found = sc.orders.find((o) => o.id === orderId);
    expect(found).toBeDefined();
    expect(found?.status).toBe("confirmed");
    expect(parseFloat(found?.total ?? "0")).toBeCloseTo(99.98);

    // get_sales_summary should count this order and its revenue.
    const sumResult = await toolResult(call, 8, "get_sales_summary", {});
    expect(sumResult.isError).toBeFalsy();
    const sum = sumResult.structuredContent as {
      order_count: number;
      total_revenue: string;
      rows: Array<{ sku: string; revenue: string }>;
    };
    expect(sum.order_count).toBeGreaterThanOrEqual(1);
    expect(parseFloat(sum.total_revenue)).toBeGreaterThanOrEqual(99.98);
    expect(sum.rows.some((p) => p.sku === "WIDGET-001")).toBe(true);
  });

  it("get_sales_summary group_by=month returns monthly breakdown", async () => {
    const result = await toolResult(call, 16, "get_sales_summary", { group_by: "month" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      group_by: string;
      columns: string[];
      rows: unknown[];
      order_count: number;
      total_revenue: string;
    };
    expect(sc.group_by).toBe("month");
    expect(sc.columns).toContain("month");
    expect(sc.columns).toContain("revenue");
    expect(Array.isArray(sc.rows)).toBe(true);
    // The confirmed order seeded in test 7 means at least one month row.
    expect(sc.rows.length).toBeGreaterThanOrEqual(1);
    expect(sc.order_count).toBeGreaterThanOrEqual(1);
  });

  it("get_sales_summary group_by=product returns product breakdown", async () => {
    const result = await toolResult(call, 17, "get_sales_summary", { group_by: "product" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      group_by: string;
      columns: string[];
      rows: Array<{ sku: string }>;
    };
    expect(sc.group_by).toBe("product");
    expect(sc.columns).toContain("sku");
    expect(sc.columns).toContain("revenue");
    expect(sc.rows.some((r) => r.sku === "WIDGET-001")).toBe(true);
  });

  it("get_sales_summary group_by=customer returns customer breakdown", async () => {
    const result = await toolResult(call, 18, "get_sales_summary", { group_by: "customer" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      group_by: string;
      columns: string[];
      rows: Array<{ name: string }>;
    };
    expect(sc.group_by).toBe("customer");
    expect(sc.columns).toContain("total_spend");
    expect(sc.rows.some((r) => r.name === "Acme Corp")).toBe(true);
  });

  it("list_orders filters by product_sku", async () => {
    // The confirmed order (test 7) and pending order (test 11) both contain WIDGET-001.
    const result = await toolResult(call, 19, "list_orders", { product_sku: "WIDGET-001" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { orders: Array<{ id: string }> };
    expect(sc.orders.length).toBeGreaterThanOrEqual(1);

    // No orders contain a non-existent SKU.
    const none = await toolResult(call, 20, "list_orders", { product_sku: "NO-SUCH-SKU" });
    expect(none.isError).toBeFalsy();
    const scNone = none.structuredContent as { orders: unknown[] };
    expect(scNone.orders).toHaveLength(0);
  });

  it("list_orders filters by status", async () => {
    const result = await toolResult(call, 9, "list_orders", { status: "pending" });
    expect(result.isError).toBeFalsy();
    // The pending order placed by create_order (test 11) is here; confirmed orders are excluded.
    const sc = result.structuredContent as { orders: Array<{ status: string }> };
    expect(sc.orders.every((o) => o.status === "pending")).toBe(true);
  });

  it("list_orders cursor pagination works across multiple pages", async () => {
    if (!pool) return;

    // Seed two more confirmed orders to have at least 3 total.
    const { customers, products } = await forTenant(pool, orgId, async (c) => {
      const { rows: cs } = await c.query<{ id: string }>(
        "SELECT id FROM customers WHERE org_id = $1",
        [orgId],
      );
      const { rows: ps } = await c.query<{ id: string }>(
        "SELECT id FROM products WHERE org_id = $1 AND sku = 'WIDGET-001'",
        [orgId],
      );
      return { customers: cs, products: ps };
    });
    for (let i = 0; i < 2; i++) {
      await forTenant(pool, orgId, async (c) => {
        const { rows: or } = await c.query<{ id: string }>(
          `INSERT INTO orders(org_id, customer_id, status) VALUES ($1, $2, 'shipped') RETURNING id`,
          [orgId, customers[0].id],
        );
        await c.query(
          `INSERT INTO order_items(org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, 1, 49.99)`,
          [orgId, or[0].id, products[0].id],
        );
      });
    }

    // Page 1: limit=2
    const page1 = await toolResult(call, 14, "list_orders", { limit: 2 });
    expect(page1.isError).toBeFalsy();
    const sc1 = page1.structuredContent as {
      orders: Array<{ id: string }>;
      has_more: boolean;
      next_cursor: string | null;
    };
    expect(sc1.orders).toHaveLength(2);
    expect(sc1.has_more).toBe(true);
    expect(sc1.next_cursor).toBeTruthy();

    // Page 2: use cursor from page 1
    const page2 = await toolResult(call, 15, "list_orders", {
      limit: 2,
      cursor: sc1.next_cursor!,
    });
    expect(page2.isError).toBeFalsy();
    const sc2 = page2.structuredContent as {
      orders: Array<{ id: string }>;
      has_more: boolean;
    };
    expect(sc2.orders.length).toBeGreaterThanOrEqual(1);
    // No overlap between pages.
    const ids1 = new Set(sc1.orders.map((o) => o.id));
    for (const o of sc2.orders) {
      expect(ids1.has(o.id)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Schema tools (require HYPERDRIVE_LOCAL_URL in .dev.vars)
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("schema tools", () => {
  const orgId = testOrg("schema");
  const call  = makeMcpHandler("test-user", orgId, "admin");

  it("describe_schema lists the five business tables", async () => {
    const result = await toolResult(call, 50, "describe_schema", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      tables: Array<{ name: string; primary_key: string[] }>;
    };
    const names = sc.tables.map((t) => t.name);
    expect(names).toContain("products");
    expect(names).toContain("customers");
    expect(names).toContain("orders");
    expect(names).toContain("order_items");
    expect(names).toContain("categories");
  });

  it("describe_schema includes org_id in the primary key of every table", async () => {
    const result = await toolResult(call, 51, "describe_schema", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      tables: Array<{ name: string; primary_key: string[] }>;
    };
    for (const t of sc.tables) {
      expect(t.primary_key).toContain("org_id");
    }
  });

  it("answer_business_question returns rows for monthly_revenue", async () => {
    const result = await toolResult(call, 52, "answer_business_question", {
      question: "monthly_revenue",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { columns: string[]; rows: unknown[] };
    // No data seeded for this org — empty rows and columns are correct.
    expect(Array.isArray(sc.columns)).toBe(true);
    expect(Array.isArray(sc.rows)).toBe(true);
    // Only check column names when the branch has data for this org.
    if (sc.rows.length > 0) {
      expect(sc.columns).toContain("month");
      expect(sc.columns).toContain("revenue");
    }
  });

  it("answer_business_question returns rows for order_status_breakdown", async () => {
    const result = await toolResult(call, 53, "answer_business_question", {
      question: "order_status_breakdown",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { columns: string[]; rows: unknown[] };
    expect(Array.isArray(sc.columns)).toBe(true);
    if (sc.rows.length > 0) {
      expect(sc.columns).toContain("status");
      expect(sc.columns).toContain("order_count");
    }
  });

  it("compare_designs returns both flat and normalised rows for monthly_revenue", async () => {
    const result = await toolResult(call, 54, "compare_designs", {
      question: "monthly_revenue",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      flat: { columns: string[]; anomalies: string[] };
      normalized: { columns: string[] };
      differences: string[];
    };
    // flat queries staging.flat_sales (seeded by migration 002) — always has rows.
    expect(sc.flat.columns).toContain("month");
    expect(sc.flat.columns).toContain("revenue");
    expect(sc.flat.anomalies.some((a) => a.includes("org_id"))).toBe(true);
    // normalized queries org-scoped orders — only has rows if data was seeded.
    expect(Array.isArray(sc.normalized.columns)).toBe(true);
    if (sc.normalized.columns.length > 0) {
      expect(sc.normalized.columns).toContain("month");
      expect(sc.normalized.columns).toContain("revenue");
    }
  });

  it("compare_designs reports 1NF anomaly for top_products", async () => {
    const result = await toolResult(call, 55, "compare_designs", {
      question: "top_products",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      flat: { anomalies: string[] };
    };
    expect(sc.flat.anomalies.some((a) => a.toLowerCase().includes("1nf"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("tenant isolation", () => {
  const orgA = testOrg("iso-a");
  const orgB = testOrg("iso-b");
  let pool: Pool;

  beforeAll(async () => {
    if (!DB_URL) return;
    const url = connectorUrl();
    if (!url) return;
    pool = new Pool({ connectionString: url });

    // No category needed — category_id defaults to NULL.
    await forTenant(pool, orgA, async (c) => {
      await c.query(
        `INSERT INTO products(org_id, sku, name, unit_price, stock_qty)
         VALUES ($1, 'EXCL-001', 'Exclusive Widget', 99.99, 10)`,
        [orgA],
      );
    });
  });

  afterAll(async () => {
    if (!pool) return;
    await forTenant(pool, orgA, async (c) => {
      await c.query("DELETE FROM products WHERE org_id = $1", [orgA]);
    });
    await forTenant(pool, orgB, async (c) => {
      await c.query("DELETE FROM products WHERE org_id = $1", [orgB]);
    });
    await pool.end();
  });

  it("org B cannot see org A's product in list_products", async () => {
    const callB = makeMcpHandler("user-b", orgB, "admin");
    const result = await toolResult(callB, 20, "list_products", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { products: Array<{ sku: string }> };
    expect(sc.products.some((p) => p.sku === "EXCL-001")).toBe(false);
  });

  it("org B gets not-found for org A's SKU in get_product", async () => {
    const callB = makeMcpHandler("user-b", orgB, "admin");
    const result = await toolResult(callB, 21, "get_product", { sku: "EXCL-001" });
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Connector role: NOBYPASSRLS (require HYPERDRIVE_LOCAL_URL in .dev.vars)
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("connector role", () => {
  it("stockroom_connector role does not have BYPASSRLS", async () => {
    // Roles created via the Neon console join neon_superuser (BYPASSRLS = true).
    // The connector role MUST be created with SQL (migration 006) so it gets
    // NOBYPASSRLS. This test verifies that invariant on every CI run.
    const url = connectorUrl();
    if (!url) return;
    const pool = new Pool({ connectionString: url });
    try {
      const { rows } = await pool.query<{ rolbypassrls: boolean }>(
        "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_connector'",
      );
      // If migration 006 has not been applied yet, the role doesn't exist — skip.
      if (rows.length === 0) return;
      expect(rows[0].rolbypassrls).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it("connector role cannot TRUNCATE any business table", async () => {
    // TRUNCATE bypasses row-level security (Postgres §5.8). A role that could
    // TRUNCATE could wipe every company's rows atomically, skipping every policy.
    // Migration 006 never grants TRUNCATE; this test verifies that invariant.
    const url = connectorUrl();
    if (!url) return;
    const p = new Pool({ connectionString: url });
    try {
      const tables = ["categories", "products", "customers", "orders", "order_items"];
      for (const table of tables) {
        await expect(p.query(`TRUNCATE ${table}`)).rejects.toThrow();
      }
    } finally {
      await p.end();
    }
  });

  it("no SECURITY DEFINER functions or views without security_invoker in public schema", async () => {
    // A SECURITY DEFINER function runs with its definer's rights — if the definer
    // has BYPASSRLS, every caller inherits that bypass.
    //
    // A view that is not SECURITY INVOKER runs with the view owner's rights.
    // ALTER DEFAULT PRIVILEGES in migration 006 grants SELECT on new tables (and
    // views — Postgres treats views as tables for default-privilege purposes) to
    // the connector role, so any future view is automatically accessible. If that
    // view is not security_invoker, the connector role could read across tenants.
    //
    // Materialized views (relkind = 'm') have the same risk: they are populated
    // by whoever runs REFRESH MATERIALIZED VIEW, and the snapshot may contain all
    // companies' rows if the owner has BYPASSRLS.
    const url = connectorUrl();
    if (!url) return;
    const p = new Pool({ connectionString: url });
    try {
      const { rows: secDef } = await p.query<{ proname: string }>(
        `SELECT p.proname
         FROM   pg_proc p
         JOIN   pg_namespace n ON n.oid = p.pronamespace
         WHERE  n.nspname = 'public' AND p.prosecdef = true`,
      );
      expect(
        secDef.map((r) => r.proname),
        "No SECURITY DEFINER functions should exist in public schema",
      ).toHaveLength(0);

      // Find views and materialized views that don't have security_invoker=on.
      // reloptions stores options as text[], e.g. '{security_invoker=on}'.
      const { rows: unsafeViews } = await p.query<{ viewname: string }>(
        `SELECT c.relname AS viewname
         FROM   pg_class c
         JOIN   pg_namespace n ON n.oid = c.relnamespace
         WHERE  n.nspname = 'public'
           AND  c.relkind IN ('v', 'm')
           AND  NOT (
                  c.reloptions IS NOT NULL
                  AND 'security_invoker=on' = ANY(c.reloptions)
                )`,
      );
      expect(
        unsafeViews.map((r) => r.viewname),
        "All views must have security_invoker=on; none without it should exist",
      ).toHaveLength(0);
    } finally {
      await p.end();
    }
  });
});

// ---------------------------------------------------------------------------
// Data matrix: row-level security (require HYPERDRIVE_LOCAL_URL in .dev.vars)
//
// A data matrix test seeds two companies (orgA and orgB) in the same shared
// database, then runs every business tool as orgB and asserts that none of
// orgA's rows leak through. It also demonstrates two planted-bug scenarios
// and shows what catches each one:
//
// Bug 1 (write policy): WITH CHECK (true) on order_items.
//   The direct-INSERT test below FAILS (the INSERT should be rejected).
//   RLS USING policy is unaffected so reads remain correct.
//
// Bug 2 (tool outside forTenant): comment out the forTenant wrapper in a tool.
//   After migration 007, app.tenant_id is unset → current_setting returns NULL
//   → USING policy fails closed → 0 rows returned. The tool's own read tests
//   still pass for orgB (empty is correct), but orgA's "can I see my own data"
//   tests (in the sales tools suite above) FAIL. That's how Bug 2 is caught.
//
// Bug 3 (missing WHERE org_id): remove `AND ...org_id = $1` from one query.
//   After 007, RLS still hides other companies' rows, so the matrix read tests
//   PASS. Only the query audit test below catches it via a source-level grep.
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("data matrix: row-level security", () => {
  const orgA = testOrg("matrix-a");
  const orgB = testOrg("matrix-b");
  let pool: Pool;
  let orgAProductId: string;
  let orgAOrderId: string;

  beforeAll(async () => {
    if (!DB_URL) return;
    const url = connectorUrl();
    if (!url) return;
    pool = new Pool({ connectionString: url });

    await forTenant(pool, orgA, async (c) => {
      const { rows: cats } = await c.query<{ id: string }>(
        `INSERT INTO categories(org_id, name) VALUES ($1, 'matrix-tools') RETURNING id`,
        [orgA],
      );
      const { rows: prods } = await c.query<{ id: string }>(
        `INSERT INTO products(org_id, sku, name, category_id, unit_price, stock_qty)
         VALUES ($1, 'MATRIX-DRILL', 'Matrix Drill', $2, 49.99, 5)
         RETURNING id`,
        [orgA, cats[0].id],
      );
      orgAProductId = prods[0].id;
      const { rows: custs } = await c.query<{ id: string }>(
        `INSERT INTO customers(org_id, name, email)
         VALUES ($1, 'Matrix Corp', 'matrix@example.com')
         RETURNING id`,
        [orgA],
      );
      const { rows: orders } = await c.query<{ id: string }>(
        `INSERT INTO orders(org_id, customer_id, status)
         VALUES ($1, $2, 'confirmed')
         RETURNING id`,
        [orgA, custs[0].id],
      );
      orgAOrderId = orders[0].id;
      await c.query(
        `INSERT INTO order_items(org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, 2, 49.99)`,
        [orgA, orgAOrderId, orgAProductId],
      );
    });
  });

  afterAll(async () => {
    if (!pool) return;
    await forTenant(pool, orgA, async (c) => {
      await c.query("DELETE FROM orders     WHERE org_id = $1", [orgA]);
      await c.query("DELETE FROM customers  WHERE org_id = $1", [orgA]);
      await c.query("DELETE FROM products   WHERE org_id = $1", [orgA]);
      await c.query("DELETE FROM categories WHERE org_id = $1", [orgA]);
    });
    await forTenant(pool, orgB, async (c) => {
      await c.query("DELETE FROM orders     WHERE org_id = $1", [orgB]);
      await c.query("DELETE FROM customers  WHERE org_id = $1", [orgB]);
      await c.query("DELETE FROM products   WHERE org_id = $1", [orgB]);
      await c.query("DELETE FROM categories WHERE org_id = $1", [orgB]);
    });
    await pool.end();
  });

  const callB = () => makeMcpHandler("user-b", orgB, "admin");

  it("list_products as orgB returns none of orgA's products", async () => {
    const result = await toolResult(callB(), 200, "list_products", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { products: Array<{ sku: string }> };
    expect(sc.products.some((p) => p.sku === "MATRIX-DRILL")).toBe(false);
  });

  it("get_product as orgB cannot fetch orgA's SKU", async () => {
    const result = await toolResult(callB(), 201, "get_product", { sku: "MATRIX-DRILL" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("list_orders as orgB returns none of orgA's orders", async () => {
    // Bug 3 note: even without `AND o.org_id = $1` in the WHERE clause,
    // RLS hides orgA's rows and this test still passes. See query audit below.
    const result = await toolResult(callB(), 202, "list_orders", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { orders: Array<{ id: string }> };
    expect(sc.orders.some((o) => o.id === orgAOrderId)).toBe(false);
  });

  it("get_sales_summary as orgB shows zero revenue (orgA's data hidden)", async () => {
    const result = await toolResult(callB(), 203, "get_sales_summary", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { order_count: number; total_revenue: string };
    expect(sc.order_count).toBe(0);
    expect(parseFloat(sc.total_revenue)).toBe(0);
  });

  it("create_order as orgB cannot place an order for orgA's customer or SKU", async () => {
    const result = await toolResult(callB(), 204, "create_order", {
      customer_name: "Matrix Corp",   // orgA's customer
      items: [{ sku: "MATRIX-DRILL", quantity: 1 }], // orgA's SKU
    });
    // With proper RLS, orgB's create_order sees no customer "Matrix Corp" in
    // orgB's org (RLS hides orgA's customer) → returns "not found".
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });

  it("orgA can see its own products (guards against Bug 2: tool outside forTenant)", async () => {
    // Bug 2: if a tool's queries run outside forTenant, app.tenant_id is never
    // set for that request. current_setting('app.tenant_id', true) returns NULL,
    // and `org_id = NULL` is never true — the USING policy fails closed. OrgA
    // would see none of its own rows, and this test fails.
    //
    // The orgB cross-contamination tests above don't catch this: 0 rows is also
    // correct from orgB's view (orgA's data is hidden either way). Only a test
    // that checks orgA can read its OWN data exposes the bug.
    const callA = makeMcpHandler("user-a", orgA, "admin");
    const result = await toolResult(callA, 205, "list_products", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { products: Array<{ sku: string }> };
    expect(sc.products.some((p) => p.sku === "MATRIX-DRILL")).toBe(true);
  });

  it("WITH CHECK policy blocks a direct cross-org insert into order_items (Bug 1 guard)", async () => {
    // Bug 1: if order_items had `WITH CHECK (true)` instead of
    // `WITH CHECK (org_id = current_setting('app.tenant_id', true))`,
    // the INSERT below would succeed and plant orgA's data under orgB's tenant.
    // With the correct policy it must throw a policy violation error.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgB]);
      // Attempting to INSERT an order_item with org_id = orgA while tenant = orgB.
      await expect(
        client.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, 1, 49.99)`,
          [orgA, orgAOrderId, orgAProductId],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("query audit: every business-table SQL block in sales.ts contains org_id (Bug 3 static check)", async () => {
    // Bug 3: removing `AND ...org_id = $1` from a WHERE clause is NOT caught by
    // the matrix tests above — RLS hides the other company's rows anyway.
    // This grep-based test checks the source directly and fails if any SQL
    // block that touches a business table is missing the org_id defence.
    // salesSrc is bundled via ?raw import (Vite) so it is accessible in Worker context.
    const src = salesSrc;

    const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"];
    // Extract SQL template literals: multi-line strings starting with SQL keywords.
    const sqlRegex = /`(\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)[^`]+)`/gis;
    const matches = [...src.matchAll(sqlRegex)];
    expect(matches.length, "Should find at least one SQL block").toBeGreaterThan(0);

    for (const [, sql] of matches) {
      const lsql = sql.toLowerCase();
      const touchesBusiness = BUSINESS_TABLES.some((t) =>
        new RegExp(`\\b${t}\\b`).test(lsql),
      );
      if (!touchesBusiness) continue;
      expect(
        lsql,
        `Business-table query must reference org_id: ${sql.trim().slice(0, 120)}`,
      ).toContain("org_id");
    }
  });
});

// ---------------------------------------------------------------------------
// list_company_members role enforcement
// ---------------------------------------------------------------------------

describe("list_company_members", () => {
  it("member role gets an error response", async () => {
    const call = makeMcpHandler("member-user", "test-org", "member");
    const result = await toolResult(call, 30, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("admin role gets a successful (possibly empty) response", async () => {
    const call = makeMcpHandler("admin-user", "test-org-2", "admin");
    const result = await toolResult(call, 31, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toHaveProperty("members");
  });
});

// ---------------------------------------------------------------------------
// Security: missing BETTER_AUTH_SECRET guard
// ---------------------------------------------------------------------------

describe("missing BETTER_AUTH_SECRET guard", () => {
  it("returns 503 for a non-localhost request when BETTER_AUTH_SECRET is not set", async () => {
    const res = await worker.fetch(
      "https://learn-mcp-step-07.example.workers.dev/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      },
    );
    expect(res.status).toBe(503);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("BETTER_AUTH_SECRET");
  });

  it("does NOT trigger for localhost requests (local dev / Miniflare)", async () => {
    const res = await worker.fetch("http://localhost/sign-in");
    expect(res.status).not.toBe(503);
  });
});

// ---------------------------------------------------------------------------
// Security: open redirect on /sign-in callbackURL
// ---------------------------------------------------------------------------

describe("/sign-in callbackURL open-redirect protection", () => {
  it("sanitizes an external callbackURL to /", async () => {
    const res = await worker.fetch(
      "http://localhost/sign-in?callbackURL=https%3A%2F%2Fevil.com%2Fsteal",
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("https://evil.com");
    expect(html).toContain('"/"');
  });

  it("sanitizes a protocol-relative callbackURL (//) to /", async () => {
    const res = await worker.fetch(
      "http://localhost/sign-in?callbackURL=%2F%2Fevil.com",
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("//evil.com");
  });

  it("allows a relative-path callbackURL", async () => {
    const res = await worker.fetch(
      "http://localhost/sign-in?callbackURL=%2Fdashboard",
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('"/dashboard"');
  });

  it("allows a same-origin absolute callbackURL", async () => {
    const res = await worker.fetch(
      "http://localhost/sign-in?callbackURL=http%3A%2F%2Flocalhost%2Fconsent",
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('"http://localhost/consent"');
  });
});

// ---------------------------------------------------------------------------
// Tenant module — unit tests
// ---------------------------------------------------------------------------

describe("tenantKey helper", () => {
  it("returns an org-prefixed key", () => {
    const ctx = { orgId: "org123" };
    expect(tenantKey(ctx, "config")).toBe("org:org123:config");
    expect(tenantKey(ctx, "rate-limit", "1.2.3.4")).toBe("org:org123:rate-limit:1.2.3.4");
  });

  it("two different orgs never produce the same key", () => {
    const a = { orgId: "aaa" };
    const b = { orgId: "bbb" };
    expect(tenantKey(a, "config")).not.toBe(tenantKey(b, "config"));
  });
});

describe("tenantObjectName helper", () => {
  it("returns an org-prefixed DO name", () => {
    const ctx = { orgId: "org123" };
    expect(tenantObjectName(ctx)).toBe("org-org123");
    expect(tenantObjectName(ctx, "cart")).toBe("org-org123-cart");
  });
});

describe("TenantEnvelope shape", () => {
  it("carries orgId, userId, requestId", () => {
    const e: TenantEnvelope = { orgId: "o", userId: "u", requestId: "r" };
    expect(e.orgId).toBe("o");
    expect(e.userId).toBe("u");
    expect(e.requestId).toBe("r");
  });
});

describe("resolveTenant", () => {
  // Access the test D1 from the Worker env.
  const d1 = () => (env as unknown as { AUTH: D1Database }).AUTH;

  it("creates a personal workspace for a brand-new user", async () => {
    const userId = `new-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    // Insert the user row that the member FK requires.
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "New User", `${userId}@test.com`, now, now).run();

    const ctx = await resolveTenant(d1(), userId);
    expect(ctx).not.toBeNull();
    expect(ctx?.userId).toBe(userId);
    expect(ctx?.role).toBe("admin");
    expect(ctx?.tier).toBe("shared");
    expect(typeof ctx?.orgId).toBe("string");
  });

  it("returns the same org on a second call (membership persists)", async () => {
    const userId = `persist-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Persist User", `${userId}@test.com`, now, now).run();

    const first  = await resolveTenant(d1(), userId);
    const second = await resolveTenant(d1(), userId);
    expect(first?.orgId).toBe(second?.orgId);
  });

  it("returns null for a user removed from their org (no new org created)", async () => {
    const userId = `removed-${crypto.randomUUID()}`;
    const orgId  = crypto.randomUUID();
    const now    = new Date().toISOString();

    // Insert user, org and member (mimicking a real sign-up + org assignment).
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Removed User", `${userId}@test.com`, now, now).run();
    await d1().batch([
      d1().prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(orgId, "Test Org", `user-${userId}`, now),
      d1().prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), orgId, userId, "admin", now),
    ]);

    // Confirm the user has access.
    const before = await resolveTenant(d1(), userId);
    expect(before?.orgId).toBe(orgId);

    // Simulate removal: delete the member row.
    await d1().prepare("DELETE FROM member WHERE userId = ?").bind(userId).run();

    // After removal, resolveTenant must return null — not create a fresh org.
    const after = await resolveTenant(d1(), userId);
    expect(after).toBeNull();

    // Verify no new member row was created.
    const count = await d1()
      .prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?")
      .bind(userId)
      .first<{ n: number }>();
    expect(count?.n ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Negative tests: demoted admin + tool input injection guard
// ---------------------------------------------------------------------------

describe("demoted admin loses access on the next call", () => {
  it("member role gets an error on list_company_members (admin-only tool)", async () => {
    // Role is passed in TenantCtx — a demotion takes effect on the next request
    // because resolveTenant re-reads the role from D1 every time.
    const call = makeMcpHandler("demoted-user", "test-org-demoted", "member");
    const result = await toolResult(call, 60, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });
});

describe("tool input injection guard", () => {
  it("no tool accepts org_id or user_id as an input field", async () => {
    // Every tool's input schema is inspected via tools/list.
    // A tool that accepts org_id lets the caller choose which company's data to
    // touch — breaking the guarantee that the company comes from the token only.
    const call = makeMcpHandler("inject-user", "test-org-inject", "admin");
    const res = await call({
      jsonrpc: "2.0",
      id: 98,
      method: "tools/list",
      params: {},
    });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: { properties?: Record<string, unknown> };
        }>;
      };
    };
    for (const tool of msg.result.tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(
        props,
        `Tool "${tool.name}" must not accept org_id as input`,
      ).not.toContain("org_id");
      expect(
        props,
        `Tool "${tool.name}" must not accept user_id as input`,
      ).not.toContain("user_id");
    }
  });
});

// ---------------------------------------------------------------------------
// list_my_companies
// ---------------------------------------------------------------------------

describe("list_my_companies", () => {
  it("returns a successful response (no error) for any authenticated user", async () => {
    const call = makeMcpHandler("lmc-user", testOrg("lmc"), "admin");
    const result = await toolResult(call, 400, "list_my_companies", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toHaveProperty("companies");
    expect(result.structuredContent).toHaveProperty("current_org_id");
  });

  it("includes the current org and marks it is_current when user has D1 membership", async () => {
    const d1 = (env as unknown as { AUTH: D1Database }).AUTH;
    const userId = `lmc-d1-${crypto.randomUUID()}`;
    const orgId  = `lmc-org-${crypto.randomUUID()}`;
    const now    = new Date().toISOString();

    await d1.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "LMC User", `${userId}@test.com`, now, now).run();
    await d1.batch([
      d1.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
        .bind(orgId, "LMC Corp", `lmc-corp-${orgId}`, now),
      d1.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), orgId, userId, "admin", now),
    ]);

    const call   = makeMcpHandler(userId, orgId, "admin");
    const result = await toolResult(call, 401, "list_my_companies", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { companies: Array<{ id: string; is_current: boolean }> };
    const found = sc.companies.find((c) => c.id === orgId);
    expect(found).toBeDefined();
    expect(found?.is_current).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// get_company_settings / update_company_settings (require HYPERDRIVE_LOCAL_URL)
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("company settings", () => {
  const orgId = testOrg("settings");
  const call  = () => makeMcpHandler("settings-admin", orgId, "admin");
  const callM = () => makeMcpHandler("settings-member", orgId, "member");

  it("get_company_settings returns defaults when no row exists", async () => {
    const result = await toolResult(call(), 410, "get_company_settings", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { currency: string; fiscal_year_start: number };
    expect(sc.currency).toBe("USD");
    expect(sc.fiscal_year_start).toBe(1);
  });

  it("admin can update currency and get_company_settings reflects the change", async () => {
    const upd = await toolResult(call(), 411, "update_company_settings", { currency: "EUR" });
    expect(upd.isError).toBeFalsy();
    expect((upd.structuredContent as { currency: string }).currency).toBe("EUR");

    const got = await toolResult(call(), 412, "get_company_settings", {});
    expect(got.isError).toBeFalsy();
    expect((got.structuredContent as { currency: string }).currency).toBe("EUR");
  });

  it("admin can update fiscal_year_start", async () => {
    const upd = await toolResult(call(), 413, "update_company_settings", { fiscal_year_start: 7 });
    expect(upd.isError).toBeFalsy();
    expect((upd.structuredContent as { fiscal_year_start: number }).fiscal_year_start).toBe(7);
  });

  it("member cannot update company settings", async () => {
    const result = await toolResult(callM(), 414, "update_company_settings", { currency: "GBP" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("update_company_settings rejects invalid currency codes", async () => {
    const result = await toolResult(call(), 415, "update_company_settings", { currency: "usd" });
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// invite_member / remove_member
// ---------------------------------------------------------------------------

describe("invite_member", () => {
  const d1    = () => (env as unknown as { AUTH: D1Database }).AUTH;
  const orgId  = testOrg("invite");
  // Use a seeded UUID so the invitation.inviterId FK → user.id is satisfied.
  const adminId = `invite-admin-${crypto.randomUUID()}`;

  beforeAll(async () => {
    const now = new Date().toISOString();
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(adminId, "Invite Admin", `${adminId}@test.com`, now, now).run();
    await d1().batch([
      d1().prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
        .bind(orgId, "Invite Corp", `invite-corp-${orgId}`, now),
      d1().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), orgId, adminId, "admin", now),
    ]);
  });

  const admin = () => makeMcpHandler(adminId, orgId, "admin");
  const memb  = () => makeMcpHandler("invite-member-only", orgId, "member");

  it("admin can invite a new email and receives an accept URL", async () => {
    const result = await toolResult(admin(), 420, "invite_member", { email: "newbie@example.com" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { invitation_id: string; email: string; accept_url: string };
    expect(sc.invitation_id).toBeTruthy();
    expect(sc.email).toBe("newbie@example.com");
    expect(sc.accept_url).toContain("/accept-invitation?id=");
  });

  it("member role gets a 403-style error", async () => {
    // Role check happens before any D1 query, so memb's userId need not exist in D1.
    const result = await toolResult(memb(), 421, "invite_member", { email: "another@example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("duplicate pending invitation for the same email returns an error", async () => {
    await toolResult(admin(), 422, "invite_member", { email: "dupe@example.com" });
    const result = await toolResult(admin(), 423, "invite_member", { email: "dupe@example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("pending");
  });

  it("invite is rejected when the email is already a member", async () => {
    const userId = `already-${crypto.randomUUID()}`;
    const now    = new Date().toISOString();
    const email  = `already-${userId}@test.com`;
    // Org already exists from beforeAll; just add user + member.
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Already Member", email, now, now).run();
    await d1().prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), orgId, userId, "member", now).run();

    const result = await toolResult(admin(), 424, "invite_member", { email });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("already a member");
  });
});

describe("remove_member", () => {
  const d1   = () => (env as unknown as { AUTH: D1Database }).AUTH;
  const orgId = testOrg("remove");

  // Create the org once so member INSERTs in individual tests have a valid FK target.
  beforeAll(async () => {
    const now = new Date().toISOString();
    await d1().prepare(
      "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(orgId, "Remove Corp", `rm-corp-${orgId}`, now).run();
  });

  it("member role gets a 403-style error", async () => {
    const call   = makeMcpHandler("rm-member-user", orgId, "member");
    const result = await toolResult(call, 430, "remove_member", { email: "anyone@example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("admin cannot remove themselves", async () => {
    // Seed the admin user so they appear in D1.
    const userId = `self-${crypto.randomUUID()}`;
    const now    = new Date().toISOString();
    const email  = `self-${userId}@test.com`;
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Self Admin", email, now, now).run();
    await d1().prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), orgId, userId, "admin", now).run();

    const call   = makeMcpHandler(userId, orgId, "admin");
    const result = await toolResult(call, 431, "remove_member", { email });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("yourself");
  });

  it("admin can remove another member; next resolveTenant call returns null for them", async () => {
    // Seed an admin and a member in D1.
    const adminId  = `rm-admin-${crypto.randomUUID()}`;
    const targetId = `rm-target-${crypto.randomUUID()}`;
    const now      = new Date().toISOString();
    const targetEmail = `target-${targetId}@test.com`;

    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(adminId, "RM Admin", `admin-${adminId}@test.com`, now, now).run();
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(targetId, "RM Target", targetEmail, now, now).run();
    // Org already exists from beforeAll; just add users and members.
    await d1().batch([
      d1().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), orgId, adminId, "admin", now),
      d1().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), orgId, targetId, "member", now),
    ]);

    const call   = makeMcpHandler(adminId, orgId, "admin");
    const result = await toolResult(call, 432, "remove_member", { email: targetEmail });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("removed");

    // The removed member's next call should not find their membership.
    const memberRow = await d1()
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(orgId, targetId)
      .first();
    expect(memberRow).toBeNull();
  });

  it("remove_member returns not-found for a non-member email", async () => {
    const call   = makeMcpHandler("rm-admin2", orgId, "admin");
    const result = await toolResult(call, 433, "remove_member", { email: "ghost@example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No member");
  });
});

// ---------------------------------------------------------------------------
// Tenant routing: bindingName from resolveTenant
// ---------------------------------------------------------------------------

describe("resolveTenant tier routing", () => {
  const d1 = () => (env as unknown as { AUTH: D1Database }).AUTH;

  it("defaults to shared tier and HYPERDRIVE binding when no tenants row exists", async () => {
    const userId = `binding-default-${crypto.randomUUID()}`;
    const now    = new Date().toISOString();
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Default User", `${userId}@test.com`, now, now).run();

    const ctx = await resolveTenant(d1(), userId);
    expect(ctx?.tier).toBe("shared");
    expect(ctx?.bindingName).toBe("HYPERDRIVE");
  });

  it("returns enterprise tier and custom binding when a tenants row is present", async () => {
    const userId = `binding-ent-${crypto.randomUUID()}`;
    const orgId  = crypto.randomUUID();
    const now    = new Date().toISOString();

    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Ent User", `${userId}@test.com`, now, now).run();
    await d1().batch([
      d1().prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(orgId, "Ent Corp", `ent-corp-${orgId}`, now),
      d1().prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), orgId, userId, "admin", now),
      d1().prepare(
        "INSERT INTO tenants (org_id, tier, hyperdrive_binding) VALUES (?, ?, ?)",
      ).bind(orgId, "enterprise", "HYPERDRIVE_ENT1"),
    ]);

    const ctx = await resolveTenant(d1(), userId);
    expect(ctx?.tier).toBe("enterprise");
    expect(ctx?.bindingName).toBe("HYPERDRIVE_ENT1");
    expect(ctx?.orgId).toBe(orgId);
  });
});

// ---------------------------------------------------------------------------
// Pool routing: getPool returns binding-specific, cached Pool instances
// ---------------------------------------------------------------------------

describe("getPool routing and caching", () => {
  it("returns different Pool instances for different binding names", () => {
    // Use a fresh env object so the WeakMap cache starts empty.
    const testEnvMulti = {
      ...env,
      HYPERDRIVE:     { connectionString: connectorUrl() ?? "postgres://localhost/shared" },
      HYPERDRIVE_ENT1: { connectionString: "postgres://localhost/ent1" },
    } as unknown as Env;

    const poolShared = getPool(testEnvMulti, "HYPERDRIVE");
    const poolEnt1   = getPool(testEnvMulti, "HYPERDRIVE_ENT1");
    expect(poolShared).not.toBe(poolEnt1);
  });

  it("caches: calling getPool twice with the same env and binding returns the same instance", () => {
    const testEnvCached = {
      ...env,
      HYPERDRIVE: { connectionString: connectorUrl() ?? "postgres://localhost/shared" },
    } as unknown as Env;

    const first  = getPool(testEnvCached, "HYPERDRIVE");
    const second = getPool(testEnvCached, "HYPERDRIVE");
    expect(first).toBe(second);
  });

  it("throws a clear error for a binding that is not configured", () => {
    const testEnvEmpty = { ...env } as unknown as Env;
    // No MISSING_BINDING key in this env.
    expect(() => getPool(testEnvEmpty, "MISSING_BINDING")).toThrow(
      'Hyperdrive binding "MISSING_BINDING" not configured',
    );
  });
});

// ---------------------------------------------------------------------------
// CIMD fetcher — redirect handling (RFC 9728 §4)
// ---------------------------------------------------------------------------

describe("CIMD fetchClientMetadataResource redirect handling", () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const status of [301, 302, 303, 307, 308] as const) {
    it(`refuses HTTP ${status}`, async () => {
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      await expect(
        fetchClientMetadataResource("https://client.example/client.json", {}),
      ).rejects.toThrow(`CIMD fetch refused redirect: HTTP ${status}`);
    });
  }

  for (const status of [305, 306] as const) {
    it(`refuses deprecated HTTP ${status}`, async () => {
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      await expect(
        fetchClientMetadataResource("https://client.example/client.json", {}),
      ).rejects.toThrow(`CIMD fetch refused redirect: HTTP ${status}`);
    });
  }

  it("passes HTTP 304 Not Modified through (cache revalidation)", async () => {
    vi.stubGlobal("fetch", async (_url: RequestInfo, init?: RequestInit) => {
      expect((init as RequestInit & { redirect?: string })?.redirect).toBe("manual");
      return new Response(null, { status: 304 });
    });
    const res = await fetchClientMetadataResource(
      "https://client.example/client.json",
      { headers: { "If-None-Match": '"abc123"' } },
    );
    expect(res.status).toBe(304);
  });

  it("passes HTTP 200 OK through (normal document fetch)", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response('{"client_id":"https://client.example"}', { status: 200 }),
    );
    const res = await fetchClientMetadataResource("https://client.example/client.json", {});
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// link_sso_provider / unlink_sso_provider
// ---------------------------------------------------------------------------

describe("link_sso_provider", () => {
  const d1   = () => (env as unknown as { AUTH: D1Database }).AUTH;
  const orgId = testOrg("sso");
  const admin = () => makeMcpHandler("sso-admin", orgId, "admin");
  const memb  = () => makeMcpHandler("sso-member", orgId, "member");

  it("admin can link an OIDC provider and receives provider details", async () => {
    const result = await toolResult(admin(), 440, "link_sso_provider", {
      issuer:        "https://accounts.example.com",
      domain:        "example.com",
      client_id:     "client-abc",
      client_secret: "secret-xyz",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { provider_id: string; issuer: string; domain: string };
    expect(sc.provider_id).toContain(orgId);
    expect(sc.issuer).toBe("https://accounts.example.com");
    expect(sc.domain).toBe("example.com");

    // Verify the row was written to D1.
    const row = await d1()
      .prepare("SELECT issuer, organizationId, domain FROM ssoProvider WHERE providerId = ?")
      .bind(sc.provider_id)
      .first<{ issuer: string; organizationId: string; domain: string }>();
    expect(row?.organizationId).toBe(orgId);
    expect(row?.issuer).toBe("https://accounts.example.com");
  });

  it("member role gets a 403-style error", async () => {
    const result = await toolResult(memb(), 441, "link_sso_provider", {
      issuer: "https://accounts.example.com",
      domain: "example.com",
      client_id: "c",
      client_secret: "s",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("linking a second provider returns an error suggesting unlink first", async () => {
    // First link already registered from test 440 above.
    const result = await toolResult(admin(), 442, "link_sso_provider", {
      issuer:        "https://other.example.com",
      domain:        "other.com",
      client_id:     "c2",
      client_secret: "s2",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("unlink_sso_provider");
  });
});

describe("unlink_sso_provider", () => {
  const d1    = () => (env as unknown as { AUTH: D1Database }).AUTH;
  const orgId  = testOrg("sso-unlink");
  const adminId = `sso-unlink-admin-${crypto.randomUUID()}`;

  beforeAll(async () => {
    // Seed a provider so the unlink tests have something to remove.
    const now = Date.now();
    await d1().prepare(
      `INSERT INTO ssoProvider
         (id, issuer, oidcConfig, samlConfig, userId, organizationId, providerId, domain, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      "https://sso.example.org",
      JSON.stringify({ clientId: "cid", clientSecret: "csec" }),
      orgId,
      `${orgId}-oidc`,
      "example.org",
      now, now,
    ).run();
  });

  const admin = () => makeMcpHandler(adminId, orgId, "admin");
  const memb  = () => makeMcpHandler("sso-unlink-member", orgId, "member");

  it("member role gets a 403-style error", async () => {
    const result = await toolResult(memb(), 450, "unlink_sso_provider", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("admin can unlink the provider and the row is removed from D1", async () => {
    const result = await toolResult(admin(), 451, "unlink_sso_provider", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { removed_provider_id: string; issuer: string };
    expect(sc.removed_provider_id).toContain(orgId);
    expect(sc.issuer).toBe("https://sso.example.org");

    // Row is gone.
    const row = await d1()
      .prepare("SELECT id FROM ssoProvider WHERE organizationId = ?")
      .bind(orgId)
      .first();
    expect(row).toBeNull();
  });

  it("unlinking when no provider exists returns a clear error", async () => {
    // Provider was removed in test 451.
    const result = await toolResult(admin(), 452, "unlink_sso_provider", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No SSO provider");
  });
});

// ---------------------------------------------------------------------------
// update_company_playbook: role enforcement (no DB required)
// ---------------------------------------------------------------------------

describe("update_company_playbook role guard", () => {
  it("member role gets an error response", async () => {
    const call   = makeMcpHandler("playbook-member", testOrg("pb-role"), "member");
    const result = await toolResult(call, 520, "update_company_playbook", {
      sales_targets: "Target: $1M ARR",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("admin");
  });

  it("admin role with no fields returns a validation error", async () => {
    const call   = makeMcpHandler("playbook-admin", testOrg("pb-noop"), "admin");
    const result = await toolResult(call, 521, "update_company_playbook", {});
    // No fields provided — the tool should reject with a clear message.
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Skills isolation: company A's playbook is not visible to company B
// (require HYPERDRIVE_LOCAL_URL in .dev.vars)
// ---------------------------------------------------------------------------

/** Calls any MCP method and returns the parsed JSON-RPC message. */
async function mcpCall(
  call: (body: object) => Promise<Response>,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ id: number; result?: unknown; error?: unknown }> {
  const res = await call({ jsonrpc: "2.0", id, method, params });
  expect(res.status).toBe(200);
  return readJsonRpc(res) as Promise<{ id: number; result?: unknown; error?: unknown }>;
}

describe.skipIf(!DB_URL)("skills isolation: company-playbook", () => {
  const orgA = testOrg("skill-a");
  const orgB = testOrg("skill-b");
  let pool: Pool;
  // The company-playbook URI is the same for every company; content and digest differ.
  const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";

  beforeAll(async () => {
    if (!DB_URL) return;
    const url = connectorUrl();
    if (!url) return;
    pool = new Pool({ connectionString: url });

    // Seed a playbook for orgA only. orgB has no row → its skill list is shared-only.
    await forTenant(pool, orgA, async (c) => {
      await c.query(
        `INSERT INTO company_playbook (org_id, sales_targets, product_terms, sign_off_steps, updated_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [
          orgA,
          "OrgA target: $500k ARR",
          "OrgA terms: 60-day net",
          "OrgA sign-off: Director approval",
        ],
      );
    });
  });

  afterAll(async () => {
    if (!pool) return;
    await forTenant(pool, orgA, async (c) => {
      await c.query("DELETE FROM company_playbook WHERE org_id = $1", [orgA]);
    });
    await pool.end();
  });

  it("skills/list as orgA includes company-playbook; as orgB it does not", async () => {
    const callA = makeMcpHandler("skill-user-a", orgA, "admin");
    const msgA  = await mcpCall(callA, 500, "skills/list");
    const listA = (msgA.result as { skills: Array<{ uri: string }> }).skills;
    expect(listA.some((s) => s.uri === PLAYBOOK_URI)).toBe(true);
    // The shared skill is present for both.
    expect(listA.some((s) => s.uri.includes("monthly-sales-review"))).toBe(true);

    const callB = makeMcpHandler("skill-user-b", orgB, "admin");
    const msgB  = await mcpCall(callB, 501, "skills/list");
    const listB = (msgB.result as { skills: Array<{ uri: string }> }).skills;
    // orgB has no playbook row — only the shared skill appears.
    expect(listB.some((s) => s.uri === PLAYBOOK_URI)).toBe(false);
    expect(listB.some((s) => s.uri.includes("monthly-sales-review"))).toBe(true);
  });

  it("skills/get for company-playbook URI as orgB returns no skill", async () => {
    const callB = makeMcpHandler("skill-user-b2", orgB, "admin");
    const msg   = await mcpCall(callB, 502, "skills/get", { uri: PLAYBOOK_URI });
    // orgB has no playbook row; the source returns undefined.
    // The extension returns either an error or a null/missing skill field.
    const hasSkill = msg.result != null &&
      typeof msg.result === "object" &&
      "skill" in (msg.result as object) &&
      (msg.result as { skill: unknown }).skill != null;
    expect(hasSkill || msg.error != null).toBe(true);
    if (hasSkill) {
      // If the extension chose to return a result, the skill must be null.
      expect((msg.result as { skill: unknown }).skill).toBeNull();
    }
  });

  it("resources/read for company-playbook URI as orgB returns an error", async () => {
    const callB = makeMcpHandler("skill-user-b3", orgB, "admin");
    const msg   = await mcpCall(callB, 503, "resources/read", { uri: PLAYBOOK_URI });
    // The extension delegates to SkillSource.read() → returns undefined for orgB
    // → the server returns a resource-not-found error.
    expect(msg.error).toBeDefined();
  });

  it("orgA's playbook content is not visible in resources/read as orgB", async () => {
    const callB = makeMcpHandler("skill-user-b4", orgB, "admin");
    const msg   = await mcpCall(callB, 504, "resources/read", { uri: PLAYBOOK_URI });
    // Whether error or empty, the response must not contain orgA's sentinel text.
    const body = JSON.stringify(msg);
    expect(body).not.toContain("OrgA target");
    expect(body).not.toContain("OrgA terms");
    expect(body).not.toContain("OrgA sign-off");
  });

  it("admin can write a playbook and read it back via update_company_playbook + skills/list", async () => {
    const callA = makeMcpHandler("skill-admin-a", orgA, "admin");

    // Update a field.
    const upd = await toolResult(callA, 505, "update_company_playbook", {
      sales_targets: "Updated OrgA target: $750k ARR",
    });
    expect(upd.isError).toBeFalsy();

    // skills/list should still include the playbook URI for orgA.
    const msg  = await mcpCall(callA, 506, "skills/list");
    const list = (msg.result as { skills: Array<{ uri: string }> }).skills;
    expect(list.some((s) => s.uri === PLAYBOOK_URI)).toBe(true);
  });

  it("digest changes after update_company_playbook (client will re-approve)", async () => {
    // The company-playbook entry carries a SHA-256 digest in its resources manifest.
    // After an update, the content changes → skillEntry() computes a new digest →
    // the client sees a changed digest and must ask the user to re-approve the skill.
    const callA = makeMcpHandler("skill-admin-digest", orgA, "admin");

    // Capture the digest before update.
    const before = await mcpCall(callA, 507, "skills/list");
    const listBefore = (before.result as { skills: Array<{ uri: string; resources: unknown }> }).skills;
    const entryBefore = listBefore.find((s) => s.uri === PLAYBOOK_URI);
    expect(entryBefore).toBeDefined();
    const digestBefore = JSON.stringify(entryBefore?.resources);

    // Update the playbook.
    await toolResult(callA, 508, "update_company_playbook", {
      product_terms: "New terms after digest test",
    });

    // Capture the digest after update.
    const after = await mcpCall(callA, 509, "skills/list");
    const listAfter = (after.result as { skills: Array<{ uri: string; resources: unknown }> }).skills;
    const entryAfter = listAfter.find((s) => s.uri === PLAYBOOK_URI);
    expect(entryAfter).toBeDefined();
    const digestAfter = JSON.stringify(entryAfter?.resources);

    expect(digestBefore).not.toBe(digestAfter);
  });
});

// ---------------------------------------------------------------------------
// Draft order tools (require HYPERDRIVE_LOCAL_URL in .dev.vars)
// Each test uses a unique userId so DO instances never share state.
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("draft order tools", () => {
  const orgId = testOrg("draft");

  let pool: Pool;

  beforeAll(async () => {
    if (!DB_URL) return;
    const url = connectorUrl();
    if (!url) return;
    pool = new Pool({ connectionString: url });

    await forTenant(pool, orgId, async (c) => {
      await c.query(
        `INSERT INTO categories(org_id, name) VALUES ($1, 'Draft Test')`,
        [orgId],
      );
      const { rows: cats } = await c.query<{ id: string }>(
        `SELECT id FROM categories WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      await c.query(
        `INSERT INTO products(org_id, sku, name, category_id, unit_price, stock_qty)
         VALUES ($1, 'DRAFT-SKU-A', 'Draft Widget A', $2, 10.00, 50),
                ($1, 'DRAFT-SKU-B', 'Draft Widget B', $2, 25.00, 5)`,
        [orgId, cats[0].id],
      );
      await c.query(
        `INSERT INTO customers(org_id, name, email)
         VALUES ($1, 'Draft Customer', 'draft@example.com')`,
        [orgId],
      );
    });
  });

  afterAll(async () => {
    if (!pool) return;
    await forTenant(pool, orgId, async (c) => {
      await c.query("DELETE FROM orders    WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM products  WHERE org_id = $1", [orgId]);
      await c.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
    });
    await pool.end();
  });

  it("view_draft returns empty when nothing has been added", async () => {
    const call = makeMcpHandler("draft-view-empty", orgId, "admin");
    const result = await toolResult(call, 600, "view_draft", {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { item_count: number };
    expect(sc.item_count).toBe(0);
    expect(result.content[0].text.toLowerCase()).toContain("empty");
  });

  it("add_to_draft rejects an unknown SKU", async () => {
    const call = makeMcpHandler("draft-bad-sku", orgId, "admin");
    const result = await toolResult(call, 601, "add_to_draft", {
      sku: "NONEXISTENT-SKU",
      quantity: 1,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("NONEXISTENT-SKU");
  });

  it("add_to_draft adds an item and view_draft returns it", async () => {
    const call = makeMcpHandler("draft-add-view", orgId, "admin");

    const addResult = await toolResult(call, 602, "add_to_draft", {
      sku: "DRAFT-SKU-A",
      quantity: 3,
      note: "urgent",
    });
    expect(addResult.isError).toBeFalsy();
    const addSc = addResult.structuredContent as {
      added: { sku: string; quantity: number; note: string | null };
      draft_item_count: number;
    };
    expect(addSc.added.sku).toBe("DRAFT-SKU-A");
    expect(addSc.added.quantity).toBe(3);
    expect(addSc.added.note).toBe("urgent");
    expect(addSc.draft_item_count).toBe(1);

    const viewResult = await toolResult(call, 603, "view_draft", {});
    expect(viewResult.isError).toBeFalsy();
    const viewSc = viewResult.structuredContent as {
      items: Array<{ sku: string; quantity: number; note: string | null; line_total: string }>;
      item_count: number;
      estimated_total: string;
    };
    expect(viewSc.item_count).toBe(1);
    expect(viewSc.items[0].sku).toBe("DRAFT-SKU-A");
    expect(viewSc.items[0].quantity).toBe(3);
    expect(viewSc.items[0].note).toBe("urgent");
    expect(viewSc.items[0].line_total).toBe("30.00");
    expect(viewSc.estimated_total).toBe("30.00");
  });

  it("add_to_draft with the same SKU replaces rather than duplicates", async () => {
    const call = makeMcpHandler("draft-replace", orgId, "admin");

    await toolResult(call, 604, "add_to_draft", { sku: "DRAFT-SKU-A", quantity: 2 });
    await toolResult(call, 605, "add_to_draft", { sku: "DRAFT-SKU-A", quantity: 7 });

    const viewResult = await toolResult(call, 606, "view_draft", {});
    const sc = viewResult.structuredContent as { items: Array<{ quantity: number }> };
    expect(sc.items).toHaveLength(1);
    expect(sc.items[0].quantity).toBe(7);
  });

  it("clear_draft empties the draft", async () => {
    const call = makeMcpHandler("draft-clear", orgId, "admin");

    await toolResult(call, 607, "add_to_draft", { sku: "DRAFT-SKU-A", quantity: 1 });

    const clearResult = await toolResult(call, 608, "clear_draft", {});
    expect(clearResult.isError).toBeFalsy();
    const clearSc = clearResult.structuredContent as { cleared: boolean };
    expect(clearSc.cleared).toBe(true);

    const viewResult = await toolResult(call, 609, "view_draft", {});
    const viewSc = viewResult.structuredContent as { item_count: number };
    expect(viewSc.item_count).toBe(0);
  });

  it("submit_draft returns isError when draft is empty", async () => {
    const call = makeMcpHandler("draft-submit-empty", orgId, "admin");
    const result = await toolResult(call, 610, "submit_draft", {
      customer_name: "Draft Customer",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("empty");
  });

  it("submit_draft returns isError for an unknown customer", async () => {
    const call = makeMcpHandler("draft-bad-customer", orgId, "admin");
    await toolResult(call, 611, "add_to_draft", { sku: "DRAFT-SKU-A", quantity: 1 });
    const result = await toolResult(call, 612, "submit_draft", {
      customer_name: "Nobody Inc",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Nobody Inc");
  });

  it("submit_draft rejects when quantity exceeds stock", async () => {
    // DRAFT-SKU-B has stock_qty=5; requesting 10 should be refused.
    const call = makeMcpHandler("draft-over-stock", orgId, "admin");
    await toolResult(call, 613, "add_to_draft", { sku: "DRAFT-SKU-B", quantity: 10 });
    const result = await toolResult(call, 614, "submit_draft", {
      customer_name: "Draft Customer",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("stock");
    expect(result.content[0].text).toContain("DRAFT-SKU-B");

    // Draft must still be intact after a failed submission.
    const view = await toolResult(call, 615, "view_draft", {});
    const viewSc = view.structuredContent as { item_count: number };
    expect(viewSc.item_count).toBe(1);
  });

  it("submit_draft creates the order and clears the draft", async () => {
    const call = makeMcpHandler("draft-submit-ok", orgId, "admin");

    await toolResult(call, 616, "add_to_draft", { sku: "DRAFT-SKU-A", quantity: 2 });
    await toolResult(call, 617, "add_to_draft", { sku: "DRAFT-SKU-B", quantity: 1 });

    const result = await toolResult(call, 618, "submit_draft", {
      customer_name: "Draft Customer",
    });
    expect(result.isError).toBeFalsy();

    const sc = result.structuredContent as {
      id: string;
      customer_name: string;
      status: string;
      items: Array<{ sku: string; quantity: number; line_total: string }>;
      total: string;
    };
    expect(sc.customer_name).toBe("Draft Customer");
    expect(sc.status).toBe("pending");
    expect(sc.items).toHaveLength(2);
    // 2 × $10.00 + 1 × $25.00 = $45.00
    expect(sc.total).toBe("45.00");

    // Draft must be empty after a successful submission.
    const view = await toolResult(call, 619, "view_draft", {});
    const viewSc = view.structuredContent as { item_count: number };
    expect(viewSc.item_count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// UserState DO: cross-tenant isolation
//
// Security guarantee: two users who happen to share the same userId but
// belong to different companies must never reach the same Durable Object.
// getUserState() builds the name as "org:<orgId>:user:<userId>"; idFromName
// is a deterministic hash, so different names → different IDs → different
// instances.  No tool argument can influence the name.
// ---------------------------------------------------------------------------

describe("UserState DO: cross-tenant isolation", () => {
  const sharedUserId = "collision-test-user-99";

  it("same userId in different companies produces different DO instance IDs", () => {
    // idFromName is deterministic: identical input → identical output, so
    // different names guarantee different DO instances.
    const idA = (env as Env).USER_STATE.idFromName(`org:org-co-a:user:${sharedUserId}`);
    const idB = (env as Env).USER_STATE.idFromName(`org:org-co-b:user:${sharedUserId}`);

    expect(idA.toString()).not.toBe(idB.toString());
  });

  it("getUserState helper routes same userId in different companies to different stubs", () => {
    const ctxA: TenantCtx = {
      orgId: "org-co-a",
      userId: sharedUserId,
      role: "admin",
      tier: "shared",
      bindingName: "HYPERDRIVE",
    };
    const ctxB: TenantCtx = {
      orgId: "org-co-b",
      userId: sharedUserId,
      role: "admin",
      tier: "shared",
      bindingName: "HYPERDRIVE",
    };

    const stubA = getUserState(env as Env, ctxA);
    const stubB = getUserState(env as Env, ctxB);

    // Different DO instance IDs → different objects → no shared state.
    expect(stubA.id.toString()).not.toBe(stubB.id.toString());
  });
});

// ---------------------------------------------------------------------------
// Write-tool rate limit: 20 calls per user per minute
//
// All write tools call checkWriteRateLimit(env, ctx) as their first step.
// The counter lives in the user's UserState DO (per-company, per-user).
// clear_draft is used here because it only touches the DO — no Neon needed.
// createServer still requires HYPERDRIVE, so the test is guarded by DB_URL.
// ---------------------------------------------------------------------------

describe.skipIf(!DB_URL)("write-tool rate limit", () => {
  it("blocks after 20 write-tool calls per minute and tells the model when to retry", async () => {
    const orgId = testOrg("rl");
    // All 21 calls share one userId → one DO instance → one shared counter.
    const call = makeMcpHandler("rl-user", orgId, "admin");

    // The first 20 calls must all succeed.
    for (let i = 0; i < 20; i++) {
      const result = await toolResult(call, 700 + i, "clear_draft", {});
      expect(result.isError).toBeFalsy();
    }

    // The 21st call must be blocked with a recoverable error.
    const blocked = await toolResult(call, 720, "clear_draft", {});
    expect(blocked.isError).toBe(true);
    const text = blocked.content[0].text;
    expect(text.toLowerCase()).toContain("rate limit");
    expect(text).toContain("20"); // limit is mentioned
    expect(text.toLowerCase()).toContain("try again"); // model knows when to retry
  });

  it("enforces the 20-call limit even when all calls arrive simultaneously", async () => {
    const orgId = testOrg("rl-concurrent");
    const call = makeMcpHandler("rl-concurrent-user", orgId, "admin");

    // Fire 25 calls at once. The DO is single-threaded: it serialises the
    // requests internally, so the first 20 it processes succeed and the
    // remaining 5 are blocked — regardless of arrival order.
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        toolResult(call, 800 + i, "clear_draft", {}),
      ),
    );

    const allowed = results.filter((r) => !r.isError);
    const blocked = results.filter((r) => r.isError === true);

    expect(allowed).toHaveLength(20);
    expect(blocked).toHaveLength(5);
    // Every blocked result carries the retry hint so the model knows when to retry.
    for (const r of blocked) {
      expect(r.content[0].text.toLowerCase()).toContain("rate limit");
      expect(r.content[0].text.toLowerCase()).toContain("try again");
    }
  });
});

// ---------------------------------------------------------------------------
// UserState DO: draft auto-expiry alarm
//
// upsertDraftItem schedules a 24-h idle alarm; alarm() checks whether the
// draft has been untouched since then and either clears it or reschedules.
// runDurableObjectAlarm triggers the handler immediately regardless of the
// scheduled time, letting us test both branches without waiting a real day.
// ---------------------------------------------------------------------------

describe("UserState DO: draft auto-expiry alarm", () => {
  it("alarm clears the draft after 24 hours of inactivity", async () => {
    const ctx: TenantCtx = {
      orgId:       "alarm-org-exp",
      userId:      "alarm-user-exp",
      role:        "admin",
      tier:        "shared",
      bindingName: "HYPERDRIVE",
    };
    const stub = getUserState(env as Env, ctx);

    // Add an item — this sets updated_at = real_now and alarm = real_now + 24h.
    await stub.upsertDraftItem({ id: "prod-exp", product_id: "prod-exp", quantity: 1 });
    expect(await stub.getDraft()).toHaveLength(1);

    // Advance the system clock past the 24-h window so alarm() considers the
    // draft stale.  Vitest patches globalThis.Date, which the DO reads.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    try {
      await runDurableObjectAlarm(stub);
    } finally {
      vi.useRealTimers();
    }

    expect(await stub.getDraft()).toHaveLength(0);
  });

  it("alarm does not clear a draft touched within the last 24 hours", async () => {
    const ctx: TenantCtx = {
      orgId:       "alarm-org-fresh",
      userId:      "alarm-user-fresh",
      role:        "admin",
      tier:        "shared",
      bindingName: "HYPERDRIVE",
    };
    const stub = getUserState(env as Env, ctx);

    await stub.upsertDraftItem({ id: "prod-fresh", product_id: "prod-fresh", quantity: 2 });

    // Trigger alarm immediately — real time is seconds after the upsert, so the
    // draft is well within the 24-h window; alarm() must reschedule, not clear.
    await runDurableObjectAlarm(stub);

    expect(await stub.getDraft()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// generate_sales_report: cross-tenant isolation
//
// generate_sales_report embeds the caller's orgId in the task ID prefix
// ("gen-<orgId>-<uuid>"). get_generated_report_status and
// submit_report_confirmation both check that prefix before doing anything
// else, so a task started by company A is invisible to company B.
//
// No Neon connection is opened at task-creation time (the Workflow does that
// asynchronously), so these tests do not require HYPERDRIVE_LOCAL_URL.
// ---------------------------------------------------------------------------

describe("generate_sales_report: cross-tenant isolation", () => {
  const orgA = testOrg("rpt-iso-a");
  const orgB = testOrg("rpt-iso-b");
  let taskIdOrgA: string;

  beforeAll(async () => {
    // Start a report as orgA to get a real task ID to use in both sub-tests.
    const callA = makeMcpHandler("rpt-iso-user-a", orgA, "admin");
    const result = await toolResult(callA, 900, "generate_sales_report", {
      date_from: "2026-01-01",
      date_to:   "2026-03-31",
    });
    if (!result.isError) {
      taskIdOrgA = (result.structuredContent as { taskId: string }).taskId;
    }
  });

  it("get_generated_report_status refuses an instance_id belonging to another company", async () => {
    expect(taskIdOrgA).toBeTruthy();
    const callB = makeMcpHandler("rpt-iso-user-b", orgB, "admin");
    const result = await toolResult(callB, 901, "get_generated_report_status", {
      instance_id: taskIdOrgA,
    });
    // The prefix check detects that the ID belongs to orgA, not orgB.
    // It must return an error — "no report found" without exposing why.
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("no report found");
  });

  it("submit_report_confirmation refuses a task_id belonging to another company", async () => {
    expect(taskIdOrgA).toBeTruthy();
    const callB = makeMcpHandler("rpt-iso-user-b2", orgB, "admin");
    const result = await toolResult(callB, 902, "submit_report_confirmation", {
      task_id:   taskIdOrgA,
      confirmed: true,
    });
    // Guard 1 (prefix check) fires before any KV or Workflow access.
    expect(result.isError).toBe(true);
    expect(result.content[0].text.toLowerCase()).toContain("not found");
  });
});

// ---------------------------------------------------------------------------
// generate_sales_report cancel: terminating the Workflow run
//
// When the user calls submit_report_confirmation with confirmed: false the
// tool must (a) return a "cancelled" response, (b) write the cancel reason to
// KV so tasks/get can surface it, and (c) terminate the Workflow instance so
// get_generated_report_status shows status "terminated".
//
// The D1 membership check in guard 3 runs against the test Miniflare D1, so
// we seed user + org + member before the test.  No Neon access is needed.
// ---------------------------------------------------------------------------

describe("generate_sales_report cancel: terminates the Workflow run", () => {
  const d1    = () => (env as unknown as { AUTH: D1Database }).AUTH;
  const orgId  = testOrg("rpt-cancel");
  const userId = `rpt-cancel-${crypto.randomUUID()}`;

  beforeAll(async () => {
    // Seed user, organisation and membership so resolveTenant (guard 3 of
    // submit_report_confirmation) confirms the caller is still a member.
    const now = new Date().toISOString();
    await d1().prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
    ).bind(userId, "Cancel User", `${userId}@test.com`, now, now).run();
    await d1().batch([
      d1().prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
        .bind(orgId, "Cancel Corp", `cancel-corp-${orgId}`, now),
      d1().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), orgId, userId, "admin", now),
    ]);
  });

  it("submit_report_confirmation(false) terminates the Workflow and sets the cancel-reason in KV", async () => {
    const call = makeMcpHandler(userId, orgId, "admin");

    // Start a report.  generate_sales_report only writes to KV and creates the
    // Workflow instance — no Neon query at this stage.
    const startResult = await toolResult(call, 910, "generate_sales_report", {
      date_from: "2026-01-01",
      date_to:   "2026-03-31",
    });
    expect(startResult.isError).toBeFalsy();
    const sc = startResult.structuredContent as { taskId: string; status: string };
    const taskId = sc.taskId;
    expect(taskId).toMatch(/^gen-/);
    // Initial status must be "working" for a sub-year range.
    expect(sc.status).toBe("working");

    // Cancel the report via the confirmation tool.
    const cancelResult = await toolResult(call, 911, "submit_report_confirmation", {
      task_id:   taskId,
      confirmed: false,
    });
    expect(cancelResult.isError).toBeFalsy();
    expect(cancelResult.content[0].text.toLowerCase()).toContain("cancel");

    // The cancel-reason must be persisted in KV so tasks/get can surface it.
    const kv = (env as Env).SETTINGS_CACHE;
    const reason = await kv.get(`org:${orgId}:run:${taskId}:cancel-reason`);
    expect(reason).toBe("Report was cancelled by the user.");

    // get_generated_report_status must reflect the Workflow termination.
    const statusResult = await toolResult(call, 912, "get_generated_report_status", {
      instance_id: taskId,
    });
    expect(statusResult.isError).toBeFalsy();
    const statusSc = statusResult.structuredContent as { status: string };
    // "terminated" is the Workflow lifecycle status after instance.terminate().
    expect(statusSc.status).toBe("terminated");
  });
});

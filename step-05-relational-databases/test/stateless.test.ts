import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "../src/server";
import { fetchClientMetadataResource } from "../src/auth";

// DATABASE_URL must be set in .dev.vars to run the sales and isolation suites.
// Without it those suites are skipped so the auth/security tests still run.
const DB_URL = (env as unknown as Record<string, string | undefined>).DATABASE_URL;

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

function makeMcpHandler(userId: string, orgId: string, role: string) {
  const testEnv = {
    ...env,
    BETTER_AUTH_SECRET: "test-secret",
    BETTER_AUTH_URL: "http://localhost:8787",
  } as Env;

  const handler = createMcpHandler(
    () => createServer(testEnv, userId, orgId, role),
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
// Sales tools (require DATABASE_URL in .dev.vars)
// ---------------------------------------------------------------------------

// Each suite gets a unique orgId so its rows never collide with other suites,
// even when tests run in parallel across files.
function testOrg(label: string) {
  return `test-${label}-${Math.random().toString(36).slice(2, 8)}`;
}

describe.skipIf(!DB_URL)("sales tools", () => {
  const orgId = testOrg("sales");
  const call = makeMcpHandler("test-user", orgId, "admin");

  let pool: Pool;

  beforeAll(async () => {
    const dbUrl = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
    if (!dbUrl) return;
    pool = new Pool({ connectionString: dbUrl });

    // Seed: one category, one product linked to it, and one customer.
    const { rows: cats } = await pool.query<{ id: string }>(
      `INSERT INTO categories(org_id, name) VALUES ($1, 'widgets') RETURNING id`,
      [orgId],
    );
    await pool.query(
      `INSERT INTO products(org_id, sku, name, category_id, unit_price, stock_qty)
       VALUES ($1, 'WIDGET-001', 'Super Widget', $2, 49.99, 100)`,
      [orgId, cats[0].id],
    );
    await pool.query(
      `INSERT INTO customers(org_id, name, email)
       VALUES ($1, 'Acme Corp', 'acme@example.com')`,
      [orgId],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    // ON DELETE CASCADE from orders → order_items; delete orders first.
    await pool.query("DELETE FROM orders    WHERE org_id = $1", [orgId]);
    await pool.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
    await pool.query("DELETE FROM products  WHERE org_id = $1", [orgId]);
    await pool.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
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

  it("list_orders and get_sales_summary reflect a seeded order", async () => {
    if (!pool) return;

    // Find the seeded customer and product IDs.
    const { rows: customers } = await pool.query<{ id: string }>(
      "SELECT id FROM customers WHERE org_id = $1",
      [orgId],
    );
    const { rows: products } = await pool.query<{ id: string }>(
      "SELECT id FROM products WHERE org_id = $1 AND sku = 'WIDGET-001'",
      [orgId],
    );

    // Insert a confirmed order with one line item.
    const { rows: orderRows } = await pool.query<{ id: string }>(
      `INSERT INTO orders(org_id, customer_id, status)
       VALUES ($1, $2, 'confirmed') RETURNING id`,
      [orgId, customers[0].id],
    );
    const orderId = orderRows[0].id;
    await pool.query(
      `INSERT INTO order_items(org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 2, 49.99)`,
      [orgId, orderId, products[0].id],
    );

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
      top_products: Array<{ sku: string; revenue: string }>;
    };
    expect(sum.order_count).toBeGreaterThanOrEqual(1);
    expect(parseFloat(sum.total_revenue)).toBeGreaterThanOrEqual(99.98);
    expect(sum.top_products.some((p) => p.sku === "WIDGET-001")).toBe(true);
  });

  it("list_orders filters by status", async () => {
    const result = await toolResult(call, 9, "list_orders", { status: "pending" });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { orders: Array<{ status: string }> };
    expect(sc.orders.every((o) => o.status === "pending")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Schema tools (require DATABASE_URL in .dev.vars)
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
    expect(sc.columns).toContain("month");
    expect(sc.columns).toContain("revenue");
    // No data seeded for this org — empty is correct.
    expect(Array.isArray(sc.rows)).toBe(true);
  });

  it("answer_business_question returns rows for order_status_breakdown", async () => {
    const result = await toolResult(call, 53, "answer_business_question", {
      question: "order_status_breakdown",
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { columns: string[] };
    expect(sc.columns).toContain("status");
    expect(sc.columns).toContain("order_count");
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
    // Flat must include a month and revenue column.
    expect(sc.flat.columns).toContain("month");
    expect(sc.flat.columns).toContain("revenue");
    // Structural anomaly about org_id always present.
    expect(sc.flat.anomalies.some((a) => a.includes("org_id"))).toBe(true);
    expect(sc.normalized.columns).toContain("month");
    expect(sc.normalized.columns).toContain("revenue");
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
    const dbUrl = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
    if (!dbUrl) return;
    pool = new Pool({ connectionString: dbUrl });

    // No category needed for the isolation test — category_id defaults to NULL.
    await pool.query(
      `INSERT INTO products(org_id, sku, name, unit_price, stock_qty)
       VALUES ($1, 'EXCL-001', 'Exclusive Widget', 99.99, 10)`,
      [orgA],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query("DELETE FROM products WHERE org_id = ANY($1::text[])", [[orgA, orgB]]);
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
      "https://learn-mcp-step-05.example.workers.dev/mcp",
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

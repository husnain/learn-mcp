import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { createServer } from "../src/server";
import { fetchClientMetadataResource } from "../src/auth";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const worker = exports.default!;

/** Reads a JSON-RPC response whether the server answered as plain JSON or as an SSE stream. */
async function readJsonRpc(response: Response): Promise<any> {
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

/**
 * Creates a minimal per-user MCP handler that bypasses OAuth.
 * Used to test tool and resource behaviour independently of the auth layer.
 */
function makeMcpHandler(userId: string, orgId: string, role: string) {
  const testEnv = {
    ...env,
    BETTER_AUTH_SECRET: "test-secret",
    BETTER_AUTH_URL: "http://localhost:8787",
  } as Env;

  let notify: ServerNotifier | undefined;
  const handler = createMcpHandler(
    () => createServer(testEnv, notify!, userId, orgId, role),
    { route: "/mcp" },
  );
  notify = handler.notify;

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
  const msg = await readJsonRpc(res);
  expect(msg.id).toBe(id);
  return msg.result as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  };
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
    // RFC 6750 §3.1 + RFC 9728: Bearer challenge must carry the resource_metadata pointer
    // so the client can discover the authorization server without prior configuration.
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

  // OAuth discovery (/.well-known/oauth-authorization-server) is not tested here because
  // Better Auth's full OAuth provider initialisation hangs inside Miniflare (the CIMD plugin
  // makes an outbound fetch during setup that never resolves in the sandbox). Verify this
  // endpoint manually: `curl <deployed-url>/.well-known/oauth-authorization-server`.
});

// ---------------------------------------------------------------------------
// Notes toolset (tested via direct per-user MCP handler, bypassing OAuth)
// ---------------------------------------------------------------------------

describe("notes toolset (user: alice, org: acme, role: admin)", () => {
  const call = makeMcpHandler("alice-id", "acme-org", "admin");

  it("list_notes returns empty state with structuredContent", async () => {
    const result = await toolResult(call, 1, "list_notes", {});
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("No notes");
    expect(result.structuredContent).toMatchObject({ notes: [], truncated: false });
  });

  it("create_note, get_note, list_notes, delete_note round-trip with structuredContent", async () => {
    // create
    const created = await toolResult(call, 2, "create_note", {
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });
    expect(created.isError).toBeFalsy();
    const idMatch = created.content[0].text.match(/ID ([0-9a-f-]{36})/);
    expect(idMatch).not.toBeNull();
    const id = idMatch![1];
    expect(created.structuredContent).toMatchObject({
      id,
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });

    // get
    const got = await toolResult(call, 3, "get_note", { id });
    expect(got.isError).toBeFalsy();
    expect(got.content[0].text).toContain("Shopping list");

    // list
    const list = await toolResult(call, 4, "list_notes", {});
    expect(list.isError).toBeFalsy();
    const sc = list.structuredContent as { notes: Array<{ id: string; title: string }> };
    expect(sc.notes.some((n) => n.id === id && n.title === "Shopping list")).toBe(true);

    // delete
    const del = await toolResult(call, 5, "delete_note", { id });
    expect(del.isError).toBeFalsy();
    expect(del.structuredContent).toMatchObject({ id, deleted: true });

    // confirm gone
    const listAfter = await toolResult(call, 6, "list_notes", {});
    const scAfter = listAfter.structuredContent as { notes: Array<{ id: string }> };
    expect(scAfter.notes.every((n) => n.id !== id)).toBe(true);
  });

  it("get_note returns isError for unknown ID", async () => {
    const result = await toolResult(call, 7, "get_note", {
      id: "00000000-0000-0000-0000-000000000000",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("create_note rejects a title longer than 100 characters", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "create_note", arguments: { title: "x".repeat(101), body: "" } },
    });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res);
    expect(msg.error != null || msg.result?.isError === true).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation
// ---------------------------------------------------------------------------

describe("tenant isolation", () => {
  it("user B cannot read user A's note (different KV prefix)", async () => {
    const callA = makeMcpHandler("user-a", "org-shared", "admin");
    const callB = makeMcpHandler("user-b", "org-shared", "admin");

    // User A creates a note
    const created = await toolResult(callA, 20, "create_note", {
      title: "Alice's secret",
      body: "private content",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent?.id as string;

    // User B tries to read it by ID — should get "not found" because
    // B's KV prefix is different and the key does not exist under it.
    const result = await toolResult(callB, 21, "get_note", { id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });

  it("user B does not see user A's notes in list_notes", async () => {
    const callA = makeMcpHandler("user-c", "org-shared-2", "admin");
    const callB = makeMcpHandler("user-d", "org-shared-2", "admin");

    const created = await toolResult(callA, 22, "create_note", {
      title: "Only for C",
      body: "not for D",
    });
    const id = created.structuredContent?.id as string;

    const list = await toolResult(callB, 23, "list_notes", {});
    const notes = (list.structuredContent as { notes: Array<{ id: string }> }).notes;
    expect(notes.every((n) => n.id !== id)).toBe(true);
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
    // The D1 database may be empty in the test environment, so the
    // list may return no rows — but it must not return isError.
    const call = makeMcpHandler("admin-user", "test-org-2", "admin");
    const result = await toolResult(call, 31, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toHaveProperty("members");
  });
});

// ---------------------------------------------------------------------------
// CIMD fetcher — redirect handling (RFC 9728 §4)
// ---------------------------------------------------------------------------
// The spec requires refusing redirect chains: a redirect could point to a
// different entity's metadata and substitute a different client identity.
// 304 Not Modified is NOT a redirect — Better Auth sends If-None-Match on
// revalidation and must receive 304 without an error so it can use its cache.

describe("CIMD fetchClientMetadataResource redirect handling", () => {
  afterEach(() => vi.unstubAllGlobals());

  // --- codes that must be refused -----------------------------------------

  for (const status of [301, 302, 303, 307, 308] as const) {
    it(`refuses HTTP ${status}`, async () => {
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      await expect(
        fetchClientMetadataResource("https://client.example/client.json", {}),
      ).rejects.toThrow(`CIMD fetch refused redirect: HTTP ${status}`);
    });
  }

  // 305 and 306 are deprecated/reserved 3xx codes — refuse them too.
  for (const status of [305, 306] as const) {
    it(`refuses deprecated HTTP ${status}`, async () => {
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      await expect(
        fetchClientMetadataResource("https://client.example/client.json", {}),
      ).rejects.toThrow(`CIMD fetch refused redirect: HTTP ${status}`);
    });
  }

  // --- codes that must pass through ----------------------------------------

  it("passes HTTP 304 Not Modified through (cache revalidation)", async () => {
    vi.stubGlobal("fetch", async (_url: RequestInfo, init?: RequestInit) => {
      // Verify the caller set redirect:"manual" so the runtime does not
      // follow the redirect before we get to check the status.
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
// Security: missing BETTER_AUTH_SECRET guard
// ---------------------------------------------------------------------------

describe("missing BETTER_AUTH_SECRET guard", () => {
  it("returns 503 for a non-localhost request when BETTER_AUTH_SECRET is not set", async () => {
    // The test env has no BETTER_AUTH_SECRET. Sending to a workers.dev host (not localhost)
    // must trigger the guard before any auth logic runs.
    const res = await worker.fetch(
      "https://learn-mcp-step-04.example.workers.dev/mcp",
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
    // Existing tests use http://localhost/... and must not hit the 503 guard.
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
    expect(html).toContain('"/"'); // falls back to root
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

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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

function callTool(id: number, name: string, args: Record<string, unknown>): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
}

async function toolResult(id: number, name: string, args: Record<string, unknown>) {
  const res = await callTool(id, name, args);
  expect(res.status).toBe(200);
  const msg = await readJsonRpc(res);
  expect(msg.id).toBe(id);
  return msg.result as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  };
}

describe("notes toolset", () => {
  it("list_notes returns empty state with structuredContent", async () => {
    const result = await toolResult(1, "list_notes", {});
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("No notes");
    expect(result.structuredContent).toMatchObject({ notes: [], truncated: false });
  });

  it("create_note, get_note, list_notes, delete_note round-trip with structuredContent", async () => {
    // create
    const created = await toolResult(2, "create_note", {
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });
    expect(created.isError).toBeFalsy();
    // text summary contains the ID
    const idMatch = created.content[0].text.match(/ID ([0-9a-f-]{36})/);
    expect(idMatch).not.toBeNull();
    const id = idMatch![1];
    // structured content has the full record
    expect(created.structuredContent).toMatchObject({
      id,
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });
    expect(typeof created.structuredContent?.createdAt).toBe("string");

    // get
    const got = await toolResult(3, "get_note", { id });
    expect(got.isError).toBeFalsy();
    expect(got.content[0].text).toContain("Shopping list");
    expect(got.content[0].text).toContain("Milk, eggs, bread");
    expect(got.structuredContent).toMatchObject({ id, title: "Shopping list", body: "Milk, eggs, bread" });

    // list
    const list = await toolResult(4, "list_notes", {});
    expect(list.isError).toBeFalsy();
    expect(list.content[0].text).toContain(id);
    const sc = list.structuredContent as { notes: Array<{ id: string; title: string }> };
    expect(sc.notes.some((n) => n.id === id && n.title === "Shopping list")).toBe(true);

    // delete
    const del = await toolResult(5, "delete_note", { id });
    expect(del.isError).toBeFalsy();
    expect(del.content[0].text).toContain("deleted");
    expect(del.structuredContent).toMatchObject({ id, deleted: true });

    // confirm gone from list
    const listAfter = await toolResult(6, "list_notes", {});
    const scAfter = listAfter.structuredContent as { notes: Array<{ id: string }> };
    expect(scAfter.notes.every((n) => n.id !== id)).toBe(true);
  });

  it("get_note returns isError with no structuredContent for unknown ID", async () => {
    const result = await toolResult(7, "get_note", { id: "00000000-0000-0000-0000-000000000000" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
    expect(result.structuredContent).toBeUndefined();
  });

  it("delete_note returns isError with no structuredContent for unknown ID", async () => {
    const result = await toolResult(8, "delete_note", { id: "00000000-0000-0000-0000-000000000000" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
    expect(result.structuredContent).toBeUndefined();
  });

  it("create_note rejects a title longer than 100 characters", async () => {
    const res = await callTool(9, "create_note", { title: "x".repeat(101), body: "" });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res);
    const isSchemaError = msg.error != null || msg.result?.isError === true;
    expect(isSchemaError).toBe(true);
  });

  it("create_note rejects a whitespace-only title", async () => {
    const res = await callTool(10, "create_note", { title: "   ", body: "some content" });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res);
    // trim().min(1) makes "   " an empty string — schema violation
    const isSchemaError = msg.error != null || msg.result?.isError === true;
    expect(isSchemaError).toBe(true);
  });

  it("create_note accepts a body at the 10,000-character limit", async () => {
    const result = await toolResult(11, "create_note", {
      title: "Big note",
      body: "a".repeat(10_000),
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.body).toHaveLength(10_000);
  });

  it("create_note rejects a body over the 10,000-character limit", async () => {
    const res = await callTool(12, "create_note", { title: "Too big", body: "a".repeat(10_001) });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res);
    const isSchemaError = msg.error != null || msg.result?.isError === true;
    expect(isSchemaError).toBe(true);
  });

  it("not-found errors name the recovery action", async () => {
    const get = await toolResult(13, "get_note", { id: "00000000-0000-0000-0000-000000000001" });
    expect(get.isError).toBe(true);
    expect(get.content[0].text).toMatch(/list_notes/);

    const del = await toolResult(14, "delete_note", { id: "00000000-0000-0000-0000-000000000001" });
    expect(del.isError).toBe(true);
    expect(del.content[0].text).toMatch(/list_notes/);
  });
});

// ---------------------------------------------------------------------------
// Helpers for resources and prompts
// ---------------------------------------------------------------------------

function mcpRequest(id: number, method: string, params: Record<string, unknown>): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function mcpResult(id: number, method: string, params: Record<string, unknown>) {
  const res = await mcpRequest(id, method, params);
  expect(res.status).toBe(200);
  const msg = await readJsonRpc(res);
  expect(msg.id).toBe(id);
  expect(msg.error).toBeUndefined();
  return msg.result as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

describe("note:// resources", () => {
  it("resources/list returns an array of resource objects", async () => {
    const result = await mcpResult(100, "resources/list", {});
    expect(Array.isArray(result.resources)).toBe(true);
    // Each entry must have uri and name fields
    for (const r of result.resources as Array<{ uri: string; name: string }>) {
      expect(typeof r.uri).toBe("string");
      expect(typeof r.name).toBe("string");
    }
  });

  it("resources/list includes a note after create_note", async () => {
    // create a note via the tool
    const created = await toolResult(101, "create_note", { title: "Resource test note", body: "hello" });
    expect(created.isError).toBeFalsy();
    const id = (created.structuredContent?.id as string);

    const result = await mcpResult(102, "resources/list", {});
    const resources = result.resources as Array<{ uri: string; name: string }>;
    const found = resources.find((r) => r.uri === `note://${id}`);
    expect(found).toBeDefined();
    expect(found?.name).toBe("Resource test note");

    // clean up
    await toolResult(103, "delete_note", { id });
  });

  it("resources/read returns the note text for a known note", async () => {
    const created = await toolResult(104, "create_note", { title: "Read test", body: "content here" });
    expect(created.isError).toBeFalsy();
    const id = (created.structuredContent?.id as string);

    const result = await mcpResult(105, "resources/read", { uri: `note://${id}` });
    const contents = result.contents as Array<{ uri: string; mimeType: string; text: string }>;
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe("text/plain");
    expect(contents[0].text).toContain("Read test");
    expect(contents[0].text).toContain("content here");

    // clean up
    await toolResult(106, "delete_note", { id });
  });

  it("resources/read returns an error for an unknown note URI", async () => {
    const res = await mcpRequest(107, "resources/read", { uri: "note://00000000-0000-0000-0000-000000000000" });
    expect(res.status).toBe(200);
    const msg = await readJsonRpc(res);
    // SDK turns a thrown Error into a protocol-level error response
    expect(msg.error != null || msg.result?.isError === true).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

describe("summarize_notes prompt", () => {
  it("prompts/list includes summarize_notes", async () => {
    const result = await mcpResult(200, "prompts/list", {});
    const prompts = result.prompts as Array<{ name: string }>;
    expect(prompts.some((p) => p.name === "summarize_notes")).toBe(true);
  });

  it("prompts/get returns messages without a tag", async () => {
    const result = await mcpResult(201, "prompts/get", { name: "summarize_notes", arguments: {} });
    const messages = result.messages as Array<{ role: string; content: { type: string; text: string } }>;
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content.type).toBe("text");
    expect(messages[0].content.text).toContain("list_notes");
  });

  it("prompts/get injects the tag into the message text", async () => {
    const result = await mcpResult(202, "prompts/get", { name: "summarize_notes", arguments: { tag: "shopping" } });
    const messages = result.messages as Array<{ role: string; content: { type: string; text: string } }>;
    expect(messages[0].content.text).toContain("shopping");
  });
});

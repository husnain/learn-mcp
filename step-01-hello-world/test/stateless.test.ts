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

function callGreet(id: number, name: string): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A direct in-runtime fetch carries no Host header, and the handler's DNS-rebinding check requires one.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });
}

describe("stateless /mcp", () => {
  it("keeps 20 concurrent greet calls separate", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i + 1}`);

    // Fire all 20 requests at once, without awaiting in between.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);
      const message = await readJsonRpc(response);

      // Each response must match its own request id and contain only its own name.
      expect(message.id).toBe(i + 1);
      expect(message.result.isError).toBeFalsy();
      const text: string = message.result.content[0].text;
      expect(text).toContain(names[i]);
      // Match "Person-1!" rather than "Person-1", because "Person-1" is also a prefix of "Person-10".
      for (const other of names) {
        if (other !== names[i]) expect(text).not.toContain(`${other}!`);
      }
    }
  });
});

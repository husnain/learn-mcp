import { McpServer } from "@modelcontextprotocol/server";
import { registerNotes } from "./tools/notes";

/**
 * Factory closed over env inside fetch, so each request gets a fresh McpServer
 * bound to the same KV namespace. Never return a shared instance from here.
 */
export function createServer(env: Env): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  registerNotes(server, env.NOTES);

  return server;
}

import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per Worker isolate. It holds only configuration and the factory,
// never anything about a request: each request gets a fresh McpServer from createServer().
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

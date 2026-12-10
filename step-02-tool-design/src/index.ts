import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The factory type receives only McpRequestContext (no Cloudflare env), so we
// close over env by creating the handler inside fetch. For a stateless handler
// the setup cost is negligible — the per-request McpServer creation dominates.
export default {
  fetch(request, env, ctx) {
    const handler = createMcpHandler(
      () => createServer(env),
      { route: "/mcp" },
    );
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

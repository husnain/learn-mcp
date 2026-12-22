import { McpServer } from "@modelcontextprotocol/server";
import { getPool } from "./db";
import type { TenantCtx } from "./tenant";
import { registerSales, registerAuthTools } from "./tools/sales";
import { registerSchemaTools } from "./tools/schema";
import { registerCompanyTools } from "./tools/companies";
import { registerSearchTools } from "./tools/search";
import { createSkillsExtension } from "./skills/index";

export function createServer(env: Env, ctx: TenantCtx): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-10",
    version: "0.1.0",
  });

  // ctx.bindingName is "HYPERDRIVE" for shared tenants and e.g. "HYPERDRIVE_ENT1"
  // for enterprise tenants. Tools never see this — the routing is entirely in db.ts.
  const pool = getPool(env, ctx.bindingName);

  registerSales(server, pool, ctx);
  registerSchemaTools(server, pool, ctx);
  registerAuthTools(server, env.AUTH, ctx);
  registerSearchTools(server, pool, env.AI, ctx);
  registerCompanyTools(
    server,
    pool,
    env.AUTH,
    env.SETTINGS_CACHE,
    ctx,
    env.BETTER_AUTH_URL || "",
  );

  // Attach skills extension last so all tools are registered first.
  createSkillsExtension().attach(server);

  return server;
}

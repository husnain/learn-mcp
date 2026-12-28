import { McpServer } from "@modelcontextprotocol/server";
import { getPool } from "./db";
import type { TenantCtx } from "./tenant";
import { registerSales, registerAuthTools } from "./tools/sales";
import { registerSchemaTools } from "./tools/schema";
import { registerCompanyTools } from "./tools/companies";
import { registerSearchTools } from "./tools/search";
import { registerPlaybookTools } from "./tools/playbook";
import { registerDraftTools } from "./tools/draft";
import { registerImportTools } from "./tools/import";
import { registerReportTools, registerGenerateReportTools } from "./tools/report";
import { createSkillsExtension } from "./skills/index";
import { createTasksExtension } from "./tasks/index";

export function createServer(env: Env, ctx: TenantCtx): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-14",
    version: "0.1.0",
  });

  // ctx.bindingName is "HYPERDRIVE" for shared tenants and e.g. "HYPERDRIVE_ENT1"
  // for enterprise tenants. Tools never see this — the routing is entirely in db.ts.
  const pool = getPool(env, ctx.bindingName);

  registerSales(server, pool, ctx, env);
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
    env,
  );
  registerPlaybookTools(server, pool, ctx, env);
  registerDraftTools(server, pool, env, ctx);
  registerImportTools(server, pool, env, ctx);
  registerReportTools(server, env, ctx);
  registerGenerateReportTools(server, env, ctx);

  // Attach the skills extension after all tools are registered.
  // Needs pool + ctx so the per-company playbook can be fetched from Neon
  // using the caller's orgId (from the verified token, never from input).
  createSkillsExtension(pool, ctx).attach(server);

  // Attach the Tasks extension after skills.  Must come last because
  // setRequestHandler is called here and throws if the server is already connected.
  createTasksExtension(env, ctx).attach(server);

  return server;
}

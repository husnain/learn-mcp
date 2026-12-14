import { McpServer } from "@modelcontextprotocol/server";
import { createPool } from "./db";
import { registerSales, registerAuthTools } from "./tools/sales";
import { registerSchemaTools } from "./tools/schema";

export function createServer(
  env: Env,
  userId: string,
  orgId: string,
  role: string,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  const pool = createPool(env.HYPERDRIVE.connectionString);

  registerSales(server, pool, orgId);
  registerSchemaTools(server, pool, orgId);
  registerAuthTools(server, env.AUTH, orgId, role);

  void userId;

  return server;
}

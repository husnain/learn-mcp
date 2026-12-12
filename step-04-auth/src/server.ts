import { McpServer } from "@modelcontextprotocol/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { registerNotes } from "./tools/notes";
import { registerNoteResources } from "./resources/notes";
import { registerNotePrompts } from "./prompts/notes";

export function createServer(
  env: Env,
  notify: ServerNotifier,
  userId: string,
  orgId: string,
  role: string,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  registerNotes(server, env.NOTES, env.AUTH, notify, userId, orgId, role);
  registerNoteResources(server, env.NOTES, userId, orgId);
  registerNotePrompts(server);

  return server;
}

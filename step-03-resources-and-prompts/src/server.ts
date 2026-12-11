import { McpServer } from "@modelcontextprotocol/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { registerNotes } from "./tools/notes";
import { registerNoteResources } from "./resources/notes";
import { registerNotePrompts } from "./prompts/notes";

export function createServer(env: Env, notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  registerNotes(server, env.NOTES, notify);
  registerNoteResources(server, env.NOTES);
  registerNotePrompts(server);

  return server;
}

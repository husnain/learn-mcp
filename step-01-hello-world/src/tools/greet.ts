import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person. Use this when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ada\"."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Nice to meet you.` }],
    }),
  );
}

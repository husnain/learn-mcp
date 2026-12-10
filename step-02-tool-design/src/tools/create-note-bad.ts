// INTENTIONALLY BADLY DESIGNED — for comparison only.
// This file is never imported by server.ts and is never deployed.
// See tool-design-comparison.md for the analysis.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "add", // ❌ vague: add what? to where? a note, a task, a product, a user?
    {
      // ❌ no title field
      description: "Add something.", // ❌ says nothing about when to call it,
      //    what it stores, or what the caller should pass
      inputSchema: z.object({
        data: z.string(), // ❌ what format? plain text? JSON? title only? both fields?
        //    no length limit — silently accepts unlimited input
      }),
      // ❌ no annotations: model cannot tell if this is safe to call speculatively
    },
    async ({ data }) => {
      const id = crypto.randomUUID();
      await kv.put(`note:${id}`, data); // stores raw string — no metadata for list_notes
      return {
        content: [{ type: "text" as const, text: `Saved. ID: ${id}` }],
      };
    },
  );
}

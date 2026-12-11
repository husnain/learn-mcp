import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerNotePrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Build a summary of all saved notes. " +
        "Optionally filter by a keyword that appears in the note title or body.",
      argsSchema: z.object({
        tag: z.string().optional().describe(
          "Optional keyword to filter notes (e.g. 'shopping', 'work'). " +
          "Omit to summarize all notes.",
        ),
      }),
    },
    ({ tag }) => {
      const filter = tag
        ? ` Focus only on notes whose title or body contains "${tag}".`
        : "";
      return {
        messages: [{
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              "Use the list_notes tool to discover all saved notes, then use " +
              "get_note or the note:// resources to read each one." +
              filter +
              " Write a concise summary (a few bullet points) of what the notes " +
              "contain. If there are no notes, say so.",
          },
        }],
      };
    },
  );
}

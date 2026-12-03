import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** True if the runtime recognises the string as an IANA time zone name. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Pass an IANA time zone such as \"Asia/Karachi\" or \"America/New_York\" to get the local time there; without one, the time is given in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .optional()
          .describe("Optional IANA time zone name, for example \"Europe/London\". Defaults to \"UTC\"."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const timeZone = timezone || "UTC";
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timeZone}" is not a valid IANA time zone. Use a name like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      return {
        content: [{ type: "text", text: `Current time in ${timeZone}: ${local}. ISO 8601 (UTC): ${now.toISOString()}` }],
      };
    },
  );
}

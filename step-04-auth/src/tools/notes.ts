import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Stored shape (KV value) and listing metadata
// ---------------------------------------------------------------------------

interface NoteRecord {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

interface NoteMeta {
  title: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Output schemas  (re-used in outputSchema: and in test assertions)
// ---------------------------------------------------------------------------

export const NoteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
});

export const NoteRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ListNotesOutputSchema = z.object({
  notes: z.array(NoteSummarySchema),
  // true when results were capped and more notes exist in KV
  truncated: z.boolean(),
});

const DeleteNoteOutputSchema = z.object({
  id: z.string(),
  deleted: z.literal(true),
});

const CompanyMemberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.string(),
});

const ListMembersOutputSchema = z.object({
  members: z.array(CompanyMemberSchema),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LIST_LIMIT = 100; // cap per list_notes call; pagination added in step 6

/** KV key prefix scoped to this user within their company. */
function notePrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

/** Full KV key for a single note. */
function noteKey(orgId: string, userId: string, id: string): string {
  return `${notePrefix(orgId, userId)}${id}`;
}

/** Wraps a string in the standard isError tool result shape. */
function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/** Formats an unknown thrown value into a one-line string without leaking a stack trace. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Shared Zod schema for the id parameter, re-used in get_note and delete_note.
const IdSchema = z
  .string()
  .trim()
  .min(1)
  .max(36) // UUID is 36 chars; we never generate IDs longer than this
  .describe(
    'Note ID as returned by list_notes or create_note, for example "110e8400-e29b-41d4-a716-446655440000".',
  );

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerNotes(
  server: McpServer,
  kv: KVNamespace,
  d1: D1Database,
  notify: ServerNotifier,
  userId: string,
  orgId: string,
  role: string,
): void {
  const prefix = notePrefix(orgId, userId);

  // ---- list_notes ----------------------------------------------------------
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all saved notes for the current user. Returns each note's ID, title and creation date. " +
        "Call this first to discover note IDs before reading or deleting a specific note. " +
        `Results are capped at ${LIST_LIMIT}; if more exist the response says so.`,
      inputSchema: z.object({}),
      outputSchema: ListNotesOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      let listing: KVNamespaceListResult<NoteMeta, string>;
      try {
        listing = await kv.list<NoteMeta>({ prefix, limit: LIST_LIMIT });
      } catch (err) {
        return toolError(`Could not read notes: ${errorMessage(err)}. Try again in a moment.`);
      }

      const notes = listing.keys.map(({ name, metadata }) => ({
        id: name.slice(prefix.length),
        title: metadata?.title ?? "(untitled)",
        createdAt: metadata?.createdAt ?? "",
      }));

      const truncated = !listing.list_complete;
      const summary =
        notes.length === 0
          ? "No notes saved yet."
          : `${notes.length} note${notes.length === 1 ? "" : "s"}` +
            (truncated ? ` (capped at ${LIST_LIMIT}; more exist)` : "") +
            ":\n" +
            notes.map((n) => `• [${n.id}] ${n.title}`).join("\n");

      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: { notes, truncated },
      };
    },
  );

  // ---- get_note ------------------------------------------------------------
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Fetch the full title and body of a single note by its ID. " +
        "Use after list_notes when the user wants to read the contents of a specific note.",
      inputSchema: z.object({ id: IdSchema }),
      outputSchema: NoteRecordSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let raw: string | null;
      try {
        raw = await kv.get(noteKey(orgId, userId, id));
      } catch (err) {
        return toolError(`Could not read note "${id}": ${errorMessage(err)}. Try again in a moment.`);
      }

      if (raw === null) {
        return toolError(`Note "${id}" not found. Call list_notes to see available IDs.`);
      }

      let note: NoteRecord;
      try {
        note = JSON.parse(raw) as NoteRecord;
      } catch {
        return toolError(
          `Note "${id}" exists but its content could not be parsed — it may be corrupted. ` +
            `You can remove it with delete_note.`,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text:
              `**${note.title}**\n\n${note.body}\n\n` +
              `_Created: ${note.createdAt} · Updated: ${note.updatedAt}_`,
          },
        ],
        structuredContent: note,
      };
    },
  );

  // ---- create_note ---------------------------------------------------------
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Create a new note and save it permanently. Use when the user asks to " +
        "save, write down, record or note something. Returns the new note's ID, " +
        "which the user will need to retrieve or delete it later.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("Short title for the note, up to 100 characters."),
        body: z
          .string()
          .max(10_000)
          .default("")
          .describe(
            "Text content of the note, up to 10,000 characters. " +
              "Omit or leave empty to create a titled placeholder.",
          ),
      }),
      outputSchema: NoteRecordSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body }) => {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const record: NoteRecord = { id, title, body, createdAt: now, updatedAt: now };
      const meta: NoteMeta = { title, createdAt: now };

      try {
        await kv.put(noteKey(orgId, userId, id), JSON.stringify(record), { metadata: meta });
      } catch (err) {
        return toolError(`Could not save note: ${errorMessage(err)}. The note was not created; try again.`);
      }

      notify.resourcesChanged();

      return {
        content: [
          {
            type: "text" as const,
            text: `Created note "${title}" with ID ${id}.`,
          },
        ],
        structuredContent: record,
      };
    },
  );

  // ---- delete_note ---------------------------------------------------------
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete a note by its ID. This cannot be undone. " +
        "Use only when the user explicitly asks to delete, remove or discard a specific note. " +
        "Call list_notes first if you are unsure of the ID.",
      inputSchema: z.object({ id: IdSchema }),
      outputSchema: DeleteNoteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let existing: string | null;
      try {
        existing = await kv.get(noteKey(orgId, userId, id));
      } catch (err) {
        return toolError(`Could not check note "${id}": ${errorMessage(err)}. Try again in a moment.`);
      }

      if (existing === null) {
        return toolError(`Note "${id}" not found. Call list_notes to see available IDs.`);
      }

      try {
        await kv.delete(noteKey(orgId, userId, id));
      } catch (err) {
        return toolError(`Could not delete note "${id}": ${errorMessage(err)}. The note was not removed; try again.`);
      }

      notify.resourcesChanged();

      return {
        content: [{ type: "text" as const, text: `Note "${id}" deleted.` }],
        structuredContent: { id, deleted: true as const },
      };
    },
  );

  // ---- list_company_members ------------------------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members of the current user's company, with their roles. " +
        "Only admins can call this tool.",
      inputSchema: z.object({}),
      outputSchema: ListMembersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (role !== "admin") {
        return toolError("Only admins can list company members.");
      }

      let rows: { userId: string; email: string; name: string; role: string }[];
      try {
        const result = await d1
          .prepare(
            `SELECT m.userId, u.email, u.name, m.role
             FROM member m
             JOIN user u ON m.userId = u.id
             WHERE m.organizationId = ?`,
          )
          .bind(orgId)
          .all<{ userId: string; email: string; name: string; role: string }>();
        rows = result.results ?? [];
      } catch (err) {
        return toolError(`Could not list members: ${errorMessage(err)}. Try again in a moment.`);
      }

      const members = rows.map((r) => ({
        userId: r.userId,
        email: r.email,
        name: r.name ?? r.email,
        role: r.role,
      }));

      return {
        content: [
          {
            type: "text" as const,
            text:
              members.length === 0
                ? "No members found."
                : members.map((m) => `• ${m.email} (${m.role})`).join("\n"),
          },
        ],
        structuredContent: { members },
      };
    },
  );
}

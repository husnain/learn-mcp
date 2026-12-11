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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOTE_PREFIX = "note:";
const LIST_LIMIT = 100; // cap per list_notes call; pagination added in step 6

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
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

export function registerNotes(server: McpServer, kv: KVNamespace, notify: ServerNotifier): void {
  // ---- list_notes ----------------------------------------------------------
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all saved notes. Returns each note's ID, title and creation date. " +
        "Call this first to discover note IDs before reading or deleting a specific note. " +
        `Results are capped at ${LIST_LIMIT}; if more exist the response says so.`,
      inputSchema: z.object({}),
      outputSchema: ListNotesOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      let listing: KVNamespaceListResult<NoteMeta, string>;
      try {
        listing = await kv.list<NoteMeta>({ prefix: NOTE_PREFIX, limit: LIST_LIMIT });
      } catch (err) {
        return toolError(`Could not read notes: ${errorMessage(err)}. Try again in a moment.`);
      }

      const notes = listing.keys.map(({ name, metadata }) => ({
        id: name.slice(NOTE_PREFIX.length),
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
        raw = await kv.get(noteKey(id));
      } catch (err) {
        return toolError(`Could not read note "${id}": ${errorMessage(err)}. Try again in a moment.`);
      }

      if (raw === null) {
        return toolError(`Note "${id}" not found. Call list_notes to see available IDs.`);
      }

      // A parse failure means the stored value is corrupt, not a transient error.
      // The model should not retry; it should inform the user and offer to delete.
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

      // Store the full record as the value; title + date as metadata so
      // list_notes can render summaries without reading every note body.
      try {
        await kv.put(noteKey(id), JSON.stringify(record), { metadata: meta });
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
        // Calling delete again after the note is already gone has no further
        // side-effect, so the tool is safe to retry.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let existing: string | null;
      try {
        existing = await kv.get(noteKey(id));
      } catch (err) {
        return toolError(`Could not check note "${id}": ${errorMessage(err)}. Try again in a moment.`);
      }

      if (existing === null) {
        return toolError(`Note "${id}" not found. Call list_notes to see available IDs.`);
      }

      try {
        await kv.delete(noteKey(id));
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
}

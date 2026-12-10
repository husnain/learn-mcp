https://learn-mcp-step-02.learn-mcp-step-01-husnain.workers.dev/mcp

## What was built

A notes toolset deployed as a Cloudflare Worker (`learn-mcp-step-02`) with four MCP tools backed by Workers KV (binding `NOTES`, namespace `44553aca49d24e4c89b2d5bc5927ca01`):

| Tool          | Annotation               | What it does |
|---------------|--------------------------|--------------|
| `list_notes`  | `readOnlyHint`           | Lists all notes; uses KV metadata so it never reads note bodies |
| `get_note`    | `readOnlyHint`           | Fetches one note by ID |
| `create_note` | `destructiveHint: false` | Creates a note; stores title + createdAt as KV metadata |
| `delete_note` | `destructiveHint`, `idempotentHint` | Deletes a note by ID |

Every tool returns `structuredContent` validated against a Zod `outputSchema`, alongside a human-readable text summary.

Error handling covers three distinct cases, each with a different recovery instruction:
- **Not found** → "Call `list_notes` to see available IDs."
- **KV failure** (network/quota) → "Try again in a moment."
- **Corrupt stored data** (JSON.parse failure) → "You can remove it with `delete_note`."

A deliberately bad version of `create_note` (vague name `add`, no description, `data: z.string()`) lives in `src/tools/create-note-bad.ts` (never deployed). `tool-design-comparison.md` explains why the good version gets called correctly more often.

## Reflection

What I learned: The name, description, and input schema are the tool's entire interface. The model never reads the implementation. Writing a description means writing trigger phrases the model will match against natural language, not explaining what the code does. I also learned that `structuredContent` and `outputSchema` are separate concerns: the schema is advertised to clients in `tools/list`, while `structuredContent` is validated at call time. And error messages are actually instructions to the model: "try again" and "call list_notes first" are fundamentally different recovery paths, so they deserve separate catch blocks.

What was hard and how I got past it: The KV namespace setup produced two conflicting bindings in `wrangler.jsonc` — the placeholder I had written and the one Wrangler added automatically when I answered yes to its prompt. The deploy failed with error code 10042 because the placeholder ID was not a real namespace. I fixed it by collapsing both entries into one with the real ID and the correct binding name `NOTES`.

What I will learn next on my own: I want to understand how the model actually scores tools when several are connected at once — whether it uses embedding similarity on the name and description or something else. I also want to try connecting two MCP servers simultaneously in Claude and see whether tool names from different servers ever collide, and what the model does when they do.

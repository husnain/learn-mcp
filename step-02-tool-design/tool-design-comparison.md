# Tool design: good vs bad

A model never reads your source code. When it decides which tool to call and
how to fill its arguments, it reads only three things: the **name**, the
**description**, and the **input schema** (field names, types, and their
descriptions). Those three things are the tool's entire interface.

The bad version is in `src/tools/create-note-bad.ts`. It is never deployed.

---

## Side-by-side

### Bad

```ts
server.registerTool(
  "add",
  {
    description: "Add something.",
    inputSchema: z.object({
      data: z.string(),
    }),
  },
  handler,
);
```

### Good

```ts
server.registerTool(
  "create_note",
  {
    title: "Create a note",
    description:
      "Create a new note and save it permanently. Use when the user asks to " +
      "save, write down, record or note something. Returns the new note's ID, " +
      "which the user will need to retrieve or delete it later.",
    inputSchema: z.object({
      title: z.string().trim().min(1).max(100)
        .describe("Short title for the note, up to 100 characters."),
      body: z.string().max(10_000).default("")
        .describe("Text content of the note, up to 10,000 characters."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  handler,
);
```

---

## Why the good version gets called correctly more often

**The name narrows the candidate set.**
When the user says "save a note about the meeting", the model scores every
tool by name similarity. `create_note` matches immediately. `add` is
ambiguous — the server might also expose `add_task`, `add_product`, or
`add_user`, and the model has to guess which one applies.

**The description answers "when do I call this?"**
`"Add something."` is a tautology. `"Use when the user asks to save, write
down, record or note something"` lists the exact natural-language triggers.
When the user says "jot this down", the model matches "jot" to "write down"
and picks the right tool. Without that phrase it may fall back to a generic
answer or pick the wrong tool.

**Named fields make arguments unambiguous.**
`data: z.string()` forces the model to guess whether to send `"Meeting at
3 pm"`, `"Title: Meeting\nBody: at 3 pm"`, or
`"{\"title\":\"Meeting\",\"body\":\"at 3 pm\"}"`. Every run may produce a
different encoding, and the handler has to reverse-engineer it.
`title` and `body` as separate fields leave nothing to guess: the model fills
each slot from what the user actually said.

**Field descriptions and limits prevent silent failures.**
Without `max(10_000)`, the bad tool silently accepts a 100 KB paste and stores
it raw. Workers KV enforces a 25 MB value limit, but the real problem is that
`list_notes` stores the title in KV metadata — a field the bad tool never
sets, so every listing shows `(untitled)`. Tight schemas make the contract
explicit and let the SDK reject bad input before it reaches storage.

**Annotations let the model act without asking.**
No annotations means the model must treat `add` as potentially destructive.
`destructiveHint: false` on `create_note` tells it the call is safe to make
without user confirmation, so it can respond to "save this" immediately rather
than pausing to check.

---

## What "gets called correctly" means in practice

A tool is called correctly when:

1. The model picks it over every other candidate.
2. It passes arguments the handler can use without guessing.
3. The result makes sense to the user without the model needing to explain
   what it just did.

The name drives (1). The description drives (1) and (3). The schema drives (2)
and prevents the silent data-loss bugs that come from under-constrained inputs.

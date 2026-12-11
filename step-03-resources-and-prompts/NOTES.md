# Step 03 Notes

## Live server

MCP endpoint: `https://learn-mcp-step-03.learn-mcp-step-01-husnain.workers.dev/mcp`

## What I built

- `note://{id}` resource template — `resources/list` returns all notes from KV
  metadata; `resources/read` returns the full title and body.
- `summarize_notes` prompt — optional `tag` argument; the returned message tells
  the model to use `list_notes` and the `note://` resources, so it demonstrates
  all three primitives working together.
- `handler.notify.resourcesChanged()` wired to `create_note` and `delete_note`
  so connected clients can refresh their resource list.
- Handler moved to module level so the in-memory event bus is shared across
  concurrent requests in the same Worker isolate.

---

## Why MCP prompts are rarely used in practice

An MCP prompt is **user-controlled**: the client must surface it in a UI
(a slash-command menu, a sidebar list, or similar) and wait for the user to
pick it. That creates two problems:

1. **Uneven client support.** Claude Desktop shows MCP prompts as `/` commands.
   ChatGPT currently does not expose them at all. Any workflow built around a
   prompt silently disappears for users on a client that hasn't implemented the
   picker UI.

2. **Requires the user to know the prompt exists.** Even where the UI does
   surface prompts, the user must actively discover and invoke the right one.
   For recurring workflows that Claude ought to handle automatically this is
   friction, not help.

Prompts are still useful for one-time, clearly user-initiated actions —
"give me a summary right now" is a reasonable use. But for anything that
should run automatically, or that spans multiple clients, they fall short.

---

## How a skill (step 10) differs

Step 10 adds Skills over MCP: a shared `skill://summarize_notes` served as a
resource that any client can read.

| | MCP prompt | Skill over MCP |
|---|---|---|
| **Who picks it** | The **user**, explicitly, from a UI picker | The **model**, automatically, when it judges the task matches the skill |
| **When it loads** | Only when the user selects it | At connection time — the client downloads the skill list; the model has the instructions available from the first message |
| **Works across clients** | Only where the host implements a prompt picker UI | Everywhere resources are supported — including clients that ignore prompts entirely — because the model is the executor, not the UI |

The key shift is that a skill hands agency to the model rather than to the
client's UI layer. The model reads the skill's instructions as text and decides
when to follow them, the same way it decides when to call a tool. Because
skills are plain resources, ChatGPT, Claude, and any other MCP-capable client
can use them without any special UI support.

---

## Primitive classification: every feature reviewed

The test: **who controls when this runs?** Tool = model. Resource = host or
user. Prompt = user (via a UI picker).

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | **Tool** ✓ | The model calls it mid-conversation when it needs to enumerate notes before reading or deleting one. The timing is the model's decision. |
| `get_note` | **Tool** ✓ | The model fetches a specific note by ID when it judges the conversation requires reading the full content. The model decides which ID and when. |
| `create_note` | **Tool** ✓ | A write with side effects. Only the model (responding to "save this for me") knows when and what to save. Resources are read-only by definition. |
| `delete_note` | **Tool** ✓ | A destructive write. Must stay a tool so the model can be given instructions like "ask before deleting". |
| `note://{id}` | **Resource** ✓ | The host or user pins a specific note into context independently of the conversation — "always include note X as background". The model is not the right controller; the attachment decision belongs to the host UI. |
| `summarize_notes` | **Prompt** ✓ | A canned workflow the user triggers once from a slash menu. No code runs on the server; the handler returns a `messages[]` array for the client to prime the conversation. |

All six features are in the right primitive. No moves needed.

### The `get_note` / `note://{id}` overlap is intentional

Both return the body of a single note. They look redundant but serve different
control planes:

- `get_note` (tool) — the **model** fetches a note it needs mid-conversation.
- `note://{id}` (resource) — the **host** attaches a note as pre-conversation
  context, without asking the model to call anything.

If you removed the resource, the host loses the ability to inject a note before
the conversation starts. If you removed `get_note`, the model couldn't read a
note during a conversation unless the user had already pinned it. Both are
needed.

### One inconsistency worth fixing later

`list_notes` caps results at 100 (`LIST_LIMIT`). The resource's `list`
callback in `src/resources/notes.ts` has no cap — it passes every key KV
returns. If a user has hundreds of notes, `resources/list` returns them all
while `list_notes` silently truncates. From step 6 (pagination) onward, the
resource list should apply the same cap and expose a cursor.

---

## Reflection

**What I learned from this step:**
The right primitive is determined by who controls timing, not by what the feature does. `get_note` and `note://{id}` both return the same note content, but one is model-controlled (called mid-conversation when Claude decides it needs to read something) and the other is host-controlled (injected as pre-conversation context by the app or user). That framing resolved every "should this be a tool or a resource?" question. I also learned that the in-memory event bus is per handler instance — moving `createMcpHandler` to module level is not a performance detail, it determines whether `subscriptions/listen` notifications work at all across concurrent requests.

**What was hard and how I got past it:**
Two things caught me. First, `server.sendResourceListChanged()` and `handler.notify.resourcesChanged()` look like the same operation but write to completely different channels — the first sends inline on the current request's SSE response, the second publishes to the shared bus that open subscription streams read from. I had to read the SDK type declarations in `node_modules` to understand the difference. Second, the skill reference in `.claude/skills/` uses SDK v1 syntax, so `ResourceTemplate` signatures and config field names (`title` not `name` in `ResourceMetadata`) didn't match the examples. Grepping the actual `.d.ts` files was faster than guessing from the docs.

**What I will explore further on my own:**
Production behaviour with multiple Worker isolates: `wrangler dev` always uses one isolate so `subscriptions/listen` notifications work reliably in local testing. In production Cloudflare can route two requests to different isolates — the in-memory bus won't cross them. I want to test whether a subscription stream misses notifications in production before reaching step 15, where the Events extension adds a durable pub/sub mechanism to fix this properly.

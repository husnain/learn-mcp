# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.learn-mcp-step-01-husnain.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp` with no auth. It has two tools: `greet` (required `name`) and `get_time` (optional IANA `timezone`, UTC by default).

## How it is built

- `src/index.ts` creates the handler once, with `createMcpHandler(createServer, { route: "/mcp" })` from `agents/mcp/server`. Nothing about a request is stored at module level.
- `src/server.ts` is the factory. The handler calls it on every request to build a fresh `McpServer` (from `@modelcontextprotocol/server`, MCP SDK v2) and register the tools.
- `src/tools/` holds one file per tool.
- Versions: `agents` 0.34.1 with `@modelcontextprotocol/server` 2.4.0, the exact peer version `agents` asks for. Keep the two in step when upgrading.

## Run locally

```sh
npm install          # run again whenever package.json changes
npm run dev          # serves http://localhost:8787/mcp
```

Inspect it with the MCP Inspector (2.17.0):

```sh
npx @modelcontextprotocol/inspector@2.17.0
```

In the browser UI, connect a server with transport **Streamable HTTP** and URL `http://localhost:8787/mcp` (switch its toggle on). A **Tools** tab then appears in the top bar next to **Servers**. Pick a tool, fill in its arguments and click **Execute Tool**. Protocol and Network are only message logs, and the **LEGACY** badge is normal. If there's no Tools tab, the running server has no tools registered, so restart `npm run dev`.

Without the browser, use the Inspector CLI:

```sh
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ada
```

## Test

```sh
npm run typecheck    # wrangler types, then tsc for src/ and test/
npm test             # Vitest inside the Workers runtime (@cloudflare/vitest-plugin)
```

`test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each response carries its own name. If the factory returned one shared `McpServer` instead, most of those calls fail with HTTP 500, because a server can be connected to only one request at a time.

If `typecheck` fails with `TS2688: Cannot find type definition file for '@cloudflare/vitest-plugin/types'`, the test packages aren't installed yet. Run `npm install`.

## Deploy

```sh
npx wrangler login
npm run deploy
```

The URL is `https://<worker-name>.<account-subdomain>.workers.dev/mcp`. The Worker name is `learn-mcp-step-01`, and this account's workers.dev subdomain is `learn-mcp-step-01-husnain`.

Gotchas from the first deploy:

- **Error 10034** means the Cloudflare account's email isn't verified. Verify it from the Cloudflare dashboard, then deploy again.
- The first deploy asks you to pick a workers.dev subdomain for the account. That choice is part of every Worker URL on the account.

## Connect a client

Add `https://learn-mcp-step-01.learn-mcp-step-01-husnain.workers.dev/mcp` as a custom connector in claude.ai or Claude Desktop, or as a custom MCP server in ChatGPT. No auth is needed. Then ask, for example, "Use greet to say hello to Ada."

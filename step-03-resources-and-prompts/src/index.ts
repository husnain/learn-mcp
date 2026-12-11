import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { createServer } from "./server";

// Handler created once per Worker isolate so the in-memory event bus is shared
// across all concurrent requests. subscriptions/listen SSE streams subscribe to
// that bus; handler.notify.resourcesChanged() publishes to it, letting a tool
// call on one request notify an open listen stream on another.
let _env: Env | undefined;
let _notify: ServerNotifier | undefined;

const handler = createMcpHandler(
  () => createServer(_env!, _notify!),
  { route: "/mcp" },
);

// _notify is available synchronously after createMcpHandler returns, before
// any request arrives, so the factory always sees a fully-initialised notifier.
_notify = handler.notify;

export default {
  fetch(request, env, ctx) {
    _env = env;
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

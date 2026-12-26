import { readFileSync } from "fs";
import { bindings, exports, triggers, defineConfig } from "cf/config";

// Read .dev.vars for local connection strings.
// This file is git-ignored and never read by the Worker runtime — only by
// this Node.js config file and by the Miniflare test harness automatically.
function readDevVars(): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(".dev.vars", "utf8")
        .split("\n")
        .filter((l) => l.includes("=") && !l.startsWith("#"))
        .map((l) => {
          const eq = l.indexOf("=");
          return [l.slice(0, eq).trim(), l.slice(eq + 1).trim().replace(/^["']|["']$/g, "")];
        }),
    );
  } catch {
    return {};
  }
}
const devVars = readDevVars();

export default defineConfig({
  worker: {
    name: "learn-mcp-step-12",
    compatibilityDate: "2026-12-26",
    entrypoint: "src/index.ts",
    // Named export for the UserState Durable Object class.
    // storage: "sqlite" gives each instance its own embedded SQLite database.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    observability: {
      enabled: true,
    },
    env: {
      AUTH: bindings.d1({
        // TODO: replace with the ID from running in your terminal:
        //   npx cf d1 create learn-mcp-step-12-auth
        // Then apply migrations:
        //   npx cf d1 migrations apply <id> --local
        //   npx cf d1 migrations apply <id>
        id: "ea43761f-e08e-47c9-9ace-9ac44a97dfee",
      }),
      SETTINGS_CACHE: bindings.kv({
        // TODO: replace with the ID from running in your terminal:
        //   npx cf kv namespaces create learn-mcp-step-12-settings
        id: "fb02c15eb5ca47cdbe419a6743e8c759",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        // TODO: replace with the ID from running in your terminal:
        //   npx cf hyperdrive create learn-mcp-step-12 \
        //     --origin-host <your-step-12-pooler-host> \
        //     --origin-port 5432 --origin-database neondb \
        //     --origin-user stockroom_connector \
        //     --origin-scheme postgres --caching-disabled
        //   (enter your stockroom_connector password when prompted)
        id: "4c3fe90642fe4bce834bfaf900251648",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
      // Exposed as a text binding so test code can read it from env.
      // Only set in .dev.vars (never deployed) — empty string in production.
      HYPERDRIVE_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_LOCAL_URL ?? ""),

      // Enterprise Hyperdrive binding — uncomment and fill in the ID after running:
      //   npx cf hyperdrive create learn-mcp-step-12-ent1 \
      //     --origin-host <host> --origin-port 5432 \
      //     --origin-database <db> --origin-user stockroom_connector \
      //     --no-tls --caching-disabled
      // HYPERDRIVE_ENT1: bindings.hyperdrive({
      //   id: "<ID from cf hyperdrive create>",
      //   dev: { connectionString: devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? "" },
      // }),

      // Local dev URL for the enterprise database (direct connector connection string).
      HYPERDRIVE_ENT1_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? ""),

      // Workers AI binding — used by embed() in src/embed.ts.
      AI: bindings.ai(),

      // One UserState DO instance per authenticated user, named
      // "org:<orgId>:user:<userId>" by the getUserState() helper.
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-12",
        exportName: "UserState",
      }),

      // Producer binding for bulk order imports.
      // Run first: npx cf queues create --queue-name learn-mcp-step-12-order-imports
      IMPORT_QUEUE: bindings.queue({
        name: "learn-mcp-step-12-order-imports",
      }),
    },

    // Queue consumers: same Worker handles /mcp fetch and both queue consumers.
    // The queue() handler in src/index.ts routes by batch.queue name.
    triggers: [
      // Main import queue. Failed messages move to the DLQ after 3 retries.
      triggers.queue({
        name:            "learn-mcp-step-12-order-imports",
        maxBatchSize:    10,
        maxBatchTimeout: 30,
        maxRetries:      3,
        deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
      }),
      // DLQ consumer. Marks stuck rows 'failed' so imports finish rather than
      // waiting for the queue's retention period to expire and silently drop them.
      // maxRetries: 1 gives one recovery attempt if the Worker crashes mid-DLQ-ack.
      // No deadLetterQueue: we do not want a DLQ for the DLQ.
      triggers.queue({
        name:            "learn-mcp-step-12-order-imports-dlq",
        maxBatchSize:    10,
        maxBatchTimeout: 30,
        maxRetries:      1,
      }),
    ],
  },
});

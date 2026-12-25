import { readFileSync } from "fs";
import { bindings, exports, defineConfig } from "cf/config";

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
    name: "learn-mcp-step-11",
    compatibilityDate: "2026-12-23",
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
        id: "eed7d542-6144-488d-a3c1-775b30af4215",
      }),
      SETTINGS_CACHE: bindings.kv({
        id: "22bfe5673f9a40ac9ac14a679dafff7f",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        // TODO: replace with the ID from running in your terminal:
        //   npx cf hyperdrive create --name learn-mcp-step-11 \
        //     --origin-host <your-step-11-pooler-host> \
        //     --origin-port 5432 --origin-database neondb \
        //     --origin-user stockroom_connector \
        //     --origin-scheme postgres --caching-disabled
        //   (enter your stockroom_connector password when prompted)
        id: "3120e1a7dfd64783a8c96b8accdf08a0",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
      // Exposed as a text binding so test code can read it from env.
      // Only set in .dev.vars (never deployed) — empty string in production.
      HYPERDRIVE_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_LOCAL_URL ?? ""),

      // Enterprise Hyperdrive binding — uncomment and fill in the ID after running:
      //   npx cf hyperdrive create learn-mcp-step-11-ent1 \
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
        worker: "learn-mcp-step-11",
        exportName: "UserState",
      }),
    },
  },
});

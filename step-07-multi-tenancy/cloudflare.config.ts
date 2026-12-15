import { readFileSync } from "fs";
import { bindings, defineConfig } from "cf/config";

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
    name: "learn-mcp-step-07",
    compatibilityDate: "2026-12-14",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      AUTH: bindings.d1({
        id: "8e2b4291-9aec-4c33-b643-825844f055d4",
      }),
      SETTINGS_CACHE: bindings.kv({
        id: "0b0a908c31814309b25a96a964ec87bf",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: "fa6ce587909b4715b933819a07550738",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
      // Exposed as a text binding so test code can read it from env.
      // Only set in .dev.vars (never deployed) — empty string in production.
      HYPERDRIVE_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_LOCAL_URL ?? ""),

      // Enterprise Hyperdrive binding — uncomment and fill in the ID after running:
      //   npx cf hyperdrive create learn-mcp-step-07-ent1 \
      //     --origin-host <host> --origin-port 5432 \
      //     --origin-database <db> --origin-user stockroom_connector \
      //     --no-tls --caching-disabled
      // HYPERDRIVE_ENT1: bindings.hyperdrive({
      //   id: "<ID from cf hyperdrive create>",
      //   dev: { connectionString: devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? "" },
      // }),

      // Local dev URL for the enterprise database (direct connector connection string).
      HYPERDRIVE_ENT1_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? ""),
    },
  },
});

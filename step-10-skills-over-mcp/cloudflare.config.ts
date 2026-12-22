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
    name: "learn-mcp-step-10",
    compatibilityDate: "2026-12-22",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      AUTH: bindings.d1({
        id: "26f837ff-32b1-4871-bf46-0b8341c45f7f",
      }),
      SETTINGS_CACHE: bindings.kv({
        id: "f6ed2085e1d044f599bbb6a732fbb471",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        // TODO: replace with the ID from running in your terminal:
        //   npx cf hyperdrive create --name learn-mcp-step-10 \
        //     --origin-host ep-noisy-block-bdcfe30s.c-8.us-east-2.aws.neon.tech \
        //     --origin-port 5432 --origin-database neondb \
        //     --origin-user stockroom_connector \
        //     --origin-scheme postgresql --caching-disabled
        //   (enter your stockroom_connector password when prompted, or use --origin-password)
        id: "44b1dcd63a364da99933af0144afb9a2",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
      // Exposed as a text binding so test code can read it from env.
      // Only set in .dev.vars (never deployed) — empty string in production.
      HYPERDRIVE_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_LOCAL_URL ?? ""),

      // Enterprise Hyperdrive binding — uncomment and fill in the ID after running:
      //   npx cf hyperdrive create learn-mcp-step-10-ent1 \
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
    },
  },
});

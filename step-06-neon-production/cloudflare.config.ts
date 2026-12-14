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
    name: "learn-mcp-step-06",
    compatibilityDate: "2026-12-08",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      AUTH: bindings.d1({
        id: "024452fc-767a-4132-92b9-0ae1d78e92a8",
      }),
      // Replace YOUR_HYPERDRIVE_ID with the ID printed by:
      //   npx cf hyperdrive create --body "$(cat hyperdrive.json)"
      // Fill in hyperdrive.json (host, password) in your editor first, then run
      // that command in your own terminal and paste the returned ID here.
      HYPERDRIVE: bindings.hyperdrive({
        id: "9c8089c9ec8d4c319de05c3183891bde",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
    },
  },
});

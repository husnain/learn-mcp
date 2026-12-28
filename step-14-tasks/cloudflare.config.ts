import { readFileSync } from "fs";
import { bindings, exports, triggers, defineConfig } from "cf/config";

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
    name: "learn-mcp-step-14",
    compatibilityDate: "2026-12-28",
    entrypoint: "src/index.ts",
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    observability: {
      enabled: true,
    },
    env: {
      AUTH: bindings.d1({
        id: "8d162165-d1e4-4754-be41-81aa29ab561b",
      }),
      SETTINGS_CACHE: bindings.kv({
        id: "fb234eec1b2a464d865edb259b75e4f1",
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: "442ed4e0e6c84e1fbe61ccd7c9af94ae",
        dev: { connectionString: devVars.HYPERDRIVE_LOCAL_URL ?? "" },
      }),
      HYPERDRIVE_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_LOCAL_URL ?? ""),

      // Enterprise Hyperdrive — uncomment after running:
      //   npx wrangler hyperdrive create learn-mcp-step-14-ent1 --connection-string "..." --caching-disabled
      // HYPERDRIVE_ENT1: bindings.hyperdrive({
      //   id: "<ID>",
      //   dev: { connectionString: devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? "" },
      // }),
      HYPERDRIVE_ENT1_LOCAL_URL: bindings.text(devVars.HYPERDRIVE_ENT1_LOCAL_URL ?? ""),

      AI: bindings.ai(),

      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-14",
        exportName: "UserState",
      }),

      IMPORT_QUEUE: bindings.queue({
        name: "learn-mcp-step-14-order-imports",
      }),

      SALES_REPORT_WORKFLOW: bindings.workflow({
        name:       "learn-mcp-step-14-sales-report",
        worker:     "learn-mcp-step-14",
        exportName: "SalesReportWorkflow",
      }),

      GENERATE_SALES_REPORT_WORKFLOW: bindings.workflow({
        name:       "learn-mcp-step-14-generate-sales-report",
        worker:     "learn-mcp-step-14",
        exportName: "GenerateSalesReportWorkflow",
      }),
    },

    triggers: [
      triggers.queue({
        name:            "learn-mcp-step-14-order-imports",
        maxBatchSize:    10,
        maxBatchTimeout: 30,
        maxRetries:      3,
        deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
      }),
      triggers.queue({
        name:            "learn-mcp-step-14-order-imports-dlq",
        maxBatchSize:    10,
        maxBatchTimeout: 30,
        maxRetries:      1,
      }),
    ],
  },
});

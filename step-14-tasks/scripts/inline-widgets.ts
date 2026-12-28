/**
 * Builds each widget into a self-contained HTML file by inlining the
 * @modelcontextprotocol/ext-apps browser bundle into the template.
 *
 * The widget JS is written directly in the template (vanilla JS, no compile step).
 * The only substitution is replacing /*__EXT_APPS_BUNDLE__* / with the rewritten bundle.
 *
 * Output: src/widgets-dist/<name>.html
 * Run:    npm run build:widgets  (tsx scripts/inline-widgets.ts)
 */

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// 1. Build globalThis.ExtApps from the ext-apps browser bundle
// ---------------------------------------------------------------------------

const bundlePath = require.resolve("@modelcontextprotocol/ext-apps/app-with-deps");
const rawBundle  = readFileSync(bundlePath, "utf8");

// Transform "export{A as App, B as Foo, ...}" → "globalThis.ExtApps={App:A, Foo:B, ...}"
// The bundle is an ESM module; rewriting the last export statement makes it a plain
// script that sets up the global before the widget code runs.
const extAppsBundle = rawBundle.replace(
  /export\{([^}]+)\};?\s*$/,
  (_match, body: string) =>
    "globalThis.ExtApps={" +
    body
      .split(",")
      .map((p) => {
        const parts = p.trim().split(" as ");
        const local    = parts[0].trim();
        const exported = parts[1]?.trim() ?? local;
        return `${exported}:${local}`;
      })
      .join(",") +
    "};",
);

// ---------------------------------------------------------------------------
// 2. Inject bundle into each HTML template
// ---------------------------------------------------------------------------

const widgets = ["orders-table", "sales-chart", "order-form", "task-status"];
const outDir  = join(root, "src", "widgets-dist");
mkdirSync(outDir, { recursive: true });

for (const name of widgets) {
  const templatePath = join(root, "src", "widgets", "templates", `${name}.html`);
  const template     = readFileSync(templatePath, "utf8");

  // Use () => replacement so $ sequences in the minified bundle are not interpreted.
  const html = template.replace("/*__EXT_APPS_BUNDLE__*/", () => extAppsBundle);

  const outPath = join(outDir, `${name}.html`);
  writeFileSync(outPath, html, "utf8");
  console.log(`  ✓ ${name}.html  (${Math.round(html.length / 1024)} KB)`);
}

console.log("Widgets built.");

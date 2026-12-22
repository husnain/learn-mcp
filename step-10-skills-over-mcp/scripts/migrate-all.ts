/**
 * Applies db/migrations/*.sql to every tenant database listed in
 * scripts/tenants.json. Databases whose env var is unset are skipped.
 *
 * Usage:
 *   npm run db:migrate:all          # reads DATABASE_URL* from .dev.vars
 *   DATABASE_URL=<url> DATABASE_URL_ENT1=<url> npm run db:migrate:all
 *
 * tenants.json maps a human label (e.g. "shared", "ent1") to the env var
 * that holds the OWNER role connection string for that database.
 * Add a new enterprise database by:
 *   1. Creating a Neon branch for it.
 *   2. Adding its DATABASE_URL_ENT<n> to .dev.vars.
 *   3. Adding "ent<n>": "DATABASE_URL_ENT<n>" to tenants.json.
 *   4. Running this script.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { migrate } from "./migrate.ts";

// .dev.vars loading is handled by migrate.ts at import time.
// All env vars from .dev.vars are available here as process.env.

// Read the tenants map: label → DATABASE_URL env var name.
const tenantsFile = join(import.meta.dirname, "tenants.json");
const tenants: Record<string, string> = JSON.parse(
  readFileSync(tenantsFile, "utf8"),
);

let ran = 0;
for (const [label, envVar] of Object.entries(tenants)) {
  const url = process.env[envVar];
  if (!url) {
    console.log(`skip:    ${label} (${envVar} not set)`);
    continue;
  }
  console.log(`\n=== Migrating ${label} (${envVar}) ===`);
  await migrate(url);
  ran++;
}

if (ran === 0) {
  console.error(
    "\nNo tenant database URLs found. " +
      "Set DATABASE_URL (and DATABASE_URL_ENT1 etc.) in .dev.vars.",
  );
  process.exit(1);
}

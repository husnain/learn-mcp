/**
 * Business database migration runner.
 *
 * Applies SQL files from db/migrations/*.sql in filename order.
 * Each file is applied exactly once; applied names are recorded in a
 * _migrations table so the runner is idempotent and safe to re-run.
 *
 * Usage:
 *   npm run db:migrate                    # reads DATABASE_URL from .dev.vars
 *   DATABASE_URL=<url> npm run db:migrate  # explicit env var takes priority
 *   npm run db:migrate -- <url>           # connection string as argument
 */

import { Pool } from "pg";
import { readdir, readFile } from "fs/promises";
import { readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";

// If DATABASE_URL is not already in the environment, try to load it from
// .dev.vars so that "npm run db:migrate" works without any extra setup.
// .dev.vars uses the same KEY=VALUE format as a .env file; lines that start
// with # are comments. Values already set in the environment win.
if (!process.env["DATABASE_URL"]) {
  try {
    for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
      if (line.startsWith("#") || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (key && !process.env[key]) process.env[key] = val;
    }
  } catch {
    // .dev.vars absent — DATABASE_URL must come from the environment or argv
  }
}

const MIGRATIONS_DIR = join(import.meta.dirname, "../db/migrations");

export async function migrate(url: string): Promise<void> {
  const pool = new Pool({ connectionString: url });
  try {
    // Create the tracking table if this is the first run.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name       TEXT        PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const { rows } = await pool.query<{ name: string }>(
      "SELECT name FROM _migrations ORDER BY name",
    );
    const applied = new Set(rows.map((r) => r.name));

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip:    ${file}`);
        continue;
      }

      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");

      await pool.query("BEGIN");
      try {
        await pool.query(sql);
        await pool.query("INSERT INTO _migrations(name) VALUES($1)", [file]);
        await pool.query("COMMIT");
        console.log(`applied: ${file}`);
      } catch (err) {
        await pool.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    console.log("done.");
  } finally {
    await pool.end();
  }
}

// Only run when this file is the CLI entry point (tsx scripts/migrate.ts),
// not when imported as a module by migrate-all.ts or tests.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env["DATABASE_URL"] ?? process.argv[2];
  if (!url) {
    console.error("Error: DATABASE_URL env var or connection string argument required.");
    process.exit(1);
  }
  migrate(url).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

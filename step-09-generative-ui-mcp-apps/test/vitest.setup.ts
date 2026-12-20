import sql from "../migrations/0001_initial.sql?raw";
import sql2 from "../migrations/0002_tenants.sql?raw";
import sql3 from "../migrations/0003_sso_provider.sql?raw";
import { env } from "cloudflare:test";
import { beforeAll } from "vitest";
import { Pool } from "pg";

/** Splits a SQL file into individual statements, stripping -- comment lines. */
function splitSql(text: string): string[] {
  const stripped = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  return stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Apply D1 auth migrations to the Miniflare test database.
beforeAll(async () => {
  for (const stmt of splitSql(sql)) {
    await env.AUTH.prepare(stmt).run();
  }
  for (const stmt of splitSql(sql2)) {
    await env.AUTH.prepare(stmt).run();
  }
  for (const stmt of splitSql(sql3)) {
    await env.AUTH.prepare(stmt).run();
  }
});

// Apply business database migrations to the test database.
// DATABASE_URL must be set in .dev.vars (pointing to your Neon dev branch
// or a local Postgres) before running tests.
// The migrate() function is idempotent: safe to call on every test run.
beforeAll(async () => {
  const dbUrl = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
  if (!dbUrl) {
    // Skip silently when DATABASE_URL is absent — the sales tool tests will
    // fail on their own with a clear "Could not …" error from the tool.
    return;
  }

  const pool = new Pool({ connectionString: dbUrl });
  try {
    // Create the tracking table.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name       TEXT        PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Import and run migrations inline so the setup has no filesystem
    // dependency on scripts/ (the Worker runtime cannot access the filesystem).
    const { readdir, readFile } = await import("fs/promises");
    const { join } = await import("path");
    const dir = join(import.meta.dirname, "../db/migrations");

    const { rows } = await pool.query<{ name: string }>(
      "SELECT name FROM _migrations ORDER BY name",
    );
    const applied = new Set(rows.map((r) => r.name));

    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      const content = await readFile(join(dir, file), "utf8");
      await pool.query("BEGIN");
      try {
        await pool.query(content);
        await pool.query("INSERT INTO _migrations(name) VALUES($1)", [file]);
        await pool.query("COMMIT");
      } catch (err) {
        await pool.query("ROLLBACK");
        throw new Error(
          `Migration ${file} failed in test setup: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    await pool.end();
  }
});

// Apply D1 migrations to the Miniflare test database before every test run.
import sql from "../migrations/0001_initial.sql?raw";
import { env } from "cloudflare:test";
import { beforeAll } from "vitest";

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

beforeAll(async () => {
  for (const stmt of splitSql(sql)) {
    await env.AUTH.prepare(stmt).run();
  }
});

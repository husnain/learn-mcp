// scripts/embed.ts — load company sales policies and product descriptions into Neon.
// Run with: npm run embed
//
// Reads   .dev.vars for DATABASE_URL, WORKERS_AI_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
//         policies/companies.json for { "company-slug": "org-id" }
//         policies/<company-slug>/{discounts,returns,credit_terms}.md
//
// WORKERS_AI_API_TOKEN is a separate token so "cf" does not pick it up for deploys
// (cf reads CLOUDFLARE_API_TOKEN from the environment or a .env file).
// Generate a token at https://dash.cloudflare.com/profile/api-tokens with the
// "Workers AI: Run" permission scoped to your account.

import { existsSync, readdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Pool } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// ── .dev.vars ─────────────────────────────────────────────────────────────────

function readDevVars(): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(join(ROOT, ".dev.vars"), "utf8")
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
const vars = readDevVars();

function requireVar(name: string): string {
  const val = process.env[name] ?? vars[name];
  if (!val) throw new Error(`Missing required variable: ${name}. Set it in .dev.vars.`);
  return val;
}

const DATABASE_URL          = requireVar("DATABASE_URL");
const WORKERS_AI_API_TOKEN  = requireVar("WORKERS_AI_API_TOKEN");
const CLOUDFLARE_ACCOUNT_ID = requireVar("CLOUDFLARE_ACCOUNT_ID");

// ── companies.json ────────────────────────────────────────────────────────────

const companiesPath = join(ROOT, "policies", "companies.json");
if (!existsSync(companiesPath)) {
  console.error("\n  Missing: policies/companies.json");
  console.error("  Copy policies/companies.example.json, fill in your org IDs, and save it as companies.json.\n");
  process.exit(1);
}
const companies = JSON.parse(readFileSync(companiesPath, "utf8")) as Record<string, string>;

// ── Workers AI REST API ───────────────────────────────────────────────────────

// Why use the same model for passages AND questions:
//   An embedding is a point in a 1,024-dimensional space. The model defines
//   where each piece of text lands. Cosine distance (<=>)  measures the angle
//   between two points — meaningful only when both points live in the SAME
//   space (the same model, the same version). Using a different model for the
//   query than for the passages puts them in different spaces: the distances
//   become meaningless noise, as if comparing a GPS coordinate to a grid
//   reference as though they were the same unit. At query time (in the Worker)
//   embed() calls @cf/baai/bge-m3 too, so the spaces always match.

const AI_URL = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-m3`;

async function embedViaApi(text: string): Promise<number[]> {
  const res = await fetch(AI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WORKERS_AI_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: [text] }),
  });
  if (!res.ok) throw new Error(`Workers AI error ${res.status}: ${await res.text()}`);
  const json = await res.json() as {
    result: { data: number[][] };
    success: boolean;
    errors: unknown[];
  };
  if (!json.success) throw new Error(`Workers AI returned success=false: ${JSON.stringify(json.errors)}`);
  const vec = json.result.data[0];
  if (vec.length !== 1024) throw new Error(`Expected 1024 dims, got ${vec.length}`);
  return vec;
}

/** Format a number[] as the Postgres vector literal '[v1,v2,...]' for $1::vector. */
function vecLit(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

// ── split policy file into {line, content} passages ──────────────────────────

function splitPassages(text: string): Array<{ line: number; content: string }> {
  const out: Array<{ line: number; content: string }> = [];
  for (const raw of text.split("\n")) {
    const m = raw.match(/^(\d+)\.\s+(.+)/);
    if (m) out.push({ line: parseInt(m[1], 10), content: m[2].trim() });
  }
  return out;
}

const DOC_TITLES: Record<string, string> = {
  discounts:    "Discount Policy",
  returns:      "Returns Policy",
  credit_terms: "Credit Terms",
};

// ── connect ───────────────────────────────────────────────────────────────────

const pool = new Pool({ connectionString: DATABASE_URL });

// ── load policies ─────────────────────────────────────────────────────────────

for (const [slug, orgId] of Object.entries(companies)) {
  const companyDir = join(ROOT, "policies", slug);
  if (!existsSync(companyDir)) {
    console.warn(`  Skipping ${slug}: no directory at policies/${slug}`);
    continue;
  }
  const files = readdirSync(companyDir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) {
    console.warn(`  Skipping ${slug}: no .md files in policies/${slug}`);
    continue;
  }

  console.log(`\n${"─".repeat(60)}`);
  console.log(`Company: ${slug}  (org_id: ${orgId})`);

  for (const file of files) {
    const documentId = file.replace(".md", "");
    const title      = DOC_TITLES[documentId] ?? documentId.replace(/[_-]/g, " ");
    const content    = readFileSync(join(companyDir, file), "utf8");
    const passages   = splitPassages(content);

    if (passages.length === 0) {
      console.warn(`  ${file}: no numbered rules — skipping`);
      continue;
    }
    console.log(`\n  ${documentId} (${passages.length} passages)`);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Set the tenant GUC so the FORCE ROW LEVEL SECURITY policy allows writes.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      await client.query(
        `INSERT INTO policy_documents (org_id, document_id, title)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title`,
        [orgId, documentId, title],
      );

      // Delete existing passages so a re-run is idempotent.
      await client.query(
        "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
        [orgId, documentId],
      );

      for (const { line, content: text } of passages) {
        process.stdout.write(`    line ${line}: ${text.slice(0, 50)}…`);
        const vec = await embedViaApi(text);
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, documentId, line, text, vecLit(vec)],
        );
        console.log(" ✓");
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

// ── embed product descriptions ────────────────────────────────────────────────
// Product descriptions are the same catalogue text for every company, so we
// embed each unique description once and update all companies in one transaction
// using SET LOCAL row_security = off (neondb_owner is the table owner).

console.log(`\n${"─".repeat(60)}`);
console.log("Embedding product descriptions (all companies)…");

{
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL row_security = off");

    const { rows } = await client.query<{ sku: string; description: string }>(
      `SELECT DISTINCT ON (sku) sku, description
       FROM products
       WHERE description IS NOT NULL AND description_embedding IS NULL`,
    );

    if (rows.length === 0) {
      console.log("  All product descriptions already embedded.");
    }

    for (const { sku, description } of rows) {
      process.stdout.write(`  ${sku}…`);
      const vec = await embedViaApi(description);
      await client.query(
        `UPDATE products
         SET description_embedding = $1::vector
         WHERE sku = $2 AND description_embedding IS NULL`,
        [vecLit(vec), sku],
      );
      console.log(" ✓");
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

await pool.end();
console.log("\nEmbed complete.\n");

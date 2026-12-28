// scripts/eval-retrieval.ts
// Reports retrieval quality against the question set in evals/retrieval.json.
// Run with: npm run eval:retrieval
//
// Reads .dev.vars for DATABASE_URL, WORKERS_AI_API_TOKEN, CLOUDFLARE_ACCOUNT_ID.
// Reads policies/companies.json for org IDs.
// Exits non-zero if found-in-top-3 < 10/10 or correct-abstains < 2/2.
//
// Set TEST_EMBEDDER=test-lexicon-v1 to skip the AI API and use the lexicon
// embedder instead (useful for checking the eval logic without spending quota).

import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Pool } from "pg";
import { lexiconEmbed } from "../src/embed.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const TOP_K = 3;
const THRESHOLD = 0.3; // keep in sync with SIMILARITY_THRESHOLD in src/tools/search.ts

// ── load config ───────────────────────────────────────────────────────────────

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
function getVar(name: string): string | undefined {
  return process.env[name] ?? vars[name];
}
function requireVar(name: string): string {
  const v = getVar(name);
  if (!v) throw new Error(`Missing: ${name}. Set it in .dev.vars.`);
  return v;
}

const DATABASE_URL = requireVar("DATABASE_URL");

const USE_TEST_EMBEDDER = process.env["TEST_EMBEDDER"] === "test-lexicon-v1";
const AI_URL = USE_TEST_EMBEDDER
  ? null
  : `https://api.cloudflare.com/client/v4/accounts/${requireVar("CLOUDFLARE_ACCOUNT_ID")}/ai/run/@cf/baai/bge-m3`;
const AI_TOKEN = USE_TEST_EMBEDDER ? null : requireVar("WORKERS_AI_API_TOKEN");

const companiesPath = join(ROOT, "policies", "companies.json");
if (!existsSync(companiesPath)) {
  console.error("Missing policies/companies.json. Copy companies.example.json and fill in org IDs.");
  process.exit(1);
}
const companies = JSON.parse(readFileSync(companiesPath, "utf8")) as Record<string, string>;

type Question = {
  type: "policy" | "product";
  company?: string;
  query: string;
  expected:
    | { document_id: string; line: number }
    | { abstain: true }
    | { sku: string };
};

const questions = JSON.parse(
  readFileSync(join(ROOT, "evals", "retrieval.json"), "utf8"),
) as Question[];

// ── embed ─────────────────────────────────────────────────────────────────────

async function embedQuery(text: string): Promise<number[]> {
  if (USE_TEST_EMBEDDER) return lexiconEmbed(text);
  const res = await fetch(AI_URL!, {
    method: "POST",
    headers: { Authorization: `Bearer ${AI_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: [text] }),
  });
  if (!res.ok) throw new Error(`Workers AI ${res.status}: ${await res.text()}`);
  const json = await res.json() as { result: { data: number[][] }; success: boolean };
  if (!json.success) throw new Error("Workers AI returned success=false");
  const vec = json.result.data[0];
  if (vec.length !== 1024) throw new Error(`Expected 1024 dims, got ${vec.length}`);
  return vec;
}

function vecLit(v: number[]): string {
  return `[${v.join(",")}]`;
}

// ── run eval ──────────────────────────────────────────────────────────────────

const pool = new Pool({ connectionString: DATABASE_URL });

type PolicyResult = {
  found: boolean;
  abstainedCorrectly: boolean;
  topSimilarity: number | null;
  rank: number | null;
};

async function evalPolicy(q: Question & { type: "policy" }): Promise<PolicyResult> {
  const orgId = companies[q.company!];
  if (!orgId) throw new Error(`No org ID for company "${q.company}" in companies.json`);

  const qVec = await embedQuery(q.query);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const { rows } = await client.query<{
      document_id: string;
      line: number;
      similarity: number;
    }>(
      `SELECT p.document_id, p.line,
              1 - (p.embedding <=> $1::vector) AS similarity
       FROM   policy_passages p
       WHERE  p.embedding IS NOT NULL
       ORDER  BY p.embedding <=> $1::vector
       LIMIT  $2`,
      [vecLit(qVec), TOP_K],
    );

    await client.query("COMMIT");

    const hits = rows.filter((r) => r.similarity >= THRESHOLD);

    if ("abstain" in q.expected) {
      return {
        found: false,
        abstainedCorrectly: hits.length === 0,
        topSimilarity: rows[0]?.similarity ?? null,
        rank: null,
      };
    }

    const { document_id, line } = q.expected as { document_id: string; line: number };
    const rank = hits.findIndex((r) => r.document_id === document_id && r.line === line);
    return {
      found: rank !== -1,
      abstainedCorrectly: false,
      topSimilarity: rows[0]?.similarity ?? null,
      rank: rank === -1 ? null : rank + 1,
    };
  } finally {
    client.release();
  }
}

type ProductResult = {
  semanticFound: boolean;
  keywordFound: boolean;
  hybridFound: boolean;
  semanticSimilarity: number | null;
};

async function evalProduct(q: Question & { type: "product" }): Promise<ProductResult> {
  const sku = (q.expected as { sku: string }).sku;

  // Use the first company's org ID to query products (all companies share same catalogue).
  const orgId = Object.values(companies)[0];
  if (!orgId) throw new Error("No companies in companies.json");

  const qVec = await embedQuery(q.query);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    // Semantic-only
    const { rows: semRows } = await client.query<{ sku: string; similarity: number }>(
      `SELECT sku, 1 - (description_embedding <=> $1::vector) AS similarity
       FROM   products
       WHERE  description_embedding IS NOT NULL
       ORDER  BY description_embedding <=> $1::vector
       LIMIT  $2`,
      [vecLit(qVec), TOP_K],
    );

    // Keyword-only
    const { rows: kwRows } = await client.query<{ sku: string }>(
      `SELECT sku FROM products
       WHERE  lower(sku)  ILIKE '%' || lower($1) || '%'
           OR lower(name) ILIKE '%' || lower($1) || '%'
       LIMIT  $2`,
      [q.query, TOP_K],
    );

    // Hybrid: GREATEST(semantic, keyword boost)
    const { rows: hybRows } = await client.query<{ sku: string; similarity: number }>(
      `SELECT sku,
              GREATEST(
                1 - (description_embedding <=> $1::vector),
                CASE
                  WHEN lower(sku) = lower($2) THEN 0.95
                  WHEN lower(sku)  ILIKE '%' || lower($2) || '%'
                    OR lower(name) ILIKE '%' || lower($2) || '%' THEN 0.75
                  ELSE 0.0
                END
              ) AS similarity
       FROM   products
       WHERE  description_embedding IS NOT NULL
       ORDER  BY similarity DESC
       LIMIT  $3`,
      [vecLit(qVec), q.query, TOP_K],
    );

    await client.query("COMMIT");

    const semHits = semRows.filter((r) => r.similarity >= THRESHOLD);
    return {
      semanticFound: semHits.some((r) => r.sku === sku),
      keywordFound: kwRows.some((r) => r.sku === sku),
      hybridFound: hybRows.filter((r) => r.similarity >= THRESHOLD).some((r) => r.sku === sku),
      semanticSimilarity: semRows[0]?.similarity ?? null,
    };
  } finally {
    client.release();
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

const policyQs = questions.filter((q): q is Question & { type: "policy" } => q.type === "policy");
const productQs = questions.filter((q): q is Question & { type: "product" } => q.type === "product");

const answerable = policyQs.filter((q) => !("abstain" in q.expected));
const abstains = policyQs.filter((q) => "abstain" in q.expected);

console.log(`\nRetrieval eval  threshold=${THRESHOLD}  top_k=${TOP_K}  embedder=${USE_TEST_EMBEDDER ? "test-lexicon-v1" : "bge-m3"}\n`);

let foundCount = 0;
let abstainCount = 0;

console.log("── Policy: answerable questions ─────────────────────────────────────");
for (const q of answerable) {
  const r = await evalPolicy(q);
  const mark = r.found ? "✓" : "✗";
  const sim = r.topSimilarity != null ? r.topSimilarity.toFixed(3) : "n/a";
  const rankStr = r.rank != null ? `rank ${r.rank}` : "not found";
  console.log(`  ${mark}  [${q.company}] ${q.query.slice(0, 60)}`);
  console.log(`       top-sim=${sim}  ${rankStr}`);
  if (r.found) foundCount++;
}

console.log("\n── Policy: abstain questions ────────────────────────────────────────");
for (const q of abstains) {
  const r = await evalPolicy(q);
  const mark = r.abstainedCorrectly ? "✓" : "✗";
  const sim = r.topSimilarity != null ? r.topSimilarity.toFixed(3) : "n/a";
  console.log(`  ${mark}  [${q.company}] ${q.query.slice(0, 60)}`);
  console.log(`       top-sim=${sim}  ${r.abstainedCorrectly ? "correctly abstained" : "FALSE POSITIVE"}`);
  if (r.abstainedCorrectly) abstainCount++;
}

console.log("\n── Product: semantic vs keyword vs hybrid ────────────────────────────");
let semanticProductFound = 0;
let hybridProductFound = 0;
for (const q of productQs) {
  const r = await evalProduct(q);
  const semMark = r.semanticFound ? "✓" : "✗";
  const kwMark = r.keywordFound ? "✓" : "✗";
  const hybMark = r.hybridFound ? "✓" : "✗";
  const sim = r.semanticSimilarity != null ? r.semanticSimilarity.toFixed(3) : "n/a";
  console.log(`  sem=${semMark}  kw=${kwMark}  hyb=${hybMark}  sim=${sim}  "${q.query}"`);
  if (r.semanticFound) semanticProductFound++;
  if (r.hybridFound) hybridProductFound++;
}

console.log(`\n${"─".repeat(60)}`);
console.log(`Policy:  found-in-top-3  ${foundCount}/${answerable.length}`);
console.log(`Policy:  correct-abstain ${abstainCount}/${abstains.length}`);
console.log(`Product: semantic        ${semanticProductFound}/${productQs.length}`);
console.log(`Product: hybrid          ${hybridProductFound}/${productQs.length}`);

const pass =
  foundCount >= answerable.length &&
  abstainCount >= abstains.length;

console.log(`\nResult: ${pass ? "PASS" : "FAIL"}\n`);

await pool.end();
process.exit(pass ? 0 : 1);

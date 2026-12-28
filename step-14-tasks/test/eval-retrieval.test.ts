// CI retrieval eval: runs with the lexicon test embedder (TEST_EMBEDDER=test-lexicon-v1
// set by vitest.config.ts) against the real Neon dev branch. Seeds policy passages
// in beforeAll using fixed test org IDs, then checks found-in-top-3 and correct abstains.
//
// Requires HYPERDRIVE_LOCAL_URL in .dev.vars. Skipped when it is absent.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { Pool } from "pg";
import { lexiconEmbed } from "../src/embed";

const TOP_K = 3;
const THRESHOLD = 0.3; // must match SIMILARITY_THRESHOLD in src/tools/search.ts

// Fixed test org IDs — only used in the test database, never in D1 or production.
const TEST_ORGS: Record<string, string> = {
  brightline:    "test-org-brightline",
  "cedar-ridge": "test-org-cedar-ridge",
};

// Policy passages inline — matches the content in policies/<company>/*.md exactly.
// Keeping them here avoids a filesystem dependency on the Worker runtime.
const PASSAGES: Record<string, Record<string, Array<{ line: number; content: string }>>> = {
  brightline: {
    discounts: [
      { line: 1, content: "Discounts above 10% require written approval from a manager before they are applied." },
      { line: 2, content: "New customers may not receive a discount greater than 5% on their first three orders." },
      { line: 3, content: "Discounts may not be combined with promotional pricing or clearance items." },
    ],
    returns: [
      { line: 1, content: "Customers may return any item within 30 days of the delivery date for a full refund." },
      { line: 2, content: "Opened or used items are not eligible for return unless they are confirmed defective." },
      { line: 3, content: "Items returned after 30 days may be accepted at the manager's discretion for store credit only." },
    ],
    credit_terms: [
      { line: 1, content: "Approved accounts receive net-30 payment terms from the invoice date." },
      { line: 2, content: "New accounts must complete two on-time payments before credit terms are granted." },
      { line: 3, content: "Accounts overdue by more than 15 days are placed on hold until the balance is cleared." },
    ],
  },
  "cedar-ridge": {
    discounts: [
      { line: 1, content: "Discounts above 7% require written approval from a manager before they are applied." },
      { line: 2, content: "New customers may not receive a discount greater than 3% on their first three orders." },
      { line: 3, content: "Discounts may not be combined with promotional pricing or clearance items." },
    ],
    returns: [
      { line: 1, content: "Customers may return any item within 14 days of the delivery date for a full refund." },
      { line: 2, content: "Opened or used items are not eligible for return under any circumstances." },
      { line: 3, content: "All returned items must be in their original packaging to qualify for a refund." },
    ],
    credit_terms: [
      { line: 1, content: "Approved accounts receive net-30 payment terms from the invoice date." },
      { line: 2, content: "New accounts must complete three on-time payments before credit terms are granted." },
      { line: 3, content: "Accounts overdue by more than 10 days are placed on hold until the balance is cleared." },
    ],
  },
};

function vecLit(v: number[]): string {
  return `[${v.join(",")}]`;
}

function connectorUrl(): string | undefined {
  return (env as Env).HYPERDRIVE_LOCAL_URL || undefined;
}

const SKIP = !connectorUrl();

describe.skipIf(SKIP)("retrieval eval (test embedder)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: connectorUrl()! });

    // Seed policy passages for both test companies using the lexicon embedder.
    for (const [slug, orgId] of Object.entries(TEST_ORGS)) {
      for (const [documentId, passages] of Object.entries(PASSAGES[slug])) {
        const title = documentId === "discounts"    ? "Discount Policy"
                    : documentId === "returns"      ? "Returns Policy"
                    :                                  "Credit Terms";

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

          await client.query(
            `INSERT INTO policy_documents (org_id, document_id, title)
             VALUES ($1, $2, $3)
             ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title`,
            [orgId, documentId, title],
          );

          await client.query(
            "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
            [orgId, documentId],
          );

          for (const { line, content } of passages) {
            const vec = lexiconEmbed(content);
            await client.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
               VALUES ($1, $2, $3, $4, $5::vector)`,
              [orgId, documentId, line, content, vecLit(vec)],
            );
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
  });

  afterAll(async () => {
    // Remove seeded data so repeated test runs start clean.
    for (const [, orgId] of Object.entries(TEST_ORGS)) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        await client.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    }
    await pool.end();
  });

  async function search(
    orgId: string,
    query: string,
  ): Promise<Array<{ document_id: string; line: number; similarity: number }>> {
    const qVec = lexiconEmbed(query);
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
      return rows;
    } finally {
      client.release();
    }
  }

  // ── answerable questions ──────────────────────────────────────────────────

  const ANSWERABLE: Array<{
    company: string;
    query: string;
    document_id: string;
    line: number;
  }> = [
    { company: "brightline",  query: "Do I need manager approval to offer a 12% discount?",                               document_id: "discounts",    line: 1 },
    { company: "brightline",  query: "What is the maximum discount a brand-new customer can receive?",                     document_id: "discounts",    line: 2 },
    { company: "brightline",  query: "Can I apply a clearance discount on top of a promotional price?",                   document_id: "discounts",    line: 3 },
    { company: "brightline",  query: "A customer received their order 25 days ago and wants to return it. Are they within the return window?", document_id: "returns",      line: 1 },
    { company: "brightline",  query: "How many on-time payments must a new account make before getting credit terms?",    document_id: "credit_terms", line: 2 },
    { company: "cedar-ridge", query: "Does giving a 9% discount require written manager approval?",                       document_id: "discounts",    line: 1 },
    { company: "cedar-ridge", query: "What is the discount limit for a first-time buyer?",                                document_id: "discounts",    line: 2 },
    { company: "cedar-ridge", query: "Can a customer return a product that has already been opened?",                     document_id: "returns",      line: 2 },
    { company: "cedar-ridge", query: "A customer received their delivery 10 days ago. Can they still get a full refund?", document_id: "returns",      line: 1 },
    { company: "cedar-ridge", query: "After how many days overdue does an account get placed on hold?",                   document_id: "credit_terms", line: 3 },
  ];

  for (const q of ANSWERABLE) {
    it(`[${q.company}] ${q.query.slice(0, 60)}`, async () => {
      const orgId = TEST_ORGS[q.company];
      const rows = await search(orgId, q.query);
      const hits = rows.filter((r) => r.similarity >= THRESHOLD);
      const found = hits.some((r) => r.document_id === q.document_id && r.line === q.line);
      expect(found, `Expected ${q.document_id}:${q.line} in top ${TOP_K} results (got ${JSON.stringify(hits)})`).toBe(true);
    });
  }

  // ── abstain questions ─────────────────────────────────────────────────────

  const ABSTAINS = [
    { company: "brightline",  query: "What is our policy on warranty replacements for defective tools?" },
    { company: "cedar-ridge", query: "Do we have an international shipping surcharge policy?" },
  ];

  for (const q of ABSTAINS) {
    it(`[${q.company}] abstain: ${q.query.slice(0, 50)}`, async () => {
      const orgId = TEST_ORGS[q.company];
      const rows = await search(orgId, q.query);
      const hits = rows.filter((r) => r.similarity >= THRESHOLD);
      expect(hits.length, `Expected 0 hits above threshold (got ${hits.length})`).toBe(0);
    });
  }

  // ── cross-tenant isolation ────────────────────────────────────────────────

  it("does not return cedar-ridge passages when querying as brightline", async () => {
    const brightlineId = TEST_ORGS["brightline"];
    // Cedar Ridge has a 7% threshold; Brightline has 10%.
    // The cedar-ridge passage should not appear in a brightline search.
    const rows = await search(brightlineId, "discount approval threshold");
    const cedarPassage = "Discounts above 7% require written approval from a manager before they are applied.";
    expect(rows.map((r) => r.document_id)).not.toContain(cedarPassage);
  });
});

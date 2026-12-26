import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Pool } from "pg";
import { embed } from "../embed";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";

// Minimum cosine similarity to return a result. Below this threshold the tool
// abstains rather than returning a passage that is not genuinely related.
const SIMILARITY_THRESHOLD = 0.3;

// ── Output schemas ────────────────────────────────────────────────────────────

const PassageSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  line: z.number().int(),
  content: z.string(),
  similarity: z.number(),
});

const SearchPolicyOutputSchema = z.object({
  abstained: z.boolean(),
  passages: z.array(PassageSchema),
});

const ProductHitSchema = z.object({
  name: z.string(),
  sku: z.string(),
  unit_price: z.string(),
  similarity: z.number(),
});

const FindProductsOutputSchema = z.object({
  products: z.array(ProductHitSchema),
});

const AddPolicyOutputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  passage_count: z.number().int(),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

export function registerSearchTools(
  server: McpServer,
  pool: Pool,
  ai: Ai,
  ctx: TenantCtx,
): void {
  const { orgId } = ctx;

  // ── search_sales_policy ───────────────────────────────────────────────────

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search this company's sales policies (discounts, returns, credit terms) by meaning. " +
        "Returns the most relevant policy rules with their source document and line number so the answer can be verified. " +
        "If no rule is close enough to the question, abstained is true — tell the user the policies don't cover it and to ask their manager.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("The question to answer from the company's policies"),
        limit: z.number().int().min(1).max(5).default(3).describe("Maximum number of passages to return"),
      }),
      outputSchema: SearchPolicyOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit = 3 }) => {
      let qVec: number[];
      try {
        qVec = await embed(ai, query);
      } catch (err) {
        return toolError(`Could not embed query: ${err instanceof Error ? err.message : String(err)}`);
      }

      type PassageRow = {
        document_id: string;
        title: string;
        line: number;
        content: string;
        similarity: number;
      };

      try {
        return await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<PassageRow>(
            `SELECT d.document_id,
                    d.title,
                    p.line,
                    p.content,
                    1 - (p.embedding <=> $1::vector) AS similarity
             FROM   policy_passages p
             JOIN   policy_documents d
                      ON d.org_id = p.org_id AND d.document_id = p.document_id
             WHERE  p.embedding IS NOT NULL
             ORDER  BY p.embedding <=> $1::vector
             LIMIT  $2`,
            [`[${qVec.join(",")}]`, limit],
          );

          const hits = rows.filter((r) => r.similarity >= SIMILARITY_THRESHOLD);

          if (hits.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "The company's policies do not cover this question. Tell the user the policies don't address it and suggest they ask their manager.",
                },
              ],
              structuredContent: { abstained: true, passages: [] },
            };
          }

          const top = hits[0];
          const summary =
            `Top match: "${top.title}", rule ${top.line} (similarity ${top.similarity.toFixed(2)})\n` +
            `${top.content}`;

          return {
            content: [{ type: "text" as const, text: summary }],
            structuredContent: {
              abstained: false,
              passages: hits.map((r) => ({
                document_id: r.document_id,
                title: r.title,
                line: r.line,
                content: r.content,
                similarity: Math.round(r.similarity * 1000) / 1000,
              })),
            },
          };
        });
      } catch (err) {
        return toolError(
          `Could not search policies: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  // ── find_products ─────────────────────────────────────────────────────────

  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Find products by describing what you need in plain language or by SKU code. " +
        "Combines semantic search on descriptions with keyword matching on name and SKU, " +
        "so both 'something to drill holes' and 'power-drill-18v' return the right product. " +
        "Returns products with name, SKU, price and similarity score. " +
        "Excludes products whose description_embedding is NULL; run npm run embed first if no results appear.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("Plain-language description of the product you are looking for"),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum number of products to return"),
      }),
      outputSchema: FindProductsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit = 5 }) => {
      let qVec: number[];
      try {
        qVec = await embed(ai, query);
      } catch (err) {
        return toolError(`Could not embed query: ${err instanceof Error ? err.message : String(err)}`);
      }

      type ProductRow = {
        name: string;
        sku: string;
        unit_price: string;
        similarity: number;
      };

      try {
        return await forTenant(pool, orgId, async (client) => {
          // Hybrid score: GREATEST(semantic cosine similarity, keyword boost).
          // This handles both natural-language queries ("something to drill holes")
          // and product-code queries ("power-drill-18v") in one pass.
          // Why the eval question set justifies hybrid: semantic-only search
          // misses exact SKU queries because product codes are not natural language;
          // the eval (evals/retrieval.json, product questions) confirms this.
          const { rows } = await client.query<ProductRow>(
            `SELECT name,
                    sku,
                    unit_price::text,
                    GREATEST(
                      1 - (description_embedding <=> $1::vector),
                      CASE
                        WHEN lower(sku) = lower($2)                               THEN 0.95
                        WHEN lower(sku)  ILIKE '%' || lower($2) || '%'
                          OR lower(name) ILIKE '%' || lower($2) || '%'            THEN 0.75
                        ELSE 0.0
                      END
                    ) AS similarity
             FROM   products
             WHERE  description_embedding IS NOT NULL
             ORDER  BY similarity DESC
             LIMIT  $3`,
            [`[${qVec.join(",")}]`, query, limit],
          );

          const hits = rows.filter((r) => r.similarity >= SIMILARITY_THRESHOLD);

          if (hits.length === 0) {
            const message =
              rows.length > 0
                ? "No products matched that description closely enough. Try different words."
                : "No product embeddings found. Run npm run embed first.";
            return {
              content: [{ type: "text" as const, text: message }],
              structuredContent: { products: [] },
            };
          }

          return {
            content: [
              {
                type: "text" as const,
                text: hits
                  .map((r) => `${r.name} (${r.sku}) — $${r.unit_price} [${r.similarity.toFixed(2)}]`)
                  .join("\n"),
              },
            ],
            structuredContent: {
              products: hits.map((r) => ({
                name: r.name,
                sku: r.sku,
                unit_price: r.unit_price,
                similarity: Math.round(r.similarity * 1000) / 1000,
              })),
            },
          };
        });
      } catch (err) {
        return toolError(
          `Could not search products: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  // ── add_policy_document ───────────────────────────────────────────────────

  server.registerTool(
    "add_policy_document",
    {
      title: "Add policy document",
      description:
        "Upload a new sales policy document for this company. " +
        "Content must consist of numbered rules (1. rule text, 2. rule text, …). " +
        "Each rule is stored as a separate searchable passage. " +
        "Admin role required. Replaces any existing document with the same document_id.",
      inputSchema: z.object({
        document_id: z
          .string()
          .min(1)
          .max(60)
          .regex(/^[a-z0-9_-]+$/, "Use lowercase letters, digits, underscores and hyphens only")
          .describe("Short slug for the document, e.g. 'shipping_policy'"),
        title: z.string().min(1).max(120).describe("Human-readable document title"),
        content: z
          .string()
          .min(1)
          .max(20000)
          .describe("Document body. Must contain numbered rules: '1. rule text\\n2. rule text'"),
      }),
      outputSchema: AddPolicyOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ document_id, title, content }) => {
      if (ctx.role !== "admin") {
        return toolError("Only admins can upload policy documents.");
      }

      const passages: Array<{ line: number; content: string }> = [];
      for (const raw of content.split("\n")) {
        const m = raw.match(/^(\d+)\.\s+(.+)/);
        if (m) passages.push({ line: parseInt(m[1], 10), content: m[2].trim() });
      }

      if (passages.length === 0) {
        return toolError(
          "No numbered rules found. Format content as:\n1. First rule\n2. Second rule",
        );
      }

      let embedded: Array<{ line: number; content: string; vec: number[] }>;
      try {
        embedded = await Promise.all(
          passages.map(async (p) => ({ ...p, vec: await embed(ai, p.content) })),
        );
      } catch (err) {
        return toolError(
          `Could not embed passages: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      try {
        await forTenant(pool, orgId, async (client) => {
          await client.query(
            `INSERT INTO policy_documents (org_id, document_id, title)
             VALUES ($1, $2, $3)
             ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title`,
            [orgId, document_id, title],
          );

          await client.query(
            "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
            [orgId, document_id],
          );

          for (const { line, content: text, vec } of embedded) {
            await client.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
               VALUES ($1, $2, $3, $4, $5::vector)`,
              [orgId, document_id, line, text, `[${vec.join(",")}]`],
            );
          }
        });
      } catch (err) {
        return toolError(
          `Could not save policy: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Uploaded "${title}" with ${passages.length} passages.`,
          },
        ],
        structuredContent: { document_id, title, passage_count: passages.length },
      };
    },
  );
}

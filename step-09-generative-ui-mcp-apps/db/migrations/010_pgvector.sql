-- Step 08: pgvector, policy documents and passages, product descriptions.
--
-- Enables the vector extension and adds three things:
--   1. policy_documents  — one row per document per company (the source file).
--   2. policy_passages   — one rule per row, with its embedding vector(1024).
--   3. description / description_embedding columns on products.
--
-- Tenant isolation note:
--   org_id and embedding live on the SAME row in policy_passages.
--   If they were split across tables, a vector index could retrieve candidates
--   from all companies first and then filter — returning fewer than the
--   requested number of one company's passages. Co-location means the RLS
--   policy narrows rows to one company BEFORE the distance is computed.
--
-- RLS follows the identical pattern as 007_rls.sql:
--   FORCE ROW LEVEL SECURITY applies to the table owner too.
--   current_setting('app.tenant_id', true) returns NULL (not an error) when
--   the GUC is unset, so a session with no company set sees zero rows.
--   forTenant() sets the GUC transaction-locally; it clears on COMMIT/ROLLBACK.
--
-- The HNSW index lines are commented out. Add them once the table has enough
-- rows that EXPLAIN shows a sequential scan on the embedding column. An empty
-- or small table gets no benefit from an approximate index.

-- ── Extension ─────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS vector;

-- ── policy_documents ──────────────────────────────────────────────────────────
-- One row per document per company. document_id is a short slug ("discounts",
-- "returns", "credit_terms") so the embed script and add_policy_document tool
-- can upsert by (org_id, document_id) without needing a UUID up front.

CREATE TABLE IF NOT EXISTS policy_documents (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      TEXT        NOT NULL,
  document_id TEXT        NOT NULL,
  title       TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, document_id)
);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ── policy_passages ───────────────────────────────────────────────────────────
-- One row per rule per company. line is 1-based (the first rule in a document
-- is line 1) so every answer can cite document + line and a person can find it.
-- embedding is nullable — rows exist before the embed script runs.

CREATE TABLE IF NOT EXISTS policy_passages (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      TEXT        NOT NULL,
  document_id TEXT        NOT NULL,
  line        INT         NOT NULL,
  content     TEXT        NOT NULL,
  embedding   vector(1024),
  UNIQUE (org_id, document_id, line)
);

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Uncomment once EXPLAIN shows the table is large enough to benefit:
-- CREATE INDEX ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- ── products: description columns ─────────────────────────────────────────────
-- description      — one plain sentence about the product, set by the embed script.
-- description_embedding — its vector, used by find_products. NULL until embedded.

ALTER TABLE products ADD COLUMN IF NOT EXISTS description           TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Uncomment once EXPLAIN shows the table is large enough to benefit:
-- CREATE INDEX ON products USING hnsw (description_embedding vector_cosine_ops);

-- ── Grants ────────────────────────────────────────────────────────────────────
-- Migration 006 set ALTER DEFAULT PRIVILEGES, so future tables inherit grants
-- automatically. These explicit grants are here for safety and clarity.

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages  TO stockroom_connector;

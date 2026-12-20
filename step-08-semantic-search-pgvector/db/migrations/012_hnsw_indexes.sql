-- Step 08: HNSW approximate vector indexes.
--
-- Why not in migration 010:
--   An HNSW index speeds up approximate nearest-neighbour queries, but it only
--   beats a sequential scan once the table is large enough for the planner to
--   prefer it (roughly 1,000 rows; Postgres verified with EXPLAIN at 18 rows
--   still shows Seq Scan). Building the index on an empty or tiny table wastes
--   space and build time without any query benefit, so it is added here as a
--   deliberate second step once embeddings have been loaded.
--
-- When does HNSW start to matter?
--   • At 100-500 rows: planner still often chooses Seq Scan; index helps only
--     when you force it with SET enable_seqscan = off.
--   • At ~1,000 rows: planner switches to the index for small LIMIT queries.
--   • At 10,000+ rows: substantial wall-clock win — O(log n) approximate search
--     vs O(n) exact scan. For a Stockroom tenant with many product lines or
--     large policy libraries this is the meaningful threshold.
--
-- HNSW parameters (defaults are fine for this workload):
--   m          = 16  — edges per node; more edges = faster search, more RAM.
--   ef_construction = 64  — search width at build time; higher = better recall,
--                           slower build. 64 gives >0.98 recall on typical text
--                           embedding distributions.
--
-- vector_cosine_ops must match the distance operator (<=>)  used in the queries.
-- Using a different operator (e.g. <#> for inner product) would not use this index.
--
-- If this migration fails with "access method hnsw does not exist", run
-- migration 010 first (CREATE EXTENSION IF NOT EXISTS vector) and re-apply.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding
  ON policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding
  ON products
  USING hnsw (description_embedding vector_cosine_ops);

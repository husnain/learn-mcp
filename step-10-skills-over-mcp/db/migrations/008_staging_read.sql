-- Step 07: grant the connector role read access to the staging schema.
--
-- Migration 006 revoked all staging access from stockroom_connector. The
-- compare_designs tool (schema.ts) legitimately queries staging.flat_sales to
-- contrast flat vs normalised design — it is a teaching tool, not a report on
-- live tenant data. The staging schema contains no org_id-scoped tenant rows,
-- so granting SELECT there does not break any RLS boundary.
--
-- USAGE lets the role resolve objects in the schema.
-- SELECT on existing tables is listed explicitly; default privileges cover
-- any tables added to staging in future migrations.

GRANT USAGE ON SCHEMA staging TO stockroom_connector;

GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_connector;

ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  GRANT SELECT ON TABLES TO stockroom_connector;

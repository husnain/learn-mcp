-- Step 06: least-privilege connector role for the Worker.
--
-- This role MUST be created with SQL, not via the Neon console or API.
-- Roles created in the console join neon_superuser, which grants BYPASSRLS
-- and silently skips every row-level security policy we add in 007.
-- A SQL-created role gets none of that.
--
-- After running this migration on a branch, set the password manually:
--   ALTER ROLE stockroom_connector PASSWORD 'your-secure-password';
-- Run that command in the Neon SQL editor (or psql) for each branch
-- (dev and production). Use the same password you will put in hyperdrive.json.
-- Never commit the password.

-- Wrapped in a DO block so the migration is safe to replay if _migrations
-- is cleared (CREATE ROLE errors if the role already exists).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector WITH
      LOGIN
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  END IF;
END
$$;

-- Reach the database and schema.
-- Replace 'neondb' if your Neon project uses a different database name.
GRANT CONNECT ON DATABASE neondb TO stockroom_connector;
GRANT USAGE ON SCHEMA public TO stockroom_connector;

-- Business tables: read and write rows, never DDL.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, products, customers, orders, order_items
  TO stockroom_connector;

-- Carry these grants forward automatically to tables added in later migrations.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_connector;

-- TRUNCATE is never granted. RLS does not apply to TRUNCATE (Postgres docs,
-- §5.8), so a role that could TRUNCATE could wipe every company's rows at once,
-- bypassing every policy. Postgres does not grant TRUNCATE by default; this
-- comment makes the decision explicit.

-- Staging schema is for analysis only; the connector does not need it.
REVOKE ALL ON SCHEMA staging FROM stockroom_connector;

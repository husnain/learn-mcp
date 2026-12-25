-- Step 06: row-level security on every business table.
--
-- ENABLE ROW LEVEL SECURITY: activates RLS on the table.
-- FORCE ROW LEVEL SECURITY: applies the policies to the table owner as well.
--   Without FORCE, the owner (and any role it inherits) bypasses all policies.
--
-- How the policy works:
--   current_setting('app.tenant_id', true)
--   - The second argument (missing_ok = true) returns NULL instead of an error
--     when the GUC is not set, so a session with no company set sees zero rows
--     and can write nothing. The policy fails closed.
--   - forTenant() sets the GUC with set_config('app.tenant_id', $1, true).
--     The third argument (is_local = true) makes the setting transaction-local:
--     it is cleared automatically when the transaction ends, so a pooled
--     connection can never carry one company's context into the next request.
--
-- DROP POLICY IF EXISTS before each CREATE POLICY makes this migration safe
-- to replay if the _migrations table is cleared (CREATE POLICY errors when
-- the policy already exists; there is no CREATE POLICY IF NOT EXISTS in Postgres).
--
-- IMPORTANT: because FORCE applies to the table owner, any migration or script
-- that inserts, updates or deletes business rows must set app.tenant_id inside
-- a transaction BEFORE the DML. For example:
--   BEGIN;
--   SELECT set_config('app.tenant_id', 'your-org-id', true);
--   INSERT INTO products (org_id, sku, ...) VALUES ('your-org-id', ...);
--   COMMIT;
-- Migration 005's seed data was inserted BEFORE this migration and is not
-- affected. Future migrations that touch business rows must follow this pattern.

-- categories
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- products
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- customers
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- orders
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- order_items
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

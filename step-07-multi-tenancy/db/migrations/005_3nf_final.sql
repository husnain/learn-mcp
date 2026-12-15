-- ─── Third Normal Form (3NF) + final schema ───────────────────────────────────
--
-- Rule: no non-key column may transitively depend on another non-key column.
--       If A → B and B → C, then C depends on A only through B — a transitive
--       chain.  Break it by extracting B into its own table.
--
-- Transitive dependency A — in staging.orders_2nf:
--   order_ref → customer_name → customer_email, customer_city
--   The customer's email and city are facts about the CUSTOMER, not the order.
--   If 'Acme Hardware' changes city, every order row for Acme needs updating —
--   an update anomaly.  Fix: extract a customers table, reference it by ID.
--
-- Transitive dependency B — in staging.products_2nf:
--   product_name → product_category → [any category attributes]
--   Even today, 'Tools' repeats on every product in that category.  Rename
--   'Tools' to 'Hand Tools' and you must update dozens of rows.  Extracting
--   a categories table means that rename is one UPDATE to one row, forever.
--
-- ─── Composite primary keys (book lesson 19.7) ───────────────────────────────
-- Each table uses PRIMARY KEY (org_id, id).  Foreign keys carry org_id too:
--   FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, id)
-- The database enforces the org_id match at write time, so it is impossible
-- for a row in one company to reference a row in another — not just unlikely,
-- structurally impossible.

-- Remove the step-01 tables (UUID-only PKs, org_id as a plain column).
DROP TABLE IF EXISTS order_lines CASCADE;
DROP TABLE IF EXISTS orders      CASCADE;
DROP TABLE IF EXISTS customers   CASCADE;
DROP TABLE IF EXISTS products    CASCADE;

-- ── categories ────────────────────────────────────────────────────────────────
CREATE TABLE categories (
  org_id      TEXT        NOT NULL,
  id          UUID        NOT NULL DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL,
  description TEXT        NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, id),
  UNIQUE      (org_id, name)
);

-- ── products ──────────────────────────────────────────────────────────────────
CREATE TABLE products (
  org_id      TEXT          NOT NULL,
  id          UUID          NOT NULL DEFAULT gen_random_uuid(),
  sku         TEXT          NOT NULL,
  name        TEXT          NOT NULL,
  category_id UUID,                               -- NULL = uncategorised
  unit_price  NUMERIC(12,2) NOT NULL CHECK (unit_price  >= 0),
  stock_qty   INTEGER       NOT NULL DEFAULT 0    CHECK (stock_qty   >= 0),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, id),
  UNIQUE      (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, id)
);

-- ── customers ─────────────────────────────────────────────────────────────────
CREATE TABLE customers (
  org_id     TEXT        NOT NULL,
  id         UUID        NOT NULL DEFAULT gen_random_uuid(),
  name       TEXT        NOT NULL,
  email      TEXT,
  city       TEXT        NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, id)
);

-- ── orders ────────────────────────────────────────────────────────────────────
-- placed_at replaces created_at: it records when the customer placed the order,
-- not when the database row was inserted, which matters for revenue reporting.
CREATE TABLE orders (
  org_id      TEXT        NOT NULL,
  id          UUID        NOT NULL DEFAULT gen_random_uuid(),
  customer_id UUID        NOT NULL,
  status      TEXT        NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled')),
  placed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, id)
);

-- ── order_items ───────────────────────────────────────────────────────────────
-- unit_price is a PRICE SNAPSHOT taken at order time.
-- Storing it here — not looked up from products — means a later price change
-- cannot silently rewrite the value of a past order.  This is the same
-- principle as 2NF (a fact belongs with the key it depends on); 3NF did not
-- change it because the snapshot depends on (order_id, product_id), not on the
-- product alone.
CREATE TABLE order_items (
  org_id     TEXT          NOT NULL,
  id         UUID          NOT NULL DEFAULT gen_random_uuid(),
  order_id   UUID          NOT NULL,
  product_id UUID          NOT NULL,
  quantity   INTEGER       NOT NULL CHECK (quantity   > 0),
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders   (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);

-- ── indexes ───────────────────────────────────────────────────────────────────
CREATE INDEX ON categories  (org_id);
CREATE INDEX ON products    (org_id);
CREATE INDEX ON products    (org_id, category_id);
CREATE INDEX ON customers   (org_id);
CREATE INDEX ON orders      (org_id, customer_id);
CREATE INDEX ON orders      (org_id, status);
CREATE INDEX ON orders      (org_id, placed_at DESC);
CREATE INDEX ON order_items (org_id, order_id);
CREATE INDEX ON order_items (org_id, product_id);

-- ── seed: demo company ────────────────────────────────────────────────────────
-- Derives all rows from the 2NF staging tables that migrations 003 and 004
-- already populated.  A fixed org_id string keeps the demo company predictable
-- across runs.  Real companies use the UUID that Better Auth assigns at sign-up.
--
-- A temporary mapping table (_order_map) stores pre-generated UUIDs for each
-- order_ref so order_items can reference the correct order IDs in the same
-- INSERT.  gen_random_uuid() inside CREATE TABLE ... AS generates one UUID per
-- row and stores it — unlike a subquery, the value is stable on re-read.

DROP TABLE IF EXISTS _order_map;

CREATE TEMP TABLE _order_map AS
SELECT DISTINCT order_ref, gen_random_uuid() AS new_id
FROM staging.orders_2nf;

-- 1. categories
INSERT INTO categories (org_id, name)
SELECT DISTINCT 'demo', product_category
FROM   staging.products_2nf
ON CONFLICT (org_id, name) DO NOTHING;

-- 2. products — SKU is derived as a URL-safe slug of the product name
INSERT INTO products (org_id, sku, name, category_id, unit_price)
SELECT
  'demo',
  TRIM('-' FROM regexp_replace(lower(TRIM(p.product_name)), '[^a-z0-9]+', '-', 'g')) AS sku,
  p.product_name,
  c.id,
  p.unit_price
FROM staging.products_2nf p
LEFT JOIN categories c ON c.org_id = 'demo' AND c.name = p.product_category
ON CONFLICT (org_id, sku) DO NOTHING;

-- 3. customers — one row per unique (name, email) pair
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT 'demo', customer_name, customer_email, customer_city
FROM   staging.orders_2nf;

-- 4. orders — use the temp mapping table to give each order a stable UUID
INSERT INTO orders (org_id, id, customer_id, status, placed_at)
SELECT
  'demo',
  m.new_id,
  cu.id,
  o.status,
  o.order_date::TIMESTAMPTZ
FROM staging.orders_2nf o
JOIN _order_map m ON m.order_ref  = o.order_ref
JOIN customers cu ON cu.org_id    = 'demo'
                 AND cu.name      = o.customer_name
                 AND cu.email     = o.customer_email;

-- 5. order_items — remap product names to product IDs; use snapshot unit_price
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  'demo',
  m.new_id,
  pr.id,
  oi.quantity,
  oi.unit_price
FROM staging.order_items_2nf oi
JOIN _order_map m ON m.order_ref = oi.order_ref
JOIN products   pr ON pr.org_id  = 'demo'
                  AND pr.name    = oi.product_name;

DROP TABLE _order_map;

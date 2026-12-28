-- ─── Second Normal Form (2NF) ─────────────────────────────────────────────────
--
-- Rule: every non-key column must depend on the WHOLE primary key,
--       not just part of it.  2NF only applies when the key is composite.
--
-- Composite key for staging.flat_sales_1nf: (order_ref, product_name)
--
-- Partial dependency A — customer columns depend only on order_ref:
--   order_ref → customer_name, customer_email, customer_city, order_date, status
--   These facts are about the ORDER, not the product.  Repeating the customer's
--   email on every line of a 10-line order wastes space and invites the update
--   anomaly (patch one row, the others disagree).
--   Fix: staging.orders_2nf holds one row per order_ref.
--
-- Partial dependency B — category depends only on product_name:
--   product_name → product_category, unit_price
--   These are facts about the PRODUCT, not about which order it appeared in.
--   Fix: staging.products_2nf holds one row per unique product_name.
--
-- What remains in the fact table depends on the full composite key:
--   (order_ref, product_name) → quantity, unit_price (snapshot), line_total

-- ── staging.orders_2nf ────────────────────────────────────────────────────────
-- One row per order: the order header plus the customer info that belongs here.
-- customer_name, customer_email, customer_city still live together because a
-- customer has no independent key yet — that is a 3NF violation fixed in 005.
CREATE TABLE staging.orders_2nf (
  order_ref      TEXT           PRIMARY KEY,
  order_date     DATE           NOT NULL,
  status         TEXT           NOT NULL
                 CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled')),
  customer_name  TEXT           NOT NULL,
  customer_email TEXT           NOT NULL,
  customer_city  TEXT           NOT NULL
);

-- ── staging.products_2nf ──────────────────────────────────────────────────────
-- One row per product: the product's attributes that do not depend on any order.
-- unit_price here is the catalogue price. The snapshot copy in order_items_2nf
-- below is what was actually charged at order time (see 005 for the explanation).
CREATE TABLE staging.products_2nf (
  product_name     TEXT           PRIMARY KEY,
  product_category TEXT           NOT NULL,
  unit_price       NUMERIC(12,2)  NOT NULL   CHECK (unit_price >= 0)
);

-- ── staging.order_items_2nf ───────────────────────────────────────────────────
-- The facts that genuinely need BOTH order_ref and product_name to be meaningful.
-- unit_price is kept here as a SNAPSHOT — the price charged on this specific
-- order, which may differ from the current catalogue price.
CREATE TABLE staging.order_items_2nf (
  order_ref    TEXT           NOT NULL REFERENCES staging.orders_2nf(order_ref),
  product_name TEXT           NOT NULL REFERENCES staging.products_2nf(product_name),
  quantity     INTEGER        NOT NULL   CHECK (quantity > 0),
  unit_price   NUMERIC(12,2)  NOT NULL   CHECK (unit_price >= 0),
  line_total   NUMERIC(12,2)  NOT NULL,
  PRIMARY KEY (order_ref, product_name)
);

-- ── Populate ──────────────────────────────────────────────────────────────────

-- One row per order_ref; DISTINCT ON resolves the rare case where two lines of
-- the same order have slightly different customer fields (data quality issue).
INSERT INTO staging.orders_2nf
  (order_ref, order_date, status, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (order_ref)
  order_ref, order_date, status,
  customer_name, customer_email, customer_city
FROM  staging.flat_sales_1nf
ORDER BY order_ref;

-- One row per product_name; DISTINCT ON handles the five multi-product rows that
-- produced duplicate (product_name, unit_price) pairs after the 1NF split.
INSERT INTO staging.products_2nf
  (product_name, product_category, unit_price)
SELECT DISTINCT ON (product_name)
  product_name, product_category, unit_price
FROM  staging.flat_sales_1nf
ORDER BY product_name;

-- Line-level facts.  (order_ref, product_name) is unique across flat_sales_1nf,
-- so this INSERT produces exactly one row per original order line.
INSERT INTO staging.order_items_2nf
  (order_ref, product_name, quantity, unit_price, line_total)
SELECT order_ref, product_name, quantity, unit_price, line_total
FROM   staging.flat_sales_1nf;

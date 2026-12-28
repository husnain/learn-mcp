-- ─── First Normal Form (1NF) ──────────────────────────────────────────────────
--
-- Rule: every column holds exactly one, indivisible value.
--       No row may contain a list, a set, or a comma-separated string
--       where each element has independent meaning.
--
-- Violation in staging.flat_sales:
--   Five rows have product_names, product_category, and unit_price that are
--   comma-separated lists — e.g. '16oz Claw Hammer, 5m Measuring Tape'.
--   The database cannot filter, aggregate, or join on part of a cell, so these
--   rows are not queryable in a meaningful way.
--
-- Fix: staging.flat_sales_1nf has one product per row.
--   Parallel UNNEST(array1, array2, array3) zips the three arrays together,
--   splitting the multi-value rows into separate rows while keeping single-value
--   rows unchanged.  quantity carries over to each split row (ORD-2026-013 had
--   qty=3 for both products); line_total is recalculated as unit_price × quantity.

CREATE TABLE staging.flat_sales_1nf (
  row_id           SERIAL        PRIMARY KEY,
  order_ref        TEXT          NOT NULL,
  order_date       DATE          NOT NULL,
  status           TEXT          NOT NULL
                   CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled')),
  customer_name    TEXT          NOT NULL,
  customer_email   TEXT          NOT NULL,
  customer_city    TEXT          NOT NULL,
  product_name     TEXT          NOT NULL,   -- atomic: exactly one product
  product_category TEXT          NOT NULL,   -- atomic: exactly one category
  unit_price       NUMERIC(12,2) NOT NULL,   -- numeric now, not text
  quantity         INTEGER       NOT NULL    CHECK (quantity > 0),
  line_total       NUMERIC(12,2) NOT NULL
);

-- Populate using parallel UNNEST (Postgres 9.4+).
-- For rows with a single product the string_to_array call returns a one-element
-- array and UNNEST emits exactly one row — identical to the original row.
-- For rows with comma-separated products both arrays are split together and each
-- pair becomes its own row, with line_total = unit_price × quantity.
INSERT INTO staging.flat_sales_1nf
  ( order_ref,     order_date,       status,
    customer_name, customer_email,   customer_city,
    product_name,  product_category, unit_price,
    quantity,      line_total )
SELECT
  fs.order_ref,
  fs.order_date,
  fs.status,
  fs.customer_name,
  fs.customer_email,
  fs.customer_city,
  TRIM(pn)                               AS product_name,
  TRIM(pc)                               AS product_category,
  TRIM(up)::NUMERIC(12,2)                AS unit_price,
  fs.quantity,
  TRIM(up)::NUMERIC(12,2) * fs.quantity  AS line_total
FROM staging.flat_sales fs,
  UNNEST(
    string_to_array(fs.product_names,    ','),
    string_to_array(fs.product_category, ','),
    string_to_array(fs.unit_price,       ',')
  ) AS t(pn, pc, up);

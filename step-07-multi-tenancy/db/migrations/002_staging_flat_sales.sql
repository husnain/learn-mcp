-- ─── staging schema ──────────────────────────────────────────────────────────
-- The staging schema holds data exactly as it arrived from an external source
-- (a spreadsheet, an ERP export, a legacy system dump) before it is validated
-- and loaded into the normalised tables in the public schema.
-- Nothing here enforces referential integrity or uniqueness beyond the primary
-- key; that is intentional — staging tables must accept dirty source data.
CREATE SCHEMA IF NOT EXISTS staging;

-- ─── staging.flat_sales ───────────────────────────────────────────────────────
-- One export row per order line. This is the shape a spreadsheet naturally
-- takes when a business tracks sales without a database:
--   • customer_name / customer_email / customer_city repeat on every row for
--     that customer, even when fifty rows belong to the same person.
--   • product_names / product_category / unit_price normally hold one value,
--     but a handful of rows jam several products into a single cell
--     (e.g. "16oz Claw Hammer, 5m Measuring Tape") — a 1NF violation.
-- Both patterns are deliberate so the three relational anomalies can be shown.
CREATE TABLE staging.flat_sales (
  row_id           SERIAL         PRIMARY KEY,
  order_ref        TEXT           NOT NULL,  -- same value repeats for every line of one order
  order_date       DATE           NOT NULL,
  customer_name    TEXT           NOT NULL,  -- repeated for every line the customer has
  customer_email   TEXT           NOT NULL,  -- repeated
  customer_city    TEXT           NOT NULL,  -- repeated
  product_names    TEXT           NOT NULL,  -- one name, or "A, B, C" in the bad rows
  product_category TEXT           NOT NULL,  -- one category, or "X, Y, Z"
  unit_price       TEXT           NOT NULL,  -- TEXT so "15.99" and "15.99, 89.99" both fit
  quantity         INTEGER        NOT NULL DEFAULT 1,
  line_total       NUMERIC(12,2)  NOT NULL,
  status           TEXT           NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled'))
);

-- ─── seed: a year of sales (Jan – Dec 2026) ──────────────────────────────────
-- Five customers, seven products, 44 unique orders, 58 rows.
-- Four columns (customer_name, customer_email, customer_city, product) repeat
-- across rows; five rows violate 1NF by stuffing multiple products into one cell.
-- TechMart Store has only two rows (one order) — needed for the delete anomaly.
INSERT INTO staging.flat_sales
  ( order_ref,        order_date,
    customer_name,    customer_email,              customer_city,
    product_names,    product_category,            unit_price,
    quantity,         line_total,                  status )
VALUES

-- ── Acme Hardware · Lagos · acme@achardware.ng ───────────────────────────────
-- ORD-2026-001  two lines on the same order — customer columns repeat identically
( 'ORD-2026-001', '2026-01-05', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '16oz Claw Hammer',          'Tools',       '15.99', 2,  31.98, 'shipped' ),
( 'ORD-2026-001', '2026-01-05', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Safety Gloves Pack',        'Safety',      '12.49', 3,  37.47, 'shipped' ),
( 'ORD-2026-003', '2026-01-19', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Power Drill 18V',           'Tools',       '89.99', 1,  89.99, 'shipped' ),
-- ORD-2026-005  ← 1NF violation: two products in one cell
( 'ORD-2026-005', '2026-02-02', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '16oz Claw Hammer, 5m Measuring Tape', 'Tools, Tools', '15.99, 19.99', 1, 35.98, 'shipped' ),
( 'ORD-2026-007', '2026-02-16', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'LED Bulb Pack 6-pack',      'Lighting',    '24.99', 4,  99.96, 'shipped' ),
( 'ORD-2026-009', '2026-03-02', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Cable Ties 100-pack',       'Electrical',  '8.99',  5,  44.95, 'shipped' ),
( 'ORD-2026-009', '2026-03-02', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Spray Paint Grey 500ml',    'Maintenance', '11.49', 2,  22.98, 'shipped' ),
( 'ORD-2026-012', '2026-03-30', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Safety Gloves Pack',        'Safety',      '12.49', 2,  24.98, 'shipped' ),
( 'ORD-2026-016', '2026-04-27', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Power Drill 18V',           'Tools',       '89.99', 1,  89.99, 'shipped' ),
( 'ORD-2026-016', '2026-04-27', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '16oz Claw Hammer',          'Tools',       '15.99', 3,  47.97, 'shipped' ),
( 'ORD-2026-021', '2026-06-01', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '5m Measuring Tape',         'Tools',       '19.99', 2,  39.98, 'shipped' ),
-- ORD-2026-025  ← 1NF violation: three products in one cell
( 'ORD-2026-025', '2026-07-14', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Safety Gloves Pack, Steel-Toe Work Boots, Spray Paint Grey 500ml', 'Safety, Safety, Maintenance', '12.49, 65.00, 11.49', 1, 88.98, 'shipped' ),
( 'ORD-2026-029', '2026-08-11', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'LED Bulb Pack 6-pack',      'Lighting',    '24.99', 3,  74.97, 'shipped' ),
( 'ORD-2026-032', '2026-09-08', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Spray Paint Grey 500ml',    'Maintenance', '11.49', 4,  45.96, 'shipped' ),
( 'ORD-2026-035', '2026-10-06', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Cable Ties 100-pack',       'Electrical',  '8.99',  2,  17.98, 'shipped' ),
( 'ORD-2026-035', '2026-10-06', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Safety Gloves Pack',        'Safety',      '12.49', 1,  12.49, 'shipped' ),
( 'ORD-2026-039', '2026-11-03', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', 'Power Drill 18V',           'Tools',       '89.99', 1,  89.99, 'confirmed' ),
( 'ORD-2026-043', '2026-12-01', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '16oz Claw Hammer',          'Tools',       '15.99', 2,  31.98, 'pending' ),
( 'ORD-2026-043', '2026-12-01', 'Acme Hardware', 'acme@achardware.ng', 'Lagos', '5m Measuring Tape',         'Tools',       '19.99', 1,  19.99, 'pending' ),

-- ── Sunrise Electronics · Karachi · sunrise@sunelec.pk ───────────────────────
( 'ORD-2026-002', '2026-01-12', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99', 6,  149.94, 'shipped' ),
( 'ORD-2026-006', '2026-02-09', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Cable Ties 100-pack',   'Electrical',  '8.99',  10,  89.90, 'shipped' ),
( 'ORD-2026-006', '2026-02-09', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Safety Gloves Pack',    'Safety',      '12.49',  4,  49.96, 'shipped' ),
( 'ORD-2026-010', '2026-03-09', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99',  8, 199.92, 'shipped' ),
-- ORD-2026-013  ← 1NF violation: two products, same quantity applied to both
( 'ORD-2026-013', '2026-04-06', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Cable Ties 100-pack, Spray Paint Grey 500ml', 'Electrical, Maintenance', '8.99, 11.49', 3, 61.44, 'shipped' ),
( 'ORD-2026-017', '2026-05-04', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99',  5, 124.95, 'shipped' ),
( 'ORD-2026-022', '2026-06-15', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Cable Ties 100-pack',   'Electrical',  '8.99',   8,  71.92, 'shipped' ),
( 'ORD-2026-026', '2026-07-28', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99',  7, 174.93, 'shipped' ),
( 'ORD-2026-030', '2026-08-25', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Safety Gloves Pack',    'Safety',      '12.49',  3,  37.47, 'shipped' ),
( 'ORD-2026-034', '2026-09-22', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99',  4,  99.96, 'confirmed' ),
( 'ORD-2026-037', '2026-10-20', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'Cable Ties 100-pack',   'Electrical',  '8.99',   6,  53.94, 'confirmed' ),
( 'ORD-2026-041', '2026-11-17', 'Sunrise Electronics', 'sunrise@sunelec.pk', 'Karachi', 'LED Bulb Pack 6-pack',  'Lighting',    '24.99',  5, 124.95, 'confirmed' ),

-- ── Blue Valley Supplies · Nairobi · bvs@bluevalley.ke ───────────────────────
( 'ORD-2026-004', '2026-01-26', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Steel-Toe Work Boots', 'Safety', '65.00', 5, 325.00, 'shipped' ),
( 'ORD-2026-004', '2026-01-26', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Safety Gloves Pack',   'Safety', '12.49', 5,  62.45, 'shipped' ),
( 'ORD-2026-008', '2026-02-23', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', '16oz Claw Hammer',     'Tools',  '15.99', 8, 127.92, 'shipped' ),
( 'ORD-2026-008', '2026-02-23', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', '5m Measuring Tape',    'Tools',  '19.99', 4,  79.96, 'shipped' ),
( 'ORD-2026-014', '2026-04-13', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Power Drill 18V',      'Tools',  '89.99', 3, 269.97, 'shipped' ),
( 'ORD-2026-019', '2026-05-18', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Steel-Toe Work Boots', 'Safety', '65.00', 4, 260.00, 'shipped' ),
( 'ORD-2026-019', '2026-05-18', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Safety Gloves Pack',   'Safety', '12.49', 6,  74.94, 'shipped' ),
-- ORD-2026-023  ← 1NF violation: three products in one cell
( 'ORD-2026-023', '2026-06-29', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', '16oz Claw Hammer, 5m Measuring Tape, Steel-Toe Work Boots', 'Tools, Tools, Safety', '15.99, 19.99, 65.00', 2, 201.96, 'shipped' ),
( 'ORD-2026-027', '2026-07-28', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Power Drill 18V',      'Tools',  '89.99', 2, 179.98, 'shipped' ),
( 'ORD-2026-031', '2026-09-01', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', '16oz Claw Hammer',     'Tools',  '15.99', 6,  95.94, 'confirmed' ),
( 'ORD-2026-038', '2026-10-27', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Steel-Toe Work Boots', 'Safety', '65.00', 3, 195.00, 'confirmed' ),
( 'ORD-2026-042', '2026-11-24', 'Blue Valley Supplies', 'bvs@bluevalley.ke', 'Nairobi', 'Safety Gloves Pack',   'Safety', '12.49', 5,  62.45, 'pending' ),

-- ── Central Traders · Lahore · central@centraltraders.pk ─────────────────────
( 'ORD-2026-011', '2026-03-23', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Spray Paint Grey 500ml', 'Maintenance', '11.49', 6,  68.94, 'shipped' ),
( 'ORD-2026-011', '2026-03-23', 'Central Traders', 'central@centraltraders.pk', 'Lahore', '16oz Claw Hammer',       'Tools',       '15.99', 4,  63.96, 'shipped' ),
( 'ORD-2026-015', '2026-04-20', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Cable Ties 100-pack',    'Electrical',  '8.99',  12, 107.88, 'shipped' ),
( 'ORD-2026-020', '2026-05-25', 'Central Traders', 'central@centraltraders.pk', 'Lahore', '5m Measuring Tape',      'Tools',       '19.99',  3,  59.97, 'shipped' ),
( 'ORD-2026-020', '2026-05-25', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Spray Paint Grey 500ml', 'Maintenance', '11.49',  4,  45.96, 'shipped' ),
( 'ORD-2026-024', '2026-07-07', 'Central Traders', 'central@centraltraders.pk', 'Lahore', '16oz Claw Hammer',       'Tools',       '15.99',  5,  79.95, 'shipped' ),
( 'ORD-2026-028', '2026-08-04', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Spray Paint Grey 500ml', 'Maintenance', '11.49',  8,  91.92, 'shipped' ),
-- ORD-2026-033  ← 1NF violation: two products in one cell
( 'ORD-2026-033', '2026-09-15', 'Central Traders', 'central@centraltraders.pk', 'Lahore', '16oz Claw Hammer, Cable Ties 100-pack', 'Tools, Electrical', '15.99, 8.99', 3, 74.94, 'confirmed' ),
( 'ORD-2026-036', '2026-10-13', 'Central Traders', 'central@centraltraders.pk', 'Lahore', '5m Measuring Tape',      'Tools',       '19.99',  2,  39.98, 'confirmed' ),
( 'ORD-2026-040', '2026-11-10', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Spray Paint Grey 500ml', 'Maintenance', '11.49',  6,  68.94, 'confirmed' ),
( 'ORD-2026-044', '2026-12-08', 'Central Traders', 'central@centraltraders.pk', 'Lahore', 'Cable Ties 100-pack',    'Electrical',  '8.99',   8,  71.92, 'pending' ),

-- ── TechMart Store · Dubai · techmart@techmart.ae ────────────────────────────
-- Only one order (two lines). Deleting it erases all knowledge of this customer.
( 'ORD-2026-018', '2026-05-11', 'TechMart Store', 'techmart@techmart.ae', 'Dubai', 'Power Drill 18V',      'Tools',    '89.99', 2, 179.98, 'shipped' ),
( 'ORD-2026-018', '2026-05-11', 'TechMart Store', 'techmart@techmart.ae', 'Dubai', 'LED Bulb Pack 6-pack', 'Lighting', '24.99', 3,  74.97, 'shipped' );

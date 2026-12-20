-- Stockroom business schema for step-05.
-- Four tables in 3NF; every business row carries org_id for the row-level
-- security that step 6 will add.

-- products: items the company sells.
-- unit_price is NUMERIC(12,2) so arithmetic never loses cents to float rounding.
CREATE TABLE products (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      TEXT        NOT NULL,
  sku         TEXT        NOT NULL,
  name        TEXT        NOT NULL,
  category    TEXT        NOT NULL DEFAULT '',
  unit_price  NUMERIC(12,2) NOT NULL,
  stock_qty   INTEGER     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(org_id, sku)
);

-- customers: who buys from the company.
CREATE TABLE customers (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     TEXT        NOT NULL,
  name       TEXT        NOT NULL,
  email      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- orders: a customer's purchase event.
-- status is constrained to a fixed set so a misspelled value is caught at
-- write time, not silently filtered out of a report.
CREATE TABLE orders (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      TEXT        NOT NULL,
  customer_id UUID        NOT NULL REFERENCES customers(id),
  status      TEXT        NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- order_lines: the many-to-many between orders and products.
-- 3NF note: unit_price here is a SNAPSHOT of the product price at order time.
-- Storing it here (rather than looking it up from products) means a later price
-- change cannot silently alter the value of a past order.
-- quantity and unit_price depend on the whole key (order_id + product_id), not
-- on either alone — that is what satisfies 2NF and prevents the update anomaly
-- that would occur if they lived on orders or products.
CREATE TABLE order_lines (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID         NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID         NOT NULL REFERENCES products(id),
  quantity   INTEGER      NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12,2) NOT NULL
);

-- Indexes for the query patterns used by the MCP tools.
CREATE INDEX ON products(org_id);
CREATE INDEX ON customers(org_id);
CREATE INDEX ON orders(org_id, status);
CREATE INDEX ON orders(org_id, created_at DESC);
CREATE INDEX ON order_lines(order_id);
CREATE INDEX ON order_lines(product_id);

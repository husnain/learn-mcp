# Step 05 — Normalization Walkthrough

Live server: `https://learn-mcp-step-05.learn-mcp-step-01-husnain.workers.dev/mcp`

---

## Setup order

Run these steps in order the first time you set up this step.

**1. Fill in `.dev.vars`**

```
BETTER_AUTH_SECRET=<output of: openssl rand -base64 32>
BETTER_AUTH_URL=https://learn-mcp-step-05.learn-mcp-step-01-husnain.workers.dev
DATABASE_URL=<your Neon step-05 pooled connection string>
```

**2. Apply Neon migrations**

```bash
npm run db:migrate
```

Expected output on a fresh branch:
```
applied: 001_schema.sql
applied: 002_staging_flat_sales.sql
applied: 003_1nf.sql
applied: 004_2nf.sql
applied: 005_3nf_final.sql
done.
```

Re-running skips already-applied files. The `demo` company is seeded with 5
categories, 7 products, 5 customers and 44 orders.

**3. Set Cloudflare secrets** (run each; paste the value at the prompt)

```bash
npx cf workers secrets update BETTER_AUTH_SECRET
npx cf workers secrets update BETTER_AUTH_URL
npx cf workers secrets update DATABASE_URL
```

**4. Apply D1 auth migrations** (only needed once per new D1 database)

```bash
npx cf d1 migrations apply 0fa1b8be-d3f8-45b8-ad7d-8a69b48d66d8
```

**5. Deploy**

```bash
npm run deploy
```

**6. Register your account in Claude**

Add `https://learn-mcp-step-05.learn-mcp-step-01-husnain.workers.dev/mcp` as an
integration in Claude. Claude will redirect you to the sign-in page. Click
**Create account**, fill in your name, email and password, then approve the
consent screen. Better Auth creates your user and org in D1 automatically.

**7. Find your orgId**

```bash
npx cf d1 query 0fa1b8be-d3f8-45b8-ad7d-8a69b48d66d8 --sql "SELECT id,name FROM organization"
```

> Note: `--local` is not supported by `cf d1 query`. Always run without it to
> query the remote D1 database.

**8. Seed your company**

```bash
npm run db:seed -- <orgId>
```

The script clears and re-seeds in a single transaction, so it is safe to run
more than once.

---

## MCP tools added in this step

| Tool | What it does |
|---|---|
| `describe_schema` | Lists every table, column and foreign key for the signed-in user's company |
| `answer_business_question` | Accepts an enum of 10 named questions (e.g. `monthly_revenue`, `top_products`); runs a fixed parameterised query — never accepts SQL from the model |
| `compare_designs` | Runs the same question against `staging.flat_sales` and the normalised tables and reports the differences and anomalies |
| `get_sales_summary` | Revenue and order counts, scoped to the signed-in org |
| `list_orders` | Paginated order list with customer and status |
| `get_order_details` | Line items for a single order |
| `list_customers` | Customers for the signed-in org |
| `get_my_account` | Current user's email, org and role from D1 |

All tools are read-only (`readOnlyHint: true`) and scoped to the signed-in
user's `orgId` — no tool accepts an org or user ID as input.

---

## Why normalize?

A flat spreadsheet is easy to start with and impossible to maintain at scale.
`staging.flat_sales` has 58 rows and already shows three failure modes — the
update anomaly, the insert anomaly, and the delete anomaly.  The three normal
forms are a systematic recipe for eliminating them, one form at a time.

---

## First Normal Form (1NF)

**Rule:** every column holds exactly one, indivisible value.

**Violation in `staging.flat_sales`:**

Five rows jam multiple products into a single cell:

```
ORD-2026-005  product_names = '16oz Claw Hammer, 5m Measuring Tape'
              unit_price    = '15.99, 19.99'
```

The database cannot filter on "just the hammer" or aggregate the second price
independently.  The cell is opaque to SQL.

**Fix — `003_1nf.sql`:**

`staging.flat_sales_1nf` splits each row using parallel `UNNEST` on the three
comma-separated columns.  Single-value rows produce one row; two-product rows
produce two; three-product rows produce three.  `quantity` carries over to each
split row; `line_total` is recalculated as `unit_price × quantity`.

```sql
-- Five rows become eight after the split:
SELECT order_ref, product_name, unit_price, quantity, line_total
FROM   staging.flat_sales_1nf
WHERE  order_ref IN ('ORD-2026-005', 'ORD-2026-025');
```

After migration 003 there are **65 rows** where `staging.flat_sales` had 58.

---

## Second Normal Form (2NF)

**Rule:** every non-key column must depend on the *whole* primary key,
not just part of it.  2NF only matters when the key is composite.

**Composite key for `flat_sales_1nf`:** `(order_ref, product_name)`

**Partial dependency A — customer columns depend only on `order_ref`:**

```
order_ref → customer_name, customer_email, customer_city, order_date, status
```

Acme Hardware's email appears on all 19 of their rows.  One typo in a partial
update leaves two different emails for the same company in the same table — the
update anomaly from the previous demo.

**Partial dependency B — `product_category` depends only on `product_name`:**

```
product_name → product_category, unit_price
```

The fact that "Power Drill 18V" is in the "Tools" category has nothing to do with
which order it appeared on.

**Fix — `004_2nf.sql`:**

| New table | Key | What it holds |
|---|---|---|
| `staging.orders_2nf` | `order_ref` | order header + customer info |
| `staging.products_2nf` | `product_name` | product attributes |
| `staging.order_items_2nf` | `(order_ref, product_name)` | qty, snapshot price, line total |

`unit_price` appears in *both* `products_2nf` (the catalogue price) and
`order_items_2nf` (the snapshot price charged on this order).  This is
intentional: the two answer different questions.

```sql
-- Which products appeared in ORD-2026-001?
SELECT oi.product_name, oi.quantity, oi.unit_price, oi.line_total
FROM   staging.order_items_2nf oi
WHERE  oi.order_ref = 'ORD-2026-001';

-- What is Acme Hardware's current email?  One row, one value.
SELECT customer_email FROM staging.orders_2nf WHERE customer_name = 'Acme Hardware' LIMIT 1;
```

---

## Third Normal Form (3NF)

**Rule:** no non-key column may *transitively* depend on another non-key column.
If A → B and B → C, extract B into its own table.

**Transitive dependency A — in `staging.orders_2nf`:**

```
order_ref → customer_name → customer_email, customer_city
```

The customer's email is a fact about *the customer*, not about the order.  As
long as `customer_name` is the only link, changing Acme's city requires finding
every order row for Acme and updating them all — exactly the update anomaly
again, now one level deeper.

**Transitive dependency B — in `staging.products_2nf`:**

```
product_name → product_category → [any category attributes]
```

Even today, the string `'Tools'` appears on every products row in that category.
Rename the category and you face an update anomaly across every product row.

**Fix — `005_3nf_final.sql`:**

The migration:
1. Drops the step-01 tables (`products`, `customers`, `orders`, `order_lines`)
   which had UUID-only primary keys with `org_id` as an ordinary column.
2. Creates five new tables with **composite primary keys** that include `org_id`.
3. Seeds the demo company from the 2NF staging tables.

---

## Why composite primary keys? (book lesson 19.7)

The step-01 schema had `PRIMARY KEY (id)` and `org_id TEXT NOT NULL` as a
plain column.  The database enforced that `id` was unique, but nothing prevented
a foreign key in one company's row from pointing at another company's row if
someone accidentally used the wrong UUID.

The new schema uses `PRIMARY KEY (org_id, id)` on every table, and every foreign
key carries `org_id`:

```sql
FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, id)
```

The database now enforces `org_id` equality in the reference at write time.  It
is structurally impossible for an order in org A to point at a customer in org B,
even if someone passes the right UUID by mistake.

---

## Final schema

```mermaid
erDiagram
    categories {
        text org_id PK
        uuid id     PK
        text name   UK
        text description
    }
    products {
        text    org_id      PK
        uuid    id          PK
        text    sku         UK
        text    name
        uuid    category_id FK
        numeric unit_price
        integer stock_qty
    }
    customers {
        text org_id PK
        uuid id     PK
        text name
        text email
        text city
    }
    orders {
        text        org_id      PK
        uuid        id          PK
        uuid        customer_id FK
        text        status
        timestamptz placed_at
    }
    order_items {
        text    org_id     PK
        uuid    id         PK
        uuid    order_id   FK
        uuid    product_id FK
        integer quantity
        numeric unit_price
    }

    categories ||--o{ products    : "categorises"
    customers  ||--o{ orders      : "places"
    orders     ||--o{ order_items : "contains"
    products   ||--o{ order_items : "appears in"
```

**Why `unit_price` on `order_items`?**

It is a price *snapshot* recorded when the order was placed.  Storing it here
means a later change to `products.unit_price` cannot silently rewrite the value
of a past order.  This is not a denormalization or a 3NF violation: the snapshot
price depends on `(order_id, product_id)`, the whole key of `order_items`, not
on either column alone.  It answers "what was charged?" while `products.unit_price`
answers "what is the current price?".  They are different facts.

---

## Reflection

*(What I learned, what was hard, what I will learn next on my own.)*

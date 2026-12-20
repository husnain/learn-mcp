-- Step 08: one plain-language description per sample product.
--
-- Why SET LOCAL row_security = off:
--   Products has FORCE ROW LEVEL SECURITY, so even neondb_owner needs
--   app.tenant_id set before it can read or write any row. We want to add
--   descriptions for every company in one pass, without knowing each org's
--   ID in advance. SET LOCAL row_security = off is the standard Postgres
--   escape hatch for table owners doing maintenance across all tenants; it
--   applies only for this transaction and is cleared automatically on COMMIT.
--   (neondb_owner is the table owner, which is what Postgres requires.)
--
-- The AND description IS NULL guard makes this migration safe to replay:
--   if a row already has a description, it is left untouched.
--
-- The same descriptions are used for every company because the products are
-- the same catalogue items regardless of which company owns the row. The
-- embed script (npm run embed) will add description_embedding for each row.

SET LOCAL row_security = off;

UPDATE products
SET description = CASE sku
  WHEN '16oz-claw-hammer'
    THEN 'A 16-ounce steel claw hammer for driving and removing nails on construction sites.'
  WHEN 'safety-gloves-pack'
    THEN 'A pack of heavy-duty work gloves that protect hands from cuts and abrasions.'
  WHEN 'power-drill-18v'
    THEN 'An 18-volt cordless drill for boring holes and driving screws into wood and masonry.'
  WHEN '5m-measuring-tape'
    THEN 'A 5-metre retractable steel measuring tape for accurate length measurements on site.'
  WHEN 'led-bulb-pack-6-pack'
    THEN 'A pack of six energy-saving LED bulbs designed for standard residential light fittings.'
  WHEN 'cable-ties-100-pack'
    THEN 'A pack of 100 nylon cable ties for bundling and securing electrical wires and cables.'
  WHEN 'spray-paint-grey-500ml'
    THEN 'A 500-millilitre aerosol of grey spray paint suitable for metal, wood and plastic surfaces.'
  WHEN 'steel-toe-work-boots'
    THEN 'Steel-toe safety boots that protect feet from impact and falling objects on building sites.'
END
WHERE sku IN (
  '16oz-claw-hammer',
  'safety-gloves-pack',
  'power-drill-18v',
  '5m-measuring-tape',
  'led-bulb-pack-6-pack',
  'cable-ties-100-pack',
  'spray-paint-grey-500ml',
  'steel-toe-work-boots'
)
AND description IS NULL;

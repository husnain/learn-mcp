-- Company-level settings stored in the business database, tenant-scoped via RLS.
-- One row per company; upserted on write, read by get_company_settings.
-- Defaults apply when no row exists (USD, January, threshold = 0).
CREATE TABLE IF NOT EXISTS company_settings (
  org_id              TEXT           NOT NULL PRIMARY KEY,
  currency            TEXT           NOT NULL DEFAULT 'USD',
  fiscal_year_start   SMALLINT       NOT NULL DEFAULT 1
                                       CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold     NUMERIC(14,2)  NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ    NOT NULL DEFAULT NOW()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

-- Same isolation pattern as all other business tables.
CREATE POLICY tenant_isolation ON company_settings
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- connector role created in migration 006.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;

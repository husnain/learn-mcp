-- Per-company sales playbook: targets, product terms and sign-off steps.
-- One optional row per company; the company-playbook skill is omitted when no row exists.
-- Text fields are stored as plain data and rendered into the skill under a clearly labelled
-- heading so company-entered text cannot be mistaken for instructions to the model.
CREATE TABLE IF NOT EXISTS company_playbook (
  org_id         TEXT        NOT NULL PRIMARY KEY,
  sales_targets  TEXT        NOT NULL DEFAULT '',
  product_terms  TEXT        NOT NULL DEFAULT '',
  sign_off_steps TEXT        NOT NULL DEFAULT '',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbook
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- connector role created in migration 006.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_connector;

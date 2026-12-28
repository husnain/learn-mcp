-- Durable sales reports saved by GenerateSalesReportWorkflow.
--
-- Design notes:
--   - org_id is TEXT (not UUID) to match every other business table in this schema.
--   - UNIQUE(org_id, request_id) is the idempotency key: the Workflow's first step
--     does INSERT ... ON CONFLICT DO NOTHING, so a step retry never creates a
--     duplicate row for the same job.
--   - FORCE ROW LEVEL SECURITY ensures the table owner cannot bypass the policy
--     (required from step-07 onward).
--   - report_data is JSONB so the full GeneratedReport structure can be queried
--     with Postgres JSON operators (-> / ->> / @>) if needed in future steps.
--
-- Apply:
--   psql "$DATABASE_URL" -f db/migrations/016_reports.sql
--
-- Or via the Neon console / migration script used in this project.

CREATE TABLE IF NOT EXISTS reports (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       TEXT        NOT NULL,
  user_id      TEXT        NOT NULL,
  request_id   TEXT        NOT NULL,
  date_from    DATE        NOT NULL,
  date_to      DATE        NOT NULL,
  format       TEXT        NOT NULL DEFAULT 'summary'
                 CHECK (format IN ('summary', 'detailed')),
  status       TEXT        NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'complete', 'failed')),
  report_data  JSONB,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  UNIQUE (org_id, request_id)
);

CREATE INDEX IF NOT EXISTS reports_org_created ON reports (org_id, created_at DESC);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON reports;
CREATE POLICY tenant_isolation ON reports
  USING  (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_connector;

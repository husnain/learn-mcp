-- Approval workflow for generated reports.
--
-- Adds two terminal statuses:
--   published — report was approved by an admin and made available
--   refused   — approval was rejected (approver no longer admin, or starter
--               no longer a member) before publish could happen
--
-- Also adds tracking columns for the approver identity, publish time,
-- refusal time and refusal reason so the audit log is self-contained.
--
-- Apply:
--   psql "$DATABASE_URL" -f db/migrations/017_report_publish.sql

-- PostgreSQL auto-names inline CHECK constraints as <table>_<col>_check.
-- Drop it and restate with the two new statuses.
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_status_check;

ALTER TABLE reports
  ADD CONSTRAINT reports_status_check
  CHECK (status IN ('pending', 'complete', 'failed', 'published', 'refused'));

ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS approved_by    TEXT,
  ADD COLUMN IF NOT EXISTS published_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refused_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refusal_reason TEXT;

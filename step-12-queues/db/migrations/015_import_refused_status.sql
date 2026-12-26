-- Add 'refused' as a terminal status for import_rows stopped due to auth or
-- permission failures. Distinct from 'cancelled' (user removed mid-import)
-- and 'failed' (data error or transient fault that exhausted retries).

ALTER TABLE import_rows
  DROP CONSTRAINT import_rows_status_check;

ALTER TABLE import_rows
  ADD CONSTRAINT import_rows_status_check
  CHECK (status IN ('pending','processing','done','failed','cancelled','refused'));

-- Tracks one bulk import job per enqueue_bulk_import call.
CREATE TABLE import_batches (
  org_id      TEXT        NOT NULL,
  import_id   UUID        NOT NULL,
  user_id     TEXT        NOT NULL,
  total_rows  INTEGER     NOT NULL,
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status      TEXT        NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued','processing','done','partial')),
  PRIMARY KEY (org_id, import_id)
);

-- One row per queue message. The UNIQUE constraint on (org_id, import_id, row_index)
-- is the idempotency key: the consumer upserts here before inserting the order,
-- so a re-delivered message sees the existing row and acks without double-writing.
CREATE TABLE import_rows (
  org_id          TEXT        NOT NULL,
  import_id       UUID        NOT NULL,
  row_index       INTEGER     NOT NULL,
  order_id        UUID,                   -- filled once the order is inserted
  status          TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','processing','done','failed','cancelled')),
  error_message   TEXT,
  processed_at    TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id, row_index),
  UNIQUE (org_id, import_id, row_index)
);

-- RLS: same pattern as every other business table (migration 007).
ALTER TABLE import_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY import_batches_tenant ON import_batches
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
CREATE POLICY import_rows_tenant ON import_rows
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON import_batches TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON import_rows    TO stockroom_connector;

-- Tenant tier configuration.
-- Shared-tier companies need no row (COALESCE defaults apply).
-- Enterprise companies get a row to tell resolveTenant which Hyperdrive
-- binding points at their dedicated Neon database.
CREATE TABLE IF NOT EXISTS tenants (
  org_id              TEXT NOT NULL PRIMARY KEY,
  tier                TEXT NOT NULL DEFAULT 'shared'
                        CHECK (tier IN ('shared', 'enterprise')),
  hyperdrive_binding  TEXT NOT NULL DEFAULT 'HYPERDRIVE'
);

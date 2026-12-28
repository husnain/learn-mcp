-- SSO provider table managed by @better-auth/sso.
-- Each row links one OIDC (or SAML) identity provider to one organization.
-- Staff who sign in through the provider are automatically provisioned as
-- members of that organization; see TENANCY.md § "Org-level SSO".
-- No FK on organizationId: Better Auth's schema definition carries no FK
-- reference for this column, and the application-level guard in unlink_sso_provider
-- handles the case where the row would be orphaned.
CREATE TABLE IF NOT EXISTS ssoProvider (
  id              TEXT    NOT NULL PRIMARY KEY,
  issuer          TEXT    NOT NULL,
  oidcConfig      TEXT,
  samlConfig      TEXT,
  userId          TEXT,
  organizationId  TEXT,
  providerId      TEXT    NOT NULL,
  domain          TEXT    NOT NULL,
  createdAt       INTEGER NOT NULL,
  updatedAt       INTEGER NOT NULL,
  UNIQUE (providerId)
);

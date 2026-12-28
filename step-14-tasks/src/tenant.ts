import type { D1Database } from "@cloudflare/workers-types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Tenant context resolved once per MCP request from the verified Bearer token.
 * orgId and userId come from D1 membership — no tool ever receives these as input.
 * tier controls which Neon pool the request uses (shared Hyperdrive vs dedicated).
 * bindingName is the Env key of the Hyperdrive binding to use, e.g. "HYPERDRIVE"
 * for shared-tier tenants or "HYPERDRIVE_ENT1" for an enterprise tenant.
 * Tools never see bindingName; it is consumed only by getPool() in db.ts.
 */
export interface TenantCtx {
  orgId:       string;
  userId:      string;
  role:        string;
  tier:        "shared" | "enterprise";
  bindingName: string;
}

/**
 * Minimal envelope carried inside every queue message, Workflow param,
 * task and event so background handlers can re-check membership and role
 * before writing data (the user may have been removed or demoted since
 * the work was enqueued).
 */
export interface TenantEnvelope {
  orgId:     string;
  userId:    string;
  requestId: string;
}

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

/**
 * Returns a namespaced KV key (or log field) scoped to a single company.
 *
 *   tenantKey(ctx, "config")            → "org:<orgId>:config"
 *   tenantKey(ctx, "rate-limit", "ip")  → "org:<orgId>:rate-limit:ip"
 *
 * Always build tenant-scoped keys through this helper — never by concatenation —
 * so the namespace is consistent and two companies can never share a key.
 */
export function tenantKey(ctx: { orgId: string }, ...parts: string[]): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * Returns a Durable Object name scoped to a single company.
 *
 *   tenantObjectName(ctx)          → "org-<orgId>"
 *   tenantObjectName(ctx, "cart")  → "org-<orgId>-cart"
 *
 * Pass through tenantObjectName whenever naming a DO — never build the string
 * by hand — so the prefix is always present and no DO instance can be shared
 * across companies by accident.
 */
export function tenantObjectName(ctx: { orgId: string }, suffix?: string): string {
  return suffix ? `org-${ctx.orgId}-${suffix}` : `org-${ctx.orgId}`;
}

// ---------------------------------------------------------------------------
// Tenant resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the tenant context for a verified userId.
 *
 * Re-runs on every MCP request so that:
 * - A user removed from their org gets null → 401 on the next call.
 * - A demoted admin's current role is reflected immediately.
 * - An org upgraded to enterprise starts using the dedicated database binding
 *   on the very next call (no restart required).
 *
 * Returns null when the user has no active membership and had a personal
 * workspace before (meaning they were removed). Returns a fresh TenantCtx
 * for first-ever access (auto-creates a personal workspace).
 */
export async function resolveTenant(
  d1: D1Database,
  userId: string,
): Promise<TenantCtx | null> {
  // One round-trip: re-read membership, role, and tier together.
  // LEFT JOIN tenants so shared-tier orgs (no row in tenants) default correctly.
  const row = await d1
    .prepare(
      `SELECT m.organizationId,
              m.role,
              COALESCE(t.tier,               'shared')     AS tier,
              COALESCE(t.hyperdrive_binding, 'HYPERDRIVE') AS hyperdrive_binding
       FROM   member m
       LEFT JOIN tenants t ON t.org_id = m.organizationId
       WHERE  m.userId = ?
       LIMIT  1`,
    )
    .bind(userId)
    .first<{
      organizationId:     string;
      role:               string;
      tier:               string;
      hyperdrive_binding: string;
    }>();

  if (row) {
    return {
      orgId:       row.organizationId,
      userId,
      role:        row.role,
      tier:        row.tier as "shared" | "enterprise",
      bindingName: row.hyperdrive_binding,
    };
  }

  // No active membership. Distinguish a truly new user (auto-create a personal
  // workspace) from a user who was removed from theirs (return null → 401).
  // A personal workspace is identified by the slug "user-<userId>" set below.
  const existing = await d1
    .prepare("SELECT id FROM organization WHERE slug = ? LIMIT 1")
    .bind(`user-${userId}`)
    .first<{ id: string }>();

  if (existing) {
    // Personal workspace exists but the member row is gone — the user was
    // removed from their org. Do not grant access.
    return null;
  }

  // Truly first access: create a personal workspace and admin membership.
  // No tenants row needed: COALESCE defaults to shared / HYPERDRIVE.
  const orgId    = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const now      = new Date().toISOString();
  await d1.batch([
    d1.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(orgId, "My Workspace", `user-${userId}`, now),
    d1.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind(memberId, orgId, userId, "admin", now),
  ]);

  return { orgId, userId, role: "admin", tier: "shared", bindingName: "HYPERDRIVE" };
}

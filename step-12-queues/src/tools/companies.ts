import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Pool } from "pg";
import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { forTenant } from "../db";
import { tenantKey } from "../tenant";
import type { TenantCtx } from "../tenant";
import { checkWriteRateLimit } from "../user-state";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const SETTINGS_CACHE_TTL = 300; // 5-minute safety-net TTL; also explicitly cleared on write

interface CompanySettings {
  currency:          string;
  fiscal_year_start: number;
  sales_threshold:   string;
}

const DEFAULT_SETTINGS: CompanySettings = {
  currency:          "USD",
  fiscal_year_start: 1,
  sales_threshold:   "0.00",
};

async function loadSettings(
  pool: Pool,
  orgId: string,
  kv: KVNamespace,
  cacheKey: string,
): Promise<CompanySettings> {
  const cached = await kv.get(cacheKey, "text");
  if (cached) {
    return JSON.parse(cached) as CompanySettings;
  }
  const row = await forTenant(pool, orgId, (c) =>
    c
      .query<CompanySettings>(
        `SELECT currency, fiscal_year_start, sales_threshold
         FROM   company_settings`,
      )
      .then((r) => r.rows[0] ?? null),
  );
  const settings = row ?? DEFAULT_SETTINGS;
  await kv.put(cacheKey, JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_TTL });
  return settings;
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerCompanyTools(
  server: McpServer,
  pool: Pool,
  d1: D1Database,
  kv: KVNamespace,
  ctx: TenantCtx,
  baseUrl: string,
  env: Env,
): void {
  const { orgId, userId, role } = ctx;
  const settingsCacheKey = tenantKey(ctx, "settings");

  // -------------------------------------------------------------------------
  // list_my_companies
  // -------------------------------------------------------------------------

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company this user belongs to, marking the one the current token speaks for. " +
        "To work in a different company, disconnect and reconnect to this server — a token is " +
        "bound to exactly one company for its entire lifetime and no tool can switch it.",
      inputSchema:  z.object({}),
      annotations:  { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const { results } = await d1
        .prepare(
          `SELECT o.id, o.name, m.role
           FROM   member m
           JOIN   organization o ON o.id = m.organizationId
           WHERE  m.userId = ?
           ORDER BY o.name ASC`,
        )
        .bind(userId)
        .all<{ id: string; name: string; role: string }>();

      const companies = results.map((r) => ({
        id:         r.id,
        name:       r.name,
        role:       r.role,
        is_current: r.id === orgId,
      }));

      const current = companies.find((c) => c.is_current);
      const summary =
        companies.length === 0
          ? "No company memberships found for this user."
          : companies.length === 1
          ? `You are a ${current?.role ?? "member"} of ${current?.name ?? "your company"}.`
          : `You belong to ${companies.length} companies. ` +
            `You are currently working in "${current?.name ?? orgId}". ` +
            `To switch companies, disconnect and reconnect to this server.`;

      return {
        content:         [{ type: "text" as const, text: summary }],
        structuredContent: { companies, current_org_id: orgId },
      };
    },
  );

  // -------------------------------------------------------------------------
  // get_company_settings
  // -------------------------------------------------------------------------

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Return the current company's settings: reporting currency (ISO 4217), fiscal year " +
        "start month, and sales threshold. Defaults apply until an admin calls " +
        "update_company_settings.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const settings = await loadSettings(pool, orgId, kv, settingsCacheKey);
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Settings: currency=${settings.currency}, ` +
              `fiscal_year_start=${settings.fiscal_year_start}, ` +
              `sales_threshold=${settings.sales_threshold}`,
          },
        ],
        structuredContent: settings,
      };
    },
  );

  // -------------------------------------------------------------------------
  // update_company_settings  (admin-only)
  // -------------------------------------------------------------------------

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update the company's reporting currency, fiscal year start month, or sales revenue " +
        "threshold. Provide only the fields you want to change. Admin role required.",
      inputSchema: z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/, "Must be a 3-letter ISO 4217 code (e.g. USD, EUR, PKR)")
          .optional(),
        fiscal_year_start: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year begins (1 = January, 7 = July)"),
        sales_threshold: z
          .number()
          .min(0)
          .optional()
          .describe("Revenue amount used by sales summary to flag deals above target"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can update company settings.");
        }

        const current = await loadSettings(pool, orgId, kv, settingsCacheKey);
        const updated: CompanySettings = {
          currency:          input.currency          ?? current.currency,
          fiscal_year_start: input.fiscal_year_start ?? current.fiscal_year_start,
          sales_threshold:
            input.sales_threshold != null
              ? String(input.sales_threshold)
              : current.sales_threshold,
        };

        await forTenant(pool, orgId, (c) =>
          c.query(
            `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (org_id) DO UPDATE SET
               currency          = EXCLUDED.currency,
               fiscal_year_start = EXCLUDED.fiscal_year_start,
               sales_threshold   = EXCLUDED.sales_threshold,
               updated_at        = NOW()`,
            [orgId, updated.currency, updated.fiscal_year_start, updated.sales_threshold],
          ),
        );

        await kv.delete(settingsCacheKey);

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Settings updated: currency=${updated.currency}, ` +
                `fiscal_year_start=${updated.fiscal_year_start}, ` +
                `sales_threshold=${updated.sales_threshold}`,
            },
          ],
          structuredContent: updated,
        };
      } catch (err) {
        return toolError(`Could not update settings: ${errorMessage(err)}`);
      }
    },
  );

  // -------------------------------------------------------------------------
  // invite_member  (admin-only)
  // -------------------------------------------------------------------------

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person to this company by email. Creates a pending invitation they accept via " +
        "a signed-in browser session at the server's /accept-invitation page. " +
        "No email is sent — share the accept URL with the invitee yourself. Admin role required.",
      inputSchema: z.object({
        email: z.string().email().max(254).describe("Email address of the person to invite"),
        role: z
          .enum(["member", "admin"])
          .default("member")
          .describe("Role to assign on acceptance"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can invite new members.");
        }

        const { email, role: inviteRole } = input;
        const lowerEmail = email.toLowerCase();

        const existing = await d1
          .prepare(
            `SELECT m.id FROM member m
             JOIN "user" u ON u.id = m.userId
             WHERE m.organizationId = ? AND LOWER(u.email) = ?
             LIMIT 1`,
          )
          .bind(orgId, lowerEmail)
          .first<{ id: string }>();
        if (existing) {
          return toolError(`${email} is already a member of this company.`);
        }

        const pending = await d1
          .prepare(
            `SELECT id FROM invitation
             WHERE organizationId = ? AND LOWER(email) = ? AND status = 'pending'
             LIMIT 1`,
          )
          .bind(orgId, lowerEmail)
          .first<{ id: string }>();
        if (pending) {
          return toolError(
            `A pending invitation for ${email} already exists (ID: ${pending.id}). ` +
              `Share the accept URL: ${baseUrl}/accept-invitation?id=${pending.id}`,
          );
        }

        const invitationId = crypto.randomUUID();
        const now          = new Date().toISOString();
        const expiresAt    = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

        await d1
          .prepare(
            `INSERT INTO invitation
               (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .bind(invitationId, orgId, lowerEmail, inviteRole, expiresAt, now, userId)
          .run();

        const acceptUrl = `${baseUrl}/accept-invitation?id=${invitationId}`;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Invitation created for ${email} (role: ${inviteRole}). ` +
                `Share this URL with them: ${acceptUrl}  ` +
                `The invitation expires at ${expiresAt}.`,
            },
          ],
          structuredContent: {
            invitation_id: invitationId,
            email,
            role: inviteRole,
            expires_at: expiresAt,
            accept_url: acceptUrl,
          },
        };
      } catch (err) {
        return toolError(`Could not invite member: ${errorMessage(err)}`);
      }
    },
  );

  // -------------------------------------------------------------------------
  // link_sso_provider  (admin-only)
  // -------------------------------------------------------------------------

  server.registerTool(
    "link_sso_provider",
    {
      title: "Link an OIDC identity provider",
      description:
        "Register an OIDC identity provider for this company. Staff who authenticate through " +
        "it are automatically added as members. Only one provider per company is supported; " +
        "call unlink_sso_provider before replacing it. The client_secret is stored in the auth " +
        "database — keep the IdP's client registration secure. Admin role required.",
      inputSchema: z.object({
        issuer: z
          .string()
          .url()
          .describe(
            "OIDC issuer URL (e.g. https://accounts.google.com). Discovery runs from " +
              "{issuer}/.well-known/openid-configuration at sign-in time.",
          ),
        domain: z
          .string()
          .min(1)
          .describe(
            "Email domain(s) for this company. Comma-separate multiple domains " +
              "(e.g. acme.com or acme.com,acme.co.uk). Used to route sign-in by email.",
          ),
        client_id: z
          .string()
          .min(1)
          .describe("OAuth 2.0 client ID registered at the identity provider."),
        client_secret: z
          .string()
          .min(1)
          .describe("OAuth 2.0 client secret registered at the identity provider."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can configure the identity provider.");
        }

        const existing = await d1
          .prepare("SELECT id, providerId FROM ssoProvider WHERE organizationId = ? LIMIT 1")
          .bind(orgId)
          .first<{ id: string; providerId: string }>();
        if (existing) {
          return toolError(
            `An SSO provider (${existing.providerId}) is already linked to this company. ` +
              "Call unlink_sso_provider first, then register the new one.",
          );
        }

        const providerId = `${orgId}-oidc`;
        const now        = Date.now();
        const oidcConfig = JSON.stringify({
          clientId:     input.client_id,
          clientSecret: input.client_secret,
        });

        await d1
          .prepare(
            `INSERT INTO ssoProvider
               (id, issuer, oidcConfig, samlConfig, userId, organizationId, providerId, domain, createdAt, updatedAt)
             VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
          )
          .bind(crypto.randomUUID(), input.issuer, oidcConfig, orgId, providerId, input.domain, now, now)
          .run();

        return {
          content: [
            {
              type: "text" as const,
              text:
                `OIDC provider linked. Staff can now sign in using their ${input.domain} email ` +
                `at the server's /sign-in page. Provider ID: ${providerId}.`,
            },
          ],
          structuredContent: {
            provider_id: providerId,
            issuer:      input.issuer,
            domain:      input.domain,
          },
        };
      } catch (err) {
        return toolError(`Could not link SSO provider: ${errorMessage(err)}`);
      }
    },
  );

  // -------------------------------------------------------------------------
  // unlink_sso_provider  (admin-only)
  // -------------------------------------------------------------------------

  server.registerTool(
    "unlink_sso_provider",
    {
      title: "Unlink the OIDC identity provider",
      description:
        "Remove the OIDC identity provider linked to this company. Existing members keep " +
        "their access, but future sign-ins through that IdP will no longer work for new staff. " +
        "Admin role required.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can remove the identity provider.");
        }

        const provider = await d1
          .prepare(
            "SELECT id, providerId, issuer, domain FROM ssoProvider WHERE organizationId = ? LIMIT 1",
          )
          .bind(orgId)
          .first<{ id: string; providerId: string; issuer: string; domain: string }>();

        if (!provider) {
          return toolError("No SSO provider is linked to this company.");
        }

        await d1.prepare("DELETE FROM ssoProvider WHERE id = ?").bind(provider.id).run();

        return {
          content: [
            {
              type: "text" as const,
              text:
                `SSO provider "${provider.providerId}" (issuer: ${provider.issuer}, domain: ${provider.domain}) ` +
                `has been unlinked. Existing members keep their access.`,
            },
          ],
          structuredContent: {
            removed_provider_id: provider.providerId,
            issuer:              provider.issuer,
            domain:              provider.domain,
          },
        };
      } catch (err) {
        return toolError(`Could not unlink SSO provider: ${errorMessage(err)}`);
      }
    },
  );

  // -------------------------------------------------------------------------
  // remove_member  (admin-only)
  // -------------------------------------------------------------------------

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a member from this company by their email address. The person loses access on " +
        "their next MCP call. You cannot remove yourself. Admin role required.",
      inputSchema: z.object({
        email: z
          .string()
          .email()
          .max(254)
          .describe("Email address of the member to remove"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can remove members.");
        }

        const lowerEmail = input.email.toLowerCase();

        const member = await d1
          .prepare(
            `SELECT m.id, m.userId, m.role
             FROM   member m
             JOIN   "user" u ON u.id = m.userId
             WHERE  m.organizationId = ? AND LOWER(u.email) = ?
             LIMIT  1`,
          )
          .bind(orgId, lowerEmail)
          .first<{ id: string; userId: string; role: string }>();

        if (!member) {
          return toolError(`No member with email ${input.email} found in this company.`);
        }

        if (member.userId === userId) {
          return toolError("You cannot remove yourself from the company.");
        }

        await d1.prepare("DELETE FROM member WHERE id = ?").bind(member.id).run();

        return {
          content: [
            {
              type: "text" as const,
              text:
                `${input.email} has been removed from this company. ` +
                `Their access will end on their next request.`,
            },
          ],
          structuredContent: { removed_email: input.email, removed_role: member.role },
        };
      } catch (err) {
        return toolError(`Could not remove member: ${errorMessage(err)}`);
      }
    },
  );
}

# Step 07: Multi-Tenant MCP Servers and Databases

## Live server

https://learn-mcp-step-07.husnainahmed.workers.dev/mcp

## What I built

- **Tenant context module** (`src/tenant.ts`): resolves `orgId`, `role`, and `tier` from D1 on every request by querying the `member` table (LEFT JOIN `tenants` for enterprise routing). Every tool receives this context via closure — no tool accepts a company or user ID as input.
- **Shared vs enterprise routing**: shared-tier companies use the HYPERDRIVE Hyperdrive config pointing at the shared Neon branch; enterprise-tier companies get a dedicated Neon database via a separate Hyperdrive binding, configured in the `tenants` D1 table.
- **Company settings** (`get_company_settings`, `update_company_settings`): stored in Neon under RLS, cached in Workers KV under `org:<orgId>:settings`. Cache is cleared on update. Only admins can update.
- **Member management** (`invite_member`, `remove_member`): admins invite by email; invitees accept at `/accept-invitation?id=<id>` after signing in with a matching email. Removed members lose access on their next request.
- **OIDC SSO config** (`link_sso_provider`, `unlink_sso_provider`): admins link an OIDC identity provider to their org; config is stored in the `ssoProvider` D1 table. The IdP redirect flow requires a Workers-compatible SAML/OIDC library (samlify uses Node.js `fs`); tools work without it.
- **Cross-tenant test suite**: passes for shared-tier isolation — orgB cannot read, write, or reference orgA's data.
- **TENANCY.md**: documents the three isolation models, the shared + enterprise recommendation, and how tenant context flows through every layer.

## Bugs fixed during this step

- `@better-auth/sso` bundles `samlify` which calls `require("fs")` at runtime — not available in Workers. Removed `sso()` plugin; D1 tools work independently.
- `Response.redirect()` requires absolute URLs in Workers — relative paths throw `TypeError: Invalid URL`. Fixed in `/accept-invitation` handler.
- Sign-up didn't redirect back after OAuth: Better Auth redirects to `/sign-in?response_type=code&...&sig=...` (no `callbackURL` param). Fixed by detecting `sig=` and reconstructing `cb` as `/api/auth/oauth2/authorize` + current query string.
- Accept-invitation link with trailing slash (`/accept-invitation/`) returned 404. Fixed by matching both paths.

## Reflection

<!-- Fill in these three lines in your own words before submitting. -->

**What I learned:** 
How multi tenants works, how we connect from D1 and go into either shared DB which is step 1, if we can write then we can do separate schema which is step 2 or separate DB which is step 3 

**What was hard and how I got past it:**
at first i could not understand, it was just a theoratical thing but then i learned and saw how both tenants system and postgres db (neondb) connected with each other with the help of a simple token system

**What I will learn next on my own:**
i will learn more about how we can do deeper into this concept and how an SSO will actually work here. right now it is not complete. but that is my todo

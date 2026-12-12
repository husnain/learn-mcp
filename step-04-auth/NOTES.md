# Step 04: Auth — Notes

## Live server

MCP endpoint: `https://learn-mcp-step-04.learn-mcp-step-01-husnain.workers.dev/mcp`

OAuth discovery: `https://learn-mcp-step-04.learn-mcp-step-01-husnain.workers.dev/.well-known/oauth-authorization-server`

## What I built

- Better Auth with Cloudflare D1 as the auth database
- `mcp()` plugin as the OAuth authorization server (not `oauthProvider()`)
- `cimd()` plugin for Client ID Metadata Document support (the method Claude and ChatGPT use)
- `organization()` plugin so every user belongs to a company with a role (admin or member)
- `jwt()` plugin for token signing
- `/mcp` protected with `requireMcpAuth` — returns `401 WWW-Authenticate` with `resource_metadata=` when no token is present
- Per-user KV key prefix: `org:<orgId>:user:<userId>:note:<id>`
- `list_company_members` tool restricted to admins
- Lazy personal org creation on first sign-in

## Security findings fixed

1. **CIMD redirect refusal** — custom `fetchClientMetadataResource` refuses HTTP 301/302/303/305/306/307/308, passes 304 (cache revalidation) and 200 through, as required by RFC 9728 §4
2. **JWT audience bug** — `requireMcpAuth` options include `resource: "${BETTER_AUTH_URL}/mcp"` to match the `aud` claim
3. **Missing secret guard** — returns 503 for non-localhost requests when `BETTER_AUTH_SECRET` is unset
4. **Open redirect** — `/sign-in?callbackURL=` validated with `isSafeCallbackURL()`; external and protocol-relative URLs rejected

## Tests

26 tests passing:
- Auth infrastructure (401 challenge, sign-in page, consent page)
- Notes CRUD round-trip with structuredContent
- Tenant isolation (user B cannot read user A's note)
- `list_company_members` role enforcement (member gets 403, admin succeeds)
- CIMD redirect handling (9 cases)
- Missing secret guard
- Open redirect protection

## Connecting

1. Add a custom connector in Claude at **Settings → Connectors → Add custom connector**
2. URL: `https://learn-mcp-step-04.learn-mcp-step-01-husnain.workers.dev/mcp`
3. Claude will redirect to the sign-in page; create an account with any email/password
4. Grant access on the consent page


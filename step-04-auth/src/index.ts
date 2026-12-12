import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth } from "./auth";
import { createServer } from "./server";

// ---------------------------------------------------------------------------
// Security helpers
// ---------------------------------------------------------------------------

/**
 * Returns true only for relative paths ("/foo") and same-origin absolute URLs.
 * Rejects protocol-relative URLs ("//evil.com") and cross-origin URLs.
 * Used to prevent open redirect on the sign-in page's callbackURL parameter.
 */
function isSafeCallbackURL(cb: string, origin: string): boolean {
  if (cb.startsWith("/") && !cb.startsWith("//")) return true;
  try {
    return new URL(cb).origin === origin;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Minimal sign-in page (served at /sign-in)
// ---------------------------------------------------------------------------

function signInPage(callbackURL: string): Response {
  const cb = JSON.stringify(callbackURL);
  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sign in — Stockroom</title>
<style>
  body { font-family: system-ui; max-width: 360px; margin: 4rem auto; padding: 1rem }
  input { display: block; width: 100%; margin: .5rem 0; padding: .5rem; box-sizing: border-box }
  button { padding: .5rem 1rem; cursor: pointer }
  .error { color: red; margin-bottom: .5rem }
</style>
</head>
<body>
<h2>Sign in to Stockroom</h2>
<div id="err" class="error"></div>
<form id="f">
  <input name="email" type="email" placeholder="Email" required autofocus />
  <input name="password" type="password" placeholder="Password" required />
  <button type="submit">Sign in</button>
</form>
<script>
const cb = ${cb};
document.getElementById("f").addEventListener("submit", async e => {
  e.preventDefault();
  const { email, password } = Object.fromEntries(new FormData(e.target));
  const r = await fetch("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, callbackURL: cb }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { location.href = j.url || cb; }
  else { document.getElementById("err").textContent = j.message || "Sign-in failed"; }
});
</script>
</body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

// ---------------------------------------------------------------------------
// Minimal OAuth consent page (served at /consent)
// ---------------------------------------------------------------------------

function consentPage(params: URLSearchParams): Response {
  const clientId = JSON.stringify(params.get("client_id") ?? "");
  const scope = JSON.stringify(params.get("scope") ?? "");
  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Authorize — Stockroom</title>
<style>
  body { font-family: system-ui; max-width: 400px; margin: 4rem auto; padding: 1rem }
  .scope { background: #f5f5f5; padding: .4rem .6rem; margin: .25rem 0; border-radius: 4px }
  .btns { display: flex; gap: 1rem; margin-top: 1rem }
  button { padding: .5rem 1.5rem; cursor: pointer }
  .error { color: red }
</style>
</head>
<body>
<h2>Authorize access</h2>
<p><strong id="cid"></strong> is requesting access to your Stockroom account.</p>
<p>Scopes requested:</p>
<div id="scopes"></div>
<div class="btns">
  <button id="allow">Allow</button>
  <button id="deny">Deny</button>
</div>
<div id="err" class="error"></div>
<script>
const clientId = ${clientId};
const scope = ${scope};
// Better Auth's consent endpoint requires the full query string of this page
// so it can look up the pending authorization request (the "oauth_query" param).
const oauthQuery = window.location.search;
document.getElementById("cid").textContent = clientId;
(scope || "").split(" ").filter(Boolean).forEach(s => {
  const d = document.createElement("div"); d.className = "scope"; d.textContent = s;
  document.getElementById("scopes").appendChild(d);
});
async function consent(accept) {
  const r = await fetch("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accept, oauth_query: oauthQuery }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.url) { location.href = j.url; }
  else { document.getElementById("err").textContent = accept ? "Authorization failed" : "Denied"; }
}
document.getElementById("allow").addEventListener("click", () => consent(true));
document.getElementById("deny").addEventListener("click", () => consent(false));
</script>
</body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

// ---------------------------------------------------------------------------
// Tenant context: resolve org and role from D1 for a verified userId.
// If no membership exists yet (first sign-in), a personal org is created.
// ---------------------------------------------------------------------------

interface TenantCtx {
  orgId: string;
  role: string;
}

async function resolveTenant(env: Env, userId: string): Promise<TenantCtx> {
  const row = await env.AUTH
    .prepare("SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1")
    .bind(userId)
    .first<{ organizationId: string; role: string }>();

  if (row) return { orgId: row.organizationId, role: row.role };

  // No membership — create a personal org for this user on first access.
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH.batch([
    env.AUTH
      .prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
      .bind(orgId, "My Workspace", `user-${userId}`, now),
    env.AUTH
      .prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(memberId, orgId, userId, "admin", now),
  ]);
  return { orgId, role: "admin" };
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Fail fast if the signing secret is missing on a non-local host.
    // The fallback below is intentionally public; using it in production means every
    // JWT would be signed with a known key — anyone who reads the source could forge tokens.
    // Local dev (localhost) and Miniflare tests are exempt because secrets are not
    // available in those environments, and the Worker is not reachable from the internet.
    if (
      !env.BETTER_AUTH_SECRET &&
      url.hostname !== "localhost" &&
      url.hostname !== "127.0.0.1"
    ) {
      return new Response(
        JSON.stringify({ error: "BETTER_AUTH_SECRET is not configured" }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }

    // Fall back to derived values when secrets are unset (Miniflare tests / local dev).
    const authEnv: Env = {
      ...env,
      BETTER_AUTH_URL: env.BETTER_AUTH_URL || `${url.protocol}//${url.host}`,
      // Test-only fallback: safe because localhost is not internet-reachable and
      // the guard above blocks any non-localhost request without a real secret.
      BETTER_AUTH_SECRET:
        env.BETTER_AUTH_SECRET || "test-only-fallback-secret-32chars",
    };
    const auth = createAuth(authEnv);

    // Better Auth handles all /api/auth/** routes and OAuth discovery endpoints.
    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/oauth")
    ) {
      return auth.handler(request);
    }

    // Minimal sign-in page served by this Worker (OAuth loginPage).
    if (url.pathname === "/sign-in") {
      const raw = url.searchParams.get("callbackURL") ?? "/";
      // Reject cross-origin callbackURLs to prevent open redirect.
      const cb = isSafeCallbackURL(raw, url.origin) ? raw : "/";
      return signInPage(cb);
    }

    // Minimal OAuth consent page (OAuth consentPage).
    if (url.pathname === "/consent") {
      return consentPage(url.searchParams);
    }

    // Protected MCP endpoint — requires a valid Bearer token.
    if (url.pathname === "/mcp") {
      // resource must match the aud claim the mcp() plugin bakes into access tokens.
      // Without this, every authenticated request fails the audience check.
      return requireMcpAuth(auth, async (req, claims) => {
        // JWTPayload.sub is typed string | undefined. Better Auth always sets it,
        // but we guard explicitly rather than using ! so a malformed token cannot
        // reach the D1 query with an undefined userId.
        const userId = claims.sub;
        if (!userId) {
          return new Response(
            JSON.stringify({ error: "Token missing sub claim" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
        // orgId is derived from the authenticated identity (claims.sub), never from
        // a tool argument. Role is re-queried on every request so revocations take
        // effect immediately.
        const tenant = await resolveTenant(authEnv, userId);

        // Create a per-request MCP handler with this user's context.
        // Per-user scoping is correct: notifications must not cross user boundaries.
        let notify: ServerNotifier | undefined;
        const mcpHandler = createMcpHandler(
          () => createServer(env, notify!, userId, tenant.orgId, tenant.role),
          { route: "/mcp" },
        );
        notify = mcpHandler.notify;

        return mcpHandler(req, env, ctx);
      }, { resource: `${authEnv.BETTER_AUTH_URL}/mcp` })(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

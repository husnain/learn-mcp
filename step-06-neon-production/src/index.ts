import { createMcpHandler } from "agents/mcp/server";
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
<title>Stockroom</title>
<style>
  *, *::before, *::after { box-sizing: border-box }
  body { font-family: system-ui, sans-serif; background: #f5f5f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0 }
  .box { background: #fff; border-radius: 10px; padding: 2rem; width: 340px; box-shadow: 0 2px 12px rgba(0,0,0,.1) }
  h2 { margin: 0 0 1.5rem; font-size: 1.3rem; text-align: center }
  .tabs { display: flex; border-bottom: 2px solid #eee; margin-bottom: 1.25rem }
  .tab { flex: 1; padding: .6rem; background: none; border: none; cursor: pointer; font-size: .95rem; color: #666; border-bottom: 2px solid transparent; margin-bottom: -2px }
  .tab.active { color: #000; border-bottom-color: #000; font-weight: 600 }
  .panel { display: none }
  .panel.active { display: block }
  input { display: block; width: 100%; padding: .55rem .7rem; margin: .4rem 0; border: 1px solid #ccc; border-radius: 6px; font-size: .95rem }
  input:focus { outline: 2px solid #000; border-color: transparent }
  button[type=submit] { display: block; width: 100%; padding: .65rem; margin-top: .75rem; background: #000; color: #fff; border: none; border-radius: 6px; font-size: .95rem; cursor: pointer }
  button[type=submit]:hover { background: #333 }
  .err { color: #c00; font-size: .85rem; margin-top: .5rem; min-height: 1.1em }
</style>
</head>
<body>
<div class="box">
  <h2>Stockroom</h2>
  <div class="tabs">
    <button class="tab active" data-tab="signin">Sign in</button>
    <button class="tab" data-tab="signup">Create account</button>
  </div>

  <div id="signin" class="panel active">
    <form id="signin-form">
      <input name="email" type="email" placeholder="Email" required autofocus />
      <input name="password" type="password" placeholder="Password" required />
      <button type="submit">Sign in</button>
    </form>
    <div class="err" id="signin-err"></div>
  </div>

  <div id="signup" class="panel">
    <form id="signup-form">
      <input name="name" type="text" placeholder="Full name" required />
      <input name="email" type="email" placeholder="Email" required />
      <input name="password" type="password" placeholder="Password (min 8 chars)" required minlength="8" />
      <button type="submit">Create account</button>
    </form>
    <div class="err" id="signup-err"></div>
  </div>
</div>

<script>
const cb = ${cb};

// Tab switching
document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab, .panel").forEach(el => el.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(btn.dataset.tab).classList.add("active");
  });
});

document.getElementById("signin-form").addEventListener("submit", async e => {
  e.preventDefault();
  document.getElementById("signin-err").textContent = "";
  const { email, password } = Object.fromEntries(new FormData(e.target));
  const r = await fetch("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, callbackURL: cb }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { location.href = j.url || cb || "/"; }
  else { document.getElementById("signin-err").textContent = j.message || "Sign-in failed"; }
});

document.getElementById("signup-form").addEventListener("submit", async e => {
  e.preventDefault();
  document.getElementById("signup-err").textContent = "";
  const { name, email, password } = Object.fromEntries(new FormData(e.target));
  const r = await fetch("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password, callbackURL: cb }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { location.href = j.url || cb || "/"; }
  else { document.getElementById("signup-err").textContent = j.message || "Sign-up failed"; }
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
      BETTER_AUTH_SECRET:
        env.BETTER_AUTH_SECRET || "test-only-fallback-secret-32chars",
    };
    const auth = createAuth(authEnv);

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/oauth")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/sign-in") {
      const raw = url.searchParams.get("callbackURL") ?? "/";
      const cb = isSafeCallbackURL(raw, url.origin) ? raw : "/";
      return signInPage(cb);
    }

    if (url.pathname === "/consent") {
      return consentPage(url.searchParams);
    }

    if (url.pathname === "/mcp") {
      return requireMcpAuth(auth, async (req, claims) => {
        const userId = claims.sub;
        if (!userId) {
          return new Response(
            JSON.stringify({ error: "Token missing sub claim" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
        const tenant = await resolveTenant(authEnv, userId);

        const mcpHandler = createMcpHandler(
          () => createServer(env, userId, tenant.orgId, tenant.role),
          { route: "/mcp" },
        );

        return mcpHandler(req, env, ctx);
      }, { resource: `${authEnv.BETTER_AUTH_URL}/mcp` })(request);
    }

    if (url.pathname === "/") {
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Stockroom</title>
<style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
.box{background:#fff;border-radius:10px;padding:2rem 2.5rem;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.1)}
h2{margin:0 0 .5rem}p{color:#555;margin:0}</style></head>
<body><div class="box"><h2>&#10003; Signed in</h2><p>You can close this tab and return to Claude.</p></div></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import { createAuth } from "./auth";
import { createServer } from "./server";
import { resolveTenant } from "./tenant";
import { processImportMessage, processDlqMessage } from "./import-consumer";
import type { OrderImportMessage } from "./tools/import";

// Must match the deadLetterQueue name in cloudflare.config.ts.
// Update this string when copying the step (the step number is part of the name).
const ORDER_IMPORTS_DLQ = "learn-mcp-step-14-order-imports-dlq";

// Re-export named classes so the Worker runtime can register them.
// cloudflare.config.ts declares each in worker.exports; names must match.
export { UserState } from "./user-state";
export { SalesReportWorkflow } from "./workflows/sales-report";
export { GenerateSalesReportWorkflow } from "./workflows/generate-sales-report";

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
    <button class="tab" data-tab="sso">Company SSO</button>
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

  <div id="sso" class="panel">
    <p style="font-size:.85rem;color:#555;margin:.25rem 0 .75rem">SSO IdP redirect is not available in this deployment — the <code>samlify</code> dependency requires Node.js <code>fs</code>, which is unavailable in Cloudflare Workers. Use the <strong>link_sso_provider</strong> tool to record your OIDC provider, and sign in with email above.</p>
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
// Accept-invitation page (served at /accept-invitation?id=<id>)
//
// Security model: sign-in proves email ownership. Only a user whose account
// email exactly matches the invitation email (case-insensitive) may accept.
// No invitation email is sent by the server — the inviter shares the URL
// out-of-band. See TENANCY.md § "Invitation acceptance limits" for details.
// ---------------------------------------------------------------------------

type BetterAuthSession = { user: { id: string; email: string; name: string } };

async function handleAcceptInvitation(
  request: Request,
  auth: ReturnType<typeof import("./auth").createAuth>,
  d1: D1Database,
): Promise<Response> {
  const url = new URL(request.url);

  // GET: show confirmation page or redirect to sign-in.
  if (request.method === "GET") {
    const id = url.searchParams.get("id");
    if (!id) {
      return new Response("Missing invitation id", { status: 400 });
    }

    const session = (await auth.api.getSession({ headers: request.headers })) as BetterAuthSession | null;
    if (!session) {
      const cb = `/accept-invitation?id=${encodeURIComponent(id)}`;
      return Response.redirect(`${url.origin}/sign-in?callbackURL=${encodeURIComponent(cb)}`, 302);
    }

    const inv = await d1
      .prepare("SELECT id, email, role, organizationId, expiresAt, status FROM invitation WHERE id = ? LIMIT 1")
      .bind(id)
      .first<{ id: string; email: string; role: string; organizationId: string; expiresAt: string; status: string }>();

    if (!inv) return new Response("Invitation not found", { status: 404 });
    if (inv.status !== "pending") {
      return new Response(`Invitation already ${inv.status}.`, { status: 409 });
    }
    if (new Date(inv.expiresAt) < new Date()) {
      return new Response("Invitation has expired.", { status: 410 });
    }

    const org = await d1
      .prepare("SELECT name FROM organization WHERE id = ? LIMIT 1")
      .bind(inv.organizationId)
      .first<{ name: string }>();

    if (session.user.email.toLowerCase() !== inv.email.toLowerCase()) {
      const html = `<!DOCTYPE html><html><head><title>Invitation Mismatch</title></head><body>
<h2>Wrong account</h2>
<p>This invitation is for <strong>${inv.email}</strong>, but you are signed in as <strong>${session.user.email}</strong>.</p>
<p>Please sign in with the correct account to accept this invitation.</p>
</body></html>`;
      return new Response(html, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    const orgName = org?.name ?? inv.organizationId;
    const idJson  = JSON.stringify(id);
    const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Accept Invitation — Stockroom</title>
<style>
  body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
  .box{background:#fff;border-radius:10px;padding:2rem 2.5rem;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:420px}
  h2{margin:0 0 1rem}p{color:#555;margin:.5rem 0}
  button{padding:.65rem 1.5rem;margin-top:1rem;background:#000;color:#fff;border:none;border-radius:6px;font-size:.95rem;cursor:pointer}
  button:hover{background:#333}
</style></head>
<body><div class="box">
<h2>Join ${orgName}</h2>
<p>You are signed in as <strong>${session.user.email}</strong>.</p>
<p>You have been invited to join <strong>${orgName}</strong> as a <strong>${inv.role}</strong>.</p>
<form method="POST" action="/accept-invitation">
  <input type="hidden" name="id" value=${idJson}>
  <button type="submit">Accept invitation</button>
</form>
</div></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // POST: process acceptance.
  if (request.method === "POST") {
    const session = (await auth.api.getSession({ headers: request.headers })) as BetterAuthSession | null;
    if (!session) {
      return Response.redirect(`${url.origin}/sign-in`, 302);
    }

    let id: string | undefined;
    try {
      const form = await request.formData();
      id = form.get("id")?.toString();
    } catch {
      return new Response("Invalid form data", { status: 400 });
    }
    if (!id) return new Response("Missing invitation id", { status: 400 });

    const inv = await d1
      .prepare("SELECT id, email, role, organizationId, expiresAt, status FROM invitation WHERE id = ? LIMIT 1")
      .bind(id)
      .first<{ id: string; email: string; role: string; organizationId: string; expiresAt: string; status: string }>();

    if (!inv)                                       return new Response("Invitation not found", { status: 404 });
    if (inv.status !== "pending")                   return new Response(`Invitation already ${inv.status}.`, { status: 409 });
    if (new Date(inv.expiresAt) < new Date())       return new Response("Invitation has expired.", { status: 410 });
    if (session.user.email.toLowerCase() !== inv.email.toLowerCase()) {
      return new Response(
        `This invitation is for ${inv.email}, not ${session.user.email}.`,
        { status: 403 },
      );
    }

    // Guard: user must not already be a member.
    const already = await d1
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
      .bind(inv.organizationId, session.user.id)
      .first<{ id: string }>();
    if (already) {
      return new Response("You are already a member of this company.", { status: 409 });
    }

    const memberId = crypto.randomUUID();
    const now      = new Date().toISOString();
    await d1.batch([
      d1.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind(memberId, inv.organizationId, session.user.id, inv.role, now),
      d1.prepare(
        "UPDATE invitation SET status = 'accepted' WHERE id = ?",
      ).bind(id),
    ]);

    return new Response(
      `<!DOCTYPE html><html><head><title>Welcome</title>
<style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
.box{background:#fff;border-radius:10px;padding:2rem 2.5rem;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.1)}</style></head>
<body><div class="box"><h2>&#10003; Joined</h2>
<p>You have joined the company as a <strong>${inv.role}</strong>.</p>
<p>Reconnect to this server in Claude to start using it.</p></div></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }

  return new Response("Method not allowed", { status: 405 });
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
      // Better Auth may redirect here in two ways:
      // 1. With ?callbackURL=<url> (manual redirects, older clients)
      // 2. With the full OAuth params in the query string (?sig=...) — no callbackURL
      //    In this case, the callback is /api/auth/oauth2/authorize + current query string.
      let cb: string;
      const rawCallback = url.searchParams.get("callbackURL");
      if (rawCallback) {
        cb = isSafeCallbackURL(rawCallback, url.origin) ? rawCallback : "/";
      } else if (url.searchParams.has("sig")) {
        cb = `/api/auth/oauth2/authorize${url.search}`;
      } else {
        cb = "/";
      }
      return signInPage(cb);
    }

    if (url.pathname === "/consent") {
      return consentPage(url.searchParams);
    }

    if (url.pathname === "/accept-invitation" || url.pathname === "/accept-invitation/") {
      return handleAcceptInvitation(request, auth, authEnv.AUTH);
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
        const tenant = await resolveTenant(authEnv.AUTH, userId);
        if (!tenant) {
          return new Response(
            JSON.stringify({ error: "Not a member of any organization" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }

        const mcpHandler = createMcpHandler(
          () => createServer(env, tenant),
          { route: "/mcp" },
        );

        return mcpHandler(req, env, ctx);
      }, { resource: `${authEnv.BETTER_AUTH_URL}/mcp` })(request);
    }

    if (url.pathname === "/sign-out") {
      const done = url.searchParams.has("done");
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Sign out — Stockroom</title>
<style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
.box{background:#fff;border-radius:10px;padding:2rem 2.5rem;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.1);width:320px}
h2{margin:0 0 .75rem}p{color:#555;margin:0 0 1.25rem}
button,a.btn{display:inline-block;padding:.6rem 1.5rem;background:#000;color:#fff;border:none;border-radius:6px;font-size:.95rem;cursor:pointer;text-decoration:none}
button:hover,a.btn:hover{background:#333}
a.secondary{color:#555;font-size:.85rem;display:block;margin-top:.75rem}</style></head>
<body><div class="box">
${done
  ? `<h2>Signed out</h2>
     <p>You have been signed out of Stockroom.</p>
     <a class="btn" href="/sign-in">Sign in again</a>`
  : `<h2>Sign out?</h2>
     <p>This will end your Stockroom session.</p>
     <form id="f">
       <button type="submit">Sign out</button>
     </form>
     <a class="secondary" href="/">Cancel</a>
     <script>
     document.getElementById("f").addEventListener("submit", async e => {
       e.preventDefault();
       await fetch("/api/auth/sign-out", { method: "POST", credentials: "include" });
       location.href = "/sign-out?done=1";
     });
     </script>`}
</div></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    if (url.pathname === "/") {
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Stockroom</title>
<style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
.box{background:#fff;border-radius:10px;padding:2rem 2.5rem;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.1)}
h2{margin:0 0 .5rem}p{color:#555;margin:0 0 1rem}
a{color:#555;font-size:.85rem}</style></head>
<body><div class="box"><h2>&#10003; Signed in</h2><p>You can close this tab and return to Claude.</p>
<a href="/sign-out">Sign out</a></div></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },

  // Queue consumers: route by batch.queue to the right handler.
  // Each handler calls msg.ack() or msg.retry() internally per message.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (batch.queue === ORDER_IMPORTS_DLQ) {
      for (const msg of batch.messages) {
        await processDlqMessage(msg as Message<OrderImportMessage>, env);
      }
    } else {
      for (const msg of batch.messages) {
        await processImportMessage(msg as Message<OrderImportMessage>, env);
      }
    }
  },
} satisfies ExportedHandler<Env>;

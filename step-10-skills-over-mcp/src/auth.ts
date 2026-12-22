import { betterAuth } from "better-auth";
import { organization, jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Fetches a CIMD document. Exported so the redirect-refusal logic can be tested directly.
 *
 * RFC 9728 §4 requires the client to refuse redirect chains: an attacker who controls
 * a redirect destination could substitute their own metadata. 304 Not Modified is NOT
 * a redirect — it is a cache-revalidation response sent when the server has nothing new
 * to say after an If-None-Match request; passing it through lets the caller use its cache.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const res = await fetch(input as Parameters<typeof fetch>[0], {
    ...init,
    redirect: "manual",
  });
  // Allow 304 Not Modified (cache revalidation); reject all true redirects.
  // In Cloudflare Workers, redirect:"manual" returns 3xx responses directly (no opaque type).
  if (res.status >= 301 && res.status <= 308 && res.status !== 304) {
    throw new Error(`CIMD fetch refused redirect: HTTP ${res.status}`);
  }
  return res;
};

export function createAuth(env: Env) {
  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: env.AUTH,
    // Allow Google's domains as trusted origins so Gemini/AI Studio can
    // register with a cross-origin jwks_uri and redirect_uri.
    // - *.gstatic.com: Gemini's actual jwks_uri host (client assertion key)
    // - *.googleusercontent.com: Gemini's redirect_uri host
    // - *.google.com / *.googleapis.com: client_id and discovery origins
    trustedOrigins: [
      "*.google.com",
      "*.googleapis.com",
      "*.gstatic.com",
      "*.googleusercontent.com",
    ],
    emailAndPassword: { enabled: true },
    plugins: [
      jwt(),
      mcp({
        resource: `${env.BETTER_AUTH_URL}/mcp`,
        loginPage: "/sign-in",
        consentPage: "/consent",
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        // Google AI Studio / Gemini: client_id is on *.google.com but jwks_uri
        // is on *.googleapis.com (different origin → rejected by default).
        // Allow it only when both sides are unambiguously Google domains.
        // For CIMD clients: allow cross-origin jwks_uri when both client_id
        // and jwks_uri are on Google domains (*.google.com or *.googleapis.com).
        isCrossOriginJwksUriAllowed: ({ clientId, jwksUri }) => {
          const isGoogleHost = (h: string) =>
            h.endsWith(".google.com") ||
            h.endsWith(".googleapis.com") ||
            h.endsWith(".gstatic.com") ||
            h.endsWith(".googleusercontent.com");
          return (
            isGoogleHost(new URL(clientId).hostname) &&
            isGoogleHost(new URL(jwksUri).hostname)
          );
        },
      }),
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: "admin",
        // Email invitations are out of scope for this step.
        sendInvitationEmail: async () => {},
      }),
      // Note: @better-auth/sso's sso() plugin is intentionally NOT registered
      // here. Its samlify dependency calls require("fs") which is unavailable
      // in Cloudflare Workers. The link_sso_provider / unlink_sso_provider tools
      // write to the ssoProvider D1 table directly, so OIDC provider config
      // survives without the plugin's HTTP handler. The /api/auth/sign-in/sso
      // redirect endpoint is not available in this deployment.
      // See TENANCY.md § "Org-level SSO" for the full story.
    ],
  });
}

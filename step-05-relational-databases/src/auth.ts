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
      }),
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: "admin",
        // Email invitations are out of scope for this step.
        sendInvitationEmail: async () => {},
      }),
    ],
  });
}

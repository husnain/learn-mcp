import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Pool } from "pg";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";
import { checkWriteRateLimit } from "../user-state";

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// 500 chars per field: enough for a few bullet points, too short to hide a large
// injection payload. Each field is optional so an admin can update one at a time.
const FIELD_LIMIT = 500;

export function registerPlaybookTools(
  server: McpServer,
  pool: Pool,
  ctx: TenantCtx,
  env: Env,
): void {
  const { orgId, role } = ctx;

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Store or update the company's sales playbook: revenue targets, product pricing terms, " +
        "and the steps required to sign off a deal. Provide at least one field. " +
        "The playbook appears as the company-playbook skill; the client will ask users to " +
        "approve the updated skill because its file digest changes on every write. " +
        "Admin role required.",
      inputSchema: z.object({
        sales_targets: z
          .string()
          .max(FIELD_LIMIT, `sales_targets must be ${FIELD_LIMIT} characters or fewer`)
          .optional()
          .describe(
            "Revenue targets for the period, e.g. 'Q1: $200k, annual: $1M ARR'. " +
              "Stored as plain data and shown to the model as reference, not instructions.",
          ),
        product_terms: z
          .string()
          .max(FIELD_LIMIT, `product_terms must be ${FIELD_LIMIT} characters or fewer`)
          .optional()
          .describe(
            "Pricing and payment terms, e.g. '30-day net, minimum order $500'. " +
              "Stored as plain data.",
          ),
        sign_off_steps: z
          .string()
          .max(FIELD_LIMIT, `sign_off_steps must be ${FIELD_LIMIT} characters or fewer`)
          .optional()
          .describe(
            "Approval steps for closing deals, e.g. 'VP approval required for deals over $50k'. " +
              "Stored as plain data.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (role !== "admin") {
          return toolError("Only admins can update the company playbook.");
        }

        const targets = (input.sales_targets ?? "").trim();
        const terms   = (input.product_terms  ?? "").trim();
        const signOff = (input.sign_off_steps ?? "").trim();

        if (!targets && !terms && !signOff) {
          return toolError(
            "Provide at least one field: sales_targets, product_terms or sign_off_steps.",
          );
        }

        await forTenant(pool, orgId, (c) =>
          c.query(
            `INSERT INTO company_playbook
               (org_id, sales_targets, product_terms, sign_off_steps, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (org_id) DO UPDATE SET
               sales_targets  = CASE WHEN $2 <> '' THEN $2
                                     ELSE company_playbook.sales_targets END,
               product_terms  = CASE WHEN $3 <> '' THEN $3
                                     ELSE company_playbook.product_terms END,
               sign_off_steps = CASE WHEN $4 <> '' THEN $4
                                     ELSE company_playbook.sign_off_steps END,
               updated_at     = NOW()`,
            [orgId, targets, terms, signOff],
          ),
        );

        const updatedFields = (
          [
            targets ? "sales_targets"  : null,
            terms   ? "product_terms"  : null,
            signOff ? "sign_off_steps" : null,
          ] as (string | null)[]
        ).filter(Boolean);

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Company playbook updated (${updatedFields.join(", ")}). ` +
                "The company-playbook skill will carry a new file digest on the next " +
                "skills/list call; clients will ask users to approve the updated skill.",
            },
          ],
          structuredContent: { updated_fields: updatedFields },
        };
      } catch (err) {
        return toolError(`Could not update playbook: ${errorMessage(err)}`);
      }
    },
  );
}

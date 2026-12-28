import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantCtx } from "../tenant";
import type { GenerateReportParams, GeneratedReport, ApprovalPayload } from "../workflows/generate-sales-report";
import { getPool, forTenant } from "../db";

// =============================================================================
// GenerateSalesReportWorkflow tools
//
// Four tools:
//   generate_sales_report         — start the paginated, Neon-persisted workflow
//   get_generated_report_status   — poll workflow status; return full report when done
//   list_reports                  — list saved reports from the reports table
//   approve_report                — admin sends approval event to publish the report
// =============================================================================

// ---------------------------------------------------------------------------
// Zod schemas for the new tools
// ---------------------------------------------------------------------------

const GenerateReportInputSchema = z.object({
  date_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
    .describe("Start of the reporting period (inclusive), e.g. 2026-01-01"),
  date_to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
    .describe("End of the reporting period (inclusive), e.g. 2026-12-31"),
  format: z
    .enum(["summary", "detailed"])
    .default("summary")
    .describe("Report detail level (both return monthly/product/customer breakdowns)"),
});

const GenerateReportStartedSchema = z.object({
  instance_id: z.string(),
  report_id:   z.string(),
  status:      z.literal("queued"),
  message:     z.string(),
});

const MonthTotalSchema = z.object({
  month:      z.string(),
  orderCount: z.number(),
  revenue:    z.string(),
});

const ProductTotalSchema = z.object({
  productId:   z.string(),
  productName: z.string(),
  sku:         z.string(),
  units:       z.number(),
  revenue:     z.string(),
});

const CustomerTotalSchema = z.object({
  customerId:   z.string(),
  customerName: z.string(),
  orderCount:   z.number(),
  spend:        z.string(),
});

const GeneratedReportSchema = z.object({
  reportId:     z.string(),
  orgId:        z.string(),
  dateFrom:     z.string(),
  dateTo:       z.string(),
  format:       z.enum(["summary", "detailed"]),
  generatedAt:  z.string(),
  totals:       z.object({ orderCount: z.number(), totalRevenue: z.string() }),
  byMonth:      z.array(MonthTotalSchema),
  topProducts:  z.array(ProductTotalSchema),
  topCustomers: z.array(CustomerTotalSchema),
});

const GenerateReportStatusSchema = z.object({
  instance_id: z.string(),
  status:      z.string(),
  message:     z.string(),
  report:      GeneratedReportSchema.optional(),
  error:       z.string().optional(),
});

const ReportSummarySchema = z.object({
  reportId:    z.string(),
  dateFrom:    z.string(),
  dateTo:      z.string(),
  format:      z.string(),
  status:      z.string(),
  createdAt:   z.string(),
  completedAt: z.string().nullable(),
});

const ListReportsOutputSchema = z.object({
  reports: z.array(ReportSummarySchema),
  total:   z.number(),
});

// ---------------------------------------------------------------------------
// registerGenerateReportTools
// ---------------------------------------------------------------------------

export function registerGenerateReportTools(
  server:  McpServer,
  env:     Env,
  tenant:  TenantCtx,
): void {
  const pool = getPool(env, tenant.bindingName);

  // -------------------------------------------------------------------------
  // generate_sales_report
  // -------------------------------------------------------------------------
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate sales report",
      description:
        "Start a durable, paginated sales report for a date range. The report reads " +
        "orders from Neon in pages, computes monthly, product and customer totals, and " +
        "saves the result to the reports table so it survives beyond the Workflow run. " +
        "Returns an instance_id — pass it to get_generated_report_status to check " +
        "progress and retrieve results. Each step is checkpointed so the job resumes " +
        "from the last completed step if the Worker restarts.",
      inputSchema:  GenerateReportInputSchema,
      outputSchema: GenerateReportStartedSchema,
      annotations: {
        readOnlyHint:    false,
        destructiveHint: false,
        idempotentHint:  false,
        openWorldHint:   false,
      },
    },
    async ({ date_from, date_to, format }) => {
      const requestId  = crypto.randomUUID();
      // Workflow instance IDs: alphanumeric + hyphens only (no colons).
      const instanceId = `gen-${tenant.orgId}-${requestId}`;

      const params: GenerateReportParams = {
        orgId:       tenant.orgId,
        userId:      tenant.userId,
        requestId,
        bindingName: tenant.bindingName,
        dateFrom:    date_from,
        dateTo:      date_to,
        format:      format ?? "summary",
      };

      try {
        await env.GENERATE_SALES_REPORT_WORKFLOW.create({ id: instanceId, params });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to start report: ${msg}` }],
          isError: true,
        };
      }

      // The report row is created in step 1 of the Workflow; we return the
      // instance_id so the caller can poll with get_generated_report_status.
      const result = GenerateReportStartedSchema.parse({
        instance_id: instanceId,
        report_id:   requestId,
        status:      "queued",
        message:
          `Paginated sales report started for ${date_from} → ${date_to}. ` +
          `Call get_generated_report_status with instance_id to check progress.`,
      });

      return {
        content: [{
          type: "text" as const,
          text: `Paginated report queued (${date_from} → ${date_to}). Instance: ${instanceId}`,
        }],
        structuredContent: result,
      };
    },
  );

  // -------------------------------------------------------------------------
  // get_generated_report_status
  // -------------------------------------------------------------------------
  server.registerTool(
    "get_generated_report_status",
    {
      title: "Get generated report status",
      description:
        "Check the status of a report started with generate_sales_report. " +
        "When status is 'complete' the full report is included, with monthly, " +
        "product and customer totals. The report is also persisted in Neon so " +
        "it can be retrieved later via list_reports even after the Workflow expires.",
      inputSchema: z.object({
        instance_id: z
          .string()
          .min(1)
          .max(120)
          .describe("The instance_id returned by generate_sales_report"),
      }),
      outputSchema: GenerateReportStatusSchema,
      annotations: {
        readOnlyHint:    true,
        destructiveHint: false,
        idempotentHint:  true,
        openWorldHint:   false,
      },
    },
    async ({ instance_id }) => {
      let instance: Awaited<ReturnType<typeof env.GENERATE_SALES_REPORT_WORKFLOW.get>>;
      try {
        instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(instance_id);
      } catch {
        return {
          content: [{
            type: "text" as const,
            text: `No report found with instance_id "${instance_id}". Double-check the ID.`,
          }],
          isError: true,
        };
      }

      const wfStatus = await instance.status();
      const statusMsg: Record<string, string> = {
        queued:          "Report is queued — Workflow has not started yet.",
        running:         "Report is running — pages are being read and aggregated.",
        complete:        "Report is complete.",
        errored:         "Report failed with an error.",
        terminated:      "Report was cancelled.",
        paused:          "Report is paused.",
        waitingForPause: "Report is about to pause.",
        unknown:         "Report status is unknown.",
      };
      const message = statusMsg[wfStatus.status] ?? statusMsg.unknown;

      let report: GeneratedReport | undefined;
      if (wfStatus.status === "complete" && wfStatus.output) {
        const parsed = GeneratedReportSchema.safeParse(wfStatus.output);
        if (parsed.success) report = parsed.data as GeneratedReport;
      }

      let errorMsg: string | undefined;
      if (wfStatus.status === "errored" && wfStatus.error) {
        errorMsg = `${wfStatus.error.name}: ${wfStatus.error.message}`;
      }

      const result = GenerateReportStatusSchema.parse({
        instance_id,
        status:  wfStatus.status,
        message,
        ...(report   ? { report }          : {}),
        ...(errorMsg ? { error: errorMsg } : {}),
      });

      const summary = report
        ? `Report complete: ${report.totals.orderCount} orders, revenue ${report.totals.totalRevenue} ` +
          `(${report.dateFrom} → ${report.dateTo}, ${report.byMonth.length} months).`
        : `Report ${wfStatus.status}. ${message}`;

      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: result,
      };
    },
  );

  // -------------------------------------------------------------------------
  // list_reports
  // -------------------------------------------------------------------------
  server.registerTool(
    "list_reports",
    {
      title: "List saved reports",
      description:
        "List the most recent saved sales reports for your company from the reports " +
        "table. Reports are saved by generate_sales_report when complete. Each entry " +
        "includes the date range, format, status and completion time. Use the report_id " +
        "to retrieve the full data from the reports table if needed.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of reports to return (1–50, default 20)"),
      }),
      outputSchema: ListReportsOutputSchema,
      annotations: {
        readOnlyHint:    true,
        destructiveHint: false,
        idempotentHint:  true,
        openWorldHint:   false,
      },
    },
    async ({ limit }) => {
      const rows = await forTenant(pool, tenant.orgId, async (client) => {
        const { rows: r } = await client.query<{
          id:           string;
          date_from:    string;
          date_to:      string;
          format:       string;
          status:       string;
          created_at:   string;
          completed_at: string | null;
        }>(
          `SELECT id, date_from::text, date_to::text, format, status,
                  created_at::text, completed_at::text
           FROM   reports
           WHERE  org_id = $1
           ORDER BY created_at DESC
           LIMIT  $2`,
          [tenant.orgId, limit],
        );
        return r;
      });

      const reports = rows.map((r) =>
        ReportSummarySchema.parse({
          reportId:    r.id,
          dateFrom:    r.date_from,
          dateTo:      r.date_to,
          format:      r.format,
          status:      r.status,
          createdAt:   r.created_at,
          completedAt: r.completed_at ?? null,
        }),
      );

      const result = ListReportsOutputSchema.parse({ reports, total: reports.length });

      const summary =
        reports.length === 0
          ? "No saved reports found. Use generate_sales_report to create one."
          : `${reports.length} report(s) found. Most recent: ${reports[0].dateFrom} → ${reports[0].dateTo} (${reports[0].status}).`;

      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: result,
      };
    },
  );

  // -------------------------------------------------------------------------
  // approve_report
  //
  // Sends a "report-approved" event to the Workflow instance identified by
  // instance_id.  The Workflow is waiting at step.waitForEvent("await-approval")
  // after completing the aggregation and saving the report to Neon.
  //
  // Access control — two layers:
  //   1. Pre-flight (here): reject immediately if the caller's current role is
  //      not admin or owner.  Fast and cheap.
  //   2. Live re-check (inside the Workflow's "publish report" step): re-query
  //      D1 right before the UPDATE so a role change that happened between this
  //      call and when the step executes is caught.  AGENTS.md requires this.
  //
  // Tenant isolation: instance_id encodes the company via "gen-<orgId>-" prefix.
  // Any ID without that prefix returns a generic "not found".
  //
  // Annotations:
  //   readOnlyHint: false  — triggers a Workflow state change
  //   destructiveHint: false — does not delete anything
  //   idempotentHint: false — sending the event twice would resume a workflow
  //     that is no longer waiting (second sendEvent is a no-op in Cloudflare,
  //     but the intent is a one-time action)
  //   openWorldHint: false — bounded to this company's instances
  // -------------------------------------------------------------------------
  server.registerTool(
    "approve_report",
    {
      title: "Approve report for publishing",
      description:
        "Approve a completed sales report so it is published. Only company admins " +
        "and owners may approve. The report's Workflow must be in 'waiting' status " +
        "(it finished generating but has not yet been approved). " +
        "Before publishing, the Workflow re-checks in the database that you are still " +
        "an admin and that the person who requested the report is still a member; if " +
        "either check fails the report is refused with a clear reason. " +
        "Use list_reports to find the instance_id of a completed report.",
      inputSchema: z.object({
        instance_id: z
          .string()
          .min(1)
          .max(120)
          .describe("The instance_id returned by generate_sales_report"),
      }),
      annotations: {
        readOnlyHint:    false,
        destructiveHint: false,
        idempotentHint:  false,
        openWorldHint:   false,
      },
    },
    async ({ instance_id }) => {
      // ---- Layer 1 role check (pre-flight) ----------------------------------
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return {
          content: [{
            type: "text" as const,
            text: "Only company admins can approve reports. Your current role is " +
                  `"${tenant.role}".`,
          }],
          isError: true,
        };
      }

      // ---- Tenant isolation -------------------------------------------------
      const ownPrefix = `gen-${tenant.orgId}-`;
      if (!instance_id.startsWith(ownPrefix)) {
        return {
          content: [{ type: "text" as const, text: `No report found with instance_id "${instance_id}".` }],
          isError: true,
        };
      }

      // ---- Send approval event ----------------------------------------------
      let instance: Awaited<ReturnType<typeof env.GENERATE_SALES_REPORT_WORKFLOW.get>>;
      try {
        instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(instance_id);
      } catch {
        return {
          content: [{ type: "text" as const, text: `No report found with instance_id "${instance_id}".` }],
          isError: true,
        };
      }

      const payload: ApprovalPayload = {
        approverId:   tenant.userId,
        approverRole: tenant.role,
      };

      await instance.sendEvent({ type: "report-approved", payload });

      return {
        content: [{
          type: "text" as const,
          text:
            `Approval sent for report ${instance_id}. ` +
            `The Workflow will now re-verify your admin status and the requester's ` +
            `membership in the database before publishing. ` +
            `Check get_generated_report_status in a moment — status will become ` +
            `"complete" (Workflow done) and the reports table row will show "published".`,
        }],
        structuredContent: {
          instance_id,
          approved_by: tenant.userId,
          status: "approval_sent",
        },
      };
    },
  );
}

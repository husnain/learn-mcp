import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantCtx } from "../tenant";
import { resolveTenant } from "../tenant";
import type { SalesReportParams, SalesReport } from "../workflows/sales-report";
import type { GenerateReportParams, GeneratedReport } from "../workflows/generate-sales-report";
import {
  LARGE_RANGE_DAYS,
  CONFIRMATION_PROGRESS,
  CONFIRM_CTX_KV_SUFFIX,
  CONFIRM_EVENT_TYPE,
  PROGRESS_TTL_SECS,
  type ConfirmationContext,
} from "../workflows/generate-sales-report";
import { getPool, forTenant } from "../db";
import type { CreateTaskResult } from "@modelcontextprotocol/core/ext/tasks";
import taskStatusHtml from "../widgets-dist/task-status.html?raw";

const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

// ---------------------------------------------------------------------------
// Schemas — start_sales_report
// ---------------------------------------------------------------------------

const StartReportInputSchema = z.object({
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
    .describe("Report format — both levels return totals, by-status, top products and top customers"),
});

const ReportStartedSchema = z.object({
  run_id:   z.string().describe("Pass this to get_report_status to check progress"),
  status:   z.literal("queued"),
  date_from: z.string(),
  date_to:   z.string(),
});

// ---------------------------------------------------------------------------
// Schemas — get_report_status
// ---------------------------------------------------------------------------

const GetReportStatusInputSchema = z.object({
  run_id: z
    .string()
    .min(1)
    .max(120)
    .describe("The run_id returned by start_sales_report"),
});

// Short summary returned when the report is complete — just the top-line
// numbers, not the full dataset.  The model can call generate_sales_report
// and get_generated_report_status for the full monthly/product breakdown.
// Named SalesReportSummarySchema to avoid a name clash with the schema of
// the same conceptual shape used by registerGenerateReportTools below.
const SalesReportSummarySchema = z.object({
  date_from:     z.string(),
  date_to:       z.string(),
  order_count:   z.number(),
  total_revenue: z.string(),
  top_product:   z.object({ name: z.string(), revenue: z.string() }).optional(),
  top_customer:  z.object({ name: z.string(), spend:   z.string() }).optional(),
});

const ReportStatusSchema = z.object({
  run_id:        z.string(),
  status:        z.string().describe("queued | running | complete | errored | terminated"),
  current_step:  z.string().describe("Name of the step currently executing, or the lifecycle status if not yet started"),
  error:         z.string().optional().describe("Set when status is 'errored'"),
  summary:       SalesReportSummarySchema.optional().describe("Set when status is 'complete'"),
});

// ---------------------------------------------------------------------------
// registerReportTools
// ---------------------------------------------------------------------------

export function registerReportTools(
  server: McpServer,
  env:    Env,
  tenant: TenantCtx,
): void {

  // -------------------------------------------------------------------------
  // start_sales_report
  //
  // Creates a SalesReportWorkflow instance for the signed-in user's company,
  // passes the full step-7 tenant envelope as params, and returns the run_id
  // immediately — the Workflow runs asynchronously.
  //
  // Annotations:
  //   readOnlyHint: false  — creates a durable Workflow instance
  //   destructiveHint: false — creates, does not delete
  //   idempotentHint: false — each call spawns a distinct run
  //   openWorldHint: false  — bounded to this company's data
  // -------------------------------------------------------------------------
  server.registerTool(
    "start_sales_report",
    {
      title: "Start sales report",
      description:
        "Start a durable sales report for the signed-in company. The report runs as a " +
        "Cloudflare Workflow: each query step is checkpointed so it survives Worker " +
        "restarts. Returns a run_id immediately — call get_report_status to check which " +
        "step is running and retrieve the results when done.",
      inputSchema:  StartReportInputSchema,
      outputSchema: ReportStartedSchema,
      annotations: {
        readOnlyHint:    false,
        destructiveHint: false,
        idempotentHint:  false,
        openWorldHint:   false,
      },
    },
    async ({ date_from, date_to, format }) => {
      const requestId = crypto.randomUUID();
      // Instance IDs must be alphanumeric + hyphens only (Cloudflare rejects colons).
      // The orgId prefix is the isolation key: get_report_status validates it.
      const runId = `rpt-${tenant.orgId}-${requestId}`;

      // Full tenant envelope — AGENTS.md § "Background work".
      // bindingName tells the Workflow which Hyperdrive config to use so the
      // tenant router (forTenant) opens the right database connection.
      const params: SalesReportParams = {
        orgId:       tenant.orgId,
        userId:      tenant.userId,
        requestId,
        bindingName: tenant.bindingName,
        dateFrom:    date_from,
        dateTo:      date_to,
        format:      format ?? "summary",
      };

      try {
        await env.SALES_REPORT_WORKFLOW.create({ id: runId, params });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to start report: ${msg}` }],
          isError: true,
        };
      }

      const result = ReportStartedSchema.parse({
        run_id:    runId,
        status:    "queued",
        date_from,
        date_to,
      });

      return {
        content: [{
          type: "text" as const,
          text: `Sales report queued for ${date_from} → ${date_to}. Run ID: ${runId}`,
        }],
        structuredContent: result,
      };
    },
  );

  // -------------------------------------------------------------------------
  // get_report_status
  //
  // Returns the current step name, any error, and — when complete — a short
  // summary (totals + single top product/customer).
  //
  // Tenant isolation: run_id encodes the company via its "rpt-<orgId>-" prefix.
  // Any run_id that does not start with this prefix is rejected with a generic
  // "not found" response so that callers cannot enumerate other companies' runs.
  //
  // Current step: the Workflow writes the step name to KV (key
  // org:<orgId>:run:<runId>:progress) at the start of each step callback.
  // This is a side effect inside step.do — Cloudflare skips the callback on
  // replay, so the KV always reflects the step that is actually executing,
  // not a replayed one.
  //
  // Annotations:
  //   readOnlyHint: true   — reads Workflow status and KV; no writes
  //   destructiveHint: false
  //   idempotentHint: true  — same run_id always returns the current state
  //   openWorldHint: false  — bounded to this company's runs
  // -------------------------------------------------------------------------
  server.registerTool(
    "get_report_status",
    {
      title: "Get report status",
      description:
        "Check the status of a sales report started with start_sales_report. Returns " +
        "the current step name so you can see exactly where the Workflow is, any error " +
        "if it failed, and a short summary (totals and top product/customer) when done. " +
        "Only your company's runs are visible — passing another company's run_id returns " +
        "not found.",
      inputSchema:  GetReportStatusInputSchema,
      outputSchema: ReportStatusSchema,
      annotations: {
        readOnlyHint:    true,
        destructiveHint: false,
        idempotentHint:  true,
        openWorldHint:   false,
      },
    },
    async ({ run_id }) => {
      // ---- Tenant isolation ------------------------------------------------
      // Every valid run_id starts with rpt-<orgId>-.  Reject anything that
      // does not carry the caller's orgId so users cannot read other companies'
      // Workflow output.  Return a generic "not found" — do not reveal the
      // reason — to avoid leaking whether a run exists at all.
      const ownPrefix = `rpt-${tenant.orgId}-`;
      if (!run_id.startsWith(ownPrefix)) {
        return {
          content: [{ type: "text" as const, text: `No report found with run_id "${run_id}".` }],
          isError: true,
        };
      }

      // ---- Fetch Workflow instance ------------------------------------------
      let instance: Awaited<ReturnType<typeof env.SALES_REPORT_WORKFLOW.get>>;
      try {
        instance = await env.SALES_REPORT_WORKFLOW.get(run_id);
      } catch {
        return {
          content: [{ type: "text" as const, text: `No report found with run_id "${run_id}".` }],
          isError: true,
        };
      }

      const wfStatus = await instance.status();

      // ---- Current step from KV -------------------------------------------
      // The Workflow writes the step name to KV at the start of each callback.
      // If the key is absent (run just created, hasn't started yet) fall back
      // to the lifecycle status string.
      let currentStep: string;
      if (wfStatus.status === "complete") {
        currentStep = "complete";
      } else {
        const progressKey = `org:${tenant.orgId}:run:${run_id}:progress`;
        currentStep = (await env.SETTINGS_CACHE.get(progressKey)) ?? wfStatus.status;
      }

      // ---- Error -----------------------------------------------------------
      let error: string | undefined;
      if (wfStatus.status === "errored" && wfStatus.error) {
        error = `${wfStatus.error.name}: ${wfStatus.error.message}`;
      }

      // ---- Short summary when complete ------------------------------------
      let summary: z.infer<typeof SalesReportSummarySchema> | undefined;
      if (wfStatus.status === "complete" && wfStatus.output) {
        const r = wfStatus.output as SalesReport;
        summary = {
          date_from:     r.dateFrom,
          date_to:       r.dateTo,
          order_count:   r.totals.orderCount,
          total_revenue: r.totals.totalRevenue,
          top_product:   r.topProducts[0]  ? { name: r.topProducts[0].name,  revenue: r.topProducts[0].revenue } : undefined,
          top_customer:  r.topCustomers[0] ? { name: r.topCustomers[0].name, spend:   r.topCustomers[0].spend  } : undefined,
        };
      }

      const result = ReportStatusSchema.parse({
        run_id,
        status:       wfStatus.status,
        current_step: currentStep,
        ...(error   ? { error }   : {}),
        ...(summary ? { summary } : {}),
      });

      const text = summary
        ? `Complete: ${summary.order_count} orders, $${summary.total_revenue} ` +
          `(${summary.date_from} → ${summary.date_to}). ` +
          (summary.top_product  ? `Top product: ${summary.top_product.name} $${summary.top_product.revenue}. ` : "") +
          (summary.top_customer ? `Top customer: ${summary.top_customer.name} $${summary.top_customer.spend}.`  : "")
        : error
        ? `Errored at step "${currentStep}": ${error}`
        : `${wfStatus.status} — current step: ${currentStep}`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: result,
      };
    },
  );
}

// =============================================================================
// GenerateSalesReportWorkflow tools
//
// Three tools:
//   generate_sales_report         — start the paginated, Neon-persisted workflow
//   get_generated_report_status   — poll workflow status; return full report when done
//   list_reports                  — list saved reports from the reports table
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
  instance_id:          z.string(),
  status:               z.string().describe(
    "queued | running | waiting | complete | errored | terminated | input_required"),
  message:              z.string(),
  progress:             z.string().optional().describe(
    "Current step name from KV (e.g. 'fetching page 2 of 4', 'aggregating')"),
  needs_confirmation:   z.boolean().optional().describe(
    "True when the report is waiting for the user to confirm a large date range"),
  confirmation_message: z.string().optional().describe(
    "Size-aware message for the confirmation form (days, date range, order count)"),
  report:               GeneratedReportSchema.optional(),
  error:                z.string().optional(),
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
  //
  // Returns a CreateTaskResult (resultType: "task") so clients that support the
  // Tasks extension can poll via tasks/get, cancel via tasks/cancel, and confirm
  // large ranges via tasks/update.  For clients without Tasks support the taskId
  // doubles as the instance_id accepted by get_generated_report_status.
  // -------------------------------------------------------------------------
  // Register the widget resource so hosts can open it.
  server.registerResource(
    "task-status-widget",
    "ui://widgets/task-status",
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{ uri: "ui://widgets/task-status", mimeType: RESOURCE_MIME_TYPE, text: taskStatusHtml }],
    }),
  );

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate sales report",
      description:
        `Start a durable, paginated sales report for a date range. The report reads ` +
        `orders from Neon in pages, computes monthly, product and customer totals, and ` +
        `saves the result to the reports table. Returns a task handle immediately — ` +
        `clients that support the Tasks extension track progress via tasks/get, cancel ` +
        `via tasks/cancel, and confirm large ranges (> ${LARGE_RANGE_DAYS} days) via ` +
        `tasks/update. Without Tasks support, pass the taskId to ` +
        `get_generated_report_status.`,
      inputSchema: GenerateReportInputSchema,
      annotations: {
        readOnlyHint:    false,
        destructiveHint: false,
        idempotentHint:  false,
        openWorldHint:   false,
      },
      _meta: {
        ui: { resourceUri: "ui://widgets/task-status" },
      },
    },
    async ({ date_from, date_to, format }) => {
      const orgId      = tenant.orgId;
      const requestId  = crypto.randomUUID();
      const instanceId = `gen-${orgId}-${requestId}`;
      const now        = new Date().toISOString();

      // Store creation metadata so tasks/get has a stable createdAt and
      // tasks/update can verify the caller is the same user who started the task.
      await Promise.all([
        env.SETTINGS_CACHE.put(`org:${orgId}:run:${instanceId}:created-at`, now, { expirationTtl: 7 * 86_400 }),
        env.SETTINGS_CACHE.put(`org:${orgId}:run:${instanceId}:user-id`, tenant.userId, { expirationTtl: 7 * 86_400 }),
      ]);

      const params: GenerateReportParams = {
        orgId,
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

      const from = new Date(date_from + "T00:00:00Z");
      const to   = new Date(date_to   + "T00:00:00Z");
      const days = (to.getTime() - from.getTime()) / 86_400_000;
      const initialStatus = days > LARGE_RANGE_DAYS ? "input_required" : "working";

      const taskResult: CreateTaskResult = {
        resultType:     "task",
        taskId:         instanceId,
        status:         initialStatus,
        statusMessage:  initialStatus === "input_required"
          ? `This report covers ${Math.round(days)} days (over ${LARGE_RANGE_DAYS}). Confirm via tasks/update to continue.`
          : `Report task created. Poll via tasks/get with taskId: ${instanceId}`,
        createdAt:      now,
        lastUpdatedAt:  now,
        ttlMs:          null,
        pollIntervalMs: 5_000,
      };

      return {
        content: [{
          type: "text" as const,
          text: taskResult.statusMessage ?? `Task created: ${instanceId}`,
        }],
        structuredContent: taskResult,
      };
    },
  );

  // -------------------------------------------------------------------------
  // get_generated_report_status
  //
  // Fallback polling tool for clients without Tasks extension support.
  // Clients that support Tasks should use tasks/get instead.
  // -------------------------------------------------------------------------
  server.registerTool(
    "get_generated_report_status",
    {
      title: "Get generated report status",
      description:
        "Fallback for clients without Tasks extension support: check the status of a " +
        "report started with generate_sales_report. Pass the taskId returned by that " +
        "tool as instance_id. When status is 'complete' the full report is included, " +
        "with monthly, product and customer totals. Clients that support the Tasks " +
        "extension should use tasks/get instead.",
      inputSchema: z.object({
        instance_id: z
          .string()
          .min(1)
          .max(120)
          .describe("The taskId returned by generate_sales_report"),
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
      // Tenant isolation: instance IDs follow gen-<orgId>-<uuid>.
      const ownPrefix = `gen-${tenant.orgId}-`;
      if (!instance_id.startsWith(ownPrefix)) {
        return {
          content: [{ type: "text" as const, text: `No report found with instance_id "${instance_id}".` }],
          isError: true,
        };
      }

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

      // Read KV progress (step name) and confirmation context in one round-trip.
      const progressKey = `org:${tenant.orgId}:run:${instance_id}:progress`;
      const ctxKey      = `org:${tenant.orgId}:run:${instance_id}:${CONFIRM_CTX_KV_SUFFIX}`;
      const [kvProgress, ctxJson] = await Promise.all([
        env.SETTINGS_CACHE.get(progressKey),
        env.SETTINGS_CACHE.get(ctxKey),
      ]);

      // Map Workflow lifecycle → widget-facing status.
      // "waiting" covers both step.sleep and step.waitForEvent; KV disambiguates.
      const needsConfirmation = kvProgress === CONFIRMATION_PROGRESS;
      const widgetStatus = needsConfirmation ? "input_required" : wfStatus.status;

      let confirmationMessage: string | undefined;
      if (needsConfirmation && ctxJson) {
        try {
          const ctx = JSON.parse(ctxJson) as ConfirmationContext;
          confirmationMessage =
            `This report covers ${ctx.days} days (${ctx.dateFrom} to ${ctx.dateTo}) ` +
            `and includes ${ctx.orderCount.toLocaleString()} orders.`;
        } catch { /* fall through to default */ }
      }
      if (needsConfirmation && !confirmationMessage) {
        confirmationMessage = `This report covers more than ${LARGE_RANGE_DAYS} days.`;
      }

      const statusMsg: Record<string, string> = {
        queued:          "Report is queued — Workflow has not started yet.",
        running:         "Report is running.",
        waiting:         "Report is waiting.",
        complete:        "Report is complete.",
        errored:         "Report failed with an error.",
        terminated:      "Report was cancelled.",
        paused:          "Report is paused.",
        waitingForPause: "Report is about to pause.",
        input_required:  confirmationMessage
          ? confirmationMessage + " Confirm to continue."
          : "Waiting for confirmation.",
        unknown:         "Report status is unknown.",
      };
      const message = statusMsg[widgetStatus] ?? statusMsg.unknown;

      // Progress: use the KV step name if set (and it's not the confirmation sentinel).
      const progress = (!needsConfirmation && kvProgress) ? kvProgress : undefined;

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
        status:   widgetStatus,
        message,
        ...(progress             ? { progress }                                             : {}),
        ...(needsConfirmation    ? { needs_confirmation: true, confirmation_message: confirmationMessage } : {}),
        ...(report               ? { report }                                               : {}),
        ...(errorMsg             ? { error: errorMsg }                                      : {}),
      });

      const summary = report
        ? `Report complete: ${report.totals.orderCount} orders, revenue ${report.totals.totalRevenue} ` +
          `(${report.dateFrom} → ${report.dateTo}, ${report.byMonth.length} months).`
        : `Report ${widgetStatus}. ${message}`;

      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: result,
      };
    },
  );

  // -------------------------------------------------------------------------
  // submit_report_confirmation
  //
  // Called by the TaskStatus widget (via callServerTool) to deliver a user's
  // confirm/cancel decision to the Workflow that is waiting at step.waitForEvent.
  //
  // Using a tool here (rather than tasks/update) because callServerTool in
  // MCP Apps widgets can only reach MCP tools — not protocol-level methods such
  // as tasks/update.  The tool enforces the same three guards as tasks/update:
  //   1. Task prefix   — belongs to this tenant.
  //   2. Same user     — matches the userId stored in KV when the task started.
  //   3. Membership    — user is still a member of the org in D1.
  //
  // When confirmed: false, the Workflow instance is terminated.
  // When confirmed: true,  a CONFIRM_EVENT_TYPE event is sent to unblock it.
  // -------------------------------------------------------------------------
  server.registerTool(
    "submit_report_confirmation",
    {
      title: "Submit report confirmation",
      description:
        "Confirm or cancel a large report that is waiting for user approval. " +
        "Pass the taskId returned by generate_sales_report and confirmed: true to " +
        "continue generating the report, or confirmed: false to cancel it. " +
        "Only the user who started the report can confirm it.",
      inputSchema: z.object({
        task_id: z
          .string()
          .min(1)
          .max(120)
          .describe("The taskId returned by generate_sales_report"),
        confirmed: z
          .boolean()
          .describe("true to continue generating the report, false to cancel"),
      }),
      annotations: {
        readOnlyHint:    false,
        destructiveHint: false,
        idempotentHint:  true,
        openWorldHint:   false,
      },
    },
    async ({ task_id, confirmed }) => {
      const orgId     = tenant.orgId;
      const ownPrefix = `gen-${orgId}-`;

      // Guard 1: prefix check.
      if (!task_id.startsWith(ownPrefix)) {
        return {
          content: [{ type: "text" as const, text: "Task not found." }],
          isError: true,
        };
      }

      // Guard 2: same user who started the task.
      const storedUserId = await env.SETTINGS_CACHE.get(
        `org:${orgId}:run:${task_id}:user-id`,
      );
      if (storedUserId !== null && storedUserId !== tenant.userId) {
        return {
          content: [{ type: "text" as const, text: "Only the user who started this report can confirm it." }],
          isError: true,
        };
      }

      // Guard 3: re-check current D1 membership.
      const current = await resolveTenant(env.AUTH, tenant.userId);
      if (!current || current.orgId !== orgId) {
        // User removed — terminate and record reason.
        const reason = "Task cancelled: the user who started it was removed from the organization.";
        await env.SETTINGS_CACHE.put(
          `org:${orgId}:run:${task_id}:cancel-reason`,
          reason,
          { expirationTtl: PROGRESS_TTL_SECS },
        );
        try {
          const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(task_id);
          await instance.terminate();
        } catch { /* already terminal */ }
        return {
          content: [{ type: "text" as const, text: reason }],
          isError: true,
        };
      }

      if (!confirmed) {
        // Cancel: store reason then terminate.
        const reason = "Report was cancelled by the user.";
        await env.SETTINGS_CACHE.put(
          `org:${orgId}:run:${task_id}:cancel-reason`,
          reason,
          { expirationTtl: PROGRESS_TTL_SECS },
        );
        try {
          const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(task_id);
          await instance.terminate();
        } catch { /* already terminal */ }
        return {
          content: [{ type: "text" as const, text: "Report cancelled." }],
        };
      }

      // Confirmed: send the event to unblock the Workflow.
      try {
        const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(task_id);
        await instance.sendEvent({ type: CONFIRM_EVENT_TYPE, payload: { confirmed: true } });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to confirm report: ${msg}` }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: "Confirmation sent — report is generating." }],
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
}

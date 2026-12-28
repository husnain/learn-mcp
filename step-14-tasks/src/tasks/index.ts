/**
 * MCP Tasks extension (SEP-2663) for step 14.
 *
 * Maps GenerateSalesReportWorkflow instances to MCP task handles.
 * The task ID is the Workflow instance ID: "gen-<orgId>-<requestId>".
 *
 * Lifecycle:
 *   working        — Workflow is queued, running or waiting (non-input wait)
 *   input_required — Workflow is waiting for user confirmation (> 180-day report)
 *   completed      — Workflow finished; result includes the full GeneratedReport
 *   failed         — Workflow errored; error.message is the reason
 *   cancelled      — Workflow was terminated
 *
 * See: https://modelcontextprotocol.io/extensions/overview
 */

import type { McpServer } from "@modelcontextprotocol/server";
import {
  TASKS_EXTENSION_ID,
  GetTaskParamsSchema,
  UpdateTaskParamsSchema,
  CancelTaskParamsSchema,
} from "@modelcontextprotocol/core/ext/tasks";
import type {
  GetTaskResult,
  UpdateTaskResult,
  CancelTaskResult,
  CreateTaskResult,
} from "@modelcontextprotocol/core/ext/tasks";
import type { TenantCtx } from "../tenant";
import { resolveTenant } from "../tenant";
import {
  CONFIRMATION_PROGRESS,
  CONFIRM_EVENT_TYPE,
  CONFIRM_CTX_KV_SUFFIX,
  LARGE_RANGE_DAYS,
  PROGRESS_TTL_SECS,
  type ConfirmationContext,
  type GeneratedReport,
} from "../workflows/generate-sales-report";

// KV key suffixes written by report.ts (user-id) and tasks/update (cancel-reason).
const USER_ID_SUFFIX      = "user-id";
const CANCEL_REASON_SUFFIX = "cancel-reason";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Instance IDs for generate-report tasks follow "gen-<orgId>-<requestId>". */
function taskPrefix(orgId: string): string {
  return `gen-${orgId}-`;
}

/** Stable placeholder timestamps when stored values are unavailable. */
function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

type WfStatus = "queued" | "running" | "paused" | "errored" | "terminated"
  | "complete" | "waiting" | "waitingForPause" | "rollingBack" | "unknown";

/**
 * Map a Workflow status + KV progress to an MCP task status.
 *
 * "waiting" covers both step.sleep and step.waitForEvent; we distinguish
 * them by checking the KV progress key — if it says "input_required" we
 * surface that state; otherwise the task is still "working".
 */
function mapStatus(
  wfStatus: WfStatus,
  kvProgress: string | null,
): "working" | "input_required" | "completed" | "failed" | "cancelled" {
  switch (wfStatus) {
    case "complete":    return "completed";
    case "errored":
    case "rollingBack": return "failed";
    case "terminated":  return "cancelled";
    case "waiting":
      return kvProgress === CONFIRMATION_PROGRESS ? "input_required" : "working";
    default:            return "working";
  }
}

// ---------------------------------------------------------------------------
// TasksExtension factory
// ---------------------------------------------------------------------------

/**
 * Returns an object with an `attach(mcp)` method that wires up the Tasks
 * extension on the given McpServer.  Call after all tools are registered,
 * before the server is connected.
 */
export function createTasksExtension(env: Env, tenant: TenantCtx) {
  return {
    attach(mcp: McpServer): void {
      const proto = mcp.server;

      // Declare the capability so clients know this server handles tasks/*.
      proto.registerCapabilities({
        extensions: { [TASKS_EXTENSION_ID]: {} },
      });

      // ---- tasks/get ---------------------------------------------------------
      proto.setRequestHandler(
        "tasks/get",
        { params: GetTaskParamsSchema },
        async (params): Promise<GetTaskResult> => {
          const { taskId } = params;
          const orgId  = tenant.orgId;
          const prefix = taskPrefix(orgId);

          // Reject task IDs that don't belong to this tenant.
          if (!taskId.startsWith(prefix)) {
            const ts = nowIso();
            return {
              resultType: "complete",
              taskId,
              status:        "failed",
              statusMessage: "Task not found.",
              createdAt:     ts,
              lastUpdatedAt: ts,
              ttlMs:         null,
              error: { code: -32002, message: "Task not found." },
            } satisfies GetTaskResult;
          }

          // Fetch Workflow instance.
          let instance: Awaited<ReturnType<typeof env.GENERATE_SALES_REPORT_WORKFLOW.get>>;
          try {
            instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(taskId);
          } catch {
            const ts = nowIso();
            return {
              resultType: "complete",
              taskId,
              status:        "failed",
              statusMessage: "Task not found.",
              createdAt:     ts,
              lastUpdatedAt: ts,
              ttlMs:         null,
              error: { code: -32002, message: "Task not found." },
            } satisfies GetTaskResult;
          }

          const wfStatus = await instance.status();

          // Read all KV context keys in one round-trip.
          const [kvProgress, kvCreated, ctxJson, cancelReason] = await Promise.all([
            env.SETTINGS_CACHE.get(`org:${orgId}:run:${taskId}:progress`),
            env.SETTINGS_CACHE.get(`org:${orgId}:run:${taskId}:created-at`),
            env.SETTINGS_CACHE.get(`org:${orgId}:run:${taskId}:${CONFIRM_CTX_KV_SUFFIX}`),
            env.SETTINGS_CACHE.get(`org:${orgId}:run:${taskId}:${CANCEL_REASON_SUFFIX}`),
          ]);

          const taskStatus = mapStatus(wfStatus.status as WfStatus, kvProgress);
          const createdAt  = kvCreated ?? nowIso();
          const common = {
            resultType: "complete" as const,
            taskId,
            createdAt,
            lastUpdatedAt: nowIso(),
            ttlMs:          null,
            pollIntervalMs: 5_000,
          };

          // ---- completed -------------------------------------------------------
          if (taskStatus === "completed") {
            const report = wfStatus.output as GeneratedReport | undefined;
            return {
              ...common,
              status:        "completed",
              statusMessage: report
                ? `Report complete: ${report.totals.orderCount} orders, ` +
                  `$${report.totals.totalRevenue} (${report.dateFrom} → ${report.dateTo}).`
                : "Report generated.",
              result: report ? { report } : {},
            } satisfies GetTaskResult;
          }

          // ---- failed ----------------------------------------------------------
          if (taskStatus === "failed") {
            const errMsg = wfStatus.error
              ? `${wfStatus.error.name}: ${wfStatus.error.message}`
              : "Workflow failed.";
            return {
              ...common,
              status:        "failed",
              statusMessage: errMsg,
              error: { code: -32603, message: errMsg },
            } satisfies GetTaskResult;
          }

          // ---- cancelled -------------------------------------------------------
          if (taskStatus === "cancelled") {
            return {
              ...common,
              status:        "cancelled",
              statusMessage: cancelReason ?? "Report was cancelled.",
            } satisfies GetTaskResult;
          }

          // ---- input_required --------------------------------------------------
          if (taskStatus === "input_required") {
            // Parse the confirmation context written by the Workflow before
            // step.waitForEvent so the elicitation message states the actual size.
            let ctxMsg = `This report covers more than ${LARGE_RANGE_DAYS} days.`;
            if (ctxJson) {
              try {
                const ctx = JSON.parse(ctxJson) as ConfirmationContext;
                ctxMsg =
                  `This report covers ${ctx.days} days ` +
                  `(${ctx.dateFrom} to ${ctx.dateTo}) ` +
                  `and includes ${ctx.orderCount.toLocaleString()} orders.`;
              } catch { /* fall through to default */ }
            }
            return {
              ...common,
              status:        "input_required",
              statusMessage: ctxMsg + " Confirm to continue.",
              inputRequests: {
                "confirm-large-report": {
                  method: "elicitation/create",
                  params: {
                    message: ctxMsg + " Would you like to generate this report?",
                    requestedSchema: {
                      type: "object",
                      properties: {
                        confirmed: {
                          type:  "boolean",
                          title: "Generate this large report?",
                        },
                      },
                      required: ["confirmed"],
                    },
                  },
                },
              },
            } satisfies GetTaskResult;
          }

          // ---- working (default) -----------------------------------------------
          // kvProgress holds the step name written inside each step.do callback
          // (e.g. "fetching page 2 of 4", "aggregating", "saving report").
          return {
            ...common,
            status:        "working",
            statusMessage: kvProgress ?? wfStatus.status,
          } satisfies GetTaskResult;
        },
      );

      // ---- tasks/cancel ------------------------------------------------------
      // Terminates the Workflow instance and stores a cancel reason in KV so
      // a subsequent tasks/get returns a meaningful statusMessage.
      proto.setRequestHandler(
        "tasks/cancel",
        { params: CancelTaskParamsSchema },
        async (params): Promise<CancelTaskResult> => {
          const { taskId } = params;
          const orgId = tenant.orgId;
          if (!taskId.startsWith(taskPrefix(orgId))) {
            return { resultType: "complete" };
          }

          await env.SETTINGS_CACHE.put(
            `org:${orgId}:run:${taskId}:${CANCEL_REASON_SUFFIX}`,
            "Report was cancelled by the user.",
            { expirationTtl: PROGRESS_TTL_SECS },
          );

          try {
            const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(taskId);
            await instance.terminate();
          } catch {
            // Already terminal — ignore.
          }

          return { resultType: "complete" };
        },
      );

      // ---- tasks/update ------------------------------------------------------
      // Delivers user confirmation to a Workflow waiting at step.waitForEvent.
      //
      // Three guards (AGENTS.md § "Authority at run time"):
      //   1. Task prefix — the taskId must belong to this tenant's orgId.
      //   2. Same user   — the caller must be the user who started the task.
      //   3. Membership  — the user must still be a member of the org in D1.
      //
      // If guard 3 fails (user was removed while waiting), the Workflow is
      // terminated and a clear cancel reason is stored in KV.
      proto.setRequestHandler(
        "tasks/update",
        { params: UpdateTaskParamsSchema },
        async (params): Promise<UpdateTaskResult> => {
          const { taskId, inputResponses } = params;
          const orgId = tenant.orgId;

          // Guard 1: task must belong to this tenant.
          if (!taskId.startsWith(taskPrefix(orgId))) {
            return { resultType: "complete" };
          }

          // Guard 2: verify the caller is the same user who started the task.
          const storedUserId = await env.SETTINGS_CACHE.get(
            `org:${orgId}:run:${taskId}:${USER_ID_SUFFIX}`,
          );
          if (storedUserId !== null && storedUserId !== tenant.userId) {
            // Different user — refuse silently.
            return { resultType: "complete" };
          }

          // Guard 3: re-check current membership in D1.
          const current = await resolveTenant(env.AUTH, tenant.userId);
          if (!current || current.orgId !== orgId) {
            // User removed — terminate the Workflow with a clear reason.
            await env.SETTINGS_CACHE.put(
              `org:${orgId}:run:${taskId}:${CANCEL_REASON_SUFFIX}`,
              "Task cancelled: the user who started it was removed from the organization.",
              { expirationTtl: PROGRESS_TTL_SECS },
            );
            try {
              const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(taskId);
              await instance.terminate();
            } catch { /* already terminal */ }
            return { resultType: "complete" };
          }

          // Forward the confirmation to the Workflow.
          const response  = inputResponses["confirm-large-report"] as { confirmed?: boolean } | undefined;
          const confirmed = response?.confirmed === true;

          try {
            const instance = await env.GENERATE_SALES_REPORT_WORKFLOW.get(taskId);
            await instance.sendEvent({ type: CONFIRM_EVENT_TYPE, payload: { confirmed } });
          } catch {
            // Workflow may have timed out — ignore.
          }

          return { resultType: "complete" };
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Re-export so callers can build CreateTaskResult without depending on core
// ---------------------------------------------------------------------------

export type { CreateTaskResult };

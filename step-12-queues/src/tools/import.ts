import type { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { z } from "zod";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";

// ---------------------------------------------------------------------------
// Message shape — also imported by src/import-consumer.ts
// ---------------------------------------------------------------------------

/**
 * One message per order row enqueued into IMPORT_QUEUE.
 * The tenant envelope (orgId, userId, requestId, bindingName) lets the consumer
 * re-check membership and choose the right Hyperdrive pool without a D1 round-trip.
 */
export interface OrderImportMessage {
  // Tenant envelope (AGENTS.md requirement for all queue messages)
  orgId:       string;
  userId:      string;
  requestId:   string;
  bindingName: string; // "HYPERDRIVE" or "HYPERDRIVE_ENT1" — avoids D1 lookup in consumer

  // Batch tracking
  importId:  string; // UUID shared across all rows of one bulk import call
  rowIndex:  number; // 0-based row index within the import

  // Order data
  customerName: string;
  items: { sku: string; quantity: number }[];
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

// Maximum number of unique failure reasons to include in a status response.
// When more exist the response notes how many were omitted.
const MAX_FAILURE_GROUPS = 10;

const FailureGroupSchema = z.object({
  status: z.enum(["failed", "refused", "cancelled"]),
  reason: z.string(),
  count:  z.number().int().min(1),
});

const GetImportStatusOutputSchema = z.object({
  import_id:                z.string().uuid(),
  total_rows:               z.number().int(),
  done:                     z.number().int(),
  failed:                   z.number().int(),
  refused:                  z.number().int(),
  pending:                  z.number().int(),
  // true once pending reaches 0 — every row has a terminal status.
  finished:                 z.boolean(),
  // Unique (status, reason) pairs for non-done rows, highest count first.
  failure_groups:           z.array(FailureGroupSchema),
  // true when more unique failure reasons exist beyond those shown.
  failure_groups_truncated: z.boolean(),
});

const EnqueueOutputSchema = z.object({
  import_id: z.string().uuid(),
  enqueued:  z.number().int(),
  status:    z.literal("queued"),
});

// ---------------------------------------------------------------------------
// CSV parser
// ---------------------------------------------------------------------------

const CSV_HEADER   = "customer_name,sku,quantity";
const CSV_MAX_ROWS = 500;

type CsvRow    = { customerName: string; sku: string; quantity: number };
type CsvResult = { ok: true; rows: CsvRow[] } | { ok: false; error: string };

/**
 * Parse CSV text with a fixed header (customer_name,sku,quantity).
 * One data row = one order with one line item.
 * Returns a typed result — never throws.
 */
function parseCsv(raw: string): CsvResult {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return { ok: false, error: "CSV is empty." };
  }

  if (lines[0].toLowerCase() !== CSV_HEADER) {
    return {
      ok: false,
      error: `First line must be the header "${CSV_HEADER}", got "${lines[0]}".`,
    };
  }

  const dataLines = lines.slice(1);

  if (dataLines.length === 0) {
    return { ok: false, error: "CSV has no data rows after the header." };
  }
  if (dataLines.length > CSV_MAX_ROWS) {
    return {
      ok: false,
      error:
        `CSV has ${dataLines.length} data rows; maximum is ${CSV_MAX_ROWS}. ` +
        `Split into smaller files and import each separately.`,
    };
  }

  const rows: CsvRow[] = [];
  for (let i = 0; i < dataLines.length; i++) {
    const lineNum = i + 2; // 1-based, counting the header as line 1
    const cols = dataLines[i].split(",").map((c) => c.trim());

    if (cols.length !== 3) {
      return {
        ok: false,
        error:
          `Row ${lineNum}: expected 3 columns (customer_name, sku, quantity), ` +
          `got ${cols.length}: "${dataLines[i]}".`,
      };
    }

    const [customerName, sku, quantityStr] = cols;

    if (!customerName) {
      return { ok: false, error: `Row ${lineNum}: customer_name is empty.` };
    }
    if (customerName.length > 200) {
      return { ok: false, error: `Row ${lineNum}: customer_name exceeds 200 characters.` };
    }
    if (!sku) {
      return { ok: false, error: `Row ${lineNum}: sku is empty.` };
    }
    if (sku.length > 100) {
      return { ok: false, error: `Row ${lineNum}: sku exceeds 100 characters.` };
    }

    const quantity = Number(quantityStr);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
      return {
        ok: false,
        error: `Row ${lineNum}: quantity "${quantityStr}" must be a whole number between 1 and 9999.`,
      };
    }

    rows.push({ customerName, sku, quantity });
  }

  return { ok: true, rows };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerImportTools(
  server: McpServer,
  pool: Pool,
  env: Env,
  ctx: TenantCtx,
): void {
  const { orgId, userId, bindingName } = ctx;

  // ---- enqueue_bulk_order_import -------------------------------------------

  server.registerTool(
    "enqueue_bulk_order_import",
    {
      title: "Bulk import orders",
      description:
        "Enqueue a list of orders for background processing. " +
        "Each order is inserted into Neon asynchronously by the queue consumer — " +
        "this tool returns immediately with an import_id you can poll with get_import_status. " +
        "Provide customer names exactly as they appear in the customer list (case-sensitive). " +
        "Products are matched by SKU. " +
        "Up to 500 orders per call; each order may contain up to 50 line items.",
      inputSchema: z.object({
        orders: z
          .array(
            z.object({
              customer_name: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe("Exact customer name (case-sensitive)."),
              items: z
                .array(
                  z.object({
                    sku:      z.string().trim().min(1).max(100).describe("Product SKU."),
                    quantity: z.number().int().min(1).max(9999).describe("Units to order."),
                  }),
                )
                .min(1)
                .max(50)
                .describe("Line items. Each SKU must be unique within the order."),
            }),
          )
          .min(1)
          .max(500)
          .describe("Orders to import. Must contain at least one order."),
      }),
      outputSchema: EnqueueOutputSchema,
      annotations: {
        readOnlyHint:  false,
        destructiveHint: false,
        idempotentHint:  false,
        openWorldHint:   false,
      },
    },
    async ({ orders }) => {
      try {
        const importId   = crypto.randomUUID();
        const requestId  = crypto.randomUUID();
        const totalRows  = orders.length;

        // Record the batch job in Neon (inside tenant-scoped transaction).
        await forTenant(pool, orgId, async (client) => {
          await client.query(
            `INSERT INTO import_batches (org_id, import_id, user_id, total_rows, status)
             VALUES ($1, $2, $3, $4, 'queued')`,
            [orgId, importId, userId, totalRows],
          );
        });

        // Build messages — one per order row.
        const messages: { body: OrderImportMessage }[] = orders.map((order, i) => ({
          body: {
            orgId,
            userId,
            requestId,
            bindingName,
            importId,
            rowIndex: i,
            customerName: order.customer_name,
            items: order.items,
          },
        }));

        // sendBatch accepts at most 100 messages; chunk if needed.
        const BATCH_MAX = 100;
        for (let start = 0; start < messages.length; start += BATCH_MAX) {
          await env.IMPORT_QUEUE.sendBatch(messages.slice(start, start + BATCH_MAX));
        }

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Enqueued ${totalRows} order${totalRows === 1 ? "" : "s"} for import.\n` +
                `Import ID: ${importId}\n` +
                `Poll with get_import_status to track progress.`,
            },
          ],
          structuredContent: {
            import_id: importId,
            enqueued:  totalRows,
            status:    "queued" as const,
          },
        };
      } catch (err) {
        return toolError(`Could not enqueue import: ${errorMessage(err)}`);
      }
    },
  );

  // ---- bulk_import_orders --------------------------------------------------

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Import orders from a CSV string. " +
        "Required header row: customer_name,sku,quantity. " +
        "Each data row is one order containing one line item — " +
        "the same customer may appear on multiple rows and each becomes a separate order. " +
        "Customer names and SKUs must match existing records exactly (case-sensitive). " +
        "Maximum 500 rows per call; split larger files and call once per chunk. " +
        "Returns an import_id immediately — use get_import_status to track progress.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .max(500_000)
          .describe(
            "CSV text with a fixed header on the first line: customer_name,sku,quantity. " +
            "Subsequent lines are data rows. Maximum 500 data rows.",
          ),
      }),
      outputSchema: EnqueueOutputSchema,
      annotations: {
        // Writes to import_batches and enqueues messages — not read-only.
        readOnlyHint: false,
        // Additive only: creates new orders, never modifies or deletes existing data.
        destructiveHint: false,
        // Each call generates a fresh import_id, so identical CSV submitted twice
        // creates two separate imports, not one idempotent operation.
        idempotentHint: false,
        // All writes stay inside this Worker (Neon + Cloudflare Queue). No external calls.
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      const parsed = parseCsv(csv);
      if (!parsed.ok) {
        return toolError(parsed.error);
      }

      try {
        const importId  = crypto.randomUUID();
        const requestId = crypto.randomUUID();
        const totalRows = parsed.rows.length;

        // Record the import job before sending any messages so get_import_status
        // can find it even if the caller polls before the first message is delivered.
        await forTenant(pool, orgId, async (client) => {
          await client.query(
            `INSERT INTO import_batches (org_id, import_id, user_id, total_rows, status)
             VALUES ($1, $2, $3, $4, 'queued')`,
            [orgId, importId, userId, totalRows],
          );
        });

        // One message per CSV row. The tenant envelope (orgId, userId, requestId,
        // bindingName) is required by AGENTS.md for every queue message so the
        // consumer can re-check membership and pick the right Hyperdrive pool.
        const messages: { body: OrderImportMessage }[] = parsed.rows.map((row, i) => ({
          body: {
            orgId,
            userId,
            requestId,
            bindingName,
            importId,
            rowIndex:     i,
            customerName: row.customerName,
            items:        [{ sku: row.sku, quantity: row.quantity }],
          },
        }));

        // sendBatch allows up to 100 messages; using 50 keeps each call well
        // under the 256 KB total-payload limit and completes quickly.
        const BATCH_SIZE = 50;
        for (let start = 0; start < messages.length; start += BATCH_SIZE) {
          await env.IMPORT_QUEUE.sendBatch(messages.slice(start, start + BATCH_SIZE));
        }

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Enqueued ${totalRows} order${totalRows === 1 ? "" : "s"} for import.\n` +
                `Import ID: ${importId}\n` +
                `Poll with get_import_status to track progress.`,
            },
          ],
          structuredContent: {
            import_id: importId,
            enqueued:  totalRows,
            status:    "queued" as const,
          },
        };
      } catch (err) {
        return toolError(`Could not start import: ${errorMessage(err)}`);
      }
    },
  );

  // ---- get_import_status ---------------------------------------------------

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Return the status of a bulk order import you started with bulk_import_orders " +
        "or enqueue_bulk_order_import. Only your own imports are visible — " +
        "passing another user's import_id returns not-found. " +
        "Returns done and pending counts, a finished flag, and a summary of failure " +
        "reasons grouped by message and capped at 10 unique reasons, " +
        "so the response stays small even when hundreds of rows fail.",
      inputSchema: z.object({
        import_id: z
          .string()
          .uuid()
          .describe("The import_id returned by bulk_import_orders or enqueue_bulk_order_import."),
      }),
      outputSchema: GetImportStatusOutputSchema,
      annotations: {
        readOnlyHint:    true,
        destructiveHint: false,
        idempotentHint:  true,
        openWorldHint:   false,
      },
    },
    async ({ import_id }) => {
      try {
        return await forTenant(pool, orgId, async (client) => {
          // 1. Verify ownership. Filter by user_id so a user cannot poll
          //    another user's import even if they guess the UUID.
          //    "Not found" and "not yours" are indistinguishable on purpose.
          const { rows: batches } = await client.query<{ total_rows: number }>(
            `SELECT total_rows
             FROM import_batches
             WHERE org_id = $1 AND import_id = $2 AND user_id = $3`,
            [orgId, import_id, userId],
          );
          if (batches.length === 0) {
            return toolError(`Import "${import_id}" not found.`);
          }
          const { total_rows } = batches[0];

          // 2. Aggregate terminal-status counts in one pass.
          //    Rows not yet seen by the consumer have no import_rows row,
          //    so pending = total_rows − (done + failed + refused + cancelled).
          //    Rows at status 'processing' are still in-flight and therefore
          //    still pending from the caller's point of view.
          const { rows: agg } = await client.query<{
            done:      string;
            failed:    string;
            refused:   string;
            cancelled: string;
          }>(
            `SELECT
               COUNT(*) FILTER (WHERE status = 'done')      AS done,
               COUNT(*) FILTER (WHERE status = 'failed')    AS failed,
               COUNT(*) FILTER (WHERE status = 'refused')   AS refused,
               COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled
             FROM import_rows
             WHERE org_id = $1 AND import_id = $2`,
            [orgId, import_id],
          );
          const a         = agg[0] ?? { done: "0", failed: "0", refused: "0", cancelled: "0" };
          const done      = Number(a.done);
          const failed    = Number(a.failed);
          const refused   = Number(a.refused);
          const cancelled = Number(a.cancelled);
          const pending   = Math.max(0, total_rows - done - failed - refused - cancelled);
          const finished  = pending === 0;

          // 3. Failure groups: group by (status, error_message), highest count first.
          //    Fetch one extra row so we can detect truncation without a second query.
          const { rows: rawGroups } = await client.query<{
            status: string;
            reason: string;
            count:  string;
          }>(
            `SELECT status,
                    COALESCE(error_message, '(no reason recorded)') AS reason,
                    COUNT(*) AS count
             FROM import_rows
             WHERE org_id = $1 AND import_id = $2
               AND status IN ('failed', 'refused', 'cancelled')
             GROUP BY status, error_message
             ORDER BY COUNT(*) DESC
             LIMIT $3`,
            [orgId, import_id, MAX_FAILURE_GROUPS + 1],
          );
          const truncated     = rawGroups.length > MAX_FAILURE_GROUPS;
          const failureGroups = rawGroups.slice(0, MAX_FAILURE_GROUPS).map((g) => ({
            status: g.status as "failed" | "refused" | "cancelled",
            reason: g.reason,
            count:  Number(g.count),
          }));

          // Build a compact text summary the model can read at a glance.
          const totalFailed  = failed + refused + cancelled;
          const statusWord   = finished ? "finished" : "in progress";
          const lines: string[] = [
            `Import ${import_id}: ${statusWord} — ` +
            `${done}/${total_rows} done` +
            (pending     > 0 ? `, ${pending} pending`          : "") +
            (totalFailed > 0 ? `, ${totalFailed} not imported` : ""),
          ];
          if (failureGroups.length > 0) {
            lines.push(
              truncated
                ? `Failures (top ${MAX_FAILURE_GROUPS} of more unique reasons):`
                : "Failures:",
            );
            for (const g of failureGroups) {
              lines.push(`  ${g.status} ×${g.count}: ${g.reason}`);
            }
            if (truncated) {
              lines.push("  … further failure reasons not shown");
            }
          }

          return {
            content: [{ type: "text" as const, text: lines.join("\n") }],
            structuredContent: {
              import_id,
              total_rows,
              done,
              failed,
              refused,
              pending,
              finished,
              failure_groups:           failureGroups,
              failure_groups_truncated: truncated,
            },
          };
        });
      } catch (err) {
        return toolError(`Could not fetch import status: ${errorMessage(err)}`);
      }
    },
  );
}

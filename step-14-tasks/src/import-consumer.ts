import type { Message } from "@cloudflare/workers-types";
import { forTenant, getPool } from "./db";
import { resolveTenant } from "./tenant";
import type { OrderImportMessage } from "./tools/import";

// Roles permitted to import orders.
// A member demoted below these roles will have new rows refused immediately.
const IMPORT_ALLOWED_ROLES = new Set(["owner", "admin", "member"]);

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

function isValidMessage(body: unknown): body is OrderImportMessage {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.orgId        === "string" && b.orgId.length > 0 &&
    typeof b.userId       === "string" && b.userId.length > 0 &&
    typeof b.importId     === "string" && b.importId.length > 0 &&
    typeof b.rowIndex     === "number" &&
    typeof b.customerName === "string" &&
    typeof b.bindingName  === "string" && b.bindingName.length > 0 &&
    Array.isArray(b.items) && (b.items as unknown[]).length > 0
  );
}

// ---------------------------------------------------------------------------
// Main queue consumer
// ---------------------------------------------------------------------------

/**
 * Process one message from learn-mcp-step-14-order-imports.
 *
 * Which errors retry and which do not:
 *
 *   NEVER retry (ack immediately):
 *   ─ Malformed message body — retrying a structurally broken message will
 *     always fail; discard it and log.
 *   ─ User removed from org / org mismatch (→ status 'refused') — authority
 *     is gone; re-delivering does not restore membership.
 *   ─ Role insufficient (→ status 'refused') — same reason.
 *   ─ Import batch not found for this org (→ status 'refused') — the batch
 *     record was written before the messages were sent, so this indicates a
 *     crafted or orphaned message; retrying cannot create the batch.
 *   ─ Customer name not found (→ status 'failed') — the CSV data is wrong;
 *     the customer will not appear between retries.
 *   ─ SKU(s) not found (→ status 'failed') — same reason.
 *
 *   ALWAYS retry (msg.retry after delaySeconds):
 *   ─ D1 lookup threw — transient infrastructure failure; resolveTenant
 *     could not reach the auth database.
 *   ─ Neon connection error or timeout — a cold start, a Hyperdrive restart,
 *     or a TCP reset. forTenant retries the connection once internally;
 *     if it still fails, we retry the whole message.
 *   ─ Any other unexpected throw from forTenant — unknown transient fault.
 *
 * After max_retries (3) the message moves to learn-mcp-step-14-order-imports-dlq,
 * where processDlqMessage marks the row 'failed' and acks it so the import
 * finishes instead of waiting for the DLQ's message retention to expire.
 *
 * Idempotency is guaranteed by the import_rows upsert in step 3:
 *   A re-delivered message whose row is already 'done', 'refused', or 'cancelled'
 *   is acked without reinserting the order.
 *   A retry whose previous attempt set the row to 'failed' reclaims it as
 *   'processing' and tries the insert again (correct — the previous transaction
 *   rolled back or was deliberately not committed).
 */
export async function processImportMessage(
  msg: Message<OrderImportMessage>,
  env: Env,
): Promise<void> {
  // Guard: discard structurally malformed messages without retry.
  // Our code is the only producer, so malformed messages indicate a deployment
  // mismatch; retrying will not fix the body.
  if (!isValidMessage(msg.body)) {
    console.error("[import] malformed message body — discarding:", JSON.stringify(msg.body));
    msg.ack();
    return;
  }

  const { orgId, userId, importId, rowIndex, customerName, items, bindingName } = msg.body;
  const pool = getPool(env, bindingName);

  // 1. Re-check membership and role.
  //    resolveTenant queries D1 on every call, so a user removed or demoted
  //    after enqueue is caught here before any Neon write.
  let tenant: Awaited<ReturnType<typeof resolveTenant>>;
  try {
    tenant = await resolveTenant(env.AUTH, userId);
  } catch (err) {
    // D1 itself is unreachable — transient, retry.
    console.error("[import] D1 lookup failed, will retry:", err);
    msg.retry({ delaySeconds: 60 });
    return;
  }

  if (!tenant || tenant.orgId !== orgId) {
    await markRow(pool, orgId, importId, rowIndex, "refused",
      "User is no longer a member of this organization.").catch(() => {});
    msg.ack();
    return;
  }
  if (!IMPORT_ALLOWED_ROLES.has(tenant.role)) {
    await markRow(pool, orgId, importId, rowIndex, "refused",
      `Role "${tenant.role}" does not have permission to import orders.`).catch(() => {});
    msg.ack();
    return;
  }

  // 2–6: all inside one forTenant transaction so the step-7 tenant router
  //      sets app.tenant_id and RLS applies to every query.
  //      The idempotency write, data validation, order insert, and status
  //      update are atomic — a mid-flight crash leaves the row at 'processing'
  //      and the message is redelivered for a clean retry.
  try {
    await forTenant(pool, orgId, async (client) => {
      // 2. Verify this import batch belongs to the message's org.
      //    Prevents a crafted or misrouted message from touching another
      //    org's data. The batch row is inserted by the tool before any
      //    messages are sent, so a missing row is not a timing issue.
      const { rows: batches } = await client.query<{ import_id: string }>(
        `SELECT import_id FROM import_batches
         WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId],
      );
      if (batches.length === 0) {
        // Write refused inside this transaction so the status is atomic.
        await client.query(
          `INSERT INTO import_rows
             (org_id, import_id, row_index, status, error_message, processed_at)
           VALUES ($1, $2, $3, 'refused', $4, NOW())
           ON CONFLICT (org_id, import_id, row_index)
           DO UPDATE SET status        = 'refused',
                         error_message = EXCLUDED.error_message,
                         processed_at  = NOW()
           WHERE import_rows.status NOT IN ('done', 'refused', 'cancelled')`,
          [orgId, importId, rowIndex,
           `Import "${importId}" does not belong to this organization.`],
        );
        return; // Terminal — ack after forTenant commits.
      }

      // 3. Idempotency: atomically claim the row or detect it was already handled.
      //    done / refused / cancelled are permanent terminal states — ack without
      //    reinserting the order.
      //    failed can be overwritten ('processing') because that row came from a
      //    retriable error and the message is now being re-delivered for another attempt.
      const { rows: idempRows } = await client.query<{ status: string }>(
        `INSERT INTO import_rows (org_id, import_id, row_index, status)
         VALUES ($1, $2, $3, 'processing')
         ON CONFLICT (org_id, import_id, row_index)
         DO UPDATE SET status =
           CASE WHEN import_rows.status IN ('done', 'refused', 'cancelled')
             THEN import_rows.status
             ELSE 'processing'
           END
         RETURNING status`,
        [orgId, importId, rowIndex],
      );
      const existing = idempRows[0]?.status;
      if (existing === "done" || existing === "refused" || existing === "cancelled") {
        return; // Already terminal — ack without doing anything.
      }

      // 4. Validate data inside the same transaction so the status update is
      //    atomic with the validation result.
      //    Customer and product mismatches are permanent: the CSV data will not
      //    change between retries, so we mark the row 'failed' and ack (no retry).

      const { rows: custRows } = await client.query<{ id: string }>(
        `SELECT id FROM customers WHERE org_id = $1 AND name = $2`,
        [orgId, customerName],
      );
      if (custRows.length === 0) {
        await client.query(
          `UPDATE import_rows
           SET status = 'failed', error_message = $1, processed_at = NOW()
           WHERE org_id = $2 AND import_id = $3 AND row_index = $4`,
          [`Customer "${customerName}" not found.`, orgId, importId, rowIndex],
        );
        return; // Data error — ack after forTenant commits.
      }
      const customerId = custRows[0].id;

      const skus = items.map((i) => i.sku);
      const { rows: prodRows } = await client.query<{
        id: string;
        sku: string;
        unit_price: string;
      }>(
        `SELECT id, sku, unit_price::text
         FROM products
         WHERE org_id = $1 AND sku = ANY($2::text[])`,
        [orgId, skus],
      );
      const foundSkus = new Set(prodRows.map((p) => p.sku));
      const missing   = skus.filter((s) => !foundSkus.has(s));
      if (missing.length > 0) {
        const reason =
          `Product${missing.length > 1 ? "s" : ""} not found: ` +
          `${missing.map((s) => `"${s}"`).join(", ")}.`;
        await client.query(
          `UPDATE import_rows
           SET status = 'failed', error_message = $1, processed_at = NOW()
           WHERE org_id = $2 AND import_id = $3 AND row_index = $4`,
          [reason, orgId, importId, rowIndex],
        );
        return; // Data error — ack after forTenant commits.
      }
      const productMap = new Map(prodRows.map((p) => [p.sku, p]));

      // 5. Insert the order. The idempotency key is (org_id, import_id, row_index)
      //    held at status 'processing'. A re-delivered message sees status='done'
      //    at step 3 above and never reaches here, so this INSERT runs at most once
      //    per row even under at-least-once delivery.
      const { rows: orderRows } = await client.query<{ id: string }>(
        `INSERT INTO orders (org_id, customer_id, status)
         VALUES ($1, $2, 'pending')
         RETURNING id`,
        [orgId, customerId],
      );
      const orderId = orderRows[0].id;

      for (const item of items) {
        const prod = productMap.get(item.sku)!;
        await client.query(
          `INSERT INTO order_items
             (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5)`,
          [orgId, orderId, prod.id, item.quantity, prod.unit_price],
        );
      }

      // 6. Mark done atomically in the same transaction as the order insert.
      //    If the Worker crashes here and the transaction does not commit,
      //    the row stays at 'processing' and the message is redelivered.
      //    At step 3 the CASE re-enters 'processing' and the order is inserted
      //    fresh — no duplicate because the previous transaction rolled back.
      await client.query(
        `UPDATE import_rows
         SET status = 'done', order_id = $1, processed_at = NOW()
         WHERE org_id = $2 AND import_id = $3 AND row_index = $4`,
        [orderId, orgId, importId, rowIndex],
      );
    });

    msg.ack();
  } catch (err) {
    // Unexpected / transient error (connection reset, Neon cold start, timeout,
    // unknown Worker exception). Record the failure so get_import_status can
    // surface it, then ask Cloudflare to redeliver after a delay.
    // After max_retries (3) the message moves to the DLQ.
    const errText = err instanceof Error ? err.message : String(err);
    await markRow(pool, orgId, importId, rowIndex, "failed", errText).catch(() => {});
    msg.retry({ delaySeconds: 60 });
  }
}

// ---------------------------------------------------------------------------
// Dead-letter queue consumer
// ---------------------------------------------------------------------------

/**
 * Process one message from learn-mcp-step-14-order-imports-dlq.
 *
 * A message reaches the DLQ after exhausting max_retries on the main queue.
 * The main consumer typically already marked the row 'failed' on its last retry;
 * this handler ensures the row is recorded even if that write was lost (for
 * example, the Worker crashed between markRow and msg.retry). It never
 * overwrites a 'done', 'refused' or 'cancelled' row.
 *
 * Always acks — a message in the DLQ has already failed max_retries times,
 * and retrying here would just re-fill the DLQ. Without this consumer,
 * messages sit in the DLQ for the queue's retention period (currently one day)
 * and are silently deleted, leaving those import rows stuck in 'failed'
 * or 'processing' forever.
 */
export async function processDlqMessage(
  msg: Message<OrderImportMessage>,
  env: Env,
): Promise<void> {
  if (!isValidMessage(msg.body)) {
    console.error("[import-dlq] malformed message body — discarding:", JSON.stringify(msg.body));
    msg.ack();
    return;
  }

  const { orgId, importId, rowIndex, bindingName } = msg.body;
  const pool = getPool(env, bindingName);

  await markRow(
    pool, orgId, importId, rowIndex, "failed",
    "All retries exhausted. This row was not imported. Check Worker logs for the last error.",
  ).catch((err) => {
    // Log but do not rethrow — always ack so the DLQ drains.
    console.error("[import-dlq] markRow failed:", err);
  });

  msg.ack();
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

/**
 * Write a terminal status for one import row.
 * Uses INSERT ... ON CONFLICT DO UPDATE so it works whether the row exists or not.
 * Never overwrites a row already in a successful terminal state (done, refused,
 * cancelled) — the WHERE guard makes the update a no-op in those cases.
 * This matters for the DLQ consumer: a 'done' row that was redelivered to the
 * DLQ due to an ack loss must not be downgraded to 'failed'.
 */
async function markRow(
  pool: ReturnType<typeof getPool>,
  orgId: string,
  importId: string,
  rowIndex: number,
  status: "refused" | "failed" | "cancelled",
  errorMessage: string,
): Promise<void> {
  await forTenant(pool, orgId, async (client) => {
    await client.query(
      `INSERT INTO import_rows
         (org_id, import_id, row_index, status, error_message, processed_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (org_id, import_id, row_index)
       DO UPDATE SET status        = EXCLUDED.status,
                     error_message = EXCLUDED.error_message,
                     processed_at  = NOW()
       WHERE import_rows.status NOT IN ('done', 'refused', 'cancelled')`,
      [orgId, importId, rowIndex, status, errorMessage],
    );
  });
}

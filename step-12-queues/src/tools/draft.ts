import type { McpServer } from "@modelcontextprotocol/server";
import type { Pool } from "pg";
import { z } from "zod";
import { forTenant } from "../db";
import type { TenantCtx } from "../tenant";
import { getUserState, checkWriteRateLimit } from "../user-state";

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
// Output schemas
// ---------------------------------------------------------------------------

const DraftItemSchema = z.object({
  product_id: z.string().uuid(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  note: z.string().nullable(),
  unit_price: z.string(),
  line_total: z.string(),
});

const DraftSchema = z.object({
  items: z.array(DraftItemSchema),
  item_count: z.number().int(),
  estimated_total: z.string(),
});

const SubmittedOrderItemSchema = z.object({
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unit_price: z.string(),
  line_total: z.string(),
});

const SubmitDraftOutputSchema = z.object({
  id: z.string().uuid(),
  customer_name: z.string(),
  status: z.string(),
  placed_at: z.string(),
  items: z.array(SubmittedOrderItemSchema),
  total: z.string(),
});

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerDraftTools(
  server: McpServer,
  pool: Pool,
  env: Env,
  ctx: TenantCtx,
): void {
  const { orgId } = ctx;

  // ---- add_to_draft --------------------------------------------------------
  server.registerTool(
    "add_to_draft",
    {
      title: "Add item to draft order",
      description:
        "Add a product to the current user's draft order, or update its quantity if it is already " +
        "in the draft. Calling with the same SKU a second time replaces the quantity — it does not " +
        "add to it. Call view_draft to review the draft and submit_draft to place the order.",
      inputSchema: z.object({
        sku: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("Product SKU to add. Call list_products first to confirm it exists."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(9999)
          .describe("Units to include in the draft. Replaces any existing quantity for this SKU."),
        note: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe("Optional line note, e.g. 'gift wrap' or 'urgent'. Replaces any existing note."),
      }),
      outputSchema: z.object({
        added: z.object({
          product_id: z.string().uuid(),
          sku: z.string(),
          name: z.string(),
          quantity: z.number().int(),
          note: z.string().nullable(),
        }),
        draft_item_count: z.number().int(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // upsert — never removes other items
        idempotentHint: true,   // same sku+quantity always leaves the draft in the same state
        openWorldHint: false,
      },
    },
    async ({ sku, quantity, note }) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        // Validate the SKU and get the stable product ID from Neon.
        const product = await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<{ id: string; name: string }>(
            `SELECT id, name FROM products WHERE org_id = $1 AND sku = $2`,
            [orgId, sku],
          );
          return rows[0] ?? null;
        });

        if (!product) {
          return toolError(
            `Product with SKU "${sku}" not found. Call list_products to see available SKUs.`,
          );
        }

        const stub = getUserState(env, ctx);
        await stub.upsertDraftItem({
          id: product.id,
          product_id: product.id,
          quantity,
          note: note ?? null,
        });

        const draft = await stub.getDraft();

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Added ${quantity}× ${product.name} (${sku}) to draft.\n` +
                `Draft now has ${draft.length} item${draft.length === 1 ? "" : "s"}. ` +
                `Call view_draft to review or submit_draft to place the order.`,
            },
          ],
          structuredContent: {
            added: {
              product_id: product.id,
              sku,
              name: product.name,
              quantity,
              note: note ?? null,
            },
            draft_item_count: draft.length,
          },
        };
      } catch (err) {
        return toolError(`Could not add to draft: ${errorMessage(err)}`);
      }
    },
  );

  // ---- view_draft ----------------------------------------------------------
  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description:
        "Show the current user's draft order: all items added with add_to_draft, " +
        "each with its current SKU, name, quantity, unit price and estimated line total. " +
        "Returns an empty draft if nothing has been added yet. " +
        "Stock warnings are included for items whose quantity now exceeds available stock.",
      inputSchema: z.object({}),
      outputSchema: DraftSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const stub = getUserState(env, ctx);
        const draftItems = await stub.getDraft();

        if (draftItems.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Draft order is empty. Use add_to_draft to add items.",
              },
            ],
            structuredContent: { items: [], item_count: 0, estimated_total: "0.00" },
          };
        }

        // Enrich with current product data from Neon (name, SKU, price, stock).
        const productIds = draftItems.map((d) => d.product_id);
        const enriched = await forTenant(pool, orgId, async (client) => {
          const { rows } = await client.query<{
            id: string;
            sku: string;
            name: string;
            unit_price: string;
            stock_qty: number;
          }>(
            `SELECT id, sku, name, unit_price::text, stock_qty
             FROM products
             WHERE org_id = $1 AND id = ANY($2::uuid[])`,
            [orgId, productIds],
          );
          return rows;
        });

        const productMap = new Map(enriched.map((p) => [p.id, p]));

        // Build enriched items. Skip any product that has since been removed from
        // the catalogue (edge case; a stock warning covers quantity > stock_qty).
        const items = draftItems
          .map((d) => {
            const p = productMap.get(d.product_id);
            if (!p) return null;
            return {
              product_id: d.product_id,
              sku: p.sku,
              name: p.name,
              quantity: d.quantity,
              note: d.note,
              unit_price: p.unit_price,
              line_total: (parseFloat(p.unit_price) * d.quantity).toFixed(2),
              stock_qty: p.stock_qty, // kept only for text summary, stripped below
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);

        const estimatedTotal = items
          .reduce((sum, i) => sum + parseFloat(i.line_total), 0)
          .toFixed(2);

        const summary =
          `Draft order — ${items.length} item${items.length === 1 ? "" : "s"}, ` +
          `estimated total: $${estimatedTotal}:\n` +
          items
            .map(
              (i) =>
                `• ${i.quantity}× ${i.name} (${i.sku}) @ $${i.unit_price} = $${i.line_total}` +
                (i.note ? ` — ${i.note}` : "") +
                (i.quantity > i.stock_qty
                  ? ` ⚠ only ${i.stock_qty} in stock — adjust with add_to_draft`
                  : ""),
            )
            .join("\n");

        // Strip stock_qty — it is not part of the declared output schema.
        const outputItems = items.map(({ stock_qty: _dropped, ...rest }) => rest);

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            items: outputItems,
            item_count: outputItems.length,
            estimated_total: estimatedTotal,
          },
        };
      } catch (err) {
        return toolError(`Could not view draft: ${errorMessage(err)}`);
      }
    },
  );

  // ---- clear_draft ---------------------------------------------------------
  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Remove all items from the current user's draft order. " +
        "No order is created. Use this to discard the draft and start over. " +
        "submit_draft clears the draft automatically after a successful submission, " +
        "so only call this explicitly to abandon an in-progress draft.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,  // removes all draft items permanently
        idempotentHint: true,   // clearing an already-empty draft has the same result
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;

        const stub = getUserState(env, ctx);
        await stub.clearDraft();
        return {
          content: [{ type: "text" as const, text: "Draft order cleared." }],
          structuredContent: { cleared: true },
        };
      } catch (err) {
        return toolError(`Could not clear draft: ${errorMessage(err)}`);
      }
    },
  );

  // ---- submit_draft --------------------------------------------------------
  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Place an order from the current user's draft. " +
        "Validates the draft first: it must not be empty, the customer must exist " +
        "(exact name match), every product must still be in the catalogue, and " +
        "no quantity may exceed current stock. Returns a single recoverable error " +
        "listing ALL problems — fix them with add_to_draft and try again. " +
        "On success the draft is cleared and the placed order is returned. " +
        "Calling this twice creates two separate orders, so call view_draft first to confirm " +
        "before submitting.",
      inputSchema: z.object({
        customer_name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe(
            "Exact name of the customer as it appears in the customer list (case-sensitive). " +
              "Find names with list_orders or answer_business_question.",
          ),
      }),
      outputSchema: SubmitDraftOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // additive only: creates a new order and clears the draft
        idempotentHint: false,  // submitting twice creates two orders
        openWorldHint: false,
      },
    },
    async ({ customer_name }) => {
      try {
        const limited = await checkWriteRateLimit(env, ctx);
        if (limited) return limited;
        const stub = getUserState(env, ctx);
        const draftItems = await stub.getDraft();

        if (draftItems.length === 0) {
          return toolError(
            "Draft is empty. Use add_to_draft to add items before submitting.",
          );
        }

        // Track whether the INSERT committed so we know whether to clear the draft.
        // Set to true only after all order_items are inserted, right before the
        // callback returns — meaning the COMMIT is about to happen.
        let orderCreated = false;

        const result = await forTenant(pool, orgId, async (client) => {
          // 1. Look up the customer by exact name within this org.
          const { rows: custRows } = await client.query<{ id: string }>(
            `SELECT id FROM customers WHERE org_id = $1 AND name = $2`,
            [orgId, customer_name],
          );
          if (custRows.length === 0) {
            return toolError(
              `Customer "${customer_name}" not found. ` +
                `Use list_orders or answer_business_question (top_customers) to find customer names.`,
            );
          }
          const customerId = custRows[0].id;

          // 2. Batch-fetch all products in the draft in one round trip.
          const productIds = draftItems.map((d) => d.product_id);
          const { rows: prodRows } = await client.query<{
            id: string;
            sku: string;
            name: string;
            unit_price: string;
            stock_qty: number;
          }>(
            `SELECT id, sku, name, unit_price::text, stock_qty
             FROM products
             WHERE org_id = $1 AND id = ANY($2::uuid[])`,
            [orgId, productIds],
          );

          // 3. Report all missing products at once (a product removed from the
          //    catalogue since it was added to the draft).
          const foundIds = new Set(prodRows.map((p) => p.id));
          const missing = draftItems.filter((d) => !foundIds.has(d.product_id));
          if (missing.length > 0) {
            return toolError(
              `${missing.length} product${missing.length === 1 ? "" : "s"} in the draft ` +
                `no longer exist${missing.length === 1 ? "s" : ""} in this company's catalogue. ` +
                `Call clear_draft and re-add the remaining items to start a new draft.`,
            );
          }

          const productMap = new Map(prodRows.map((p) => [p.id, p]));

          // 4. Check stock for every item and collect all failures at once.
          const stockErrors: string[] = [];
          for (const item of draftItems) {
            const prod = productMap.get(item.product_id)!;
            if (item.quantity > prod.stock_qty) {
              stockErrors.push(
                `"${prod.sku}" (${prod.name}): requested ${item.quantity}, ` +
                  `only ${prod.stock_qty} in stock`,
              );
            }
          }
          if (stockErrors.length > 0) {
            return toolError(
              `Insufficient stock for ${stockErrors.length} ` +
                `item${stockErrors.length === 1 ? "" : "s"}:\n` +
                stockErrors.map((e) => `• ${e}`).join("\n") +
                `\nAdjust quantities with add_to_draft and submit again.`,
            );
          }

          // 5. Insert the order header.
          const { rows: orderRows } = await client.query<{
            id: string;
            placed_at: string;
          }>(
            `INSERT INTO orders (org_id, customer_id, status)
             VALUES ($1, $2, 'pending')
             RETURNING id, placed_at::text`,
            [orgId, customerId],
          );
          const { id: orderId, placed_at } = orderRows[0];

          // 6. Insert all line items atomically, snapshotting unit_price now
          //    so future price changes do not affect this order.
          for (const item of draftItems) {
            const prod = productMap.get(item.product_id)!;
            await client.query(
              `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, $4, $5)`,
              [orgId, orderId, prod.id, item.quantity, prod.unit_price],
            );
          }

          // 7. Build response. Setting orderCreated here — after all INSERTs succeed
          //    and before returning — means the flag is true only when the transaction
          //    is about to commit. If COMMIT fails, forTenant throws and we skip the
          //    clearDraft call in the outer scope, keeping the draft intact.
          const orderItems = draftItems.map((item) => {
            const prod = productMap.get(item.product_id)!;
            return {
              sku: prod.sku,
              name: prod.name,
              quantity: item.quantity,
              unit_price: prod.unit_price,
              line_total: (parseFloat(prod.unit_price) * item.quantity).toFixed(2),
            };
          });
          const total = orderItems
            .reduce((sum, li) => sum + parseFloat(li.line_total), 0)
            .toFixed(2);

          orderCreated = true;
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Order placed for ${customer_name}.\n` +
                  `ID: ${orderId}\n` +
                  `Status: pending\n` +
                  `Items: ${orderItems.map((i) => `${i.quantity}× ${i.name} @ $${i.unit_price}`).join(", ")}\n` +
                  `Total: $${total}\n` +
                  `Draft cleared.`,
              },
            ],
            structuredContent: {
              id: orderId,
              customer_name,
              status: "pending" as const,
              placed_at,
              items: orderItems,
              total,
            },
          };
        });

        // Clear the draft only after the transaction commits successfully.
        // This is intentionally outside forTenant so the Neon commit happens first.
        // Best-effort: a DO failure here does not undo the placed order.
        if (orderCreated) {
          try {
            await stub.clearDraft();
          } catch {
            // The order is in Neon; a stale draft is a minor UX issue, not data loss.
          }
        }

        return result;
      } catch (err) {
        return toolError(`Could not submit draft: ${errorMessage(err)}`);
      }
    },
  );
}

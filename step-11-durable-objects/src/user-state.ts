import { DurableObject } from "cloudflare:workers";
import type { TenantCtx } from "./tenant";

// A draft left unmodified for this long is silently discarded by the alarm.
const DRAFT_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// ---------------------------------------------------------------------------
// UserState: one SQLite-backed Durable Object per authenticated user.
//
// Name pattern: "org:<orgId>:user:<userId>"
// Both parts come exclusively from the verified token (resolved by
// resolveTenant() against D1 membership — never from tool input).
// Placing orgId first guarantees that two users who happen to share the
// same userId but belong to different companies always land on separate
// instances.  There is no string a caller can supply to cross that boundary.
// ---------------------------------------------------------------------------

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Both tables are created lazily on first access.  SQLite in a Durable
    // Object is per-instance and runs synchronously here in the constructor.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_items (
        id          TEXT    PRIMARY KEY,
        product_id  TEXT    NOT NULL,
        quantity    INTEGER NOT NULL DEFAULT 1,
        note        TEXT,
        updated_at  TEXT    NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limit (
        window_key TEXT    PRIMARY KEY,
        count      INTEGER NOT NULL DEFAULT 0,
        reset_at   TEXT    NOT NULL
      );
    `);
  }

  // ---- Draft order methods ------------------------------------------------

  getDraft(): Array<{
    id: string;
    product_id: string;
    quantity: number;
    note: string | null;
    updated_at: string;
  }> {
    return [
      ...this.ctx.storage.sql.exec<{
        id: string;
        product_id: string;
        quantity: number;
        note: string | null;
        updated_at: string;
      }>("SELECT id, product_id, quantity, note, updated_at FROM draft_items ORDER BY updated_at"),
    ];
  }

  upsertDraftItem(item: {
    id: string;
    product_id: string;
    quantity: number;
    note?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO draft_items (id, product_id, quantity, note, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         product_id = excluded.product_id,
         quantity   = excluded.quantity,
         note       = excluded.note,
         updated_at = excluded.updated_at`,
      item.id,
      item.product_id,
      item.quantity,
      item.note ?? null,
      now,
    );
    // Reset the 24-h idle timer every time the draft is modified.
    // If a rate-limit alarm fires sooner and finds the draft still fresh,
    // alarm() reschedules back to MAX(updated_at) + 24h.
    this.ctx.storage.setAlarm(Date.now() + DRAFT_EXPIRY_MS);
  }

  removeDraftItem(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM draft_items WHERE id = ?", id);
  }

  clearDraft(): void {
    this.ctx.storage.sql.exec("DELETE FROM draft_items");
  }

  // ---- Rate-limit counter -------------------------------------------------

  /**
   * Atomically increment the counter for windowKey.
   * If no row exists or the window has expired, the counter resets to 1.
   * Returns whether the call is within the limit, the resulting count, and
   * reset_at so callers can tell the model exactly when to retry.
   * Schedules an alarm to purge the row when the window closes.
   */
  checkAndIncrement(
    windowKey: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; count: number; reset_at: string } {
    const now = Date.now();
    const rows = [
      ...this.ctx.storage.sql.exec<{ count: number; reset_at: string }>(
        "SELECT count, reset_at FROM rate_limit WHERE window_key = ?",
        windowKey,
      ),
    ];

    if (rows.length === 0 || new Date(rows[0].reset_at).getTime() <= now) {
      const resetAt = new Date(now + windowMs).toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO rate_limit (window_key, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(window_key) DO UPDATE SET count = 1, reset_at = excluded.reset_at`,
        windowKey,
        resetAt,
      );
      // Alarm fires when the window closes and cleans up the stale row.
      this.ctx.storage.setAlarm(now + windowMs);
      return { allowed: true, count: 1, reset_at: resetAt };
    }

    const { count: current, reset_at } = rows[0];
    if (current >= limit) {
      return { allowed: false, count: current, reset_at };
    }

    this.ctx.storage.sql.exec(
      "UPDATE rate_limit SET count = count + 1 WHERE window_key = ?",
      windowKey,
    );
    return { allowed: true, count: current + 1, reset_at };
  }

  // ---- Alarm: purge rate-limit rows and expire stale drafts ----------------
  //
  // The alarm is set by two callers:
  //   • checkAndIncrement — schedules cleanup in windowMs (≈ 1 min).
  //   • upsertDraftItem   — resets a 24-h idle timer on every draft change.
  //
  // Because a DO has only one alarm, whichever call runs last wins. When the
  // rate-limit alarm fires early (before the draft has had time to expire),
  // this handler reschedules the alarm to MAX(updated_at) + 24h so the draft
  // expiry is never silently lost.
  //
  // When no requests arrive the runtime evicts this DO instance from memory
  // while keeping its SQLite state durable.  The alarm still fires at the
  // scheduled time: Cloudflare allocates a fresh instance, runs alarm(), and
  // then lets it be evicted again.  After the last alarm lapses (empty draft,
  // no active rate-limit windows) the runtime can evict the instance for good.

  override async alarm(): Promise<void> {
    const nowMs  = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Purge expired rate-limit rows (storage housekeeping only —
    //    rate limiting still works via the reset_at column without cleanup).
    this.ctx.storage.sql.exec(
      "DELETE FROM rate_limit WHERE reset_at <= ?",
      nowIso,
    );

    // 2. Check whether the draft has been idle for >= 24 hours.
    const [meta] = [
      ...this.ctx.storage.sql.exec<{ last_touch: string | null }>(
        "SELECT MAX(updated_at) AS last_touch FROM draft_items",
      ),
    ];
    const lastTouch = meta?.last_touch;
    if (lastTouch) {
      const expiresAt = new Date(lastTouch).getTime() + DRAFT_EXPIRY_MS;
      if (expiresAt <= nowMs) {
        // Draft has not been touched for 24 h — discard it silently.
        this.ctx.storage.sql.exec("DELETE FROM draft_items");
      } else {
        // Draft is still fresh (alarm fired early for rate-limit cleanup).
        // Reschedule so we revisit when the 24-h window actually closes.
        await this.ctx.storage.setAlarm(expiresAt);
      }
    }
    // If the draft is now empty (or was always empty), let the alarm lapse.
    // The runtime can evict this instance until the next incoming request.
  }
}

// ---------------------------------------------------------------------------
// Helper: get the UserState stub for the authenticated user.
//
// The name is constructed from verified TenantCtx fields only — orgId and
// userId come from resolveTenant(), which re-checks D1 membership on every
// request.  No tool or external caller can influence the name.
// ---------------------------------------------------------------------------

export function getUserState(env: Env, ctx: TenantCtx): DurableObjectStub<UserState> {
  const name = `org:${ctx.orgId}:user:${ctx.userId}`;
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

// ---------------------------------------------------------------------------
// Rate-limit helper for write tools.
//
// Every write tool calls this first. At most 20 write-tool calls per user per
// minute are allowed; the counter lives in the user's UserState DO so it is
// strongly consistent and isolated per company (the DO name includes orgId).
// Returns null when the call is allowed, or a recoverable tool-error value
// that tells the model when the window resets.
// ---------------------------------------------------------------------------

const WRITE_LIMIT      = 20;
const WRITE_WINDOW_MS  = 60_000; // 1 minute
const WRITE_WINDOW_KEY = "writes";

type RateLimitError = { isError: true; content: Array<{ type: "text"; text: string }> };

export async function checkWriteRateLimit(
  env: Env,
  ctx: TenantCtx,
): Promise<RateLimitError | null> {
  const stub = getUserState(env, ctx);
  const { allowed, count, reset_at } = await stub.checkAndIncrement(
    WRITE_WINDOW_KEY,
    WRITE_LIMIT,
    WRITE_WINDOW_MS,
  );
  if (allowed) return null;

  const retryInSec = Math.max(1, Math.ceil((new Date(reset_at).getTime() - Date.now()) / 1000));
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Rate limit exceeded: at most ${WRITE_LIMIT} write-tool calls per minute. ` +
          `${count} call${count === 1 ? "" : "s"} used in this window. ` +
          `Try again in ${retryInSec} second${retryInSec === 1 ? "" : "s"} ` +
          `(window resets at ${reset_at}).`,
      },
    ],
  };
}

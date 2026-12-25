import { Pool } from "pg";
import type { PoolClient } from "pg";

// One connection per Workers isolate is the right ceiling here.
// Workers isolates are single-threaded; they do not need a larger pool,
// and Hyperdrive manages the real server-side pool on Cloudflare's edge —
// so this Pool is effectively a lightweight proxy wrapper.
const MAX_CONNECTIONS = 1;

// Pool cache keyed on the env object (via WeakMap) so that:
// - Different test envs each get their own independent cache (no stale pools).
// - In production, the same Env object is reused across requests in an isolate,
//   giving one Pool per Hyperdrive binding for the lifetime of the isolate.
const poolsByEnv = new WeakMap<object, Map<string, Pool>>();

/**
 * Returns (or creates and caches) a pg.Pool for the given Hyperdrive binding.
 *
 * bindingName is the key in Env, e.g. "HYPERDRIVE" for the shared tier or
 * "HYPERDRIVE_ENT1" for an enterprise tenant's dedicated database.
 * Tools never call this directly — only server.ts touches it.
 */
export function getPool(env: Env, bindingName: string): Pool {
  let envPools = poolsByEnv.get(env as object);
  if (!envPools) {
    envPools = new Map<string, Pool>();
    poolsByEnv.set(env as object, envPools);
  }

  const cached = envPools.get(bindingName);
  if (cached) return cached;

  // env[bindingName] is a Hyperdrive binding — a standard Cloudflare binding
  // that exposes .connectionString. Using `unknown` cast to avoid adding every
  // possible binding name to Env directly.
  const hyperdrive = (env as unknown as Record<string, { connectionString?: string } | undefined>)[bindingName];
  if (!hyperdrive?.connectionString) {
    throw new Error(`Hyperdrive binding "${bindingName}" not configured`);
  }

  const pool = createPool(hyperdrive.connectionString);
  envPools.set(bindingName, pool);
  return pool;
}

export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: MAX_CONNECTIONS,
    // idleTimeoutMillis: 1 means connections are released from the pool almost
    // immediately after each transaction, minimising the window in which a stale
    // connection (closed by Neon/Hyperdrive between requests) can trigger an
    // unhandled socket rejection that would crash the isolate with a 502.
    // With Hyperdrive the proxy is co-located with the Worker, so re-connecting
    // is cheap.
    idleTimeoutMillis: 1,
    // Fail fast instead of hanging: if Hyperdrive is unreachable the tool call
    // returns a toolError rather than timing out and causing a 502.
    connectionTimeoutMillis: 10_000,
    // Do not set ssl here. Neon connection strings carry sslmode=require,
    // which pg honours automatically. Setting ssl:true breaks local
    // Postgres connections that do not have SSL configured.
  });

  // A client sitting idle in the pool can still receive a server error
  // (e.g. the database restarts, the network drops). pg emits that as an
  // 'error' event on the pool. Without a listener Node.js would treat it
  // as an uncaught exception and crash the Worker isolate.
  pool.on("error", (err) => {
    console.error("[pg pool] idle client error:", err.message);
  });

  // Attach an error listener to every new physical connection. The pool's
  // own listener above covers idle slots; this one covers a client while it
  // is checked out and in use. A mid-query TCP reset would otherwise emit an
  // unhandled 'error' event and crash the isolate before the query promise
  // can reject cleanly.
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      console.error("[pg client] connection error:", err.message);
    });
  });

  return pool;
}

// Returns true for errors caused by a stale or broken TCP connection so that
// forTenant can destroy the client and retry with a fresh one.
function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("socket") ||
    msg.includes("closed") ||
    msg.includes("connection terminated") ||
    msg.includes("connection reset") ||
    msg.includes("econnreset") ||
    msg.includes("epipe") ||
    msg.includes("connection timeout")
  );
}

// Opens a transaction, sets app.tenant_id for this transaction only,
// runs fn(client), then commits. Rolls back and rethrows on any error.
//
// set_config('app.tenant_id', orgId, true) — the third argument (is_local)
// makes the GUC transaction-local: it is cleared automatically when the
// transaction ends. A pooled connection therefore can never carry one
// company's context into the next request.
//
// On connection errors (stale socket, Hyperdrive restart) the client is
// destroyed (not returned to the pool) and the call is retried once so that
// transient connectivity issues don't surface as 502s to the user.
export async function forTenant<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const attempt = async (): Promise<T> => {
    const client = await pool.connect();
    let destroy = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      destroy = isConnectionError(err);
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      // destroy: true removes the connection from the pool entirely instead of
      // returning it, so the next caller gets a guaranteed-fresh connection.
      client.release(destroy);
    }
  };

  try {
    return await attempt();
  } catch (err) {
    if (isConnectionError(err)) {
      // Stale connection — retry once with a fresh one.
      return attempt();
    }
    throw err;
  }
}

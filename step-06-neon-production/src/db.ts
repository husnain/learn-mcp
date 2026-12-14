import { Pool } from "pg";
import type { PoolClient } from "pg";

// One connection per Workers isolate is the right ceiling here.
// Workers isolates are single-threaded; they do not need a larger pool,
// and Hyperdrive manages the real server-side pool on Cloudflare's edge —
// so this Pool is effectively a lightweight proxy wrapper.
const MAX_CONNECTIONS = 1;

export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: MAX_CONNECTIONS,
    idleTimeoutMillis: 10_000,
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

// Opens a transaction, sets app.tenant_id for this transaction only,
// runs fn(client), then commits. Rolls back and rethrows on any error.
//
// set_config('app.tenant_id', orgId, true) — the third argument (is_local)
// makes the GUC transaction-local: it is cleared automatically when the
// transaction ends. A pooled connection therefore can never carry one
// company's context into the next request.
export async function forTenant<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

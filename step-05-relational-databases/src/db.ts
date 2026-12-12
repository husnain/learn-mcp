import { Pool } from "pg";

// One connection per Workers isolate is the right ceiling here.
// Workers isolates are single-threaded; they do not need a larger pool,
// and Hyperdrive (step 6) manages the real server-side pool on Cloudflare's
// edge — so this Pool is effectively a lightweight proxy wrapper.
const MAX_CONNECTIONS = 1;

export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: MAX_CONNECTIONS,
    idleTimeoutMillis: 10_000,
    // Do not set ssl here. Neon connection strings carry sslmode=require,
    // which pg honours automatically. Setting ssl:true here would break
    // local Postgres connections that don't have SSL configured.
  });

  // A client that is sitting idle in the pool can still receive an error from
  // the server (e.g. the database restarts, the network drops). pg emits that
  // as an 'error' event on the pool. Without a listener Node.js would treat
  // it as an uncaught exception and crash the Worker isolate.
  pool.on("error", (err) => {
    console.error("[pg pool] idle client error:", err.message);
  });

  // For every new physical connection the pool opens, attach an error listener
  // to the underlying Client. The pool's own listener above covers idle slots;
  // this one covers a client while it is checked out and in use. A mid-query
  // TCP reset would otherwise emit an unhandled 'error' event on the client
  // object and crash the isolate before the query promise can reject cleanly.
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      console.error("[pg client] connection error:", err.message);
    });
  });

  return pool;
}

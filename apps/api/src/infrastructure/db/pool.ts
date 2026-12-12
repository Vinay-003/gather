import pg from "pg";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(
  connectionString: string,
  max = 5,
  mode: "runtime" | "administrative" = "administrative",
): Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ...(mode === "runtime"
      ? {
          query_timeout: 10_000,
          // A session SET works through the Supabase session pooler as well as
          // direct PostgreSQL. Await initialization before handing out the client.
          onConnect: async (client: pg.ClientBase) => {
            await client.query("SET lock_timeout = '3s'; SET statement_timeout = '8s'");
          },
        }
      : {}),
  });
  pool.on("error", (err) => {
    // Unexpected idle-client errors: log without connection details.
    console.error("pool error", err.message);
  });
  return pool;
}

/**
 * Run `work` in a READ COMMITTED transaction on one pooled connection.
 * Sets a 3s lock_timeout and 8s statement_timeout for the transaction.
 * The connection is always released.
 */
export async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  // pg-pool handles errors while idle. A checked-out PostgreSQL client can
  // also emit a connection error after an in-flight query has rejected.
  const onConnectionError = () => {
    discard = true;
  };
  client.on("error", onConnectionError);
  try {
    // One round trip: begin + transaction-local timeouts (literal SQL only).
    await client.query("BEGIN; SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '8s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw err;
  } finally {
    client.release(discard);
    client.off("error", onConnectionError);
  }
}

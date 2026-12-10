import pg from "pg";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string, max = 5): Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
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
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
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
      /* connection may already be broken; release discards it */
    }
    throw err;
  } finally {
    client.release();
  }
}

import type { PoolClient } from "./pool.js";

/** Call after signature verification, in the same transaction as the side effect. */
export async function claimInternalNonce(
  client: PoolClient,
  identity: { sender: "edge" | "api"; nonce: string; timestamp: number },
): Promise<boolean> {
  if (!Number.isSafeInteger(identity.timestamp)) return false;
  const result = await client.query(
    `INSERT INTO internal_request_nonces (sender, nonce, expires_at)
     SELECT $1, $2, to_timestamp($3) + interval '121 seconds'
     WHERE abs(extract(epoch FROM clock_timestamp()) - $3) <= 60
     ON CONFLICT DO NOTHING RETURNING nonce`,
    [identity.sender, identity.nonce, identity.timestamp],
  );
  return result.rowCount === 1;
}

/** Bounded cleanup; never remove a nonce inside the signature acceptance window. */
export async function pruneInternalNonces(client: PoolClient, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid cleanup limit");
  const result = await client.query(
    `DELETE FROM internal_request_nonces WHERE (sender, nonce) IN (
       SELECT sender, nonce FROM internal_request_nonces
       WHERE expires_at < clock_timestamp() ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
     )`,
    [limit],
  );
  return result.rowCount ?? 0;
}

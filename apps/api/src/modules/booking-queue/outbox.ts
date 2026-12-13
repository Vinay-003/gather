import type { Pool } from "../../infrastructure/db/pool.js";

export interface OutboxClaim {
  id: string;
  owner: string;
  attempt: number;
  payload: unknown;
}

/** Claims one due message atomically. Attempt is a fencing token for acknowledgments. */
export async function claimOutbox(
  pool: Pool,
  owner: string,
  leaseSeconds: number,
): Promise<OutboxClaim | null> {
  if (
    !owner ||
    owner.length > 128 ||
    !Number.isInteger(leaseSeconds) ||
    leaseSeconds < 1 ||
    leaseSeconds > 300
  )
    throw new Error("Invalid outbox lease");
  const result = await pool.query<{ id: string; attempt_count: number; payload: unknown }>(
    `UPDATE booking_outbox SET lease_owner=$1,lease_expires_at=clock_timestamp()+($2 * interval '1 second'),
       attempt_count=attempt_count+1 WHERE id=(
         SELECT id FROM booking_outbox WHERE delivered_at IS NULL AND next_attempt_at <= clock_timestamp()
           AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
         ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING id,attempt_count,payload`,
    [owner, leaseSeconds],
  );
  const row = result.rows[0];
  return row ? { id: row.id, owner, attempt: row.attempt_count, payload: row.payload } : null;
}

export async function markOutboxDelivered(pool: Pool, claim: OutboxClaim): Promise<boolean> {
  const result = await pool.query(
    `UPDATE booking_outbox SET delivered_at=clock_timestamp(),lease_owner=NULL,
    lease_expires_at=NULL,last_error=NULL WHERE id=$1 AND lease_owner=$2 AND attempt_count=$3
    AND delivered_at IS NULL AND lease_expires_at > clock_timestamp()`,
    [claim.id, claim.owner, claim.attempt],
  );
  return result.rowCount === 1;
}

export async function retryOutbox(pool: Pool, claim: OutboxClaim, delaySeconds: number): Promise<boolean> {
  if (!Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 3600)
    throw new Error("Invalid retry delay");
  const result = await pool.query(
    `UPDATE booking_outbox SET next_attempt_at=clock_timestamp()+($4 * interval '1 second'),
    lease_owner=NULL,lease_expires_at=NULL,last_error='delivery failed' WHERE id=$1 AND lease_owner=$2
    AND attempt_count=$3 AND delivered_at IS NULL AND lease_expires_at > clock_timestamp()`,
    [claim.id, claim.owner, claim.attempt, delaySeconds],
  );
  return result.rowCount === 1;
}

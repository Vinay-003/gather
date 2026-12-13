import { type Pool, type PoolClient, withTransaction } from "../../infrastructure/db/pool.js";

export interface ExecutionClaim {
  requestId: string;
  eventId: string;
  saleGeneration: string;
  sequenceNumber: number;
  owner: string;
  attempt: number;
}

/** Claims only the earliest unresolved request; a locked or delayed head blocks its sale. */
export async function claimNextForSale(
  pool: Pool,
  eventId: string,
  saleGeneration: string,
  owner: string,
  leaseSeconds: number,
): Promise<ExecutionClaim | null> {
  if (
    !owner ||
    owner.length > 128 ||
    !Number.isInteger(leaseSeconds) ||
    leaseSeconds < 1 ||
    leaseSeconds > 300
  )
    throw new Error("Invalid lease settings");
  return withTransaction(pool, async (client) => {
    const event = await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE SKIP LOCKED", [eventId]);
    if (!event.rowCount) return null;
    const sale = await client.query(
      "SELECT event_id FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [eventId, saleGeneration],
    );
    if (!sale.rowCount) return null;
    const head = await client.query<{ id: string; sequence_number: string; status: string; due: boolean }>(
      `SELECT id, sequence_number, status,
        CASE WHEN status='PROCESSING' THEN lease_expires_at <= clock_timestamp()
             ELSE next_attempt_at <= clock_timestamp() END AS due
       FROM booking_requests WHERE event_id=$1 AND sale_generation=$2
       AND status IN ('PENDING','RETRY_PENDING','PROCESSING') ORDER BY sequence_number LIMIT 1 FOR UPDATE`,
      [eventId, saleGeneration],
    );
    const row = head.rows[0];
    if (!row || !row.due) return null;
    const updated = await client.query<{ attempt_count: number }>(
      `UPDATE booking_requests SET status='PROCESSING', lease_owner=$2,
       lease_expires_at=clock_timestamp()+($3 * interval '1 second'), attempt_count=attempt_count+1,
       processing_started_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=$1 RETURNING attempt_count`,
      [row.id, owner, leaseSeconds],
    );
    return {
      requestId: row.id,
      eventId,
      saleGeneration,
      sequenceNumber: Number(row.sequence_number),
      owner,
      attempt: updated.rows[0]!.attempt_count,
    };
  });
}

/** The callback must perform all side effects in this transaction, before releasing the event lock. */
export async function withCurrentClaim<T>(
  pool: Pool,
  claim: ExecutionClaim,
  work: (client: PoolClient) => Promise<T>,
): Promise<T | null> {
  return withTransaction(pool, async (client) => {
    const event = await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [claim.eventId]);
    if (!event.rowCount) return null;
    const sale = await client.query(
      "SELECT event_id FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [claim.eventId, claim.saleGeneration],
    );
    if (!sale.rowCount) return null;
    const request = await client.query(
      `SELECT id FROM booking_requests WHERE id=$1 AND event_id=$2 AND sale_generation=$3
       AND sequence_number=$4 AND status='PROCESSING' AND lease_owner=$5 AND attempt_count=$6
       AND lease_expires_at > clock_timestamp() FOR UPDATE`,
      [
        claim.requestId,
        claim.eventId,
        claim.saleGeneration,
        claim.sequenceNumber,
        claim.owner,
        claim.attempt,
      ],
    );
    return request.rowCount ? work(client) : null;
  });
}

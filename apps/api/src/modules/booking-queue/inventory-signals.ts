import { randomUUID } from "node:crypto";
import { admissionSkipRequestSchema } from "@gather/contracts";
import type { PoolClient } from "../../infrastructure/db/pool.js";
import { AppError } from "../../shared/errors.js";

/** Caller holds the event row lock and performs the inventory change in this transaction. */
export async function publishInventoryChange(client: PoolClient, eventId: string): Promise<void> {
  const reopenCondition = `s.sale_status='SOLD_OUT' AND s.sale_opens_at<=clock_timestamp()
        AND s.sale_closes_at>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM sale_transitions t WHERE t.event_id=s.event_id AND t.sale_generation=s.sale_generation)`;
  const sale = await client.query<{
    sale_generation: string;
    inventory_version: string;
    available_seats: number;
  }>(
    `UPDATE event_sales s SET inventory_version=s.inventory_version+1,
      sale_status=CASE WHEN ${reopenCondition}
        THEN 'SALE_OPEN'::sale_status ELSE s.sale_status END,
      updated_at=clock_timestamp()
     FROM events e WHERE s.event_id=$1 AND s.event_id=e.id AND s.is_current AND s.booking_mode='QUEUED'
     RETURNING s.sale_generation,s.inventory_version,e.available_seats`,
    [eventId],
  );
  const row = sale.rows[0];
  if (!row) return;
  const id = randomUUID();
  const payload = {
    id,
    eventId,
    saleGeneration: row.sale_generation,
    type: "INVENTORY_CHANGED",
    version: Number(row.inventory_version),
    availableSeats: row.available_seats,
  };
  await client.query(
    `INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload)
     VALUES($1,'INVENTORY_CHANGED',$2,$2,$3,$4)`,
    [id, eventId, row.sale_generation, JSON.stringify(payload)],
  );
}

export interface SoldOutCutoff {
  sequenceNumber: number;
  version: number;
}

/**
 * Records the sold-out cutoff iff PostgreSQL authoritatively observes zero
 * seats for a QUEUED sale in SALE_OPEN. Caller must hold the event row lock
 * (and normally the sale row lock) in this transaction, which serializes the
 * observation against cancellations and seat additions: either they committed
 * first (seats > 0, no cutoff) or they commit after (a newer inventory
 * version clears the cutoff). Idempotent: an existing cutoff is kept.
 * The cutoff columns are retained after a restock as the historical record
 * the admission-skip watermark validates against; a later sellout of the
 * reopened sale overwrites them with the new cycle's cursor and version.
 */
export async function recordSoldOutCutoffIfDrained(
  client: PoolClient,
  eventId: string,
): Promise<SoldOutCutoff | null> {
  const updated = await client.query<{
    sale_generation: string;
    inventory_version: string;
    sold_out_cutoff_sequence: string;
  }>(
    `UPDATE event_sales s SET sale_status='SOLD_OUT',
       sold_out_cutoff_sequence=s.admission_cursor,
       sold_out_inventory_version=s.inventory_version+1,
       inventory_version=s.inventory_version+1,
       updated_at=clock_timestamp()
     FROM events e WHERE s.event_id=$1 AND s.event_id=e.id AND s.is_current
       AND s.booking_mode='QUEUED' AND s.sale_status='SALE_OPEN'
       AND e.available_seats=0
     RETURNING s.sale_generation,s.inventory_version,s.sold_out_cutoff_sequence`,
    [eventId],
  );
  const row = updated.rows[0];
  if (!row) return null;
  const cutoff: SoldOutCutoff = {
    sequenceNumber: Number(row.sold_out_cutoff_sequence),
    version: Number(row.inventory_version),
  };
  const id = randomUUID();
  const payload = {
    id,
    eventId,
    saleGeneration: row.sale_generation,
    type: "INVENTORY_CHANGED",
    version: cutoff.version,
    availableSeats: 0,
    soldOutCutoffSequence: cutoff.sequenceNumber,
  };
  await client.query(
    `INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload)
     VALUES($1,'INVENTORY_CHANGED',$2,$2,$3,$4)`,
    [id, eventId, row.sale_generation, JSON.stringify(payload)],
  );
  return cutoff;
}

/**
 * Authorizes a bounded sold-out rejection batch under the event/sale locks.
 * The grant and watermark commit before edge materialization. Exact retries
 * return the durable grant even if a later restock changed inventory.
 */
export async function advanceAdmissionSkipInTransaction(client: PoolClient, raw: unknown) {
  const parsed = admissionSkipRequestSchema.safeParse(raw);
  if (!parsed.success) throw AppError.validation("Invalid admission-skip report");
  const input = {
    eventId: parsed.data.eventId.toLowerCase(),
    saleGeneration: parsed.data.saleGeneration.toLowerCase(),
    skipUntilSequence: parsed.data.skipUntilSequence,
    cutoffVersion: parsed.data.cutoffVersion,
  };
  const event = await client.query<{ available_seats: number }>(
    "SELECT available_seats FROM events WHERE id=$1 FOR UPDATE",
    [input.eventId],
  );
  const sale = await client.query<{
    is_current: boolean;
    sale_status: string;
    admission_cursor: string;
    inventory_version: string;
    sold_out_cutoff_sequence: string | null;
    sold_out_inventory_version: string | null;
    admission_skip_until: string;
  }>(
    "SELECT is_current,sale_status,admission_cursor,inventory_version,sold_out_cutoff_sequence,sold_out_inventory_version,admission_skip_until FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
    [input.eventId, input.saleGeneration],
  );
  const row = sale.rows[0];
  if (!row || !row.is_current || !event.rowCount)
    throw AppError.conflict("SALE_GENERATION_MISMATCH", "The sale has changed");
  const replay = await client.query(
    "SELECT 1 FROM sold_out_rejection_grants WHERE event_id=$1 AND sale_generation=$2 AND cutoff_version=$3 AND skip_until_sequence=$4",
    [input.eventId, input.saleGeneration, input.cutoffVersion, input.skipUntilSequence],
  );
  const current = Number(row.admission_skip_until);
  if (replay.rowCount) return { admissionSkipUntil: current };
  if (row.sold_out_cutoff_sequence === null || row.sold_out_inventory_version === null)
    throw AppError.conflict("NO_SOLD_OUT_CUTOFF", "No sold-out cutoff is recorded for this sale");
  if (
    row.sale_status !== "SOLD_OUT" ||
    event.rows[0]!.available_seats !== 0 ||
    Number(row.inventory_version) !== input.cutoffVersion ||
    Number(row.sold_out_inventory_version) !== input.cutoffVersion
  )
    throw AppError.conflict("CUTOFF_VERSION_MISMATCH", "Sold-out cutoff is no longer current");
  if (input.skipUntilSequence <= Math.max(current, Number(row.sold_out_cutoff_sequence)))
    return { admissionSkipUntil: current };
  const effective = Math.max(current, Number(row.admission_cursor));
  if (input.skipUntilSequence > effective + 100)
    throw AppError.validation("Rejection grant exceeds the bounded batch size");
  await client.query(
    "INSERT INTO sold_out_rejection_grants(event_id,sale_generation,cutoff_version,skip_until_sequence) VALUES($1,$2,$3,$4)",
    [input.eventId, input.saleGeneration, input.cutoffVersion, input.skipUntilSequence],
  );
  await client.query(
    "UPDATE event_sales SET admission_skip_until=$3,updated_at=clock_timestamp() WHERE event_id=$1 AND sale_generation=$2",
    [input.eventId, input.saleGeneration, input.skipUntilSequence],
  );
  return { admissionSkipUntil: input.skipUntilSequence };
}

import { randomUUID } from "node:crypto";
import type { PoolClient } from "../../infrastructure/db/pool.js";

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
      sold_out_cutoff_sequence=CASE WHEN ${reopenCondition} THEN NULL ELSE s.sold_out_cutoff_sequence END,
      sold_out_inventory_version=CASE WHEN ${reopenCondition} THEN NULL ELSE s.sold_out_inventory_version END,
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
       AND s.sold_out_cutoff_sequence IS NULL AND e.available_seats=0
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

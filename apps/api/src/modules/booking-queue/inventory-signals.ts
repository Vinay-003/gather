import { randomUUID } from "node:crypto";
import type { PoolClient } from "../../infrastructure/db/pool.js";

/** Caller holds the event row lock and performs the inventory change in this transaction. */
export async function publishInventoryChange(client: PoolClient, eventId: string): Promise<void> {
  const sale = await client.query<{
    sale_generation: string;
    inventory_version: string;
    available_seats: number;
  }>(
    `UPDATE event_sales s SET inventory_version=s.inventory_version+1,
      sale_status=CASE WHEN s.sale_status='SOLD_OUT' AND s.sale_opens_at<=clock_timestamp()
        AND s.sale_closes_at>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM sale_transitions t WHERE t.event_id=s.event_id AND t.sale_generation=s.sale_generation)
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

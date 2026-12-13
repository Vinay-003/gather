import { randomUUID } from "node:crypto";
import type { Pool } from "../../infrastructure/db/pool.js";
import { executeClaim } from "./execution.js";
import { claimNextForSale } from "./lease-repository.js";
import { startWorkerLoop } from "./worker-lifecycle.js";

/** Inspect each sale's earliest unresolved request; never skip a delayed head. */
export async function runBookingWorkerCycle(
  pool: Pool,
  owner: string,
  state = { offset: 0 },
): Promise<boolean> {
  const candidates = await pool.query<{ event_id: string; sale_generation: string }>(
    `
    SELECT head.event_id, head.sale_generation FROM (
      SELECT DISTINCT ON (event_id,sale_generation) event_id,sale_generation,status,
        next_attempt_at,lease_expires_at,sequence_number
      FROM booking_requests WHERE status IN ('PENDING','PROCESSING','RETRY_PENDING')
      ORDER BY event_id,sale_generation,sequence_number
    ) head JOIN event_sales s ON s.event_id=head.event_id AND s.sale_generation=head.sale_generation
    WHERE (CASE WHEN head.status='PROCESSING' THEN head.lease_expires_at <= clock_timestamp()
                ELSE head.next_attempt_at <= clock_timestamp() END)
      AND (s.sale_status NOT IN ('PAUSED','DRAFT','WAITING_ROOM_OPEN') OR (s.sale_status='PAUSED' AND EXISTS (
        SELECT 1 FROM sale_transitions t WHERE t.event_id=s.event_id
          AND t.sale_generation=s.sale_generation AND t.fenced_at IS NULL
      )))
      AND (s.sale_status <> 'SALE_OPEN' OR s.sale_opens_at <= clock_timestamp())
    ORDER BY head.next_attempt_at, head.event_id, head.sale_generation LIMIT 32 OFFSET $1`,
    [state.offset],
  );
  for (const candidate of candidates.rows) {
    const claim = await claimNextForSale(pool, candidate.event_id, candidate.sale_generation, owner, 30);
    if (claim) {
      state.offset += candidates.rows.indexOf(candidate) + 1;
      await executeClaim(pool, claim);
      return true;
    }
  }
  state.offset = candidates.rows.length === 32 ? state.offset + 32 : 0;
  return false;
}

export function startBookingWorker(pool: Pool, enabled: boolean, onError: (error: unknown) => void) {
  const owner = `booking-${randomUUID()}`;
  const state = { offset: 0 };
  const loop = startWorkerLoop({
    enabled,
    concurrency: 2,
    run: async () => {
      const worked = await runBookingWorkerCycle(pool, owner, state);
      await pool.query(
        `INSERT INTO booking_worker_heartbeats(worker_id,expires_at)
        VALUES ($1,clock_timestamp()+interval '90 seconds')
        ON CONFLICT (worker_id) DO UPDATE SET expires_at=EXCLUDED.expires_at`,
        [owner],
      );
      await pool.query(`DELETE FROM booking_worker_heartbeats WHERE worker_id IN
        (SELECT worker_id FROM booking_worker_heartbeats WHERE expires_at < clock_timestamp() LIMIT 100)`);
      return worked;
    },
    onError,
  });
  return {
    stop: async () => {
      await loop.stop();
      if (enabled) await pool.query("DELETE FROM booking_worker_heartbeats WHERE worker_id=$1", [owner]);
    },
  };
}

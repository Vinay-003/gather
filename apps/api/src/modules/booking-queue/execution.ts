import { randomUUID } from "node:crypto";
import type { Pool } from "../../infrastructure/db/pool.js";
import { BookingsRepository } from "../bookings/repository.js";
import { recordSoldOutCutoffIfDrained } from "./inventory-signals.js";
import { type ExecutionClaim, withCurrentClaim } from "./lease-repository.js";

type Outcome = { status: "CONFIRMED"; bookingId: string } | { status: "REJECTED"; failureCode: string };

/** Recover an outcome after an uncertain commit without performing any booking effects. */
export async function recoverExecutionOutcome(pool: Pool, claim: ExecutionClaim): Promise<Outcome | null> {
  const result = await pool.query<{ status: string; booking_id: string | null; failure_code: string | null }>(
    `SELECT status, booking_id, failure_code FROM booking_requests
     WHERE id=$1 AND event_id=$2 AND sale_generation=$3 AND sequence_number=$4`,
    [claim.requestId, claim.eventId, claim.saleGeneration, claim.sequenceNumber],
  );
  const row = result.rows[0];
  if (row?.status === "CONFIRMED" && row.booking_id)
    return { status: "CONFIRMED", bookingId: row.booking_id };
  if (row?.status === "REJECTED" && row.failure_code)
    return { status: "REJECTED", failureCode: row.failure_code };
  return null;
}

/** Executes and records an outcome under event -> sale -> request locks; no network calls. */
export async function executeClaim(pool: Pool, claim: ExecutionClaim): Promise<Outcome | null> {
  return withCurrentClaim(pool, claim, async (client) => {
    const result = await client.query<{
      user_id: string;
      requested_quantity: number;
      waiting_entry_id: string;
      admission_id: string;
      available_seats: number;
      price_paise: string;
      deleted: boolean;
      started: boolean;
      is_current: boolean;
      booking_mode: string;
      sale_status: string;
      sale_not_open: boolean;
      sale_closed: boolean;
      max_tickets_per_user: number;
      transition_open: boolean;
    }>(
      `SELECT r.user_id,r.requested_quantity,r.waiting_entry_id,r.admission_id,
          e.available_seats,e.price_paise,e.deleted_at IS NOT NULL AS deleted,
          e.starts_at <= clock_timestamp() AS started,s.is_current,s.booking_mode,s.sale_status,
          s.sale_opens_at > clock_timestamp() AS sale_not_open,
          s.sale_closes_at <= clock_timestamp() AS sale_closed,s.max_tickets_per_user,
          EXISTS(SELECT 1 FROM sale_transitions t WHERE t.event_id=s.event_id
            AND t.sale_generation=s.sale_generation AND t.fenced_at IS NULL) AS transition_open
        FROM booking_requests r JOIN events e ON e.id=r.event_id
        JOIN event_sales s ON s.event_id=r.event_id AND s.sale_generation=r.sale_generation
        WHERE r.id=$1`,
      [claim.requestId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Claimed request disappeared");
    let failureCode: string | null = null;
    if (row.deleted) failureCode = "EVENT_NOT_FOUND";
    else if (!row.is_current || row.booking_mode !== "QUEUED") failureCode = "SALE_GENERATION_MISMATCH";
    else if (row.started) failureCode = "EVENT_ALREADY_STARTED";
    else if (row.sale_closed || row.sale_status === "CLOSED") failureCode = "SALE_CLOSED";
    else if (
      (row.sale_status !== "SALE_OPEN" &&
        row.sale_status !== "SOLD_OUT" &&
        !(row.sale_status === "PAUSED" && row.transition_open)) ||
      row.sale_not_open
    ) {
      await client.query(
        `UPDATE booking_requests SET status='RETRY_PENDING', lease_owner=NULL, lease_expires_at=NULL,
          next_attempt_at=clock_timestamp()+interval '5 seconds', updated_at=clock_timestamp() WHERE id=$1`,
        [claim.requestId],
      );
      return null;
    } else {
      const existing = await client.query<{ quantity: string }>(
        "SELECT COALESCE(SUM(tickets),0)::text AS quantity FROM bookings WHERE event_id=$1 AND user_id=$2 AND status='CONFIRMED'",
        [claim.eventId, row.user_id],
      );
      if (Number(existing.rows[0]!.quantity) + row.requested_quantity > row.max_tickets_per_user)
        failureCode = "USER_TICKET_LIMIT_EXCEEDED";
      else if (row.available_seats < row.requested_quantity) failureCode = "INSUFFICIENT_SEATS";
    }
    let outcome: Outcome;
    if (failureCode) {
      await client.query(
        "UPDATE booking_requests SET status='REJECTED',failure_code=$2,completed_at=clock_timestamp(),updated_at=clock_timestamp(),lease_owner=NULL,lease_expires_at=NULL WHERE id=$1",
        [claim.requestId, failureCode],
      );
      outcome = { status: "REJECTED", failureCode };
    } else {
      await client.query("UPDATE events SET available_seats=available_seats-$2 WHERE id=$1", [
        claim.eventId,
        row.requested_quantity,
      ]);
      const booking = await new BookingsRepository(pool).insert(client, {
        userId: row.user_id,
        eventId: claim.eventId,
        tickets: row.requested_quantity,
        unitPricePaise: BigInt(row.price_paise),
        // Queued identity is the uniquely linked booking_requests.booking_id,
        // committed with this insertion under the request lock. Client keys
        // belong to the separate direct-booking namespace.
        idempotencyKey: null,
      });
      await client.query(
        "UPDATE booking_requests SET status='CONFIRMED',booking_id=$2,completed_at=clock_timestamp(),updated_at=clock_timestamp(),lease_owner=NULL,lease_expires_at=NULL WHERE id=$1",
        [claim.requestId, booking.id],
      );
      outcome = { status: "CONFIRMED", bookingId: booking.id };
    }
    // If this outcome drained the last seat (or merely observed zero seats),
    // record the versioned cutoff in the same transaction. Already-admitted
    // requests at or below the cutoff still drain individually above.
    await recordSoldOutCutoffIfDrained(client, claim.eventId);
    const id = randomUUID();
    const type = outcome.status === "CONFIRMED" ? "BOOKING_CONFIRMED" : "BOOKING_REJECTED";
    const payload = {
      id,
      type,
      eventId: claim.eventId,
      saleGeneration: claim.saleGeneration,
      bookingRequestId: claim.requestId,
      entryId: row.waiting_entry_id,
      admissionId: row.admission_id,
      ...(outcome.status === "CONFIRMED"
        ? { bookingId: outcome.bookingId }
        : { failureCode: outcome.failureCode }),
    };
    await client.query(
      "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,$2,$3,$4,$5,$6)",
      [id, type, claim.requestId, claim.eventId, claim.saleGeneration, JSON.stringify(payload)],
    );
    return outcome;
  });
}

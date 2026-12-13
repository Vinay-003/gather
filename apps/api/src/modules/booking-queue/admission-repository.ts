import { createHash } from "node:crypto";
import { type AdmissionRequest, admissionRequestSchema } from "@gather/contracts";
import { type Pool, type PoolClient, withTransaction } from "../../infrastructure/db/pool.js";
import { AppError, isUniqueViolation } from "../../shared/errors.js";

/** The caller must authenticate and claim the nonce in this same transaction. */
export async function admitBookingRequestInTransaction(client: PoolClient, raw: AdmissionRequest) {
  const parsed = admissionRequestSchema.safeParse(raw);
  if (!parsed.success) throw AppError.validation("Invalid admission");
  const input = {
    ...parsed.data,
    eventId: parsed.data.eventId.toLowerCase(),
    saleGeneration: parsed.data.saleGeneration.toLowerCase(),
    userId: parsed.data.userId.toLowerCase(),
    waitingEntryId: parsed.data.waitingEntryId.toLowerCase(),
    admissionId: parsed.data.admissionId.toLowerCase(),
  };
  try {
    // Lock event before sale; all paths that mutate inventory use this order.
    await client.query("SELECT id FROM events WHERE id = $1 FOR UPDATE", [input.eventId]);
    const previous = await client.query<{
      id: string;
      event_id: string;
      sale_generation: string;
      user_id: string;
      waiting_entry_id: string;
      sequence_number: string;
      requested_quantity: number;
      payload_hash: string;
    }>(
      "SELECT id,event_id,sale_generation,user_id,waiting_entry_id,sequence_number,requested_quantity,payload_hash FROM booking_requests WHERE admission_id=$1",
      [input.admissionId],
    );
    const old = previous.rows[0];
    if (old) {
      if (
        old.event_id !== input.eventId ||
        old.sale_generation !== input.saleGeneration ||
        old.user_id !== input.userId ||
        old.waiting_entry_id !== input.waitingEntryId ||
        Number(old.sequence_number) !== input.sequenceNumber ||
        old.requested_quantity !== input.quantity ||
        old.payload_hash !== input.payloadHash
      )
        throw AppError.conflict("ADMISSION_CONFLICT", "Admission differs from existing request");
      return { admissionId: input.admissionId, bookingRequestId: old.id };
    }
    const sale = await client.query<{
      admission_cursor: string;
      admission_skip_until: string;
      eligible: boolean;
      max_tickets_per_user: number;
    }>(
      `SELECT s.admission_cursor, s.admission_skip_until, s.max_tickets_per_user,
        (s.is_current AND s.booking_mode='QUEUED'
          AND (s.sold_out_cutoff_sequence IS NULL OR $3 <= s.sold_out_cutoff_sequence
               OR s.sale_status <> 'SOLD_OUT')
          AND NOT (s.sold_out_cutoff_sequence IS NOT NULL AND $3 > s.sold_out_cutoff_sequence
                   AND $3 <= s.admission_skip_until)
          AND ((s.sale_status='SALE_OPEN' AND s.sale_opens_at <= clock_timestamp())
            OR s.sale_status IN ('CLOSED','SOLD_OUT')
            OR (s.sale_status='PAUSED' AND EXISTS (
              SELECT 1 FROM sale_transitions t WHERE t.event_id=s.event_id
                AND t.sale_generation=s.sale_generation AND t.fenced_at IS NULL
            )))) AS eligible
        FROM event_sales s JOIN events e ON e.id=s.event_id WHERE s.event_id=$1 AND s.sale_generation=$2 FOR UPDATE OF s`,
      [input.eventId, input.saleGeneration, input.sequenceNumber],
    );
    const current = sale.rows[0];
    if (!current || !current.eligible) throw AppError.conflict("SALE_NOT_OPEN", "Sale is not open");
    // Sequences the Durable Object terminally rejected beyond a sold-out
    // cutoff are covered by the skip watermark and never admitted; the next
    // admissible sequence follows the greater of cursor and watermark.
    const effectiveCursor = Math.max(Number(current.admission_cursor), Number(current.admission_skip_until));
    if (effectiveCursor + 1 !== input.sequenceNumber)
      throw AppError.conflict("ADMISSION_OUT_OF_ORDER", "Earlier admission is unresolved");
    const hash = createHash("sha256")
      .update(JSON.stringify([input.eventId, input.saleGeneration, input.userId, input.quantity]))
      .digest("hex");
    if (input.payloadHash !== hash || input.quantity > current.max_tickets_per_user)
      throw AppError.validation("Invalid admission payload");
    const user = await client.query("SELECT id FROM users WHERE id=$1", [input.userId]);
    if (!user.rowCount) throw AppError.notFound("User not found");
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO booking_requests(event_id,sale_generation,user_id,waiting_entry_id,admission_id,sequence_number,idempotency_key,requested_quantity,payload_hash)
        VALUES($1,$2,$3,$4,$5,$6,$5,$7,$8) RETURNING id`,
      [
        input.eventId,
        input.saleGeneration,
        input.userId,
        input.waitingEntryId,
        input.admissionId,
        input.sequenceNumber,
        input.quantity,
        input.payloadHash,
      ],
    );
    await client.query(
      "UPDATE event_sales SET admission_cursor=$3 WHERE event_id=$1 AND sale_generation=$2",
      [input.eventId, input.saleGeneration, input.sequenceNumber],
    );
    return { admissionId: input.admissionId, bookingRequestId: inserted.rows[0]!.id };
  } catch (error) {
    if (isUniqueViolation(error))
      throw AppError.conflict("ADMISSION_CONFLICT", "Admission conflicts with an existing request");
    throw error;
  }
}

/** Local convenience wrapper; authenticated handlers must use the transaction-scoped method. */
export async function admitBookingRequest(pool: Pool, raw: AdmissionRequest) {
  return withTransaction(pool, (client) => admitBookingRequestInTransaction(client, raw));
}

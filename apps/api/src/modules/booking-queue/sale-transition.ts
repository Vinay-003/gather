import { uuidSchema } from "@gather/contracts";
import { type Pool, type PoolClient, withTransaction } from "../../infrastructure/db/pool.js";
import { AppError } from "../../shared/errors.js";

/** Starts a transition only. Generation replacement requires a separate durable drain protocol. */
export async function beginSaleTransition(
  pool: Pool,
  input: { eventId: string; saleGeneration: string; transitionId: string },
) {
  const event = uuidSchema.safeParse(input.eventId);
  const generation = uuidSchema.safeParse(input.saleGeneration);
  const transition = uuidSchema.safeParse(input.transitionId);
  if (!event.success || !generation.success || !transition.success)
    throw AppError.validation("Invalid transition identity");
  const eventId = event.data.toLowerCase();
  const saleGeneration = generation.data.toLowerCase();
  const transitionId = transition.data.toLowerCase();
  return withTransaction(pool, async (client) => {
    await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [eventId]);
    const sale = await client.query(
      "SELECT event_id FROM event_sales WHERE event_id=$1 AND sale_generation=$2 AND is_current FOR UPDATE",
      [eventId, saleGeneration],
    );
    if (!sale.rowCount) throw AppError.conflict("SALE_GENERATION_MISMATCH", "Sale generation is not current");
    const previous = await client.query<{ transition_id: string }>(
      "SELECT transition_id FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2",
      [eventId, saleGeneration],
    );
    if (previous.rows[0] && previous.rows[0].transition_id !== transitionId)
      throw AppError.conflict("TRANSITION_CONFLICT", "Another transition is in progress");
    if (!previous.rowCount)
      await client.query(
        "INSERT INTO sale_transitions(event_id,sale_generation,transition_id) VALUES ($1,$2,$3)",
        [eventId, saleGeneration, transitionId],
      );
    await client.query(
      "UPDATE event_sales SET sale_status='PAUSED',updated_at=clock_timestamp() WHERE event_id=$1 AND sale_generation=$2",
      [eventId, saleGeneration],
    );
    return { eventId, saleGeneration, transitionId };
  });
}

/** Records a signed Edge attestation only after PostgreSQL also has no unresolved effects. */
export async function recordSaleTransitionFence(
  pool: Pool,
  input: { eventId: string; saleGeneration: string; transitionId: string; unresolvedEntries: number },
) {
  return withTransaction(pool, (client) => recordSaleTransitionFenceInTransaction(client, input));
}

export async function recordSaleTransitionFenceInTransaction(
  client: PoolClient,
  input: { eventId: string; saleGeneration: string; transitionId: string; unresolvedEntries: number },
) {
  const event = uuidSchema.safeParse(input.eventId);
  const generation = uuidSchema.safeParse(input.saleGeneration);
  const transition = uuidSchema.safeParse(input.transitionId);
  if (!event.success || !generation.success || !transition.success || input.unresolvedEntries !== 0)
    throw AppError.conflict("TRANSITION_NOT_DRAINED", "Waiting room still has unresolved entries");
  return (async () => {
    await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [event.data.toLowerCase()]);
    const sale = await client.query<{ sale_status: string }>(
      "SELECT sale_status FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [event.data.toLowerCase(), generation.data.toLowerCase()],
    );
    const transitionRow = await client.query<{ transition_id: string; fenced_at: Date | null }>(
      "SELECT transition_id,fenced_at FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [event.data.toLowerCase(), generation.data.toLowerCase()],
    );
    if (
      !sale.rowCount ||
      sale.rows[0]!.sale_status !== "PAUSED" ||
      !transitionRow.rowCount ||
      transitionRow.rows[0]!.transition_id !== transition.data.toLowerCase()
    )
      throw AppError.conflict("TRANSITION_CONFLICT", "Transition identity is not current");
    if (transitionRow.rows[0]!.fenced_at) return { fenced: true };
    const pending = await client.query(
      `SELECT EXISTS(SELECT 1 FROM booking_requests WHERE event_id=$1 AND sale_generation=$2
         AND status IN ('PENDING','PROCESSING','RETRY_PENDING')) AS requests,
        EXISTS(SELECT 1 FROM booking_outbox WHERE event_id=$1 AND sale_generation=$2 AND delivered_at IS NULL) AS outbox`,
      [event.data.toLowerCase(), generation.data.toLowerCase()],
    );
    if (pending.rows[0]!.requests || pending.rows[0]!.outbox)
      throw AppError.conflict("TRANSITION_NOT_DRAINED", "PostgreSQL still has unresolved effects");
    await client.query(
      "UPDATE sale_transitions SET fenced_at=clock_timestamp() WHERE event_id=$1 AND sale_generation=$2",
      [event.data.toLowerCase(), generation.data.toLowerCase()],
    );
    return { fenced: true };
  })();
}

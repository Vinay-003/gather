import { saleConfigSchema, uuidSchema } from "@gather/contracts";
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
    const sale = await client.query<{ is_current: boolean }>(
      "SELECT is_current FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [eventId, saleGeneration],
    );
    if (!sale.rowCount) throw AppError.conflict("SALE_GENERATION_MISMATCH", "Sale generation is not current");
    const previous = await client.query<{ transition_id: string; successor_generation: string | null }>(
      "SELECT transition_id,successor_generation FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2",
      [eventId, saleGeneration],
    );
    if (previous.rows[0] && previous.rows[0].transition_id !== transitionId)
      throw AppError.conflict("TRANSITION_CONFLICT", "Another transition is in progress");
    if (!sale.rows[0]!.is_current) {
      if (previous.rows[0]?.successor_generation) return { eventId, saleGeneration, transitionId };
      throw AppError.conflict("SALE_GENERATION_MISMATCH", "Sale generation is not current");
    }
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
      !transitionRow.rowCount ||
      transitionRow.rows[0]!.transition_id !== transition.data.toLowerCase()
    )
      throw AppError.conflict("TRANSITION_CONFLICT", "Transition identity is not current");
    if (transitionRow.rows[0]!.fenced_at) return { fenced: true };
    if (sale.rows[0]!.sale_status !== "PAUSED")
      throw AppError.conflict("TRANSITION_CONFLICT", "Transition sale is not paused");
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

/** Switches generations only after the signed Durable Object fence and database drain are durable. */
export async function finalizeSaleTransition(
  pool: Pool,
  input: {
    eventId: string;
    saleGeneration: string;
    transitionId: string;
    nextSale: {
      saleGeneration: string;
      bookingMode: "DIRECT" | "QUEUED";
      queuePolicy: "FIFO" | "RANDOMIZED_PREQUEUE_FIFO";
      waitingRoomOpensAt: string | null;
      saleOpensAt: string | null;
      saleClosesAt: string | null;
      maxTicketsPerUser: number;
      admissionBatchSize: number;
    };
  },
) {
  return withTransaction(pool, (client) => finalizeSaleTransitionInTransaction(client, input));
}

export async function finalizeSaleTransitionInTransaction(
  client: PoolClient,
  input: {
    eventId: string;
    saleGeneration: string;
    transitionId: string;
    nextSale: {
      saleGeneration: string;
      bookingMode: "DIRECT" | "QUEUED";
      queuePolicy: "FIFO" | "RANDOMIZED_PREQUEUE_FIFO";
      waitingRoomOpensAt: string | null;
      saleOpensAt: string | null;
      saleClosesAt: string | null;
      maxTicketsPerUser: number;
      admissionBatchSize: number;
    };
  },
) {
  const event = uuidSchema.safeParse(input.eventId);
  const generation = uuidSchema.safeParse(input.saleGeneration);
  const transition = uuidSchema.safeParse(input.transitionId);
  const successor = saleConfigSchema.safeParse({
    ...input.nextSale,
    eventId: input.eventId,
    saleStatus: "DRAFT",
  });
  if (!event.success || !generation.success || !transition.success || !successor.success)
    throw AppError.validation("Invalid successor sale configuration");
  const eventId = event.data.toLowerCase();
  const oldGeneration = generation.data.toLowerCase();
  const transitionId = transition.data.toLowerCase();
  const next = { ...successor.data, eventId, saleGeneration: successor.data.saleGeneration.toLowerCase() };
  if (next.saleGeneration === oldGeneration)
    throw AppError.validation("Successor sale must use a new generation ID");

  return (async () => {
    await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [eventId]);
    const sale = await client.query<{ is_current: boolean; sale_status: string }>(
      "SELECT is_current,sale_status FROM event_sales WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [eventId, oldGeneration],
    );
    const transitionRow = await client.query<{
      transition_id: string;
      fenced_at: Date | null;
      successor_generation: string | null;
      successor_config: unknown;
    }>(
      "SELECT transition_id,fenced_at,successor_generation,successor_config FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2 FOR UPDATE",
      [eventId, oldGeneration],
    );
    const record = transitionRow.rows[0];
    if (!sale.rows[0] || !record || record.transition_id !== transitionId || !record.fenced_at)
      throw AppError.conflict("TRANSITION_NOT_DRAINED", "A verified Durable Object drain is required");
    const configJson = JSON.stringify(next);
    if (record.successor_generation) {
      const previous = saleConfigSchema.safeParse(record.successor_config);
      if (
        record.successor_generation !== next.saleGeneration ||
        !previous.success ||
        JSON.stringify(previous.data) !== configJson
      )
        throw AppError.conflict("TRANSITION_CONFLICT", "Transition was finalized with another successor");
      return { eventId, oldGeneration, saleGeneration: next.saleGeneration, saleStatus: "DRAFT" as const };
    }
    if (!sale.rows[0].is_current || sale.rows[0].sale_status !== "PAUSED")
      throw AppError.conflict("TRANSITION_CONFLICT", "Source sale is not paused and current");
    const pending = await client.query(
      `SELECT EXISTS(SELECT 1 FROM booking_requests WHERE event_id=$1 AND sale_generation=$2
         AND status IN ('PENDING','PROCESSING','RETRY_PENDING')) AS requests,
        EXISTS(SELECT 1 FROM booking_outbox WHERE event_id=$1 AND sale_generation=$2 AND delivered_at IS NULL) AS outbox`,
      [eventId, oldGeneration],
    );
    if (pending.rows[0]!.requests || pending.rows[0]!.outbox)
      throw AppError.conflict("TRANSITION_NOT_DRAINED", "Database effects are not drained");
    await client.query(
      "UPDATE event_sales SET is_current=false,sale_status='CLOSED',updated_at=clock_timestamp() WHERE event_id=$1 AND sale_generation=$2",
      [eventId, oldGeneration],
    );
    await client.query(
      `INSERT INTO event_sales(event_id,sale_generation,is_current,booking_mode,queue_policy,waiting_room_opens_at,
        sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size,sale_status)
       VALUES($1,$2,true,$3,$4,$5,$6,$7,$8,$9,'DRAFT')`,
      [
        eventId,
        next.saleGeneration,
        next.bookingMode,
        next.queuePolicy,
        next.waitingRoomOpensAt,
        next.saleOpensAt,
        next.saleClosesAt,
        next.maxTicketsPerUser,
        next.admissionBatchSize,
      ],
    );
    await client.query(
      "UPDATE sale_transitions SET successor_generation=$3,successor_config=$4 WHERE event_id=$1 AND sale_generation=$2",
      [eventId, oldGeneration, next.saleGeneration, configJson],
    );
    return { eventId, oldGeneration, saleGeneration: next.saleGeneration, saleStatus: "DRAFT" as const };
  })();
}

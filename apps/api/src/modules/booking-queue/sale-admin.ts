import { randomUUID } from "node:crypto";
import {
  adminSaleUpsertSchema,
  saleConfigSchema,
  saleGenerationRequestSchema,
  queueMetricsSchema,
  type SaleConfig,
} from "@gather/contracts";
import { type Pool, withTransaction } from "../../infrastructure/db/pool.js";
import { AppError } from "../../shared/errors.js";

type SaleRow = {
  event_id: string;
  sale_generation: string;
  booking_mode: string;
  queue_policy: string;
  sale_status: string;
  waiting_room_opens_at: Date | null;
  sale_opens_at: Date | null;
  sale_closes_at: Date | null;
  max_tickets_per_user: number;
  admission_batch_size: number;
};

function toSaleConfig(row: SaleRow): SaleConfig {
  return saleConfigSchema.parse({
    eventId: row.event_id,
    saleGeneration: row.sale_generation,
    bookingMode: row.booking_mode,
    queuePolicy: row.queue_policy,
    saleStatus: row.sale_status,
    waitingRoomOpensAt: row.waiting_room_opens_at?.toISOString() ?? null,
    saleOpensAt: row.sale_opens_at?.toISOString() ?? null,
    saleClosesAt: row.sale_closes_at?.toISOString() ?? null,
    maxTicketsPerUser: row.max_tickets_per_user,
    admissionBatchSize: row.admission_batch_size,
  });
}

const saleColumns = `event_id,sale_generation,booking_mode,queue_policy,sale_status,
  waiting_room_opens_at,sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size`;

/** Creates or reconfigures a sale only while it is still a DRAFT. */
export async function upsertDraftSale(pool: Pool, eventId: string, raw: unknown): Promise<SaleConfig> {
  const parsed = adminSaleUpsertSchema.safeParse(raw);
  if (!parsed.success) throw AppError.validation("Invalid sale configuration");
  const input = parsed.data;
  if (input.queuePolicy === "RANDOMIZED_PREQUEUE_FIFO")
    throw AppError.validation("RANDOMIZED_PREQUEUE_FIFO is not enabled in this release; use FIFO");
  return withTransaction(pool, async (client) => {
    const event = await client.query<{ starts_at: Date; deleted_at: Date | null }>(
      "SELECT starts_at,deleted_at FROM events WHERE id=$1 FOR UPDATE",
      [eventId],
    );
    const found = event.rows[0];
    if (!found || found.deleted_at) throw AppError.notFound("Event not found");
    const now = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    if (found.starts_at.getTime() <= now.rows[0]!.now.getTime())
      throw AppError.validation("Cannot configure a sale for a past event");
    const current = await client.query<SaleRow>(
      `SELECT ${saleColumns} FROM event_sales WHERE event_id=$1 AND is_current FOR UPDATE`,
      [eventId],
    );
    const existing = current.rows[0];
    if (existing && existing.sale_status !== "DRAFT")
      throw AppError.conflict("SALE_NOT_DRAFT", "Only a draft sale can be configured");
    if (existing && input.saleGeneration && input.saleGeneration.toLowerCase() !== existing.sale_generation)
      throw AppError.conflict("SALE_GENERATION_MISMATCH", "The sale has changed");
    const generation = existing?.sale_generation ?? input.saleGeneration?.toLowerCase() ?? randomUUID();
    // Validate the full configuration (queued windows, ordering) before writing.
    saleConfigSchema.parse({
      eventId,
      saleGeneration: generation,
      bookingMode: input.bookingMode,
      queuePolicy: input.queuePolicy,
      saleStatus: "DRAFT",
      waitingRoomOpensAt: input.waitingRoomOpensAt,
      saleOpensAt: input.saleOpensAt,
      saleClosesAt: input.saleClosesAt,
      maxTicketsPerUser: input.maxTicketsPerUser,
      admissionBatchSize: input.admissionBatchSize,
    });
    if (existing) {
      const updated = await client.query<SaleRow>(
        `UPDATE event_sales SET booking_mode=$3,queue_policy=$4,waiting_room_opens_at=$5,sale_opens_at=$6,
           sale_closes_at=$7,max_tickets_per_user=$8,admission_batch_size=$9,updated_at=clock_timestamp()
         WHERE event_id=$1 AND sale_generation=$2 RETURNING ${saleColumns}`,
        [
          eventId,
          generation,
          input.bookingMode,
          input.queuePolicy,
          input.waitingRoomOpensAt,
          input.saleOpensAt,
          input.saleClosesAt,
          input.maxTicketsPerUser,
          input.admissionBatchSize,
        ],
      );
      return toSaleConfig(updated.rows[0]!);
    }
    const inserted = await client.query<SaleRow>(
      `INSERT INTO event_sales(event_id,sale_generation,is_current,booking_mode,queue_policy,waiting_room_opens_at,
         sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size,sale_status)
       VALUES($1,$2,true,$3,$4,$5,$6,$7,$8,$9,'DRAFT') RETURNING ${saleColumns}`,
      [
        eventId,
        generation,
        input.bookingMode,
        input.queuePolicy,
        input.waitingRoomOpensAt,
        input.saleOpensAt,
        input.saleClosesAt,
        input.maxTicketsPerUser,
        input.admissionBatchSize,
      ],
    );
    return toSaleConfig(inserted.rows[0]!);
  });
}

async function transitionSale(
  pool: Pool,
  eventId: string,
  raw: unknown,
  kind: "open" | "close",
): Promise<SaleConfig> {
  const parsed = saleGenerationRequestSchema.safeParse(raw);
  if (!parsed.success) throw AppError.validation("Invalid sale generation");
  const generation = parsed.data.saleGeneration.toLowerCase();
  return withTransaction(pool, async (client) => {
    await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [eventId]);
    const current = await client.query<SaleRow>(
      `SELECT ${saleColumns} FROM event_sales WHERE event_id=$1 AND is_current FOR UPDATE`,
      [eventId],
    );
    const row = current.rows[0];
    if (!row || row.sale_generation !== generation)
      throw AppError.conflict("SALE_GENERATION_MISMATCH", "The sale has changed");
    const now = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    const nowMs = now.rows[0]!.now.getTime();
    let nextStatus: string;
    if (kind === "open") {
      if (row.sale_status !== "DRAFT")
        throw AppError.conflict("SALE_NOT_DRAFT", "Only a draft sale can be opened");
      if (row.booking_mode === "QUEUED") {
        if (!row.sale_opens_at || !row.sale_closes_at)
          throw AppError.validation("A queued sale needs opening and closing times");
        if (nowMs >= row.sale_closes_at.getTime())
          throw AppError.conflict("SALE_WINDOW_PASSED", "The sale window has already passed");
        nextStatus = nowMs < row.sale_opens_at.getTime() ? "WAITING_ROOM_OPEN" : "SALE_OPEN";
      } else {
        nextStatus = "SALE_OPEN";
      }
    } else {
      if (!["WAITING_ROOM_OPEN", "SALE_OPEN", "SOLD_OUT"].includes(row.sale_status))
        throw AppError.conflict("SALE_NOT_CLOSABLE", "Only an open queued sale can be closed here");
      nextStatus = "CLOSED";
    }
    const updated = await client.query<SaleRow>(
      `UPDATE event_sales SET sale_status=$3::sale_status,updated_at=clock_timestamp()
       WHERE event_id=$1 AND sale_generation=$2 RETURNING ${saleColumns}`,
      [eventId, generation, nextStatus],
    );
    return toSaleConfig(updated.rows[0]!);
  });
}

export const openSale = (pool: Pool, eventId: string, raw: unknown) =>
  transitionSale(pool, eventId, raw, "open");
export const closeSale = (pool: Pool, eventId: string, raw: unknown) =>
  transitionSale(pool, eventId, raw, "close");

/**
 * Per-sale operational metrics derived from PostgreSQL snapshots. Waiting-room
 * depth held only in the Durable Object, database lock-wait time, and
 * FIFO-violation counters are not measurable here and are deliberately not
 * reported rather than estimated.
 */
export async function getQueueMetrics(pool: Pool, eventId: string) {
  const event = await pool.query<{ capacity: number; available_seats: number; deleted_at: Date | null }>(
    "SELECT capacity,available_seats,deleted_at FROM events WHERE id=$1",
    [eventId],
  );
  const found = event.rows[0];
  if (!found || found.deleted_at) throw AppError.notFound("Event not found");
  const saleResult = await pool.query<
    SaleRow & {
      inventory_version: string;
      sold_out_cutoff_sequence: string | null;
      sold_out_inventory_version: string | null;
      admission_cursor: string;
    }
  >(
    `SELECT ${saleColumns},inventory_version,sold_out_cutoff_sequence,sold_out_inventory_version,admission_cursor
     FROM event_sales WHERE event_id=$1 AND is_current`,
    [eventId],
  );
  const sale = saleResult.rows[0];
  const worker = await pool.query<{ healthy: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM booking_worker_heartbeats WHERE expires_at > clock_timestamp()) AS healthy",
  );
  const base = {
    eventId,
    capacity: found.capacity,
    availableSeats: found.available_seats,
    workerHealthy: worker.rows[0]!.healthy,
  };
  if (!sale)
    return queueMetricsSchema.parse({
      ...base,
      saleGeneration: null,
      saleStatus: null,
      admissionCursor: 0,
      inventoryVersion: 0,
      soldOutCutoff: null,
      requests: { pending: 0, processing: 0, retryPending: 0, confirmed: 0, rejected: 0 },
      oldestUnresolvedSeconds: null,
      retries: 0,
      expiredLeases: 0,
      admissionsLastMinute: 0,
      completionsLastMinute: 0,
      outboxBacklog: 0,
      outboxOldestSeconds: null,
      transitionId: null,
    });
  const generation = sale.sale_generation;
  const transition = await pool.query<{ transition_id: string }>(
    "SELECT transition_id FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2 AND fenced_at IS NULL",
    [eventId, generation],
  );
  const [requests, outbox] = await Promise.all([
    pool.query<{
      pending: number;
      processing: number;
      retry_pending: number;
      confirmed: number;
      rejected: number;
      retries: string;
      expired_leases: number;
      oldest_unresolved_seconds: number | null;
      admissions_last_minute: number;
      completions_last_minute: number;
    }>(
      `SELECT
         count(*) FILTER (WHERE status='PENDING')::int AS pending,
         count(*) FILTER (WHERE status='PROCESSING')::int AS processing,
         count(*) FILTER (WHERE status='RETRY_PENDING')::int AS retry_pending,
         count(*) FILTER (WHERE status='CONFIRMED')::int AS confirmed,
         count(*) FILTER (WHERE status='REJECTED')::int AS rejected,
         coalesce(sum(GREATEST(attempt_count-1,0)) FILTER (WHERE status IN ('PENDING','PROCESSING','RETRY_PENDING')),0)::text AS retries,
         count(*) FILTER (WHERE status='PROCESSING' AND lease_expires_at <= clock_timestamp())::int AS expired_leases,
         (extract(epoch FROM clock_timestamp()-min(created_at) FILTER (WHERE status IN ('PENDING','PROCESSING','RETRY_PENDING'))))::int AS oldest_unresolved_seconds,
         count(*) FILTER (WHERE created_at > clock_timestamp()-interval '60 seconds')::int AS admissions_last_minute,
         count(*) FILTER (WHERE completed_at > clock_timestamp()-interval '60 seconds')::int AS completions_last_minute
       FROM booking_requests WHERE event_id=$1 AND sale_generation=$2`,
      [eventId, generation],
    ),
    pool.query<{ backlog: number; oldest_seconds: number | null }>(
      `SELECT count(*)::int AS backlog,
              (extract(epoch FROM clock_timestamp()-min(created_at)))::int AS oldest_seconds
       FROM booking_outbox WHERE event_id=$1 AND sale_generation=$2 AND delivered_at IS NULL`,
      [eventId, generation],
    ),
  ]);
  const r = requests.rows[0]!;
  return queueMetricsSchema.parse({
    ...base,
    saleGeneration: generation,
    saleStatus: sale.sale_status,
    admissionCursor: Number(sale.admission_cursor),
    inventoryVersion: Number(sale.inventory_version),
    soldOutCutoff:
      sale.sold_out_cutoff_sequence !== null && sale.sold_out_inventory_version !== null
        ? {
            sequenceNumber: Number(sale.sold_out_cutoff_sequence),
            version: Number(sale.sold_out_inventory_version),
          }
        : null,
    requests: {
      pending: r.pending,
      processing: r.processing,
      retryPending: r.retry_pending,
      confirmed: r.confirmed,
      rejected: r.rejected,
    },
    oldestUnresolvedSeconds: r.oldest_unresolved_seconds,
    retries: Number(r.retries),
    expiredLeases: r.expired_leases,
    admissionsLastMinute: r.admissions_last_minute,
    completionsLastMinute: r.completions_last_minute,
    outboxBacklog: outbox.rows[0]!.backlog,
    outboxOldestSeconds: outbox.rows[0]!.oldest_seconds,
    transitionId: transition.rows[0]?.transition_id ?? null,
  });
}

import type { Pool, PoolClient } from "../../infrastructure/db/pool.js";
import { paiseToRupees } from "../../shared/money.js";
import type { BookingStatus, EventCategory } from "@gather/contracts";

export interface BookingRecord {
  id: string;
  userId: string;
  eventId: string;
  tickets: number;
  unitPricePaise: bigint;
  totalPricePaise: bigint;
  bookedAt: Date;
  status: BookingStatus;
  cancelledAt: Date | null;
  idempotencyKey: string | null;
}

interface BookingRow {
  id: string;
  user_id: string;
  event_id: string;
  tickets: number;
  unit_price_paise: string;
  total_price_paise: string;
  booked_at: Date;
  status: BookingStatus;
  cancelled_at: Date | null;
  idempotency_key: string | null;
}

export interface BookingWithEventRow extends BookingRow {
  event_name: string;
  event_venue: string;
  event_starts_at: Date;
  event_category: EventCategory;
}

function mapRow(r: BookingRow): BookingRecord {
  return {
    id: r.id,
    userId: r.user_id,
    eventId: r.event_id,
    tickets: r.tickets,
    unitPricePaise: BigInt(r.unit_price_paise),
    totalPricePaise: BigInt(r.total_price_paise),
    bookedAt: r.booked_at,
    status: r.status,
    cancelledAt: r.cancelled_at,
    idempotencyKey: r.idempotency_key,
  };
}

export function toBookingDto(r: BookingWithEventRow) {
  const b = mapRow(r);
  return {
    id: b.id,
    eventId: b.eventId,
    event: {
      id: b.eventId,
      name: r.event_name,
      venue: r.event_venue,
      startsAt: r.event_starts_at.toISOString(),
      category: r.event_category,
    },
    tickets: b.tickets,
    unitPrice: paiseToRupees(b.unitPricePaise),
    totalPrice: paiseToRupees(b.totalPricePaise),
    bookedAt: b.bookedAt.toISOString(),
    status: b.status,
    cancelledAt: b.cancelledAt ? b.cancelledAt.toISOString() : null,
  };
}
export type BookingDto = ReturnType<typeof toBookingDto>;

const COLUMNS =
  "id, user_id, event_id, tickets, unit_price_paise, total_price_paise, booked_at, status, cancelled_at, idempotency_key";
const JOIN_COLUMNS = `${COLUMNS.split(",")
  .map((c) => `b.${c.trim()}`)
  .join(
    ", ",
  )}, e.name AS event_name, e.venue AS event_venue, e.starts_at AS event_starts_at, e.category AS event_category`;

export class BookingsRepository {
  constructor(private readonly pool: Pool) {}
  getPool(): Pool {
    return this.pool;
  }

  async existsConfirmedForEvent(executor: Pool | PoolClient, eventId: string): Promise<boolean> {
    const r = await executor.query<{ exists: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM bookings WHERE event_id = $1 AND status = 'CONFIRMED') AS exists",
      [eventId],
    );
    return r.rows[0]!.exists;
  }

  async insert(
    client: PoolClient,
    input: {
      userId: string;
      eventId: string;
      tickets: number;
      unitPricePaise: bigint;
      idempotencyKey: string | null;
    },
  ): Promise<BookingRecord> {
    const total = input.unitPricePaise * BigInt(input.tickets);
    const r = await client.query<BookingRow>(
      `INSERT INTO bookings (user_id, event_id, tickets, unit_price_paise, total_price_paise, booked_at, status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5, clock_timestamp(), 'CONFIRMED', $6) RETURNING ${COLUMNS}`,
      [
        input.userId,
        input.eventId,
        input.tickets,
        input.unitPricePaise.toString(),
        total.toString(),
        input.idempotencyKey,
      ],
    );
    return mapRow(r.rows[0]!);
  }

  async findById(executor: Pool | PoolClient, id: string): Promise<BookingRecord | null> {
    const r = await executor.query<BookingRow>(`SELECT ${COLUMNS} FROM bookings WHERE id = $1`, [id]);
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async findByIdForUpdate(client: PoolClient, id: string): Promise<BookingRecord | null> {
    const r = await client.query<BookingRow>(`SELECT ${COLUMNS} FROM bookings WHERE id = $1 FOR UPDATE`, [
      id,
    ]);
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async findByIdempotencyKey(
    executor: Pool | PoolClient,
    userId: string,
    key: string,
  ): Promise<BookingRecord | null> {
    const r = await executor.query<BookingRow>(
      `SELECT ${COLUMNS} FROM bookings WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, key],
    );
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async findDtoById(executor: Pool | PoolClient, id: string): Promise<BookingWithEventRow | null> {
    const r = await executor.query<BookingWithEventRow>(
      `SELECT ${JOIN_COLUMNS} FROM bookings b JOIN events e ON e.id = b.event_id WHERE b.id = $1`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  async listForUser(
    userId: string,
    page: number,
    pageSize: number,
  ): Promise<{ items: BookingWithEventRow[]; total: number }> {
    const totalResult = await this.pool.query<{ c: string }>(
      "SELECT count(*)::text AS c FROM bookings WHERE user_id = $1",
      [userId],
    );
    const r = await this.pool.query<BookingWithEventRow>(
      `SELECT ${JOIN_COLUMNS} FROM bookings b JOIN events e ON e.id = b.event_id
       WHERE b.user_id = $1 ORDER BY b.booked_at DESC, b.id DESC LIMIT $2 OFFSET $3`,
      [userId, pageSize, (page - 1) * pageSize],
    );
    return { items: r.rows, total: Number(totalResult.rows[0]!.c) };
  }

  async markCancelled(client: PoolClient, id: string): Promise<Date | null> {
    const r = await client.query<{ cancelled_at: Date }>(
      `WITH cutoff AS MATERIALIZED (SELECT clock_timestamp() AS cancelled_at)
       UPDATE bookings AS b SET status = 'CANCELLED', cancelled_at = cutoff.cancelled_at
       FROM events AS e, cutoff
       WHERE b.id = $1 AND b.status = 'CONFIRMED' AND e.id = b.event_id
         AND cutoff.cancelled_at < e.starts_at
       RETURNING b.cancelled_at`,
      [id],
    );
    return r.rows[0]?.cancelled_at ?? null;
  }

  async countAll(): Promise<number> {
    const r = await this.pool.query<{ c: string }>("SELECT count(*)::text AS c FROM bookings");
    return Number(r.rows[0]!.c);
  }
}

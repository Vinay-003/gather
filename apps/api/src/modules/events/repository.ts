import type { Pool, PoolClient } from "../../infrastructure/db/pool.js";
import { paiseToRupees } from "../../shared/money.js";
import { saleConfigSchema, type EventCategory } from "@gather/contracts";

export interface EventRecord {
  id: string;
  code: string;
  name: string;
  venue: string;
  category: EventCategory;
  startsAt: Date;
  pricePaise: bigint;
  capacity: number;
  availableSeats: number;
  description: string;
  deletedAt: Date | null;
}

interface EventRow {
  id: string;
  code: string;
  name: string;
  venue: string;
  category: EventCategory;
  starts_at: Date;
  price_paise: string;
  capacity: number;
  available_seats: number;
  description: string;
  deleted_at: Date | null;
}

export function mapEventRow(r: EventRow): EventRecord {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    venue: r.venue,
    category: r.category,
    startsAt: r.starts_at,
    pricePaise: BigInt(r.price_paise),
    capacity: r.capacity,
    availableSeats: r.available_seats,
    description: r.description,
    deletedAt: r.deleted_at,
  };
}

export function toEventDto(e: EventRecord) {
  return {
    id: e.id,
    code: e.code,
    name: e.name,
    venue: e.venue,
    category: e.category,
    startsAt: e.startsAt.toISOString(),
    ticketPrice: paiseToRupees(e.pricePaise),
    capacity: e.capacity,
    availableSeats: e.availableSeats,
    description: e.description,
  };
}

const COLUMNS =
  "id, code, name, venue, category, starts_at, price_paise, capacity, available_seats, description, deleted_at";

export type Executor = Pool | PoolClient;

export interface EventFilters {
  upcomingOnly: boolean;
  name?: string;
  venue?: string;
  category?: EventCategory;
  from?: Date;
  toExclusive?: Date;
  minPricePaise?: bigint;
  maxPricePaise?: bigint;
  q?: string;
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export class EventsRepository {
  constructor(private readonly pool: Pool) {}
  getPool(): Pool {
    return this.pool;
  }

  async findCurrentSale(eventId: string) {
    const result = await this.pool.query<{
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
    }>(
      `SELECT s.event_id, s.sale_generation, s.booking_mode, s.queue_policy, s.sale_status,
               s.waiting_room_opens_at, s.sale_opens_at, s.sale_closes_at,
               s.max_tickets_per_user, s.admission_batch_size
        FROM event_sales s JOIN events e ON e.id = s.event_id
        WHERE s.event_id = $1 AND s.is_current AND e.deleted_at IS NULL`,
      [eventId],
    );
    const row = result.rows[0];
    if (!row) return null;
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

  async dbNow(executor: Executor = this.pool): Promise<Date> {
    const r = await executor.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    return r.rows[0]!.now;
  }

  async create(
    executor: Executor,
    input: {
      code: string;
      name: string;
      venue: string;
      category: EventCategory;
      startsAt: Date;
      pricePaise: bigint;
      availableSeats: number;
      description: string;
    },
  ): Promise<EventRecord | null> {
    const r = await executor.query<EventRow>(
      `INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats,description)
       SELECT $1,$2,$3,$4,$5,$6,$7,$7,$8
       WHERE $5::timestamptz > clock_timestamp() RETURNING ${COLUMNS}`,
      [
        input.code,
        input.name,
        input.venue,
        input.category,
        input.startsAt,
        input.pricePaise.toString(),
        input.availableSeats,
        input.description,
      ],
    );
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  async findById(id: string, executor: Executor = this.pool): Promise<EventRecord | null> {
    const r = await executor.query<EventRow>(`SELECT ${COLUMNS} FROM events WHERE id = $1`, [id]);
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  async findByIdForUpdate(id: string, client: PoolClient): Promise<EventRecord | null> {
    const r = await client.query<EventRow>(`SELECT ${COLUMNS} FROM events WHERE id = $1 FOR UPDATE`, [id]);
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  async list(
    filters: EventFilters,
    page: number,
    pageSize: number,
  ): Promise<{ items: EventRecord[]; total: number }> {
    const clauses: string[] = ["deleted_at IS NULL"];
    const params: unknown[] = [];
    const add = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (filters.upcomingOnly) clauses.push("starts_at > clock_timestamp()");
    if (filters.name) clauses.push(`name ILIKE ${add(`%${escapeLike(filters.name)}%`)} ESCAPE '\\'`);
    if (filters.venue) clauses.push(`venue ILIKE ${add(`%${escapeLike(filters.venue)}%`)} ESCAPE '\\'`);
    if (filters.category) clauses.push(`category = ${add(filters.category)}`);
    if (filters.from) clauses.push(`starts_at >= ${add(filters.from)}`);
    if (filters.toExclusive) clauses.push(`starts_at < ${add(filters.toExclusive)}`);
    if (filters.minPricePaise !== undefined)
      clauses.push(`price_paise >= ${add(filters.minPricePaise.toString())}`);
    if (filters.maxPricePaise !== undefined)
      clauses.push(`price_paise <= ${add(filters.maxPricePaise.toString())}`);
    if (filters.q) {
      const pattern = `%${escapeLike(filters.q)}%`;
      clauses.push(`(name ILIKE ${add(pattern)} ESCAPE '\\' OR venue ILIKE ${add(pattern)} ESCAPE '\\')`);
    }
    const where = clauses.join(" AND ");
    const totalResult = await this.pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM events WHERE ${where}`,
      params,
    );
    const offset = (page - 1) * pageSize;
    const itemsResult = await this.pool.query<EventRow>(
      `SELECT ${COLUMNS} FROM events WHERE ${where} ORDER BY starts_at ASC, id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset],
    );
    return { items: itemsResult.rows.map(mapEventRow), total: Number(totalResult.rows[0]!.c) };
  }

  async update(
    client: PoolClient,
    id: string,
    input: {
      code: string;
      name: string;
      venue: string;
      category: EventCategory;
      startsAt: Date;
      pricePaise: bigint;
      description: string;
    },
  ): Promise<EventRecord | null> {
    const r = await client.query<EventRow>(
      `UPDATE events SET code=$2,name=$3,venue=$4,category=$5,starts_at=$6,price_paise=$7,description=$8,updated_at=clock_timestamp()
       WHERE id=$1 AND least(starts_at, $6::timestamptz) > clock_timestamp() RETURNING ${COLUMNS}`,
      [
        id,
        input.code,
        input.name,
        input.venue,
        input.category,
        input.startsAt,
        input.pricePaise.toString(),
        input.description,
      ],
    );
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  async addSeats(client: PoolClient, id: string, seats: number): Promise<EventRecord | null> {
    const r = await client.query<EventRow>(
      `UPDATE events SET capacity = capacity + $2, available_seats = available_seats + $2, updated_at = clock_timestamp()
       WHERE id = $1 AND starts_at > clock_timestamp() RETURNING ${COLUMNS}`,
      [id, seats],
    );
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  /** Guarded decrement: only rows still future with enough seats move.
   *  Returns the updated row, or null when the guard rejected the write. */
  async decrementIfAvailable(client: PoolClient, id: string, tickets: number): Promise<EventRecord | null> {
    const r = await client.query<EventRow>(
      `UPDATE events SET available_seats = available_seats - $2, updated_at = clock_timestamp()
       WHERE id = $1 AND available_seats >= $2 AND starts_at > clock_timestamp() AND deleted_at IS NULL
       RETURNING ${COLUMNS}`,
      [id, tickets],
    );
    return r.rows[0] ? mapEventRow(r.rows[0]) : null;
  }

  async incrementSeats(client: PoolClient, id: string, tickets: number): Promise<void> {
    await client.query(
      "UPDATE events SET available_seats = available_seats + $2, updated_at = clock_timestamp() WHERE id = $1",
      [id, tickets],
    );
  }

  async softDelete(client: PoolClient, id: string): Promise<void> {
    await client.query(
      "UPDATE events SET deleted_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1",
      [id],
    );
  }
}

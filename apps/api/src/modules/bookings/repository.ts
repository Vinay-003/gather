import type { Pool, PoolClient } from "../../infrastructure/db/pool.js";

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

  async countAll(): Promise<number> {
    const r = await this.pool.query<{ c: string }>("SELECT count(*)::text AS c FROM bookings");
    return Number(r.rows[0]!.c);
  }
}

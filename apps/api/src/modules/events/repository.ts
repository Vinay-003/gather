import type { Pool } from "../../infrastructure/db/pool.js";

export class EventsRepository {
  constructor(private readonly pool: Pool) {}
  async countAll(): Promise<number> {
    const r = await this.pool.query<{ c: string }>("SELECT count(*)::text AS c FROM events");
    return Number(r.rows[0]?.c ?? 0);
  }
}

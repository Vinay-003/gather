import type { Pool } from "../../infrastructure/db/pool.js";

export class BookingsRepository {
  constructor(private readonly pool: Pool) {}
  async countAll(): Promise<number> {
    void this.pool;
    return 0;
  }
}

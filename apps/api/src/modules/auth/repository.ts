import type { Pool } from "../../infrastructure/db/pool.js";
import type { UserRow } from "../../infrastructure/db/schema.js";

export class AuthRepository {
  constructor(private readonly pool: Pool) {}
  async findById(_id: string): Promise<UserRow | null> {
    void this.pool;
    return null;
  }
}

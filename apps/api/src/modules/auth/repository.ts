import type { Pool } from "../../infrastructure/db/pool.js";

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  role: "CUSTOMER" | "ADMIN";
  createdAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: "CUSTOMER" | "ADMIN";
  created_at: Date;
}

function mapRow(r: UserRow): UserRecord {
  return {
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    passwordHash: r.password_hash,
    role: r.role,
    createdAt: r.created_at,
  };
}

const COLUMNS = "id, email, display_name, password_hash, role, created_at";

export class AuthRepository {
  constructor(private readonly pool: Pool) {}
  getPool(): Pool {
    return this.pool;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const r = await this.pool.query<UserRow>(`SELECT ${COLUMNS} FROM users WHERE email = $1`, [email]);
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const r = await this.pool.query<UserRow>(`SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async create(input: {
    email: string;
    displayName: string;
    passwordHash: string;
    role: "CUSTOMER" | "ADMIN";
  }): Promise<UserRecord> {
    const r = await this.pool.query<UserRow>(
      `INSERT INTO users (email, display_name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING ${COLUMNS}`,
      [input.email, input.displayName, input.passwordHash, input.role],
    );
    return mapRow(r.rows[0]!);
  }
}

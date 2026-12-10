import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "./pool.js";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export async function runMigrations(pool: Pool): Promise<string[]> {
  // (see implementation below)
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const existing = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [file]);
      if (existing.rowCount && existing.rowCount > 0) continue;
      const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sqlText);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
    return applied;
  } finally {
    client.release();
  }
}

// CLI entry: `pnpm db:migrate` (uses MIGRATION_DATABASE_URL, falling back
// to DATABASE_URL, then the local root .env password for dev).
import { existsSync as _existsSync, readFileSync as _readFileSync } from "node:fs";
import { createPool as _createPool } from "./pool.js";

const _isMain = !!process.argv[1] && /migrate\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"));
if (_isMain) {
  const rootEnv = join(dirname(fileURLToPath(import.meta.url)), "../../../../../.env");
  let url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url && _existsSync(rootEnv)) {
    const m = /^supabase_db_password=(.+)$/m.exec(_readFileSync(rootEnv, "utf8"));
    if (m) {
      const db = process.env.GATHER_DB_NAME ?? "postgres";
      url = `postgresql://postgres.nqcexxuvcodejszdphdk:${encodeURIComponent(m[1]!.trim())}@aws-1-ap-south-1.pooler.supabase.com:5432/${db}`;
    }
  }
  if (!url) throw new Error("MIGRATION_DATABASE_URL / DATABASE_URL is not set");
  const pool = _createPool(url, 2);
  const applied = await runMigrations(pool);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "No pending migrations");
  await pool.end();
}

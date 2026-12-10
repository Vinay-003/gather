import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { createPool, type Pool } from "../src/infrastructure/db/pool.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";

const ROOT_ENV = join(dirname(fileURLToPath(import.meta.url)), "../../../.env");
const PROJECT_REF = "nqcexxuvcodejszdphdk";
const POOLER = "aws-1-ap-south-1.pooler.supabase.com";

function localPassword(): string | undefined {
  if (!existsSync(ROOT_ENV)) return undefined;
  for (const line of readFileSync(ROOT_ENV, "utf8").split(/\r?\n/)) {
    const m = /^supabase_db_password=(.+)$/.exec(line.trim());
    if (m) return m[1];
  }
  return undefined;
}

export function databaseName(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
}

export function assertTestDatabase(url: string): void {
  const name = decodeURIComponent(databaseName(url));
  if (!name.endsWith("_test")) {
    throw new Error(`Refusing to run tests against database "${name}": name must end in _test`);
  }
}

export function testDatabaseUrl(): string {
  const fromEnv = process.env.TEST_DATABASE_URL;
  if (fromEnv) {
    assertTestDatabase(fromEnv);
    return fromEnv;
  }
  const pw = localPassword();
  if (pw) {
    const url = `postgresql://postgres.${PROJECT_REF}:${encodeURIComponent(pw)}@${POOLER}:5432/gather_test`;
    assertTestDatabase(url);
    return url;
  }
  throw new Error("TEST_DATABASE_URL is not set and no local supabase_db_password was found in the root .env");
}

export function devDatabaseUrl(): string {
  const fromEnv = process.env.DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;
  if (fromEnv) return fromEnv;
  const pw = localPassword();
  if (pw) return `postgresql://postgres.${PROJECT_REF}:${encodeURIComponent(pw)}@${POOLER}:5432/postgres`;
  throw new Error("DATABASE_URL is not set");
}

export function makePool(max = 5): Pool {
  return createPool(testDatabaseUrl(), max);
}

export async function resetDb(pool: Pool): Promise<void> {
  assertTestDatabase(databaseNameFromPool(pool));
  await runMigrations(pool);
  await pool.query("TRUNCATE bookings, events, users RESTART IDENTITY CASCADE");
}

function databaseNameFromPool(pool: Pool): string {
  const opts = (pool as unknown as { options?: { database?: string } }).options;
  // pg PoolConfig is not reliably exposed; fall back to the URL we built.
  return opts?.database ?? testDatabaseUrl();
}

/** Canonical secret for the test harness; tests mint tokens with this. */
export const TEST_JWT_SECRET = "test-secret-for-local-tests-only-32bytes!";

export function makeApp(pool: Pool): ReturnType<typeof createApp> {
  const config = loadConfig({
    nodeEnv: "test",
    databaseUrl: testDatabaseUrl(),
    jwtSecret: TEST_JWT_SECRET,
    jwtIssuer: "gather",
    jwtAudience: "gather-web",
    corsOrigins: ["http://localhost:5173"],
    dbPoolMax: 10,
    logLevel: "silent",
  });
  return createApp({ config, pool });
}

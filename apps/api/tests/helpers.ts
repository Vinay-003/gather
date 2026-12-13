import { assertTestDatabase, testDatabaseUrl } from "./database-url.js";
export { testDatabaseUrl } from "./database-url.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { createPool, type Pool } from "../src/infrastructure/db/pool.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";

export function makePool(max = 5): Pool {
  return createPool(testDatabaseUrl(), max);
}

export async function resetDb(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assertTestDatabase(rows[0]?.name);
  await runMigrations(pool);
  await pool.query(
    "TRUNCATE bookings, events, users, booking_worker_heartbeats RESTART IDENTITY CASCADE",
  );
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

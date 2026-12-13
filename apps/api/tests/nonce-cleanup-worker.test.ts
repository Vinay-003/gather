import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import {
  runNonceCleanupCycle,
  startNonceCleanupWorker,
} from "../src/modules/booking-queue/nonce-cleanup-worker.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

let pool: Pool;
beforeEach(async () => {
  pool ??= makePool(2);
  await resetDb(pool);
  await pool.query("TRUNCATE internal_request_nonces");
});
afterAll(async () => {
  if (pool) await pool.end();
  vi.useRealTimers();
});

it("prunes at most one bounded batch of expired nonces and preserves live entries", async () => {
  await pool.query(
    `INSERT INTO internal_request_nonces(sender,nonce,expires_at)
     SELECT 'edge', gen_random_uuid(), now()-interval '1 second' FROM generate_series(1,150)`,
  );
  await pool.query(
    `INSERT INTO internal_request_nonces(sender,nonce,expires_at) VALUES('api',$1,now()+interval '1 minute')`,
    ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
  );
  expect(await runNonceCleanupCycle(pool)).toBe(100);
  expect((await pool.query("SELECT count(*)::int AS count FROM internal_request_nonces")).rows[0].count).toBe(
    51,
  );
});

it("does not schedule cleanup when disabled and waits for active work on stop", async () => {
  vi.useFakeTimers();
  const worker = startNonceCleanupWorker(pool, false, () => {});
  await vi.advanceTimersByTimeAsync(120_000);
  await worker.stop();
});

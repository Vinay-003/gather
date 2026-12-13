import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePool } from "./helpers.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { withTransaction } from "../src/infrastructure/db/pool.js";
import { claimInternalNonce, pruneInternalNonces } from "../src/infrastructure/db/internal-nonce.js";

const pool = makePool(5);
beforeAll(async () => {
  await runMigrations(pool);
});
afterAll(async () => {
  await pool.end();
});

it("allows exactly one concurrent claim across connections and preserves it after commit", async () => {
  const nonce = randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      withTransaction(pool, (client) => claimInternalNonce(client, { sender: "edge", nonce, timestamp })),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(
    await withTransaction(pool, (client) => claimInternalNonce(client, { sender: "edge", nonce, timestamp })),
  ).toBe(false);
});

it("rolls back a claim with its associated transaction, so a retry can succeed", async () => {
  const identity = { sender: "edge" as const, nonce: randomUUID(), timestamp: Math.floor(Date.now() / 1000) };
  await expect(
    withTransaction(pool, async (client) => {
      expect(await claimInternalNonce(client, identity)).toBe(true);
      throw new Error("rollback fixture");
    }),
  ).rejects.toThrow("rollback fixture");
  expect(await withTransaction(pool, (client) => claimInternalNonce(client, identity))).toBe(true);
});

it("rejects timestamps outside the verification window and prunes only expired claims", async () => {
  const nonce = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  expect(
    await withTransaction(pool, (client) =>
      claimInternalNonce(client, { sender: "edge", nonce, timestamp: now - 180 }),
    ),
  ).toBe(false);
  expect(
    await withTransaction(pool, (client) =>
      claimInternalNonce(client, { sender: "edge", nonce, timestamp: now }),
    ),
  ).toBe(true);
  await pool.query(
    "INSERT INTO internal_request_nonces (sender, nonce, expires_at) VALUES ('edge', $1, clock_timestamp() - interval '1 second')",
    [randomUUID()],
  );
  await withTransaction(pool, (client) => pruneInternalNonces(client, 100));
  expect(
    await withTransaction(pool, (client) =>
      claimInternalNonce(client, { sender: "edge", nonce, timestamp: now }),
    ),
  ).toBe(false);
});

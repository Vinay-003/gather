import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { beginSaleTransition } from "../src/modules/booking-queue/sale-transition.js";
import { runBookingWorkerCycle } from "../src/modules/booking-queue/worker.js";
import { makePool, resetDb } from "./helpers.js";

const pool = makePool(8);
beforeEach(async () => resetDb(pool));
afterAll(async () => pool.end());

async function fixture(code: string) {
  const eventId = randomUUID(),
    saleGeneration = randomUUID(),
    userId = randomUUID();
  await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,$2,'Test','hash')", [
    userId,
    `${code}@worker.invalid`,
  ]);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,$2,'Test','Hall','CONCERT',now()+interval '1 day',100,2,2)",
    [eventId, code],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES ($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [eventId, saleGeneration],
  );
  const admission = await admitBookingRequest(pool, {
    eventId,
    saleGeneration,
    userId,
    sequenceNumber: 1,
    quantity: 1,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, 1]))
      .digest("hex"),
  });
  return { eventId, saleGeneration, requestId: admission.bookingRequestId };
}

it("claims and executes available work exactly once across concurrent cycles", async () => {
  const item = await fixture("WORKER1");
  await Promise.all([runBookingWorkerCycle(pool, "worker-a"), runBookingWorkerCycle(pool, "worker-b")]);
  expect(
    (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [item.requestId])).rows[0].status,
  ).toBe("CONFIRMED");
  expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(1);
  expect(
    (await pool.query("SELECT available_seats FROM events WHERE id=$1", [item.eventId])).rows[0]
      .available_seats,
  ).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM booking_outbox")).rows[0].count).toBe(1);
});

it("continues draining accepted requests while their sale transition is paused", async () => {
  const item = await fixture("DRAIN");
  await beginSaleTransition(pool, {
    eventId: item.eventId,
    saleGeneration: item.saleGeneration,
    transitionId: randomUUID(),
  });
  expect(await runBookingWorkerCycle(pool, "transition-worker")).toBe(true);
  expect(
    (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [item.requestId])).rows[0].status,
  ).toBe("CONFIRMED");
});

it("skips a blocked sale and executes another eligible sale", async () => {
  const blocked = await fixture("BLOCKED");
  const ready = await fixture("READY");
  await pool.query("UPDATE booking_requests SET next_attempt_at=now()+interval '1 hour' WHERE id=$1", [
    blocked.requestId,
  ]);
  await runBookingWorkerCycle(pool, "worker-c");
  expect(
    (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [blocked.requestId])).rows[0].status,
  ).toBe("PENDING");
  expect(
    (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [ready.requestId])).rows[0].status,
  ).toBe("CONFIRMED");
});

it("eventually reaches later sales if the first candidate page is locked", async () => {
  const blocked = [];
  for (let i = 0; i < 32; i++) blocked.push(await fixture(`LOCK${i}`));
  const ready = await fixture("LATER");
  await pool.query(
    "UPDATE booking_requests SET next_attempt_at=now()-interval '1 day' WHERE event_id=ANY($1::uuid[])",
    [blocked.map((entry) => entry.eventId)],
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM events WHERE id=ANY($1::uuid[]) FOR UPDATE", [
      blocked.map((entry) => entry.eventId),
    ]);
    const state = { offset: 0 };
    expect(await runBookingWorkerCycle(pool, "worker-fair", state)).toBe(false);
    expect(await runBookingWorkerCycle(pool, "worker-fair", state)).toBe(true);
    expect(
      (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [ready.requestId])).rows[0].status,
    ).toBe("CONFIRMED");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { claimNextForSale } from "../src/modules/booking-queue/lease-repository.js";
import { executeClaim, recoverExecutionOutcome } from "../src/modules/booking-queue/execution.js";
import { BookingsService } from "../src/modules/bookings/service.js";
import { BookingsRepository } from "../src/modules/bookings/repository.js";
import { EventsRepository } from "../src/modules/events/repository.js";
import { beginSaleTransition } from "../src/modules/booking-queue/sale-transition.js";
import pino from "pino";

const pool = makePool(8);
const eventId = randomUUID(),
  saleGeneration = randomUUID(),
  userId = randomUUID();
let requestId: string;
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,'execution@test.invalid','Test','hash')",
    [userId],
  );
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'EXEC','Test','Hall','CONCERT',now()+interval '1 day',100,3,3)",
    [eventId],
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
    quantity: 2,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, 2]))
      .digest("hex"),
  });
  requestId = admission.bookingRequestId;
});
afterAll(async () => pool.end());

it("returns paused work to delayed retry and recovers it after reopening", async () => {
  await pool.query("UPDATE event_sales SET sale_status='PAUSED' WHERE event_id=$1", [eventId]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toBeNull();
  expect(
    (
      await pool.query(
        "SELECT status,lease_owner,next_attempt_at > clock_timestamp() AS delayed FROM booking_requests WHERE id=$1",
        [requestId],
      )
    ).rows[0],
  ).toMatchObject({ status: "RETRY_PENDING", lease_owner: null, delayed: true });
  expect(await claimNextForSale(pool, eventId, saleGeneration, "worker2", 30)).toBeNull();
  await pool.query("UPDATE event_sales SET sale_status='SALE_OPEN' WHERE event_id=$1", [eventId]);
  await pool.query("UPDATE booking_requests SET next_attempt_at=now() WHERE id=$1", [requestId]);
  const next = await claimNextForSale(pool, eventId, saleGeneration, "worker2", 30);
  if (!next) throw new Error("missing retry");
  expect(await executeClaim(pool, claim)).toBeNull();
  expect(await executeClaim(pool, next)).toMatchObject({ status: "CONFIRMED" });
});

it("executes accepted requests while a sale transition is paused and unfenced", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "transition-worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toMatchObject({ status: "CONFIRMED" });
  expect(
    (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [requestId])).rows[0],
  ).toEqual({ status: "CONFIRMED" });
});

it("checks authoritative inventory for sold-out sales", async () => {
  await pool.query("UPDATE event_sales SET sale_status='SOLD_OUT' WHERE event_id=$1", [eventId]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toMatchObject({ status: "CONFIRMED" });
});

it("recovers a committed outcome after its response was lost without repeating effects", async () => {
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  const result = await executeClaim(pool, claim);
  expect(result).toMatchObject({ status: "CONFIRMED" });
  expect(await recoverExecutionOutcome(pool, claim)).toEqual(result);
  expect(await recoverExecutionOutcome(pool, { ...claim, eventId: randomUUID() })).toBeNull();
  expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM booking_outbox")).rows[0].count).toBe(1);
});

it("atomically confirms one booking, inventory and outbox with fenced duplicate execution", async () => {
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  const result = await executeClaim(pool, claim);
  expect(result).toMatchObject({ status: "CONFIRMED" });
  if (!result || result.status !== "CONFIRMED") throw new Error("expected confirmation");
  expect(await executeClaim(pool, claim)).toBeNull();
  expect(
    (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
  ).toBe(1);
  expect((await pool.query("SELECT user_id,event_id,tickets FROM bookings")).rows).toEqual([
    { user_id: userId, event_id: eventId, tickets: 2 },
  ]);
  expect(
    (await pool.query("SELECT status,booking_id FROM booking_requests WHERE id=$1", [requestId])).rows[0],
  ).toMatchObject({ status: "CONFIRMED", booking_id: result.bookingId });
  expect((await pool.query("SELECT event_type,aggregate_id FROM booking_outbox")).rows).toEqual([
    { event_type: "BOOKING_CONFIRMED", aggregate_id: requestId },
  ]);
});

it("rejects insufficient seats and writes a matching outbox without changing inventory", async () => {
  await pool.query("UPDATE events SET capacity=1,available_seats=1 WHERE id=$1", [eventId]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toMatchObject({
    status: "REJECTED",
    failureCode: "INSUFFICIENT_SEATS",
  });
  expect(
    (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
  ).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(0);
  expect((await pool.query("SELECT event_type FROM booking_outbox")).rows[0].event_type).toBe(
    "BOOKING_REJECTED",
  );
});

it("rolls back booking and inventory if outbox persistence fails", async () => {
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  await pool.query("ALTER TABLE booking_outbox ADD CONSTRAINT test_fail_outbox CHECK (false) NOT VALID");
  try {
    await expect(executeClaim(pool, claim)).rejects.toThrow();
    expect(
      (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
    ).toBe(3);
    expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(0);
    expect(
      (await pool.query("SELECT status FROM booking_requests WHERE id=$1", [requestId])).rows[0].status,
    ).toBe("PROCESSING");
  } finally {
    await pool.query("ALTER TABLE booking_outbox DROP CONSTRAINT test_fail_outbox");
  }
  expect(await executeClaim(pool, claim)).toMatchObject({ status: "CONFIRMED" });
});

it("does not execute before the authoritative sale opening time", async () => {
  await pool.query("UPDATE event_sales SET sale_opens_at=now()+interval '30 minutes' WHERE event_id=$1", [
    eventId,
  ]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toBeNull();
  expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(0);
  expect(
    (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
  ).toBe(3);
});

it("does not collide with a direct booking whose client key equals the request ID", async () => {
  await pool.query(
    "INSERT INTO bookings(user_id,event_id,tickets,unit_price_paise,total_price_paise,booked_at,idempotency_key) VALUES($1,$2,1,100,100,now(),$3)",
    [userId, eventId, requestId],
  );
  await pool.query("UPDATE events SET available_seats=available_seats-1 WHERE id=$1", [eventId]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toMatchObject({ status: "CONFIRMED" });
  expect(
    (await pool.query("SELECT count(*)::int AS count FROM bookings WHERE event_id=$1", [eventId])).rows[0]
      .count,
  ).toBe(2);
  expect(
    (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
  ).toBe(0);
});

it("fences a worker whose lease expires while it waits for the event lock", async () => {
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "slow-worker", 1);
  if (!claim) throw new Error("missing claim");
  const blocker = await pool.connect();
  let execution: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [eventId]);
    execution = executeClaim(pool, claim);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await blocker.query("COMMIT");
    expect(await execution).toBeNull();
    expect((await pool.query("SELECT count(*)::int AS count FROM bookings")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS count FROM booking_outbox")).rows[0].count).toBe(0);
    expect(
      (await pool.query("SELECT available_seats FROM events WHERE id=$1", [eventId])).rows[0].available_seats,
    ).toBe(3);
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    blocker.release();
    if (execution) await execution.catch(() => {});
  }
});

it("serializes queued execution and cancellation under the event-first lock order", async () => {
  const prior = await pool.query<{ id: string }>(
    `INSERT INTO bookings(user_id,event_id,tickets,unit_price_paise,total_price_paise,booked_at)
     VALUES($1,$2,1,100,100,now()) RETURNING id`,
    [userId, eventId],
  );
  await pool.query("UPDATE events SET available_seats=available_seats-1 WHERE id=$1", [eventId]);
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  const service = new BookingsService(
    new BookingsRepository(pool),
    new EventsRepository(pool),
    pino({ level: "silent" }),
  );
  const outcomes = await Promise.allSettled([
    executeClaim(pool, claim),
    service.cancel(userId, prior.rows[0]!.id),
  ]);
  expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(true);
  const summary = await pool.query<{ available_seats: number; confirmed: number; total: number }>(
    `SELECT e.available_seats,
       COALESCE(sum(b.tickets) FILTER (WHERE b.status='CONFIRMED'),0)::int AS confirmed,
       e.capacity AS total
     FROM events e LEFT JOIN bookings b ON b.event_id=e.id WHERE e.id=$1
     GROUP BY e.id`,
    [eventId],
  );
  expect(summary.rows[0]).toMatchObject({ available_seats: 1, confirmed: 2, total: 3 });
  expect(summary.rows[0]!.available_seats + summary.rows[0]!.confirmed).toBe(summary.rows[0]!.total);
});

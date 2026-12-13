import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { claimNextForSale } from "../src/modules/booking-queue/lease-repository.js";
import { executeClaim } from "../src/modules/booking-queue/execution.js";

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

import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { claimNextForSale, withCurrentClaim } from "../src/modules/booking-queue/lease-repository.js";

const pool = makePool(8);
const eventId = randomUUID();
const saleGeneration = randomUUID();
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'LEASE','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES ($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [eventId, saleGeneration],
  );
  for (let sequenceNumber = 1; sequenceNumber <= 2; sequenceNumber++) {
    const userId = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,$2,'Test','hash')", [
      userId,
      `${userId}@test.invalid`,
    ]);
    await admitBookingRequest(pool, {
      eventId,
      saleGeneration,
      userId,
      sequenceNumber,
      quantity: 1,
      admissionId: randomUUID(),
      waitingEntryId: randomUUID(),
      payloadHash: createHash("sha256")
        .update(JSON.stringify([eventId, saleGeneration, userId, 1]))
        .digest("hex"),
    });
  }
});
afterAll(async () => pool.end());

it("serializes claims across connections and never skips the unresolved head", async () => {
  const results = await Promise.all([
    claimNextForSale(pool, eventId, saleGeneration, "worker-a", 30),
    claimNextForSale(pool, eventId, saleGeneration, "worker-b", 30),
  ]);
  const claims = results.filter((x) => x !== null);
  expect(claims).toHaveLength(1);
  expect(claims[0]).toMatchObject({ sequenceNumber: 1, attempt: 1 });
  expect(await claimNextForSale(pool, eventId, saleGeneration, "worker-c", 30)).toBeNull();
  await pool.query(
    "UPDATE booking_requests SET status='REJECTED', lease_owner=NULL, lease_expires_at=NULL, failure_code='SALE_CLOSED', completed_at=now() WHERE id=$1",
    [claims[0]!.requestId],
  );
  expect(await claimNextForSale(pool, eventId, saleGeneration, "worker-c", 30)).toMatchObject({
    sequenceNumber: 2,
  });
});

it("reclaims expired leases and fences the previous owner inside the transaction", async () => {
  const first = await claimNextForSale(pool, eventId, saleGeneration, "worker-a", 30);
  if (!first) throw new Error("missing claim");
  await pool.query("UPDATE booking_requests SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [
    first.requestId,
  ]);
  const second = await claimNextForSale(pool, eventId, saleGeneration, "worker-b", 30);
  expect(second).toMatchObject({ requestId: first.requestId, attempt: 2 });
  expect(await withCurrentClaim(pool, first, async () => "stale")).toBeNull();
  expect(await withCurrentClaim(pool, second!, async () => "current")).toBe("current");
  expect(await claimNextForSale(pool, eventId, saleGeneration, "worker-c", 30)).toBeNull();
});

it("blocks a delayed retry without skipping it and permits a different event", async () => {
  const first = await claimNextForSale(pool, eventId, saleGeneration, "worker-a", 30);
  if (!first) throw new Error("missing claim");
  await pool.query(
    "UPDATE booking_requests SET status='RETRY_PENDING',lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=now()+interval '1 hour' WHERE id=$1",
    [first.requestId],
  );
  expect(await claimNextForSale(pool, eventId, saleGeneration, "worker-b", 30)).toBeNull();
  const otherEvent = randomUUID();
  const otherSale = randomUUID();
  const userId = randomUUID();
  await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,$2,'Test','hash')", [
    userId,
    `${userId}@test.invalid`,
  ]);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'OTHER','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
    [otherEvent],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES ($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [otherEvent, otherSale],
  );
  await admitBookingRequest(pool, {
    eventId: otherEvent,
    saleGeneration: otherSale,
    userId,
    sequenceNumber: 1,
    quantity: 1,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([otherEvent, otherSale, userId, 1]))
      .digest("hex"),
  });
  expect(await claimNextForSale(pool, otherEvent, otherSale, "worker-b", 30)).toMatchObject({
    sequenceNumber: 1,
  });
});

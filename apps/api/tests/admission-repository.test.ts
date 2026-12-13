import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { executeClaim } from "../src/modules/booking-queue/execution.js";
import { claimNextForSale } from "../src/modules/booking-queue/lease-repository.js";
import {
  beginSaleTransition,
  recordSaleTransitionFence,
} from "../src/modules/booking-queue/sale-transition.js";
import { makePool, resetDb } from "./helpers.js";

const pool = makePool(5);
const eventId = randomUUID();
const saleGeneration = randomUUID();
const userId = randomUUID();
beforeAll(async () => {
  await resetDb(pool);
});
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,'admission@test.invalid','Test','hash')",
    [userId],
  );
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'ADMIT','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES ($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [eventId, saleGeneration],
  );
});
afterAll(async () => {
  await pool.end();
});
function input(sequenceNumber = 1) {
  const quantity = 2;
  return {
    eventId,
    saleGeneration,
    userId,
    sequenceNumber,
    quantity,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, quantity]))
      .digest("hex"),
  };
}
it("commits ordered requests, replays identical admissions, and rejects conflicts and gaps", async () => {
  const first = input();
  await expect(admitBookingRequest(pool, { ...input(2), userId: randomUUID() })).rejects.toMatchObject({
    code: "ADMISSION_OUT_OF_ORDER",
  });
  const accepted = await admitBookingRequest(pool, first);
  expect(await admitBookingRequest(pool, first)).toEqual(accepted);
  await expect(admitBookingRequest(pool, { ...first, quantity: 3 })).rejects.toMatchObject({
    code: "ADMISSION_CONFLICT",
  });
  expect((await pool.query("SELECT sequence_number FROM booking_requests")).rows).toEqual([
    { sequence_number: "1" },
  ]);
});
it("serializes independent connections and recovers an identical admission after sale pauses", async () => {
  const first = input();
  const [a, b] = await Promise.all([admitBookingRequest(pool, first), admitBookingRequest(pool, first)]);
  expect(a).toEqual(b);
  await pool.query("UPDATE event_sales SET sale_status='PAUSED' WHERE event_id=$1", [eventId]);
  expect(await admitBookingRequest(pool, first)).toEqual(a);
  await expect(admitBookingRequest(pool, input(2))).rejects.toMatchObject({ code: "SALE_NOT_OPEN" });
});

it("recovers accepted admissions during a paused drain and rejects new work after the fence", async () => {
  const transitionId = randomUUID();
  const acceptedBeforePause = input();
  await admitBookingRequest(pool, acceptedBeforePause);
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });

  // An edge delivery retry may arrive after the DB pause but before its DO fence.
  expect(await admitBookingRequest(pool, acceptedBeforePause)).toMatchObject({
    admissionId: acceptedBeforePause.admissionId,
  });
  const preparedBeforeFence = input(2);
  preparedBeforeFence.userId = randomUUID();
  preparedBeforeFence.payloadHash = createHash("sha256")
    .update(JSON.stringify([eventId, saleGeneration, preparedBeforeFence.userId, 2]))
    .digest("hex");
  await pool.query(
    "INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,$2,'Prepared','hash')",
    [preparedBeforeFence.userId, `${preparedBeforeFence.userId}@admission.test.invalid`],
  );
  await expect(admitBookingRequest(pool, preparedBeforeFence)).resolves.toMatchObject({
    admissionId: preparedBeforeFence.admissionId,
  });

  for (const owner of ["drain-worker-1", "drain-worker-2"]) {
    const claim = await claimNextForSale(pool, eventId, saleGeneration, owner, 30);
    if (!claim) throw new Error("missing drain claim");
    await executeClaim(pool, claim);
  }
  await pool.query("UPDATE booking_outbox SET delivered_at=now() WHERE event_id=$1", [eventId]);
  await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  await expect(admitBookingRequest(pool, input(3))).rejects.toMatchObject({ code: "SALE_NOT_OPEN" });
  expect(await admitBookingRequest(pool, acceptedBeforePause)).toMatchObject({
    admissionId: acceptedBeforePause.admissionId,
  });
});

it("terminally rejects an accepted waiting entry when the sale closes naturally", async () => {
  await pool.query(
    "UPDATE event_sales SET sale_status='CLOSED', sale_closes_at=now()-interval '1 second' WHERE event_id=$1",
    [eventId],
  );
  const entry = input();
  await expect(admitBookingRequest(pool, entry)).resolves.toMatchObject({ admissionId: entry.admissionId });
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "closing-worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toEqual({ status: "REJECTED", failureCode: "SALE_CLOSED" });
});

it("drains an accepted entry after its sale closes and records a terminal rejection", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  await pool.query("UPDATE event_sales SET sale_closes_at=now()-interval '1 second' WHERE event_id=$1", [
    eventId,
  ]);
  const entry = input();
  await expect(admitBookingRequest(pool, entry)).resolves.toMatchObject({ admissionId: entry.admissionId });
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "drain", 30);
  if (!claim) throw new Error("missing drain claim");
  expect(await executeClaim(pool, claim)).toEqual({ status: "REJECTED", failureCode: "SALE_CLOSED" });
  await pool.query("UPDATE booking_outbox SET delivered_at=now() WHERE event_id=$1", [eventId]);
  await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  await expect(admitBookingRequest(pool, input(2))).rejects.toMatchObject({ code: "SALE_NOT_OPEN" });
});

it("never accepts a later admission ahead of its predecessor across connections", async () => {
  const first = input();
  const secondUser = randomUUID();
  await pool.query(
    "INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,'second@test.invalid','Second','hash')",
    [secondUser],
  );
  const second = {
    ...input(2),
    userId: secondUser,
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, secondUser, 2]))
      .digest("hex"),
  };
  const results = await Promise.allSettled([
    admitBookingRequest(pool, second),
    admitBookingRequest(pool, first),
  ]);
  expect(results[1]?.status).toBe("fulfilled");
  if (results[0]?.status === "rejected") {
    expect(results[0].reason).toMatchObject({ code: "ADMISSION_OUT_OF_ORDER" });
    await admitBookingRequest(pool, second);
  }
  expect(
    (await pool.query("SELECT sequence_number FROM booking_requests ORDER BY sequence_number")).rows,
  ).toEqual([{ sequence_number: "1" }, { sequence_number: "2" }]);
});

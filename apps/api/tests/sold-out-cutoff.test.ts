import { createHash, randomUUID } from "node:crypto";
import { signInternalRequest } from "@gather/contracts";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { executeClaim } from "../src/modules/booking-queue/execution.js";
import { claimNextForSale } from "../src/modules/booking-queue/lease-repository.js";
import { BookingsRepository } from "../src/modules/bookings/repository.js";
import { BookingsService } from "../src/modules/bookings/service.js";
import { EventsRepository } from "../src/modules/events/repository.js";
import { makePool, resetDb, TEST_JWT_SECRET, testDatabaseUrl } from "./helpers.js";

const pool = makePool(8);
const eventId = randomUUID();
const saleGeneration = randomUUID();
const key = { id: "edge1", secret: new Uint8Array(32).fill(42) };
const config = loadConfig({
  nodeEnv: "test",
  databaseUrl: testDatabaseUrl(),
  jwtSecret: TEST_JWT_SECRET,
  corsOrigins: ["http://localhost:5173"],
  logLevel: "silent",
  highDemandBookingEnabled: true,
  internalAdmissionKeys: [key],
});
const app = createApp({ pool, config });
const users: string[] = [];

beforeEach(async () => {
  await resetDb(pool);
  await pool.query("TRUNCATE internal_request_nonces");
  users.length = 0;
  for (let i = 0; i < 7; i++) {
    const userId = randomUUID();
    users.push(userId);
    await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,'Test','hash')", [
      userId,
      `cutoff${i}@test.invalid`,
    ]);
  }
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES($1,'CUTOFF','Test','Hall','CONCERT',now()+interval '1 day',100,2,2)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [eventId, saleGeneration],
  );
});
afterAll(async () => pool.end());

function admissionFor(index: number, quantity = 1) {
  const userId = users[index]!;
  return {
    eventId,
    saleGeneration,
    userId,
    sequenceNumber: index + 1,
    quantity,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, quantity]))
      .digest("hex"),
  };
}

async function executeNext() {
  const claim = await claimNextForSale(pool, eventId, saleGeneration, "worker", 30);
  if (!claim) throw new Error("missing claim");
  return executeClaim(pool, claim);
}

async function signedPost(target: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path: target, body: new TextEncoder().encode(body) },
    key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: randomUUID() },
  );
  return request(app)
    .post(target)
    .set({
      "x-gather-key-id": fields.keyId,
      "x-gather-timestamp": fields.timestamp,
      "x-gather-nonce": fields.nonce,
      "x-gather-signature": fields.signature,
      "content-type": "application/json",
    })
    .send(body);
}

async function signedAuthority() {
  const target = "/internal/sales/authority";
  const body = JSON.stringify({ eventId, saleGeneration });
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path: target, body: new TextEncoder().encode(body) },
    key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: randomUUID() },
  );
  return request(app)
    .post(target)
    .set({
      "x-gather-key-id": fields.keyId,
      "x-gather-timestamp": fields.timestamp,
      "x-gather-nonce": fields.nonce,
      "x-gather-signature": fields.signature,
      "content-type": "application/json",
    })
    .send(body);
}

it("records a versioned sold-out cutoff when execution drains the last seat", async () => {
  for (let i = 0; i < 4; i++) await admitBookingRequest(pool, admissionFor(i));
  expect(await executeNext()).toMatchObject({ status: "CONFIRMED" });
  // Not sold out yet: one seat remains, no cutoff.
  expect(
    (
      await pool.query("SELECT sale_status,sold_out_cutoff_sequence FROM event_sales WHERE event_id=$1", [
        eventId,
      ])
    ).rows[0],
  ).toMatchObject({ sale_status: "SALE_OPEN", sold_out_cutoff_sequence: null });

  expect(await executeNext()).toMatchObject({ status: "CONFIRMED" });
  const sale = (
    await pool.query(
      "SELECT sale_status,sold_out_cutoff_sequence,sold_out_inventory_version,inventory_version,admission_cursor FROM event_sales WHERE event_id=$1",
      [eventId],
    )
  ).rows[0];
  expect(sale).toMatchObject({
    sale_status: "SOLD_OUT",
    sold_out_cutoff_sequence: "4",
    admission_cursor: "4",
  });
  expect(sale.sold_out_inventory_version).toBe(sale.inventory_version);
  const signals = await pool.query("SELECT payload FROM booking_outbox WHERE event_type='INVENTORY_CHANGED'");
  expect(signals.rows.map((r) => r.payload)).toMatchObject([
    {
      type: "INVENTORY_CHANGED",
      eventId,
      saleGeneration,
      version: Number(sale.inventory_version),
      availableSeats: 0,
      soldOutCutoffSequence: 4,
    },
  ]);

  // Already-admitted requests (sequence <= cutoff) still drain individually.
  expect(await executeNext()).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_SEATS" });
  expect(await executeNext()).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_SEATS" });

  // A waiting entry beyond the cutoff must never be admitted afterwards.
  await expect(admitBookingRequest(pool, admissionFor(4))).rejects.toThrow();

  const authority = await signedAuthority();
  expect(authority.status).toBe(200);
  expect(authority.body).toMatchObject({
    inventoryAvailable: false,
    inventoryVersion: Number(sale.inventory_version),
    soldOutCutoff: { sequenceNumber: 4, version: Number(sale.inventory_version) },
  });
  expect(authority.body.sale.saleStatus).toBe("SOLD_OUT");
});

it("does not cut off later smaller requests when seats remain but are insufficient for one request", async () => {
  await admitBookingRequest(pool, admissionFor(0, 2));
  await admitBookingRequest(pool, admissionFor(1, 1));
  // One seat remains after nothing executes yet; first request needs 2 of 2 -> fits. Use 1 seat instead:
  await pool.query("UPDATE events SET capacity=1,available_seats=1 WHERE id=$1", [eventId]);
  expect(await executeNext()).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_SEATS" });
  expect(
    (
      await pool.query("SELECT sale_status,sold_out_cutoff_sequence FROM event_sales WHERE event_id=$1", [
        eventId,
      ])
    ).rows[0],
  ).toMatchObject({ sale_status: "SALE_OPEN", sold_out_cutoff_sequence: null });
  expect(await executeNext()).toMatchObject({ status: "CONFIRMED" });
});

it("reopens after a cancellation clears the cutoff, and the next admission may proceed", async () => {
  for (let i = 0; i < 3; i++) await admitBookingRequest(pool, admissionFor(i));
  const first = await executeNext();
  const second = await executeNext();
  expect(first).toMatchObject({ status: "CONFIRMED" });
  expect(second).toMatchObject({ status: "CONFIRMED" });
  if (!first || first.status !== "CONFIRMED") throw new Error("missing confirmation");

  const service = new BookingsService(
    new BookingsRepository(pool),
    new EventsRepository(pool),
    pino({ level: "silent" }),
  );
  await service.cancel(users[0]!, first.bookingId);
  const sale = (
    await pool.query(
      "SELECT sale_status,sold_out_cutoff_sequence,inventory_version FROM event_sales WHERE event_id=$1",
      [eventId],
    )
  ).rows[0];
  expect(sale.sale_status).toBe("SALE_OPEN");
  // The cutoff stays on record historically (sequence 3 was admitted); only the
  // active sold-out state clears when the sale reopens.
  expect(sale.sold_out_cutoff_sequence).toBe("3");
  // The previously rejected beyond-cutoff entry was never admitted in PostgreSQL,
  // so a later admission of the next sequence now succeeds under the reopened sale.
  await expect(admitBookingRequest(pool, admissionFor(3))).resolves.toMatchObject({
    admissionId: expect.any(String),
  });
});

it("serializes rejection grants against restock and retries an authorized grant after reopening", async () => {
  for (let i = 0; i < 2; i++) await admitBookingRequest(pool, admissionFor(i));
  const first = await executeNext();
  await executeNext();
  const version = Number((await pool.query("SELECT sold_out_inventory_version FROM event_sales WHERE event_id=$1", [eventId])).rows[0].sold_out_inventory_version);
  const grant = { eventId, saleGeneration, skipUntilSequence: 4, cutoffVersion: version };
  expect((await signedPost("/internal/sales/admission-skip", grant)).status).toBe(200);
  const service = new BookingsService(new BookingsRepository(pool), new EventsRepository(pool), pino({ level: "silent" }));
  if (!first || first.status !== "CONFIRMED") throw new Error("missing confirmation");
  await service.cancel(users[0]!, first.bookingId);
  expect((await signedPost("/internal/sales/admission-skip", grant)).body).toMatchObject({ admissionSkipUntil: 4 });
  const stale = await signedPost("/internal/sales/admission-skip", { ...grant, skipUntilSequence: 5 });
  expect(stale.status).toBe(409);
  expect((await pool.query("SELECT admission_skip_until FROM event_sales WHERE event_id=$1", [eventId])).rows[0].admission_skip_until).toBe("4");
});

it("advances the admission-skip watermark so post-restock admissions skip materialized sequences", async () => {
  for (let i = 0; i < 3; i++) await admitBookingRequest(pool, admissionFor(i));
  const first = await executeNext();
  expect(first).toMatchObject({ status: "CONFIRMED" });
  expect(await executeNext()).toMatchObject({ status: "CONFIRMED" });
  expect(await executeNext()).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_SEATS" });
  const soldOut = (
    await pool.query("SELECT sold_out_inventory_version FROM event_sales WHERE event_id=$1", [eventId])
  ).rows[0];
  const cutoffVersion = Number(soldOut.sold_out_inventory_version);

  const service = new BookingsService(
    new BookingsRepository(pool),
    new EventsRepository(pool),
    pino({ level: "silent" }),
  );
  if (!first || first.status !== "CONFIRMED") throw new Error("missing confirmation");
  await service.cancel(users[0]!, first.bookingId);

  // After reopening, the authority snapshot no longer reports an active cutoff.
  expect((await signedAuthority()).body.soldOutCutoff).toBeNull();

  // Unsigned and wrong-version skip reports are refused.
  const skipBody = { eventId, saleGeneration, skipUntilSequence: 5, cutoffVersion };
  expect(
    (await request(app).post("/internal/sales/admission-skip").send(JSON.stringify(skipBody))).status,
  ).toBe(401);
  expect(
    (await signedPost("/internal/sales/admission-skip", { ...skipBody, cutoffVersion: cutoffVersion + 9 }))
      .status,
  ).toBeGreaterThanOrEqual(400);
  // A report not beyond the cutoff sequence itself changes nothing.
  const atCutoffEarly = await signedPost("/internal/sales/admission-skip", {
    ...skipBody,
    skipUntilSequence: 3,
  });
  expect(atCutoffEarly.body).toMatchObject({ admissionSkipUntil: 0 });
  const skipped = await signedPost("/internal/sales/admission-skip", skipBody);
  expect(skipped.status).toBe(200);
  expect(skipped.body).toMatchObject({ admissionSkipUntil: 5 });
  // Idempotent/monotonic: reporting again does not move backwards.
  const again = await signedPost("/internal/sales/admission-skip", { ...skipBody, skipUntilSequence: 4 });
  expect(again.body).toMatchObject({ admissionSkipUntil: 5 });
  // A report at or below the cutoff itself is a no-op returning the watermark.
  const atCutoff = await signedPost("/internal/sales/admission-skip", { ...skipBody, skipUntilSequence: 3 });
  expect(atCutoff.body).toMatchObject({ admissionSkipUntil: 5 });
  // Malformed bodies and foreign generations are refused.
  expect((await signedPost("/internal/sales/admission-skip", { eventId })).status).toBe(400);
  expect(
    (await signedPost("/internal/sales/admission-skip", { ...skipBody, saleGeneration: randomUUID() }))
      .status,
  ).toBe(409);

  // Sequences at or below the watermark were terminally rejected in the Durable
  // Object and must never be admitted; the next sequence after it may proceed.
  await expect(admitBookingRequest(pool, admissionFor(4))).rejects.toThrow();
  await expect(admitBookingRequest(pool, admissionFor(5))).resolves.toMatchObject({
    admissionId: expect.any(String),
  });

  // Draining the reopened seat sells out again and records a fresh cutoff.
  expect(await executeNext()).toMatchObject({ status: "CONFIRMED" });
  const sale = (
    await pool.query(
      "SELECT sale_status,sold_out_cutoff_sequence,sold_out_inventory_version,admission_cursor FROM event_sales WHERE event_id=$1",
      [eventId],
    )
  ).rows[0];
  expect(sale).toMatchObject({
    sale_status: "SOLD_OUT",
    sold_out_cutoff_sequence: "6",
    admission_cursor: "6",
  });
  expect(Number(sale.sold_out_inventory_version)).toBeGreaterThan(cutoffVersion);
  // A report carrying the older cycle's cutoff version is still monotonic-safe.
  const staleCycle = await signedPost("/internal/sales/admission-skip", {
    eventId,
    saleGeneration,
    skipUntilSequence: 7,
    cutoffVersion,
  });
  expect(staleCycle.body).toMatchObject({ admissionSkipUntil: 7 });
});

it("refuses admission-skip reports for a sale with no recorded cutoff", async () => {
  const otherEvent = randomUUID();
  const otherGeneration = randomUUID();
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES($1,'NOCUTOFF','Test','Hall','CONCERT',now()+interval '1 day',100,5,5)",
    [otherEvent],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [otherEvent, otherGeneration],
  );
  const report = await signedPost("/internal/sales/admission-skip", {
    eventId: otherEvent,
    saleGeneration: otherGeneration,
    skipUntilSequence: 9,
    cutoffVersion: 1,
  });
  expect(report.status).toBe(409);
  expect(report.body.error.code).toBe("NO_SOLD_OUT_CUTOFF");
});

it("records the cutoff from the signed authority snapshot when inventory is already zero", async () => {
  await admitBookingRequest(pool, admissionFor(0));
  await pool.query("UPDATE events SET available_seats=0 WHERE id=$1", [eventId]);
  const authority = await signedAuthority();
  expect(authority.status).toBe(200);
  expect(authority.body).toMatchObject({
    inventoryAvailable: false,
    soldOutCutoff: { sequenceNumber: 1, version: 1 },
  });
  expect(authority.body.sale.saleStatus).toBe("SOLD_OUT");
  // Idempotent: a second snapshot does not bump the version again.
  const again = await signedAuthority();
  expect(again.body.soldOutCutoff).toEqual({ sequenceNumber: 1, version: 1 });
  const signals = await pool.query("SELECT payload FROM booking_outbox WHERE event_type='INVENTORY_CHANGED'");
  expect(signals.rows).toHaveLength(1);
  await expect(admitBookingRequest(pool, admissionFor(1))).rejects.toThrow();
});

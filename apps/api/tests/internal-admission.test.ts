import { createHash, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { signInternalRequest } from "@gather/contracts";
import request from "supertest";
import { afterAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import {
  beginSaleTransition,
  recordSaleTransitionFence,
} from "../src/modules/booking-queue/sale-transition.js";
import { makePool, resetDb, TEST_JWT_SECRET, testDatabaseUrl } from "./helpers.js";

const pool = makePool();
const secret = new Uint8Array(32).fill(42);
const key = { id: "edge1", secret };
const path = "/internal/booking-requests/admit";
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
const eventId = randomUUID(),
  saleGeneration = randomUUID(),
  userId = randomUUID();
beforeEach(async () => {
  await resetDb(pool);
  await pool.query("TRUNCATE internal_request_nonces");
  await pool.query(
    "INSERT INTO users(id,email,display_name,password_hash) VALUES ($1,'signed@test.invalid','Test','hash')",
    [userId],
  );
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'SIGNED','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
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
function payload(sequenceNumber = 1) {
  return {
    eventId,
    saleGeneration,
    userId,
    sequenceNumber,
    quantity: 2,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash: createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, 2]))
      .digest("hex"),
  };
}
async function signed(body: string, nonce = randomUUID(), target = path) {
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path: target, body: new TextEncoder().encode(body) },
    key,
    { timestamp: Math.floor(Date.now() / 1000), nonce },
  );
  return {
    "x-gather-key-id": fields.keyId,
    "x-gather-timestamp": fields.timestamp,
    "x-gather-nonce": fields.nonce,
    "x-gather-signature": fields.signature,
    "content-type": "application/json",
  };
}
it("reconciles a persisted admission only with a valid signed request", async () => {
  const admission = payload();
  const accepted = await request(app)
    .post(path)
    .set(await signed(JSON.stringify(admission)))
    .send(JSON.stringify(admission));
  expect(accepted.status).toBe(200);
  const target = "/internal/booking-requests/reconcile";
  const body = JSON.stringify({ eventId, saleGeneration, admissionId: admission.admissionId });
  expect((await request(app).post(target).send(body)).status).toBe(401);
  const headers = await signed(body, randomUUID(), target);
  const result = await request(app).post(target).set(headers).send(body);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    admissionId: admission.admissionId,
    bookingRequestId: accepted.body.bookingRequestId,
    status: "PENDING",
    result: null,
  });
  expect((await request(app).post(target).set(headers).send(body)).status).toBe(401);
  const bookingId = randomUUID();
  const resultId = randomUUID();
  await pool.query(
    "INSERT INTO bookings(id,user_id,event_id,tickets,unit_price_paise,total_price_paise,booked_at) VALUES($1,$2,$3,2,100,200,now())",
    [bookingId, userId, eventId],
  );
  await pool.query(
    "UPDATE booking_requests SET status='PROCESSING',lease_owner='test',lease_expires_at=now()+interval '1 minute',attempt_count=1,processing_started_at=now() WHERE id=$1",
    [accepted.body.bookingRequestId],
  );
  await pool.query(
    "UPDATE booking_requests SET status='CONFIRMED',lease_owner=NULL,lease_expires_at=NULL,booking_id=$2,completed_at=now() WHERE id=$1",
    [accepted.body.bookingRequestId, bookingId],
  );
  const notification = {
    id: resultId,
    type: "BOOKING_CONFIRMED",
    eventId,
    saleGeneration,
    admissionId: admission.admissionId,
    entryId: admission.waitingEntryId,
    bookingRequestId: accepted.body.bookingRequestId,
    bookingId,
  };
  await pool.query(
    "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,'BOOKING_CONFIRMED',$2,$3,$4,$5)",
    [resultId, accepted.body.bookingRequestId, eventId, saleGeneration, JSON.stringify(notification)],
  );
  const terminal = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(terminal.body).toMatchObject({ status: "CONFIRMED", result: notification });
});
it("authenticates a current sale authority snapshot and rejects nonce replay and stale generations", async () => {
  const target = "/internal/sales/authority";
  const body = JSON.stringify({ eventId, saleGeneration });
  await pool.query("DELETE FROM booking_worker_heartbeats");
  const headers = await signed(body, randomUUID(), target);
  const result = await request(app).post(target).set(headers).send(body);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    sale: { eventId, saleGeneration, bookingMode: "QUEUED", saleStatus: "SALE_OPEN" },
    inventoryAvailable: true,
    backendHealthy: false,
  });
  await pool.query(
    "INSERT INTO booking_worker_heartbeats(worker_id, expires_at) VALUES ('test-worker', clock_timestamp() + interval '1 minute')",
  );
  const healthy = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(healthy.body.backendHealthy).toBe(true);
  await pool.query("UPDATE booking_worker_heartbeats SET expires_at=clock_timestamp()-interval '1 second'");
  const expired = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(expired.body.backendHealthy).toBe(false);
  expect((await request(app).post(target).set(headers).send(body)).status).toBe(401);
  await pool.query("UPDATE events SET available_seats=0 WHERE id=$1", [eventId]);
  await pool.query("UPDATE event_sales SET sale_status='PAUSED' WHERE event_id=$1", [eventId]);
  const paused = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(paused.body).toMatchObject({ sale: { saleStatus: "PAUSED" }, inventoryAvailable: false });
  expect(paused.body.transitionDraining).toBe(false);
  const stale = JSON.stringify({ eventId, saleGeneration: randomUUID() });
  expect(
    (
      await request(app)
        .post(target)
        .set(await signed(stale, randomUUID(), target))
        .send(stale)
    ).status,
  ).toBe(409);
});

it("advertises paused admission recovery only until the transition fence is recorded", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  const target = "/internal/sales/authority";
  const body = JSON.stringify({ eventId, saleGeneration });
  const beforeFence = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(beforeFence.status).toBe(200);
  expect(beforeFence.body).toMatchObject({
    sale: { saleStatus: "PAUSED" },
    transitionDraining: true,
  });

  await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  const afterFence = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(afterFence.body.transitionDraining).toBe(false);
});

it("accepts only a signed edge drain proof and records the transition fence idempotently", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  const target = "/internal/sales/transitions/fence";
  const body = JSON.stringify({ eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  const headers = await signed(body, randomUUID(), target);
  const result = await request(app).post(target).set(headers).send(body);
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ fenced: true });
  expect(
    (await pool.query("SELECT fenced_at FROM sale_transitions WHERE event_id=$1", [eventId])).rows[0]
      .fenced_at,
  ).toBeTruthy();
  expect((await request(app).post(target).set(headers).send(body)).status).toBe(401);
});

it("finalizes a generation only through a signed retry-safe successor request", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  const fencePath = "/internal/sales/transitions/fence";
  const fenceBody = JSON.stringify({ eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  const fenced = await request(app)
    .post(fencePath)
    .set(await signed(fenceBody, randomUUID(), fencePath))
    .send(fenceBody);
  expect(fenced.status).toBe(200);

  const target = "/internal/sales/transitions/finalize";
  const body = JSON.stringify({
    eventId,
    saleGeneration,
    transitionId,
    nextSale: {
      saleGeneration: randomUUID(),
      bookingMode: "QUEUED",
      queuePolicy: "FIFO",
      waitingRoomOpensAt: new Date(Date.now() + 3_600_000).toISOString(),
      saleOpensAt: new Date(Date.now() + 7_200_000).toISOString(),
      saleClosesAt: new Date(Date.now() + 10_800_000).toISOString(),
      maxTicketsPerUser: 4,
      admissionBatchSize: 5,
    },
  });
  const first = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(first.status).toBe(200);
  expect(first.body.saleStatus).toBe("DRAFT");
  const retry = await request(app)
    .post(target)
    .set(await signed(body, randomUUID(), target))
    .send(body);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);
  expect(
    (await pool.query("SELECT count(*)::int AS count FROM event_sales WHERE event_id=$1", [eventId])).rows[0]
      .count,
  ).toBe(2);
});
it("accepts signed admission once, rejects nonce replay, and allows fresh-nonce idempotent retry", async () => {
  const body = JSON.stringify(payload());
  const headers = await signed(body);
  const first = await request(app).post(path).set(headers).send(body);
  expect(first.status).toBe(200);
  expect((await request(app).post(path).set(headers).send(body)).status).toBe(401);
  const retry = await request(app)
    .post(path)
    .set(await signed(body))
    .send(body);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);
});
it("rejects tampering and rolls back nonce when admission fails", async () => {
  const body = JSON.stringify(payload(2));
  const headers = await signed(body);
  expect(
    (
      await request(app)
        .post(path)
        .set(headers)
        .send(body + " ")
    ).status,
  ).toBe(401);
  expect((await request(app).post(path).set(headers).send(body)).status).toBe(409);
  expect((await pool.query("SELECT * FROM internal_request_nonces")).rowCount).toBe(0);
});

it("allows only one concurrent request using the same transport nonce", async () => {
  const body = JSON.stringify(payload());
  const headers = await signed(body);
  const replies = await Promise.all([
    request(app).post(path).set(headers).send(body),
    request(app).post(path).set(headers).send(body),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
  expect((await pool.query("SELECT id FROM booking_requests")).rowCount).toBe(1);
});

it("does not expose the endpoint without a configured key", async () => {
  const disabled = createApp({ pool, config: { ...config, internalAdmissionKeys: [] } });
  const body = JSON.stringify(payload());
  expect(
    (
      await request(disabled)
        .post(path)
        .set(await signed(body))
        .send(body)
    ).status,
  ).toBe(404);
});

it("rejects oversized or compressed bodies without reporting an internal server error", async () => {
  expect(
    (await request(app).post(path).set("content-type", "application/json").send("x".repeat(33_000))).status,
  ).toBe(413);
  expect(
    (
      await request(app)
        .post(path)
        .set("content-type", "application/json")
        .set("content-encoding", "gzip")
        .send("x")
    ).status,
  ).toBe(415);
});

it("closes a stalled internal upload after the body deadline", async () => {
  const timed = createApp({ pool, config, internalBodyTimeoutMs: 100 });
  const server = timed.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing listener");
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1", () => {
        socket.write(
          `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{`,
        );
      });
      let data = "";
      socket.setTimeout(2000, () => {
        socket.destroy();
        reject(new Error("deadline not enforced"));
      });
      socket.on("data", (chunk) => {
        data += chunk.toString();
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 408/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

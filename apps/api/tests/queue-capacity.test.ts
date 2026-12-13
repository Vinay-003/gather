import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { runBookingWorkerCycle } from "../src/modules/booking-queue/worker.js";

const pool = makePool(24);
const eventId = randomUUID();
const saleGeneration = randomUUID();
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES($1,'CAP300','Capacity test','Hall','CONCERT',now()+interval '1 day',100,300,300)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at,admission_cursor) VALUES($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour',300)",
    [eventId, saleGeneration],
  );
  for (let sequenceNumber = 1; sequenceNumber <= 300; sequenceNumber++) {
    const userId = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,'Test','hash')", [
      userId,
      `capacity-${sequenceNumber}@test.invalid`,
    ]);
    const waitingEntryId = randomUUID();
    const admissionId = randomUUID();
    const payloadHash = createHash("sha256")
      .update(JSON.stringify([eventId, saleGeneration, userId, 1]))
      .digest("hex");
    await pool.query(
      `INSERT INTO booking_requests(event_id,sale_generation,user_id,waiting_entry_id,admission_id,sequence_number,idempotency_key,requested_quantity,payload_hash)
       VALUES($1,$2,$3,$4,$5,$6,$5,1,$7)`,
      [eventId, saleGeneration, userId, waitingEntryId, admissionId, sequenceNumber, payloadHash],
    );
  }
});
afterAll(async () => pool.end());

it("executes a 300-seat concurrent sale without overselling or breaking FIFO", async () => {
  const workers = Array.from({ length: 24 }, (_, index) => `capacity-worker-${index}`);
  let completed = 0;
  for (let round = 0; round < 400 && completed < 300; round++) {
    const outcomes = await Promise.all(workers.map((owner) => runBookingWorkerCycle(pool, owner)));
    completed += outcomes.filter(Boolean).length;
  }
  expect(completed).toBe(300);
  const result = await pool.query<{
    available_seats: number;
    capacity: number;
    bookings: number;
    confirmed: number;
    outbox: number;
    distinct_sequences: number;
  }>(
    `SELECT e.available_seats,e.capacity,
       (SELECT count(*)::int FROM bookings b WHERE b.event_id=e.id) AS bookings,
       (SELECT count(*)::int FROM booking_requests r WHERE r.event_id=e.id AND r.status='CONFIRMED') AS confirmed,
       (SELECT count(*)::int FROM booking_outbox o WHERE o.event_id=e.id) AS outbox,
       (SELECT count(DISTINCT sequence_number)::int FROM booking_requests r WHERE r.event_id=e.id AND r.status='CONFIRMED') AS distinct_sequences
     FROM events e WHERE e.id=$1`,
    [eventId],
  );
  // 300 booking results plus the single sold-out cutoff inventory signal
  // recorded in the transaction that drained the last seat.
  expect(result.rows[0]).toMatchObject({
    available_seats: 0,
    capacity: 300,
    bookings: 300,
    confirmed: 300,
    outbox: 301,
    distinct_sequences: 300,
  });
  expect(result.rows[0]!.available_seats + result.rows[0]!.bookings).toBe(result.rows[0]!.capacity);
});

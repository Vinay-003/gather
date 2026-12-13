import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import {
  claimNextForSale,
  withCurrentClaim,
  type ExecutionClaim,
} from "../src/modules/booking-queue/lease-repository.js";

const pool = makePool(8);
const fixture = fileURLToPath(new URL("./fixtures/queue-child.ts", import.meta.url));
beforeEach(async () => resetDb(pool));
afterAll(async () => pool.end());

function child(mode: string, eventId: string, generation: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const processHandle = spawn(process.execPath, ["--import", "tsx", fixture, mode, eventId, generation], {
      env: process.env,
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "",
      errors = "";
    processHandle.stdout.on("data", (data: Buffer) => {
      output += data.toString();
    });
    processHandle.stderr.on("data", (data: Buffer) => {
      errors += data.toString();
    });
    processHandle.on("error", reject);
    processHandle.on("exit", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`Child exited ${code}: ${errors}`)),
    );
  });
}

it("recovers a crashed worker across processes without skipping FIFO or overselling", async () => {
  const eventId = randomUUID(),
    generation = randomUUID();
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES($1,'PROC','Test','Hall','CONCERT',now()+interval '1 day',100,2,2)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at,admission_cursor) VALUES($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour',3)",
    [eventId, generation],
  );
  for (let n = 1; n <= 3; n++) {
    const user = randomUUID(),
      admission = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,'Test','hash')", [
      user,
      `${user}@process.test`,
    ]);
    await pool.query(
      `INSERT INTO booking_requests(event_id,sale_generation,user_id,waiting_entry_id,admission_id,sequence_number,idempotency_key,requested_quantity,payload_hash)
      VALUES($1,$2,$3,$4,$5,$6,$5,1,$7)`,
      [eventId, generation, user, randomUUID(), admission, n, "a".repeat(64)],
    );
  }
  const lostClaim = JSON.parse(await child("claim-and-exit", eventId, generation)) as ExecutionClaim;
  expect(lostClaim.sequenceNumber).toBe(1);
  expect(await claimNextForSale(pool, eventId, generation, "contender", 30)).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 3100));
  await Promise.all([child("work", eventId, generation), child("work", eventId, generation)]);
  const rows = await pool.query<{ sequence_number: string; status: string; failure_code: string | null }>(
    "SELECT sequence_number,status,failure_code FROM booking_requests WHERE event_id=$1 ORDER BY sequence_number",
    [eventId],
  );
  expect(rows.rows).toEqual([
    { sequence_number: "1", status: "CONFIRMED", failure_code: null },
    { sequence_number: "2", status: "CONFIRMED", failure_code: null },
    { sequence_number: "3", status: "REJECTED", failure_code: "INSUFFICIENT_SEATS" },
  ]);
  const completed = await pool.query<{ sequence_number: string }>(
    "SELECT sequence_number FROM booking_requests WHERE event_id=$1 ORDER BY completed_at,sequence_number",
    [eventId],
  );
  expect(completed.rows.map((row) => row.sequence_number)).toEqual(["1", "2", "3"]);
  expect(await withCurrentClaim(pool, lostClaim, async () => "unexpected")).toBeNull();
  const invariant = await pool.query(
    "SELECT capacity,available_seats,(SELECT count(*)::int FROM bookings WHERE event_id=$1 AND status='CONFIRMED') AS confirmed,(SELECT count(*)::int FROM booking_outbox WHERE event_id=$1) AS outbox FROM events WHERE id=$1",
    [eventId],
  );
  // Two confirmations, one rejection, and the sold-out cutoff signal.
  expect(invariant.rows[0]).toMatchObject({ capacity: 2, available_seats: 0, confirmed: 2, outbox: 4 });
}, 30_000);

import argon2 from "argon2";
import { createPool } from "../infrastructure/db/pool.js";
import { loadWorkspaceEnv } from "../config/local-env.js";

loadWorkspaceEnv();
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to a dedicated test database");
const parsed = new URL(databaseUrl);
if (
  !["postgres:", "postgresql:"].includes(parsed.protocol) ||
  !parsed.hostname ||
  !decodeURIComponent(parsed.pathname.slice(1)).endsWith("_test") ||
  ["database", "host", "port", "options"].some((key) => parsed.searchParams.has(key))
) {
  throw new Error("TEST_DATABASE_URL must identify a dedicated PostgreSQL database ending in _test");
}

const seats = Number(process.env.QUEUED_E2E_SEATS ?? "20");
if (!Number.isInteger(seats) || seats < 1 || seats > 1000)
  throw new Error("QUEUED_E2E_SEATS must be an integer between 1 and 1000");
const batchSize = Number(process.env.QUEUED_E2E_BATCH_SIZE ?? "5");
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
  throw new Error("QUEUED_E2E_BATCH_SIZE must be an integer between 1 and 100");

const pool = createPool(databaseUrl, 1);
const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const saleGeneration = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

try {
  // Repeatable fixture: a prior run's admissions must not move the cursor.
  await pool.query("DELETE FROM booking_outbox WHERE event_id=$1 AND sale_generation=$2", [
    eventId,
    saleGeneration,
  ]);
  await pool.query("DELETE FROM booking_requests WHERE event_id=$1 AND sale_generation=$2", [
    eventId,
    saleGeneration,
  ]);
  await pool.query("DELETE FROM bookings WHERE event_id=$1", [eventId]);
  await pool.query("DELETE FROM sale_transitions WHERE event_id=$1 AND sale_generation=$2", [
    eventId,
    saleGeneration,
  ]);
  await pool.query("DELETE FROM sold_out_rejection_grants WHERE event_id=$1 AND sale_generation=$2", [
    eventId,
    saleGeneration,
  ]);
  await pool.query("DELETE FROM internal_request_nonces");
  // A finalized transition may have left a successor generation current;
  // clear it before marking the fixture generation current again.
  await pool.query("UPDATE event_sales SET is_current=false WHERE event_id=$1 AND sale_generation<>$2", [
    eventId,
    saleGeneration,
  ]);
  await pool.query(
    `INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats,description)
     VALUES($1,'QUEUE-E2E','Queue Journey Test','Local Test Hall','CONCERT',now()+interval '1 day',10000,$2,$2,'Disposable local browser fixture')
     ON CONFLICT(id) DO UPDATE SET deleted_at=NULL, starts_at=now()+interval '1 day', capacity=$2, available_seats=$2`,
    [eventId, seats],
  );
  await pool.query(
    `INSERT INTO event_sales(event_id,sale_generation,is_current,booking_mode,queue_policy,sale_status,
       waiting_room_opens_at,sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size)
     VALUES($1,$2,true,'QUEUED','FIFO','SALE_OPEN',now()-interval '1 hour',now()-interval '30 minutes',
       now()+interval '1 hour',4,$3)
     ON CONFLICT(event_id,sale_generation) DO UPDATE SET is_current=true, booking_mode='QUEUED',
       queue_policy='FIFO', sale_status='SALE_OPEN', waiting_room_opens_at=now()-interval '1 hour',
       sale_opens_at=now()-interval '30 minutes', sale_closes_at=now()+interval '1 hour', admission_cursor=0,
       inventory_version=0, sold_out_cutoff_sequence=NULL, sold_out_inventory_version=NULL, admission_batch_size=$3,
       admission_skip_until=0`,
    [eventId, saleGeneration, batchSize],
  );
  await pool.query("UPDATE event_sales SET is_current=false WHERE event_id=$1 AND sale_generation<>$2", [
    eventId,
    saleGeneration,
  ]);
  // Admin for browser sale-management journeys (same fixture as the baseline suite).
  const adminHash = await argon2.hash("e2e-admin-password-42");
  await pool.query(
    `INSERT INTO users(email,display_name,password_hash,role)
     VALUES('e2e-admin@gather.test','E2E Admin',$1,'ADMIN')
     ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash, role='ADMIN'`,
    [adminHash],
  );
} finally {
  await pool.end();
}

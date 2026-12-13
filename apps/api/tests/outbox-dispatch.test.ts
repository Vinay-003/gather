import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { claimOutbox, markOutboxDelivered, retryOutbox } from "../src/modules/booking-queue/outbox.js";

const pool = makePool(8);
const event = randomUUID(),
  generation = randomUUID(),
  id = randomUUID();
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'OUTBOX','Test','Hall','CONCERT',now()+interval '1 day',100,2,2)",
    [event],
  );
  await pool.query("INSERT INTO event_sales(event_id,sale_generation) VALUES ($1,$2)", [event, generation]);
  await pool.query(
    "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,'SALE_PAUSED',$1,$2,$3,$4)",
    [
      id,
      event,
      generation,
      JSON.stringify({ id, eventId: event, saleGeneration: generation, type: "SALE_PAUSED", version: 1 }),
    ],
  );
});
afterAll(async () => pool.end());

it("claims once across workers and fences a stale owner after lease expiry", async () => {
  const [a, b] = await Promise.all([claimOutbox(pool, "a", 30), claimOutbox(pool, "b", 30)]);
  const first = a ?? b;
  expect(first).not.toBeNull();
  expect(Number(a !== null) + Number(b !== null)).toBe(1);
  if (!first) throw new Error("missing claim");
  await pool.query("UPDATE booking_outbox SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
  const second = await claimOutbox(pool, "c", 30);
  expect(second?.attempt).toBe(first.attempt + 1);
  expect(await markOutboxDelivered(pool, first)).toBe(false);
  expect(second && (await markOutboxDelivered(pool, second))).toBe(true);
  expect(await claimOutbox(pool, "d", 30)).toBeNull();
});

it("keeps failed messages durable and delays retries", async () => {
  const claim = await claimOutbox(pool, "a", 30);
  if (!claim) throw new Error("missing claim");
  expect(await retryOutbox(pool, claim, 30)).toBe(true);
  expect(await claimOutbox(pool, "b", 30)).toBeNull();
  await pool.query("UPDATE booking_outbox SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [id]);
  expect((await claimOutbox(pool, "b", 30))?.id).toBe(id);
});

import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { beginSaleTransition } from "../src/modules/booking-queue/sale-transition.js";

const pool = makePool(5);
const eventId = randomUUID();
const saleGeneration = randomUUID();
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'TRANS','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
    [eventId],
  );
  await pool.query(
    "INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES ($1,$2,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')",
    [eventId, saleGeneration],
  );
});
afterAll(async () => pool.end());

it("pauses the current generation atomically and makes transition retries idempotent", async () => {
  const transitionId = randomUUID();
  const identity = { eventId, saleGeneration, transitionId };
  const [a, b] = await Promise.all([
    beginSaleTransition(pool, identity),
    beginSaleTransition(pool, identity),
  ]);
  expect(a).toEqual({ transitionId, eventId, saleGeneration });
  expect(b).toEqual(a);
  expect(
    (await pool.query("SELECT sale_status,is_current FROM event_sales WHERE event_id=$1", [eventId])).rows,
  ).toEqual([{ sale_status: "PAUSED", is_current: true }]);
  await expect(beginSaleTransition(pool, { ...identity, transitionId: randomUUID() })).rejects.toMatchObject({
    code: "TRANSITION_CONFLICT",
  });
  await expect(
    beginSaleTransition(pool, { ...identity, saleGeneration: randomUUID() }),
  ).rejects.toMatchObject({ code: "SALE_GENERATION_MISMATCH" });
});

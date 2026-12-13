import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import { beginSaleTransition, finalizeSaleTransition } from "../src/modules/booking-queue/sale-transition.js";
import { recordSaleTransitionFence } from "../src/modules/booking-queue/sale-transition.js";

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

it("switches generations only after the durable drain fence and keeps the successor closed", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  const nextGeneration = randomUUID();
  const nextSale = {
    saleGeneration: nextGeneration,
    bookingMode: "QUEUED" as const,
    queuePolicy: "FIFO" as const,
    waitingRoomOpensAt: new Date(Date.now() + 3_600_000).toISOString(),
    saleOpensAt: new Date(Date.now() + 7_200_000).toISOString(),
    saleClosesAt: new Date(Date.now() + 10_800_000).toISOString(),
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  };
  const input = { eventId, saleGeneration, transitionId, nextSale };
  await expect(finalizeSaleTransition(pool, input)).rejects.toMatchObject({ code: "TRANSITION_NOT_DRAINED" });
  await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 });
  const outboxId = randomUUID();
  await pool.query(
    "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,'SALE_CLOSED',$1,$2,$3,'{}')",
    [outboxId, eventId, saleGeneration],
  );
  await expect(finalizeSaleTransition(pool, input)).rejects.toMatchObject({ code: "TRANSITION_NOT_DRAINED" });
  await pool.query("UPDATE booking_outbox SET delivered_at=now() WHERE id=$1", [outboxId]);
  expect(await finalizeSaleTransition(pool, input)).toMatchObject({
    eventId,
    oldGeneration: saleGeneration,
    saleGeneration: nextGeneration,
  });
  const rows = await pool.query(
    "SELECT sale_generation,is_current,sale_status FROM event_sales WHERE event_id=$1 ORDER BY created_at",
    [eventId],
  );
  expect(rows.rows.filter((row) => row.is_current)).toEqual([
    { sale_generation: nextGeneration, is_current: true, sale_status: "DRAFT" },
  ]);
  expect(rows.rows.find((row) => row.sale_generation === saleGeneration).is_current).toBe(false);
  expect(await finalizeSaleTransition(pool, input)).toMatchObject({ saleGeneration: nextGeneration });
  // A lost response makes the coordinator repeat every step, not just finalize.
  expect(await beginSaleTransition(pool, { eventId, saleGeneration, transitionId })).toEqual({
    eventId,
    saleGeneration,
    transitionId,
  });
  expect(
    await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 }),
  ).toEqual({ fenced: true });
  expect(await finalizeSaleTransition(pool, input)).toMatchObject({ saleGeneration: nextGeneration });
});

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

it("records a fence only after the DO and PostgreSQL both prove the generation is drained", async () => {
  const transitionId = randomUUID();
  await beginSaleTransition(pool, { eventId, saleGeneration, transitionId });
  await expect(
    recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 1 }),
  ).rejects.toMatchObject({ code: "TRANSITION_NOT_DRAINED" });
  const outboxId = randomUUID();
  await pool.query(
    "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,'SALE_PAUSED',$1,$2,$3,'{}')",
    [outboxId, eventId, saleGeneration],
  );
  await expect(
    recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 }),
  ).rejects.toMatchObject({ code: "TRANSITION_NOT_DRAINED" });
  await pool.query("UPDATE booking_outbox SET delivered_at=now() WHERE id=$1", [outboxId]);
  expect(
    await recordSaleTransitionFence(pool, { eventId, saleGeneration, transitionId, unresolvedEntries: 0 }),
  ).toMatchObject({ fenced: true });
});

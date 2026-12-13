import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { makePool, resetDb } from "./helpers.js";
import {
  runOutboxCycle,
  startOutboxWorker,
  loadOutboxTransport,
} from "../src/modules/booking-queue/outbox-worker.js";

const pool = makePool(5);
const eventId = randomUUID(),
  saleGeneration = randomUUID(),
  id = randomUUID();
const key = { id: "api1", secret: new Uint8Array(32).fill(7) };
beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ($1,'OW','Test','Hall','CONCERT',now()+interval '1 day',100,2,2)",
    [eventId],
  );
  await pool.query("INSERT INTO event_sales(event_id,sale_generation) VALUES ($1,$2)", [
    eventId,
    saleGeneration,
  ]);
  await pool.query(
    "INSERT INTO booking_outbox(id,event_type,aggregate_id,event_id,sale_generation,payload) VALUES($1,'SALE_PAUSED',$1,$2,$3,$4)",
    [
      id,
      eventId,
      saleGeneration,
      JSON.stringify({ id, eventId, saleGeneration, type: "SALE_PAUSED", version: 1 }),
    ],
  );
});
afterAll(async () => pool.end());

it("fails closed if an enabled dispatcher lacks a secure endpoint and directional key", () => {
  expect(() => loadOutboxTransport({})).toThrow();
  expect(() =>
    loadOutboxTransport({
      OUTBOX_EDGE_ORIGIN: "http://edge.example",
      OUTBOX_SIGNING_KEY: `api1:${"ab".repeat(32)}`,
    }),
  ).toThrow();
  expect(() =>
    loadOutboxTransport({ OUTBOX_EDGE_ORIGIN: "https://edge.example", OUTBOX_SIGNING_KEY: "api1:short" }),
  ).toThrow();
  expect(
    loadOutboxTransport({
      OUTBOX_EDGE_ORIGIN: "https://edge.example",
      OUTBOX_SIGNING_KEY: `api1:${"ab".repeat(32)}`,
    }),
  ).toMatchObject({ origin: "https://edge.example", key: { id: "api1" } });
  // Loopback HTTP is development-only, matching the edge gateway posture.
  expect(
    loadOutboxTransport({
      NODE_ENV: "development",
      OUTBOX_EDGE_ORIGIN: "http://127.0.0.1:8809",
      OUTBOX_SIGNING_KEY: `api1:${"ab".repeat(32)}`,
    }),
  ).toMatchObject({ origin: "http://127.0.0.1:8809", key: { id: "api1" } });
  expect(() =>
    loadOutboxTransport({
      NODE_ENV: "development",
      OUTBOX_EDGE_ORIGIN: "http://edge.example",
      OUTBOX_SIGNING_KEY: `api1:${"ab".repeat(32)}`,
    }),
  ).toThrow();
});

it("delivers one due message with a signed request and marks it durable", async () => {
  const send = vi.fn(async () => Response.json({ id }));
  expect(await runOutboxCycle(pool, "test", { origin: "https://edge.example", key, send })).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(
    (await pool.query("SELECT delivered_at FROM booking_outbox WHERE id=$1", [id])).rows[0].delivered_at,
  ).not.toBeNull();
  expect(await runOutboxCycle(pool, "test", { origin: "https://edge.example", key, send })).toBe(false);
});

it("does not claim or send when the worker is disabled", async () => {
  const send = vi.fn(async () => Response.json({ id }));
  const loop = startOutboxWorker(pool, false, { origin: "https://edge.example", key, send }, () => {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  await loop.stop();
  expect(send).not.toHaveBeenCalled();
  expect(
    (await pool.query("SELECT attempt_count FROM booking_outbox WHERE id=$1", [id])).rows[0].attempt_count,
  ).toBe(0);
});

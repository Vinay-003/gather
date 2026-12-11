import { execFileSync } from "node:child_process";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { makeApp, makePool, resetDb, testDatabaseUrl } from "./helpers.js";

it("seeds low-stock and sold-out events with inventory reflected in the booking ledger", async () => {
  const pool = makePool();
  try {
    await resetDb(pool);
    const env = { ...process.env, DATABASE_URL: testDatabaseUrl() };
    const seed = () =>
      execFileSync(process.execPath, ["--import", "tsx", "src/scripts/seed.ts"], { env, encoding: "utf8" });
    expect(seed()).toContain("6 event(s) inserted");
    expect(seed()).toContain("0 event(s) inserted");
    const { rows } = await pool.query<{
      code: string;
      capacity: number;
      available: number;
      confirmed: number;
    }>(
      `SELECT e.code, e.capacity, e.available_seats AS available, coalesce(sum(b.tickets), 0)::int AS confirmed
       FROM events e LEFT JOIN bookings b ON b.event_id=e.id AND b.status='CONFIRMED'
       GROUP BY e.id ORDER BY e.code`,
    );
    expect(rows).toHaveLength(6);
    for (const { code, capacity, available, confirmed } of rows) {
      expect(available + confirmed, code).toBe(capacity);
    }
    expect(rows.find(({ code }) => code === "HAMLET-2026")?.available).toBe(0);
    expect(rows.find(({ code }) => code === "DERBY-2026-02")?.available).toBe(3);
  } finally {
    await pool.end();
  }
});

it("preserves a customer's booking and remaining seats when the demo catalogue is seeded again", async () => {
  const pool = makePool();
  vi.stubEnv("DATABASE_URL", testDatabaseUrl());
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const seed = async () => {
    vi.resetModules();
    await import("../src/scripts/seed.js");
  };
  try {
    await resetDb(pool);
    await seed();
    const app = makeApp(pool);
    const registered = await request(app).post("/api/auth/register").send({
      email: "seed-test-customer@example.test",
      displayName: "Seed test customer",
      password: "fixture-customer-password",
    });
    expect(registered.status).toBe(201);
    const bearer = { Authorization: `Bearer ${registered.body.accessToken}` };
    const catalogue = await request(app).get("/api/events/search").query({ category: "SPORTS" }).set(bearer);
    expect(catalogue.status).toBe(200);
    expect(catalogue.body.items).toHaveLength(1);
    const derby = catalogue.body.items[0];
    const booked = await request(app).post(`/api/events/${derby.id}/book`).set(bearer).send({ tickets: 2 });
    expect(booked.status).toBe(201);

    await seed();
    expect(log).toHaveBeenLastCalledWith("Seed complete: 0 event(s) inserted, 6 already present");
    const event = await request(app).get(`/api/events/${derby.id}`).set(bearer);
    expect(event.status).toBe(200);
    expect(event.body).toMatchObject({ id: derby.id, capacity: 500, availableSeats: 1 });
    const history = await request(app).get("/api/bookings/me").set(bearer);
    expect(history.status).toBe(200);
    expect(history.body.items).toHaveLength(1);
    expect(history.body.items[0]).toMatchObject({ id: booked.body.id, tickets: 2, status: "CONFIRMED" });
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    await pool.end();
  }
});

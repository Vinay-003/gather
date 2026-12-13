import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { makeApp, makePool, resetDb } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

let pool: Pool;
let app: ReturnType<typeof makeApp>;

beforeAll(async () => {
  pool = makePool(10);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
  app = makeApp(pool);
});

const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
let seq = 0;

async function registerToken(email: string): Promise<string> {
  const res = await request(app)
    .post("/api/auth/register")
    .send({ displayName: "Test User", email, password: "password-12345" });
  expect(res.status).toBe(201);
  return res.body.accessToken as string;
}

async function adminAuth(): Promise<{ Authorization: string }> {
  const token = await registerToken("admin@example.com");
  await pool.query("UPDATE users SET role='ADMIN' WHERE email='admin@example.com'");
  return { Authorization: `Bearer ${token}` };
}

async function createEvent(auth: { Authorization: string }, overrides: Record<string, unknown> = {}) {
  seq += 1;
  const res = await request(app)
    .post("/api/events")
    .set(auth)
    .send({
      code: `BK-${seq}`,
      name: "Monsoon Jazz Night",
      venue: "Riverfront Stage",
      category: "CONCERT",
      startsAt: future(10),
      ticketPrice: "499.00",
      availableSeats: 10,
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body;
}

async function availableOf(eventId: string): Promise<number> {
  const r = await pool.query<{ available_seats: number }>("SELECT available_seats FROM events WHERE id=$1", [
    eventId,
  ]);
  return r.rows[0]!.available_seats;
}

describe("POST /api/events/:id/book", () => {
  it("rejects new direct bookings for a queued sale but preserves prior replay", async () => {
    const admin = await adminAuth();
    const event = await createEvent(admin);
    const customer = await registerToken("queued@example.com");
    const auth = { Authorization: `Bearer ${customer}` };
    const key = randomUUID();
    const original = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set(auth)
      .set("Idempotency-Key", key)
      .send({ tickets: 2 });
    expect(original.status).toBe(201);
    await pool.query(
      `INSERT INTO event_sales(event_id, booking_mode, sale_opens_at, sale_closes_at)
      VALUES ($1, 'QUEUED', now(), now() + interval '1 hour')`,
      [event.id],
    );
    const replay = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set(auth)
      .set("Idempotency-Key", key)
      .send({ tickets: 2 });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(original.body.id);
    const rejected = await request(app).post(`/api/events/${event.id}/book`).set(auth).send({ tickets: 1 });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("WAITING_ROOM_REQUIRED");
    expect(await availableOf(event.id)).toBe(8);
  });
  it("books tickets, snapshots the price, and decrements seats", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth, { ticketPrice: "499.50" });
    const customer = await registerToken("cust@example.com");
    const res = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 3 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      eventId: event.id,
      tickets: 3,
      unitPrice: "499.50",
      totalPrice: "1498.50",
      status: "CONFIRMED",
      cancelledAt: null,
    });
    expect(res.body.event.name).toBe("Monsoon Jazz Night");
    expect(res.body.bookedAt).toBeTruthy();
    expect(await availableOf(event.id)).toBe(7);
  });

  it("rejects invalid ticket counts without changing seats", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth);
    const customer = await registerToken("cust@example.com");
    for (const tickets of [0, -1, 1.5]) {
      const res = await request(app)
        .post(`/api/events/${event.id}/book`)
        .set("Authorization", `Bearer ${customer}`)
        .send({ tickets });
      expect(res.status).toBe(400);
    }
    expect(await availableOf(event.id)).toBe(10);
  });

  it("rejects overselling and sold-out events with 409 and unchanged seats", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth, { availableSeats: 2 });
    const customer = await registerToken("cust@example.com");
    const tooMany = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 3 });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error.code).toBe("INSUFFICIENT_SEATS");
    expect(await availableOf(event.id)).toBe(2);
    const exact = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 2 });
    expect(exact.status).toBe(201);
    const soldOut = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 1 });
    expect(soldOut.status).toBe(409);
    expect(await availableOf(event.id)).toBe(0);
  });

  it("rejects booking a past event and a missing event", async () => {
    const customer = await registerToken("cust@example.com");
    const inserted = await pool.query<{ id: string }>(
      "INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ('BK-PAST','Old','Hall','OTHER',clock_timestamp() - interval '1 minute',10000,10,10) RETURNING id",
    );
    const past = await request(app)
      .post(`/api/events/${inserted.rows[0]!.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 1 });
    expect(past.status).toBe(409);
    expect(await availableOf(inserted.rows[0]!.id)).toBe(10);
    const missing = await request(app)
      .post(`/api/events/${randomUUID()}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 1 });
    expect(missing.status).toBe(404);
    const anon = await request(app).post(`/api/events/${randomUUID()}/book`).send({ tickets: 1 });
    expect(anon.status).toBe(401);
  });

  it("price changes after booking do not alter the snapshot; new bookings use the new price", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth, { ticketPrice: "100.00" });
    const customer = await registerToken("cust@example.com");
    const first = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 2 });
    expect(first.body.unitPrice).toBe("100.00");
    const body = {
      code: event.code,
      name: event.name,
      venue: event.venue,
      category: event.category,
      startsAt: event.startsAt,
      ticketPrice: "250.00",
    };
    expect((await request(app).put(`/api/events/${event.id}`).set(auth).send(body)).status).toBe(200);
    const history = await request(app).get("/api/bookings/me").set("Authorization", `Bearer ${customer}`);
    expect(history.body.items[0].unitPrice).toBe("100.00");
    expect(history.body.items[0].totalPrice).toBe("200.00");
    const second = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 1 });
    expect(second.body.unitPrice).toBe("250.00");
  });

  it("schedule changes and deletion are blocked while confirmed bookings exist", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth);
    const customer = await registerToken("cust@example.com");
    await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${customer}`)
      .send({ tickets: 1 });
    const reschedule = await request(app)
      .put(`/api/events/${event.id}`)
      .set(auth)
      .send({
        code: event.code,
        name: event.name,
        venue: event.venue,
        category: event.category,
        startsAt: future(20),
        ticketPrice: event.ticketPrice,
      });
    expect(reschedule.status).toBe(409);
    const del = await request(app).delete(`/api/events/${event.id}`).set(auth);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe("EVENT_HAS_BOOKINGS");
  });

  it("idempotency: replay returns the same booking once; mismatched reuse conflicts", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth);
    const other = await createEvent(auth);
    const customer = await registerToken("cust@example.com");
    const key = randomUUID();
    const headers = { Authorization: `Bearer ${customer}`, "Idempotency-Key": key };
    const first = await request(app).post(`/api/events/${event.id}/book`).set(headers).send({ tickets: 2 });
    expect(first.status).toBe(201);
    const replay = await request(app).post(`/api/events/${event.id}/book`).set(headers).send({ tickets: 2 });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(await availableOf(event.id)).toBe(8);

    const differentCount = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set(headers)
      .send({ tickets: 3 });
    expect(differentCount.status).toBe(409);
    expect(differentCount.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

    const differentEvent = await request(app)
      .post(`/api/events/${other.id}/book`)
      .set(headers)
      .send({ tickets: 2 });
    expect(differentEvent.status).toBe(409);
    expect(await availableOf(other.id)).toBe(10);
    expect(await availableOf(event.id)).toBe(8);
  });
});

describe("booking history and cancellation", () => {
  it("history shows only the caller's bookings, newest first", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth);
    const a = await registerToken("a@example.com");
    const b = await registerToken("b@example.com");
    await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${a}`)
      .send({ tickets: 1 });
    await new Promise((r) => setTimeout(r, 10));
    await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${a}`)
      .send({ tickets: 2 });
    await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${b}`)
      .send({ tickets: 1 });
    const historyA = await request(app).get("/api/bookings/me").set("Authorization", `Bearer ${a}`);
    expect(historyA.status).toBe(200);
    expect(historyA.body.total).toBe(2);
    expect(historyA.body.items.map((x: { tickets: number }) => x.tickets)).toEqual([2, 1]);
    const historyB = await request(app).get("/api/bookings/me").set("Authorization", `Bearer ${b}`);
    expect(historyB.body.total).toBe(1);
  });

  it("owner cancels before start: seats restored; second cancel conflicts; others get 404", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth, { availableSeats: 5 });
    const owner = await registerToken("owner@example.com");
    const stranger = await registerToken("stranger@example.com");
    const booked = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${owner}`)
      .send({ tickets: 2 });
    expect(await availableOf(event.id)).toBe(3);

    const strangerCancel = await request(app)
      .post(`/api/bookings/${booked.body.id}/cancel`)
      .set("Authorization", `Bearer ${stranger}`);
    expect(strangerCancel.status).toBe(404);

    const cancelled = await request(app)
      .post(`/api/bookings/${booked.body.id}/cancel`)
      .set("Authorization", `Bearer ${owner}`)
      .send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe("CANCELLED");
    expect(cancelled.body.cancelledAt).toBeTruthy();
    expect(await availableOf(event.id)).toBe(5);

    const again = await request(app)
      .post(`/api/bookings/${booked.body.id}/cancel`)
      .set("Authorization", `Bearer ${owner}`)
      .send({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_CANCELLED");
    expect(await availableOf(event.id)).toBe(5);
  });

  it("cancellation after the event starts is rejected and seats stay put", async () => {
    const auth = await adminAuth();
    const event = await createEvent(auth, { availableSeats: 5 });
    const owner = await registerToken("owner@example.com");
    const booked = await request(app)
      .post(`/api/events/${event.id}/book`)
      .set("Authorization", `Bearer ${owner}`)
      .send({ tickets: 2 });
    await pool.query("UPDATE events SET starts_at = clock_timestamp() - interval '1 minute' WHERE id=$1", [
      event.id,
    ]);
    const res = await request(app)
      .post(`/api/bookings/${booked.body.id}/cancel`)
      .set("Authorization", `Bearer ${owner}`)
      .send({});
    expect(res.status).toBe(409);
    expect(await availableOf(event.id)).toBe(3);
  });
});

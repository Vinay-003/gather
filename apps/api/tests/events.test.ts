import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { makeApp, makePool, resetDb } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

let pool: Pool;
let app: ReturnType<typeof makeApp>;

beforeAll(async () => {
  pool = makePool();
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

async function adminToken(): Promise<string> {
  const token = await registerToken("admin@example.com");
  await pool.query("UPDATE users SET role='ADMIN' WHERE email='admin@example.com'");
  return token;
}

function updateBody(overrides: Record<string, unknown> = {}) {
  const body = eventBody(overrides);
  delete (body as Record<string, unknown>).availableSeats;
  return body;
}

function eventBody(overrides: Record<string, unknown> = {}) {
  seq += 1;
  return {
    code: `EVT-${seq}`,
    name: "Monsoon Jazz Night",
    venue: "Riverfront Stage",
    category: "CONCERT",
    startsAt: future(10),
    ticketPrice: "499.00",
    availableSeats: 100,
    ...overrides,
  };
}

it("exposes only the current sale configuration to authenticated existing users", async () => {
  const token = await adminToken();
  const auth = { Authorization: `Bearer ${token}` };
  const created = await request(app).post("/api/events").set(auth).send(eventBody());
  const id = created.body.id;
  expect((await request(app).get(`/api/events/${id}/sale`)).status).toBe(401);
  expect((await request(app).get(`/api/events/${id}/sale`).set(auth)).status).toBe(404);
  const generation = (
    await pool.query(
      `INSERT INTO event_sales(event_id,booking_mode,sale_opens_at,sale_closes_at)
     VALUES($1,'QUEUED',now()+interval '1 hour',now()+interval '2 hours') RETURNING sale_generation`,
      [id],
    )
  ).rows[0].sale_generation;
  const sale = await request(app).get(`/api/events/${id}/sale`).set(auth);
  expect(sale.status).toBe(200);
  expect(sale.body).toMatchObject({ eventId: id, saleGeneration: generation, bookingMode: "QUEUED" });
  await pool.query("UPDATE event_sales SET is_current = false WHERE event_id = $1", [id]);
  expect((await request(app).get(`/api/events/${id}/sale`).set(auth)).status).toBe(404);
  const replacement = await pool.query(
    "INSERT INTO event_sales(event_id) VALUES ($1) RETURNING sale_generation",
    [id],
  );
  const current = await request(app).get(`/api/events/${id}/sale`).set(auth);
  expect(current.body.saleGeneration).toBe(replacement.rows[0].sale_generation);
  await pool.query("UPDATE events SET deleted_at = now() WHERE id = $1", [id]);
  expect((await request(app).get(`/api/events/${id}/sale`).set(auth)).status).toBe(404);
  await pool.query("DELETE FROM users WHERE email='admin@example.com'");
  expect((await request(app).get(`/api/events/${id}/sale`).set(auth)).status).toBe(401);
});

describe("POST /api/events", () => {
  it("allows only an admin to pause a sale for a generation transition", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app).post("/api/events").set(auth).send(eventBody());
    const eventId = created.body.id as string;
    const generation = (
      await pool.query(
        "INSERT INTO event_sales(event_id,booking_mode,sale_status,sale_opens_at,sale_closes_at) VALUES($1,'QUEUED','SALE_OPEN',now(),now()+interval '1 hour') RETURNING sale_generation",
        [eventId],
      )
    ).rows[0].sale_generation as string;
    const transitionId = randomUUID();
    const denied = await request(app)
      .post(`/api/admin/events/${eventId}/sale-transition`)
      .set({ Authorization: `Bearer ${await registerToken("transition-customer@example.com")}` })
      .send({ saleGeneration: generation, transitionId });
    expect(denied.status).toBe(403);
    const accepted = await request(app)
      .post(`/api/admin/events/${eventId}/sale-transition`)
      .set(auth)
      .send({ saleGeneration: generation, transitionId });
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({ eventId, saleGeneration: generation, transitionId });
    expect(
      (await pool.query("SELECT sale_status FROM event_sales WHERE event_id=$1", [eventId])).rows[0]
        .sale_status,
    ).toBe("PAUSED");
  });
  it("rejects a price one paise above the limit and accepts the exact maximum", async () => {
    const auth = { Authorization: `Bearer ${await adminToken()}` };
    const event = eventBody({ ticketPrice: "1000000.01" });
    const rejected = await request(app).post("/api/events").set(auth).send(event);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe("VALIDATION_ERROR");

    const accepted = await request(app)
      .post("/api/events")
      .set(auth)
      .send({ ...event, ticketPrice: "1000000.00" });
    expect(accepted.status).toBe(201);
    expect(accepted.body.ticketPrice).toBe("1000000.00");
  });

  it("rejects zero initial seats without creating an event, then accepts one seat", async () => {
    const token = await adminToken();
    const event = eventBody({ availableSeats: 0 });
    const auth = { Authorization: `Bearer ${token}` };

    const rejected = await request(app).post("/api/events").set(auth).send(event);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe("VALIDATION_ERROR");

    const accepted = await request(app)
      .post("/api/events")
      .set(auth)
      .send({ ...event, availableSeats: 1 });
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({ capacity: 1, availableSeats: 1 });
  });

  it("admin creates an event; capacity equals availableSeats; code is uppercased", async () => {
    const token = await adminToken();
    const res = await request(app)
      .post("/api/events")
      .set("Authorization", `Bearer ${token}`)
      .send(eventBody({ code: "evt-1" }));
    expect(res.status).toBe(201);
    expect(res.body.code).toBe("EVT-1");
    expect(res.body.capacity).toBe(100);
    expect(res.body.availableSeats).toBe(100);
    expect(res.body.ticketPrice).toBe("499.00");
  });

  it("customers are forbidden and anonymous callers unauthorized", async () => {
    const customer = await registerToken("cust@example.com");
    const forbidden = await request(app)
      .post("/api/events")
      .set("Authorization", `Bearer ${customer}`)
      .send(eventBody());
    expect(forbidden.status).toBe(403);
    const anon = await request(app).post("/api/events").send(eventBody());
    expect(anon.status).toBe(401);
  });

  it("rejects duplicate codes, including concurrent creates", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    expect(
      (
        await request(app)
          .post("/api/events")
          .set(auth)
          .send(eventBody({ code: "DUP-1" }))
      ).status,
    ).toBe(201);
    const dup = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "dup-1" }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("EVENT_CODE_EXISTS");

    const results = await Promise.all([
      request(app)
        .post("/api/events")
        .set(auth)
        .send(eventBody({ code: "RACE-1" })),
      request(app)
        .post("/api/events")
        .set(auth)
        .send(eventBody({ code: "RACE-1" })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("rejects past events, bad prices, and unknown fields", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const past = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ startsAt: new Date(Date.now() - 1000).toISOString() }));
    expect(past.status).toBe(400);
    const badPrice = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ ticketPrice: "10.999" }));
    expect(badPrice.status).toBe(400);
    const unknown = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ capacity: 5 }));
    expect(unknown.status).toBe(400);
  });
});

describe("GET /api/events and search", () => {
  async function seedEvents() {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    await request(app)
      .post("/api/events")
      .set(auth)
      .send(
        eventBody({
          code: "JAZZ-1",
          name: "Monsoon Jazz Night",
          venue: "Riverfront Stage",
          startsAt: future(5),
          ticketPrice: "499.00",
        }),
      );
    await request(app)
      .post("/api/events")
      .set(auth)
      .send(
        eventBody({
          code: "CONF-1",
          name: "100% Live Dev Summit",
          venue: "Tech Park Hall",
          category: "CONFERENCE",
          startsAt: future(9),
          ticketPrice: "1499.50",
        }),
      );
    await request(app)
      .post("/api/events")
      .set(auth)
      .send(
        eventBody({
          code: "GAME-1",
          name: "City Derby",
          venue: "Grand Arena",
          category: "SPORTS",
          startsAt: future(20),
          ticketPrice: "200.00",
        }),
      );
    await pool.query(
      "INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ('PAST-1','Old Show','Old Venue','OTHER',$1,10000,10,10)",
      [new Date(Date.now() - 86_400_000)],
    );
    return auth;
  }

  it("lists upcoming events only, in stable order, paginated", async () => {
    const auth = await seedEvents();
    const page1 = await request(app).get("/api/events?page=1&pageSize=2").set(auth);
    expect(page1.status).toBe(200);
    expect(page1.body.total).toBe(3);
    expect(page1.body.items.map((e: { code: string }) => e.code)).toEqual(["JAZZ-1", "CONF-1"]);
    const page2 = await request(app).get("/api/events?page=2&pageSize=2").set(auth);
    expect(page2.body.items.map((e: { code: string }) => e.code)).toEqual(["GAME-1"]);
  });

  it("search filters combine with AND; q matches name or venue, LIKE wildcards are literal", async () => {
    const auth = await seedEvents();
    const byQ = await request(app).get("/api/events/search?q=riverfront").set(auth);
    expect(byQ.body.items.map((e: { code: string }) => e.code)).toEqual(["JAZZ-1"]);
    const literal = await request(app).get("/api/events/search?q=%25").set(auth); // q = "%"
    expect(literal.body.items.map((e: { code: string }) => e.code)).toEqual(["CONF-1"]);
    const combo = await request(app)
      .get("/api/events/search?category=SPORTS&minPrice=150.00&maxPrice=250.00")
      .set(auth);
    expect(combo.body.items.map((e: { code: string }) => e.code)).toEqual(["GAME-1"]);
    const none = await request(app).get("/api/events/search?category=SPORTS&minPrice=300.00").set(auth);
    expect(none.body.items).toEqual([]);
    expect(none.body.total).toBe(0);
  });

  it("rejects inverted filter bounds and bad pagination input", async () => {
    const auth = await seedEvents();
    const invertedDates = await request(app)
      .get(`/api/events/search?from=${future(10)}&to=${future(5)}`)
      .set(auth);
    expect(invertedDates.status).toBe(400);
    const invertedPrice = await request(app)
      .get("/api/events/search?minPrice=500.00&maxPrice=100.00")
      .set(auth);
    expect(invertedPrice.status).toBe(400);
    const badPage = await request(app).get("/api/events?pageSize=999").set(auth);
    expect(badPage.status).toBe(400);
  });

  it("includes the start instant and excludes the end instant when name and venue filters also match", async () => {
    const auth = { Authorization: `Bearer ${await adminToken()}` };
    const startsAt = future(5);
    const endsAt = future(6);
    for (const overrides of [
      { code: "START", name: "New Year Concert", venue: "Main Hall", startsAt, ticketPrice: "0" },
      { code: "END", name: "New Year Concert", venue: "Main Hall", startsAt: endsAt, ticketPrice: "0" },
      { code: "OTHER-VENUE", name: "New Year Concert", venue: "Other Hall", startsAt, ticketPrice: "0" },
      { code: "OTHER-NAME", name: "Winter Show", venue: "Main Hall", startsAt, ticketPrice: "0" },
      { code: "PAID", name: "New Year Concert", venue: "Main Hall", startsAt, ticketPrice: "0.01" },
    ]) {
      expect((await request(app).post("/api/events").set(auth).send(eventBody(overrides))).status).toBe(201);
    }
    const result = await request(app)
      .get("/api/events/search")
      .query({ name: "concert", venue: "main", from: startsAt, to: endsAt, maxPrice: "0" })
      .set(auth);
    expect(result.status).toBe(200);
    expect(result.body.total).toBe(1);
    expect(result.body.items).toEqual([expect.objectContaining({ code: "START", ticketPrice: "0.00" })]);
  });

  it("gets one event by id; invalid UUID is 400; missing is 404", async () => {
    const auth = await seedEvents();
    const list = await request(app).get("/api/events").set(auth);
    const id = list.body.items[0].id;
    const one = await request(app).get(`/api/events/${id}`).set(auth);
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(id);
    expect((await request(app).get("/api/events/not-a-uuid").set(auth)).status).toBe(400);
    expect(
      (await request(app).get("/api/events/00000000-0000-0000-0000-000000000000").set(auth)).status,
    ).toBe(404);
  });
});

describe("admin update / add-seats / delete", () => {
  it("rejects an update above the price limit without changing the stored price", async () => {
    const auth = { Authorization: `Bearer ${await adminToken()}` };
    const event = eventBody({ ticketPrice: "1000000.00" });
    const created = await request(app).post("/api/events").set(auth).send(event);
    expect(created.status).toBe(201);

    const path = `/api/events/${created.body.id}`;
    const rejected = await request(app)
      .put(path)
      .set(auth)
      .send(updateBody({ code: event.code, ticketPrice: "1000000.01" }));
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe("VALIDATION_ERROR");
    const stored = await request(app).get(path).set(auth);
    expect(stored.body.ticketPrice).toBe("1000000.00");
  });

  it("admin updates an event; code collisions are 409; customers cannot update", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const a = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "UPD-A" }));
    const b = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "UPD-B" }));
    const updated = await request(app)
      .put(`/api/events/${b.body.id}`)
      .set(auth)
      .send(updateBody({ code: "UPD-B", name: "Renamed Gala", ticketPrice: "750.00" }));
    expect(updated.status).toBe(200);
    expect(updated.body.name).toBe("Renamed Gala");
    expect(updated.body.ticketPrice).toBe("750.00");
    expect(updated.body.capacity).toBe(100);
    const clash = await request(app)
      .put(`/api/events/${b.body.id}`)
      .set(auth)
      .send(updateBody({ code: "UPD-A" }));
    expect(clash.status).toBe(409);
    void a;
    const customer = await registerToken("cust2@example.com");
    const forbidden = await request(app)
      .put(`/api/events/${b.body.id}`)
      .set("Authorization", `Bearer ${customer}`)
      .send(eventBody());
    expect(forbidden.status).toBe(403);
  });

  it("add-seats grows capacity and available together; validates input", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ availableSeats: 10 }));
    const res = await request(app)
      .post(`/api/events/${created.body.id}/add-seats`)
      .set(auth)
      .send({ seats: 40 });
    expect(res.status).toBe(200);
    expect(res.body.capacity).toBe(50);
    expect(res.body.availableSeats).toBe(50);
    expect(
      (await request(app).post(`/api/events/${created.body.id}/add-seats`).set(auth).send({ seats: 0 }))
        .status,
    ).toBe(400);
  });

  it("accepts the maximum capacity and rejects an increase without changing inventory", async () => {
    const auth = { Authorization: `Bearer ${await adminToken()}` };
    const created = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ availableSeats: 999_999 }));
    expect(created.status).toBe(201);
    const url = `/api/events/${created.body.id}`;
    const maximum = await request(app).post(`${url}/add-seats`).set(auth).send({ seats: 1 });
    expect(maximum.status).toBe(200);
    expect(maximum.body).toMatchObject({ capacity: 1_000_000, availableSeats: 1_000_000 });
    const rejected = await request(app).post(`${url}/add-seats`).set(auth).send({ seats: 1 });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.message).toMatch(/capacity.*maximum/i);
    const current = await request(app).get(url).set(auth);
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({ capacity: 1_000_000, availableSeats: 1_000_000 });
  });

  it("delete soft-deletes: 204, then 404s, excluded from lists, code not reusable", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "DEL-1" }));
    const del = await request(app).delete(`/api/events/${created.body.id}`).set(auth);
    expect(del.status).toBe(204);
    expect((await request(app).get(`/api/events/${created.body.id}`).set(auth)).status).toBe(404);
    const reuse = await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "DEL-1" }));
    expect(reuse.status).toBe(409);
  });

  it("admin list includes past events but excludes deleted ones; customers forbidden", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    await request(app)
      .post("/api/events")
      .set(auth)
      .send(eventBody({ code: "ADM-FUT" }));
    await pool.query(
      "INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ('ADM-PAST','Old','Hall','OTHER',$1,10000,10,10)",
      [new Date(Date.now() - 86_400_000)],
    );
    const res = await request(app).get("/api/admin/events").set(auth);
    expect(res.status).toBe(200);
    expect(res.body.items.map((e: { code: string }) => e.code).sort()).toEqual(["ADM-FUT", "ADM-PAST"]);
    const customer = await registerToken("cust3@example.com");
    expect(
      (await request(app).get("/api/admin/events").set("Authorization", `Bearer ${customer}`)).status,
    ).toBe(403);
  });

  it("past events cannot be updated or gain seats (direct DB fixtures)", async () => {
    const token = await adminToken();
    const auth = { Authorization: `Bearer ${token}` };
    const inserted = await pool.query<{ id: string }>(
      "INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES ('PAST-UPD','Old','Hall','OTHER',$1,10000,10,10) RETURNING id",
      [new Date(Date.now() - 3_600_000)],
    );
    const id = inserted.rows[0]!.id;
    const upd = await request(app)
      .put(`/api/events/${id}`)
      .set(auth)
      .send(updateBody({ code: "PAST-UPD" }));
    expect(upd.status).toBe(400);
    const seats = await request(app).post(`/api/events/${id}/add-seats`).set(auth).send({ seats: 5 });
    expect(seats.status).toBe(400);
  });
});

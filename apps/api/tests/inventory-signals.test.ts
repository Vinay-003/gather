import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import request from "supertest";
import { makeApp, makePool, resetDb } from "./helpers.js";

const pool = makePool();
const app = makeApp(pool);
beforeEach(async () => resetDb(pool));
afterAll(async () => pool.end());

it("publishes ordered inventory changes atomically when seats are added or a booking is cancelled", async () => {
  const registration = await request(app).post("/api/auth/register").send({
    displayName: "Admin",
    email: "inventory-admin@example.test",
    password: "secure-password-123",
  });
  const auth = { Authorization: `Bearer ${registration.body.accessToken}` };
  await pool.query("UPDATE users SET role='ADMIN' WHERE email='inventory-admin@example.test'");
  const event = await request(app)
    .post("/api/events")
    .set(auth)
    .send({
      code: "SIGNAL",
      name: "Signal test",
      venue: "Hall",
      category: "CONCERT",
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      ticketPrice: "10.00",
      availableSeats: 2,
    });
  const booked = await request(app).post(`/api/events/${event.body.id}/book`).set(auth).send({ tickets: 1 });
  expect(booked.status).toBe(201);
  const generation = randomUUID();
  await pool.query(
    `INSERT INTO event_sales(event_id,sale_generation,booking_mode,sale_status,sale_opens_at,sale_closes_at)
    VALUES($1,$2,'QUEUED','SOLD_OUT',now()-interval '1 hour',now()+interval '1 hour')`,
    [event.body.id, generation],
  );
  expect(
    (await request(app).post(`/api/events/${event.body.id}/add-seats`).set(auth).send({ seats: 2 })).status,
  ).toBe(200);
  expect((await request(app).post(`/api/bookings/${booked.body.id}/cancel`).set(auth)).status).toBe(200);
  const messages = await pool.query(
    "SELECT payload FROM booking_outbox WHERE event_id=$1 ORDER BY created_at,id",
    [event.body.id],
  );
  expect(messages.rows.map((row) => row.payload)).toMatchObject([
    {
      type: "INVENTORY_CHANGED",
      eventId: event.body.id,
      saleGeneration: generation,
      version: 1,
      availableSeats: 3,
    },
    {
      type: "INVENTORY_CHANGED",
      eventId: event.body.id,
      saleGeneration: generation,
      version: 2,
      availableSeats: 4,
    },
  ]);
  expect(
    (await pool.query("SELECT sale_status FROM event_sales WHERE event_id=$1", [event.body.id])).rows[0]
      .sale_status,
  ).toBe("SALE_OPEN");
});

it("rolls back seat changes if their queued inventory signal cannot be written", async () => {
  const registration = await request(app).post("/api/auth/register").send({
    displayName: "Admin",
    email: "rollback-admin@example.test",
    password: "secure-password-123",
  });
  const auth = { Authorization: `Bearer ${registration.body.accessToken}` };
  await pool.query("UPDATE users SET role='ADMIN' WHERE email='rollback-admin@example.test'");
  const event = await request(app)
    .post("/api/events")
    .set(auth)
    .send({
      code: "SIGNALFAIL",
      name: "Signal test",
      venue: "Hall",
      category: "CONCERT",
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      ticketPrice: "10.00",
      availableSeats: 2,
    });
  await pool.query(
    `INSERT INTO event_sales(event_id,booking_mode,sale_status,sale_opens_at,sale_closes_at)
    VALUES($1,'QUEUED','SALE_OPEN',now()-interval '1 hour',now()+interval '1 hour')`,
    [event.body.id],
  );
  await pool.query(`CREATE FUNCTION fail_inventory_signal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.event_type='INVENTORY_CHANGED' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`);
  await pool.query(
    "CREATE TRIGGER fail_inventory_signal BEFORE INSERT ON booking_outbox FOR EACH ROW EXECUTE FUNCTION fail_inventory_signal()",
  );
  try {
    expect(
      (await request(app).post(`/api/events/${event.body.id}/add-seats`).set(auth).send({ seats: 2 })).status,
    ).toBe(500);
    expect(
      (await pool.query("SELECT capacity,available_seats FROM events WHERE id=$1", [event.body.id])).rows[0],
    ).toEqual({ capacity: 2, available_seats: 2 });
    expect(
      (await pool.query("SELECT inventory_version FROM event_sales WHERE event_id=$1", [event.body.id]))
        .rows[0].inventory_version,
    ).toBe("0");
  } finally {
    await pool.query("DROP TRIGGER fail_inventory_signal ON booking_outbox");
    await pool.query("DROP FUNCTION fail_inventory_signal()");
  }
});

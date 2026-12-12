import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { makeApp, makePool, resetDb, TEST_JWT_SECRET } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";
import { BookingsRepository } from "../src/modules/bookings/repository.js";
import { EventsRepository } from "../src/modules/events/repository.js";
import { withTransaction, type PoolClient } from "../src/infrastructure/db/pool.js";

const SECRET = TEST_JWT_SECRET;
const DUMMY_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$RohZvMR3tKlsk1siSlB6cA$uOPjg0edIs6eZo+NSUcuKURk/RRE1b8mncS8ztsIO3c";

let pool: Pool;
let poolB: Pool;
let appA: ReturnType<typeof makeApp>;
let appB: ReturnType<typeof makeApp>;

beforeAll(async () => {
  // Spec: pool max 5 per instance initially (two app instances here).
  pool = makePool(5);
  poolB = makePool(5);
});
afterAll(async () => {
  await pool.end();
  await poolB.end();
});
beforeEach(async () => {
  await resetDb(pool);
  appA = makeApp(pool);
  appB = makeApp(poolB);
});

function tokenFor(userId: string): string {
  return jwt.sign({ role: "CUSTOMER" }, SECRET, {
    algorithm: "HS256",
    issuer: "gather",
    audience: "gather-web",
    subject: userId,
    expiresIn: 1800,
  });
}

async function waitUntilEventStarts(client: PoolClient, eventId: string) {
  await client.query(
    "SELECT pg_sleep(GREATEST(0, extract(epoch FROM starts_at - clock_timestamp())) + 0.01) FROM events WHERE id = $1",
    [eventId],
  );
}

async function makeUser(email: string): Promise<string> {
  const r = await pool.query<{ id: string }>(
    "INSERT INTO users (email, display_name, password_hash) VALUES ($1,'Race User',$2) RETURNING id",
    [email, DUMMY_HASH],
  );
  return r.rows[0]!.id;
}

async function makeAdmin(): Promise<string> {
  const r = await pool.query<{ id: string }>(
    "INSERT INTO users (email, display_name, password_hash, role) VALUES ('race-admin@example.com','Admin',$1,'ADMIN') RETURNING id",
    [DUMMY_HASH],
  );
  return r.rows[0]!.id;
}

async function makeEvent(
  overrides: { availableSeats?: number; pricePaise?: number; startsAt?: Date } = {},
): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats)
     VALUES ($1,'Race Event','Arena','CONCERT',$2,$3,$4,$4) RETURNING id`,
    [
      `RACE-${randomUUID().slice(0, 8)}`,
      overrides.startsAt ?? new Date(Date.now() + 86_400_000),
      overrides.pricePaise ?? 10000,
      overrides.availableSeats ?? 10,
    ],
  );
  return r.rows[0]!.id;
}

async function invariant(
  eventId: string,
): Promise<{ available: number; capacity: number; confirmed: number }> {
  const e = await pool.query<{ available_seats: number; capacity: number }>(
    "SELECT available_seats, capacity FROM events WHERE id=$1",
    [eventId],
  );
  const b = await pool.query<{ confirmed: string }>(
    "SELECT COALESCE(sum(tickets),0)::text AS confirmed FROM bookings WHERE event_id=$1 AND status='CONFIRMED'",
    [eventId],
  );
  return {
    available: e.rows[0]!.available_seats,
    capacity: e.rows[0]!.capacity,
    confirmed: Number(b.rows[0]!.confirmed),
  };
}

const bookOnce = (
  app: ReturnType<typeof makeApp>,
  userId: string,
  eventId: string,
  tickets = 1,
  key?: string,
) => {
  let req = request(app)
    .post(`/api/events/${eventId}/book`)
    .set("Authorization", `Bearer ${tokenFor(userId)}`);
  if (key) req = req.set("Idempotency-Key", key);
  return req.send({ tickets });
};

/** Client-style bounded retry on 503 (lock-wait timeout). The spec's
 *  contract: 503 + Retry-After, client refreshes and retries explicitly;
 *  with an idempotency key the retry is safe. */
const book = async (
  app: ReturnType<typeof makeApp>,
  userId: string,
  eventId: string,
  tickets = 1,
  key?: string,
  retries = 0,
) => {
  let res = await bookOnce(app, userId, eventId, tickets, key);
  for (let attempt = 0; res.status === 503 && attempt < retries; attempt++) {
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    res = await bookOnce(app, userId, eventId, tickets, key);
  }
  return res;
};

describe("concurrency (real PostgreSQL, independent connections)", () => {
  it("20 buyers race for 10 seats: exactly 10 succeed, invariant holds", async () => {
    const eventId = await makeEvent({ availableSeats: 10 });
    const users = await Promise.all(Array.from({ length: 20 }, (_, i) => makeUser(`racer${i}@example.com`)));
    const results = await Promise.all(
      users.map((u, i) => book(i % 2 ? appB : appA, u, eventId, 1, undefined, 6)),
    );
    const ok = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    const distribution = results.reduce<Record<number, number>>(
      (m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }),
      {},
    );
    expect(distribution, JSON.stringify(distribution)).toEqual({ 201: 10, 409: 10 });
    expect(ok).toHaveLength(10);
    expect(conflicts).toHaveLength(10);
    const inv = await invariant(eventId);
    expect(inv.available + inv.confirmed).toBe(inv.capacity);
    expect(inv.available).toBe(0);
  });

  it("two buyers race for the last seat: exactly one succeeds", async () => {
    const eventId = await makeEvent({ availableSeats: 1 });
    const [u1, u2] = await Promise.all([makeUser("last1@example.com"), makeUser("last2@example.com")]);
    const results = await Promise.all([book(appA, u1, eventId), book(appB, u2, eventId)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await invariant(eventId)).available).toBe(0);
  });

  it("two concurrent cancels of one booking: one succeeds, seats restored exactly once", async () => {
    const eventId = await makeEvent({ availableSeats: 5 });
    const user = await makeUser("canceller@example.com");
    const booked = await book(appA, user, eventId, 2);
    expect(booked.status).toBe(201);
    const cancel = (app: ReturnType<typeof makeApp>) =>
      request(app)
        .post(`/api/bookings/${booked.body.id}/cancel`)
        .set("Authorization", `Bearer ${tokenFor(user)}`)
        .send({});
    const results = await Promise.all([cancel(appA), cancel(appB)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const inv = await invariant(eventId);
    expect(inv.confirmed).toBe(0);
    expect(inv.available).toBe(5);
  });

  it("same idempotency key fired 10x in parallel: one booking, one decrement, one id", async () => {
    const eventId = await makeEvent({ availableSeats: 5 });
    const user = await makeUser("idem@example.com");
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => book(i % 2 ? appB : appA, user, eventId, 2, key)),
    );
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    const inv = await invariant(eventId);
    expect(inv.confirmed).toBe(2);
    expect(inv.available).toBe(3);
  });

  it("concurrent add-seats + bookings + cancel preserve the invariant", async () => {
    const eventId = await makeEvent({ availableSeats: 4 });
    const adminId = await makeAdmin();
    const users = await Promise.all(Array.from({ length: 6 }, (_, i) => makeUser(`mix${i}@example.com`)));
    const initial = await book(appA, users[0]!, eventId, 1);
    expect(initial.status).toBe(201);
    const ops = await Promise.all([
      request(appA)
        .post(`/api/events/${eventId}/add-seats`)
        .set("Authorization", `Bearer ${tokenFor(adminId)}`)
        .send({ seats: 10 }),
      ...users.slice(1).map((u) => book(appB, u, eventId, 1)),
      request(appB)
        .post(`/api/bookings/${initial.body.id}/cancel`)
        .set("Authorization", `Bearer ${tokenFor(users[0]!)}`)
        .send({}),
    ]);
    expect(ops[0]!.status).toBe(200);
    const inv = await invariant(eventId);
    expect(inv.available + inv.confirmed).toBe(inv.capacity);
    expect(inv.available).toBeGreaterThanOrEqual(0);
  });

  it("price update racing a booking yields a coherent snapshot (total = unit x tickets)", async () => {
    const eventId = await makeEvent({ availableSeats: 10, pricePaise: 10000 });
    const adminId = await makeAdmin();
    const user = await makeUser("snap@example.com");
    const ev = await pool.query<{
      code: string;
      name: string;
      venue: string;
      category: string;
      starts_at: Date;
    }>("SELECT code,name,venue,category,starts_at FROM events WHERE id=$1", [eventId]);
    const e = ev.rows[0]!;
    const [booked, updated] = await Promise.all([
      book(appA, user, eventId, 3),
      request(appB)
        .put(`/api/events/${eventId}`)
        .set("Authorization", `Bearer ${tokenFor(adminId)}`)
        .send({
          code: e.code,
          name: e.name,
          venue: e.venue,
          category: e.category,
          startsAt: e.starts_at.toISOString(),
          ticketPrice: "250.00",
        }),
    ]);
    expect(updated.status).toBe(200);
    expect(booked.status).toBe(201);
    expect(["100.00", "250.00"]).toContain(booked.body.unitPrice);
    const expectedTotal = booked.body.unitPrice === "100.00" ? "300.00" : "750.00";
    expect(booked.body.totalPrice).toBe(expectedTotal);
  });

  it("delete racing a booking: never both deleted and confirmed-booked", async () => {
    const eventId = await makeEvent({ availableSeats: 5 });
    const adminId = await makeAdmin();
    const user = await makeUser("delrace@example.com");
    const [booked, deleted] = await Promise.all([
      book(appA, user, eventId),
      request(appB)
        .delete(`/api/events/${eventId}`)
        .set("Authorization", `Bearer ${tokenFor(adminId)}`),
    ]);
    const row = await pool.query<{ deleted_at: Date | null }>("SELECT deleted_at FROM events WHERE id=$1", [
      eventId,
    ]);
    const inv = await invariant(eventId);
    if (row.rows[0]!.deleted_at) {
      expect(deleted.status).toBe(204);
      expect(booked.status).not.toBe(201);
      expect(inv.confirmed).toBe(0);
    } else {
      expect(deleted.status).toBe(409);
      expect(booked.status).toBe(201);
    }
  });

  it("rollback: failure after the seat decrement leaves seats and bookings unchanged", async () => {
    const eventId = await makeEvent({ availableSeats: 5 });
    const user = await makeUser("rollback@example.com");
    const key = randomUUID();
    const original = BookingsRepository.prototype.insert;
    BookingsRepository.prototype.insert = async () => {
      throw new Error("injected failure after decrement");
    };
    try {
      const res = await book(appA, user, eventId, 1, key);
      expect(res.status).toBe(500);
    } finally {
      BookingsRepository.prototype.insert = original;
    }
    const inv = await invariant(eventId);
    expect(inv.available).toBe(5);
    expect(inv.confirmed).toBe(0);
    const retry = await book(appB, user, eventId, 1, key);
    expect(retry.status).toBe(201);
    expect(await invariant(eventId)).toEqual({ available: 4, capacity: 5, confirmed: 1 });
  });

  it("booking blocked on the event lock past start time rejects after release (DB clock)", async () => {
    // Anchor to the DATABASE clock (the authority for the cutoff), not the
    // local JS clock — the two can differ by a second across machines.
    const dbClock = await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    const startsAt = new Date(dbClock.rows[0]!.now.getTime() + 1_800);
    const eventId = await makeEvent({ availableSeats: 5, startsAt });
    const user = await makeUser("slowlock@example.com");
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [eventId]);
    const bookingPromise = book(appA, user, eventId);
    await new Promise((r) => setTimeout(r, 2_600));
    await client.query("COMMIT");
    client.release();
    const res = await bookingPromise;
    expect(res.status).toBe(409);
    expect((await invariant(eventId)).available).toBe(5);
  }, 30_000);

  it("reports the event cutoff when the guarded decrement rejects an otherwise valid booking", async () => {
    const user = await makeUser("decrement-cutoff@example.com");
    const { rows } = await pool.query<{ starts_at: Date }>(
      "SELECT clock_timestamp() + interval '2 seconds' AS starts_at",
    );
    const eventId = await makeEvent({ availableSeats: 5, startsAt: rows[0]!.starts_at });
    const decrement = EventsRepository.prototype.decrementIfAvailable;
    const pause = vi
      .spyOn(EventsRepository.prototype, "decrementIfAvailable")
      .mockImplementationOnce(async function (this: EventsRepository, client, id, tickets) {
        await waitUntilEventStarts(client, id);
        return decrement.call(this, client, id, tickets);
      });
    try {
      const response = await book(appA, user, eventId);
      expect(pause).toHaveBeenCalledOnce();
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe("EVENT_ALREADY_STARTED");
      expect(await invariant(eventId)).toEqual({ available: 5, capacity: 5, confirmed: 0 });
    } finally {
      pause.mockRestore();
    }
  });

  it("rejects cancellation when the event starts after validation but before the status write", async () => {
    const user = await makeUser("cancel-write-cutoff@example.com");
    const eventId = await makeEvent({ availableSeats: 5 });
    const booking = await book(appA, user, eventId, 2);
    expect(booking.status).toBe(201);
    await pool.query("UPDATE events SET starts_at = clock_timestamp() + interval '2 seconds' WHERE id = $1", [
      eventId,
    ]);

    const cancel = BookingsRepository.prototype.markCancelled;
    const pause = vi
      .spyOn(BookingsRepository.prototype, "markCancelled")
      .mockImplementationOnce(async function (this: BookingsRepository, ...args) {
        await waitUntilEventStarts(args[0], eventId);
        return cancel.apply(this, args);
      });
    try {
      const response = await request(appB)
        .post(`/api/bookings/${booking.body.id}/cancel`)
        .set("Authorization", `Bearer ${tokenFor(user)}`)
        .send({});
      expect(pause).toHaveBeenCalledOnce();
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe("EVENT_ALREADY_STARTED");
      expect(await invariant(eventId)).toEqual({ available: 3, capacity: 5, confirmed: 2 });
    } finally {
      pause.mockRestore();
    }
  });

  it("discards a client after a failed rollback and preserves the original error", async () => {
    const singleClientPool = makePool(1);
    const initialError = new Error("application operation failed");
    let oldPid: number | undefined;
    try {
      await expect(
        withTransaction(singleClientPool, async (client) => {
          const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          oldPid = rows[0]!.pid;
          vi.spyOn(client, "query").mockImplementationOnce(() => {
            throw new Error("injected rollback failure");
          });
          throw initialError;
        }),
      ).rejects.toBe(initialError);
      const next = await singleClientPool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      expect(next.rows[0]!.pid).not.toBe(oldPid);
    } finally {
      await singleClientPool.end();
    }
  });

  it("rolls back the losing decrement when both events reach the per-user key insert", async () => {
    const user = await makeUser("cross-event-collision@example.com");
    const events = [await makeEvent({ availableSeats: 5 }), await makeEvent({ availableSeats: 5 })] as const;
    const key = randomUUID();
    const insert = BookingsRepository.prototype.insert;
    let arrive = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const injected = vi.spyOn(BookingsRepository.prototype, "insert").mockImplementation(async function (
      this: BookingsRepository,
      ...args
    ) {
      if (++arrive === 2) release();
      await Promise.race([
        barrier,
        wait(2_000, undefined, { ref: false }).then(() => {
          throw new Error("Both inserts did not arrive");
        }),
      ]);
      return insert.apply(this, args);
    });
    try {
      const responses = await Promise.all([
        book(appA, user, events[0], 2, key),
        book(appB, user, events[1], 2, key),
      ]);
      expect(injected).toHaveBeenCalledTimes(2);
      expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
      const loser = responses.findIndex(({ status }) => status === 409);
      expect(responses[loser]?.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await invariant(events[loser]!)).toEqual({ available: 5, capacity: 5, confirmed: 0 });
      expect(await invariant(events[1 - loser]!)).toEqual({ available: 3, capacity: 5, confirmed: 2 });
    } finally {
      injected.mockRestore();
    }
  });

  it("rejects event creation if its proposed start passes before insertion", async () => {
    const admin = await makeAdmin();
    const { rows } = await pool.query<{ starts_at: Date }>(
      "SELECT clock_timestamp() + interval '2 seconds' AS starts_at",
    );
    const create = EventsRepository.prototype.create;
    const pause = vi.spyOn(EventsRepository.prototype, "create").mockImplementationOnce(async function (
      this: EventsRepository,
      executor,
      input,
    ) {
      await executor.query(
        "SELECT pg_sleep(GREATEST(0, extract(epoch FROM ($1::timestamptz - clock_timestamp()))) + 0.01)",
        [input.startsAt],
      );
      return create.call(this, executor, input);
    });
    try {
      const response = await request(appA)
        .post("/api/events")
        .set("Authorization", `Bearer ${tokenFor(admin)}`)
        .send({
          code: "CREATE-CUTOFF",
          name: "Late create",
          venue: "Arena",
          category: "CONCERT",
          startsAt: rows[0]!.starts_at.toISOString(),
          ticketPrice: "20.00",
          availableSeats: 2,
        });
      expect(pause).toHaveBeenCalledOnce();
      expect(response.status).toBe(400);
      expect((await pool.query("SELECT id FROM events WHERE code='CREATE-CUTOFF'")).rowCount).toBe(0);
    } finally {
      pause.mockRestore();
    }
  });

  it("rejects adding seats when the event starts before the inventory write", async () => {
    const admin = await makeAdmin();
    const { rows } = await pool.query<{ starts_at: Date }>(
      "SELECT clock_timestamp() + interval '2 seconds' AS starts_at",
    );
    const eventId = await makeEvent({ availableSeats: 5, startsAt: rows[0]!.starts_at });
    const add = EventsRepository.prototype.addSeats;
    const pause = vi.spyOn(EventsRepository.prototype, "addSeats").mockImplementationOnce(async function (
      this: EventsRepository,
      client,
      id,
      seats,
    ) {
      await waitUntilEventStarts(client, id);
      return add.call(this, client, id, seats);
    });
    try {
      const response = await request(appA)
        .post(`/api/events/${eventId}/add-seats`)
        .set("Authorization", `Bearer ${tokenFor(admin)}`)
        .send({ seats: 2 });
      expect(pause).toHaveBeenCalledOnce();
      expect(response.status).toBe(400);
      expect(await invariant(eventId)).toEqual({ available: 5, capacity: 5, confirmed: 0 });
    } finally {
      pause.mockRestore();
    }
  });

  it("rejects metadata updates when the existing event starts before the write", async () => {
    const admin = await makeAdmin();
    const { rows } = await pool.query<{ starts_at: Date }>(
      "SELECT clock_timestamp() + interval '2 seconds' AS starts_at",
    );
    const eventId = await makeEvent({ startsAt: rows[0]!.starts_at });
    const update = EventsRepository.prototype.update;
    const pause = vi.spyOn(EventsRepository.prototype, "update").mockImplementationOnce(async function (
      this: EventsRepository,
      client,
      id,
      input,
    ) {
      await waitUntilEventStarts(client, id);
      return update.call(this, client, id, input);
    });
    try {
      const response = await request(appA)
        .put(`/api/events/${eventId}`)
        .set("Authorization", `Bearer ${tokenFor(admin)}`)
        .send({
          code: "EDIT-CUTOFF",
          name: "Late edit",
          venue: "Arena",
          category: "CONCERT",
          startsAt: rows[0]!.starts_at.toISOString(),
          ticketPrice: "20.00",
        });
      expect(pause).toHaveBeenCalledOnce();
      expect(response.status).toBe(400);
      expect((await pool.query("SELECT name FROM events WHERE id=$1", [eventId])).rows[0].name).toBe(
        "Race Event",
      );
    } finally {
      pause.mockRestore();
    }
  });
});

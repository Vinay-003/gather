import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, expect, it } from "vitest";
import { admitBookingRequest } from "../src/modules/booking-queue/admission-repository.js";
import { executeClaim } from "../src/modules/booking-queue/execution.js";
import { claimNextForSale } from "../src/modules/booking-queue/lease-repository.js";
import { makeApp, makePool, resetDb } from "./helpers.js";

const pool = makePool(8);
const app = makeApp(pool);
const eventId = randomUUID();

function saleBody(patch: Record<string, unknown> = {}) {
  return {
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    waitingRoomOpensAt: new Date(Date.now() - 3_600_000).toISOString(),
    saleOpensAt: new Date(Date.now() - 60_000).toISOString(),
    saleClosesAt: new Date(Date.now() + 3_600_000).toISOString(),
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
    ...patch,
  };
}

async function makeUser(role: "ADMIN" | "CUSTOMER", email: string) {
  const registration = await request(app).post("/api/auth/register").send({
    displayName: "Sale Admin Tester",
    email,
    password: "secure-password-123",
  });
  expect(registration.status).toBe(201);
  if (role === "ADMIN") await pool.query("UPDATE users SET role='ADMIN' WHERE email=$1", [email]);
  return {
    Authorization: `Bearer ${registration.body.accessToken}`,
    userId: registration.body.user.id as string,
  };
}

beforeEach(async () => {
  await resetDb(pool);
  await pool.query(
    "INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats) VALUES($1,'SALEADMIN','Test','Hall','CONCERT',now()+interval '1 day',100,10,10)",
    [eventId],
  );
});
afterAll(async () => pool.end());

it("requires admin authorization for every sale-management endpoint", async () => {
  const customer = await makeUser("CUSTOMER", "sale-customer@example.test");
  expect((await request(app).get(`/api/admin/events/${eventId}/sale`)).status).toBe(401);
  expect((await request(app).get(`/api/admin/events/${eventId}/sale`).set(customer)).status).toBe(403);
  expect(
    (await request(app).put(`/api/admin/events/${eventId}/sale`).set(customer).send(saleBody())).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post(`/api/admin/events/${eventId}/sale/open`)
        .set(customer)
        .send({ saleGeneration: randomUUID() })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post(`/api/admin/events/${eventId}/sale/close`)
        .set(customer)
        .send({ saleGeneration: randomUUID() })
    ).status,
  ).toBe(403);
  expect((await request(app).get(`/api/admin/events/${eventId}/queue-metrics`).set(customer)).status).toBe(
    403,
  );
});

it("creates and updates a draft sale, then opens and closes it under generation guards", async () => {
  const admin = await makeUser("ADMIN", "sale-admin@example.test");
  const created = await request(app).put(`/api/admin/events/${eventId}/sale`).set(admin).send(saleBody());
  expect(created.status).toBe(200);
  expect(created.body).toMatchObject({
    eventId,
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    saleStatus: "DRAFT",
    maxTicketsPerUser: 4,
  });
  const generation = created.body.saleGeneration as string;
  expect(generation).toMatch(/^[0-9a-f-]{36}$/);

  // The customer sale lookup observes the same draft.
  expect((await request(app).get(`/api/events/${eventId}/sale`).set(admin)).body).toMatchObject({
    saleGeneration: generation,
    saleStatus: "DRAFT",
  });
  expect((await request(app).get(`/api/admin/events/${eventId}/sale`).set(admin)).body.saleGeneration).toBe(
    generation,
  );

  // Draft edits are allowed; a foreign generation is not.
  const updated = await request(app)
    .put(`/api/admin/events/${eventId}/sale`)
    .set(admin)
    .send(saleBody({ saleGeneration: generation, maxTicketsPerUser: 2 }));
  expect(updated.body).toMatchObject({ saleStatus: "DRAFT", maxTicketsPerUser: 2 });
  expect(
    (
      await request(app)
        .put(`/api/admin/events/${eventId}/sale`)
        .set(admin)
        .send(saleBody({ saleGeneration: randomUUID() }))
    ).status,
  ).toBe(409);

  // Open requires the current generation; the sale window already opened.
  expect(
    (
      await request(app)
        .post(`/api/admin/events/${eventId}/sale/open`)
        .set(admin)
        .send({ saleGeneration: randomUUID() })
    ).status,
  ).toBe(409);
  const opened = await request(app)
    .post(`/api/admin/events/${eventId}/sale/open`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(opened.body).toMatchObject({ saleStatus: "SALE_OPEN" });
  // Opening twice is a conflict, and an active sale can no longer be edited.
  expect(
    (
      await request(app)
        .post(`/api/admin/events/${eventId}/sale/open`)
        .set(admin)
        .send({ saleGeneration: generation })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .put(`/api/admin/events/${eventId}/sale`)
        .set(admin)
        .send(saleBody({ saleGeneration: generation }))
    ).status,
  ).toBe(409);

  const closed = await request(app)
    .post(`/api/admin/events/${eventId}/sale/close`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(closed.body).toMatchObject({ saleStatus: "CLOSED" });
  expect(
    (
      await request(app)
        .post(`/api/admin/events/${eventId}/sale/close`)
        .set(admin)
        .send({ saleGeneration: generation })
    ).status,
  ).toBe(409);
});

it("rejects the unsupported randomized policy and invalid queued windows", async () => {
  const admin = await makeUser("ADMIN", "sale-policy@example.test");
  expect(
    (
      await request(app)
        .put(`/api/admin/events/${eventId}/sale`)
        .set(admin)
        .send(saleBody({ queuePolicy: "RANDOMIZED_PREQUEUE_FIFO" }))
    ).status,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (
      await request(app)
        .put(`/api/admin/events/${eventId}/sale`)
        .set(admin)
        .send(
          saleBody({
            saleOpensAt: new Date(Date.now() + 3_600_000).toISOString(),
            saleClosesAt: new Date(Date.now() + 1_800_000).toISOString(),
          }),
        )
    ).status,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (await request(app).put(`/api/admin/events/${randomUUID()}/sale`).set(admin).send(saleBody())).status,
  ).toBe(404);
});

it("opens a future sale into the waiting room and reports empty metrics without a sale", async () => {
  const admin = await makeUser("ADMIN", "sale-future@example.test");
  const empty = await request(app).get(`/api/admin/events/${eventId}/queue-metrics`).set(admin);
  expect(empty.body).toMatchObject({
    saleGeneration: null,
    saleStatus: null,
    requests: { pending: 0, confirmed: 0 },
    transitionId: null,
  });

  const created = await request(app)
    .put(`/api/admin/events/${eventId}/sale`)
    .set(admin)
    .send(
      saleBody({
        waitingRoomOpensAt: new Date(Date.now() - 900_000).toISOString(),
        saleOpensAt: new Date(Date.now() + 900_000).toISOString(),
        saleClosesAt: new Date(Date.now() + 7_200_000).toISOString(),
      }),
    );
  const generation = created.body.saleGeneration as string;
  const opened = await request(app)
    .post(`/api/admin/events/${eventId}/sale/open`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(opened.body).toMatchObject({ saleStatus: "WAITING_ROOM_OPEN" });
  const closed = await request(app)
    .post(`/api/admin/events/${eventId}/sale/close`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(closed.body).toMatchObject({ saleStatus: "CLOSED" });
});

it("opens a direct-mode draft and closes a sold-out sale", async () => {
  const admin = await makeUser("ADMIN", "sale-direct@example.test");
  const created = await request(app).put(`/api/admin/events/${eventId}/sale`).set(admin).send({
    bookingMode: "DIRECT",
    queuePolicy: "FIFO",
    waitingRoomOpensAt: null,
    saleOpensAt: null,
    saleClosesAt: null,
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  });
  expect(created.status).toBe(200);
  const generation = created.body.saleGeneration as string;
  const opened = await request(app)
    .post(`/api/admin/events/${eventId}/sale/open`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(opened.body).toMatchObject({ saleStatus: "SALE_OPEN", bookingMode: "DIRECT" });
  await pool.query("UPDATE event_sales SET sale_status='SOLD_OUT' WHERE event_id=$1", [eventId]);
  const closed = await request(app)
    .post(`/api/admin/events/${eventId}/sale/close`)
    .set(admin)
    .send({ saleGeneration: generation });
  expect(closed.body).toMatchObject({ saleStatus: "CLOSED" });
});

it("reports per-sale queue metrics derived from PostgreSQL execution state", async () => {
  const admin = await makeUser("ADMIN", "sale-metrics@example.test");
  const created = await request(app).put(`/api/admin/events/${eventId}/sale`).set(admin).send(saleBody());
  const generation = created.body.saleGeneration as string;
  await request(app)
    .post(`/api/admin/events/${eventId}/sale/open`)
    .set(admin)
    .send({ saleGeneration: generation });

  const second = await makeUser("CUSTOMER", "sale-buyer@example.test");
  const userId = second.userId;
  const payloadHash = createHash("sha256")
    .update(JSON.stringify([eventId, generation, userId, 1]))
    .digest("hex");
  await admitBookingRequest(pool, {
    eventId,
    saleGeneration: generation,
    userId,
    sequenceNumber: 1,
    quantity: 1,
    admissionId: randomUUID(),
    waitingEntryId: randomUUID(),
    payloadHash,
  });
  const claim = await claimNextForSale(pool, eventId, generation, "metrics-worker", 30);
  if (!claim) throw new Error("missing claim");
  expect(await executeClaim(pool, claim)).toMatchObject({ status: "CONFIRMED" });

  const metrics = await request(app).get(`/api/admin/events/${eventId}/queue-metrics`).set(admin);
  expect(metrics.status).toBe(200);
  expect(metrics.body).toMatchObject({
    eventId,
    saleGeneration: generation,
    saleStatus: "SALE_OPEN",
    availableSeats: 9,
    capacity: 10,
    admissionCursor: 1,
    inventoryVersion: expect.any(Number),
    soldOutCutoff: null,
    requests: { confirmed: 1, pending: 0, processing: 0, retryPending: 0, rejected: 0 },
    retries: 0,
    expiredLeases: 0,
    outboxBacklog: 1,
    transitionId: null,
  });
  expect(metrics.body.oldestUnresolvedSeconds).toBeNull();
  expect(metrics.body.completionsLastMinute).toBe(1);
  expect(JSON.stringify(metrics.body)).not.toContain(userId);
});

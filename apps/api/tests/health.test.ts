import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, makePool, resetDb } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";
import { randomUUID } from "node:crypto";

let pool: Pool;

beforeAll(async () => {
  pool = makePool();
  await resetDb(pool);
});
afterAll(async () => {
  await pool.end();
});

describe("health endpoints", () => {
  it("GET /health/live returns 200 ok", async () => {
    const res = await request(makeApp(pool)).get("/health/live");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("GET /health/ready returns 200 ready when the database answers", async () => {
    const res = await request(makeApp(pool)).get("/health/ready");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ready");
  });

  it("keeps liveness separate from readiness during a database outage", async () => {
    const disconnectedPool = makePool();
    const app = makeApp(disconnectedPool);
    await disconnectedPool.end();

    const unavailable = await request(app).get("/health/ready");
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ status: "not-ready" });
    const live = await request(app).get("/health/live");
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ status: "ok" });
  });

  it("protects operational readiness and distinguishes worker, database, and queue state", async () => {
    const app = makeApp(pool);
    expect((await request(app).get("/api/admin/operations/health")).status).toBe(401);
    const email = `ops-${randomUUID()}@gather.test`;
    const registered = await request(app).post("/api/auth/register").send({
      displayName: "Ops Viewer",
      email,
      password: "ops-viewer-password-123",
    });
    expect(registered.status).toBe(201);
    const customer = await request(app)
      .get("/api/admin/operations/health")
      .set("Authorization", `Bearer ${registered.body.accessToken}`);
    expect(customer.status).toBe(403);
    await pool.query("UPDATE users SET role='ADMIN' WHERE email=$1", [email]);
    const admin = await request(app)
      .get("/api/admin/operations/health")
      .set("Authorization", `Bearer ${registered.body.accessToken}`);
    expect(admin.status).toBe(200);
    expect(admin.body).toMatchObject({
      process: "alive",
      database: "reachable",
      bookingWorker: { enabled: false, healthy: false },
      admission: { enabled: false },
      outbox: { backlog: 0 },
    });
    expect(admin.body.databasePool).toMatchObject({
      total: expect.any(Number),
      idle: expect.any(Number),
      waiting: expect.any(Number),
    });
    expect(JSON.stringify(admin.body)).not.toContain(email);
  });

  it("unknown routes return the error envelope with a requestId", async () => {
    const res = await request(makeApp(pool)).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.body.error.requestId).toBeTruthy();
    expect(res.headers["x-request-id"]).toBe(res.body.error.requestId);
  });

  it("correlates a malformed JSON request with the caller's request ID", async () => {
    const response = await request(makeApp(pool))
      .post("/api/auth/register")
      .set("x-request-id", "checkout-request-42")
      .set("content-type", "application/json")
      .send('{"email":');
    expect(response.status).toBe(400);
    expect(response.headers["x-request-id"]).toBe("checkout-request-42");
    expect(response.body).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Malformed JSON body",
        requestId: "checkout-request-42",
      },
    });
  });

  it("replaces invalid correlation IDs before exposing them in a response", async () => {
    const response = await request(makeApp(pool)).get("/nope").set("x-request-id", "unstructured request");
    expect(response.status).toBe(404);
    expect(response.headers["x-request-id"]).toMatch(/^[a-f0-9-]{36}$/);
    expect(response.body.error.requestId).toBe(response.headers["x-request-id"]);
  });
});

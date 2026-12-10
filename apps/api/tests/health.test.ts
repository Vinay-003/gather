import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, makePool, resetDb } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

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

  it("unknown routes return the error envelope with a requestId", async () => {
    const res = await request(makeApp(pool)).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.body.error.requestId).toBeTruthy();
    expect(res.headers["x-request-id"]).toBe(res.body.error.requestId);
  });
});

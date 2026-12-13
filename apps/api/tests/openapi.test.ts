import { describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, makePool } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

describe("OpenAPI contract", () => {
  it("serves an OpenAPI 3.1 document covering every route", async () => {
    const pool: Pool = makePool(2);
    try {
      const app = makeApp(pool);
      const res = await request(app).get("/api/openapi.json");
      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe("3.1.0");
      const paths = Object.keys(res.body.paths);
      for (const p of [
        "/api/auth/register",
        "/api/auth/login",
        "/api/auth/me",
        "/api/events",
        "/api/events/search",
        "/api/events/{id}",
        "/api/events/{id}/sale",
        "/api/events/{id}/waiting-room/join",
        "/api/events/{id}/waiting-room/me",
        "/api/events/{id}/waiting-room/status",
        "/api/admin/events",
        "/api/admin/events/{id}/sale-transition",
        "/api/admin/events/{id}/sale",
        "/api/admin/events/{id}/sale/open",
        "/api/admin/events/{id}/sale/close",
        "/api/admin/events/{id}/queue-metrics",
        "/api/events/{id}/book",
        "/api/events/{id}/add-seats",
        "/api/bookings/me",
        "/api/bookings/{id}/cancel",
        "/api/admin/operations/health",
      ]) {
        expect(paths, `missing ${p}`).toContain(p);
      }
    } finally {
      await pool.end();
    }
  });

  it("serves Swagger UI at /api/docs", async () => {
    const pool: Pool = makePool(2);
    try {
      const app = makeApp(pool);
      const res = await request(app).get("/api/docs/");
      expect(res.status).toBe(200);
      expect(res.text).toContain("swagger");
    } finally {
      await pool.end();
    }
  });
});

import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";

describe("health endpoints", () => {
  it("GET /health/live returns 200 ok", async () => {
    const app = createApp({ config: loadConfig() });
    const res = await request(app).get("/health/live");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("unknown routes return the error envelope with a requestId", async () => {
    const app = createApp({ config: loadConfig() });
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.body.error.requestId).toBeTruthy();
    expect(res.headers["x-request-id"]).toBe(res.body.error.requestId);
  });
});

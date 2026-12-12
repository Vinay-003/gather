import request from "supertest";
import { expect, it } from "vitest";
import { createPool } from "../src/infrastructure/db/pool.js";
import { makeApp, makePool, testDatabaseUrl } from "./helpers.js";

it("applies server-side deadlines to runtime connections but leaves migration connections unchanged", async () => {
  const runtime = createPool(testDatabaseUrl(), 1, "runtime");
  const administrative = makePool(1);
  try {
    const deadline = await runtime.query("SHOW statement_timeout");
    const lockDeadline = await runtime.query("SHOW lock_timeout");
    const adminDeadline = await administrative.query("SHOW statement_timeout");
    expect(deadline.rows[0].statement_timeout).toBe("8s");
    expect(lockDeadline.rows[0].lock_timeout).toBe("3s");
    expect(adminDeadline.rows[0].statement_timeout).not.toBe("8s");
    await expect(runtime.query("SELECT pg_sleep(9)")).rejects.toMatchObject({ code: "57014" });
    await expect(runtime.query("SELECT 1")).resolves.toMatchObject({ rowCount: 1 });
  } finally {
    await Promise.all([runtime.end(), administrative.end()]);
  }
});

it("returns a retryable 503 when authentication cannot connect to PostgreSQL", async () => {
  const unreachable = new URL(testDatabaseUrl());
  unreachable.hostname = "127.0.0.1";
  unreachable.port = "1";
  const runtime = createPool(unreachable.href, 1, "runtime");
  try {
    const response = await request(makeApp(runtime)).post("/api/auth/login").send({
      email: "nobody@example.test",
      password: "local-test-password",
    });
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("1");
    expect(response.body.error).toMatchObject({ code: "DB_UNAVAILABLE" });
    expect(response.body.error.message).not.toContain("127.0.0.1");
  } finally {
    await runtime.end();
  }
});

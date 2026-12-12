import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { makeApp, makePool, resetDb, TEST_JWT_SECRET } from "./helpers.js";
import type { Pool } from "../src/infrastructure/db/pool.js";

let pool: Pool;
let app: ReturnType<typeof makeApp>;

const SECRET = TEST_JWT_SECRET;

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

const validUser = { displayName: "Asha Rao", email: "asha@example.com", password: "correct-horse-42" };

describe("POST /api/auth/register", () => {
  it("creates a CUSTOMER, returns a token, and never leaks the hash", async () => {
    const res = await request(app).post("/api/auth/register").send(validUser);
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({
      email: "asha@example.com",
      displayName: "Asha Rao",
      role: "CUSTOMER",
    });
    expect(typeof res.body.accessToken).toBe("string");
    expect(res.body.expiresIn).toBe(1800);
    expect(JSON.stringify(res.body)).not.toContain("password");
    const stored = await pool.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE email=$1",
      ["asha@example.com"],
    );
    expect(stored.rows[0]?.password_hash).toMatch(/^\$argon2id\$/);
    expect(stored.rows[0]?.password_hash).not.toContain("correct-horse");
  });

  it("normalizes email (trim + lowercase) and rejects duplicates case-insensitively", async () => {
    const first = await request(app)
      .post("/api/auth/register")
      .send({ ...validUser, email: "  Asha@Example.COM " });
    expect(first.status).toBe(201);
    expect(first.body.user.email).toBe("asha@example.com");
    const dup = await request(app).post("/api/auth/register").send(validUser);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("EMAIL_EXISTS");
  });

  it("concurrent duplicate registrations: exactly one succeeds", async () => {
    const results = await Promise.all([
      request(app).post("/api/auth/register").send(validUser),
      request(app).post("/api/auth/register").send(validUser),
      request(app).post("/api/auth/register").send(validUser),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    const count = await pool.query("SELECT count(*)::int AS c FROM users");
    expect(count.rows[0].c).toBe(1);
  });

  it("rejects role injection (unknown field)", async () => {
    const res = await request(app)
      .post("/api/auth/register")
      .send({ ...validUser, role: "ADMIN" });
    expect(res.status).toBe(400);
    const count = await pool.query("SELECT count(*)::int AS c FROM users");
    expect(count.rows[0].c).toBe(0);
  });

  it("rejects short passwords and invalid emails", async () => {
    const short = await request(app)
      .post("/api/auth/register")
      .send({ ...validUser, password: "short" });
    expect(short.status).toBe(400);
    const badEmail = await request(app)
      .post("/api/auth/register")
      .send({ ...validUser, email: "not-an-email" });
    expect(badEmail.status).toBe(400);
  });
});

describe("POST /api/auth/login", () => {
  it("logs in with correct credentials", async () => {
    await request(app).post("/api/auth/register").send(validUser);
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "asha@example.com", password: "correct-horse-42" });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("asha@example.com");
  });

  it("returns a generic 401 for wrong password and for unknown email alike", async () => {
    await request(app).post("/api/auth/register").send(validUser);
    const wrongPw = await request(app)
      .post("/api/auth/login")
      .send({ email: "asha@example.com", password: "wrong-password-99" });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.body.error.code).toBe("INVALID_CREDENTIALS");
    const unknown = await request(app)
      .post("/api/auth/login")
      .send({ email: "ghost@example.com", password: "whatever-12345" });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("limits repeated malformed attempts for the same email and accepts a valid login after the window", async () => {
    expect((await request(app).post("/api/auth/register").send(validUser)).status).toBe(201);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      for (let i = 0; i < 19; i++) {
        const email = i % 2 ? validUser.email : "  ASHA@EXAMPLE.COM ";
        const bad = await request(app).post("/api/auth/login").send({ email });
        expect(bad.status).toBe(400);
        expect(bad.body.error.code).toBe("VALIDATION_ERROR");
      }
      const credentials = { email: validUser.email, password: validUser.password };
      const limited = await request(app).post("/api/auth/login").send(credentials);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe("RATE_LIMITED");
      expect(limited.headers["retry-after"]).toBe("60");

      clock.mockReturnValue(start + 15 * 60_000);
      const allowed = await request(app).post("/api/auth/login").send(credentials);
      expect(allowed.status).toBe(200);
      expect(allowed.body.user.email).toBe(validUser.email);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("GET /api/auth/me and token handling", () => {
  async function loginToken(): Promise<string> {
    const reg = await request(app).post("/api/auth/register").send(validUser);
    return reg.body.accessToken as string;
  }

  it("returns the current user with a valid token", async () => {
    const token = await loginToken();
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.email).toBe("asha@example.com");
  });

  it("rejects missing, malformed, and expired tokens with 401", async () => {
    expect((await request(app).get("/api/auth/me")).status).toBe(401);
    expect((await request(app).get("/api/auth/me").set("Authorization", "Bearer not-a-token")).status).toBe(
      401,
    );
    const expired = jwt.sign({ role: "CUSTOMER" }, SECRET, {
      algorithm: "HS256",
      issuer: "gather",
      audience: "gather-web",
      subject: "00000000-0000-0000-0000-000000000000",
      expiresIn: -60,
    });
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${expired}`);
    expect(res.status).toBe(401);
  });

  it("rejects a token whose user no longer exists (current DB role is authoritative)", async () => {
    const token = await loginToken();
    await pool.query("DELETE FROM users WHERE email=$1", ["asha@example.com"]);
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(401);
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import request from "supertest";
import { makeApp, makePool, resetDb, testDatabaseUrl, TEST_JWT_SECRET } from "./helpers.js";

let pool: ReturnType<typeof makePool>;
const email = "operator@example.test";
const password = "fixture-admin-password";

beforeAll(() => {
  pool = makePool();
});

beforeEach(async () => {
  await resetDb(pool);
  vi.stubEnv("ADMIN_EMAIL", " Operator@Example.Test ");
  vi.stubEnv("ADMIN_DISPLAY_NAME", "");
  vi.stubEnv("ADMIN_PASSWORD", password);
  vi.stubEnv("DATABASE_URL", testDatabaseUrl());
  vi.stubEnv("JWT_SECRET", TEST_JWT_SECRET);
  vi.stubEnv("CORS_ORIGINS", "http://localhost:5173");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => pool.end());

async function runAdminCli() {
  vi.resetModules();
  await import("../src/scripts/create-admin.js");
}

it("provisions a working administrator and keeps the original credentials on rerun", async () => {
  await runAdminCli();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`Admin created: ${email}`));
  vi.stubEnv("ADMIN_PASSWORD", "a-different-fixture-password");
  await runAdminCli();
  expect(console.log).toHaveBeenCalledWith(`Admin already exists: ${email} (no changes made)`);

  const app = makeApp(pool);
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  expect(login.body.user).toMatchObject({ email, displayName: "Gather Admin", role: "ADMIN" });
  expect(
    (await request(app).get("/api/admin/events").set("Authorization", `Bearer ${login.body.accessToken}`))
      .status,
  ).toBe(200);
  expect(
    (await request(app).post("/api/auth/login").send({ email, password: "a-different-fixture-password" }))
      .status,
  ).toBe(401);
});

it("keeps an existing customer account unchanged when asked to provision the same email", async () => {
  const app = makeApp(pool);
  const customer = await request(app)
    .post("/api/auth/register")
    .send({ email, password, displayName: "Existing customer" });
  expect(customer.status).toBe(201);
  await runAdminCli();
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  expect(login.body.user).toEqual(customer.body.user);
  expect(login.body.user.role).toBe("CUSTOMER");
});

it.each([
  { password: "", message: /ADMIN_EMAIL and ADMIN_PASSWORD must be set/ },
  { password: "short", message: /ADMIN_PASSWORD must be at least 12 characters/ },
])(
  "stops before creating an account when the password is invalid ($message)",
  async ({ password, message }) => {
    vi.stubEnv("ADMIN_PASSWORD", password);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitError = new Error("Stopped by test instead of exiting the worker");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw exitError;
    });

    await expect(runAdminCli()).rejects.toBe(exitError);
    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(message));
    const users = await pool.query("SELECT id FROM users");
    expect(users.rows).toEqual([]);
  },
);

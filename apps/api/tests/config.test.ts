import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";

afterEach(() => vi.unstubAllEnvs());

it("loads runtime environment values and normalizes the list of allowed origins", () => {
  const env = {
    NODE_ENV: "production",
    PORT: "8080",
    DATABASE_URL: "postgresql://gather@localhost/gather_config_test",
    JWT_SECRET: "local-config-fixture-secret-at-least-32",
    JWT_ISSUER: "test-issuer",
    JWT_AUDIENCE: "test-audience",
    CORS_ORIGINS: " https://gather.example.test, , https://review.example.test ",
    DB_POOL_MAX: "8",
    LOG_LEVEL: "warn",
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

  expect(loadConfig()).toEqual({
    nodeEnv: "production",
    port: 8080,
    databaseUrl: env.DATABASE_URL,
    jwtSecret: env.JWT_SECRET,
    jwtIssuer: env.JWT_ISSUER,
    jwtAudience: env.JWT_AUDIENCE,
    corsOrigins: ["https://gather.example.test", "https://review.example.test"],
    dbPoolMax: 8,
    logLevel: "warn",
    highDemandBookingEnabled: false,
    bookingWorkerEnabled: false,
    outboxDispatcherEnabled: false,
    turnstileEnabled: false,
    nonceCleanupEnabled: false,
    internalAdmissionKeys: [],
  });
});

it("parses high-demand feature flags explicitly and defaults them off", () => {
  const overrides = {
    databaseUrl: "postgresql://gather@localhost/gather_config_test",
    jwtSecret: "local-config-fixture-secret-at-least-32",
    corsOrigins: ["http://localhost:5173"],
  };
  for (const key of [
    "HIGH_DEMAND_BOOKING_ENABLED",
    "BOOKING_WORKER_ENABLED",
    "OUTBOX_DISPATCHER_ENABLED",
    "TURNSTILE_ENABLED",
    "NONCE_CLEANUP_ENABLED",
  ])
    vi.stubEnv(key, "false");
  expect(loadConfig(overrides)).toMatchObject({
    highDemandBookingEnabled: false,
    bookingWorkerEnabled: false,
    outboxDispatcherEnabled: false,
    turnstileEnabled: false,
  });
  vi.stubEnv("HIGH_DEMAND_BOOKING_ENABLED", "true");
  expect(loadConfig(overrides).highDemandBookingEnabled).toBe(true);
  vi.stubEnv("BOOKING_WORKER_ENABLED", "yes");
  expect(() => loadConfig(overrides)).toThrow(/BOOKING_WORKER_ENABLED/);
});

it("rejects incomplete startup configuration without including credential values in the error", () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("JWT_SECRET", "too-short-secret");
  vi.stubEnv("PORT", "0");
  vi.stubEnv("CORS_ORIGINS", "");
  vi.stubEnv("DB_POOL_MAX", "51");

  expect(() => loadConfig()).toThrow(
    /Invalid environment configuration: .*PORT: .*DATABASE_URL: .*JWT_SECRET: .*CORS_ORIGINS: .*DB_POOL_MAX:/,
  );
  expect(() => loadConfig()).not.toThrow(/too-short-secret/);
});

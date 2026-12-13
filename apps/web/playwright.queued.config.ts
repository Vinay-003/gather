import { defineConfig } from "@playwright/test";
import { testDatabaseUrl } from "../api/tests/database-url.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const testDbUrl = testDatabaseUrl();
const persistenceDir = `.wrangler-queued-e2e-${process.pid}-${Date.now()}`;
export { testDbUrl };
const apiEnv = {
  DATABASE_URL: testDbUrl,
  JWT_SECRET: "e2e-test-secret-for-local-runs-only-32bytes",
  CORS_ORIGINS: "http://localhost:4173",
  PORT: "4000",
  NODE_ENV: "development",
  LOG_LEVEL: "silent",
};

export default defineConfig({
  testDir: "./e2e",
  testMatch: "queued-flow.spec.ts",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/queued-global-setup.ts",
  use: { baseURL: "http://localhost:4173", trace: "retain-on-failure" },
  webServer: [
    {
      command: "corepack pnpm exec tsx src/server.ts",
      cwd: join(root, "apps/api"),
      url: "http://localhost:4000/health/ready",
      reuseExistingServer: false,
      timeout: 120_000,
      env: apiEnv,
    },
    {
      command: `corepack pnpm exec wrangler dev --ip 127.0.0.1 --port 8809 --persist-to ${persistenceDir} --var LOCAL_DEVELOPMENT:true --var BACKEND_ORIGIN:http://127.0.0.1:4000 --var FRONTEND_ORIGIN:http://localhost:4173 --var JWT_SECRET:e2e-test-secret-for-local-runs-only-32bytes --var JWT_ISSUER:gather --var JWT_AUDIENCE:gather-web --var HIGH_DEMAND_BOOKING_ENABLED:true --var TURNSTILE_ENABLED:false --var RATE_LIMIT_ENABLED:false`,
      cwd: join(root, "apps/edge"),
      url: "http://localhost:8809/health/live",
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command:
        "corepack pnpm exec vite build && corepack pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort",
      cwd: join(root, "apps/web"),
      url: "http://127.0.0.1:4173",
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        VITE_API_BASE_URL: "http://localhost:8809",
        VITE_HIGH_DEMAND_BOOKING_ENABLED: "true",
      },
    },
  ],
});

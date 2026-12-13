import { defineConfig } from "@playwright/test";
import { testDatabaseUrl } from "../api/tests/database-url.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const testDbUrl = testDatabaseUrl();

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
  // Queued journeys require the dedicated Wrangler and worker configuration.
  testIgnore: ["queued-flow.spec.ts", "queued-scenarios.spec.ts", "queued-reconcile.spec.ts"],
  timeout: 90_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
  },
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
      command: "corepack pnpm exec vite build && corepack pnpm exec vite preview --port 4173 --strictPort",
      cwd: join(root, "apps/web"),
      url: "http://localhost:4173",
      reuseExistingServer: false,
      timeout: 180_000,
      env: { VITE_API_BASE_URL: "http://localhost:4000" },
    },
  ],
});

export { testDbUrl, apiEnv, root };

import { defineConfig } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function localPassword(): string {
  const envPath = join(root, ".env");
  if (existsSync(envPath)) {
    const m = /^supabase_db_password=(.+)$/m.exec(readFileSync(envPath, "utf8"));
    if (m) return m[1]!.trim();
  }
  throw new Error("supabase_db_password not found in root .env (required for local E2E)");
}

const testDbUrl =
  process.env.TEST_DATABASE_URL ??
  `postgresql://postgres.nqcexxuvcodejszdphdk:${encodeURIComponent(localPassword())}@aws-1-ap-south-1.pooler.supabase.com:5432/gather_test`;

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

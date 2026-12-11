import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testDbUrl } from "../playwright.config.js";

const here = dirname(fileURLToPath(import.meta.url));

/** Ensure the E2E admin exists in gather_test (idempotent CLI). */
export default async function globalSetup() {
  const apiDir = join(here, "../../api");
  // The test URL was checked before these subprocesses can write.
  execFileSync("corepack", ["pnpm", "exec", "tsx", "src/infrastructure/db/migrate.ts"], {
    cwd: apiDir,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: testDbUrl, MIGRATION_DATABASE_URL: testDbUrl },
  });
  execFileSync("corepack", ["pnpm", "exec", "tsx", "src/scripts/create-admin.ts"], {
    cwd: apiDir,
    stdio: "inherit",
    shell: true,
    env: {
      ...process.env,
      DATABASE_URL: testDbUrl,
      ADMIN_EMAIL: "e2e-admin@gather.test",
      ADMIN_DISPLAY_NAME: "E2E Admin",
      ADMIN_PASSWORD: "e2e-admin-password-42",
      JWT_SECRET: "e2e-test-secret-for-local-runs-only-32bytes",
      CORS_ORIGINS: "http://localhost:4173",
    },
  });
  // Seed the fictional catalogue (idempotent) if the DB was reset.
  execFileSync("corepack", ["pnpm", "exec", "tsx", "src/scripts/seed.ts"], {
    cwd: apiDir,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: testDbUrl },
  });
}

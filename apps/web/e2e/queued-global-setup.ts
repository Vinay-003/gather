import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testDbUrl } from "../playwright.queued.config.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = join(here, "../../api");

export default async function queuedGlobalSetup() {
  const env = { ...process.env, DATABASE_URL: testDbUrl, MIGRATION_DATABASE_URL: testDbUrl };
  execFileSync("corepack", ["pnpm", "exec", "tsx", "src/infrastructure/db/migrate.ts"], {
    cwd: apiDir,
    stdio: "inherit",
    shell: true,
    env,
  });
  execFileSync("corepack", ["pnpm", "exec", "tsx", "src/scripts/seed-queued-e2e.ts"], {
    cwd: apiDir,
    stdio: "inherit",
    shell: true,
    env,
  });
}

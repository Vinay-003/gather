import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createPool } from "./infrastructure/db/pool.js";

// Local development convenience: load the repo-root .env if present.
// (Render/Vercel inject real env vars; .env is never committed.)
for (const candidate of [
  join(process.cwd(), ".env"),
  join(dirname(fileURLToPath(import.meta.url)), "../../../.env"),
]) {
  if (existsSync(candidate)) {
    for (const line of readFileSync(candidate, "utf8").split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
      if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2] ?? "";
    }
    break;
  }
}

const config = loadConfig({
  databaseUrl:
    process.env.DATABASE_URL ??
    (process.env.supabase_db_password
      ? `postgresql://postgres.nqcexxuvcodejszdphdk:${encodeURIComponent(process.env.supabase_db_password)}@aws-1-ap-south-1.pooler.supabase.com:5432/postgres`
      : undefined),
  // No secret defaults in production; a labelled dev-only fallback locally.
  jwtSecret:
    process.env.JWT_SECRET ??
    (process.env.NODE_ENV === "production" ? undefined : "dev-only-secret-not-for-production-32ch"),
});

const pool = createPool(config.databaseUrl, config.dbPoolMax, "runtime");
const app = createApp({ config, pool });

const server = app.listen(config.port, () => {
  console.log(`Gather API listening on port ${config.port} (${config.nodeEnv})`);
});

async function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

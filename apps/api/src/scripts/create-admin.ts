import { loadWorkspaceEnv } from "../config/local-env.js";
import pino from "pino";
import { loadConfig } from "../config/env.js";
import { createPool } from "../infrastructure/db/pool.js";
import { AuthRepository } from "../modules/auth/repository.js";
import { AuthService } from "../modules/auth/service.js";
import { isUniqueViolation } from "../shared/errors.js";

loadWorkspaceEnv();

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const displayName = process.env.ADMIN_DISPLAY_NAME?.trim() || "Gather Admin";
const password = process.env.ADMIN_PASSWORD;
if (!email || !password) {
  console.error("ADMIN_EMAIL and ADMIN_PASSWORD must be set (environment only, never committed)");
  process.exit(1);
}
if (password.length < 12) {
  console.error("ADMIN_PASSWORD must be at least 12 characters");
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;

const config = loadConfig({
  databaseUrl,
  jwtSecret: process.env.JWT_SECRET ?? "dev-only-secret-not-for-production-32ch",
  corsOrigins: process.env.CORS_ORIGINS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) ?? ["http://localhost:5173"],
});
const pool = createPool(config.databaseUrl, 2);
const service = new AuthService(new AuthRepository(pool), config, pino({ level: "silent" }));

try {
  const user = await service.createAdmin({ email, displayName, password });
  console.log(`Admin created: ${user.email} (${user.id})`);
} catch (err) {
  if (isUniqueViolation(err, "users_email_unique")) {
    console.log(`Admin already exists: ${email} (no changes made)`);
  } else {
    throw err;
  }
} finally {
  await pool.end();
}

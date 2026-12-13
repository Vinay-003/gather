import { z } from "zod";

const featureFlag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_ISSUER: z.string().min(1).default("gather"),
  JWT_AUDIENCE: z.string().min(1).default("gather-web"),
  CORS_ORIGINS: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  LOG_LEVEL: z.string().min(1).default("info"),
  HIGH_DEMAND_BOOKING_ENABLED: featureFlag,
  BOOKING_WORKER_ENABLED: featureFlag,
  OUTBOX_DISPATCHER_ENABLED: featureFlag,
  TURNSTILE_ENABLED: featureFlag,
  NONCE_CLEANUP_ENABLED: featureFlag,
  INTERNAL_ADMISSION_KEYS: z.string().optional(),
});

export interface Config {
  port: number;
  nodeEnv: "development" | "test" | "production";
  databaseUrl: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  corsOrigins: string[];
  dbPoolMax: number;
  logLevel: string;
  highDemandBookingEnabled: boolean;
  bookingWorkerEnabled: boolean;
  outboxDispatcherEnabled: boolean;
  turnstileEnabled: boolean;
  nonceCleanupEnabled: boolean;
  internalAdmissionKeys: { id: string; secret: Uint8Array }[];
}

export type ConfigOverrides = { [K in keyof Config]?: Config[K] | undefined };

/** Validate process env at startup. Tests pass overrides (built from a
 *  *_test database URL) so the production env contract stays strict. */
export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const raw: Record<string, string | undefined> = {
    PORT: overrides.port?.toString() ?? process.env.PORT,
    NODE_ENV: overrides.nodeEnv ?? process.env.NODE_ENV,
    DATABASE_URL: overrides.databaseUrl ?? process.env.DATABASE_URL,
    JWT_SECRET: overrides.jwtSecret ?? process.env.JWT_SECRET,
    JWT_ISSUER: overrides.jwtIssuer ?? process.env.JWT_ISSUER,
    JWT_AUDIENCE: overrides.jwtAudience ?? process.env.JWT_AUDIENCE,
    CORS_ORIGINS: overrides.corsOrigins?.join(",") ?? process.env.CORS_ORIGINS,
    DB_POOL_MAX: overrides.dbPoolMax?.toString() ?? process.env.DB_POOL_MAX,
    LOG_LEVEL: overrides.logLevel ?? process.env.LOG_LEVEL,
    HIGH_DEMAND_BOOKING_ENABLED:
      overrides.highDemandBookingEnabled?.toString() ?? process.env.HIGH_DEMAND_BOOKING_ENABLED,
    BOOKING_WORKER_ENABLED: overrides.bookingWorkerEnabled?.toString() ?? process.env.BOOKING_WORKER_ENABLED,
    OUTBOX_DISPATCHER_ENABLED:
      overrides.outboxDispatcherEnabled?.toString() ?? process.env.OUTBOX_DISPATCHER_ENABLED,
    TURNSTILE_ENABLED: overrides.turnstileEnabled?.toString() ?? process.env.TURNSTILE_ENABLED,
    NONCE_CLEANUP_ENABLED: overrides.nonceCleanupEnabled?.toString() ?? process.env.NONCE_CLEANUP_ENABLED,
    INTERNAL_ADMISSION_KEYS: process.env.INTERNAL_ADMISSION_KEYS,
  };
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const e = parsed.data;
  let internalAdmissionKeys = overrides.internalAdmissionKeys;
  if (!internalAdmissionKeys) {
    internalAdmissionKeys = (e.INTERNAL_ADMISSION_KEYS ?? "")
      .split(",")
      .filter(Boolean)
      .map((entry) => {
        const [id, secret, extra] = entry.split(":");
        if (
          !id ||
          !secret ||
          extra !== undefined ||
          !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
          !/^(?:[0-9a-f]{2}){32,64}$/.test(secret)
        )
          throw new Error("Invalid internal admission key configuration");
        return { id, secret: Uint8Array.from(Buffer.from(secret, "hex")) };
      });
  }
  if (
    internalAdmissionKeys.length > 4 ||
    new Set(internalAdmissionKeys.map((k) => k.id)).size !== internalAdmissionKeys.length ||
    internalAdmissionKeys.some(
      (k) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(k.id) || k.secret.length < 32 || k.secret.length > 64,
    )
  )
    throw new Error("Invalid internal admission key configuration");
  return {
    port: e.PORT,
    nodeEnv: e.NODE_ENV,
    databaseUrl: e.DATABASE_URL,
    jwtSecret: e.JWT_SECRET,
    jwtIssuer: e.JWT_ISSUER,
    jwtAudience: e.JWT_AUDIENCE,
    corsOrigins: e.CORS_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    dbPoolMax: e.DB_POOL_MAX,
    logLevel: e.LOG_LEVEL,
    highDemandBookingEnabled: e.HIGH_DEMAND_BOOKING_ENABLED,
    bookingWorkerEnabled: e.BOOKING_WORKER_ENABLED,
    outboxDispatcherEnabled: e.OUTBOX_DISPATCHER_ENABLED,
    turnstileEnabled: e.TURNSTILE_ENABLED,
    nonceCleanupEnabled: e.NONCE_CLEANUP_ENABLED,
    internalAdmissionKeys,
  };
}

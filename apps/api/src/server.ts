import { loadWorkspaceEnv } from "./config/local-env.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createPool } from "./infrastructure/db/pool.js";
import { startBookingWorker } from "./modules/booking-queue/worker.js";
import { loadOutboxTransport, startOutboxWorker } from "./modules/booking-queue/outbox-worker.js";
import { startNonceCleanupWorker } from "./modules/booking-queue/nonce-cleanup-worker.js";

loadWorkspaceEnv();
const config = loadConfig();

const outboxEnabled = config.highDemandBookingEnabled && config.outboxDispatcherEnabled;
const outboxTransport = outboxEnabled ? loadOutboxTransport(process.env) : null;
if (
  outboxTransport &&
  config.internalAdmissionKeys.some((key) =>
    Buffer.from(key.secret).equals(Buffer.from(outboxTransport.key.secret)),
  )
) {
  throw new Error("Outbox and admission signing keys must differ");
}

const pool = createPool(config.databaseUrl, config.dbPoolMax, "runtime");
const app = createApp({ config, pool });
const worker = startBookingWorker(
  pool,
  config.highDemandBookingEnabled && config.bookingWorkerEnabled,
  () => {
    console.error("Booking worker cycle failed");
  },
);
const outboxWorker = outboxTransport
  ? startOutboxWorker(pool, true, outboxTransport, () => console.error("Outbox worker cycle failed"))
  : null;
const nonceCleanupWorker = startNonceCleanupWorker(
  pool,
  config.highDemandBookingEnabled && config.nonceCleanupEnabled,
  () => console.error("Nonce cleanup cycle failed"),
);

const server = app.listen(config.port, () => {
  console.log(`Gather API listening on port ${config.port} (${config.nodeEnv})`);
});

async function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down`);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  void Promise.all([worker.stop(), outboxWorker?.stop(), nonceCleanupWorker.stop(), closed]).then(
    async () => {
      await pool.end();
      process.exit(0);
    },
  );
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

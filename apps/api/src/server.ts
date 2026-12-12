import { loadWorkspaceEnv } from "./config/local-env.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createPool } from "./infrastructure/db/pool.js";

loadWorkspaceEnv();
const config = loadConfig();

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

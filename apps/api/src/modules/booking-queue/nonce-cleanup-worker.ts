import type { Pool } from "../../infrastructure/db/pool.js";
import { withTransaction } from "../../infrastructure/db/pool.js";
import { pruneInternalNonces } from "../../infrastructure/db/internal-nonce.js";
import { startWorkerLoop } from "./worker-lifecycle.js";

export function runNonceCleanupCycle(pool: Pool): Promise<number> {
  return withTransaction(pool, (client) => pruneInternalNonces(client, 100));
}

/** Bounded periodic cleanup; disabled by default and only enabled with high-demand services. */
export function startNonceCleanupWorker(pool: Pool, enabled: boolean, onError: (error: unknown) => void) {
  return startWorkerLoop({
    enabled,
    concurrency: 1,
    intervalMs: 60_000,
    maxBackoffMs: 15 * 60_000,
    run: async () => {
      const removed = await runNonceCleanupCycle(pool);
      return removed === 100;
    },
    onError,
  });
}

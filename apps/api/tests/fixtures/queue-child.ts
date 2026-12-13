import { randomUUID } from "node:crypto";
import { createPool } from "../../src/infrastructure/db/pool.js";
import { claimNextForSale } from "../../src/modules/booking-queue/lease-repository.js";
import { runBookingWorkerCycle } from "../../src/modules/booking-queue/worker.js";
import { testDatabaseUrl } from "../database-url.js";

const pool = createPool(testDatabaseUrl(), 2);
const [mode, eventId, generation] = process.argv.slice(2);
if (!eventId || !generation) throw new Error("Missing sale identity");
const owner = `child-${randomUUID()}`;
if (mode === "claim-and-exit") {
  const claim = await claimNextForSale(pool, eventId, generation, owner, 3);
  process.stdout.write(`${JSON.stringify(claim)}\n`, () => process.exit(0));
} else if (mode === "work") {
  for (let i = 0; i < 150; i++) {
    await runBookingWorkerCycle(pool, owner);
    const left = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM booking_requests WHERE event_id=$1 AND status IN ('PENDING','PROCESSING','RETRY_PENDING')",
      [eventId],
    );
    if (left.rows[0]!.n === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await pool.end();
} else {
  throw new Error("Unknown child mode");
}

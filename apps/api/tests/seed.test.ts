import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { makePool, resetDb, testDatabaseUrl } from "./helpers.js";

it("seeds low-stock and sold-out events with inventory reflected in the booking ledger", async () => {
  const pool = makePool();
  try {
    await resetDb(pool);
    const env = { ...process.env, DATABASE_URL: testDatabaseUrl() };
    const seed = () =>
      execFileSync(process.execPath, ["--import", "tsx", "src/scripts/seed.ts"], { env, encoding: "utf8" });
    expect(seed()).toContain("6 event(s) inserted");
    expect(seed()).toContain("0 event(s) inserted");
    const { rows } = await pool.query<{
      code: string;
      capacity: number;
      available: number;
      confirmed: number;
    }>(
      `SELECT e.code, e.capacity, e.available_seats AS available, coalesce(sum(b.tickets), 0)::int AS confirmed
       FROM events e LEFT JOIN bookings b ON b.event_id=e.id AND b.status='CONFIRMED'
       GROUP BY e.id ORDER BY e.code`,
    );
    expect(rows).toHaveLength(6);
    for (const { code, capacity, available, confirmed } of rows) {
      expect(available + confirmed, code).toBe(capacity);
    }
    expect(rows.find(({ code }) => code === "HAMLET-2026")?.available).toBe(0);
    expect(rows.find(({ code }) => code === "DERBY-2026-02")?.available).toBe(3);
  } finally {
    await pool.end();
  }
});

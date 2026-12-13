import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createPool } from "../src/infrastructure/db/pool.js";
import { makePool, testDatabaseUrl } from "./helpers.js";

it("protects all high-demand tables from public data API access", async () => {
  const pool = makePool(1);
  try {
    await runMigrations(pool);
    const tables = [
      "schema_migrations",
      "event_sales",
      "booking_requests",
      "booking_outbox",
      "internal_request_nonces",
      "sale_transitions",
      "booking_worker_heartbeats",
      "sold_out_rejection_grants",
    ];
    const result = await pool.query<{ name: string; protected: boolean }>(
      `SELECT c.relname AS name, c.relrowsecurity AS protected FROM pg_class c
       JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1)`,
      [tables],
    );
    expect(result.rows).toHaveLength(tables.length);
    expect(result.rows.every((row) => row.protected)).toBe(true);
    const grants = await pool.query<{ public_execute: boolean; owner_execute: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.oid='enforce_booking_request_status_transition()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute,
        has_function_privilege(current_user,'enforce_booking_request_status_transition()','EXECUTE') AS owner_execute`,
    );
    expect(grants.rows[0]).toEqual({ public_execute: false, owner_execute: true });
  } finally {
    await pool.end();
  }
});

it("rolls back an incomplete migration and records it only after a successful retry", async () => {
  const pool = makePool(1);
  const schema = `migration_${randomUUID().replaceAll("-", "")}`;
  try {
    // Keep the setup and migration on the single connection in this pool.
    // The conflicting table is isolated from the application's tables.
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`SET search_path TO ${schema}`);
    await pool.query("CREATE TABLE users (placeholder int)");

    await expect(runMigrations(pool)).rejects.toMatchObject({ code: "42P07" });
    expect((await pool.query("SELECT version FROM schema_migrations")).rows).toEqual([]);
    expect((await pool.query("SELECT to_regclass('events') AS events")).rows).toEqual([{ events: null }]);
    expect((await pool.query("SELECT to_regtype('user_role') AS role")).rows).toEqual([{ role: null }]);

    await pool.query("DROP TABLE users");
    expect(await runMigrations(pool)).toEqual([
      "0001_init.sql",
      "0002_high_demand.sql",
      "0003_admission_cursor.sql",
      "0004_internal_request_nonces.sql",
      "0005_sale_transition.sql",
      "0006_booking_worker_heartbeat.sql",
      "0008_sale_transition_fence.sql",
      "0009_sale_transition_successor.sql",
      "0010_inventory_change_version.sql",
      "0011_sold_out_cutoff.sql",
      "0012_admission_skip_until.sql",
      "0013_rejection_grants.sql",
      "0014_supabase_hardening.sql",
      "0015_revoke_trigger_execution.sql",
    ]);
    expect(await runMigrations(pool)).toEqual([]);
    expect((await pool.query("SELECT version FROM schema_migrations ORDER BY version")).rows).toEqual([
      { version: "0001_init.sql" },
      { version: "0002_high_demand.sql" },
      { version: "0003_admission_cursor.sql" },
      { version: "0004_internal_request_nonces.sql" },
      { version: "0005_sale_transition.sql" },
      { version: "0006_booking_worker_heartbeat.sql" },
      { version: "0008_sale_transition_fence.sql" },
      { version: "0009_sale_transition_successor.sql" },
      { version: "0010_inventory_change_version.sql" },
      { version: "0011_sold_out_cutoff.sql" },
      { version: "0012_admission_skip_until.sql" },
      { version: "0013_rejection_grants.sql" },
      { version: "0014_supabase_hardening.sql" },
      { version: "0015_revoke_trigger_execution.sql" },
    ]);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

it("adds high-demand tables to a populated baseline and preserves inventory and history", async () => {
  const schema = `migration_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(testDatabaseUrl());
  // The pool discards a client after a failed statement. Every replacement
  // connection must still target the isolated schema.
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(url.href, 1);
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(
      readFileSync(new URL("../src/infrastructure/db/migrations/0001_init.sql", import.meta.url), "utf8"),
    );
    await pool.query(
      "CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())",
    );
    await pool.query("INSERT INTO schema_migrations (version) VALUES ('0001_init.sql')");
    const userId = randomUUID();
    const eventId = randomUUID();
    const bookingId = randomUUID();
    const saleGeneration = randomUUID();
    const idempotencyKey = randomUUID();
    await pool.query(
      "INSERT INTO users (id,email,display_name,password_hash) VALUES ($1,'legacy@example.test','Legacy','fixture')",
      [userId],
    );
    await pool.query(
      `INSERT INTO events (id,code,name,venue,category,starts_at,price_paise,capacity,available_seats)
       VALUES ($1,'LEGACY','Legacy concert','Hall','CONCERT',now()+interval '1 day',200,2,1)`,
      [eventId],
    );
    await pool.query(
      `INSERT INTO bookings (id,user_id,event_id,tickets,unit_price_paise,total_price_paise,booked_at,idempotency_key)
       VALUES ($1,$2,$3,1,200,200,now(),$4)`,
      [bookingId, userId, eventId, idempotencyKey],
    );

    expect(await runMigrations(pool)).toEqual([
      "0002_high_demand.sql",
      "0003_admission_cursor.sql",
      "0004_internal_request_nonces.sql",
      "0005_sale_transition.sql",
      "0006_booking_worker_heartbeat.sql",
      "0008_sale_transition_fence.sql",
      "0009_sale_transition_successor.sql",
      "0010_inventory_change_version.sql",
      "0011_sold_out_cutoff.sql",
      "0012_admission_skip_until.sql",
      "0013_rejection_grants.sql",
      "0014_supabase_hardening.sql",
      "0015_revoke_trigger_execution.sql",
    ]);
    expect(await runMigrations(pool)).toEqual([]);
    expect((await pool.query("SELECT id, available_seats FROM events")).rows).toEqual([
      { id: eventId, available_seats: 1 },
    ]);
    expect((await pool.query("SELECT id, idempotency_key FROM bookings")).rows).toEqual([
      { id: bookingId, idempotency_key: idempotencyKey },
    ]);
    expect((await pool.query("SELECT * FROM event_sales")).rows).toEqual([]);

    const createSale = (generation: string, current: boolean) =>
      pool.query("INSERT INTO event_sales (event_id,sale_generation,is_current) VALUES ($1,$2,$3)", [
        eventId,
        generation,
        current,
      ]);
    await createSale(saleGeneration, true);
    await createSale(randomUUID(), false);
    await expect(createSale(randomUUID(), true)).rejects.toMatchObject({ code: "23505" });

    const admissionId = randomUUID();
    const insertRequest = (generation: string, sequence: number, quantity = 1, admission = randomUUID()) =>
      pool.query(
        `INSERT INTO booking_requests
         (event_id,sale_generation,user_id,waiting_entry_id,admission_id,sequence_number,idempotency_key,requested_quantity,payload_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          eventId,
          generation,
          userId,
          randomUUID(),
          admission,
          sequence,
          randomUUID(),
          quantity,
          "a".repeat(64),
        ],
      );
    await expect(insertRequest(randomUUID(), 1)).rejects.toMatchObject({ code: "23503" });
    await expect(insertRequest(saleGeneration, 1, 0)).rejects.toMatchObject({ code: "23514" });
    const requestId = (await insertRequest(saleGeneration, 1, 1, admissionId)).rows[0].id;
    await expect(
      pool.query("UPDATE booking_requests SET failure_code='INTERNAL_ERROR' WHERE id=$1", [requestId]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(insertRequest(saleGeneration, 2, 1, admissionId)).rejects.toMatchObject({ code: "23505" });
    await expect(insertRequest(saleGeneration, 1)).rejects.toMatchObject({ code: "23505" });
    await expect(
      pool.query("UPDATE booking_requests SET status='PROCESSING' WHERE id=$1", [requestId]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        "UPDATE booking_requests SET status='CONFIRMED', completed_at=now(), booking_id=$2 WHERE id=$1",
        [requestId, bookingId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.query(
      `UPDATE booking_requests SET status='PROCESSING', lease_owner='worker', lease_expires_at=now()+interval '1 minute',
       processing_started_at=now(), attempt_count=1 WHERE id=$1`,
      [requestId],
    );
    await pool.query(
      `UPDATE booking_requests SET status='CONFIRMED', completed_at=now(), booking_id=$2,
       lease_owner=NULL, lease_expires_at=NULL WHERE id=$1`,
      [requestId, bookingId],
    );
    await expect(
      pool.query(
        "UPDATE booking_requests SET status='PENDING', booking_id=NULL, completed_at=NULL WHERE id=$1",
        [requestId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.query(
      `INSERT INTO booking_outbox (event_type,aggregate_id,event_id,sale_generation,payload)
       VALUES ('BOOKING_CONFIRMED',$1,$2,$3,'{}')`,
      [requestId, eventId, saleGeneration],
    );
    await expect(pool.query("UPDATE booking_outbox SET payload='[]'")).rejects.toMatchObject({
      code: "23514",
    });
    await expect(pool.query("UPDATE booking_outbox SET lease_owner='dispatcher'")).rejects.toMatchObject({
      code: "23514",
    });
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

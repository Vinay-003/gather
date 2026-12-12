import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { makePool } from "./helpers.js";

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
    expect(await runMigrations(pool)).toEqual(["0001_init.sql"]);
    expect(await runMigrations(pool)).toEqual([]);
    expect((await pool.query("SELECT version FROM schema_migrations")).rows).toEqual([
      { version: "0001_init.sql" },
    ]);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

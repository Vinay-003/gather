import { randomUUID } from "node:crypto";
import { hash } from "argon2";
import { loadWorkspaceEnv } from "../config/local-env.js";
import { runMigrations } from "../infrastructure/db/migrate.js";
import { createPool, type Pool, type PoolClient, withTransaction } from "../infrastructure/db/pool.js";
import { rupeesToPaise } from "../shared/money.js";

loadWorkspaceEnv();

const databaseUrl = process.env.DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;

if (!databaseUrl) throw new Error("DATABASE_URL is not set");

interface SeedEvent {
  code: string;
  name: string;
  venue: string;
  category: string;
  daysFromNow: number;
  price: string;
  capacity: number;
  availableSeats: number;
  description: string;
}

// Fictional demo catalogue. Dates are relative so seeds stay upcoming;
// re-running is a no-op for codes that already exist (ON CONFLICT DO NOTHING).
const SEED_EVENTS: SeedEvent[] = [
  {
    code: "JAZZ-2026-01",
    name: "Monsoon Jazz Night",
    venue: "Riverfront Stage, Ahmedabad",
    category: "CONCERT",
    daysFromNow: 9,
    price: "499.00",
    capacity: 200,
    availableSeats: 200,
    description:
      "An evening of contemporary jazz by the river, with the Kaveri Quartet and guest horn players.",
  },
  {
    code: "DEV-SUMMIT-26",
    name: "Builders Summit: Shipping Software People Trust",
    venue: "Tech Park Hall, Bengaluru",
    category: "CONFERENCE",
    daysFromNow: 16,
    price: "1499.50",
    capacity: 300,
    availableSeats: 300,
    description:
      "Practitioners on testing, reliability and product craft. Talks, workshops and hallway conversations.",
  },
  {
    code: "DERBY-2026-02",
    name: "City Derby: Rovers vs Athletic",
    venue: "Grand Arena, Mumbai",
    category: "SPORTS",
    daysFromNow: 23,
    price: "200.00",
    capacity: 500,
    availableSeats: 3,
    description:
      "The season's loudest ninety minutes. Family stand seating, gates open two hours before kick-off.",
  },
  {
    code: "HAMLET-2026",
    name: "Hamlet, Retold",
    venue: "Little Theatre, Pune",
    category: "THEATRE",
    daysFromNow: 30,
    price: "350.00",
    capacity: 120,
    availableSeats: 0,
    description:
      "A stripped-back staging of Shakespeare's tragedy with live strings. This performance is sold out.",
  },
  {
    code: "FOOD-WALK-01",
    name: "Old City Food Walk",
    venue: "Heritage Precinct, Jaipur",
    category: "OTHER",
    daysFromNow: 12,
    price: "799.00",
    capacity: 40,
    availableSeats: 40,
    description: "A guided evening walk through the old city's kitchens, sweet shops and spice lanes.",
  },
  {
    code: "INDIE-FEST-26",
    name: "Indie Fest: Three Stages, One Night",
    venue: "Open Air Grounds, Hyderabad",
    category: "CONCERT",
    daysFromNow: 44,
    price: "999.00",
    capacity: 1000,
    availableSeats: 1000,
    description:
      "Independent bands across three stages, food trucks on the lawn, and a late-night acoustic closer.",
  },
];

async function recordInventory(
  client: PoolClient,
  ownerId: string,
  eventId: string,
  tickets: number,
  price: bigint,
) {
  await client.query(
    `INSERT INTO bookings (user_id,event_id,tickets,unit_price_paise,total_price_paise,booked_at)
     VALUES ($1,$2,$3,$4,$5,clock_timestamp())`,
    [ownerId, eventId, tickets, price.toString(), (price * BigInt(tickets)).toString()],
  );
}

async function repairLegacyDemoLedger(pool: Pool) {
  // The pre-audit seed set low/sold-out availability without recording its reservations.
  const codes = new Set(["DERBY-2026-02", "HAMLET-2026"]);
  const ownerEmail = `legacy-seed-${randomUUID()}@gather.invalid`;
  const passwordHash = await hash(randomUUID());
  const { repaired, skipped } = await withTransaction(pool, async (client) => {
    let ownerId: string | undefined;
    const repaired: string[] = [];
    const skipped: string[] = [];
    for (const fixture of SEED_EVENTS.filter(({ code }) => codes.has(code))) {
      const price = rupeesToPaise(fixture.price);
      // Booking and cancellation acquire this same event row lock before adjusting inventory.
      const {
        rows: [event],
      } = await client.query<{ id: string; available_seats: number }>(
        `SELECT id, available_seats FROM events
         WHERE code=$1 AND name=$2 AND venue=$3 AND category=$4 AND description=$5
           AND capacity=$6 AND price_paise=$7 AND deleted_at IS NULL
         FOR UPDATE`,
        [
          fixture.code,
          fixture.name,
          fixture.venue,
          fixture.category,
          fixture.description,
          fixture.capacity,
          price.toString(),
        ],
      );
      if (!event) {
        skipped.push(fixture.code);
        continue;
      }
      // Read the ledger after locking so a concurrent booking or cancellation is included.
      const {
        rows: [ledger],
      } = await client.query<{ confirmed: string }>(
        "SELECT COALESCE(SUM(tickets), 0) AS confirmed FROM bookings WHERE event_id=$1 AND status='CONFIRMED'",
        [event.id],
      );
      const gap = BigInt(fixture.capacity - event.available_seats) - BigInt(ledger!.confirmed);
      if (gap === 0n) continue;
      const reserved = fixture.capacity - fixture.availableSeats;
      if (gap !== BigInt(reserved)) {
        skipped.push(fixture.code);
        continue;
      }
      if (!ownerId) {
        // Create a fresh owner with an unshared password. Never attach repairs to an existing account.
        const {
          rows: [owner],
        } = await client.query<{ id: string }>(
          "INSERT INTO users (email, display_name, password_hash) VALUES ($1, 'Legacy demo inventory', $2) RETURNING id",
          [ownerEmail, passwordHash],
        );
        ownerId = owner!.id;
      }
      await recordInventory(client, ownerId, event.id, reserved, price);
      repaired.push(fixture.code);
    }
    return { repaired, skipped };
  });
  console.log(
    `Legacy demo ledger: ${repaired.length} event(s) repaired${repaired.length ? ` (${repaired.join(", ")})` : ""}`,
  );
  if (skipped.length) console.log(`Skipped missing or unexpected fixtures: ${skipped.join(", ")}`);
}

async function seedDemoCatalogue(pool: Pool) {
  await runMigrations(pool);
  const email = "seed-inventory@gather.invalid";
  // This ledger owner has no known password and cannot be used by a demo visitor.
  const passwordHash = await hash(randomUUID());
  const inserted = await withTransaction(pool, async (client) => {
    let count = 0;
    let ledgerOwner: string | undefined;
    for (const e of SEED_EVENTS) {
      const startsAt = new Date(Date.now() + e.daysFromNow * 86_400_000);
      const price = rupeesToPaise(e.price);
      const result = await client.query<{ id: string }>(
        `INSERT INTO events (code,name,venue,category,starts_at,price_paise,capacity,available_seats,description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (code) DO NOTHING RETURNING id`,
        [
          e.code,
          e.name,
          e.venue,
          e.category,
          startsAt,
          price.toString(),
          e.capacity,
          e.availableSeats,
          e.description,
        ],
      );
      const eventId = result.rows[0]?.id;
      if (!eventId) continue;
      count++;
      const reserved = e.capacity - e.availableSeats;
      if (reserved === 0) continue;
      if (!ledgerOwner) {
        await client.query(
          "INSERT INTO users (email, display_name, password_hash) VALUES ($1, 'Demo inventory', $2) ON CONFLICT (email) DO NOTHING",
          [email, passwordHash],
        );
        const owner = await client.query<{ id: string }>("SELECT id FROM users WHERE email=$1", [email]);
        ledgerOwner = owner.rows[0]!.id;
      }
      await recordInventory(client, ledgerOwner, eventId, reserved, price);
    }
    return count;
  });
  console.log(
    `Seed complete: ${inserted} event(s) inserted, ${SEED_EVENTS.length - inserted} already present`,
  );
}

const pool = createPool(databaseUrl, 2);
try {
  if (process.argv.includes("--repair-legacy-demo-ledger")) {
    await repairLegacyDemoLedger(pool);
  } else {
    await seedDemoCatalogue(pool);
  }
} finally {
  await pool.end();
}

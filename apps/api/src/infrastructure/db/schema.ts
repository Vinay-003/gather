import {
  bigint,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const roleEnum = pgEnum("user_role", ["CUSTOMER", "ADMIN"]);
export const categoryEnum = pgEnum("event_category", ["CONCERT", "CONFERENCE", "SPORTS", "THEATRE", "OTHER"]);
export const bookingStatusEnum = pgEnum("booking_status", ["CONFIRMED", "CANCELLED"]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: varchar("email", { length: 254 }).notNull(),
    displayName: varchar("display_name", { length: 80 }).notNull(),
    passwordHash: text("password_hash").notNull(),
    role: roleEnum("role").notNull().default("CUSTOMER"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_email_unique").on(t.email),
    check("users_role_check", sql`${t.role} IN ('CUSTOMER','ADMIN')`),
  ],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: varchar("code", { length: 32 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    venue: varchar("venue", { length: 160 }).notNull(),
    category: categoryEnum("category").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    pricePaise: bigint("price_paise", { mode: "bigint" }).notNull(),
    capacity: integer("capacity").notNull(),
    availableSeats: integer("available_seats").notNull(),
    description: varchar("description", { length: 1000 }).notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("events_code_unique").on(t.code),
    index("events_starts_at_id_idx").on(t.startsAt, t.id).where(sql`${t.deletedAt} IS NULL`),
    index("events_category_starts_at_idx").on(t.category, t.startsAt).where(sql`${t.deletedAt} IS NULL`),
    check("events_price_check", sql`${t.pricePaise} >= 0 AND ${t.pricePaise} <= 100000000`),
    check("events_capacity_check", sql`${t.capacity} >= 1 AND ${t.capacity} <= 1000000`),
    check("events_available_check", sql`${t.availableSeats} >= 0 AND ${t.availableSeats} <= ${t.capacity}`),
  ],
);

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    tickets: integer("tickets").notNull(),
    unitPricePaise: bigint("unit_price_paise", { mode: "bigint" }).notNull(),
    totalPricePaise: bigint("total_price_paise", { mode: "bigint" }).notNull(),
    bookedAt: timestamp("booked_at", { withTimezone: true }).notNull(),
    status: bookingStatusEnum("status").notNull().default("CONFIRMED"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    idempotencyKey: uuid("idempotency_key"),
  },
  (t) => [
    index("bookings_user_booked_idx").on(t.userId, t.bookedAt, t.id),
    index("bookings_event_status_idx").on(t.eventId, t.status),
    uniqueIndex("bookings_user_idempotency_unique").on(t.userId, t.idempotencyKey),
    check("bookings_tickets_check", sql`${t.tickets} >= 1 AND ${t.tickets} <= 1000000`),
    check("bookings_total_check", sql`${t.totalPricePaise} = ${t.unitPricePaise} * ${t.tickets}`),
    check(
      "bookings_cancelled_check",
      sql`(${t.status} = 'CONFIRMED' AND ${t.cancelledAt} IS NULL) OR (${t.status} = 'CANCELLED' AND ${t.cancelledAt} IS NOT NULL)`,
    ),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type BookingRow = typeof bookings.$inferSelect;

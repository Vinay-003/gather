-- Gather initial schema. Defense in depth: DB constraints mirror API rules.
CREATE TYPE user_role AS ENUM ('CUSTOMER','ADMIN');
CREATE TYPE event_category AS ENUM ('CONCERT','CONFERENCE','SPORTS','THEATRE','OTHER');
CREATE TYPE booking_status AS ENUM ('CONFIRMED','CANCELLED');

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(254) NOT NULL,
  display_name VARCHAR(80) NOT NULL,
  password_hash TEXT NOT NULL,
  role user_role NOT NULL DEFAULT 'CUSTOMER',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (email);

CREATE TABLE events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(32) NOT NULL,
  name VARCHAR(120) NOT NULL,
  venue VARCHAR(160) NOT NULL,
  category event_category NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  price_paise BIGINT NOT NULL,
  capacity INTEGER NOT NULL,
  available_seats INTEGER NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT events_code_unique UNIQUE (code),
  CONSTRAINT events_price_check CHECK (price_paise >= 0 AND price_paise <= 100000000),
  CONSTRAINT events_capacity_check CHECK (capacity >= 1 AND capacity <= 1000000),
  CONSTRAINT events_available_check CHECK (available_seats >= 0 AND available_seats <= capacity)
);
CREATE INDEX events_starts_at_id_idx ON events (starts_at, id) WHERE deleted_at IS NULL;
CREATE INDEX events_category_starts_at_idx ON events (category, starts_at) WHERE deleted_at IS NULL;

CREATE TABLE bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  tickets INTEGER NOT NULL,
  unit_price_paise BIGINT NOT NULL,
  total_price_paise BIGINT NOT NULL,
  booked_at TIMESTAMPTZ NOT NULL,
  status booking_status NOT NULL DEFAULT 'CONFIRMED',
  cancelled_at TIMESTAMPTZ,
  idempotency_key UUID,
  CONSTRAINT bookings_tickets_check CHECK (tickets >= 1 AND tickets <= 1000000),
  CONSTRAINT bookings_unit_price_check CHECK (unit_price_paise >= 0),
  CONSTRAINT bookings_total_check CHECK (total_price_paise = unit_price_paise * tickets),
  CONSTRAINT bookings_cancelled_check CHECK (
    (status = 'CONFIRMED' AND cancelled_at IS NULL) OR
    (status = 'CANCELLED' AND cancelled_at IS NOT NULL)
  )
);
CREATE INDEX bookings_user_booked_idx ON bookings (user_id, booked_at DESC, id DESC);
CREATE INDEX bookings_event_status_idx ON bookings (event_id, status);
CREATE UNIQUE INDEX bookings_user_idempotency_unique ON bookings (user_id, idempotency_key);

-- Keep these tables out of the Supabase Data API: only the backend
-- runtime/migration roles (table owners / postgres) may touch them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON users, events, bookings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON users, events, bookings FROM authenticated;
  END IF;
END $$;

-- Additive migration. Existing events have no sale configuration and remain direct.
CREATE TYPE booking_mode AS ENUM ('DIRECT', 'QUEUED');
CREATE TYPE queue_policy AS ENUM ('FIFO', 'RANDOMIZED_PREQUEUE_FIFO');
CREATE TYPE sale_status AS ENUM ('DRAFT', 'WAITING_ROOM_OPEN', 'SALE_OPEN', 'PAUSED', 'SOLD_OUT', 'CLOSED');
CREATE TYPE booking_request_status AS ENUM ('PENDING', 'PROCESSING', 'RETRY_PENDING', 'CONFIRMED', 'REJECTED');
CREATE TYPE booking_outbox_event_type AS ENUM (
  'BOOKING_CONFIRMED', 'BOOKING_REJECTED', 'SALE_PAUSED', 'SALE_CLOSED', 'INVENTORY_CHANGED'
);

CREATE TABLE event_sales (
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  sale_generation UUID NOT NULL DEFAULT gen_random_uuid(),
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  booking_mode booking_mode NOT NULL DEFAULT 'DIRECT',
  queue_policy queue_policy NOT NULL DEFAULT 'FIFO',
  waiting_room_opens_at TIMESTAMPTZ,
  sale_opens_at TIMESTAMPTZ,
  sale_closes_at TIMESTAMPTZ,
  max_tickets_per_user INTEGER NOT NULL DEFAULT 4 CHECK (max_tickets_per_user BETWEEN 1 AND 1000000),
  admission_batch_size INTEGER NOT NULL DEFAULT 10 CHECK (admission_batch_size BETWEEN 1 AND 100),
  sale_status sale_status NOT NULL DEFAULT 'DRAFT',
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, sale_generation),
  CONSTRAINT event_sales_queue_window CHECK (
    booking_mode = 'DIRECT'
    OR (sale_opens_at IS NOT NULL AND sale_closes_at IS NOT NULL)
  ),
  CONSTRAINT event_sales_ordered_window CHECK (
    (sale_opens_at IS NULL OR sale_closes_at IS NULL OR sale_opens_at < sale_closes_at)
    AND (waiting_room_opens_at IS NULL OR (sale_opens_at IS NOT NULL AND waiting_room_opens_at <= sale_opens_at))
  )
);
CREATE UNIQUE INDEX event_sales_current_event_unique ON event_sales(event_id) WHERE is_current;

CREATE TABLE booking_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL,
  sale_generation UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  waiting_entry_id UUID NOT NULL,
  admission_id UUID NOT NULL UNIQUE,
  sequence_number BIGINT NOT NULL CHECK (sequence_number BETWEEN 1 AND 9007199254740991),
  idempotency_key UUID NOT NULL,
  requested_quantity INTEGER NOT NULL CHECK (requested_quantity BETWEEN 1 AND 1000000),
  payload_hash TEXT NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status booking_request_status NOT NULL DEFAULT 'PENDING',
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  booking_id UUID UNIQUE REFERENCES bookings(id) ON DELETE RESTRICT,
  failure_code TEXT,
  failure_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  processing_started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (event_id, sale_generation) REFERENCES event_sales(event_id, sale_generation) ON DELETE RESTRICT,
  UNIQUE (event_id, sale_generation, waiting_entry_id),
  UNIQUE (event_id, sale_generation, sequence_number),
  UNIQUE (user_id, idempotency_key),
  CONSTRAINT booking_requests_lease_shape CHECK (
    (lease_owner IS NULL) = (lease_expires_at IS NULL)
    AND (status = 'PROCESSING') = (lease_owner IS NOT NULL)
    AND (status != 'PROCESSING' OR (processing_started_at IS NOT NULL AND attempt_count > 0))
  ),
  CONSTRAINT booking_requests_result_shape CHECK (
    (status IN ('CONFIRMED', 'REJECTED')) = (completed_at IS NOT NULL)
    AND (status = 'CONFIRMED') = (booking_id IS NOT NULL)
    AND (status = 'REJECTED') = (failure_code IS NOT NULL)
    AND (status = 'REJECTED' OR failure_message IS NULL)
  )
);
CREATE UNIQUE INDEX booking_requests_active_user_unique
  ON booking_requests(event_id, sale_generation, user_id) WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_PENDING');
CREATE INDEX booking_requests_due_idx
  ON booking_requests(next_attempt_at, event_id, sale_generation, sequence_number)
  WHERE status IN ('PENDING', 'RETRY_PENDING');
CREATE INDEX booking_requests_unresolved_order_idx
  ON booking_requests(event_id, sale_generation, sequence_number)
  WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_PENDING');
CREATE INDEX booking_requests_expired_lease_idx
  ON booking_requests(lease_expires_at) WHERE status = 'PROCESSING';
CREATE INDEX booking_requests_user_history_idx ON booking_requests(user_id, created_at DESC, id);

CREATE FUNCTION enforce_booking_request_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'PENDING' THEN
      RETURN NEW;
    END IF;
  ELSIF OLD.status = NEW.status
    OR (OLD.status IN ('PENDING', 'RETRY_PENDING') AND NEW.status = 'PROCESSING')
    OR (OLD.status = 'PROCESSING' AND NEW.status IN ('RETRY_PENDING', 'CONFIRMED', 'REJECTED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Invalid booking request status transition';
END;
$$;
CREATE TRIGGER booking_requests_status_transition
  BEFORE INSERT OR UPDATE OF status ON booking_requests
  FOR EACH ROW EXECUTE FUNCTION enforce_booking_request_status_transition();

CREATE TABLE booking_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type booking_outbox_event_type NOT NULL,
  aggregate_id UUID NOT NULL,
  event_id UUID NOT NULL,
  sale_generation UUID NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_error TEXT,
  FOREIGN KEY (event_id, sale_generation) REFERENCES event_sales(event_id, sale_generation) ON DELETE RESTRICT,
  CONSTRAINT booking_outbox_lease_shape CHECK (
    (lease_owner IS NULL) = (lease_expires_at IS NULL)
    AND (delivered_at IS NULL OR lease_owner IS NULL)
  )
);
CREATE INDEX booking_outbox_pending_idx ON booking_outbox(next_attempt_at, id) WHERE delivered_at IS NULL;
CREATE INDEX booking_outbox_expired_lease_idx ON booking_outbox(lease_expires_at)
  WHERE delivered_at IS NULL AND lease_expires_at IS NOT NULL;
CREATE INDEX booking_outbox_delivered_idx ON booking_outbox(delivered_at) WHERE delivered_at IS NOT NULL;

-- Match the access boundary on the existing booking tables.
REVOKE ALL ON event_sales, booking_requests, booking_outbox FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON event_sales, booking_requests, booking_outbox FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON event_sales, booking_requests, booking_outbox FROM authenticated;
  END IF;
END $$;

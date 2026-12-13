CREATE TABLE booking_worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX booking_worker_heartbeats_expiry_idx ON booking_worker_heartbeats (expires_at);
REVOKE ALL ON booking_worker_heartbeats FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON booking_worker_heartbeats FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON booking_worker_heartbeats FROM authenticated;
  END IF;
END $$;

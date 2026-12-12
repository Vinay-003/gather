-- Nonces are scoped to the sender rather than a rotating key, so a key rotation
-- cannot make a previously consumed transport nonce reusable.
CREATE TABLE internal_request_nonces (
  sender TEXT NOT NULL CHECK (sender IN ('edge', 'api')),
  nonce UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (sender, nonce)
);
CREATE INDEX internal_request_nonces_expiry_idx ON internal_request_nonces (expires_at);
REVOKE ALL ON internal_request_nonces FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON internal_request_nonces FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON internal_request_nonces FROM authenticated;
  END IF;
END $$;

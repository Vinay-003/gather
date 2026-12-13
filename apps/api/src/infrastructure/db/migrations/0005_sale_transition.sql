CREATE TABLE sale_transitions (
  event_id UUID NOT NULL,
  sale_generation UUID NOT NULL,
  transition_id UUID NOT NULL UNIQUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, sale_generation),
  FOREIGN KEY (event_id, sale_generation) REFERENCES event_sales(event_id, sale_generation) ON DELETE RESTRICT
);
REVOKE ALL ON sale_transitions FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON sale_transitions FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON sale_transitions FROM authenticated; END IF;
END $$;

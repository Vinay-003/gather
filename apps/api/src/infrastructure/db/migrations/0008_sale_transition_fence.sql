ALTER TABLE sale_transitions ADD COLUMN fenced_at TIMESTAMPTZ;
REVOKE ALL ON sale_transitions FROM PUBLIC;

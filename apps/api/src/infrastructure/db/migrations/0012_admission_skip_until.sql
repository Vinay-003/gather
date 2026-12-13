-- Highest sequence the Durable Object has terminally rejected under a
-- sold-out cutoff. The signed admission itself remains sequence-ordered:
-- after a restock, the next admissible sequence is
-- max(admission_cursor, admission_skip_until) + 1. Sequences in
-- (sold_out_cutoff_sequence, admission_skip_until] were never admitted to
-- PostgreSQL and must never be admitted later.
ALTER TABLE event_sales ADD COLUMN admission_skip_until BIGINT NOT NULL DEFAULT 0
  CHECK (admission_skip_until BETWEEN 0 AND 9007199254740991);

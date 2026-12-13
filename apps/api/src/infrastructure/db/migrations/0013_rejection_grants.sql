CREATE TABLE sold_out_rejection_grants (
  event_id UUID NOT NULL,
  sale_generation UUID NOT NULL,
  cutoff_version BIGINT NOT NULL,
  skip_until_sequence BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, sale_generation, cutoff_version, skip_until_sequence),
  FOREIGN KEY (event_id, sale_generation) REFERENCES event_sales(event_id, sale_generation) ON DELETE CASCADE
);

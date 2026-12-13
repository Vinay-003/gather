-- Race-safe sold-out cutoff. PostgreSQL records the admission high-water mark
-- (admission_cursor) at the moment it authoritatively observes zero seats,
-- under the event row lock, together with the inventory version. Entries with
-- sequence_number above the cutoff were never admitted and are rejected by
-- derivation in the Durable Object instead of individual inventory
-- transactions. A later inventory version (cancellation / added seats) clears
-- the cutoff and reopens the sale; derived rejections are not persisted, so
-- superseding versions restore waiting entries that have not drained.
ALTER TABLE event_sales ADD COLUMN sold_out_cutoff_sequence BIGINT
  CHECK (sold_out_cutoff_sequence BETWEEN 0 AND 9007199254740991);
ALTER TABLE event_sales ADD COLUMN sold_out_inventory_version BIGINT
  CHECK (sold_out_inventory_version BETWEEN 0 AND 9007199254740991);
ALTER TABLE event_sales ADD CONSTRAINT event_sales_sold_out_cutoff_shape CHECK (
  (sold_out_cutoff_sequence IS NULL) = (sold_out_inventory_version IS NULL)
);

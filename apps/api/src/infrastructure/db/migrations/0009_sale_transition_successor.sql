ALTER TABLE sale_transitions ADD COLUMN successor_generation UUID;
ALTER TABLE sale_transitions ADD COLUMN successor_config JSONB;
ALTER TABLE sale_transitions ADD CONSTRAINT sale_transitions_successor_pair CHECK
  ((successor_generation IS NULL) = (successor_config IS NULL));

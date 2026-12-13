-- These tables are private to the server. Supabase may grant new public-schema
-- tables to API roles by default; revoke those grants and enable RLS as defense in depth.
REVOKE ALL ON schema_migrations, event_sales, booking_requests, booking_outbox,
  internal_request_nonces, sale_transitions, booking_worker_heartbeats,
  sold_out_rejection_grants FROM PUBLIC;
DO $$
DECLARE role_name TEXT; table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['schema_migrations','event_sales','booking_requests',
    'booking_outbox','internal_request_nonces','sale_transitions','booking_worker_heartbeats',
    'sold_out_rejection_grants'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;

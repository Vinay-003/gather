# TDD log

Actual commands and observed results, recorded as work happens.

## Phase 1 — health (RED → GREEN)
- RED: `corepack pnpm --filter @gather/api test` — 1 failed / 1 passed.
  `GET /health/live` expected 200, got 404 (stub app).
- GREEN: same command — 3 passed. Migrations applied to real PostgreSQL
  `gather_test` (Supabase PG 17, session pooler aws-1-ap-south-1) via test
  setup; `/health/ready` verified with a real `SELECT 1`.

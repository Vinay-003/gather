# TDD log

Actual commands and observed results, recorded as work happens.

## Phase 1 — health (RED → GREEN)
- RED: `corepack pnpm --filter @gather/api test` — 1 failed / 1 passed.
  `GET /health/live` expected 200, got 404 (stub app).
- GREEN: same command — 3 passed. Migrations applied to real PostgreSQL
  `gather_test` (Supabase PG 17, session pooler aws-1-ap-south-1) via test
  setup; `/health/ready` verified with a real `SELECT 1`.

## Phase 2 — auth (RED → GREEN)
- RED: `pnpm --filter @gather/api test -- tests/auth.test.ts` — 10 failed
  (404 from empty router), health 3 passed.
- GREEN: full suite 13 passed. Includes concurrent duplicate registration
  (exactly one 201) against real PostgreSQL, argon2id hash prefix checked
  in the DB, expired-token rejection, deleted-user token rejection.
- Admin CLI: created admin@test.local on gather_test; second run reported
  "already exists" with no changes.

## Phase 3 — events (RED → GREEN)
- RED: events tests 15 failed (empty router 404s). Money tests passed
  immediately — the helpers were implemented in Phase 1; recorded honestly.
- GREEN: full suite 29 passed (files run sequentially via
  `fileParallelism: false` — parallel files shared one test DB and
  interfered; one worker IPC flake observed and did not recur on re-run).
- Seed CLI: 6 events inserted on first run, 0 on re-run (idempotent).

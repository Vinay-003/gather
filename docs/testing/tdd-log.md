# TDD log

## Independent audit RED and GREEN evidence

| Scope | RED before the fix | GREEN evidence |
|---|---|---|
| Booking cutoff, cancellation cutoff and failed rollback | `8edee77` reproduced the wrong 409 code, an HTTP 200 cancellation after cutoff, and reuse of the same backend PID after failed rollback. | `e4d5113`. 22 booking and concurrency tests passed. |
| Runtime database deadlines | `210ca3e` saw a statement timeout of 0 and HTTP 500 for a refused database connection. | `32928d5`. Both tests passed with a real statement deadline and healthy next query. |
| Lost-response booking and stale last seat | `354b3e6`. Headed Chromium lost the retry state on reopen and showed stale seats after a real 201/409 race. | `adf8bf0`. Both headed checks passed. |
| Seed integrity | `4cd3a1a` saw 3 available plus 0 confirmed against capacity 500. | `b0570de`. Empty seed, repeat seed and all inventory ledgers passed. |
| Browser test database guard | `playwright test --list` accepted a database without the `_test` suffix. No mutation ran. | `fa82d80`. Playwright rejected the configuration and listed tests with the isolated URL. |
| Admin event write cutoff | `113f4f2` reproduced successful create, edit and seat addition after the cutoff. | `ee4b251`. All 28 event and concurrency tests passed. |
| Admin edit, date filter and focus restoration | `f187de9` observed HTTP 400 on a price-only edit, an incorrect date endpoint, and focus remaining away from the opener. The updated dependencies were installed during RED. | `936dfa1`. Focused headed tests and the format test passed. |
| Pool saturation and backend termination | `c52b351` recorded 38 of 40 HTTP scenarios passing, with seven unexpected 500s and one dropped connection. | `c8fc13a`. All 40 passed. A deterministic database barrier also proved rollback of a losing key collision. |
| Confirmation copy during an uncertain retry | `e63db83` recorded confirmation copy while the headed dialog displayed retry. | `69b79f7` confines confirmation copy to a verified booking. |
| Search immediately after clearing filters | `ebfd2a8` records the populated-catalogue browser failure. The browser trace contained no request for the newly entered term. | `d9cd5ec`. All ten headed tests passed on the populated test database. |

The focused commands used `vitest run` and `playwright test --headed`
with the related test files or names. Formatter-only commit `ff8760b`
establishes the CI format baseline.

Historical replay from a separate clone also confirmed the documented
health RED/GREEN pair. At `ede83be`, one test failed as `/health/live`
returned 404, and one passed. At `d7aeb40`, all three health tests passed
with real PostgreSQL.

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

## Phase 4 — bookings & concurrency (RED → GREEN)
- RED: bookings+concurrency tests failed against empty routes (404s).
- GREEN iterations (real bugs found by tests):
  1. Router mount double-path (`/api/bookings/bookings/me`) → mount at /api.
  2. 20-buyer race produced 500s: pooler session limits + statement
     timeouts were unmapped. Transient PG errors (55P03/57014/53300,
     pool-acquire timeout) now map to 503 + Retry-After; spec pool max 5
     per instance used in race tests; client-style bounded 503 retry.
  3. Lock-past-cutoff test initially flaky: `clock_timestamp()` inside the
     locking SELECT can be evaluated before the lock wait ends, and the
     local JS clock differed from the DB clock by ~0.8s. Kept the separate
     post-lock DB-clock read (spec algorithm) and anchored the test to the
     DB clock.
  4. Vitest fork workers intermittently died at teardown on Windows
     (ERR_IPC_CHANNEL_CLOSED after all tests passed); threads pool crashed
     natively with argon2. `maxWorkers: 1` fixed it: 3 consecutive full
     suite runs exit 0.
- Final: full API suite 48 tests passed (health 3, auth 10, events 13,
  money 3, bookings 10, concurrency 9), repeated 3x green. Concurrency
  cases also passed standalone multiple times.

## Phase 5 — frontend (RED → GREEN)
- RED: 8 component tests failed against stubs.
- GREEN: 8 passed. Fixes found by tests: required Router wrappers in
  tests, RTL cleanup in setup (DOM accumulated across tests), optional
  QueryClient in dialog, exactOptionalPropertyTypes prop typing.
- Build: vite production build succeeds (~153 kB gzip main chunk).

## Phase 6 — E2E & QA
- Playwright (real API + gather_test DB): customer journey (register →
  search → book → history → cancel), admin journey (form create →
  add seats), mobile 390px (no horizontal overflow). Spec bugs found by
  runs: shared registration email across tests, search-debounce race,
  responsive duplicate rows; all fixed in the spec, not by weakening
  assertions. 3/3 passed on final run.
- Coverage (API): all-files lines 82.26% / branches 77.38%; excluding
  entrypoints/scripts/declarative schema: lines 94.20% / branches 78.18%.
- Smoke: 50 concurrent authenticated list requests, 0 errors,
  p50≈891ms p95≈1040ms (pooler latency included; local-only claim).
- axe-core on /login: 1 violation (page-has-heading-one) → fixed to h1.
- agent-browser: admin login + discovery QA; screenshots in
  docs/screenshots/ (Playwright) + agent-browser-discovery.png.

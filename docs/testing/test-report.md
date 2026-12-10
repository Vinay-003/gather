# Test report

Generated from actual runs during development; see `tdd-log.md` for the
per-slice RED→GREEN record embedded in git history.

## Environment
- Node v24.15.0 locally (spec targets Node 22; CI uses Node 22), pnpm 10.15.0
- PostgreSQL 17.12 (Supabase `gather_test`, session pooler
  `aws-1-ap-south-1`) for integration/concurrency tests — real PostgreSQL
  over independent pooled connections; Docker unavailable locally, CI runs
  a Postgres 16 service.
- Tests refuse any database whose name does not end in `_test`.

## Suites (latest full runs)
| Suite | Tests | Result |
|---|---|---|
| API unit + integration (`apps/api`) | 50 (7 files: health 3, auth 10, events 13, money 3, bookings 10, concurrency 9, openapi 2) | all passed, 3 consecutive full runs |
| Web components (`apps/web`) | 8 (auth forms/guards, event card, booking dialog) | all passed |
| Playwright E2E (`apps/web/e2e`, real API + DB) | 3 (customer journey, admin journey, mobile viewport) | all passed |

No skipped critical tests.

## Coverage (API, Vitest v8 provider)
- All files: lines 82.26%, branches 77.38%, functions 91%.
  The total is dragged down by entrypoint/script/declarative files that
  unit tests do not import: `server.ts`, `src/scripts/*` (exercised via
  CLI runs), `schema.ts` (Drizzle declarations), `types.ts`.
- Excluding those: lines 94.20%, branches 78.18%.
- By module (lines): events 97.86%, auth 94.61%, bookings 94.37%,
  shared 91.97%, config 92.85%, db pool 93.93%.
- Branch coverage is just under the 80% aspiration (78.18% excluding
  entrypoints); reported as-is rather than padded with filler tests.

## Concurrency evidence (real PostgreSQL, two app instances / pools)
- 20 buyers × 1 ticket for 10 seats → exactly 10×201, 10×409 after
  bounded 503 retries; invariant `available + confirmed = capacity` holds.
- 2 buyers for the last seat → 1 success.
- 2 concurrent cancels → one 200, one 409, seats restored exactly once.
- Same idempotency key ×10 parallel → one booking, one decrement, one id.
- Concurrent add-seats + bookings + cancel → invariant holds.
- Price update vs booking race → coherent snapshot (total = unit × qty).
- Delete vs booking race → never both deleted and confirmed-booked.
- Injected failure after seat decrement → full rollback (seats unchanged).
- Lock held past event start → booking rejects after release using the
  post-lock DB clock.
Race suite passed standalone and in 3 consecutive full-suite runs.

## Performance smoke (local, remote DB pooler latency included)
- 50 concurrent `GET /api/events` (authenticated): 0 errors,
  p50 ≈ 891 ms, p95 ≈ 1040 ms. Local measurement only — not a production
  capacity claim; the pooler round-trip dominates.

## Accessibility
- axe-core 4.13.0 on the login page: 1 violation found
  (`page-has-heading-one`) — fixed by using a real `<h1>`; re-check in CI
  Phase 7. Manual keyboard/dialog checks via agent-browser: focus ring is
  a global 2px pine outline, Radix dialogs trap and restore focus, Esc closes.

## Browser/visual QA
- Playwright screenshots in `docs/screenshots/` (1440×900 and 390×844):
  discovery, booking dialog, booking confirmed, my bookings, admin list.
- agent-browser session: admin login → discovery rendered with seeded
  catalogue, category filter tabs and pagination visible; no console errors.

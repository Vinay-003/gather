# Test report

## Coverage follow-up

On Node 22.22.2 and PostgreSQL 16.16, the API coverage suite passed
**74 tests** with **92.16% lines** (565/613) and **84.50% branches**
(338/400). The source scope is unchanged. Vitest now enforces the
85% line and 80% branch minimums in the existing CI coverage step.

The added cases cover startup configuration, administrator provisioning
and repeat runs, migration rollback and retry, seed reruns after a
customer booking, login rate-limit recovery, readiness during database
failure, request correlation, search boundaries, and capacity limits.

## Independent audit results

The clean-clone audit used Windows, Node 22.22.2, pnpm 10.15.0,
PostgreSQL 16.16 and actual headed Chromium. The original measurements
below remain as development history.

| Check | Total | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| API unit and real PostgreSQL integration tests | 60 | 60 | 0 | 0 |
| Web component and format tests | 9 | 9 | 0 | 0 |
| Headed Chromium | 10 | 10 | 0 | 0 |
| Independent HTTP and concurrency scenarios | 40 | 40 | 0 | 0 |

Frozen install, lint, format check, typecheck, production build,
empty-database migration, repeated seeding and admin provisioning passed.
`pnpm audit --json` reported zero advisories on the candidate.

Vitest 4.1.12 with V8 reported **82.38% lines, 73.75% branches and
86.11% functions** with the explicit API source include. The baseline
reproduced **82.26% lines and 77.38% branches** with Vitest 3.2.7.
Source mapping changed between tool versions. Neither run met both
planned targets of 85% lines and 80% branches. The CLI smoke tests ran
separately and their coverage was not added to the Vitest result.

See the [independent audit](independent-audit.md), [concurrency
report](concurrency-report.md), [idempotency report](idempotency-report.md),
[headed browser report](browser-e2e-report.md), and
[security audit](security-audit.md). GitHub Actions has no matching run for
the local candidate. The recorded green main run applies to the baseline.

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

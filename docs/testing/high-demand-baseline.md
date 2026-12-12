# High-demand booking baseline

Baseline: `599f560497748fc8a83a4be4265f1b4153adedc0` (GitHub main, including PRs 1–3). Branch: `feature/high-demand-booking`. Measured on 13 December 2026 with Node 22.22.2, pnpm 10.15.0 and isolated local PostgreSQL 16 on loopback.

| Check | Result |
| --- | --- |
| Frozen dependency installation | Passed |
| Lint, formatting, workspace typecheck | Passed |
| API unit and real PostgreSQL integration | 78 passed |
| API coverage | 88.19% lines, 81.88% branches |
| Web component tests | 9 passed |
| Headed Chromium browser journeys | 12 passed |
| Brave click testing | Registration form submitted empty in native Brave; all three validation messages appeared |
| Independent HTTP flows | 40 scenarios passed, 809 HTTP responses across two API processes and isolated PostgreSQL 16.16 |
| Independent curl flows | 30 requests passed for auth, catalogue, admin CRUD and seats, booking replay, history and cancellation |
| Docker Compose | PostgreSQL 16 container healthy; seed succeeded |
| k6 | 2.4.0 installed and version checked; load tests pending |

Commands: `corepack pnpm install --frozen-lockfile`, `corepack pnpm lint`, `corepack pnpm format:check`, `corepack pnpm -r run typecheck`, `corepack pnpm --filter @gather/api exec vitest run --coverage`, `corepack pnpm --filter @gather/web test`, and `corepack pnpm --filter @gather/web exec playwright test --headed`. The database URL pointed to a newly created local test database, never production.

The independent HTTP harness was run from the earlier checkout at `6bc3220`, whose application and package trees match this baseline. It used Node 22.22.2, two server processes and five database connections per process. The JSON evidence is stored locally at `.gather-audit-tools/v2-phase0-http.json`. A separate `curl.exe` pass against the Docker Compose database verified 30 requests, including a two-ticket booking, same-key replay, and cancellation restoring seven available seats. All credentials were disposable local fixtures. The original count of 29 omitted one request; enumeration established 30.

The existing booking service locks the event row before checking replay, the database clock and available seats. It decrements inventory and inserts the price snapshot in one PostgreSQL transaction. A unique user/idempotency key prevents duplicate bookings, including cross-event collisions. Cancellation locks event then booking and restores seats once. The runtime pool bounds acquisition and lock times. Authentication uses short-lived JWTs with roles resolved from PostgreSQL; the browser keeps its token in memory.

The queue must reuse these invariants, preserve direct booking and its replay behavior, and coordinate sale mode changes with the same event lock order. An accepted waiting-room entry is not an inventory reservation. Durable Object ordering and PostgreSQL execution are separate durable states; retries require stable identities, ordered admission, leases with fencing, an outbox and reconciliation. Existing authenticated event responses must not be placed in a public cache.

The Render free service may sleep, so a worker inside the API process cannot guarantee progress while the service is idle. Deployed capacity and distributed recovery remain unverified. All high-demand features must default off until explicitly configured and approved for deployment.

Implementation sequence: establish validated contracts, additive migrations and disabled flags; build the edge and durable waiting room; implement ordered admission and booking execution; add outbox and reconciliation; integrate the UI; then run distributed failure, security, load and release checks. Each phase requires its own tests and acceptance evidence before moving on.

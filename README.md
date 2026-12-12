# Gather

Gather is an event ticket booking system built for the Incubyte software
craftsmanship assessment. Customers discover upcoming events, book tickets
and manage their bookings. Administrators create events, add seats and
manage the catalogue.

Live demo:

- Frontend: https://gather-web-three.vercel.app (Vercel)
- API: https://gather-api-1mgq.onrender.com (Render; `/health/ready`,
  `/api/openapi.json`, Swagger UI at `/api/docs`)
- database: Supabase PostgreSQL (session pooler, Mumbai region)

The Render free instance sleeps when idle: the first request after a
quiet period can take up to a minute to cold-start. The UI surfaces this
as a retryable "database busy" state.

![Discovery on the live site](docs/screenshots/live-discovery.png)

![Booking dialog on mobile](docs/screenshots/booking-dialog-390.png)

## Features

- Registration/login with Argon2id hashing and 30-minute JWTs; database
  role is authoritative on every request (no client-supplied roles).
- Protected event discovery: upcoming-only list, stable ordering,
  search by name/venue/category/date range/price range/free text,
  pagination (default 12, max 50).
- Booking with exact price snapshots (integer paise internally, decimal
  rupee strings on the wire), sold-out and past-event rejection, and
  optional `Idempotency-Key` so retries never double-book.
- Owner-only cancellation before the event starts, exactly once, with
  seats restored atomically. Booking history is per-user.
- Admin: event create/update/delete (soft delete), add seats, admin list
  including past events. Schedule changes and deletion are blocked while
  confirmed bookings exist (see "Assumptions").
- OpenAPI 3.1 document at `/api/openapi.json`, Swagger UI at `/api/docs`.

## Architecture

TypeScript strict ESM pnpm workspace: `apps/api` (Express 5, Drizzle +
`pg`), `apps/web` (React 19 + Vite, Tailwind 4, TanStack Query),
`packages/contracts` (shared Zod DTOs). One stateless API process;
PostgreSQL owns correctness via constraints and row-lock transactions.
Diagrams and module boundaries: [docs/architecture/overview.md](docs/architecture/overview.md).
Decisions: [docs/adr/](docs/adr/) (001–007).

### Concurrency in one paragraph

Booking runs in a single READ COMMITTED transaction: lock the event row
`FOR UPDATE`, check idempotency replay, read `clock_timestamp()` **after**
the lock (the authoritative cutoff), check stock, guarded decrement
(`available_seats >= n AND starts_at > clock_timestamp()`), insert the
booking with the locked row's price, commit. Cancellation locks event
then booking (same order everywhere) and restores seats in the same
transaction. Invariant per event:
`available_seats + Σ(confirmed tickets) = capacity`.
Lock waits time out at 3s and surface as `503 + Retry-After`; the client
retries explicitly, safely with an idempotency key. ADR 002 has the
alternatives considered (optimistic versioning, Redis locks); ADR 007
covers idempotency design including the cross-event collision path.

## Local setup

Prerequisites: Node 22+, pnpm 10.15 (`corepack prepare pnpm@10.15.0 --activate`
or a global install), and PostgreSQL — either the bundled compose file
(`docker compose up -d`, Postgres 16 on port 5433) or any Postgres
instance (the deployment uses Supabase).

```bash
git clone https://github.com/Vinay-003/gather.git
cd gather
corepack pnpm install --frozen-lockfile
docker compose up -d --wait
docker compose exec db createdb -U gather gather_test

# 1. Environment (never commit .env)
cp .env.example .env
# Replace JWT_SECRET with at least 32 random characters.
# The example already points at Compose for development and tests.

# 2. Frontend env
printf 'VITE_API_BASE_URL=http://localhost:4000\n' > apps/web/.env.local

# 3. Build contracts, migrate, seed, create your admin
corepack pnpm --filter @gather/contracts build
corepack pnpm --filter @gather/api run db:migrate
corepack pnpm --filter @gather/api run db:seed
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='<12+ chars>' \
  corepack pnpm --filter @gather/api run admin:create

# 4. Run
corepack pnpm --filter @gather/api run dev    # http://localhost:4000
corepack pnpm --filter @gather/web run dev    # http://localhost:5173
```

### Repair a legacy demo catalogue

The original demo seed set aside seats for `DERBY-2026-02` and `HAMLET-2026`
without recording the corresponding reservations. An operator can repair those
fixtures after confirming `DATABASE_URL` points to the intended database:

```sh
corepack pnpm --filter @gather/api run db:seed --repair-legacy-demo-ledger
```

This mode runs without migrations or catalogue seeding. It locks the matching
event rows and inserts synthetic reservations only when the event metadata and
missing seat count match the original fixtures. Available seats and customer
bookings are preserved. An unexpected fixture is listed as skipped. A database
error rolls back the whole repair, and another run skips already balanced rows.

Notes:

- There is no public admin signup. Admins are provisioned only by the
  CLI above (password from environment). A demo admin exists on the live
  deployment; its password is shared with assessors privately, never
  committed here.
- Login tokens live in React memory only (no localStorage): refreshing
  the page signs you out, by design. Tokens last 30 minutes.

## Tests

```bash
# API + web unit/integration. Use the TEST_DATABASE_URL from the root .env
# or set it explicitly to a disposable PostgreSQL database ending in _test.
corepack pnpm --filter @gather/api test
corepack pnpm --filter @gather/web test

# Browser E2E (builds the web app, migrates/seeds the test DB, starts both servers)
corepack pnpm --filter @gather/web exec playwright install chromium
corepack pnpm --filter @gather/web exec playwright test --headed

# Everything
corepack pnpm run typecheck
corepack pnpm -r run build
corepack pnpm lint
corepack pnpm format:check
```

Latest results, coverage and the race-test evidence:
[docs/testing/test-report.md](docs/testing/test-report.md). Per-slice
RED→GREEN history: git log plus [docs/testing/tdd-log.md](docs/testing/tdd-log.md).
CI (GitHub Actions, Postgres 16 service) runs the same gates on every
push to `main`.

Run the API integration suite and browser suite sequentially when they share a
database. The API suite truncates fixtures, so concurrent runs need separate
test databases. Playwright validates `TEST_DATABASE_URL` before writing data.

## API quickstart

```bash
API=https://gather-api-1mgq.onrender.com

# Register (201 {accessToken, expiresIn, user})
curl -s $API/api/auth/register -H 'content-type: application/json' \
  -d '{"displayName":"Asha Rao","email":"asha@example.com","password":"correct-horse-42"}'

TOKEN=<accessToken from above>

# Discover upcoming events
curl -s "$API/api/events?page=1&pageSize=12" -H "Authorization: Bearer $TOKEN"

# Search (q matches name OR venue; filters AND together)
curl -s "$API/api/events/search?q=jazz&category=CONCERT" -H "Authorization: Bearer $TOKEN"

# Book 2 tickets — reuse the same Idempotency-Key to retry safely
curl -s $API/api/events/<event-id>/book -X POST \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H "Idempotency-Key: 3f8a2f6a-9c9a-4b1d-8e5a-2b7c9d0a1f2e" \
  -d '{"tickets":2}'

# Cancel (owner only, before start)
curl -s $API/api/bookings/<booking-id>/cancel -X POST \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
```

Full contract: Swagger UI at `/api/docs` on the API host.

## Security and design assumptions

- Passwords: Argon2id (19 MiB, 2 iterations). Login failures are generic
  and timing-equalized with a dummy hash. Auth attempts are limited
  per IP+email in-process (bounded; multi-instance deployments need a
  shared store — documented limitation).
- JWTs: HS256, 30-minute TTL, iss/aud/sub/iat/exp, algorithm allowlist.
  The role used for authorization always comes from the current DB row.
- Helmet headers, exact CORS allowlist (no wildcard), 32 KB JSON body
  cap, strict unknown-field rejection, parameterized SQL, LIKE-wildcard
  escaping for search. Errors use one envelope
  `{error:{code,message,details?,requestId}}` and never leak internals.
- Tables are revoked from Supabase `anon`/`authenticated`; the browser
  never talks to the database. Migrations are applied explicitly with
  the migration credential, never automatically on boot.
- Assumptions beyond the assessment text (ADR 005): soft deletion with
  event codes never reusable; deletion and schedule changes blocked
  while confirmed bookings exist; past events can't be edited or gain
  seats. Times are stored UTC and displayed in Asia/Kolkata with an
  explicit "IST" label; currency is INR throughout. No payments are
  processed — a booking is a confirmed reservation.

## Deployment

- **Supabase** PostgreSQL 17: `postgres` database for production,
  `gather_test` for integration tests. Session pooler
  (`aws-1-ap-south-1`), TLS verified. Runtime pool max 5 per instance.
- **Render** free web service `gather-api` (Singapore): build installs
  the frozen lockfile and builds contracts+API; start runs the compiled
  server on `0.0.0.0:$PORT`; health check `/health/ready`. Secrets
  (`DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGINS`) are set as service env
  vars, never in the repo. Free tier sleeps when idle (cold starts).
- **Vercel** static SPA `gather-web`: workspace build, output
  `apps/web/dist`, SPA fallback rewrite, `VITE_API_BASE_URL` points at
  the Render HTTPS origin. Production CORS origin is allowlisted
  exactly on the API.
- **CI/CD:** GitHub Actions on push/PR (frozen install, typecheck,
  build, API tests with coverage on a Postgres 16 service, web tests,
  Playwright Chromium). The audit candidate adds lint and format checks.
  Its GitHub Actions run and production release await authorization.
  The URLs above refer to the previously deployed baseline.

## My AI Usage

Tools used:

- **Codex** — mapped the implementation with local Graphify extraction,
  audited a separate checkout, ran real PostgreSQL and headed Chromium
  tests, wrote regressions before fixing verified defects, and updated
  dependencies. The audit found cases missing from the original suites,
  including a cancellation cutoff race and a lost booking response.
  The [independent audit](docs/testing/independent-audit.md) records the
  evidence. The full Codex conversation is listed for export below.
- **Muse Ember 1.1 Free, via OpenCode** — the agent that executed
  this implementation inside the session whose export belongs in
  `prompts/` (see below).
- Agent skills loaded from the local skill registry
  (`~/.agents/skills/`): unslop (UI de-slopping/scan), design-taste-frontend,
  frontend-design, api-and-interface-design, architecture-patterns,
  security-and-hardening, test-driven-development,
  accessibility-engineering, agent-browser, supabase — plus the
  supplied planning documents in `incubyte-plan/` (01–05), which fixed
  the architecture, API contract, design system and execution phases
  before any code was written. Where a skill's generic guidance
  conflicted with the supplied specification (e.g. taste skill's
  marketing-page rules vs. the app UI spec in 03-ui.md), the
  specification won and the deviation is noted in `docs/progress.md`.
- CLIs used by the agent: git/SSH (GitHub), Supabase CLI (project link,
  migrations, seeding), Vercel CLI and Render API (deploys), Playwright
  and agent-browser (E2E/visual QA, screenshots).

How it was used, concretely:

- Read the assessment PDF and all five planning documents first; wrote
  the Phase 0 environment report (tool versions, missing Docker,
  Supabase `gather_test` database created instead for real-PostgreSQL
  tests while CI uses a Postgres 16 service).
- Implemented phase by phase (schema/health → auth → events → bookings
  → frontend → E2E → deploy → docs) with test-first commits: failing
  tests were run and committed before the code that passes them, so
  `git log` shows genuine RED→GREEN pairs with this tool credited as
  co-author on AI-assisted commits. The agent ran the suites, fixed
  the bugs they exposed (router mounting, transient-error mapping to
  503, DB-clock placement relative to row locks, CI secret handling,
  clean-clone typecheck ordering) and recorded commands/results in
  `docs/testing/tdd-log.md` — including a flake observed once in the
  API suite and a harness IPC workaround, not hidden.
- Generated the UI to the supplied design system (tokens, Georgia
  display face, original local SVG category artwork — no remote images),
  ran the unslop scanner (score 21/100 "traces"; remaining hits
  documented as false positives), axe-core (one h1 violation found and
  fixed), Playwright journeys and agent-browser visual QA, capturing
  the screenshots in `docs/screenshots/`.
- Deployed for real: applied the production migration, seeded the
  fictional catalogue, provisioned the demo admin via the CLI,
  created the Render service and Vercel project, and smoke-tested the
  live register → discover → book → cancel flow.

What the human did:

- Authored/collected the planning documents and assessment, created
  the accounts and Supabase project, supplied credentials through the
  local (gitignored) `.env`, and set the working constraints
  (follow the plan, TDD with real commits, ask only on blockers).
- The human owns reviewing this code before submission and must be
  able to explain it in the craft interview; `docs/interview-notes.md`
  is a starting point, not a substitute for reading the code.

Reflection: the agent is effective at holding a long specification in
mind and producing volume quickly, and at making its work checkable
(tests, logs, commits). Its failure mode is confident plausibility —
several subtle bugs (DB-clock evaluation timing, pooler session limits,
test-secret drift between local and CI) only surfaced because tests ran
against real PostgreSQL and a real CI runner. The process that worked
was: trust nothing the agent merely asserts; require a command output,
a commit, or a live URL for every claim. AI usage should be disclosed
exactly this way, including the parts that went wrong.

## AI history

See `prompts/README.md`. It records the sessions that produced this
repository and the export/share links for them. If an export is
missing there, treat that as an open action for the human author —
summaries are not a substitute and were not fabricated here.

## Tradeoffs and future work

- Hot-event writes serialize on one row lock by design; throughput
  scales by replicas for reads, not for writes to the same event.
- Cursor pagination, trigram search, distributed rate limiting and
  metrics (lock wait, pool saturation) are the natural next steps,
  each to be added when measured necessary — see ADRs.
- The auth attempt limiter is in-process; a shared store is needed
  before running multiple API replicas.

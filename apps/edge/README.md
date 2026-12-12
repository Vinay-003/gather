# Gather edge gateway

Copy `.dev.vars.example` to `.dev.vars`, match the local API JWT settings,
then run `corepack pnpm --filter @gather/edge dev` from the monorepo root.
`corepack pnpm --filter @gather/edge test` runs tests in the local Workers
runtime. The edge build is a Wrangler dry run.

## Traffic protection

`RATE_LIMIT_ENABLED` defaults to `false`. When enabled, the gateway uses the
Workers rate-limit bindings configured in `wrangler.jsonc`. Login and
registration use Cloudflare's connection IP. Protected operations primarily
use the verified user UUID, with a higher secondary cap on the connection IP.
Each operation has its own counter. These initial thresholds are tuning
values for the local implementation.

| Operation | Requests per 60 seconds |
| --- | ---: |
| Login or register | 20 each |
| Waiting room join | 10 |
| Waiting room status and recovery | 45 combined |
| Direct booking or cancellation | 20 each |
| Admin event list, create, update, delete or add seats | 45 each |
| Secondary IP cap for each authenticated operation above | 3,000 |

A rejected request returns `429 RATE_LIMITED` with `Retry-After: 60`. A missing
or failed binding returns `503 TEMPORARILY_UNAVAILABLE` with
`Retry-After: 2`. The gateway does not rely on IP forwarding headers supplied
by callers. An unrecognized connection IP uses one shared fallback bucket for
unauthenticated requests. Authenticated requests still use their subject limit.

Cloudflare's counters are approximate and per location. A burst can exceed
the configured limit. Queue capacity and execution ordering require their own
durable checks. Rate-limit namespace IDs are account-scoped and must remain
distinct from other rate limits in the account. Wrangler 4.36 or later supports
the bindings, and local development simulates them without touching cloud
state. [Workers rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
· [Local binding support](https://developers.cloudflare.com/workers/local-development/bindings-per-env/)

## Waiting room

The gateway starts with `HIGH_DEMAND_BOOKING_ENABLED=false`. To test a
waiting room locally, enable the flag in `.dev.vars` and configure a queued
sale in local PostgreSQL. The Worker reads the current sale through the
authenticated Express API and sends the verified user and sale generation
to the corresponding SQLite Durable Object. It returns a waiting entry
only after the Object persists it. Admission and booking execution are
separate phases. Express rejects new direct bookings for a current queued sale
after locking the event; existing booking retries remain recoverable. Sale mode
transitions must acquire the same event lock. Do not enable this flow in
production until the complete execution path and transition protocol are ready.

For new joins outside local development, enable Turnstile with
`TURNSTILE_ENABLED=true` and provide the secret, expected hostname, and
action for the intended frontend. Store the secret as a Worker secret in
a hosted environment. A local run can explicitly disable Turnstile only when
the Worker URL and both configured origins use loopback hosts. Status and existing
join recovery need authentication without a new challenge. Internal service
routes remain closed until their authenticated handlers are implemented.

Before enabling sale updates or generation changes, coordinate a versioned
join fence and drain barrier between the origin and Durable Object. The
gateway currently reads the active sale before verification, so that
snapshot can become stale before an entry is persisted. Status only reads
the current generation. Add authenticated older-generation recovery before
replacing a generation with unresolved entries.

The current response recommends polling every 15 seconds near the admission
cursor and 30 seconds farther away. Before high-volume testing, add client
jitter and account for both the origin authorization and Durable Object read;
these suggestions do not enforce a global load limit.
Siteverify protects new joins, and retries reuse a verification identifier.
Cloudflare documents eventually consistent token reuse detection. Strict
binding of a challenge to a single authenticated intent requires a
server-issued intent binding or durable replay tracking.

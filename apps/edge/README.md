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

The waiting-room route currently returns `503` when no waiting room is
available. Turnstile verification will be connected to the real join handler
so the stub cannot consume a single-use challenge. Waiting-room status and
recovery polls do not require another challenge. Internal service routes
stay closed until their authenticated handlers are implemented.

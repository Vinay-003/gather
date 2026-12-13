# Local k6 workloads

The manually triggered **Distributed concurrency tests** workflow starts a
disposable PostgreSQL service, local API and Wrangler, registers three test
customers, runs a short discovery stage followed by a three-customer queued
sale, and verifies the database inventory invariant. It uses fixed loopback
addresses and disposable test credentials; it does not target hosted services.
Both k6 workloads disable redirects as well as rejecting non-loopback URLs.
This small CI smoke scenario is not a 300-user load test or a capacity claim.

`gather-sale.js` exercises a full queued sale against loopback services. Set
`EVENT_ID` for a disposable sale and `TOKENS_FILE` to a JSON array containing at
least `USERS` distinct disposable bearer tokens (default 300). Each user joins
once and polls to confirmation, rejection or `MAX_POLLS`; `WORKLOAD=mixed` adds
catalogue reads. Set `VUS`, `POLL_SECONDS`, `MAX_POLLS` and `MAX_DURATION` for
the scenario. Check `sale_confirmed`, `sale_rejected`, `sale_unresolved`,
`sale_rate_limited`, latency and the database inventory invariant after each
run. This workload creates real bookings, so use isolated data. Its full-stack
execution remains unverified; k6 script inspection alone is not a capacity result.

`gather-queue.js` accepts `WORKLOAD=discovery|join|status`. It uses a constant
arrival rate, tracks 2xx, 429 and 5xx responses, and records operation latency.
The script rejects non-loopback `BASE_URL` values. Start with `discovery`; join
and status require an open disposable sale and an authenticated local fixture.

Set `TEST_DATABASE_URL` to a dedicated database ending in `_test` when creating
fixtures. For load, provide disposable bearer tokens in `TOKENS_FILE` as a JSON
array. A single `AUTH_TOKEN` is supported for a smoke test, but it remains one
user even when many virtual users repeat requests. This does not measure
distinct-user capacity. The join workload uses a stable idempotency key per VU
and therefore measures repeat/recovery traffic for each supplied identity.

Example PowerShell smoke test:

```powershell
$env:BASE_URL = 'http://127.0.0.1:8787'
$env:WORKLOAD = 'discovery'
$env:RATE = '1'
$env:DURATION = '10s'
& 'C:\Program Files\k6\k6.exe' run tests/load/gather-queue.js
```

Escalate arrival-rate runs gradually. These stages target total iterations for
one selected workload; a join iteration can make two HTTP requests (join and
status), so report both iteration and request counts:

| Approximate iterations | RATE per second | DURATION |
| ---: | ---: | ---: |
| 100 | 10 | 10s |
| 500 | 50 | 10s |
| 1,000 | 100 | 10s |
| 5,000 | 100 | 50s |
| 10,000 | 100 | 100s |
| 25,000 | 250 | 100s |
| 50,000 | 500 | 100s |
| 100,000 | 1,000 | 100s |

For each step set `PRE_ALLOCATED_VUS` based on the observed iteration duration,
set `MAX_VUS` with bounded headroom, and inspect dropped iterations. Stop if
inventory or FIFO invariants fail, requests disappear, or database/host resource
use threatens the test machine. Do not jump to a later stage when the previous
stage has not completed and been checked. Run heavy scenarios only with local
Wrangler and isolated local PostgreSQL. Local throughput does not predict
Cloudflare, Render, Supabase or Vercel production capacity.

This script currently covers event discovery and repeat joins/status. It does
not yet drive admission delivery, booking execution, mixed traffic, 300-seat
full edge-to-booking sales, overload recovery or 100,000 distinct users. The
300-seat booking execution test is separately in `apps/api/tests/queue-capacity.test.ts`.

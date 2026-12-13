# High-demand booking operations

High-demand features are disabled unless `HIGH_DEMAND_BOOKING_ENABLED` and the
specific worker flags are enabled. Do not turn them on until the coordinator,
sale-generation drain and the complete queued booking journey have passed the
release gates in the architecture plan. A waiting-room entry alone is not a
seat reservation.

## Health checks

- `GET /health/live` reports only whether the API process responds. It does not
  query PostgreSQL.
- `GET /health/ready` checks PostgreSQL with a bounded `SELECT 1`. It does not
  establish that booking, admission or outbox workers are enabled or making
  progress.
- `GET /api/admin/operations/health` requires an authenticated current ADMIN
  account. It reports database reachability, worker flag and expiring heartbeat,
  admission availability, queue depth, sold-out sale count, outbox backlog and
  local pool counts. It omits user identifiers and tokens. It does not certify
  the Cloudflare alarm, Durable Object state or cross-system generation fence.

Use the protected endpoint to distinguish process, database and worker health.
Treat a missing or expired worker heartbeat as unavailable. The `admission`
field describes API-side admission flags only; actual admission is driven by
the Durable Object alarm when `ADMISSION_ALARM_ENABLED` is set on the Worker,
so confirm edge health from the Worker deployment as well.

Per-sale detail is available to admins at
`GET /api/admin/events/:id/queue-metrics`: admitted-request counts by status,
oldest unresolved age, retries, expired leases, last-minute admission and
completion counts, outbox backlog, inventory version, any sold-out cutoff, and
the unfenced transition ID while a drain is in progress. Waiting-room depth
stored only in the Durable Object, database lock-wait time, and FIFO-violation
counters are not measurable from PostgreSQL snapshots and are not reported.

## Sold-out cutoff and reopening

When PostgreSQL authoritatively observes zero seats — either the execution
transaction that drains the last seat or a signed sale-authority snapshot —
it records `sale_status='SOLD_OUT'`, `sold_out_cutoff_sequence` (the admission
cursor at that moment), and `sold_out_inventory_version`, and publishes an
`INVENTORY_CHANGED` outbox event carrying the cutoff, all under the event row
lock. Before the Durable Object marks a bounded batch of non-admitted entries
`REJECTED / INSUFFICIENT_SEATS`, PostgreSQL authorizes a durable batch grant
under the event and sale locks while inventory is zero and the cutoff version
is current. Exact grant retries remain valid after restock. Already-admitted
requests still drain through PostgreSQL.

A cancellation or seat addition commits under the same event lock, bumps the
inventory version, and — inside the sale window with no open transition —
reopens the sale. A stale cutoff cannot receive a new batch grant after the
restock, even when its inventory notification is delayed. Entries that already
received a definitive terminal rejection are not converted into bookings;
reopening serves the remaining non-terminal entries and any new sale
generation the admin opens afterwards.

## Operational response

### Pause a sale

Use the approved admin sale-transition control. The coordinator pauses the
sale in PostgreSQL, persists a drain intent in the Durable Object (new joins
stop; replay of accepted entries still works), pumps accepted admissions
through the signed internal endpoint, and only then records the signed
zero-entry fence proof and creates the successor sale in `DRAFT`. A join that
was already in flight when the pause committed may still be accepted into the
old generation; it is drained like every other accepted entry and blocks the
fence until it resolves. If the coordinator returns `409
TRANSITION_NOT_DRAINED`, retry the same transition ID later: the Durable
Object alarm keeps pumping accepted entries between attempts. Do not edit
PostgreSQL rows by hand or claim the drain succeeded from a caller-supplied
count. The admin sale panel exposes the unfenced transition ID in queue
metrics; use its "Retry transition drain" action (same transition ID) after a
`409 TRANSITION_NOT_DRAINED`, rather than starting a new transition.

### Admin sale lifecycle

Admins configure a sale only while it is a `DRAFT`
(`PUT /api/admin/events/:id/sale`), open it with the current generation
(`.../sale/open` → `WAITING_ROOM_OPEN` before the opening time, otherwise
`SALE_OPEN`), and close an open sale with `.../sale/close`. Pausing is the
generation-transition flow above; there is no direct resume, because the
Durable Object drain intent is irreversible by design — after the fence, the
successor sale starts as a draft the admin can configure and open. The
randomized pre-sale policy is rejected until implemented; strict FIFO only.

### Stuck queue or missing booking result

1. Check `/health/ready`, then the ADMIN operations health endpoint.
2. Compare queue depth, worker heartbeat, oldest outbox age, and Durable Object
   entry status.
3. For an uncertain admission delivery, retry the same durable admission ID
   using a fresh signed transport nonce; do not advance FIFO manually.
4. For a missing result, inspect the booking request and outbox record by their
   opaque IDs in protected logs/database tooling. Retry the same outbox event.
   The recipient deduplicates event IDs and returns its prior acknowledgment.
5. Preserve an unresolved earlier request as the queue head. Never delete or
   skip it to make later work progress. Escalate to the service owner if status
   cannot be reconciled.

### Database outage or Render restart

Keep the feature flags off or pause new sale admission at the edge. PostgreSQL
is authoritative for bookings and inventory; Durable Object persistence does
not reserve seats. After recovery, verify `/health/ready`, worker heartbeat,
expired leases, request order and outbox backlog before resuming. Render Free
can sleep and delay processing; a durable request does not guarantee immediate
execution.

### Durable Object or free-tier quota failure

Fail closed for new joins and admission. Return retry guidance, preserve already
accepted entries, reduce client polling and wait for provider service recovery.
Do not reset the object or recreate a sale generation while entries remain
unresolved. Track Cloudflare, Render, Supabase and Vercel usage in their provider
dashboards; the documented free quotas are shared limits, not per-sale capacity
guarantees.

### Rotate internal service credentials

Provision a new independent random key for each direction and environment.
Configure the receiver with both current and next key IDs, deploy it, then
switch the sender. Confirm signed admission and result delivery using disposable
fixtures, remove the old key only after retries have drained, and never print
keys, signatures or complete authorization headers in logs.

## Load testing

The scripts under `tests/load` refuse non-loopback `BASE_URL` values. Start with
`RATE=1`, then 5, 10 and 25 requests/second for a short duration. Increase only
when inventory, FIFO, dropped iterations and service health remain correct.
`WORKLOAD=discovery` measures authenticated event reads; `join` measures repeated
join/recovery calls for the supplied identities; `status` measures queue polls.
One static `AUTH_TOKEN` represents one identity, regardless of request count.
For distinct users, provide a JSON array of pre-provisioned test tokens through
`TOKENS_FILE`. Record requests, accepted/429/5xx counts and p50/p95/p99 from k6.

Never run a heavy test against Vercel, Render, Supabase production, or a live
Cloudflare Worker. Stop if the database target is not a dedicated `_test`
database, inventory becomes negative, FIFO fails, accepted entries disappear,
or the load generator drops iterations. The checked-in k6 script does not itself
seed users or sales and has not been used to claim production capacity.

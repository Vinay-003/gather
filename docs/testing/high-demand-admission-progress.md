# Admission and internal authentication: progress

As of 13 December 2026, admission and execution remain incomplete and the
high-demand feature is disabled by default. The Durable Object persists one
FIFO delivery head and can recover that same admission ID after eviction or a
sale pause. PostgreSQL separately validates contiguous admission order under
event and sale locks and returns the original request for an exact retry.

The Express internal admission endpoint authenticates the raw bounded body with
HMAC and claims the transport nonce in the same transaction as the admission.
Real local curl requests against Express and disposable PostgreSQL verified a
valid request, rejection of a repeated nonce and a tampered body, and a fresh
nonce retry returning the same booking-request ID. Database inspection found one
request and unchanged inventory. Endpoint tests additionally cover concurrent
nonce replay and transaction rollback. Workspace lint, format and typecheck
passed after integration.

These checks do not yet prove Durable Object-to-PostgreSQL delivery or a booking.
Delivery scheduling, outbox reconciliation, execution leases and fencing,
nonce cleanup scheduling, internal traffic protection and a full queued browser
journey still need implementation and verification. A sale-generation fence and
recovery of earlier-generation entries are prerequisites for mode transitions.

Subsequent local verification: 120 API tests passed against PostgreSQL, 36 edge
runtime tests passed, and workspace typecheck, lint and formatting passed. A
local PostgreSQL outbox sender delivered a seeded result to Wrangler and SQLite;
after a deliberately lost acknowledgment, a retry preserved the same confirmed
booking and marked the message delivered. This was not an end-to-end booking
test. A worker fairness regression also verified that 32 locked sales do not
indefinitely hide a later eligible sale. Automatic admission, sale transition
fencing and the full queued booking result journey remain incomplete.

On 13 December, the API suite passed 128 tests (including fresh and populated
migration paths), the edge Worker suite passed 40 tests, the web component suite
passed 10 tests, and 12 headed Chromium regression journeys passed. Workspace
typecheck, lint and formatting passed. These browser journeys still exercise the
existing direct booking flow. A separate headed Chromium test now covers the
queued customer UI through local Express, Wrangler and a real Durable Object:
registration, event selection, join (202), status (200), WAITING position 1,
mobile overflow and axe accessibility checks passed. It does not yet execute a
booking or receive a result notification through an alarm-driven admission.
Wrangler persistence is isolated per E2E run so the position assertion remains
repeatable.

Fail-closed alarm groundwork is committed: a new join can arm a future advisory
wakeup before its SQLite entry is acknowledged. The handler intentionally does
not dispatch work. The generation drain coordinator and trusted readiness fence
are still required before enabling automatic admission.

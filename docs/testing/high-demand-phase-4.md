# Phase 4 waiting-room foundation: verification in progress

The high-demand feature remains disabled. The SQLite Durable Object stores FIFO
entries for an event and sale generation. This foundation does not yet admit or
execute bookings; a waiting entry is not a seat reservation.

Local checks on 13 December 2026:

- 28 Worker-runtime tests passed, including real Durable Object SQLite ordering,
  duplicate joins, isolation, eviction and recovery, plus gateway and security checks.
- 81 API tests passed against an isolated PostgreSQL database. The authenticated
  sale lookup was additionally checked against replaced generations and deleted events.
- Nine web and ten contract tests passed; workspace typecheck, lint and format passed.
- Twelve headed Chromium regression journeys passed against local services.
- Independent curl checks against Wrangler, Express and disposable PostgreSQL
  covered authentication, ordered joins, retry, conflict, status, sale-generation
  isolation and unchanged seats and booking history. After a complete Wrangler
  process restart using the same SQLite persistence directory, three entries kept
  their IDs and positions and a fourth joined at position 4.
- After the body timeout fix, a separate local Wrangler curl and raw TCP pass
  confirmed join, replay, status and authentication against a mock origin;
  oversized and stalled sale responses and a stalled upload returned 503. The
  two stalled streams timed out in about 12 seconds. This pass did not test
  PostgreSQL or hosted Turnstile.
- Native Brave: a disposable customer registered, opened the catalogue and
  selected a fixture event. A temporary same-origin local test page then used
  browser Fetch across CORS to join (202), replay (200, same entry) and read
  status (200, same entry and position). This tested browser network behavior;
  the actual waiting-room user interface is a later phase.

Before rollout, complete admission and execution,
stable delivery and reconciliation, and recovery of unresolved older-generation
entries. Sale changes require a versioned join fence and drain protocol. Polling
guidance reduces request frequency but does not itself enforce a global load limit.
The origin now rejects new direct bookings for a queued sale under the event lock;
future sale transitions must take that lock as well.
Alarms, backpressure and end-to-end queued bookings depend on the admission phases,
so this phase has not yet met its full acceptance criteria.

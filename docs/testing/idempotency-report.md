# Booking idempotency

The optional `Idempotency-Key` is a UUID scoped to the authenticated user. One unique PostgreSQL index enforces the scope. Same user, event, and quantity return HTTP 200 and the current saved booking representation. A different event or quantity returns HTTP 409. A valid replay after cancellation returns `CANCELLED`. A valid replay after the event starts returns the saved booking, because replay is evaluated before the new-booking cutoff. Without a key, each successful request is an independent purchase.

The React booking dialog separates a new purchase from a retry. A confirmed request clears the saved intent. When the response is uncertain, the same signed-in session keeps the event ID, quantity, and key. Reopening the dialog restores the retry state and locks the quantity. A new tab or browser reload starts a separate session because Gather uses memory-only authentication.

| Scenario | Test and expected evidence |
|---|---|
| I01, I07 | Buy the last two seats and replay from the other API process. HTTP 201 followed by 200, same ID and one decrement. |
| I02 | Send 10, 20, and 50 same-key requests across two processes. One 201, all other successful responses 200, one ID and one decrement. |
| I03, I04 | Reuse the same key with a different quantity or event. HTTP 409. |
| I05 | Concurrent cross-event collision. One 201 and one 409, with unchanged inventory and zero bookings on the losing event. Five repetitions. |
| I06 | Two users use the same key independently. Two owned bookings, distinct IDs. |
| I08, I09 | Replay after cancelling and again after the event starts. Same cancelled booking and restored inventory. |
| I10 | A loopback proxy forwards the real request, verifies HTTP 201, then drops the connection. Same-key replay on the other API returns 200 with the same ID and retains one booking. |
| I11 | A repository fault after the real decrement rolls the transaction back. Retrying the same key on the second app books once. |
| I12 | Two unkeyed requests yield two different IDs. |
| I13 | Empty, malformed, and oversized keys return validation failures. |
| I14 | A headed Chromium route forwards a booking to the real API, captures HTTP 201, and drops the browser's response. The reopened dialog resends the exact key and quantity. The real API replies 200 and history shows one booking. |

The executable HTTP evidence is `apps/api/tests/http-audit.mjs`. It stores synthetic booking IDs, per-request statuses and times, and before/after database states. The headed evidence is `apps/web/e2e/audit-booking.spec.ts`. See the concurrency and browser reports for the final run and evidence locations.

The local transport-loss test exercised a committed database write followed by an HTTP disconnect. It did not force a disconnect at the exact instant PostgreSQL acknowledges COMMIT. The keyed recovery rules still apply to uncertain outcomes. Rapid repeated attempts and separate browser contexts are covered by the HTTP same-key and headed last-seat tests, with cross-tab recovery in the same account remaining a separate behavior from same-session recovery.

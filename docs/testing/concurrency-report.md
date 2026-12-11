# Real PostgreSQL concurrency report

The final clean-clone run used Node v22.22.2 and PostgreSQL 16.16. Two independent compiled API processes each had their own five-connection pool. The driver used TCP HTTP requests with a shared start barrier and directly queried the database afterward.

Run the harness against a fresh loopback PostgreSQL database ending in `_http_test`. Migrate that database, build the API, and run `node apps/api/tests/http-audit.mjs` with the explicit `TEST_DATABASE_URL`. The harness emits JSON containing every status, latency, synthetic booking ID, and before/after event state without printing tokens, credentials, or database URLs.

The database assertion is `available + confirmed = capacity`, with nonnegative bounded stock, exact snapshot totals and no duplicate non-null keys for one user. Confirmed refers to ticket quantity. Rejected events are checked for state changes.

| Scenario | HTTP responses | 2xx | 409 | 503 | Other expected 4xx | Unexpected 5xx | p50/p95/p99/max ms | Final inventory outcomes |
|---|---:|---:|---:|---:|---:|---:|---|---|
| HTTP authentication, role enforcement, and event contract | 27 | 7 | 2 | 0 | 18 | 0 | 5/45/-/89 | 4/0/4 → 4/0/4 |
| C01 round 1 | 20 | 10 | 10 | 0 | 0 | 0 | 94/136/-/139 | 10/0/10 → 0/10/10 |
| C01 round 2 | 20 | 10 | 10 | 0 | 0 | 0 | 81/100/-/102 | 10/0/10 → 0/10/10 |
| C01 round 3 | 20 | 10 | 10 | 0 | 0 | 0 | 65/87/-/89 | 10/0/10 → 0/10/10 |
| C01 round 4 | 20 | 10 | 10 | 0 | 0 | 0 | 61/80/-/82 | 10/0/10 → 0/10/10 |
| C01 round 5 | 20 | 10 | 10 | 0 | 0 | 0 | 65/81/-/84 | 10/0/10 → 0/10/10 |
| C02 round 1 | 100 | 10 | 90 | 0 | 0 | 0 | 212/292/299/301 | 10/0/10 → 0/10/10 |
| C02 round 2 | 100 | 10 | 90 | 0 | 0 | 0 | 192/264/271/274 | 10/0/10 → 0/10/10 |
| C02 round 3 | 100 | 10 | 90 | 0 | 0 | 0 | 167/224/229/230 | 10/0/10 → 0/10/10 |
| C02 round 4 | 100 | 10 | 90 | 0 | 0 | 0 | 155/209/212/213 | 10/0/10 → 0/10/10 |
| C02 round 5 | 100 | 10 | 90 | 0 | 0 | 0 | 139/203/208/209 | 10/0/10 → 0/10/10 |
| C03 last seat round 1 | 2 | 1 | 1 | 0 | 0 | 0 | 6/7/-/7 | 1/0/1 → 0/1/1 |
| C06 concurrent cancellation round 1 | 3 | 2 | 1 | 0 | 0 | 0 | 9/10/-/10 | 4/0/4 → 4/0/4 |
| I05/C16 cross-event collision round 1 | 2 | 1 | 1 | 0 | 0 | 0 | 6/8/-/8 | 5/0/5 → 3/2/5; 5/0/5 → 5/0/5 |
| C03 last seat round 2 | 2 | 1 | 1 | 0 | 0 | 0 | 5/6/-/6 | 1/0/1 → 0/1/1 |
| C06 concurrent cancellation round 2 | 3 | 2 | 1 | 0 | 0 | 0 | 7/8/-/8 | 4/0/4 → 4/0/4 |
| I05/C16 cross-event collision round 2 | 2 | 1 | 1 | 0 | 0 | 0 | 6/6/-/6 | 5/0/5 → 3/2/5; 5/0/5 → 5/0/5 |
| C03 last seat round 3 | 2 | 1 | 1 | 0 | 0 | 0 | 6/7/-/7 | 1/0/1 → 0/1/1 |
| C06 concurrent cancellation round 3 | 3 | 2 | 1 | 0 | 0 | 0 | 8/9/-/9 | 4/0/4 → 4/0/4 |
| I05/C16 cross-event collision round 3 | 2 | 1 | 1 | 0 | 0 | 0 | 5/7/-/7 | 5/0/5 → 5/0/5; 5/0/5 → 3/2/5 |
| C03 last seat round 4 | 2 | 1 | 1 | 0 | 0 | 0 | 5/5/-/5 | 1/0/1 → 0/1/1 |
| C06 concurrent cancellation round 4 | 3 | 2 | 1 | 0 | 0 | 0 | 7/8/-/8 | 4/0/4 → 4/0/4 |
| I05/C16 cross-event collision round 4 | 2 | 1 | 1 | 0 | 0 | 0 | 6/6/-/6 | 5/0/5 → 3/2/5; 5/0/5 → 5/0/5 |
| C03 last seat round 5 | 2 | 1 | 1 | 0 | 0 | 0 | 6/6/-/6 | 1/0/1 → 0/1/1 |
| C06 concurrent cancellation round 5 | 3 | 2 | 1 | 0 | 0 | 0 | 6/7/-/7 | 4/0/4 → 4/0/4 |
| I05/C16 cross-event collision round 5 | 2 | 1 | 1 | 0 | 0 | 0 | 6/7/-/7 | 5/0/5 → 5/0/5; 5/0/5 → 3/2/5 |
| I02/C05 10 same-key requests | 10 | 10 | 0 | 0 | 0 | 0 | 19/30/-/30 | 5/0/5 → 3/2/5 |
| I02/C05 20 same-key requests | 20 | 20 | 0 | 0 | 0 | 0 | 28/43/-/44 | 5/0/5 → 3/2/5 |
| I02/C05 50 same-key requests | 50 | 50 | 0 | 0 | 0 | 0 | 73/114/-/117 | 5/0/5 → 3/2/5 |
| I01/I03/I04/I06/I07/I08/I09/I12/I13 replay contract | 13 | 8 | 2 | 0 | 3 | 0 | 4/6/-/6 | 2/0/2 → 2/0/2; 5/0/5 → 2/3/5 |
| I10 real upstream commit with lost response | 2 | 2 | 0 | 0 | 0 | 0 | 5/6/-/6 | 5/0/5 → 3/2/5 |
| C04/C07/C08/C20 mixed inventory and discovery | 18 | 16 | 2 | 0 | 0 | 0 | 25/34/-/34 | 7/0/7 → 3/6/9; 7/0/7 → 3/6/9 |
| C09 price versus booking | 2 | 2 | 0 | 0 | 0 | 0 | 5/6/-/6 | 5/0/5 → 3/2/5 |
| C10 deletion versus booking | 2 | 1 | 1 | 0 | 0 | 0 | 6/7/-/7 | 5/0/5 → 4/1/5 |
| C11 reschedule versus booking | 2 | 1 | 1 | 0 | 0 | 0 | 5/5/-/5 | 5/0/5 → 4/1/5 |
| C13 booking lock wait past start | 1 | 0 | 1 | 0 | 0 | 0 | 1411/1411/-/1411 | 5/0/5 → 5/0/5 |
| C14 cancellation lock wait past start | 2 | 1 | 1 | 0 | 0 | 0 | 4/1421/-/1421 | 5/0/5 → 3/2/5 |
| C17 lock timeout and safe retry | 2 | 1 | 0 | 1 | 0 | 0 | 9/3008/-/3008 | 5/0/5 → 4/1/5 |
| C18 saturated five-connection runtime pool recovers | 21 | 1 | 0 | 20 | 0 | 0 | 5039/9058/-/12031 | 20/0/20 → 19/1/20 |
| C19 terminate a waiting transaction backend and retry with its key | 2 | 1 | 0 | 1 | 0 | 0 | 9/10/-/10 | 5/0/5 → 4/1/5 |

Inventory cells show available / confirmed / capacity before and after. The p99 column is reported for samples of at least 100 responses. HTTP counts include deliberate failures and subsequent retries. The lost-response case counts the real upstream 201 and the replay 200. The dropped response itself has no HTTP status at the caller.

All 40 independent scenarios passed. The harness recorded 809 HTTP responses. Status distribution was 200 × 101, 201 × 140, 400 × 14, 401 × 4, 403 × 1, 404 × 2, 409 × 525, 503 × 22.

C01, C02, C03, C06 and C16 were each exercised five times. Higher-volume booking completed without transient retries in these runs. C17 intentionally returned one lock-timeout 503 before a successful retry. C18 held the event row lock through saturation, returned twenty 503s, and resumed after release. C19 terminated the local blocked PostgreSQL backend and repeated the same keyed request successfully. The saturation 503s combine lock and pool-acquisition failures, which share one public error code.

C12, C15 and the forced cross-event unique-index path also ran under Vitest against real PostgreSQL. Fault injection stopped an insert after inventory decrement. Keyed retry booked once. Cancellation crossing the mutation cutoff returned 409 without inventory restoration. The cross-event barrier held both inserts until each transaction had decremented its own event and proved rollback of the losing write.

The initial two-process run exposed wrong HTTP 500 responses under pool saturation and a lost request after connection termination. In both cases database inventory remained unchanged. The final run passed recovery checks. Uncertain PostgreSQL COMMIT acknowledgment was not forced. A separate local HTTP-proxy scenario dropped the response after a verified commit and recovered the original booking.

These figures measure a Windows loopback environment. They do not estimate throughput or response latency in production.

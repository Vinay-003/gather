# High-demand TDD log

## Phase 1 foundation

Baseline `599f560497748fc8a83a4be4265f1b4153adedc0`.

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Feature flags default off and reject ambiguous values | `7818f14` | `8a80d51` | `vitest run tests/config.test.ts`: 2 failed before implementation; 3 passed afterward. |
| Runtime contracts reject invalid queue data | `fe503bb` | `c21c7ac` | `pnpm --filter @gather/contracts test src/high-demand.test.ts`: 5 failed before exports existed; 5 passed afterward. |
| Additive schema supports durable sale records | `59c2a76` | `22b2c37` | Migration tests failed before migration 0002 existed; 2 passed after. Tested fresh and populated PostgreSQL schemas. |
| Queue failure fields only belong to rejected requests | After `22b2c37` | `cfca91e` | A pending update incorrectly accepted failure data before the fix; migration tests pass with the constraint and public grant revocation. |

At this point the worker and Durable Object did not exist. Schema checks alone do not provide FIFO, lease fencing or booking identity checks.

## Phase 2 edge gateway

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Verify existing HS256 access tokens at the edge | `2f4e538` | `50ee612` | Worker runtime tests cover signature, algorithm, expiry, issuer, audience and UUID subject. |
| Route validated requests to the fixed origin | `bdef4af` | `4ab1c5e` | Gateway Worker tests cover routes, CORS, payload bounds, forwarding, timeout and redirect handling. A real local Wrangler process verified a signed token and a forged token. |
| Preserve bodyless cancellation requests | `1057faf` | `61eb9bd` | Real curl exposed a 415 regression. The empty-stream test failed first and passed after the fix; a 43-request curl retest passed. |

## Phase 3 traffic protection (integration pending)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Validate Turnstile responses against Siteverify | `d560f64` | `52511d4` | Worker tests cover verification, hostname and action checks, provider errors and timeout. The verifier was later connected to queue joins in `1cfc411`. |
| Limit sensitive routes and fail closed when the limiter fails | `c83815d` | `bbdb48c` | Worker tests and real local curl requests cover throttling, independent users and the retry header. |
| Restrict the challenge bypass to local development | `5820db5` | `2f5726c` | Gateway tests reject non-loopback configured origins and requests even when local development is enabled. |

## Phase 4 waiting-room foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Look up the current sale only for an authenticated existing user | `283d2ba` | `12cc4e8` | The PostgreSQL-backed test first returned 404 for the missing route, then passed for anonymous, missing-sale, current-sale and deleted-user cases. |
| Include the sale lookup in the API reference | `5c8ab82` | `9915532` | The OpenAPI route-coverage test failed for the missing route and passed after its response schema was documented. |
| Document gateway-only queue routes | `c869553` | `9db5521` | The route-coverage test failed for missing queue routes, then passed with shared runtime schemas and the gateway-only distinction. |
| Persist FIFO queue entries and recover them after eviction | `3b61853` | `9089cdc` | Worker-runtime tests exercise SQLite sequence allocation, duplicate joins, isolation and eviction recovery. |
| Route authenticated queue joins and status requests | `21af7b6` | `1cfc411` | Worker-runtime gateway tests exercise origin authorization, generation isolation and replay. |
| Reject invalid sale windows before consuming a challenge | `da6f205` | `df914e9` | Gateway and Durable Object use the same window policy. |
| Guide clients to poll more slowly | `a9ac04e` | `df914e9` | Waiting-room tests verify 15 seconds near the cursor and 30 seconds farther back. This is guidance, not an enforced global load limit. |
| Bound stalled request and sale response bodies | `403b6d4` | `e9c7832` | Worker tests cover stalled streams and oversized sale responses. Real HTTP retesting remains pending. |

## Phase 5 admission foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Persist and acknowledge one FIFO admission head | `3e8246e` | `cd3269e` | Worker-runtime SQLite tests cover concurrent retries, eviction, stable admission identity, ordered acknowledgment and bounded outstanding requests. Delivery and scheduling are not wired. |
| Recover a prepared head after a pause | `d3db106` | `be0367d` | Worker tests cover recovery after pause and eviction without allowing a new admission. |
| Deliver the ordered head using signed retries | `768deeb` | `9850764` | Worker tests cover stable admission identity, fresh nonces and uncertain acknowledgments; `9cc0f7a` fixes a deadline race. Live Worker-to-PostgreSQL integration is pending. |
| Block new direct bookings for queued sales | `8ccd171` | `f2aa04e` | PostgreSQL-backed API test verifies new bookings are rejected, prior confirmed retries replay and inventory remains unchanged. Sale transitions must acquire the event lock too. |

## Phase 6 service authentication foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Sign and verify bounded internal requests | `47ef69c` | `8bd408c` | Contract tests cover canonical request integrity, timestamps and keys. The admission endpoint subsequently integrated fixed peer verification and transactional nonce claims. |
| Claim nonces transactionally | `7fb3e68` | `1356bbd` | PostgreSQL tests cover concurrent claims, rollback and bounded cleanup. Scheduled cleanup remains pending. |
| Authenticate internal admissions | `0a4051b` | `52bedce` | PostgreSQL API tests verify raw-body signatures, nonce replay, retries and rollback. Concurrent replay is covered in `6f51dc3`. |
| Reject malformed internal bodies | `99ce4ca` | `3ca9335` | Tests cover disabled configuration, 413 for oversized input and 415 for compressed input. |
| Bound internal request body time | `b17443a` | `dcd11e1` | A real local TCP test stalls an upload and verifies a 408 response. |

## Phase 7 execution queue foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Persist ordered admissions | `c7ec65f` | `8b2de54` | PostgreSQL tests exercise contiguous order, exact replay and conflicts. Concurrent admission ordering is tested in `a4ff8c1`. Execution worker and delivery are pending. |
| Claim FIFO execution leases and fence stale owners | `5a9253c` | `d23bd60` | PostgreSQL tests exercise competing connections, delayed heads, expiry and another event. Booking effects and multi-process recovery remain to be tested. |
| Run worker cycles with bounded concurrency and backoff | `2d4d7fd` | `e45be9d` | Unit tests cover disabled mode, non-overlap and graceful shutdown. The controller is not wired to the server. |

## Phase 8 booking execution foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Commit booking or rejection and outbox atomically | `0aa1b4a` | `44ab612` | PostgreSQL tests cover success, insufficient seats and rollback after injected outbox failure. |
| Enforce opening time and avoid direct idempotency-key collisions | `76c0000` | `e1a8cfa` | PostgreSQL tests cover a future opening and a client key matching the queue request ID. |

The signed informational sale snapshot was added in `8297303` / `f17c580`. It does not establish worker capacity or fence future sale changes. Automatic admission remains disabled.

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Verify 300-seat concurrent execution capacity | `50e4b1c` | `92a32c1` | Real PostgreSQL with independent worker cycles confirmed 300 bookings/outbox rows, no remaining seats and the inventory invariant. |
| Reject stale lease writes and serialize cancellation | `53ca417` | `53ca417` | Real PostgreSQL tests hold an event lock past lease expiry and race the existing cancellation service against queued execution. |
| Persist and verify sale-transition drain proof | `e29af1c` | `9090223` | Signed Edge assertion claims a nonce transactionally; PostgreSQL also requires paused sale, matching transition ID, zero unresolved requests and delivered outbox. This does not switch generations. |
| Prune expired internal nonces in bounded cycles | `9df1f64` | `e118d7b` | Worker/config tests cover flag gating, bounded batches and graceful shutdown. |
| Arm a fail-closed admission wakeup before acknowledging join | `50e4b1c` | `e8dcead` | Worker tests verify the alarm is persisted before the waiting entry. Alarm dispatch is enabled only by `ADMISSION_ALARM_ENABLED`; the local Wrangler end-to-end journey exercises it. |
| Persist drain intent and pump accepted admissions during a paused transition | `08052f9` | `70fc363` | Worker tests verify new joins stop after the intent, replay still works, the intent survives eviction, and accepted entries keep preparing while `PAUSED`; Edge suite passed 57/57. |
| Deliver the full queued booking result and recover after refresh | `214aabd` | `214aabd` | Headed Playwright with local PostgreSQL, Wrangler Durable Objects and API verified register, join, reload, reauthenticate, recover the same entry without another join, confirm booking, and receive signed outbox result (1/1). |
| Record a race-safe sold-out cutoff and reopen on restock | `27a71bd` | `918a135` | PostgreSQL records the cutoff sequence + inventory version under the event lock when execution or the signed authority snapshot first observes zero seats; admissions beyond it are refused and the Durable Object derives rejections without inventory transactions. Cancellation clears the cutoff; stale cutoff notifications after a restock are ignored (API cutoff suite and edge waiting-room suite green). |
| Recover a confirmed booking when outbox delivery never happens | `2b2d9e7` | `2b2d9e7` | Headed Chromium with `OUTBOX_DISPATCHER_ENABLED=false`: the booking reaches CONFIRMED only through Durable Object alarm reconciliation against the signed API (1/1, ~72s). |
| Compete two browser contexts for the last ticket in FIFO order | `2b2d9e7` | `96dbefb` | One-seat fixture: first joiner confirms, second is rejected `INSUFFICIENT_SEATS`; after the winner cancels, the seat returns to sale but the terminal rejection is preserved (1/1). |
| Recover the same entry from a second tab | `2b2d9e7` | `2b2d9e7` | Second tab re-authenticates into the same entry at Position 1; no second entry is created (1/1). |
| Pause a sale from the admin browser and drain accepted entries | `96dbefb` | `96dbefb` | Admin panel pause → PAUSED with unfenced transition ID in metrics → accepted entry still confirms → retrying the same transition finalizes the successor DRAFT sale (1/1). |
| Show a temporary backend outage as interrupted, then recover | `96dbefb` | `96dbefb` | Aborting status polls renders "Connection interrupted. Your place is saved" (never a rejection); after unblocking, the entry confirms (1/1). |
| Admin sale configuration, lifecycle guards and queue metrics | `525d952` | `20be4b7` + `aeca93f` | Admin-only draft upsert/open/close with generation guards; randomized policy rejected; per-sale PostgreSQL metrics (status counts, retries, expired leases, last-minute rates, outbox backlog, cutoff, transition ID); SalePanel on the admin event page with gateway routes (API suite green). |

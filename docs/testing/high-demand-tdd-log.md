# High-demand TDD log

## Phase 1 foundation

Baseline `599f560497748fc8a83a4be4265f1b4153adedc0`.

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Feature flags default off and reject ambiguous values | `7818f14` | `8a80d51` | `vitest run tests/config.test.ts`: 2 failed before implementation; 3 passed afterward. |
| Runtime contracts reject invalid queue data | `fe503bb` | `c21c7ac` | `pnpm --filter @gather/contracts test src/high-demand.test.ts`: 5 failed before exports existed; 5 passed afterward. |
| Additive schema supports durable sale records | `59c2a76` | `22b2c37` | Migration tests failed before migration 0002 existed; 2 passed after. Tested fresh and populated PostgreSQL schemas. |
| Queue failure fields only belong to rejected requests | After `22b2c37` | `cfca91e` | A pending update incorrectly accepted failure data before the fix; migration tests pass with the constraint and public grant revocation. |

The worker, durable object, admission, outbox delivery and activation controls are not implemented yet. Schema checks do not themselves provide FIFO, lease fencing or booking identity checks.

## Phase 2 edge gateway

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Verify existing HS256 access tokens at the edge | `2f4e538` | `50ee612` | Worker runtime tests cover signature, algorithm, expiry, issuer, audience and UUID subject. |
| Route validated requests to the fixed origin | `bdef4af` | `4ab1c5e` | Gateway Worker tests cover routes, CORS, payload bounds, forwarding, timeout and redirect handling. A real local Wrangler process verified a signed token and a forged token. |
| Preserve bodyless cancellation requests | `1057faf` | `61eb9bd` | Real curl exposed a 415 regression. The empty-stream test failed first and passed after the fix; a 43-request curl retest passed. |

## Phase 3 traffic protection (integration pending)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Validate Turnstile responses against Siteverify | `d560f64` | `52511d4` | Worker tests cover verification, hostname and action checks, provider errors and timeout. The verifier is not yet connected to queue joins. |
| Limit sensitive routes and fail closed when the limiter fails | `c83815d` | `bbdb48c` | Worker tests and real local curl requests cover throttling, independent users and the retry header. |

## Phase 4 waiting-room foundation (in progress)

| Behavior | RED | GREEN | Evidence |
| --- | --- | --- | --- |
| Look up the current sale only for an authenticated existing user | `283d2ba` | `12cc4e8` | The PostgreSQL-backed test first returned 404 for the missing route, then passed for anonymous, missing-sale, current-sale and deleted-user cases. |

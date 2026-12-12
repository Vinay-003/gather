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

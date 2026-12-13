# Phase 1 foundation verification

Application candidate `f53511715658cb4ece2c23db05169268bde44c15`. Tests ran locally on 13 December 2026 against isolated PostgreSQL 16.16 and Node 22.22.2. Documentation-only commits follow that candidate.

| Check | Result |
| --- | --- |
| PostgreSQL migration on fresh and populated schemas, retry and constraints | 2 passed |
| Full API suite | 80 passed, 88.23% lines and 82.22% branches |
| Shared contracts | 10 passed |
| Web components | 9 passed |
| Lint, format, typecheck | Passed |
| Headed Chromium | 12 passed |
| Brave click | Empty registration submit produced the expected three validation errors |
| Independent curl | 30 requests passed on a separate fresh Docker PostgreSQL database and loopback API |

The curl pass covered authentication, protected routes, event management, search, booking, same-key replay, history and cancellation. A two-ticket booking decremented the disposable event from seven seats to five, replay preserved the booking and inventory, and cancellation restored seven seats.

Migration `0002_high_demand.sql` adds sale generations, execution requests and an outbox. It was applied to existing booking data in a temporary PostgreSQL schema, then run again as a no-op. The new feature flags default to false. See [the TDD log](./high-demand-tdd-log.md) for failing and passing commits.

If migration recovery is needed, stop new admissions, keep the queue worker and outbox available to drain any accepted requests, and use a corrective forward migration after reconciling durable state. Do not drop the new tables while they contain unresolved requests or undelivered events. Actual edge delivery, worker fencing, queue fairness and production database grants remain to be implemented and verified.

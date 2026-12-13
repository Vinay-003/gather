# High-demand V2 — final regression report

Candidate: `feature/high-demand-booking` at the tip of this branch (see
`git rev-parse HEAD`). Baseline: existing Gather `main`. Nothing here was
merged or deployed; the branch is published as a draft PR for review.

## What was completed in this pass

1. **Race-safe sold-out cutoff.** PostgreSQL records
   `sold_out_cutoff_sequence` (the admission cursor / high-water mark) and
   `sold_out_inventory_version` under the event row lock when execution or a
   signed authority snapshot first observes zero seats, publishing a versioned
   `INVENTORY_CHANGED` outbox event in the same transaction. Admissions beyond
   the cutoff are refused in PostgreSQL; the Durable Object derives
   `REJECTED / INSUFFICIENT_SEATS` for non-admitted entries without individual
   inventory transactions. Cancellation/seat additions bump the inventory
   version, reopen the sale, and clear the cutoff; stale cutoff notifications
   arriving after a restock are ignored. Already-admitted requests at or below
   the cutoff still drain through PostgreSQL.
2. **Lost-outbox reconciliation (full stack).** With
   `OUTBOX_DISPATCHER_ENABLED=false`, a headed Chromium journey reaches
   CONFIRMED only through Durable Object alarm reconciliation against the
   signed internal API.
3. **Admin sale management.** Admin-only draft configuration (draft-only
   edits), generation-guarded open/close, pause-via-transition with retryable
   drain (unfenced transition ID exposed in metrics), randomized policy
   rejected until implemented, and a SalePanel on the admin event page wired
   through gateway allowlisted routes.
4. **Operational metrics.** Per-sale PostgreSQL-derived metrics (status
   counts, oldest unresolved, retries, expired leases, last-minute
   admission/completion counts, outbox backlog, inventory version, sold-out
   cutoff, transition ID) plus execution counters on operations health.
   Waiting-room depth in the Durable Object, lock-wait time, and FIFO
   violation counters are not measurable from PostgreSQL and are documented as
   unavailable, not estimated.

## Verified evidence (local, Docker PostgreSQL 16 on :5433, database `gather_test`)

| Check | Result |
| --- | --- |
| Typecheck (all workspaces) | Pass |
| Lint / format check (Biome, 151 files) | Pass |
| Production build (contracts, API, edge dry-run, web) | Pass |
| API tests with PostgreSQL + coverage | 151 passed; lines 86.4% (≥85), branches ≥80% gate |
| Contract tests | 18 passed |
| Edge/Durable Object tests | 63 passed |
| Web unit tests | 10 passed |
| Baseline headed Playwright | 12/12 passed |
| Queued headed journey (join → reload → reauth → confirm) | 1/1 passed |
| Reconciliation journey (outbox disabled) | 1/1 passed (~72s) |
| Two-context last-ticket FIFO + cancellation reopening | 1/1 passed |
| Duplicate tab recovery | 1/1 passed |
| Admin pause/drain/browser flow | 1/1 passed |
| Temporary outage → interrupted → recovered | 1/1 passed |
| 300-seat PostgreSQL execution | 300 confirmed, 0 oversell, invariant holds (+1 cutoff signal) |
| Multi-process FIFO lease recovery | Passed (in API suite) |
| Local k6 smoke (workflow equivalent) | Discovery + sale stages ran; 3/3 users CONFIRMED; invariant 17 available + 3 booked = 20 capacity verified in PostgreSQL |
| `pnpm audit` | No known vulnerabilities |

GitHub CI on the exact candidate SHA and the manual distributed/load workflow
results are recorded on the draft PR; the load workflow cannot be dispatched
from a non-default branch (GitHub returns 404), so its steps were executed
locally against disposable loopback services as recorded above.

## Explicitly unverified / limitations

- Production/free-tier throughput: no load test against Vercel, Render,
  Supabase production, or a deployed Worker was run. Local Wrangler/PostgreSQL
  numbers do not establish Cloudflare/Supabase capacity.
- Randomized pre-sale ordering is not implemented (rejected by validation).
- There is no direct sale "resume": pausing is a generation transition whose
  successor starts as a draft; the old Durable Object drain intent is
  irreversible by design.
- Metrics that need Durable Object or database-internal counters (live
  waiting-room depth, lock waits, FIFO violations) are not reported.
- Browser close-and-reopen is covered equivalently by reload + reauth and
  second-tab recovery, not by an OS-level browser restart test.
- The load-smoke wrapper's cleanup hung after both k6 stages completed and
  had to be terminated; the inventory/outcome evidence was verified directly
  in PostgreSQL afterwards.

## Deployment readiness

**READY WITH DOCUMENTED BLOCKERS** — correctness-critical distributed paths
are implemented and verified locally with real PostgreSQL, real Durable
Objects (local Wrangler), and headed Chromium. Blockers to a controlled
deployment are external: review/merge of the draft PR, GitHub CI green on the
exact SHA, deployment configuration and secret provisioning on Vercel /
Render / Cloudflare / Supabase, and a small authorized production smoke test.
No merge or deployment was performed.

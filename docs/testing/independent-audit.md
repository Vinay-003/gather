# Independent Gather audit

Baseline `cbad4151c32df4e80187a6b55226f3d3c91f11d5` was the GitHub `main` head at audit start. The original checkout was clean. The audit runs in a separate local clone on `audit/submission-readiness`. The assessment PDF is authoritative, with `START.md` and the five numbered plans used for design and quality criteria.

## Initial findings recorded before application changes

| ID | Severity and confidence | Baseline source | Expected and observed behavior | Verification and proposed correction |
|---|---|---|---|---|
| A01 | Critical submission blocker, confirmed | `prompts/README.md:9` | Only the index is tracked. The implementation and planning transcripts are pending, and this audit also needs an export. | `git ls-files prompts` returns one file. Obtain original exports or accessible share links. The PDF makes this mandatory. |
| A02 | Medium, historical result | `docs/testing/test-report.md:23` | Reported line and branch coverage fell below the plan's 85% and 80% targets. The PDF calls for meaningful coverage. | Run fresh coverage and add scenarios that address business behavior and error paths. |
| A03 | Medium, confirmed statically | `.github/workflows/ci.yml:40` and `package.json:9` | The plan lists lint and format checks. No workspace script or CI step runs either. | Inspect configs and manifests, then add narrowly scoped checks to the CI pipeline. |
| A04 | Medium, high confidence | `apps/api/src/modules/bookings/service.ts:129` and `apps/api/src/modules/bookings/repository.ts:138` | The PDF requires cancellation before start. The service reads the database clock, then the update writes a later timestamp without checking the cutoff again. | Delay the write in a test after the time check, then enforce the cutoff in the SQL mutation. Apply the same review to event writes. |
| A05 | Low, high confidence | `apps/api/src/modules/bookings/service.ts:82` | A booking that crosses the cutoff in the final guarded update can return `INSUFFICIENT_SEATS` with ample inventory. | Cross the cutoff after the initial DB clock check and verify the API returns `EVENT_ALREADY_STARTED`. |
| A06 | Medium, high confidence | `apps/api/src/infrastructure/db/pool.ts:37` | A rollback failure is swallowed and the client is returned with no explicit discard signal. | Inject a rollback failure and verify that the pool discards the uncertain client and preserves the original error. |
| A07 | Medium, high confidence | `apps/api/src/infrastructure/db/pool.ts:6` and `apps/api/src/shared/errors.ts:48` | Transaction timeouts are configured. Ordinary queries lack a statement deadline and several connection error classes have no transient mapping. | Test bounded reads and recovery with local PostgreSQL. Keep runtime deadlines out of migration connections. |
| A08 | Medium, confirmed statically | `apps/web/playwright.config.ts:8`, `apps/api/tests/helpers.ts:26`, and `apps/api/src/server.ts:23` | Reproduction relies in part on project-specific connection fallbacks and inconsistent environment loading. Playwright does not validate the target DB suffix before seeding. | Use explicit standard variables, validate the test target before any write, update setup instructions, and verify using fresh local databases. |
| A09 | Medium, confirmed coverage gap | `apps/web/e2e/gather.spec.ts:50` | Three baseline browser tests omit admin editing/deletion, most filters and failure paths. | Add headed tests using real HTTP and isolated PostgreSQL with separate user contexts. |
| A10 | High correctness candidate, high confidence | `apps/web/src/features/events/BookingDialog.tsx:33` | Following an ambiguous result the dialog can change quantity without changing the key, or lose the key on close/reopen. The API scopes replay to the original event and quantity. | Use a real committed request with a suppressed response in a browser test. Preserve and retry the exact intent. |
| A11 | Medium correctness candidate, high confidence | `apps/web/src/features/events/DiscoverPage.tsx:23` and `apps/web/src/features/events/BookingDialog.tsx:50` | The dialog receives a captured catalogue row. Invalidating queries on conflict can update the card while the open dialog retains stale availability. | Test two contexts competing for the last seat, then use fresh availability in the open dialog. |
| A12 | Medium plan gap, pending deployment verification | `apps/api/src/infrastructure/db/migrations/0001_init.sql:61` and `apps/api/src/infrastructure/db/pool.ts:6` | Production role separation and verified TLS depend on provider setup. The local migration only shows revocation for two Supabase roles. | Verify documented versus observed configuration with sanitized evidence. Keep provider state out of local test scope. |

Initial statuses above identify static observations and hypotheses. Fresh execution results belong in the final evidence sections and companion reports.

## Review scope and reproduction

- The [baseline inventory](review-inventory.md) lists 110 tracked paths, including 11 screenshots and the dependency lockfile. Review ranged across source, tests, migrations, CI, deployment declarations, documentation, prompt inventory, and 23 main-branch commits. The lockfile was tested with a frozen installation and dependency scan. Third-party packages were outside manual scope except the installed pg lifecycle code consulted for error handling.
- Node 22.22.2 and pnpm 10.15.0 ran on Windows. The audit downloaded isolated tools outside the Git checkout. A real PostgreSQL 16.16 loopback server at a dedicated port had separate databases for setup, Vitest, the concurrency harness, and headed Chromium.
- A second local clone checked out `ff8760b003a582690fcd6d1621feada3c61a2b0a`. Frozen install, lint, formatting, typecheck, and production builds passed. Vite reported an asset-size advisory and removed two third-party purity annotations. The final application candidate is `d9cd5ecfc392a2ea52d0696e6b93d30a5a8b75ba`. The subsequent web-only fixes were rebuilt and verified with web type checking, nine component and format tests, and all ten headed tests on a previously populated test database. API code and lockfile match the clean-clone run.
- Empty-database migration applied one migration, then reported none pending. Seed inserted six events and then zero. The demo admin CLI created an isolated test admin and reported it already existed on the second run.
- See [test results](test-report.md), [concurrency](concurrency-report.md), [idempotency](idempotency-report.md), [browser](browser-e2e-report.md), and [security](security-audit.md).

## Assessment traceability

The references below point to the four pages of the original Incubyte PDF, which is supplied outside the application repository. PASS reflects a checked scope. PARTIAL identifies missing evidence or a remaining exception.

| Requirement | PDF | Implementation | Evidence | Status |
|---|---|---|---|---|
| REST backend in an allowed framework | p1 | Express 5, strict TypeScript, Zod and shared error middleware | Production build and real HTTP requests | PASS |
| Persistent database | p1 | PostgreSQL, committed migration, repository SQL | Empty PostgreSQL database setup and real persistence tests | PASS |
| Registration and login | p1–2 | Auth routes, Argon2id, customer SPA forms | API, independent HTTP and headed customer journey | PASS |
| Token-based protected routes | p1 | JWT middleware and current DB principal | Missing and expired token results, unauthorized admin HTTP request | PASS |
| Upcoming event listing | p1–2 | Events list and Discover UI | Integration tests, independent HTTP list/search, headed discovery | PASS |
| Search by name, venue, category, date and price | p1–2 | Search contract, SQL filtering, date conversion | Integration tests and headed combinations | PASS |
| Admin creation, editing, deletion and adding seats | p1–2 | Admin routes, service and forms | API races, headed CRUD and seat management | PASS |
| Event ID, code, name, venue, category, time, price and stock | p1 | DB and event DTO | Migration and API/browser verification | PASS |
| Unique event code on creation and update | p2 | Normalized code and unique constraint | API duplicate create/update tests | PASS |
| Positive whole ticket count and insufficient inventory rejection | p2 | Shared schema and guarded SQL | Independent HTTP boundaries and PostgreSQL concurrency | PASS |
| Past events cannot be booked | p2 | Post-lock PostgreSQL clock and guarded write | Real DB cutoff and browser action state for sold-out | PASS |
| Successful booking records user, event, tickets, snapshot price, time and status | p2 | Booking repository and SQL constraints | Booking tests, direct DB checks and HTTP DTOs | PASS |
| Customer can view own booking history | p1–2 | Owner-filtered repository and My Bookings | Independent HTTP isolation and headed customer journey | PASS |
| Owner-only cancellation before start | p1–2 | Booking service and guarded cutoff | Non-owner returns 404, cutoff integration and HTTP tests | PASS |
| Cancellation restores seats exactly once and retains history | p2 | Fixed lock order and single transaction | Concurrent cancellation, DB invariant and headed flow | PASS |
| React, HTML/CSS and Tailwind SPA | p2 | React/Vite workspace | Build and headed browser | PASS |
| Quantity control and disabled sold-out/past booking actions | p2 | Event card, detail, dialog | Component tests, sold-out UI and booking quantity journey | PASS |
| Responsive and usable UI | p2 | Responsive Tailwind layouts and Radix dialog | Six viewport sizes, keyboard focus and selected axe scans | PASS |
| Meaningful high-coverage testing and visible TDD | p2 | Unit, integration, end-to-end tests and commit history | Verified baseline and candidate, explicit audit RED/GREEN history. Exact plan targets tracked separately. | PASS |
| Clean code and SOLID | p2 | Route, service and repository boundaries and shared contracts | Source and architecture review, lint/typecheck | PASS |
| Fresh repository after assessment receipt | p4 | Root commit `86ef8a8` | Initial tree matches Gather scaffold. Receipt timestamp and authorship claim require owner confirmation. | PARTIAL |
| Frequent descriptive Git commits | p3 | Existing main history and separate audit branch | Git log and representative diffs | PASS |
| No copied repository or plagiarism | p4 | Local code, artwork and provenance records | Review of local history and documentation, external provenance not independently provable | PARTIAL |
| AI co-authorship and required trailer layout | p3 | 23 prior main commits and audit branch | Prior commits all contain the implementation co-author trailer, with one empty line before it. Audit commits use two empty lines. Published history was preserved. | PARTIAL |
| README explanation and local setup | p3 | README and sample env | Clean clone through migration, seed, admin, API and build | PASS |
| Application screenshots | p3 | Existing screenshots and audit artifacts | Screenshots from real headed sessions | PASS |
| Detailed My AI Usage disclosure | p3 | README and prompt inventory | Tools, contributions and limitations recorded. Original sessions tracked separately. | PASS |
| Test report | p3 | Test, concurrency, idempotency, security and browser reports | Readable local results and commands | PASS |
| Complete original AI conversations or accessible share links | p3–4 | `prompts/` inventory | OpenCode CLI returned “Session not found”. Planning and audit exports are also pending. | BLOCKED |
| Public GitHub repository link or verified Git bundle | p4 | Main remote and existing bundle | Baseline remote SHA was verified. The local audit candidate is separate from the baseline handoff. | PARTIAL |
| Optional live deployment | p4 | Existing Vercel and Render services | Smoke status below. The audit candidate was not deployed. | PARTIAL |

## Additional findings during execution

| ID | Severity and confidence | Baseline location | Reproduction, root cause and result |
|---|---|---|---|
| A13 | High correctness, confirmed | `apps/api/src/scripts/seed.ts:54` | Seeding the low-stock event produced 3 seats available, 500 capacity and no booking records. The sold-out fixture used the same pattern. Newly seeded events now write synthetic ledger reservations in the same transaction. Existing deployed data was outside remediation scope. |
| A14 | Medium correctness, confirmed | `apps/web/src/features/admin/EventFormPage.tsx:75`, `apps/web/src/lib/format.ts:66` | A headed price-only edit of a booked event returned 400. Minute-resolution inputs changed an otherwise unchanged timestamp on serialization. Existing timestamps are now preserved byte-for-byte when the displayed schedule is unchanged. |
| A15 | Medium accessibility, confirmed | `apps/web/src/components/ui/ui.tsx:67` | With the controlled dialog open, Escape closed it but failed to restore focus. The dialog now records and focuses the opener. |
| A16 | Low correctness, confirmed | `apps/web/src/lib/format.ts:71` | The end-date filter used an exclusive 23:59:59 endpoint, excluding the final second. The cutoff now uses the beginning of the following IST date. |
| A17 | High reliability, confirmed | `apps/api/src/infrastructure/db/pool.ts:30` and `apps/api/src/shared/errors.ts:49` | Twenty blocked HTTP bookings yielded seven 500s and thirteen 503s. Terminating a checked-out PostgreSQL backend interrupted an API request. Queue acquisition now maps to 503, and connection errors on an active client are handled and trigger client discard. |
| A18 | Critical/high package advisories, confirmed versions | Baseline manifests and lockfile | The registry audit reported 2 critical and 2 high advisory counts plus 10 moderate. The upgraded candidate reported zero advisories. Gather-specific exploitability was not established. |
| A19 | Medium correctness, confirmed | `apps/api/src/modules/events/service.ts:17,95,131` | The audit delayed the create, edit and add-seats statements until after event start. The old code wrote all three changes. PostgreSQL now rejects each mutation at its cutoff. This is a plan guarantee. |
| A20 | Submission process, confirmed | Main commit objects | All 23 main commits contain an AI co-author trailer. The PDF's two-empty-line layout differs from the single empty line stored in those commit messages. The baseline history was kept intact. |
| A21 | Low clarity, confirmed | `apps/web/src/features/events/BookingDialog.tsx:174` | A headed lost-response retry screen still claimed the reservation was confirmed. The ordinary dialog copy now explains payment and cancellation, and confirmed status appears after a verified response. |
| A22 | Medium UX correctness, confirmed | `apps/web/src/features/events/DiscoverPage.tsx:40` | On a populated-catalogue rerun, typing immediately after Clear all produced no request for the new term. URL synchronization could overwrite the fresh draft. The input now drives debounce explicitly and applies the search to the latest URL state. The full headed suite passed afterward. |

The key integrity concern in the single-process design hypothesis was disproved for the measured cases. Two distinct Node processes with independent pools preserved seat capacity and idempotency. For the stronger cross-event collision test, both transactions reached insertion after decrementing their separately locked events, forcing PostgreSQL to arbitrate the shared key and proving the losing decrement rolled back.

## Public baseline smoke

The Vercel root and SPA route returned HTTPS 200. For the first Render readiness request, the observed response was 200 in 28.5 seconds. OpenAPI 3.1 and Swagger returned 200. The preflight returned 204 and selected the exact Vercel origin. One dedicated audit customer was registered (201), signed in (200), and used to request discovery, search and booking history (all 200).

Headed Chromium visited the protected production URL at 390 × 844 and reached the login screen with zero horizontal overflow and zero uncaught page errors in that visit. The public URLs do not report a verified commit identity, and the audit candidate was never deployed. Booking, cancellation and admin writes on the live catalogue were blocked by the absence of a designated test event and authorized credentials. The audit customer remains because there is no account-deletion API. Production schema, inventory and roles were untouched.

## Remaining submission gates

- **NOT READY FOR SUBMISSION** while the mandatory original AI conversations are missing. OpenCode desktop, the planning chat, and this Codex chat must each be exported unchanged or documented with an accessible share link. See [AI conversation index](../../prompts/README.md).
- GitHub Actions and deployment of the audit candidate require publication authorization and matching release evidence. Local checks and a live baseline smoke are separate evidence.
- Coverage remains a quality target rather than a numeric PDF gate. The report preserves both the baseline and new measurements.
- Production role separation, database TLS and existing demo ledger reconciliation were not verified or changed. Live booking and cancellation require a designated production test event. The supplied bundle was verified at the baseline. The isolated candidate has a separate local bundle for review.
- Direct screen-reader use, other browser engines, every mutation-specific browser outage, cross-tab retry, and loss at the precise PostgreSQL COMMIT acknowledgment are outside the observed test evidence. The recorded network interruption happened after an independently verified commit.

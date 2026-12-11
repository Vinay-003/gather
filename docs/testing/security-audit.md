# Gather security audit

The assessed assets are customer identities, administrator actions, booking records, and event inventory. Browser traffic crosses an HTTPS REST boundary, then the API uses a PostgreSQL connection under its runtime identity. The browser receives DTOs and an expiring bearer token in memory. It does not receive a database credential.

## Verified controls and scope

| Area | Evidence | Result |
|---|---|---|
| Registration | API integration tests and independent HTTP registration verify normalization, duplicate email, role-field rejection, and omission of the password hash. The auth test checks the Argon2id hash in the test DB. | Pass in the tested environment |
| JWT and role checks | Expired credentials are rejected by the actual API. The browser redirects to login when a protected request returns 401. Auth middleware verifies HS256, issuer and audience and fetches the current DB user before role enforcement. | Pass for exercised cases |
| Resource authorization | Independent HTTP tests returned 403 to an ordinary customer at the admin endpoint and 404 on cancellation of another customer's booking. The second customer's history was empty. | Pass |
| Replay scope | Two test customers using the same key created independent bookings, while reuse by the same customer for different quantities or events conflicted. | Pass |
| Input handling | Validation rejects invalid booking quantities, unexpected registration fields, invalid IDs, inverted filters, and malformed idempotency keys. Parameterized SQL and literal wildcard search were inspected and exercised. React renders descriptions as text. | Pass for exercised cases |
| Browser session | The token is held in memory. Expiry invalidates the authenticated view. No cookie is used for API authorization. | Pass for exercised cases |
| Data access | Migration defines foreign keys, per-user key uniqueness, capacity bounds, price invariants, and cancellation status consistency. The file revokes table access from Supabase `anon` and `authenticated` roles when present. | Local constraints tested. Production grants and TLS configuration unverified. |
| Repository hygiene | The 23 main commits were scanned for private-key headers, common provider token patterns, and embedded remote DSNs with literal passwords. No paths matched. The only tracked environment file at the baseline is `.env.example`. | Limited pattern results. Provider credentials and permissions were not inspected. |

## Dependency advisories

The baseline pnpm registry audit reported 2 critical, 2 high, and 10 moderate advisory counts. The critical reports concerned the test-runner dependency Tinypool. The high reports concerned Drizzle ORM and Zod. A package advisory indicates a vulnerable dependency version. This review did not establish that Gather exposes each condition.

The candidate updated Drizzle ORM, Zod, and Vitest with its coverage provider, and removed the unused Drizzle migration CLI whose transitive tree carried an obsolete esbuild. The subsequent pnpm audit exited 0 with zero advisories at every severity. The report reflects the advisory data available at execution and is distinct from the application's authorization and reliability tests.

- [Drizzle ORM advisory](https://github.com/advisories/GHSA-gpj5-g38j-94v9)
- [Tinypool advisory](https://github.com/advisories/GHSA-85c8-ppgw-ccpr)
- [Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)

## Open verification and limits

- Provider-side role separation, TLS verification settings, and Supabase Data API exposure require access to the current production configuration. A successful HTTPS request to the frontend or Render only describes the public HTTP connection.
- Authentication attempts are limited inside each API process using IP and normalized email. The current implementation does not maintain a shared limit across instances. No production load was used to evaluate this.
- Static settings for CORS, Helmet, payload limits, parameterized SQL, and dependency versions were reviewed. Active testing for the security audit stayed in the disposable local environment. Public smoke checks are recorded separately.

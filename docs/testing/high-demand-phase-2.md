# Phase 2 gateway verification

Candidate `61eb9bd861be8659962c3e288520fe1443bf6e37`, tested locally on 13 December 2026. No Worker was deployed.

- Worker runtime tests: 12 passed. Typecheck, lint, formatting and Wrangler dry-run build passed.
- Headed Chromium: the 12 existing application journeys passed at `4ab1c5e`. The subsequent fix only changes the handling of a bodyless gateway request; the existing browser suite runs against Express directly.
- Independent `curl.exe`: 43 requests passed against local Wrangler, Express and a freshly migrated, disposable PostgreSQL database. They covered the existing auth, event, admin, booking and cancellation flows, replay, CORS, malformed identifiers, unauthorized access, unknown internal routes and request IDs.
- A real curl cancellation with no body initially returned 415 through workerd while Express returned 200. Test commit `1057faf` reproduced the failure and fix `61eb9bd` restored the 200 response. Booking replay retained the original booking and cancellation restored the seven-seat fixture.
- A local Wrangler test with an Express-compatible signed token reached the backend; a forged token returned 401 without a backend request.
- Native Brave click testing at `6ca36c4` used an isolated local frontend, Wrangler, Express and Docker PostgreSQL. Registration reached the six-event catalogue; clicking Monsoon Jazz Night opened its details and booking button. An exact-origin registration preflight returned 204.

The gateway verifies HS256 JWTs and forwards only allowlisted routes to a configured origin. Express remains responsible for user existence and role authorization. Waiting-room endpoints currently return a temporary-unavailable response. Rate limiting, Turnstile, Durable Objects, authenticated service requests and transactional QUEUED-mode enforcement are not yet implemented. The Render origin remains reachable directly and must not be considered protected for queued sales.

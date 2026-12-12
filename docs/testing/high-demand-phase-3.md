# Phase 3 traffic protection progress

Candidate `bbdb48cdee851d6720d3f2740972b650dc392091`, verified locally on 13 December 2026. Rate limiting is disabled by default.

- Worker runtime: 20 tests passed, including strict Turnstile response verification and rate limiter failure handling. Workspace lint, format and typecheck passed.
- Real Wrangler and curl: 90 requests passed across the existing flows and rate-limit checks. A customer's 46th waiting-status request in a minute returned 429 with `Retry-After: 60`; another authenticated subject and catalogue requests remained usable.
- Native Brave: registration, catalogue and event-detail clicks passed through the rate-limited local gateway, API and disposable PostgreSQL.
- Headed Chromium: 12 existing application journeys passed against local Express and PostgreSQL.

Turnstile is implemented as a verifier, but is not yet connected to a join handler. The waiting-room stub returns 503 without consuming a single-use challenge. Admission backpressure, internal service limiting and challenge retry recovery require the forthcoming waiting-room and admission phases. This phase is therefore **not complete** until those integration checks pass. Cloudflare counters are approximate and scoped to a location, not a global quota.

# Progress

Started: 2026-12-11. Deadline: 2026-12-13 22:00 IST (per plan).

## Phase 0 — Inspection & scaffolding
- [x] Read START.md, 01–05 numbered docs, assessment.pdf (PDF wins on conflict)
- [x] Loaded skills: unslop, design-taste-frontend, frontend-design,
      api-and-interface-design, architecture-patterns, security-and-hardening,
      test-driven-development, accessibility-engineering, agent-browser,
      supabase (all present under ~/.agents/skills/)
- [x] Environment: Node v24.15.0 (spec targets 22; 24 is compatible),
      corepack pnpm 12.28.0 available via `corepack pnpm`, git 2.54,
      GitHub SSH authenticated as Vinay-003, Vercel CLI 68.9.0 (vinay-003),
      Supabase CLI 3.6.0 linked to project `gather`
      (nqcexxuvcodejszdphdk, PG 17, ap-south-1), agent-browser 0.45.0,
      Playwright 1.66.0
- [x] Fresh git repo in gather/, remote origin github.com/Vinay-003/gather
- [x] .env gitignored from the first commit; DB password stays local only
- [ ] AI history: this OpenCode session must be exported unchanged into
      prompts/ before submission (see prompts/README.md). NOT to be faked.
- [ ] Docker not installed locally → local compose Postgres unavailable;
      tests use embedded real PostgreSQL (CI uses a Postgres service).
      Recorded as a deviation with rationale.
- [ ] Render CLI not on PATH (config exists in ~/.render). Install during
      Phase 7 or deploy via dashboard/API.

## Phases 1–8
- [x] Phase 1: schema, migrations, infra, health (env validation, pool,
      error envelope, request ID). Seed/admin CLIs land with their modules
      in Phases 2–3 (they depend on those services).
- [x] Phase 2: auth (TDD) — register/login/me, Argon2id, JWT 30min,
      DB-authoritative role, concurrent duplicate registration, admin CLI
      verified against gather_test (create + idempotent re-run).
- [x] Phase 3: events (TDD) — CRUD/search/pagination/soft-delete/add-seats,
      seed CLI verified idempotent on gather_test (6 fictional events).
- [x] Phase 4: bookings + concurrency (TDD) — row-lock transactions,
      idempotency, price snapshots, cancel; 9 real-PostgreSQL race tests
      pass (oversell 20v10, last seat, double-cancel, idempotency storm,
      add-seats mix, price/delete races, injected-failure rollback,
      lock-held-past-cutoff). Full API suite: 48 tests green, 3 consecutive
      runs. Finding recorded: clock_timestamp() must be read in a separate
      statement AFTER acquiring the lock (in-statement evaluation can
      predate the wait); transient PG errors map to 503 + Retry-After.
- [x] Phase 5: frontend — editorial design system from 03-ui.md (paper/ink/
      pine/lime tokens, Georgia hero, original SVG category art), auth,
      discovery+filters, detail, booking dialog with idempotency intent,
      history/cancel, admin CRUD. Web tests 8 passed; production build OK.
      Unslop scan: 21/100 traces, palette config recognised; K3/SD1 hits
      are false positives (global focus ring in styles.css; danger red
      misread as accent).
- [x] Phase 6: E2E / QA / a11y / screenshots — Playwright 3/3 journeys,
      agent-browser visual QA, axe (1 violation found & fixed: h1),
      coverage measured (see docs/testing/test-report.md), load smoke
      50 concurrent / 0 errors.
- [x] Phase 7: deploy + CI — GitHub Actions green on e78be03 (PG16 service,
      full pipeline incl. Playwright). Live: frontend
      https://gather-web-three.vercel.app (Vercel), API
      https://gather-api-1mgq.onrender.com (Render free, Singapore).
      Prod DB migrated + seeded (6 events) + demo admin provisioned via
      CLI (credentials shared with the owner privately, not committed).
      Live smoke: register/list/book/cancel/admin-login all pass.
      Render free tier sleeps when idle — first request cold-starts.
- [x] Phase 8: README, ADRs (001–007), architecture docs, interview notes,
      test report. Final audit: clean-clone install/build/tests verified;
      secret scan clean (DB password absent from git history, .env never
      tracked); git bundle created and verified. The supplied OpenCode
      export, ChatGPT share link, and Codex conversation record are now
      referenced in prompts/README.md. The Codex record must be refreshed
      after the current submission work to include its final steps. Review
      code before interview; decide public-repo submission vs bundle upload.

## Test results / commits / blockers
Recorded per phase in docs/testing/tdd-log.md.

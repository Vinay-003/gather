# TDD log

Actual commands and observed results, recorded as work happens.

## Phase 1 — health (RED)
- Command: `corepack pnpm --filter @gather/api test`
- Result: 1 failed / 1 passed. `GET /health/live` expected 200, got 404
  (stub app). Unknown-route envelope test passed against the stub.
- Commit: (this commit, "test(api): red — health endpoint")

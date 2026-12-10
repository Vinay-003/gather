# ADR 006 — Split hosting (Vercel + Render) and stateless API

- **Status:** accepted
- **Context:** Free tiers favour static frontends and small web services. The API must not hold authoritative state in-process or migrations would race across replicas.
- **Decision:** Frontend as static SPA on Vercel; API as one Node process on Render (free), stateless across replicas; PostgreSQL on Supabase via the session pooler (pool max 5/instance). Migrations run explicitly from a trusted machine/CI with the migration credential — never automatically on boot.
- **Alternatives:** Single-server deployment (simpler CORS, but loses free-tier fit and separation); serverless functions (rejected: cold starts inside interactive booking flows, connection management complexity against row-lock transactions).
- **Consequences:** CORS is an exact-origin allowlist set from env vars. The in-process auth rate limiter is per-instance (documented limitation; needs a shared store at scale). Render free sleeps when idle — first request pays a cold start; the UI surfaces retryable errors.
- **Validation:** Live smoke against both deployments (register/list/book/cancel/admin login). CI runs the full suite against a Postgres 16 service before merge to main.

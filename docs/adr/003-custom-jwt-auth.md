# ADR 003 — Custom JWT auth over Supabase Auth

- **Status:** accepted
- **Context:** The assessment requires demonstrating register/login/JWT ourselves. Supabase Auth would hand-wave exactly the part under review (password hashing, token verification, role authorization).
- **Decision:** Argon2id password hashing (19 MiB, t=2, p=1), HS256 JWTs (30 min, iss/aud/sub/iat/exp, algorithm allowlist), dummy-hash verification for unknown emails, in-process attempt limiter. Every protected request reloads the user row — the database role is authoritative, token role is informational.
- **Alternatives:** Supabase Auth (rejected per above); cookie sessions (rejected: this is a cross-origin SPA/API split, bearer tokens simpler; no cookies also removes CSRF surface).
- **Consequences:** Refreshing the page signs the user out (token is memory-only) — intentional, documented. Short token lifetime limits theft window; no refresh endpoint to secure.
- **Validation:** Auth tests cover normalization, duplicate/concurrent registration, hash format in DB, generic login failures, expired/malformed/deleted-user tokens, role injection rejection.

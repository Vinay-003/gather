# Interview notes (human reviewer aid — verify against the code)

## Concurrency
- **Row locks vs atomic update vs optimistic versioning:** atomic guarded UPDATE is enough for a lone decrement, but booking also needs (a) replay check, (b) price from a stable row, (c) cutoff vs DB clock, (d) cancel needs event+booking in a fixed lock order. `FOR UPDATE` expresses all in one transaction; optimistic retries would storm on hot events and still need the same checks.
- **Lock ordering:** event first, then booking, in book/cancel/update/delete/add-seats. Inconsistent ordering is how deadlocks happen.
- **READ COMMITTED:** each statement sees newly committed data — after waiting on the event lock, our checks read the latest committed row state. That's why the cutoff check must read `clock_timestamp()` in a *separate statement after* acquiring the lock (we proved in-statement evaluation can predate the wait).
- **Idempotency collision:** locking is per-event, so the same key on two different events can race; the unique index decides, the loser rolls back entirely (including its decrement), then reads the winner outside the failed transaction.
- **Invariant:** `available_seats + Σ(confirmed tickets) = capacity` for every event, asserted in race tests.

## Money
Integer paise (bigint) inside, exact decimal strings on the wire, string-based conversion — float arithmetic never touches a price. Booking snapshots unit price at purchase; admin price edits don't rewrite history (DB CHECK enforces total = unit × tickets).

## Auth tradeoffs
HS256 JWT, 30-minute TTL, no refresh endpoint, token in React memory only (refresh signs out — deliberate). Role is re-read from the DB on every request; token claims are never trusted for authorization. Argon2id + dummy hash for timing equalization. Limiter is in-process (per-instance) — documented; multi-instance needs a shared store.

## TDD examples to walk through
- Red: health endpoint 404 → green health/ready against real PG.
- Concurrency RED tests produced real bugs: transient PG errors surfacing as 500 (now mapped to 503), clock_timestamp placement, pool sizing vs pooler session limits.
- Where tests are integration-first: migrations, races, rollback injection (prototype patch throwing after decrement proves rollback on the real transaction).

## Design tradeoffs
- Soft delete + code non-reuse; schedule changes blocked with confirmed bookings (assumptions beyond the kata text, recorded in ADR 005).
- Search via escaped ILIKE substrings (literal `%`/`_` tested); trigram only if measured necessary.
- Money, IST display (Asia/Kolkata with explicit label), UTC storage.

## AI usage summary points
See README "My AI Usage". Be ready to explain any file: start from `createApp` composition root, then the booking service, then the migration SQL.

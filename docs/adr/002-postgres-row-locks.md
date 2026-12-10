# ADR 002 — PostgreSQL row locks over distributed locks / app mutexes

- **Status:** accepted
- **Context:** Concurrent booking/cancellation must never oversell. Options: padded/optimistic versions, Redis locks, in-process mutexes, or database row locks inside transactions.
- **Decision:** `SELECT ... FOR UPDATE` on the event row (then booking row for cancel) inside short READ COMMITTED transactions, guarded updates (`available_seats >= $tickets AND starts_at > clock_timestamp()`), DB constraints as backstop. No app mutex, no Redis.
- **Alternatives:** Optimistic versioning (rejected: retry storms on hot events; still needs careful handling); distributed lock service (rejected: extra infrastructure, lock expiry vs transaction duration hazards); single atomic UPDATE without explicit lock (viable for decrement alone, but booking also needs idempotency replay checks, price snapshot from the locked row, and cancel needs event+booking ordering — explicit locking expresses all of it in one transaction).
- **Consequences:** Writes to the same hot event serialize — intended. Lock waiters get `lock_timeout` 3s → 503 + Retry-After for explicit client retry. Deadlock risk managed by consistent lock ordering (event → booking everywhere).
- **Validation:** 9 concurrency tests on real PostgreSQL: 20 buyers/10 seats, last-seat race, double-cancel, idempotency storm, add-seats mix, price/delete races, injected-failure rollback, lock-held-past-cutoff. Invariant `available + Σ(confirmed) = capacity` asserted after races.

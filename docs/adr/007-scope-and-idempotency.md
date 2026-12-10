# ADR 007 — Scope boundaries and booking idempotency

- **Status:** accepted
- **Context:** Booking over a network will be retried. A retry that double-decrements seats is worse than a visible failure.
- **Decision:** Optional `Idempotency-Key` (UUID) header on booking. The client generates one key per booking *intent* and reuses it on retries; a new intent gets a new key. Replay is checked inside the transaction after locking the event (same event + same ticket count → replay 200; otherwise 409 `IDEMPOTENCY_CONFLICT`). Cross-event collisions roll back the whole transaction, then the existing booking is read outside the failed transaction. Scope is deliberately narrow: general admission only, no payments, no seat maps, no refresh tokens, no Redis/queues (per plan).
- **Alternatives:** Server-generated keys (rejected: cannot survive a lost response); check-then-insert without the lock (rejected: races — the unique constraint plus event lock is the mechanism); payments/refunds (out of scope, explicitly excluded).
- **Consequences:** Keys live as long as bookings (unique per user), so replay works across any retry window. Dialog UI retains the key across network-error retries and rotates it only after a stock conflict or success.
- **Validation:** Sequential replay/mismatch tests; 10× parallel same-key storm → exactly one booking and one decrement; same-key-different-event test asserts no orphan decrement on the second event.

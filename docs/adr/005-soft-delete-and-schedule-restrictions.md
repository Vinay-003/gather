# ADR 005 — Soft deletion and restricted schedule changes

- **Status:** accepted
- **Context:** The assessment says delete/update events but doesn't define behaviour once bookings exist. Hard-deleting an event with bookings would orphan financial records; silently rescheduling would break promises to ticket holders.
- **Decision:** Deletion is soft (`deleted_at`); event codes are never reusable, even after deletion. Deletion is rejected (409 `EVENT_HAS_BOOKINGS`) while confirmed bookings exist. `starts_at` changes are rejected (409 `SCHEDULE_CHANGE_RESTRICTED`) while confirmed bookings exist; other metadata and future prices may change. Past events cannot be updated or gain seats (deletion still allowed when no confirmed bookings).
- **Alternatives:** Hard delete with cascade (rejected: destroys booking history); allow any edit (rejected: breaks buyer expectations and the cancellation window logic).
- **Consequences:** These are explicit assumptions beyond the assessment text, documented in README. The DB unique constraint on `code` covers deleted rows automatically.
- **Validation:** Events tests (soft delete → 404, code non-reuse, past-event update/seat rejection); bookings tests (delete/schedule blocked with confirmed bookings); delete-vs-book race test.

# ADR 004 — Integer paise internally, price snapshots at booking

- **Status:** accepted
- **Context:** Floating-point money miscounts. Admins may change prices after bookings exist; historical bookings must keep the price paid.
- **Decision:** Store `price_paise`, `unit_price_paise`, `total_price_paise` as bigint paise. API speaks exact decimal rupee strings ("499.00"); conversion is string-based (`rupeesToPaise`/`paiseToRupees`), never float arithmetic. Bookings copy unit price from the locked event row; a DB CHECK enforces `total = unit × tickets`.
- **Alternatives:** Decimal columns with driver floats (rejected: precision depends on client); storing only current price on the event (rejected: rewrites history when admins edit prices).
- **Consequences:** Max price 1,000,000.00 (10^8 paise) and ticket caps keep totals within bigint and safe JS integers; serialization uses decimal strings.
- **Validation:** Money unit tests (round-trips incl. large values); booking tests assert snapshot immutability after a price change and exact totals; concurrency race asserts coherent snapshot under concurrent update.

# ADR 001 — Modular monolith over microservices

- **Status:** accepted
- **Context:** One booking system, small team, assessment timeline. Booking correctness spans users, events and bookings in single transactions; splitting services would turn atomic seat decrement + booking insert into a distributed transaction problem.
- **Decision:** One backend process, modular monolith. Modules `auth`, `events`, `bookings` each own routes/service/repository; cross-module access through explicit interfaces (events repository exposed to bookings service). Composition root in `createApp`.
- **Alternatives:** Microservices (rejected: network partitions inside booking TX, operational overhead); single-file app (rejected: unmaintainable at this size).
- **Consequences:** Stateless horizontally (any replica can serve any request); scale-out is process-level. Module boundaries keep a future split possible.
- **Validation:** Module structure reviewed against spec layout; no circular imports (bookings depends on events repository interface, not vice versa).

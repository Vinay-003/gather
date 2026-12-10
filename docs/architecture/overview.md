# Gather architecture

## System

```mermaid
flowchart LR
  U[Customer or admin] --> W[React SPA on Vercel]
  W -->|HTTPS REST JWT| A[Express on Render]
  subgraph A1[Modular monolith]
  A --> M[Validation and auth middleware]
  M --> AU[Auth module]
  M --> E[Events module]
  M --> B[Bookings module]
  B -->|inventory interface| E
  AU --> D[DB adapter]
  E --> D
  B --> D
  end
  D --> P[(Supabase PostgreSQL)]
```

## Data model

```mermaid
erDiagram
  USERS ||--o{ BOOKINGS : owns
  EVENTS ||--o{ BOOKINGS : receives
  USERS { uuid id PK
  string email UK
  string password_hash
  string role }
  EVENTS { uuid id PK
  string code UK
  timestamp starts_at
  bigint price_paise
  int capacity
  int available_seats }
  BOOKINGS { uuid id PK
  uuid user_id FK
  uuid event_id FK
  int tickets
  bigint unit_price_paise
  bigint total_price_paise
  string status }
```

## Booking sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Booking service
  participant D as PostgreSQL
  C->>A: POST book + JWT + idempotency key
  A->>D: BEGIN; lock event FOR UPDATE
  A->>D: Check replay; validate DB time and stock
  alt valid
  A->>D: Decrement stock; insert booking
  A->>D: COMMIT
  A-->>C: 201 confirmed
  else invalid
  A->>D: ROLLBACK
  A-->>C: 409 or 404
  end
```

## Cancellation

```mermaid
flowchart TD
  A[Cancel request] --> B[Read booking event ID and verify owner]
  B --> C[Lock event then booking]
  C --> D{Confirmed and before start?}
  D -->|No| E[Rollback and error]
  D -->|Yes| F[Mark cancelled and restore seats]
  F --> G[Commit and return booking]
```

## Module boundaries

- `apps/api/src/modules/auth` — registration/login/JWT issuance; exposes the current-principal loader.
- `apps/api/src/modules/events` — event CRUD/search/admin ops; exposes inventory operations (lock, guarded decrement/increment) used by bookings.
- `apps/api/src/modules/bookings` — booking/cancellation/history; depends on the events repository interface only.
- `packages/contracts` — Zod DTOs shared by API and web; no DB/server imports.
- Controllers parse/validate and map responses; services own rules and transaction boundaries; repositories own SQL.
- The DB clock (`clock_timestamp()` read after lock acquisition) is authoritative for start-time cutoffs.

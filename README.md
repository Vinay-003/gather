# Gather

Gather is an event ticket booking system built for the Incubyte software
craftsmanship assessment. Customers discover upcoming events, book tickets,
and manage their bookings. Administrators create and manage events and seats.

> This README is being completed during implementation. See
> `docs/progress.md` for the current phase and `docs/testing/tdd-log.md`
> for the recorded TDD history.

## Stack

- pnpm workspace, Node 22+, TypeScript (strict), ESM
- API: Express 5, Drizzle ORM + `pg`, PostgreSQL (Supabase), Argon2id, JWT
- Web: React 19 + Vite, Tailwind CSS 4, React Router, TanStack Query
- Tests: Vitest, Supertest, Testing Library, Playwright

## AI Usage

See the "My AI Usage" section in the final version of this README and the
session records in `prompts/`.

# Browser end-to-end audit

Playwright 1.66.0 drove actual headed Chromium 160.0.8195.19 windows against Vite preview, the real Express API, and a dedicated local PostgreSQL 16 database. Each independent customer context registered its own synthetic account. The production catalogue was outside this test environment.

## Journeys

- Customer registration, search, quantity selection, booking confirmation, history, and cancellation.
- Admin sign-in, event creation, adding seats, editing a booked event's price without changing its schedule, expected deletion refusal while bookings exist, then deletion and removal from discovery after cancellation.
- Two independent customer contexts saw the same last seat, submitted concurrently, and received one HTTP 201 and one HTTP 409. The losing dialog refreshed to zero seats and disabled confirmation.
- Lost HTTP response after a real booking committed. Closing and reopening retained the original key and quantity. A real retry returned that booking without a second reservation.
- Combined name, venue, category, date, and price filters, pagination and reset, and the disabled sold-out action.
- Expired bearer token verified by the actual API, followed by redirect to sign-in.
- Layout and reachability across 320 × 568, 390 × 844, 768 × 1024, 1024 × 768, 1440 × 900, and 1920 × 1080. The detail and booking paths had no measured horizontal overflow.
- Keyboard focus stays inside the dialog. Escape closes it and returns focus to its opener. Axe checks login, registration, discovery, detail, booking dialog, booking history, and the admin list and forms. A page-error listener was used for the multi-viewport detail journey.

## Regression evidence

The first targeted RED run recorded lost retry state and stale seat counts. A second run recorded a rejected price-only edit and failure to restore focus on Escape. Those assertions passed after the fixes. Reusing a browser test database exposed that both admin cases assumed their fixtures were on the first page. The final admin tests follow the real pagination controls to locate their own fixtures. A separate RED case proved the retry dialog displayed confirmation copy after an uncertain result.

## Artifacts and reproduction

```sh
corepack pnpm --filter @gather/web exec playwright install chromium
corepack pnpm --filter @gather/web exec playwright test --headed --trace on
```

Set `TEST_DATABASE_URL` to a disposable database with a name ending in `_test`. Playwright migrates and seeds that database. Screenshots and traces are generated under `apps/web/test-results/`. The repository retains the original development screenshots under `docs/screenshots/`. Local traces can contain HTTP headers for synthetic accounts and belong outside a public submission.

Firefox and WebKit were not run. Automated axe results cover the specified screens and tags. They do not establish complete WCAG conformance or substitute for screen-reader testing.

The final populated-database rerun passed 10 of 10 tests in 33.5 seconds. It included the clear-and-type regression, the database-backed lost-response case, and the independent customer race. The live baseline's anonymous mobile login was checked separately and had zero horizontal overflow and zero uncaught page errors on that visit.

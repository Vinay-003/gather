import { expect, type Page, test } from "@playwright/test";

// The two tests consume the shared seeded event, so run them in separate
// seeded runs (each consumes the last seat):
//   QUEUED_E2E_SEATS=1  QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "two browser contexts"
//   QUEUED_E2E_SEATS=20 QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "second tab"
//   QUEUED_E2E_SEATS=20 QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "admin pauses"
//   QUEUED_E2E_SEATS=20 QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "temporary backend outage"
//   QUEUED_E2E_SEATS=1 QUEUED_E2E_BATCH_SIZE=1 QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "derived sold-out"
const stamp = Date.now();

async function register(page: Page, name: string, email: string) {
  await page.goto("/register");
  await page.getByLabel("Display name").fill(name);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("queue-scenario-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/events/, { timeout: 15_000 });
}

async function joinOneTicket(page: Page) {
  await page.getByPlaceholder("Search by event name or venue").fill("Queue Journey Test");
  await page.getByRole("link", { name: "View Queue Journey Test" }).click();
  await expect(page.getByRole("heading", { name: "Queue Journey Test" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join waiting room" })).toBeEnabled();
  await page.getByLabel("Tickets").fill("1");
  await page.getByRole("button", { name: "Join waiting room" }).click();
  await expect(page.getByRole("heading", { name: "Your waiting room" })).toBeVisible();
}

test("a delayed sold-out grant cannot reject after cancellation restocks PostgreSQL", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  try {
    const first = await firstContext.newPage();
    const second = await secondContext.newPage();
    await register(first, "Barrier First", `barrier-first-${stamp}@gather.test`);
    await joinOneTicket(first);
    await register(second, "Barrier Second", `barrier-second-${stamp}@gather.test`);
    await joinOneTicket(second);
    await expect(first.getByText("Booking confirmed")).toBeVisible({ timeout: 120_000 });
    await first.getByRole("link", { name: "View your bookings" }).click();
    await expect
      .poll(async () => (await (await request.get("http://127.0.0.1:4010/__test/blocked")).json()).blocked, {
        timeout: 120_000,
      })
      .toBe(true);
    await first.getByRole("button", { name: "Cancel booking" }).click();
    await first.getByRole("button", { name: "Yes, cancel booking" }).click();
    await expect(first.getByText("Cancelled")).toBeVisible();
    await request.post("http://127.0.0.1:4010/__test/release");
    await expect(second.getByText("Booking confirmed")).toBeVisible({ timeout: 180_000 });
    await expect(second.getByText("Request could not be completed")).toHaveCount(0);
  } finally {
    await request.post("http://127.0.0.1:4010/__test/release").catch(() => {});
    await firstContext.close();
    await secondContext.close();
  }
});

test("two browser contexts competing for the last ticket follow FIFO queue priority", async ({ browser }) => {
  test.setTimeout(180_000);
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  try {
    const first = await firstContext.newPage();
    const second = await secondContext.newPage();
    await register(first, "First In Queue", `fifo-first-${stamp}@gather.test`);
    await joinOneTicket(first);
    await expect(first.getByText("Position 1")).toBeVisible();

    await register(second, "Second In Queue", `fifo-second-${stamp}@gather.test`);
    await joinOneTicket(second);
    await expect(second.getByText("Position 2")).toBeVisible();

    // Allocation follows durable queue order, not response arrival order:
    // the first joiner confirms and the second is terminally rejected.
    await expect(first.getByText("Booking confirmed")).toBeVisible({ timeout: 120_000 });
    await expect(second.getByText("Request could not be completed")).toBeVisible({ timeout: 120_000 });
    await expect(second.getByText("INSUFFICIENT SEATS")).toBeVisible();

    // Cancellation restores the seat and reopens the sale, but the already
    // terminally rejected request is not converted into a new booking.
    await first.getByRole("link", { name: "View your bookings" }).click();
    await expect(first).toHaveURL(/\/bookings$/);
    await first.getByRole("button", { name: "Cancel booking" }).click();
    await first.getByRole("button", { name: "Yes, cancel booking" }).click();
    await expect(first.getByText("Cancelled")).toBeVisible({ timeout: 15_000 });
    await expect(second.getByText("Request could not be completed")).toBeVisible();
    // Client-side navigation keeps the in-memory session (a full goto would sign out).
    await second.getByRole("link", { name: "← Event details" }).click();
    await expect
      .poll(async () => await second.locator("body").innerText(), { timeout: 30_000 })
      .toContain("1 of 1 seats available");
  } finally {
    await firstContext.close();
    await secondContext.close();
  }
});

// Requires QUEUED_E2E_SEATS=1 QUEUED_E2E_BATCH_SIZE=1 -g "derived rejection":
// with an outstanding cap of one, the second user is still WAITING (never
// admitted) when the first user's confirmation drains the only seat and
// PostgreSQL records the sold-out cutoff. Their rejection is materialized
// terminally in the Durable Object; a later cancellation restock must not
// resurrect it, even though the seat returns to sale.
test("a derived sold-out rejection stays terminal after a cancellation restock", async ({ browser }) => {
  test.setTimeout(240_000);
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  try {
    const first = await firstContext.newPage();
    const second = await secondContext.newPage();
    await register(first, "Derived First", `derived-first-${stamp}@gather.test`);
    await joinOneTicket(first);
    await expect(first.getByText("Position 1")).toBeVisible();
    await register(second, "Derived Second", `derived-second-${stamp}@gather.test`);
    await joinOneTicket(second);
    await expect(second.getByText("Position 2")).toBeVisible();

    await expect(first.getByText("Booking confirmed")).toBeVisible({ timeout: 120_000 });
    await expect(second.getByText("Request could not be completed")).toBeVisible({ timeout: 120_000 });
    await expect(second.getByText("INSUFFICIENT SEATS")).toBeVisible();

    await first.getByRole("link", { name: "View your bookings" }).click();
    await first.getByRole("button", { name: "Cancel booking" }).click();
    await first.getByRole("button", { name: "Yes, cancel booking" }).click();
    await expect(first.getByText("Cancelled")).toBeVisible({ timeout: 15_000 });

    // The seat is back on sale, but the terminal rejection does not flip back.
    await second.getByRole("link", { name: "← Event details" }).click();
    await expect
      .poll(async () => await second.locator("body").innerText(), { timeout: 30_000 })
      .toContain("1 of 1 seats available");
    await second.goBack();
    await expect(second.getByText("Request could not be completed")).toBeVisible({ timeout: 30_000 });
    await expect(second.getByText("INSUFFICIENT SEATS")).toBeVisible();
  } finally {
    await firstContext.close();
    await secondContext.close();
  }
});

// Requires QUEUED_E2E_SEATS=20 -g "admin pauses"
test("admin pauses a sale from the browser and accepted entries still drain", async ({ browser }) => {
  test.setTimeout(180_000);
  const userContext = await browser.newContext();
  const adminContext = await browser.newContext();
  try {
    const user = await userContext.newPage();
    await register(user, "Pause Drain User", `pause-drain-${stamp}@gather.test`);
    await joinOneTicket(user);
    await expect(user.getByText("Position 1")).toBeVisible();

    const admin = await adminContext.newPage();
    await admin.goto("/login");
    await admin.getByLabel("Email", { exact: true }).fill("e2e-admin@gather.test");
    await admin.getByLabel("Password", { exact: true }).fill("e2e-admin-password-42");
    await admin.getByRole("button", { name: "Sign in", exact: true }).click();
    // Client-side navigation only: a full goto would drop the in-memory token.
    await admin.getByRole("link", { name: "Admin" }).click();
    await admin.locator('a[href="/admin/events/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/edit"]').first().click();
    await expect(admin.getByText("Current sale is SALE OPEN")).toBeVisible({ timeout: 15_000 });
    await expect(admin.getByText("Queue metrics")).toBeVisible({ timeout: 15_000 });
    await admin.getByRole("button", { name: "Pause and drain for a new sale generation" }).click();
    await expect
      .poll(async () => await admin.locator("body").innerText(), { timeout: 60_000 })
      .toMatch(/Current sale is (PAUSED|DRAFT)/);

    // The entry accepted before the pause drains to a confirmed booking.
    await expect(user.getByText("Booking confirmed")).toBeVisible({ timeout: 120_000 });

    // Retrying the same transition finalizes the successor draft sale.
    const retry = admin.getByRole("button", { name: "Retry transition drain" });
    if (await retry.isVisible().catch(() => false)) {
      await retry.click();
      await expect
        .poll(async () => await admin.locator("body").innerText(), { timeout: 60_000 })
        .toContain("Current sale is DRAFT");
    } else {
      await expect(admin.getByText("Current sale is DRAFT")).toBeVisible({ timeout: 30_000 });
    }
  } finally {
    await userContext.close();
    await adminContext.close();
  }
});

// Requires QUEUED_E2E_SEATS=20 -g "temporary backend outage"
test("a temporary backend outage is shown as interrupted, not as a rejection, and recovers", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await register(page, "Outage User", `outage-${stamp}@gather.test`);
  await joinOneTicket(page);
  await expect(page.getByText("Position 1")).toBeVisible();

  await page.route("**/waiting-room/me", async (route) => {
    if (route.request().method() === "GET") await route.abort();
    else await route.continue();
  });
  await expect(page.getByText("Connection interrupted. Your place is saved; we will retry.")).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText("Request could not be completed")).toHaveCount(0);

  await page.unroute("**/waiting-room/me");
  await page
    .getByRole("button", { name: "Try again" })
    .click()
    .catch(() => undefined);
  await expect(page.getByText("Booking confirmed")).toBeVisible({ timeout: 120_000 });
});

test("a second tab for the same user recovers the same queue entry", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext();
  try {
    const email = `duplicate-tab-${stamp}@gather.test`;
    const first = await context.newPage();
    await register(first, "Duplicate Tab User", email);
    await joinOneTicket(first);
    await expect(first.getByText("Position 1")).toBeVisible();
    await expect(first.getByText("Requested tickets: 1")).toBeVisible();

    // A new tab has no in-memory auth token; signing in again as the same
    // user must recover the existing entry instead of creating a second one.
    const second = await context.newPage();
    await second.goto("/events/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/waiting-room");
    await expect(second).toHaveURL(/\/login$/);
    await second.getByLabel("Email", { exact: true }).fill(email);
    await second.getByLabel("Password", { exact: true }).fill("queue-scenario-password-123");
    await second.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(second.getByText("Requested tickets: 1")).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => await second.locator("body").innerText())
      .toMatch(/Position 1|Booking confirmed/);
    expect(await second.locator("body").innerText()).not.toContain("Position 2");
  } finally {
    await context.close();
  }
});

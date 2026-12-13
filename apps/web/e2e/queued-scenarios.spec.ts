import { expect, type Page, test } from "@playwright/test";

// The two tests consume the shared seeded event, so run them in separate
// seeded runs (each consumes the last seat):
//   QUEUED_E2E_SEATS=1  QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "two browser contexts"
//   QUEUED_E2E_SEATS=20 QUEUED_E2E_SPEC=queued-scenarios.spec.ts -g "second tab"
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
  await page.getByRole("link", { name: "View Queue Journey Test" }).click();
  await expect(page.getByRole("heading", { name: "Queue Journey Test" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join waiting room" })).toBeEnabled();
  await page.getByLabel("Tickets").fill("1");
  await page.getByRole("button", { name: "Join waiting room" }).click();
  await expect(page.getByRole("heading", { name: "Your waiting room" })).toBeVisible();
}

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
  } finally {
    await firstContext.close();
    await secondContext.close();
  }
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

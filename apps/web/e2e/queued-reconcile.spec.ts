import { expect, test } from "@playwright/test";

// Requires QUEUED_E2E_OUTBOX_ENABLED=false QUEUED_E2E_SPEC=queued-reconcile.spec.ts:
// the API still executes the booking and persists the outbox row, but nothing
// delivers it to the Durable Object. The only path to CONFIRMED is therefore
// the Durable Object alarm reconciling the terminal result from the signed
// internal API endpoint.
const stamp = Date.now();

test("recovers a confirmed booking through reconciliation when outbox delivery never happens", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/register");
  await page.getByLabel("Display name").fill("Reconcile E2E Customer");
  await page.getByLabel("Email", { exact: true }).fill(`queue-reconcile-${stamp}@gather.test`);
  await page.getByLabel("Password", { exact: true }).fill("queue-reconcile-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/events/);

  await page.getByPlaceholder("Search by event name or venue").fill("Queue Journey Test");
  await page.getByRole("link", { name: "View Queue Journey Test" }).click();
  await expect(page.getByRole("heading", { name: "Queue Journey Test" })).toBeVisible();
  await page.getByLabel("Tickets").fill("2");
  await page.getByRole("button", { name: "Join waiting room" }).click();
  await expect(page.getByRole("heading", { name: "Your waiting room" })).toBeVisible();
  await expect(page.getByText("Position 1")).toBeVisible();
  await expect(page.getByText("Requested tickets: 2")).toBeVisible();

  await expect(page.getByText("Booking confirmed")).toBeVisible({ timeout: 150_000 });
  await expect(page.getByRole("link", { name: "View your bookings" })).toBeVisible();
});

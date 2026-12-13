import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const stamp = Date.now();

test("customer joins a queued sale and is admitted through to a confirmed booking", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/register");
  await page.getByLabel("Display name").fill("Queue E2E Customer");
  await page.getByLabel("Email", { exact: true }).fill(`queue-e2e-${stamp}@gather.test`);
  await page.getByLabel("Password", { exact: true }).fill("queue-e2e-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert"))
    .toBeHidden({ timeout: 1_000 })
    .catch(() => undefined);
  await expect(page).toHaveURL(/\/events/);

  const gatewayResponses: number[] = [];
  let joins = 0;
  page.on("response", (response) => {
    if (response.url().startsWith("http://localhost:8809/api/")) gatewayResponses.push(response.status());
    if (response.url().endsWith("/waiting-room/join")) joins++;
  });
  await page.getByPlaceholder("Search by event name or venue").fill("Queue Journey Test");
  await page.getByRole("link", { name: "View Queue Journey Test" }).click();
  await expect(page.getByRole("heading", { name: "Queue Journey Test" })).toBeVisible();
  await expect(page.getByText("High-demand sale")).toBeVisible();
  await expect(page.getByRole("button", { name: "Join waiting room" })).toBeEnabled();
  const before = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(before).toBeLessThanOrEqual(390);
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations,
  ).toHaveLength(0);

  await page.getByLabel("Tickets").fill("2");
  await page.getByRole("button", { name: "Join waiting room" }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${eventId}/waiting-room$`));
  await expect(page.getByRole("heading", { name: "Your waiting room" })).toBeVisible();
  await expect(page.getByText("Waiting for admission")).toBeVisible();
  await expect(page.getByText("Position 1")).toBeVisible();
  await expect(page.getByText("Requested tickets: 2")).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("Email", { exact: true }).fill(`queue-e2e-${stamp}@gather.test`);
  await page.getByLabel("Password", { exact: true }).fill("queue-e2e-password-123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${eventId}/waiting-room$`));
  await expect(page.getByText("Requested tickets: 2")).toBeVisible();
  expect(joins).toBe(1);
  // The alarm pump admits the entry, PostgreSQL executes it, and the signed
  // outbox result returns the entry to CONFIRMED without a page reload.
  await expect(page.getByText("Booking confirmed")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("link", { name: "View your bookings" })).toBeVisible();
  expect(gatewayResponses).toContain(202);
  expect(gatewayResponses).toContain(200);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations,
  ).toHaveLength(0);
});

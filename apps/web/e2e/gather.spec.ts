import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const shotsDir = join(here, "../../../docs/screenshots");

async function shot(page: Page, name: string) {
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, name), fullPage: false });
}

const stamp = Date.now();
const customer = {
  displayName: "E2E Customer",
  email: `e2e-customer-${stamp}@gather.test`,
  password: "e2e-password-123",
};
const admin = { email: "e2e-admin@gather.test", password: "e2e-admin-password-42" };

async function register(page: Page, email = customer.email) {
  await page.goto("/register");
  await page.getByLabel("Display name").fill(customer.displayName);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(customer.password);
  await page.getByRole("button", { name: "Create account" }).click();
  try {
    await expect(page).toHaveURL(/\/events/, { timeout: 8_000 });
  } catch {
    // Transient backend latency: values are retained, resubmit once.
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page).toHaveURL(/\/events/);
  }
}

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  try {
    await expect(page).toHaveURL(/\/events/, { timeout: 8_000 });
  } catch {
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/events/);
  }
}

test("customer journey: register, discover, book, history, cancel", async ({ page }) => {
  await register(page);
  await expect(page.getByRole("heading", { name: /discover experiences/i })).toBeVisible();
  await shot(page, "discovery-1440.png");

  // Seeded catalogue should be findable via search (debounced into URL).
  await page.getByLabel(/search events/i).fill("Monsoon Jazz");
  await expect(page).toHaveURL(/q=Monsoon\+Jazz/);
  await expect(page.getByRole("heading", { name: "Monsoon Jazz Night" })).toBeVisible();
  await expect(page.getByText("1 upcoming event")).toBeVisible();

  await page.getByRole("button", { name: "Book tickets" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Increase tickets" }).click();
  await shot(page, "booking-dialog-1440.png");
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await expect(page.getByText("Booking confirmed")).toBeVisible();
  await shot(page, "booking-confirmed-1440.png");

  await page.getByRole("link", { name: "View my bookings" }).click();
  await expect(page).toHaveURL(/\/bookings/);
  await expect(page.getByText("Monsoon Jazz Night")).toBeVisible();
  await shot(page, "my-bookings-1440.png");

  await page.getByRole("button", { name: "Cancel booking" }).first().click();
  await expect(page.getByRole("dialog").getByText(/cancel this booking/i)).toBeVisible();
  await page.getByRole("button", { name: "Yes, cancel booking" }).click();
  await expect(page.getByText("Cancelled")).toBeVisible();
});

test("admin journey: sign in, create event via form, add seats", async ({ page }) => {
  await login(page, admin.email, admin.password);
  await page.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(/\/admin\/events/);
  await shot(page, "admin-list-1440.png");

  await page.getByRole("link", { name: "New event" }).click();
  const code = `E2E-${stamp}`;
  await page.getByLabel("Event code").fill(code);
  await page.getByLabel("Category").selectOption("SPORTS");
  await page.getByLabel("Event name").fill("E2E Test Match");
  await page.getByLabel("Venue").fill("E2E Arena");
  const future = new Date(Date.now() + 2 * 86_400_000);
  const local = future.toISOString().slice(0, 16);
  await page.getByLabel(/starts at/i).fill(local);
  await page.getByLabel(/ticket price/i).fill("250.00");
  await page.getByLabel("Available seats").fill("10");
  await page.getByRole("button", { name: "Create event" }).click();
  await expect(page).toHaveURL(/\/admin\/events$/);
  await expect(page.getByText(code).first()).toBeVisible();
  await shot(page, "admin-created-1440.png");

  const row = page.locator("tr", { hasText: code });
  await row.getByRole("button", { name: "Add seats" }).click();
  await page.getByLabel("Seats to add").fill("5");
  await page.getByRole("button", { name: "Add seats" }).last().click();
  await expect(row.getByText("15 / 15")).toBeVisible();
});

test("mobile viewport: discovery and booking dialog fit without horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page, `e2e-mobile-${stamp}@gather.test`);
  await expect(page.getByRole("heading", { name: /discover experiences/i })).toBeVisible();
  await shot(page, "discovery-390.png");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.getByRole("button", { name: "Book tickets" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await shot(page, "booking-dialog-390.png");
});

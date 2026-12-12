import { expect, test, type Page } from "@playwright/test";

const bounds = (page: Page) =>
  page
    .getByRole("banner")
    .getByRole("link")
    .evaluateAll((links) =>
      links.map((link) => {
        const { x, y, width, height } = link.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );

const fits = (page: Page) =>
  expect
    .poll(() => page.locator("html").evaluate((html) => html.scrollWidth - html.clientWidth))
    .toBeLessThanOrEqual(0);

test("navigation holds its position between a long catalogue and a short bookings page", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.goto("/register");
  await page.getByLabel("Display name").fill("Layout customer");
  await page.getByLabel("Email", { exact: true }).fill(`layout-${Date.now()}@gather.test`);
  await page.getByLabel("Password", { exact: true }).fill("layout-customer-password");
  await page.getByRole("button", { name: "Create account" }).click();
  const firstEvent = page.getByRole("region", { name: "Events", exact: true }).getByRole("article").first();
  await expect(firstEvent).toBeVisible();

  const primary = page.getByRole("navigation", { name: "Primary" });
  const discover = primary.getByRole("link", { name: "Discover", exact: true });
  const bookings = primary.getByRole("link", { name: "My bookings" });
  for (const width of [320, 375, 640, 768, 1024, 1100, 1440, 1920]) {
    await page.setViewportSize({ width, height: 850 });
    await fits(page);
    const initial = await bounds(page);
    await bookings.click();
    await expect(page.getByText("No bookings yet")).toBeVisible();
    await fits(page);
    expect(await bounds(page), `header geometry at ${width}px`).toEqual(initial);
    await discover.click();
    await expect(firstEvent).toBeVisible();
  }
});

test("admin actions remain within their cards or table on small and wide screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 850 });
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("e2e-admin@gather.test");
  await page.getByLabel("Password", { exact: true }).fill("e2e-admin-password-42");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Admin" }).click();
  await expect(page.getByRole("button", { name: "Add seats" }).first()).toBeVisible();
  for (const width of [320, 375, 640, 768, 820, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await fits(page);
    expect(
      await page.getByRole("button", { name: "Add seats" }).evaluateAll((buttons) =>
        buttons.every((button) => {
          const region = button.closest("table")?.parentElement ?? button.closest("li")!;
          return (
            region.scrollWidth <= region.clientWidth &&
            button.getBoundingClientRect().right <= region.getBoundingClientRect().right
          );
        }),
      ),
      `admin actions at ${width}px`,
    ).toBe(true);
  }
  await page.getByRole("link", { name: "New event" }).click();
  await expect(page.getByRole("heading", { name: "New event" })).toBeVisible();
  for (const width of [320, 375, 640, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await fits(page);
    await expect(page.getByLabel("Starts at (IST)")).toBeVisible();
  }
});

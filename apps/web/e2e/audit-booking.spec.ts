import { createHmac, randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { findAdminRow } from "./admin-table.js";

const api = "http://localhost:4000";

async function createEvent(request: APIRequestContext, seats: number) {
  const admin = await request.post(`${api}/api/auth/login`, {
    data: { email: "e2e-admin@gather.test", password: "e2e-admin-password-42" },
  });
  expect(admin.ok()).toBeTruthy();
  const { accessToken } = await admin.json();
  const code = `AUD-${randomUUID().slice(0, 12)}`;
  const startsAt = new Date(Date.now() + 2 * 3_600_000);
  startsAt.setUTCSeconds(37, 123);
  const event = await request.post(`${api}/api/events`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: {
      code,
      name: code,
      venue: "Local Audit Hall",
      category: "CONCERT",
      startsAt: startsAt.toISOString(),
      ticketPrice: "120.25",
      availableSeats: seats,
    },
  });
  expect(event.status()).toBe(201);
  return { ...(await event.json()), token: accessToken } as {
    id: string;
    name: string;
    token: string;
    startsAt: string;
  };
}

async function register(page: Page) {
  await page.goto("/register");
  await page.getByLabel("Display name").fill("Audit Customer");
  await page.getByLabel("Email", { exact: true }).fill(`audit-${randomUUID()}@gather.test`);
  await page.getByLabel("Password", { exact: true }).fill("local-audit-only-passphrase");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/events$/);
}

async function openFromDiscovery(page: Page, name: string) {
  await page.getByLabel(/search events/i).fill(name);
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === name);
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await card.getByRole("button", { name: "Book tickets" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

test("lost response after commit preserves the exact order across dialog reopen", async ({
  page,
  request,
}, info) => {
  const event = await createEvent(request, 5);
  await register(page);
  await openFromDiscovery(page, event.name);
  await page.getByRole("button", { name: "Increase tickets" }).click();
  const endpoint = `**/api/events/${event.id}/book`;
  let firstKey: string | undefined;
  let firstId: string | undefined;
  await page.route(
    endpoint,
    async (route) => {
      firstKey = route.request().headers()["idempotency-key"];
      expect(route.request().postDataJSON()).toEqual({ tickets: 2 });
      const actual = await route.fetch();
      expect(actual.status()).toBe(201);
      firstId = (await actual.json()).id;
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await expect(page.getByRole("button", { name: "Retry booking" })).toBeVisible();
  await expect(page.getByRole("dialog").getByText(/reservation confirmed/i)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("network-recovery.png") });
  expect(firstId).toBeTruthy();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Book tickets" }).click();
  await expect(page.getByRole("button", { name: "Retry booking" })).toBeVisible();
  await expect(page.getByLabel("Tickets", { exact: true })).toHaveValue("2");
  await expect(page.getByLabel("Tickets", { exact: true })).toBeDisabled();
  const outgoing = page.waitForRequest((r) => r.url().endsWith(`/${event.id}/book`));
  const incoming = page.waitForResponse((r) => r.url().endsWith(`/${event.id}/book`));
  await page.getByRole("button", { name: "Retry booking" }).click();
  expect((await outgoing).headers()["idempotency-key"]).toBe(firstKey);
  expect((await outgoing).postDataJSON()).toEqual({ tickets: 2 });
  expect((await incoming).status()).toBe(200);
  await expect(page.getByRole("dialog").getByText(firstId!, { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "View my bookings" }).click();
  await expect(page.getByText(event.name, { exact: true })).toHaveCount(1);
  const current = await request.get(`${api}/api/events/${event.id}`, {
    headers: { Authorization: `Bearer ${event.token}` },
  });
  expect((await current.json()).availableSeats).toBe(3);
});

test("two independent customers racing for one seat see the actual remaining inventory", async ({
  browser,
  request,
}, info) => {
  const event = await createEvent(request, 1);
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const pages = await Promise.all(contexts.map((context) => context.newPage()));
    await Promise.all(pages.map((page) => register(page)));
    await Promise.all(pages.map((page) => openFromDiscovery(page, event.name)));
    const responses = pages.map((page) => page.waitForResponse((r) => r.url().endsWith(`/${event.id}/book`)));
    await Promise.all(pages.map((page) => page.getByRole("button", { name: "Confirm booking" }).click()));
    const statuses = await Promise.all(
      responses.map(async (promise, i) => ({ status: (await promise).status(), i })),
    );
    expect(statuses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const loser = pages[statuses.find(({ status }) => status === 409)!.i]!;
    const winner = pages[statuses.find(({ status }) => status === 201)!.i]!;
    await expect(winner.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    await expect(loser.getByRole("alert")).toContainText("not enough seats");
    await expect(loser.getByRole("dialog").getByText("0 seats available")).toBeVisible();
    await expect(loser.getByRole("button", { name: "Confirm booking" })).toBeDisabled();
    await loser.screenshot({ path: info.outputPath("last-seat-conflict.png") });
    await winner.getByRole("link", { name: "View my bookings" }).click();
    await expect(winner.getByText(event.name, { exact: true })).toBeVisible();
    await loser.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await loser.getByRole("link", { name: "My bookings", exact: true }).click();
    await expect(loser.getByText(event.name, { exact: true })).toHaveCount(0);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test("admin can edit booked-event metadata, preserve the exact schedule, and delete an eligible event", async ({
  page,
  request,
}, info) => {
  const event = await createEvent(request, 5);
  const headers = { Authorization: `Bearer ${event.token}` };
  const booking = await request.post(`${api}/api/events/${event.id}/book`, { headers, data: { tickets: 5 } });
  expect(booking.status()).toBe(201);
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("e2e-admin@gather.test");
  await page.getByLabel("Password", { exact: true }).fill("e2e-admin-password-42");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  let row = await findAdminRow(page, event.name);
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations,
  ).toHaveLength(0);
  await row.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByRole("heading", { name: "Edit event" })).toBeVisible();
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations,
  ).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("event-edit.png") });
  await page.getByLabel(/ticket price/i).fill("149.75");
  const updated = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith(event.id));
  await page.getByRole("button", { name: "Save changes" }).click();
  const saved = await updated;
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ startsAt: event.startsAt, availableSeats: 0 });
  await expect(page).toHaveURL(/\/admin\/events$/);
  row = await findAdminRow(page, event.name);
  await expect(row.getByText("₹149.75")).toBeVisible();

  await row.getByRole("button", { name: `Delete ${event.name}` }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Delete event" }).click();
  await expect(dialog.getByRole("alert")).toContainText("confirmed bookings");
  await dialog.getByRole("button", { name: "Keep event", exact: true }).click();
  const record = await booking.json();
  const cancelled = await request.post(`${api}/api/bookings/${record.id}/cancel`, { headers, data: {} });
  expect(cancelled.status()).toBe(200);
  await row.getByRole("button", { name: `Delete ${event.name}` }).click();
  await dialog.getByRole("button", { name: "Delete event" }).click();
  await expect(row).toHaveCount(0);
  const search = await request.get(`${api}/api/events/search?q=${event.name}`, { headers });
  expect((await search.json()).total).toBe(0);
});

test("booking dialog traps focus, Escape restores the opener, and core screens pass axe", async ({
  page,
  request,
}, info) => {
  const event = await createEvent(request, 4);
  const audits = [];
  const scan = async (screen: string) => {
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    audits.push({
      screen,
      violations: violations.map(({ id, nodes }) => ({ id, selectors: nodes.map(({ target }) => target) })),
    });
  };
  await page.goto("/login");
  await scan("login");
  await page.screenshot({ path: info.outputPath("login.png") });
  await page.goto("/register");
  await scan("registration");
  await page.screenshot({ path: info.outputPath("registration.png") });
  await register(page);
  await page.getByLabel(/search events/i).fill(event.name);
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === event.name);
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: event.name, exact: true }) });
  await expect(card).toBeVisible();
  await scan("filtered discovery");
  await page.screenshot({ path: info.outputPath("filtered-discovery.png") });
  const opener = card.getByRole("button", { name: "Book tickets" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await scan("booking dialog");
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await info.attach("axe-results", {
    body: JSON.stringify(audits, null, 2),
    contentType: "application/json",
  });
  await expect(opener).toBeFocused();
  expect(audits.flatMap(({ violations }) => violations)).toEqual([]);
});

test("six viewport sizes keep the booking controls usable without overflow", async ({
  page,
  request,
  browser,
}, info) => {
  const event = await createEvent(request, 4);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await register(page);
  await page.getByLabel(/search events/i).fill(event.name);
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === event.name);
  await page.getByRole("link", { name: event.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: event.name })).toBeVisible();
  const assertFits = async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  };
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [768, 1024],
    [1024, 768],
    [1440, 900],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    await assertFits();
    await page.getByRole("button", { name: "Book tickets" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Confirm booking" })).toBeInViewport();
    await assertFits();
    if ([320, 390, 1440].includes(width))
      await page.screenshot({ path: info.outputPath(`booking-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath("event-detail.png") });
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations,
  ).toHaveLength(0);
  await page.getByRole("link", { name: "My bookings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "My bookings", exact: true })).toBeVisible();
  await expect(page.getByText(/no bookings/i)).toBeVisible();
  for (const screen of ["history"]) {
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(
      violations.map(({ id }) => id),
      screen,
    ).toEqual([]);
  }
  await info.attach("browser-version", { body: browser.version(), contentType: "text/plain" });
  expect(errors).toEqual([]);
});

test("search filters combine, pagination resets, and the sold-out action remains disabled", async ({
  page,
  request,
}, info) => {
  const fixture = await createEvent(request, 1);
  const headers = { Authorization: `Bearer ${fixture.token}` };
  const name = `Filtered ${randomUUID().slice(0, 8)}`;
  await Promise.all(
    Array.from({ length: 14 }, async (_, i) => {
      const created = await request.post(`${api}/api/events`, {
        headers,
        data: {
          code: `F-${randomUUID().slice(0, 16)}`,
          name: `${name} ${i}`,
          venue: "Portable Test Hall",
          category: "CONCERT",
          startsAt: fixture.startsAt,
          ticketPrice: "33.45",
          availableSeats: 2,
        },
      });
      expect(created.status()).toBe(201);
    }),
  );
  await register(page);
  await page.getByLabel(/search events/i).fill(name);
  await expect(page.getByText("14 upcoming events")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await page.getByRole("button", { name: "Music", exact: true }).click();
  await expect(page.getByText("Page 1 of 2")).toBeVisible();
  await page.getByLabel("Venue", { exact: true }).fill("Portable Test Hall");
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(fixture.startsAt),
  );
  await page.getByLabel("From", { exact: true }).fill(day);
  await page.getByLabel("To", { exact: true }).fill(day);
  await page.getByLabel(/min price/i).fill("33.45");
  await page.getByLabel(/max price/i).fill("33.45");
  await expect(page.getByText("14 upcoming events")).toBeVisible();
  await page.getByLabel(/max price/i).fill("33.44");
  await page.getByLabel(/min price/i).fill("0");
  await expect(page.getByLabel(/max price/i)).toHaveValue("33.44");
  await expect(page.getByLabel(/min price/i)).toHaveValue("0");
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("maxPrice") === "33.44" && url.searchParams.get("minPrice") === "0",
  );
  await expect(page.getByText("No events match those filters")).toBeVisible();
  await page.getByRole("button", { name: "Clear all filters" }).first().click();

  await page.getByLabel(/search events/i).fill("Hamlet, Retold");
  await expect(page.getByRole("heading", { name: "Hamlet, Retold" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sold out", exact: true })).toBeDisabled();
  await page.screenshot({ path: info.outputPath("sold-out.png") });
});

test("an expired API session sends the user back to login and hides admin navigation", async ({ page }) => {
  await register(page);
  await expect(page.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await page.route(
    "**/api/bookings/me**",
    async (route) => {
      const auth = route.request().headers().authorization!;
      const [header, payload] = auth.slice("Bearer ".length).split(".");
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
      claims.exp = 1;
      const parts = `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
      const signature = createHmac("sha256", "e2e-test-secret-for-local-runs-only-32bytes")
        .update(parts)
        .digest("base64url");
      const actual = await route.fetch({
        headers: { ...route.request().headers(), authorization: `Bearer ${parts}.${signature}` },
      });
      expect(actual.status()).toBe(401);
      await route.fulfill({ response: actual });
    },
    { times: 1 },
  );
  await page.getByRole("link", { name: "My bookings", exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
});

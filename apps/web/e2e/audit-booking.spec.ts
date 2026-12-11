import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const api = "http://localhost:4000";

async function createEvent(request: APIRequestContext, seats: number) {
  const admin = await request.post(`${api}/api/auth/login`, {
    data: { email: "e2e-admin@gather.test", password: "e2e-admin-password-42" },
  });
  expect(admin.ok()).toBeTruthy();
  const { accessToken } = await admin.json();
  const code = `AUD-${randomUUID().slice(0, 12)}`;
  const event = await request.post(`${api}/api/events`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: {
      code, name: code, venue: "Local Audit Hall", category: "CONCERT",
      startsAt: new Date(Date.now() + 86_400_000).toISOString(), ticketPrice: "120.25",
      availableSeats: seats,
    },
  });
  expect(event.status()).toBe(201);
  return { ...await event.json(), token: accessToken } as { id: string; name: string; token: string };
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

test("lost response after commit preserves the exact order across dialog reopen", async ({ page, request }, info) => {
  const event = await createEvent(request, 5);
  await register(page);
  await openFromDiscovery(page, event.name);
  await page.getByRole("button", { name: "Increase tickets" }).click();
  const endpoint = `**/api/events/${event.id}/book`;
  let firstKey: string | undefined;
  let firstId: string | undefined;
  await page.route(endpoint, async (route) => {
    firstKey = route.request().headers()["idempotency-key"];
    expect(route.request().postDataJSON()).toEqual({ tickets: 2 });
    const actual = await route.fetch();
    expect(actual.status()).toBe(201);
    firstId = (await actual.json()).id;
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await expect(page.getByRole("button", { name: "Retry booking" })).toBeVisible();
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
  const current = await request.get(`${api}/api/events/${event.id}`, { headers: { Authorization: `Bearer ${event.token}` } });
  expect((await current.json()).availableSeats).toBe(3);
});

test("two independent customers racing for one seat see the actual remaining inventory", async ({ browser, request }, info) => {
  const event = await createEvent(request, 1);
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const pages = await Promise.all(contexts.map((context) => context.newPage()));
    await Promise.all(pages.map((page) => register(page)));
    await Promise.all(pages.map((page) => openFromDiscovery(page, event.name)));
    const responses = pages.map((page) => page.waitForResponse((r) => r.url().endsWith(`/${event.id}/book`)));
    await Promise.all(pages.map((page) => page.getByRole("button", { name: "Confirm booking" }).click()));
    const statuses = await Promise.all(responses.map(async (promise, i) => ({ status: (await promise).status(), i })));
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

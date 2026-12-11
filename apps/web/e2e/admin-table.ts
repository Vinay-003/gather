import { expect, type Page } from "@playwright/test";

export async function findAdminRow(page: Page, text: string) {
  const table = page.getByRole("table");
  const row = table.getByRole("row").filter({ hasText: text });
  const pagination = page.getByRole("navigation", { name: "Pagination" });
  const next = pagination.getByRole("button", { name: "Next" });
  await expect(table).toBeVisible();
  while (!(await row.count())) {
    if (!(await next.count()) || !(await next.isEnabled())) {
      throw new Error(`Admin event ${text} was not found on any page`);
    }
    const counter = await pagination.getByText(/^Page \d+$/).textContent();
    const nextPage = Number(counter?.split(" ")[1]) + 1;
    await next.click();
    await expect(pagination.getByText(`Page ${nextPage}`, { exact: true })).toBeVisible();
    await expect(table).toBeVisible();
  }
  return row;
}

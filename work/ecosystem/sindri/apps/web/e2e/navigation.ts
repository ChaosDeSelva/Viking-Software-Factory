import type { Page } from "@playwright/test";

/** Project tabs live in the top bar; global pages (Projects, Settings, …) in the bottom bar. */
export async function nav(page: Page, name: string) {
  const label = new RegExp(`^${name}( \\d+)?$`);
  const link = page
    .getByRole("navigation", { name: /^(Project pages|Global pages)$/ })
    .getByRole("link", { name: label })
    .first();
  if (await link.isVisible()) return link.click();
  await page.getByRole("button", { name: /^Project pages \(current:/ }).click();
  await page.getByRole("menuitem", { name: label }).click();
}

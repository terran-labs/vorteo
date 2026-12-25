import type { Page } from "@playwright/test";

/** Rewinding asks first; the menu only chooses what goes back. */
export async function confirmRewind(page: Page): Promise<void> {
  await page.getByRole("dialog").getByRole("button", { name: "Rewind", exact: true }).click();
}

import type { Locator, Page } from "@playwright/test";
import { expect } from "../fixtures";

/** A menu answers Escape and the arrow keys only once focus has moved into it. */
export async function expectMenuHasFocus(menu: Locator): Promise<void> {
  await expect
    .poll(() => menu.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
}

/** Closes the open desktop menu from the keyboard. */
export async function closeMenuWithEscape(page: Page): Promise<void> {
  await expectMenuHasFocus(page.locator('[data-menu-surface="true"]'));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

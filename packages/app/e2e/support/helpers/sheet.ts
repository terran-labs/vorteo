import { expect, type Locator, type Page } from "@playwright/test";

/** A sheet tab's body, named after the tab it shows. */
export function sheet(page: Page, label: string): Locator {
  return page.getByRole("dialog", { name: label });
}

/** A sheet tab's header carries its title, Close and optional Open as tab glyph. */
export function sheetHeader(page: Page, label: string): Locator {
  return page.getByTestId("sheet-tab-header").filter({ hasText: label });
}

/** Where `tapSheetBackdrop` taps: beside a drawer, above its top edge. */
const BESIDE_DRAWER = { x: 10, y: 10 };

/** The sheet covers the page behind it: the tap that dismisses a drawer lands on this sheet. */
export async function expectSheetCoversPage(page: Page, label: string): Promise<void> {
  await expect
    .poll(() =>
      sheetHeader(page, label).evaluate(
        (header, point) => header.contains(document.elementFromPoint(point.x, point.y)),
        BESIDE_DRAWER,
      ),
    )
    .toBe(true);
}

export async function expectOpenTabCount(page: Page, count: number): Promise<void> {
  await expect(
    page.getByRole("button", { name: `Switch tabs (${count} open)` }).filter({ visible: true }),
  ).toBeVisible();
}

export async function closeSheet(page: Page, label: string): Promise<void> {
  await sheetHeader(page, label).getByRole("button", { name: "Close" }).click();
  await expect(sheet(page, label)).toHaveCount(0);
}

/** Standalone subagent sheets dismiss onto the fork supporting card, without a Back header. */
export async function dismissSheetToCard(page: Page, label: string): Promise<void> {
  await expect(
    sheetHeader(page, label).getByRole("button", { name: "Back", exact: true }),
  ).toHaveCount(0);
  await closeSheet(page, label);
}

export async function openSheetAsTab(page: Page, label: string): Promise<void> {
  await sheetHeader(page, label).getByRole("button", { name: "Open as tab" }).click();
  await expect(sheet(page, label)).toHaveCount(0);
}

export async function replaceSheetFileText(
  page: Page,
  label: string,
  content: string,
): Promise<void> {
  const editor = sheet(page, label).getByTestId("file-source-editor").locator(".cm-content");
  await editor.click();
  await editor.press("ControlOrMeta+A");
  await editor.pressSequentially(content);
}

export async function selectTabFromSwitcher(page: Page, label: string): Promise<void> {
  await page
    .getByRole("button", { name: /Switch tabs/ })
    .filter({ visible: true })
    .click();
  await expect(page.getByText("Thread tabs", { exact: true })).toBeVisible();
  const option = page.getByText(label, { exact: true }).filter({ visible: true }).last();
  await expect(option).toBeVisible();
  await option.click();
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

/** Each open sheet renders its own backdrop, so counting them counts the sheets. */
export async function expectOneSheetOpen(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(1);
}

export async function expectNoSheetOpen(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

/** Taps the top sheet's backdrop; each stacked sheet renders its own, top last. */
export async function tapSheetBackdrop(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "Bottom sheet backdrop" })
    .last()
    .click({ position: BESIDE_DRAWER });
}

/** Runs a close that hits the unsaved-changes guard, and declines the discard. */
export async function expectDeclinedDiscardPrompt(
  page: Page,
  close: () => Promise<void>,
): Promise<void> {
  const prompt = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog.dismiss();
    return message;
  });
  await close();
  expect(await prompt).toContain("discard the draft");
}

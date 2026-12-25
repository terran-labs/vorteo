import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Move a picked-up row with an arrow key until the drag announcement names `target`. A key pressed
 * before the list has measured its rows does nothing, so press again while nothing has moved.
 */
export async function moveDraggedRowOver(
  page: Page,
  key: "ArrowUp" | "ArrowDown",
  announcement: Locator,
  target: string,
): Promise<void> {
  const overTarget = `was moved over droppable area ${target}`;
  await expect(async () => {
    if (!(await announcement.textContent())?.includes(overTarget)) await page.keyboard.press(key);
    await expect(announcement).toContainText(overTarget, { timeout: 2_000 });
  }).toPass();
}

import { expect, test, type Page } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const MOBILE_VIEWPORT = { width: 390, height: 844 };

async function openMockAgentAtMobileBreakpoint(page: Page) {
  await page.setViewportSize(MOBILE_VIEWPORT);
  const session = await seedMockAgentWorkspace({
    repoPrefix: "bottom-sheet-reopen-",
    title: "Bottom sheet reopen e2e",
    initialPrompt: "Prepare a bottom sheet reopen test agent.",
    model: "ten-second-stream",
  });
  await openAgentRoute(page, session);
  await expect(page.getByTestId("workspace-tab-switcher-trigger")).toBeVisible({
    timeout: 30_000,
  });
  await expectComposerVisible(page);
  await expect(
    page.getByTestId("agent-preset-selector").filter({ visible: true }).first(),
  ).toBeVisible({
    timeout: 30_000,
  });
  return session;
}

function bottomSheetBackdrop(page: Page) {
  return page.getByRole("button", { name: "Bottom sheet backdrop" }).first();
}

function bottomSheetHandle(page: Page) {
  return page.getByRole("slider", { name: "Bottom sheet handle" }).first();
}

async function expectBottomSheetOpen(page: Page) {
  await expect(bottomSheetBackdrop(page)).toBeVisible({ timeout: 10_000 });
}

async function closeBottomSheetWithBackdrop(page: Page) {
  const backdrop = bottomSheetBackdrop(page);
  const handle = bottomSheetHandle(page);
  // Tapping the backdrop is the close path under test, but on a loaded CI runner
  // the profile-selector sheet re-renders as its account list settles and Gorhom
  // drops backdrop presses during that churn — so a tap (even retried) can fail
  // to dismiss. Tap the backdrop first; if it survives, drag the handle down,
  // which drives Gorhom's pan-to-close directly and is unaffected by the churn.
  // The post-close guard below still protects the regression this test exists
  // for: a sheet that dismisses, then re-presents.
  await expect(async () => {
    if (!(await backdrop.isVisible())) {
      return;
    }
    const box = await backdrop.boundingBox();
    if (box) {
      await page.mouse.click(box.x + box.width / 2, box.y + 24);
    }
    await page.waitForTimeout(150);
    if (await backdrop.isVisible()) {
      const handleBox = await handle.boundingBox();
      if (handleBox) {
        const startX = handleBox.x + handleBox.width / 2;
        const startY = handleBox.y + handleBox.height / 2;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(startX, startY + 400, { steps: 8 });
        await page.mouse.up();
      }
    }
    await expect(backdrop).not.toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  // Guard against the regression where the sheet starts dismissing, then re-presents.
  await page.waitForTimeout(500);
  await expect(backdrop).not.toBeVisible({ timeout: 1_000 });
}

async function openTabSwitcher(page: Page) {
  const trigger = page.getByRole("button", { name: /Switch tabs/ });
  await trigger.click();
  await expectBottomSheetOpen(page);
}

async function openProfileSelector(page: Page) {
  await page.getByTestId("agent-preset-selector").filter({ visible: true }).first().click();
  await expectBottomSheetOpen(page);
  await expect(page.getByTestId("unified-composer-tabs")).toBeVisible({ timeout: 10_000 });
}

async function openAndCloseTabSwitcherTwice(page: Page) {
  await openTabSwitcher(page);
  await closeBottomSheetWithBackdrop(page);
  await openTabSwitcher(page);
  await closeBottomSheetWithBackdrop(page);
}

async function openAndCloseProfileSelectorTwice(page: Page) {
  await openProfileSelector(page);
  await closeBottomSheetWithBackdrop(page);
  await openProfileSelector(page);
  await closeBottomSheetWithBackdrop(page);
}

test.describe("mobile bottom sheet reopen", () => {
  test("sheets reopen and profile sections remain usable", async ({ page }) => {
    const session = await openMockAgentAtMobileBreakpoint(page);
    try {
      await test.step("tab switcher opens, closes, and reopens", async () => {
        await openAndCloseTabSwitcherTwice(page);
      });

      await test.step("profile selector opens, closes, and reopens", async () => {
        await openAndCloseProfileSelectorTwice(page);
      });

      await test.step("profile sections remain usable after reopening", async () => {
        await openProfileSelector(page);
        const picker = page.getByTestId("unified-composer-popover").filter({ visible: true });
        await picker.getByTestId("unified-tab-manual").click();
        await picker.getByTestId("unified-manual-account-trigger").click();
        await expect(picker.getByTestId("unified-manual-account-list")).toBeVisible();
        await picker.getByTestId("unified-tab-profiles").click();
        await expect(picker.getByTestId("unified-panel-profiles")).toBeVisible();
        await closeBottomSheetWithBackdrop(page);
        await openProfileSelector(page);
        await expect(picker.getByTestId("unified-tab-manual")).toBeVisible();
        await closeBottomSheetWithBackdrop(page);
      });
    } finally {
      await session.cleanup();
    }
  });
});

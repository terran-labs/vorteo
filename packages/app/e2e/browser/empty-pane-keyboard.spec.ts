import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { explorerSidebar, waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

function visibleNewTabPanel(page: Page): Locator {
  return page.getByTestId("workspace-new-tab-panel").filter({ visible: true });
}

async function expectLauncherSelection(launcher: Locator, name: string): Promise<void> {
  await expect(launcher.getByRole("button", { name, exact: true })).toBeFocused();
}

test.describe("New tab keyboard launcher", () => {
  test("Cmd+E shows and hides the thread's cards", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "explorer-keyboard-",
      title: "Explorer keyboard",
    });

    try {
      await openAgentRoute(page, agent);
      await waitForWorkspaceTabsVisible(page);
      const explorer = explorerSidebar(page);
      const toggle = page
        .getByTestId("workspace-explorer-toggle")
        .filter({ visible: true })
        .first();
      const open = (await toggle.getAttribute("aria-expanded")) === "true";

      await page.keyboard.press("ControlOrMeta+E");
      await expect(explorer).toBeVisible({ visible: !open });
      await page.keyboard.press("ControlOrMeta+E");
      await expect(explorer).toBeVisible({ visible: open });
    } finally {
      await agent.cleanup();
    }
  });

  test("a new split pane focuses its launcher and supports arrow navigation", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "empty-pane-split-keyboard-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await clickNewChat(page);
      await runWorkspaceActionFromCommandCenter(page, "Split pane right");

      const launcher = visibleNewTabPanel(page);
      await expect(launcher).toBeVisible({ timeout: 30_000 });
      await expectLauncherSelection(launcher, "Thread");

      await page.keyboard.press("ArrowDown");
      await expectLauncherSelection(launcher, "Terminal");
      await page.keyboard.press("ArrowDown");
      await expectLauncherSelection(launcher, "Files");
      await page.keyboard.press("ArrowDown");
      await expectLauncherSelection(launcher, "Diff");
      await page.keyboard.press("Enter");

      await expect(
        page.getByTestId("workspace-tab-working_diff").filter({ visible: true }),
      ).toBeVisible({ timeout: 30_000 });
    } finally {
      await workspace.cleanup();
    }
  });
});

import { expect, test } from "../support/fixtures";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

const CHANGES_SHORTCUT = `${process.platform === "darwin" ? "Meta" : "Control"}+Shift+G`;

test("Changes shortcut reveals one combined Diff tab", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "changes-shortcut-explorer-" });

  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    await clickNewChat(page);

    await page.keyboard.press(CHANGES_SHORTCUT);

    // On desktop Changes is the combined Diff tab since 311058fb3, with its changed-files tree.
    await expect(
      page.getByTestId("workspace-tab-working_diff").filter({ visible: true }),
    ).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByTestId("working-diff-panel").filter({ visible: true })).toBeVisible();

    await page.keyboard.press(CHANGES_SHORTCUT);
    await expect(page.getByTestId("workspace-tab-working_diff")).toHaveCount(1);
  } finally {
    await workspace.cleanup();
  }
});

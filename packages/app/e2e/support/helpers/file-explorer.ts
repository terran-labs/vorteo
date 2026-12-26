import { expect, type Download, type Page } from "@playwright/test";
import { openFilesPanel } from "./workspace-tabs";

function fileExplorerTree(page: Page) {
  return page.getByTestId("file-explorer-tree-scroll").filter({ visible: true }).first();
}

function fileExplorerEntry(page: Page, name: string) {
  return fileExplorerTree(page).getByText(name, { exact: true }).first();
}

export async function openFileExplorer(page: Page): Promise<void> {
  await openFilesPanel(page);
  await expect(fileExplorerTree(page)).toBeVisible({ timeout: 30_000 });
}

export async function expandFolder(page: Page, folderName: string): Promise<void> {
  await fileExplorerEntry(page, folderName).click();
}

export async function collapseFolder(page: Page, folderName: string): Promise<void> {
  await fileExplorerEntry(page, folderName).click();
}

/** Choose a file in the tree. Wide layouts preview it beside the tree; phones open it in a tab. */
export async function openFileFromExplorer(page: Page, fileName: string): Promise<void> {
  await fileExplorerEntry(page, fileName).click();
}

/** Open a file in a tab of its own, in the focused pane, through "Search files". */
export async function openFileTab(page: Page, filePath: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+P");
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByTestId("command-center-input").fill(filePath);
  // The unfiltered list can already show the file lower down. Its row jumps to the top once the
  // search applies, so a click before then can land where the row no longer is.
  const row = panel.getByTestId(/^command-center-file-row-/).first();
  await expect(row).toHaveAttribute("data-testid", `command-center-file-row-${filePath}`, {
    timeout: 30_000,
  });
  await row.click();
  await expect(panel).toBeHidden();
  await expectFileTabOpen(page, filePath);
}

export async function expectExplorerEntryVisible(page: Page, name: string): Promise<void> {
  await expect(fileExplorerEntry(page, name)).toBeVisible({ timeout: 30_000 });
}

export async function expectExplorerEntryHidden(page: Page, name: string): Promise<void> {
  await expect(fileExplorerEntry(page, name)).toBeHidden({ timeout: 30_000 });
}

export async function expectFileTabOpen(page: Page, filePath: string): Promise<void> {
  await expect(page.getByTestId(`workspace-tab-file_${filePath}`).first()).toBeVisible({
    timeout: 30_000,
  });
}

export async function downloadFileFromExplorer(page: Page, fileName: string): Promise<Download> {
  await fileExplorerEntry(page, fileName).click({ button: "right" });
  const downloaded = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  return downloaded;
}

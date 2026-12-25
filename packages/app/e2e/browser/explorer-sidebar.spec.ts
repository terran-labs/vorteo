import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "../support/fixtures";
import { seedMockAgentWorkspace, openAgentRoute } from "../support/helpers/mock-agent";
import { openFileFromExplorer } from "../support/helpers/file-explorer";
import { openSettingsSection, clickSettingsBackToWorkspace } from "../support/helpers/settings";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  ensureExplorerSidebar,
  explorerSidebar,
  openFilesPanel,
  openChangesTreePanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };

function visible(page: Page, testId: string) {
  return page.getByTestId(testId).filter({ visible: true });
}

async function toggleSupportingCards(page: Page) {
  await page.getByTestId("workspace-explorer-toggle").filter({ visible: true }).first().click();
}

async function setDisclosure(page: Page, testID: string, expanded: boolean) {
  const toggle = page.getByTestId(testID).filter({ visible: true }).first();
  if ((await toggle.getAttribute("aria-expanded")) !== String(expanded)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", String(expanded));
}

async function cycleWorkspaceTheme(page: Page) {
  await page.keyboard.press("ControlOrMeta+Alt+t");
}

/** Built-in themes draw interface, message and editor text at 1.1 times the chosen size. */
function themedSize(chosen: number): string {
  return `${Math.round(chosen * 1.1)}px`;
}

// Files and Diff are ordinary tabs on wide layouts and inline cards on phones; the right-hand
// column holds the open thread's cards. Upstream's tab close, drag and selection regressions are
// exercised through those tabs, main-pane isolation and retained content.
test("Files and Diff open as separate tabs that keep their own views", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-sidebar-defaults-",
    title: "Files and Diff tabs",
  });
  try {
    await openAgentRoute(page, workspace);
    await waitForWorkspaceTabsVisible(page);
    const main = page.getByTestId("workspace-pane-main");
    const mainTabs = main.locator('[data-testid^="workspace-tab-"][aria-selected]');
    const before = await mainTabs.count();
    await openFilesPanel(page);
    await expect(visible(page, "file-explorer-tree-scroll")).toBeVisible();
    await openChangesTreePanel(page);
    await expect(visible(page, "working-diff-panel")).toBeVisible();
    await expect(visible(page, "file-explorer-tree-scroll")).toHaveCount(0);
    await expect(mainTabs).toHaveCount(before + 2);
    await openFilesPanel(page);
    await expect(visible(page, "file-explorer-tree-scroll")).toBeVisible();
    await expect(mainTabs).toHaveCount(before + 2);
    // Folding the thread's cards leaves both tabs alone.
    await ensureExplorerSidebar(page);
    await toggleSupportingCards(page);
    await expect(explorerSidebar(page)).toHaveCount(0);
    await ensureExplorerSidebar(page);
    await expect(mainTabs).toHaveCount(before + 2);
  } finally {
    await workspace.cleanup();
  }
});

test("Files and Diff close and reopen as one tab each", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-shared-cards-",
    title: "Reopened tabs",
  });
  try {
    await openAgentRoute(page, workspace);
    for (const view of [
      { tab: "workspace-tab-files", open: openFilesPanel },
      { tab: "workspace-tab-working_diff", open: openChangesTreePanel },
    ]) {
      await view.open(page);
      const tab = visible(page, view.tab);
      await expect(tab).toHaveCount(1);
      await tab.hover();
      // Close sits over the tab's trailing edge, next to the tab button rather than inside it.
      await tab
        .locator("..")
        .getByRole("button", { name: /^Close/ })
        .click();
      await expect(page.getByTestId(view.tab)).toHaveCount(0);
      await view.open(page);
      await expect(tab).toHaveCount(1);
    }
    await expect(visible(page, "workspace-tab-files")).toHaveCount(1);
  } finally {
    await workspace.cleanup();
  }
});

test("agent tabs stay in the workspace while supporting views remain available", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-agent-isolation-",
    title: "Retained agent",
  });
  try {
    await openAgentRoute(page, workspace);
    const main = page.getByTestId("workspace-pane-main");
    const agentTab = main.getByTestId(`workspace-tab-agent_${workspace.agentId}`);
    await expect(agentTab).toBeVisible();
    const composer = main.getByRole("textbox", { name: "Message agent..." });
    await composer.fill("Keep the agent in its pane");
    await openFilesPanel(page);
    await openChangesTreePanel(page);
    await agentTab.click();
    await expect(composer).toHaveValue("Keep the agent in its pane");
    await expect(
      explorerSidebar(page).getByTestId(`workspace-tab-agent_${workspace.agentId}`),
    ).toHaveCount(0);
    await main.getByTestId("workspace-new-tab-button").click();
    await expect(page.getByTestId("workspace-new-tab-menu-agent")).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await workspace.cleanup();
  }
});

test("resizing from a tablet to a phone exposes inline Files and Changes cards", async ({
  page,
}) => {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "tablet-explorer-",
    title: "Tablet to phone",
  });
  try {
    await page.setViewportSize({ width: 1024, height: 900 });
    await openAgentRoute(page, workspace);
    await expect(visible(page, "workspace-tab-files")).toHaveCount(0);
    await page.setViewportSize(PHONE);
    await openFilesPanel(page);
    await openChangesTreePanel(page);
    await expect(visible(page, "supporting-card-files")).toBeVisible();
    await expect(visible(page, "supporting-card-changes_tree")).toBeVisible();
    await setDisclosure(page, "supporting-card-changes_tree-toggle", false);
    await expect(visible(page, "supporting-card-files-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  } finally {
    await workspace.cleanup();
  }
});

test("retains the card column and the Files tab through appearance changes and folding", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-lifetime-",
    title: "Retained column",
  });
  try {
    await openAgentRoute(page, workspace);
    const explorer = await ensureExplorerSidebar(page);
    await openFilesPanel(page);
    const host = await explorer.elementHandle();
    const tree = await visible(page, "file-explorer-tree-scroll").elementHandle();
    const preview = visible(page, "files-preview-pane");
    const before = await preview.evaluate((element) => getComputedStyle(element).backgroundColor);
    await cycleWorkspaceTheme(page);
    await expect
      .poll(() => preview.evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe(before);
    await toggleSupportingCards(page);
    await ensureExplorerSidebar(page);
    expect(await host!.evaluate((element) => element.isConnected)).toBe(true);
    expect(await tree!.evaluate((element) => element.isConnected)).toBe(true);
  } finally {
    await workspace.cleanup();
  }
});

test("phone cards disclose independently and keep their state and order across a reload", async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-compact-disclosure-",
    title: "Phone cards",
  });
  try {
    await openAgentRoute(page, workspace);
    await openFilesPanel(page);
    await openChangesTreePanel(page);
    const order = async () =>
      page
        .locator('[data-testid^="supporting-card-"][data-testid$="-toggle"]:visible')
        .evaluateAll((cards) => cards.map((card) => card.getAttribute("data-testid")));
    const before = await order();
    expect(before).toEqual(
      expect.arrayContaining([
        "supporting-card-files-toggle",
        "supporting-card-changes_tree-toggle",
      ]),
    );
    const filesToggle = visible(page, "supporting-card-files-toggle");
    const changesToggle = visible(page, "supporting-card-changes_tree-toggle");
    await setDisclosure(page, "supporting-card-changes_tree-toggle", false);
    await expect(filesToggle).toHaveAttribute("aria-expanded", "true");
    await expect(visible(page, "file-explorer-tree-scroll")).toBeVisible();
    await page.reload();
    await expect(filesToggle).toHaveAttribute("aria-expanded", "true", { timeout: 30_000 });
    await expect(changesToggle).toHaveAttribute("aria-expanded", "false");
    await expect.poll(order).toEqual(before);
    await setDisclosure(page, "supporting-card-changes_tree-toggle", true);
    await expect(filesToggle).toHaveAttribute("aria-expanded", "true");
  } finally {
    await workspace.cleanup();
  }
});

test("updates populated code and diff appearance without losing the editor instance or draft", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-populated-appearance-",
    title: "Retained editor",
  });
  const source = Array.from(
    { length: 120 },
    (_, index) => `export const line${index} = "retained ${index}";`,
  ).join("\n");
  try {
    await writeFile(`${workspace.cwd}/appearance.ts`, source);
    await page.addInitScript(() => {
      localStorage.setItem(
        "@paseo:app-settings",
        JSON.stringify({ codeFontSize: 13, theme: "light" }),
      );
      localStorage.setItem(
        "@paseo:changes-preferences",
        JSON.stringify({ inlineDiff: true, layout: "unified" }),
      );
    });
    await openAgentRoute(page, workspace);
    await openFilesPanel(page);
    await openFileFromExplorer(page, "appearance.ts");
    const editor = page.getByTestId("file-source-editor").filter({ visible: true });
    const text = editor.locator(".cm-content");
    await expect(text).toBeVisible();
    await text.fill(`${source}\n// unsaved local edit`);
    const instance = await editor.elementHandle();
    const scroller = editor.locator(".cm-scroller");
    await scroller.evaluate((node) => {
      node.scrollTop = 400;
    });
    const scrollBefore = await scroller.evaluate((node) => node.scrollTop);
    await openChangesTreePanel(page);
    const diff = page.getByTestId("working-diff-panel").getByTestId("git-diff-canvas");
    await expect(diff).toBeVisible();
    await page.keyboard.press("ControlOrMeta+,");
    await openSettingsSection(page, "appearance");
    await page.getByLabel(/^Code font size\b/).fill("19");
    await page.getByLabel(/^Code font size\b/).press("Tab");
    await clickSettingsBackToWorkspace(page);
    await expect(diff).toHaveCSS("font-size", themedSize(19));
    await openFilesPanel(page);
    await expect(text).toHaveCSS("font-size", themedSize(19));
    expect(await instance!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(text).toContainText("unsaved local edit");
    expect(await scroller.evaluate((node) => node.scrollTop)).toBe(scrollBefore);
    await cycleWorkspaceTheme(page);
    await toggleSupportingCards(page);
    await ensureExplorerSidebar(page);
    expect(await instance!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(text).toContainText("unsaved local edit");
  } finally {
    await workspace.cleanup();
  }
});

test("retains populated workspace chat and terminal attachments through appearance, hide and fold", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-chat-appearance-",
    title: "Retained chat",
    initialPrompt: "Show the retention marker",
    featureValues: {
      mockAssistantResponse: "Explorer populated paragraph.\n\n```ts\nconst retained = 42;\n```",
    },
  });
  const attaches: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", (frame) => {
      if (typeof frame.payload !== "string") return;
      try {
        const message = JSON.parse(frame.payload).message;
        if (message?.type === "subscribe_terminal_request") attaches.push(message.terminalId);
      } catch {
        /* Binary terminal traffic is not a JSON request. */
      }
    }),
  );
  try {
    await openAgentRoute(page, workspace);
    const main = page.getByTestId("workspace-pane-main");
    const paragraph = main.getByText("Explorer populated paragraph.", { exact: true });
    const composer = main.getByRole("textbox", { name: "Message agent..." });
    await expect(paragraph).toBeVisible();
    await composer.fill("Unsubmitted workspace draft");
    const composerNode = await composer.elementHandle();
    await page.keyboard.press("ControlOrMeta+,");
    await openSettingsSection(page, "appearance");
    await page.getByLabel(/^Content font size\b/).fill("20");
    await page.getByLabel(/^Content font size\b/).press("Tab");
    await clickSettingsBackToWorkspace(page);
    await expect(paragraph).toHaveCSS("font-size", themedSize(20));
    expect(await composerNode!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(composer).toHaveValue("Unsubmitted workspace draft");
    const previousColor = await paragraph.evaluate((node) => getComputedStyle(node).color);
    await cycleWorkspaceTheme(page);
    await expect
      .poll(() => paragraph.evaluate((node) => getComputedStyle(node).color))
      .not.toBe(previousColor);
    await main.getByTestId("workspace-new-tab-button").click();
    await page
      .getByRole("menuitem", { name: /^Terminal/ })
      .first()
      .click();
    const terminal = main.getByTestId("terminal-surface").filter({ visible: true });
    await expect(terminal).toBeVisible();
    await expect.poll(() => attaches.length).toBe(1);
    const terminalNode = await terminal.elementHandle();
    await toggleSupportingCards(page);
    await ensureExplorerSidebar(page);
    await page.setViewportSize(PHONE);
    await expect(visible(page, "workspace-supporting-cards")).toHaveCount(0);
    await page.setViewportSize(DESKTOP);
    expect(await terminalNode!.evaluate((node) => node.isConnected)).toBe(true);
    expect(attaches).toHaveLength(1);
    await main.getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
    expect(await composerNode!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(composer).toHaveValue("Unsubmitted workspace draft");
    await expect(paragraph).toHaveCSS("font-size", themedSize(20));
  } finally {
    await workspace.cleanup();
  }
});

test("phone file sheets cover the Files sheet and return to its retained file list", async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  const workspace = await seedWorkspace({ repoPrefix: "explorer-sheet-layer-" });
  try {
    await writeFile(`${workspace.repoPath}/sheet-marker.txt`, "Explorer sheet marker\n");
    await gotoWorkspace(page, workspace.workspaceId);
    // Without a thread to hold the inline card, Files opens in a sheet of its own.
    await openFilesPanel(page);
    const tree = visible(page, "file-explorer-tree-scroll");
    const host = await tree.elementHandle();
    await openFileFromExplorer(page, "sheet-marker.txt");
    const sheet = page.getByRole("dialog", { name: "sheet-marker.txt", exact: true });
    await expect(sheet.getByText("Explorer sheet marker", { exact: true })).toBeVisible();
    await page
      .getByTestId("sheet-tab-header")
      .filter({ hasText: "sheet-marker.txt" })
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(sheet).toHaveCount(0);
    await expect(tree).toBeVisible();
    expect(await host!.evaluate((node) => node.isConnected)).toBe(true);
  } finally {
    await workspace.cleanup();
  }
});

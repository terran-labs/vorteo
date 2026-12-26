import { expect, type Locator, type Page } from "@playwright/test";
import { getServerId } from "./server-id";

interface ContextMenuAnchor {
  x: number;
  y: number;
}

async function openContextMenuAtRowPoint(
  page: Page,
  rowTestID: string,
  menuTestID: string,
): Promise<ContextMenuAnchor> {
  const row = page.getByTestId(rowTestID);
  await expect(row).toBeVisible({ timeout: 30_000 });
  const bounds = await row.boundingBox();
  if (!bounds) throw new Error(`Could not measure ${rowTestID}`);

  const anchor = {
    x: bounds.x + Math.min(60, bounds.width / 2),
    y: bounds.y + bounds.height / 2,
  };
  await page.mouse.click(anchor.x, anchor.y, { button: "right" });
  await expect(page.getByTestId(menuTestID)).toBeVisible({ timeout: 10_000 });
  return anchor;
}

async function expectContextMenuAtPointer(
  page: Page,
  menuTestID: string,
  anchor: ContextMenuAnchor,
): Promise<void> {
  // The menu is measured off screen first, then placed.
  await expect(async () => {
    const bounds = await page.getByTestId(menuTestID).boundingBox();
    if (!bounds) throw new Error(`Could not measure ${menuTestID}`);
    expect(Math.abs(bounds.x - anchor.x)).toBeLessThanOrEqual(2);
    const top = anchor.y + 4;
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    if (top + bounds.height <= viewportHeight - 16) {
      expect(Math.abs(bounds.y - top)).toBeLessThanOrEqual(2);
      return;
    }
    // A menu too long to open below the pointer moves up to stay on screen, but still reaches it.
    expect(bounds.y).toBeLessThanOrEqual(top + 2);
    expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(anchor.y);
  }).toPass({ timeout: 10_000 });
}

/**
 * An element by test id, outside the Pinned section. Since 8c1575df3 a pinned workspace keeps its
 * row in its project or status group and repeats it under Pinned, so its row and kebab test ids
 * match twice. This addresses the copy in its group.
 */
export function outsidePinnedSection(page: Page, testID: string): Locator {
  return page.locator(
    `xpath=//*[@data-testid="${testID}"][not(ancestor::*[@data-testid="sidebar-pinned-section"])]`,
  );
}

/** A workspace row in its project or status group, never its copy under Pinned. */
export function workspaceRowInGroup(page: Page, workspaceId: string): Locator {
  return outsidePinnedSection(page, `sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

/**
 * A closed sidebar section keeps its rows, folded to no height, so a row that is hidden this way
 * is still in the page but never on screen.
 */
export async function expectSidebarRowFoldedAway(row: Locator): Promise<void> {
  await expect(row).not.toBeInViewport({ timeout: 10_000 });
}

/** A workspace's row in the sidebar's Pinned card. */
export function pinnedWorkspaceRow(page: Page, workspaceId: string): Locator {
  return page
    .getByTestId("global-pinned-card")
    .getByTestId(`global-pinned-workspace-${getServerId()}:${workspaceId}`);
}

/**
 * How strongly the row's menu button is drawn, from 0 to 1. It stays dimmed at rest on purpose
 * (3132c9e7b), and the opacity sits on a parent, so this multiplies it up the tree.
 */
export async function workspaceRowMenuStrength(page: Page, workspaceId: string): Promise<number> {
  return page
    .getByTestId(`sidebar-workspace-kebab-${getServerId()}:${workspaceId}`)
    .evaluate((element) => {
      let strength = 1;
      for (let node: Element | null = element; node; node = node.parentElement) {
        strength *= Number(getComputedStyle(node).opacity);
      }
      return strength;
    });
}

export async function openWorkspaceContextMenu(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  const menuTestID = `sidebar-workspace-context-menu-${workspaceKey}`;
  const anchor = await openContextMenuAtRowPoint(
    page,
    `sidebar-workspace-row-${workspaceKey}`,
    menuTestID,
  );
  await expectContextMenuAtPointer(page, menuTestID, anchor);
}

export async function showWorkspaceHoverCard(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-row-${workspaceKey}`).hover();
  await expect(page.getByTestId("workspace-hover-card")).toBeVisible();
}

export async function movePointerAwayFromWorkspaceHoverCard(page: Page): Promise<void> {
  // Two moves, so the pointer always moves even when it is already parked here.
  await page.mouse.move(1200, 200, { steps: 5 });
  await page.mouse.move(1200, 400, { steps: 5 });
}

/** The row's button. It carries focus and selection; the row around it also holds its controls. */
export function workspaceRowButton(page: Page, workspaceId: string): Locator {
  return page
    .getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`)
    .getByTestId("sidebar-workspace-navigation");
}

export async function focusWorkspaceRowWithKeyboard(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const row = workspaceRowButton(page, workspaceId);
  await row.focus();
  await page.keyboard.press("Shift+Tab");
  // The row above can reveal its own buttons once focused, so Tab past them.
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(row).toBeFocused({ timeout: 250 });
  }).toPass({ timeout: 10_000, intervals: [0] });
}

export async function expectWorkspaceHoverCardOpen(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-hover-card")).toBeVisible();
}

export async function expectWorkspaceHoverCardStaysOpen(page: Page): Promise<void> {
  // Longer than the hover card's close grace period.
  await page.waitForTimeout(300);
  await expectWorkspaceHoverCardOpen(page);
}

export async function expectWorkspaceHoverCardClosed(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

export async function closeWorkspaceContextMenu(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-context-menu-${workspaceKey}-backdrop`).click();
}

export async function expectWorkspaceContextMenuOwnsAttention(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

/** The row looks as it did before the pointer reached it, when its menu had `restingStrength`. */
export async function expectWorkspaceRowHoverCleared(
  page: Page,
  workspaceId: string,
  restingStrength: number,
): Promise<void> {
  await expect
    .poll(() => workspaceRowMenuStrength(page, workspaceId))
    .toBeCloseTo(restingStrength, 2);
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

export async function expectWorkspaceContextMenuActions(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  const menu = page.getByTestId(`sidebar-workspace-context-menu-${workspaceKey}`);
  await expect(menu.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Rename thread" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Archive" })).toBeVisible();
}

export async function openProjectContextMenu(page: Page, projectViewKey: string): Promise<void> {
  const menuTestID = `sidebar-project-context-menu-${projectViewKey}`;
  const anchor = await openContextMenuAtRowPoint(
    page,
    `sidebar-project-row-${projectViewKey}`,
    menuTestID,
  );
  await expectContextMenuAtPointer(page, menuTestID, anchor);
}

export async function closeProjectContextMenu(page: Page, projectViewKey: string): Promise<void> {
  await page.getByTestId(`sidebar-project-context-menu-${projectViewKey}-backdrop`).click();
}

export async function expectProjectContextMenuActions(
  page: Page,
  projectViewKey: string,
): Promise<void> {
  const menu = page.getByTestId(`sidebar-project-context-menu-${projectViewKey}`);
  await expect(menu.getByRole("menuitem", { name: "Open project settings" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Remove project" })).toBeVisible();
}

export async function selectWorkspaceInSidebar(page: Page, workspaceId: string): Promise<void> {
  const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
}

/**
 * Opens a workspace row's menu from its kebab, or from its context menu on layouts without one.
 * Pinned rows are addressed in their group.
 */
export async function openWorkspaceSidebarKebab(page: Page, workspaceId: string) {
  const serverId = getServerId();
  const row = workspaceRowInGroup(page, workspaceId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.hover();

  // Compact and touch rows have no overflow button (2415534c8); their context menu carries the
  // same items, so open that when no kebab appears on hover.
  const kebab = outsidePinnedSection(page, `sidebar-workspace-kebab-${serverId}:${workspaceId}`);
  const shown = await kebab
    .waitFor({ state: "visible", timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (shown) await kebab.click();
  else await row.click({ button: "right" });

  return serverId;
}

export async function expectWorkspaceListed(page: Page, name: string): Promise<void> {
  await expect(
    page.locator('[data-testid^="sidebar-workspace-row-"]').filter({ hasText: name }).first(),
  ).toBeVisible({ timeout: 30_000 });
}

// The workspace row kebab and its menu items carry no web ARIA role, so the sidebar
// suite addresses them by the stable test ids the app assigns per workspace — the same
// convention the rename flow uses. The kebab only reveals on hover.
export async function clickArchiveWorkspaceMenuItem(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const archiveItem = page.getByTestId(`sidebar-workspace-menu-archive-${serverId}:${workspaceId}`);
  await expect(archiveItem).toBeVisible({ timeout: 10_000 });
  await archiveItem.click();
}

export async function pinWorkspaceFromSidebar(page: Page, workspaceId: string): Promise<void> {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const pinItem = page.getByTestId(`sidebar-workspace-menu-pin-${serverId}:${workspaceId}`);
  await expect(pinItem).toBeVisible({ timeout: 10_000 });
  await pinItem.click();
}

export async function archiveWorkspaceFromSidebar(page: Page, workspaceId: string): Promise<void> {
  // An empty, clean workspace archives with no prompt. One with threads, or a worktree with
  // unsynced work, raises a browser confirm, so accept it when present.
  page.once("dialog", (dialog) => void dialog.accept());
  await clickArchiveWorkspaceMenuItem(page, workspaceId);
}

export async function expectWorkspaceAbsentFromSidebar(
  page: Page,
  workspaceId: string,
): Promise<void> {
  await expect(
    page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`),
  ).toHaveCount(0, { timeout: 30_000 });
}

// The display-preferences menu is one row per decision, and the options sit a page below that
// row. Every caller has to walk the same path, so it lives here: when the menu's shape moves
// again, this is the only place that has to follow.
/**
 * Open the display preferences: the View group in the sidebar's main menu, under Appearance.
 * Choosing an option keeps that menu open, so callers close it when they are done.
 */
export async function openSidebarDisplayPreferences(page: Page): Promise<void> {
  await page.locator('[data-testid="sidebar-footer-overflow"]:visible').first().click();
  await expect(
    page.locator('[data-testid="sidebar-display-title-source"]:visible').first(),
  ).toBeVisible({ timeout: 10_000 });
}

export async function openSidebarDisplayPage(page: Page, branchTestID: string): Promise<void> {
  await openSidebarDisplayPreferences(page);
  await page.getByTestId(branchTestID).click();
}

// Project filters live a page below the display-preferences root, like the host filters.
export async function openSidebarProjectFilter(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-project-filter");
}

// The filter rows are keyed by the project's sidebar view key. A project seeded from its own temp
// repo has a `projectKey` unique on the host, so the view key IS that key — see
// `buildWorkspaceStructureProjects`.
export async function toggleProjectFilter(page: Page, projectViewKey: string): Promise<void> {
  await page.getByTestId(`sidebar-project-filter-${projectViewKey}`).click();
}

export async function selectAllProjectsFilter(page: Page): Promise<void> {
  await page.getByTestId("sidebar-project-filter-all").click();
}

export async function closeSidebarDisplayPreferences(page: Page): Promise<void> {
  const menu = page.locator('[data-testid="sidebar-display-title-source"]:visible');
  // Escape on a sub-page that is still closing only goes back to the main menu, so press again.
  await expect(async () => {
    if (await menu.count()) await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0, { timeout: 1_500 });
  }).toPass({ timeout: 10_000 });
}

/** Chooses one of the sidebar's two thread lists in the heading above them. */
async function openThreadSection(page: Page, section: "active" | "all"): Promise<void> {
  const option = page.locator(`[data-testid="thread-section-${section}"]:visible`).first();
  await option.click();
  await expect(option).toHaveAttribute("aria-checked", "true");
}

export async function selectSidebarStatusGrouping(page: Page): Promise<void> {
  await openThreadSection(page, "active");
}

export async function selectSidebarProjectGrouping(page: Page): Promise<void> {
  await openThreadSection(page, "all");
}

export async function openMobileAgentSidebar(page: Page): Promise<void> {
  // The sidebar's own collapse toggle shares the "Open menu" name; the header button comes first.
  await page.getByRole("button", { name: "Open menu" }).filter({ visible: true }).first().click();
}

/** The phone sidebar closes from the collapse toggle at the start of its own toolbar. */
export async function closeMobileAgentSidebar(page: Page): Promise<void> {
  const closeButton = page.locator('[data-testid="sidebar-collapse"]:visible').first();
  await expect(closeButton).toBeInViewport({ ratio: 1, timeout: 5_000 });
  await closeButton.click();
}

function mobileSidebarToolbar(page: Page) {
  return page.getByTestId("sidebar-footer-overflow").first();
}

// The mobile sidebar panel animates via translateX. Waiting for its header to be fully visible
// prevents a close click from targeting a button while the panel is still moving.
export async function expectMobileAgentSidebarVisible(page: Page): Promise<void> {
  await expect(mobileSidebarToolbar(page)).toBeInViewport({ ratio: 1, timeout: 5_000 });
}

export async function expectMobileAgentSidebarHidden(page: Page): Promise<void> {
  await expect(mobileSidebarToolbar(page)).not.toBeInViewport({ timeout: 5_000 });
}

/**
 * Swipe from the left edge: the only way to open the list while fullscreen hides the header. The
 * web app answers a real touch and leaves mouse drags to text selection (docs/mobile-panels.md).
 */
export async function swipeOpenMobileAgentSidebar(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("viewport size is required");
  const y = Math.round(viewport.height / 2);
  const endX = Math.round(viewport.width * 0.7);
  const input = await page.context().newCDPSession(page);
  // Each command waits for a frame. The app reads a slow first move as a long press, so the
  // touches carry the times of a real swipe instead of the times they happened to be sent.
  let timestamp = Date.now() / 1000;
  const touch = async (type: "touchStart" | "touchMove" | "touchEnd", x?: number) => {
    await input.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: x === undefined ? [] : [{ x, y }],
      timestamp,
    });
    timestamp += 0.016;
  };
  try {
    await touch("touchStart", 8);
    for (const x of [24, 40, 80, 140, 200, endX]) await touch("touchMove", x);
    await touch("touchEnd");
  } finally {
    await input.detach();
  }
}

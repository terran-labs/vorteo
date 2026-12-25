import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { ensureExplorerSidebar } from "../support/helpers/workspace-tabs";

interface DragMeasurement {
  observer: MutationObserver;
  stylesheetMutations: number;
  restoreSheet: () => void;
}

declare global {
  interface Window {
    __PASEO_EXPLORER_DRAG_MEASUREMENT__?: DragMeasurement;
  }
}

async function waitForResizePaint(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function beginResizeMeasurement(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stylesheet = document.getElementById("unistyles-web");
    if (!stylesheet) throw new Error("Shared stylesheet is missing");
    globalThis.__PASEO_RESET_RENDER_PROFILE__!();
    const sheet = (stylesheet as HTMLStyleElement).sheet;
    const originalInsertRule = sheet?.insertRule.bind(sheet);
    const originalDeleteRule = sheet?.deleteRule.bind(sheet);
    const hadOwnInsertRule = sheet ? Object.hasOwn(sheet, "insertRule") : false;
    const hadOwnDeleteRule = sheet ? Object.hasOwn(sheet, "deleteRule") : false;
    const ownInsertRule = hadOwnInsertRule ? sheet?.insertRule : undefined;
    const ownDeleteRule = hadOwnDeleteRule ? sheet?.deleteRule : undefined;
    const measurement: DragMeasurement = {
      stylesheetMutations: 0,
      observer: new MutationObserver((records) => {
        measurement.stylesheetMutations += records.length;
      }),
      restoreSheet: () => {
        if (!sheet) return;
        if (hadOwnInsertRule && ownInsertRule) {
          sheet.insertRule = ownInsertRule;
        } else {
          delete (sheet as Partial<CSSStyleSheet>).insertRule;
        }
        if (hadOwnDeleteRule && ownDeleteRule) {
          sheet.deleteRule = ownDeleteRule;
        } else {
          delete (sheet as Partial<CSSStyleSheet>).deleteRule;
        }
      },
    };
    if (sheet && originalInsertRule && originalDeleteRule) {
      sheet.insertRule = (...args: Parameters<CSSStyleSheet["insertRule"]>) => {
        measurement.stylesheetMutations += 1;
        return originalInsertRule(...args);
      };
      sheet.deleteRule = (...args: Parameters<CSSStyleSheet["deleteRule"]>) => {
        measurement.stylesheetMutations += 1;
        return originalDeleteRule(...args);
      };
    }
    measurement.observer.observe(stylesheet, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    window.__PASEO_EXPLORER_DRAG_MEASUREMENT__ = measurement;
  });
}

async function previewExplorerResize(page: Page, distance: number) {
  // The docked Explorer uses the sidebar's handle (60f4899a6), which is the separator itself.
  const root = page.getByTestId("workspace-explorer-sidebar-resize-handle");
  const handle = root.getByRole("separator").or(root.and(page.getByRole("separator")));
  const explorer = page.getByTestId("workspace-supporting-cards");
  const bounds = await handle.boundingBox();
  if (!bounds) throw new Error("Explorer resize handle is missing");
  const before = (await explorer.boundingBox())!.width;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + 100;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await waitForResizePaint(page);
  await beginResizeMeasurement(page);
  for (let move = 1; move <= 20; move++) {
    await page.mouse.move(x + (distance * move) / 20, y);
    await waitForResizePaint(page);
  }
  const during = (await explorer.boundingBox())!.width;
  const measurement = await page.evaluate(() => {
    const state = window.__PASEO_EXPLORER_DRAG_MEASUREMENT__!;
    state.observer.disconnect();
    state.restoreSheet();
    return {
      stylesheetMutations: state.stylesheetMutations,
      paneRenders: Object.entries(globalThis.__PASEO_RENDER_PROFILE_REASONS__ ?? {})
        .filter(([id]) => id.startsWith("SplitPaneView:"))
        .reduce((sum, [, reasons]) => sum + (reasons.render ?? 0), 0),
    };
  });
  await page.mouse.up();
  await waitForResizePaint(page);
  const after = (await explorer.boundingBox())!.width;
  expect(during).toBeCloseTo(before - distance, 0);
  expect(after).toBeCloseTo(during, 0);
  return { ...measurement, width: after };
}

async function expectExplorerWidthSurvivesReload(page: Page, width: number): Promise<void> {
  await page.reload();
  const explorer = page.getByTestId("workspace-supporting-cards");
  await expect(explorer).toBeVisible();
  await expect.poll(async () => (await explorer.boundingBox())?.width).toBeCloseTo(width, 0);
}

test("Explorer drag previews without rerendering panes or rewriting the shared stylesheet", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(() => {
    globalThis.__PASEO_RENDER_PROFILE_ENABLED__ = true;
  });
  // The column holds the open thread's cards, so the workspace needs one.
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "explorer-resize-",
    title: "Explorer resize",
  });
  try {
    await openAgentRoute(page, workspace);
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    await ensureExplorerSidebar(page);
    // Verify that direct pane renders are being counted before resetting them.
    expect(
      await page.evaluate(() =>
        Object.keys(globalThis.__PASEO_RENDER_PROFILE_REASONS__ ?? {}).some((id) =>
          id.startsWith("SplitPaneView:"),
        ),
      ),
    ).toBe(true);
    const grown = await previewExplorerResize(page, -100);
    const shrunk = await previewExplorerResize(page, 50);
    expect(grown.stylesheetMutations).toBe(0);
    expect(grown.paneRenders).toBe(0);
    expect(shrunk.stylesheetMutations).toBe(0);
    expect(shrunk.paneRenders).toBe(0);
    await expectExplorerWidthSurvivesReload(page, shrunk.width);
  } finally {
    await workspace.cleanup();
  }
});

import { describe, expect, it } from "vitest";
import { DESKTOP_TRAFFIC_LIGHT_WIDTH } from "@/constants/layout";
import {
  COMPACT_RAIL_BUTTON_SIZE,
  COMPACT_RAIL_MARGIN,
  COMPACT_SIDEBAR_WIDTH,
} from "@/stores/panel-store/state";
import {
  canDesktopAppSidebarShare,
  resolveDesktopAppChromeLayout,
  resolveDesktopAppContentMinimum,
  desktopSidebarHasRoomToExpand,
  isAppChromePage,
  resolveDesktopSidebarCompact,
  resolveDesktopSidebarPanels,
  resolveDesktopSidebarVisibility,
  resolveDesktopSidebarWidth,
} from "@/components/desktop-sidebar-layout";

describe("desktop sidebar layout", () => {
  it("keeps a retained sidebar hidden while app chrome is suppressed", () => {
    expect(
      resolveDesktopSidebarVisibility({
        chromeEnabled: false,
        isCompactLayout: false,
        isMounted: true,
        isOpen: true,
        canShare: true,
      }),
    ).toBe(false);
  });

  it("keeps app chrome on the pages the sidebar's own rows open", () => {
    for (const page of ["/questions", "/build-queue", "/sessions", "/schedules", "/dashboard"]) {
      expect(isAppChromePage(page), page).toBe(true);
    }
    expect(isAppChromePage("/welcome")).toBe(false);
  });

  it("keeps the sidebar toggle window-owned beside left window controls", () => {
    expect(
      resolveDesktopAppChromeLayout({
        desktopSidebarRendered: true,
        hasTopLeftWindowControls: true,
        sidebarControlsEnabled: true,
      }),
    ).toEqual({
      sidebarCorners: "top-left",
      contentCorners: "top-right",
      sidebarToggleOwner: "window",
    });
    expect(
      resolveDesktopAppChromeLayout({
        desktopSidebarRendered: true,
        hasTopLeftWindowControls: false,
        sidebarControlsEnabled: true,
      }),
    ).toEqual({
      sidebarCorners: "none",
      contentCorners: "both",
      sidebarToggleOwner: "content",
    });
    expect(
      resolveDesktopAppChromeLayout({
        desktopSidebarRendered: false,
        hasTopLeftWindowControls: true,
        sidebarControlsEnabled: true,
      }),
    ).toEqual({
      sidebarCorners: "none",
      contentCorners: "both",
      sidebarToggleOwner: "window",
    });
  });

  it("hides the window-owned sidebar toggle when app chrome is suppressed", () => {
    expect(
      resolveDesktopAppChromeLayout({
        desktopSidebarRendered: false,
        hasTopLeftWindowControls: true,
        sidebarControlsEnabled: false,
      }).sidebarToggleOwner,
    ).toBe("none");
  });

  it("snaps at 160px while retaining fluid widths above the boundary", () => {
    expect(resolveDesktopSidebarWidth({ requestedWidth: 161, viewportWidth: 1800 })).toBe(161);
    expect(resolveDesktopSidebarWidth({ requestedWidth: 160, viewportWidth: 1800 })).toBe(50);
    expect(resolveDesktopSidebarWidth({ requestedWidth: 310, viewportWidth: 1800 })).toBe(310);
  });

  it("clamps a persisted wide sidebar to preserve the center pane", () => {
    const atHalfScreen = resolveDesktopSidebarWidth({ requestedWidth: 600, viewportWidth: 751 });
    expect(atHalfScreen).toBe(335);
    expect(751 - atHalfScreen - 16).toBe(400);

    const atBreakpoint = resolveDesktopSidebarWidth({ requestedWidth: 600, viewportWidth: 720 });
    expect(atBreakpoint).toBe(304);
    expect(720 - atBreakpoint - 16).toBe(400);

    expect(resolveDesktopSidebarWidth({ requestedWidth: 600, viewportWidth: 1440 })).toBe(600);
  });

  it("yields app navigation when settings needs the shell width", () => {
    const settingsMinimum = resolveDesktopAppContentMinimum({ isSettingsRoute: true });
    expect(settingsMinimum).toBe(664);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: settingsMinimum,
        requestedSidebarWidth: 320,
        viewportWidth: 751,
      }),
    ).toBe(false);
  });

  it("lets the compact rail share space without consuming the saved expanded width", () => {
    expect(
      resolveDesktopSidebarWidth({ requestedWidth: 600, viewportWidth: 900, compact: true }),
    ).toBe(50);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: 720,
        requestedSidebarWidth: 600,
        viewportWidth: 900,
        compact: true,
      }),
    ).toBe(true);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: 720,
        requestedSidebarWidth: 600,
        viewportWidth: 900,
      }),
    ).toBe(false);
  });

  it("reserves native macOS controls in the compact rail and its width budget", () => {
    const input = {
      requestedWidth: 600,
      viewportWidth: 900,
      compact: true,
      hasTopLeftWindowControls: true,
    };
    expect(resolveDesktopSidebarWidth(input)).toBeGreaterThanOrEqual(DESKTOP_TRAFFIC_LIGHT_WIDTH);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: 810,
        requestedSidebarWidth: 600,
        viewportWidth: 900,
        compact: true,
        hasTopLeftWindowControls: true,
      }),
    ).toBe(false);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: 810,
        requestedSidebarWidth: 600,
        viewportWidth: 900,
        compact: true,
      }),
    ).toBe(true);
  });

  it("imposes no content minimum outside settings", () => {
    expect(resolveDesktopAppContentMinimum({ isSettingsRoute: false })).toBe(0);
    expect(
      canDesktopAppSidebarShare({
        contentMinimumWidth: resolveDesktopAppContentMinimum({ isSettingsRoute: false }),
        requestedSidebarWidth: 320,
        viewportWidth: 751,
      }),
    ).toBe(true);
  });

  // An explicit expansion in a narrow window must not draw an expanded sidebar too narrow for its
  // fixed controls: with no room past the snap width it shows the rail, one decision for all.
  it("shows the rail when an explicitly expanded sidebar has no room past the snap width", () => {
    const expandedWidth = resolveDesktopSidebarWidth({ requestedWidth: 320, viewportWidth: 520 });
    expect(expandedWidth).toBeLessThanOrEqual(160);
    expect(resolveDesktopSidebarCompact({ savedCompact: false, expandedWidth })).toBe(true);
    const roomy = resolveDesktopSidebarWidth({ requestedWidth: 320, viewportWidth: 600 });
    expect(resolveDesktopSidebarCompact({ savedCompact: false, expandedWidth: roomy })).toBe(false);
    expect(resolveDesktopSidebarCompact({ savedCompact: true, expandedWidth: roomy })).toBe(true);
  });

  // Where the window forces the rail, Expand and "Show project in sidebar" cannot do what they
  // say, so they are offered disabled with the reason.
  it("reports no room to expand the sidebar where the window forces the rail", () => {
    expect(desktopSidebarHasRoomToExpand({ requestedWidth: 320, viewportWidth: 520 })).toBe(false);
    expect(desktopSidebarHasRoomToExpand({ requestedWidth: 320, viewportWidth: 600 })).toBe(true);
  });

  // A docked frame splits the expanded sidebar into two boxes without adding, dropping or
  // reordering anything; the rail and every floating sidebar stay one panel.
  it("groups the same sidebar parts, in the same order, into one panel or two docked boxes", () => {
    const floating = resolveDesktopSidebarPanels({ docked: false, compact: false });
    const docked = resolveDesktopSidebarPanels({ docked: true, compact: false });
    expect(floating).toHaveLength(1);
    expect(docked).toEqual([["toolbar"], ["list", "footer"]]);
    expect(docked.flat()).toEqual(floating.flat());
    expect(resolveDesktopSidebarPanels({ docked: true, compact: true })).toHaveLength(1);
    expect(resolveDesktopSidebarPanels({ docked: false, compact: true })).toHaveLength(1);
    // Home links as icons: the Home panel follows the toolbar, in the upper box when docked.
    const panelFloating = resolveDesktopSidebarPanels({
      docked: false,
      compact: false,
      homePanel: true,
    });
    const panelDocked = resolveDesktopSidebarPanels({
      docked: true,
      compact: false,
      homePanel: true,
    });
    expect(panelDocked).toEqual([
      ["toolbar", "homePanel"],
      ["list", "footer"],
    ]);
    expect(panelDocked.flat()).toEqual(panelFloating.flat());
    expect(panelFloating).toHaveLength(1);
    expect(resolveDesktopSidebarPanels({ docked: true, compact: true, homePanel: true })).toEqual([
      ["toolbar", "list", "footer"],
    ]);
  });
});

describe("compact rail width", () => {
  it("leaves the same margin beside each 44px button as above the first", () => {
    // Button, a margin on either side, and the panel's 1px border on either side.
    expect(COMPACT_SIDEBAR_WIDTH).toBe(COMPACT_RAIL_BUTTON_SIZE + 2 * COMPACT_RAIL_MARGIN + 2);
    expect(COMPACT_SIDEBAR_WIDTH).toBe(50);
  });
});

it("reserves room for Explorer and the workspace before showing app navigation", () => {
  const contentMinimumWidth = resolveDesktopAppContentMinimum({
    isSettingsRoute: false,
    explorerVisible: true,
  });
  expect(contentMinimumWidth).toBe(600);
  expect(
    canDesktopAppSidebarShare({
      contentMinimumWidth,
      requestedSidebarWidth: 320,
      viewportWidth: 744,
    }),
  ).toBe(false);
  expect(
    canDesktopAppSidebarShare({
      contentMinimumWidth,
      requestedSidebarWidth: 320,
      viewportWidth: 951,
    }),
  ).toBe(true);
});

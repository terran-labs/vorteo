import { describe, expect, it } from "vitest";
import {
  resolveFloatingScrolledToolbarFit,
  resolveSidebarToolbarBesideWindow,
  sidebarToolbarFit,
  sidebarToolbarButtonSize,
  sidebarToolbarFixedControlsFit,
} from "./sidebar-toolbar-fit";
import { resolveHomeBarLayout, resolveHomeLinksParts } from "./home-links";

describe("Home links", () => {
  it("keeps the stock rows unless the setting asks for the panel", () => {
    expect(resolveHomeLinksParts({ homeLinks: "rows" })).toEqual({
      pageIcons: [],
      dashboardRow: true,
      globals: "list-and-footer",
      dashboardCommand: false,
    });
  });

  it("draws the three pages as icons and lists the globals in the panel", () => {
    expect(resolveHomeLinksParts({ homeLinks: "icons" })).toEqual({
      pageIcons: ["dashboard", "history", "schedules"],
      dashboardRow: false,
      globals: "panel",
      dashboardCommand: true,
    });
    // A page hidden in the sidebar items setting shows no icon; Dashboard always shows.
    expect(
      resolveHomeLinksParts({
        homeLinks: "icons",
        hiddenPages: new Set(["history", "dashboard"] as const),
      }).pageIcons,
    ).toEqual(["dashboard", "schedules"]);
  });

  it("never draws the mark and the page icons in one bar, and never drops a page", () => {
    const phone = {
      rail: false,
      touch: true,
      pageCount: 3,
      width: 384,
      windowInset: 0,
      buttonSize: 44,
      buttonGap: 0,
      showSettings: true,
    };
    // A touch bar: the icons keep the bar beside the toggle and no mark is drawn, at either
    // common phone width.
    expect(resolveHomeBarLayout(phone)).toEqual({ placement: "inline", centerMark: false });
    expect(resolveHomeBarLayout({ ...phone, width: 375 })).toEqual({
      placement: "inline",
      centerMark: false,
    });
    // Too narrow for both groups side by side: the icons take their own row; none is dropped.
    expect(resolveHomeBarLayout({ ...phone, width: 300 })).toEqual({
      placement: "below",
      centerMark: false,
    });
    // A pointer bar keeps the mark at its centre and the icons under the bar, at the default
    // sidebar width and at a wider one.
    const pointer = { ...phone, touch: false, buttonSize: 30, width: 302 };
    expect(resolveHomeBarLayout(pointer)).toEqual({ placement: "below", centerMark: true });
    expect(resolveHomeBarLayout({ ...pointer, width: 520 })).toEqual({
      placement: "below",
      centerMark: true,
    });
    // Beside the window's own buttons there is no mark, so the icons may sit beside the toggle.
    expect(resolveHomeBarLayout({ ...pointer, windowInset: 60 })).toEqual({
      placement: "inline",
      centerMark: false,
    });
    // Too narrow for the mark and for both groups: the icons take their own row.
    expect(resolveHomeBarLayout({ ...pointer, width: 180 })).toEqual({
      placement: "below",
      centerMark: false,
    });
    expect(resolveHomeBarLayout({ ...phone, rail: true })).toEqual({
      placement: "rail",
      centerMark: false,
    });
    // Floating themes stay on one row and never drop icons below or draw the centred mark.
    expect(resolveHomeBarLayout({ ...pointer, allowMultiRow: false })).toEqual({
      placement: "inline",
      centerMark: false,
    });
    expect(resolveHomeBarLayout({ ...pointer, width: 180, allowMultiRow: false })).toEqual({
      placement: "inline",
      centerMark: false,
    });
  });
});

describe("sidebarToolbarFit", () => {
  it("shows every button once six fit with a gap between the groups", () => {
    // Collapse, Search, Schedules, History, Settings and More at 44px plus the 8px gap.
    expect(sidebarToolbarFit({ availableWidth: 272 })).toBe(3);
    expect(sidebarToolbarFit({ availableWidth: 330 })).toBe(3);
  });

  it("moves buttons into the menu only when they would overlap", () => {
    expect(sidebarToolbarFit({ availableWidth: 271 })).toBe(2);
    expect(sidebarToolbarFit({ availableWidth: 228 })).toBe(2);
    expect(sidebarToolbarFit({ availableWidth: 227 })).toBe(1);
    expect(sidebarToolbarFit({ availableWidth: 184 })).toBe(1);
    expect(sidebarToolbarFit({ availableWidth: 183 })).toBe(0);
  });

  it("moves additional buttons into the menu when the theme uses larger controls", () => {
    expect(sidebarToolbarFit({ availableWidth: 272, buttonSize: 48 })).toBe(2);
  });

  it("never reports a negative count or more than the optional buttons", () => {
    expect(sidebarToolbarFit({ availableWidth: 0 })).toBe(0);
    expect(sidebarToolbarFit({ availableWidth: 2000 })).toBe(3);
    expect(sidebarToolbarFit({ availableWidth: Infinity })).toBe(3);
  });

  it("drops New, then Questions, then Scroll to top as a scrolled floating toolbar narrows", () => {
    const atWidth = (width: number) =>
      resolveFloatingScrolledToolbarFit({
        extraSlots: sidebarToolbarFit({ availableWidth: width }),
        scrolled: true,
      });
    // 170px fits only Collapse, Search and More (3 * 44 + 8 = 140px).
    expect(atWidth(170)).toEqual({
      showScrollToTop: false,
      showQuestions: false,
      showNew: false,
    });
    // 200px fits 4 buttons (184px): drops Questions first, keeps Scroll to top.
    expect(atWidth(200)).toEqual({
      showScrollToTop: true,
      showQuestions: false,
      showNew: false,
    });
    // 260px fits 5 buttons (228px): shows both Scroll to top and Questions, drops New (+).
    expect(atWidth(260)).toEqual({
      showScrollToTop: true,
      showQuestions: true,
      showNew: false,
    });
    // 272px fits all 6 buttons.
    expect(atWidth(272)).toEqual({
      showScrollToTop: true,
      showQuestions: true,
      showNew: true,
    });
    // Unscrolled: Scroll to top and Questions stay hidden; New shows once 1 extra slot fits.
    expect(
      resolveFloatingScrolledToolbarFit({
        extraSlots: sidebarToolbarFit({ availableWidth: 200 }),
        scrolled: false,
      }),
    ).toEqual({
      showScrollToTop: false,
      showQuestions: false,
      showNew: true,
    });
  });
});

describe("sidebarToolbarFixedControlsFit", () => {
  it("reports when collapse, search and the menu no longer fit side by side", () => {
    expect(sidebarToolbarFixedControlsFit(140)).toBe(true);
    expect(sidebarToolbarFixedControlsFit(139)).toBe(false);
  });
});

describe("resolveSidebarToolbarBesideWindow", () => {
  it("places the toolbar beside the traffic lights only when its measured width leaves room", () => {
    // 80 browser pixels of traffic lights at 150% interface zoom are 54 layout pixels. A sidebar
    // measured at 180 pixels then has 126 left, too few for its three fixed buttons.
    expect(resolveSidebarToolbarBesideWindow({ toolbarWidth: 180, windowInset: 54 })).toBeNull();
    expect(resolveSidebarToolbarBesideWindow({ toolbarWidth: 240, windowInset: 54 })).toEqual({
      inset: 54,
      fit: 1,
    });
    // Not measured yet, or no window buttons in that corner: keep the reserved row.
    expect(resolveSidebarToolbarBesideWindow({ toolbarWidth: null, windowInset: 54 })).toBeNull();
    expect(resolveSidebarToolbarBesideWindow({ toolbarWidth: 240, windowInset: 0 })).toBeNull();
  });

  it("measures the room beside the traffic lights at the theme's button size", () => {
    // 120 pixels beside the window buttons: too few for the three fixed 44px buttons, but room for
    // them and one optional button at a compact theme's 28px.
    expect(resolveSidebarToolbarBesideWindow({ toolbarWidth: 174, windowInset: 54 })).toBeNull();
    expect(
      resolveSidebarToolbarBesideWindow({ toolbarWidth: 174, windowInset: 54, buttonSize: 28 }),
    ).toEqual({ inset: 54, fit: 1 });
  });

  // Hairline toolbars space their framed buttons apart, so the room beside the window buttons
  // counts that gap per button, the same as the full-width fit. Touch targets keep no gap.
  it("counts the hairline gap per button beside the window buttons", () => {
    const hairline = sidebarToolbarButtonSize({ touch: false, controlHeight: 30, hairline: true });
    expect(hairline).toBe(34);
    // 242px measured, 54px for the window buttons: six 34px buttons do not fit, five do.
    expect(
      resolveSidebarToolbarBesideWindow({
        toolbarWidth: 242,
        windowInset: 54,
        buttonSize: hairline,
      })?.fit,
    ).toBe(2);
    const touch = sidebarToolbarButtonSize({ touch: true, controlHeight: 30, hairline: true });
    expect(touch).toBe(44);
    // The narrowest docked toolbar on a wide touch device still fits the three fixed controls.
    expect(sidebarToolbarFixedControlsFit(140, touch)).toBe(true);
  });
});

import React, { act, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  MenuItem,
  MenuRoot,
  MenuSubTrigger,
  MenuSurface,
  MenuTrigger,
  type MenuPageDefinition,
  type Size,
} from "./index";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

/**
 * A real browser, because the regression lives in Reanimated's web entering path: it snapshots
 * the surface's rect when a custom keyframe ends and writes that rect back as inline
 * top/left/width/height when it cleans the keyframe up, 750ms after the animation starts.
 * Anything that moved or resized the surface in between is undone by that write.
 */

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactNode): void {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

const OFFSET = 12;
const PILL_POSITION = { position: "absolute", top: 700, left: 40 } as const;
const RIGHT_EDGE_POSITION = { position: "absolute", top: 40, right: 20 } as const;
const SHORT: Size = { width: 200, height: 40 };
const TALL: Size = { width: 200, height: 240 };
const WIDE: Size = { width: 480, height: 40 };
/** Inside the window between the entering animation ending and Reanimated's cleanup. */
const GROWS_BEFORE_CLEANUP_MS = 400;
/** Past Reanimated's cleanup, where the surface used to keep a fixed height. */
const GROWS_AFTER_CLEANUP_MS = 1_000;
/** Long enough after the content grew for anything that would write to the surface to land. */
const SETTLE_MS = 1_200;

/** Plain timers, not `act`: an async `act` holds every update until it resolves. */
function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function element(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`${testID} did not render`);
  return found;
}

/** Stands in for a popover whose data lands after it opened, like a plugin's first RPC. */
function GrowsAfterOpen({ afterMs, from, to }: { afterMs: number; from: Size; to: Size }) {
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGrown(true), afterMs);
    return () => clearTimeout(timer);
  }, [afterMs]);
  return <View testID="body" style={grown ? to : from} />;
}

function mountMenuAbovePill(body: ReactNode): void {
  mount(
    <View style={PILL_POSITION}>
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open panel">
          <Text>Open panel</Text>
        </MenuTrigger>
        <MenuSurface
          side="top"
          align="start"
          offset={OFFSET}
          minWidth={280}
          maxWidth={620}
          testID="panel"
        >
          {body}
        </MenuSurface>
      </MenuRoot>
    </View>,
  );
  act(() => element("pill").click());
}

describe("anchored menu surface on web", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it.each([GROWS_BEFORE_CLEANUP_MS, GROWS_AFTER_CLEANUP_MS])(
    "stays on its anchor when its content grows %ims after opening",
    async (afterMs) => {
      mountMenuAbovePill(<GrowsAfterOpen afterMs={afterMs} from={SHORT} to={TALL} />);

      await wait(afterMs + SETTLE_MS);

      const pill = element("pill").getBoundingClientRect();
      const panel = element("panel").getBoundingClientRect();
      expect(panel.height).toBeGreaterThan(240);
      expect(panel.bottom).toBeLessThanOrEqual(pill.top);
    },
  );

  // Remounting the surface on placement built every item twice before the first visible frame.
  it("places the surface it measured without rebuilding its content", async () => {
    let mounts = 0;
    function CountsMounts() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <View testID="body" style={SHORT} />;
    }
    mountMenuAbovePill(<CountsMounts />);
    const measured = element("panel");
    expect(measured.getBoundingClientRect().left).toBeLessThan(0);

    await wait(SETTLE_MS);

    const pill = element("pill").getBoundingClientRect();
    const panel = element("panel");
    expect(panel).toBe(measured);
    expect(mounts).toBe(1);
    expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(pill.top);
    expect(panel.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
  });

  // Menus scrolled only where a caller asked for it, so most ran off a phone's screen.
  it("reaches the last row of a menu with more rows than the window has room for", async () => {
    const chosen = vi.fn();
    const rows = Array.from({ length: 60 }, (_, index) => `row-${index}`);
    mountMenuAbovePill(
      rows.map((row) => (
        <MenuItem key={row} testID={row} onSelect={row === "row-59" ? chosen : undefined}>
          {row}
        </MenuItem>
      )),
    );

    // The browser clicks only what it can scroll into the window.
    await page.getByTestId("row-59").click();

    expect(chosen).toHaveBeenCalledOnce();
  });

  it("widens when its content widens after the entering animation", async () => {
    mountMenuAbovePill(<GrowsAfterOpen afterMs={GROWS_BEFORE_CLEANUP_MS} from={SHORT} to={WIDE} />);

    await wait(GROWS_BEFORE_CLEANUP_MS + SETTLE_MS);

    const body = element("body").getBoundingClientRect();
    const panel = element("panel").getBoundingClientRect();
    expect(panel.width).toBeGreaterThanOrEqual(body.width);
  });
});

const SUB_PAGES: MenuPageDefinition[] = [
  {
    id: "show",
    title: "Show",
    content: (
      <MenuItem testID="show-option" closeOnSelect={false}>
        Archived
      </MenuItem>
    ),
  },
];

/** Past the grace a flyout is given after the pointer leaves, so a queued close has landed. */
const HOVER_CLOSE_SETTLED_MS = 600;

/**
 * A tap as the browser reports it: the finger enters the row as it lands and leaves it as it
 * lifts, and only then does the click arrive.
 */
function tap(target: HTMLElement): void {
  const pointer = (type: string) =>
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
  act(() => {
    pointer("pointerover");
    pointer("pointerdown");
    pointer("pointerup");
    pointer("pointerout");
    target.click();
  });
}

/** The mouse leaving one element for another, as the browser reports it. */
function moveMouse(from: HTMLElement, to: HTMLElement): void {
  const move = (type: string, target: HTMLElement, relatedTarget: HTMLElement) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "mouse",
        isPrimary: true,
        relatedTarget,
      }),
    );
  act(() => {
    move("pointerout", from, to);
    move("pointerover", to, from);
  });
}

describe("submenu flyout on a touch screen", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("stays open after a tap on its row, and after a tap inside it", async () => {
    mount(
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open menu">
          <Text>Open menu</Text>
        </MenuTrigger>
        <MenuSurface pages={SUB_PAGES} testID="panel">
          <MenuSubTrigger id="show" testID="show-row">
            Show
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>,
    );
    act(() => element("pill").click());

    tap(element("show-row"));
    await wait(HOVER_CLOSE_SETTLED_MS);
    tap(element("show-option"));
    await wait(HOVER_CLOSE_SETTLED_MS);

    expect(document.querySelector('[data-testid="show-option"]')).not.toBeNull();
  });
});

describe("submenu flyout under a mouse", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  // The flyout covered its own row at the window's edge, and its border counted as outside it, so
  // a pointer resting there closed and reopened it without end.
  it("leaves its row uncovered at the window's edge and stays open on its border", async () => {
    mount(
      <View style={RIGHT_EDGE_POSITION}>
        <MenuRoot>
          <MenuTrigger testID="pill" accessibilityLabel="Open menu">
            <Text>Open menu</Text>
          </MenuTrigger>
          <MenuSurface pages={SUB_PAGES} align="end" testID="panel">
            <MenuSubTrigger id="show" testID="show-row">
              Show
            </MenuSubTrigger>
          </MenuSurface>
        </MenuRoot>
      </View>,
    );
    act(() => element("pill").click());
    await wait(SETTLE_MS);

    const row = element("show-row");
    moveMouse(document.body, row);
    await wait(HOVER_CLOSE_SETTLED_MS);
    const box = row.getBoundingClientRect();
    const middle = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    expect(row.contains(middle)).toBe(true);

    moveMouse(row, element("panel-show"));
    await wait(HOVER_CLOSE_SETTLED_MS);
    expect(document.querySelector('[data-testid="show-option"]')).not.toBeNull();
  });
});

describe("anchored menu entrance and reduced motion", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The browser's own answer for every other query; a fixed one for reduced motion. */
  function prefersReducedMotion(reduce: boolean): void {
    const matchMedia = window.matchMedia.bind(window);
    const reducedMotion = {
      matches: reduce,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
    vi.stubGlobal("matchMedia", (query: string) =>
      query === reducedMotion.media ? reducedMotion : matchMedia(query),
    );
  }

  function nextFrame(): Promise<void> {
    return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }

  /** Checks every frame, so placement is seen well inside the 150 ms entrance. */
  async function openMenuAndWaitForPlacement(): Promise<HTMLElement> {
    mountMenuAbovePill(<View testID="body" style={SHORT} />);
    for (let frame = 0; frame < 120; frame += 1) {
      const panel = element("panel");
      if (panel.getBoundingClientRect().left >= 0) return panel;
      await nextFrame();
    }
    throw new Error("the menu was never placed");
  }

  it("animates the entrance with normal motion", async () => {
    prefersReducedMotion(false);
    const panel = await openMenuAndWaitForPlacement();
    expect(panel.getAnimations()).toHaveLength(1);
  });

  // A Web Animation ignores the system setting, unlike Reanimated on native.
  it("shows the placed menu without an entrance when reduced motion is on", async () => {
    prefersReducedMotion(true);
    const panel = await openMenuAndWaitForPlacement();
    expect(panel.getAnimations()).toHaveLength(0);
    expect(getComputedStyle(panel).opacity).toBe("1");
  });

  it("focuses the menu surface rather than highlighting the first item on open", async () => {
    mountMenuAbovePill(
      <>
        <MenuItem testID="first-row">Settings</MenuItem>
        <MenuItem testID="second-row">Workspace</MenuItem>
      </>,
    );
    let panel: HTMLElement | null = null;
    for (let frame = 0; frame < 120; frame += 1) {
      const candidate = element("panel");
      if (candidate.getBoundingClientRect().left >= 0) {
        panel = candidate;
        break;
      }
      await nextFrame();
    }
    expect(panel).not.toBeNull();
    // Wait two frames so the post-placement focus effect runs.
    await nextFrame();
    await nextFrame();
    const firstRow = element("first-row");
    expect(document.activeElement).toBe(panel);
    expect(document.activeElement).not.toBe(firstRow);
  });
});

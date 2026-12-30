import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { UnistylesRuntime } from "react-native-unistyles";
import { SidebarToolbar, SidebarToolbarBesideWindow } from "@/components/left-sidebar";
import { useSidebarScrollTop } from "@/components/sidebar/list-reach";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { SidebarWidthContext } from "@/components/sidebar/sidebar-width";
import { useQuestionFocusRequest } from "@/open-questions/focus-request";
import { resolveSidebarToolbarBesideWindow } from "./sidebar-toolbar-fit";

vi.mock("@/screens/settings/appearance/appearance-preview", () => ({
  AppearancePreview: () => null,
}));
vi.mock("@/screens/settings/appearance/theme-preview-grid", () => ({
  ThemePreviewGrid: () => null,
}));

vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, back: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
  };
});

beforeEach(() => vi.stubGlobal("React", React));

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSidebarScrollTop.setState({ scrolled: false, scrollToTop: null, pastTopBlock: false });
  useQuestionFocusRequest.setState({ open: false });
});

const noop = () => {};
const labels = {
  addProject: "Add project",
  hosts: "Hosts",
  settings: "Settings",
  searchHosts: "Search hosts",
  usage: "Usage",
  importSession: "Import session",
};

const NO_BESIDE = { inset: 0, fit: Infinity };
const BESIDE_260_60 = resolveSidebarToolbarBesideWindow({ toolbarWidth: 260, windowInset: 60 }) ?? {
  inset: 60,
  fit: 0,
};
const WIDTH_BOXES = {
  170: { width: 170 },
  200: { width: 200 },
  260: { width: 260 },
} as const;

function renderToolbar(width: 170 | 200 | 260, beside = NO_BESIDE) {
  return mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarModelProvider>
          <SidebarWidthContext.Provider value={width}>
            <SidebarToolbarBesideWindow.Provider value={beside}>
              <div style={WIDTH_BOXES[width]} data-testid="toolbar-host">
                <SidebarToolbar
                  theme={UnistylesRuntime.getTheme()}
                  handleOpenProject={noop}
                  handleImportSession={noop}
                  handleSettings={noop}
                  labels={labels}
                  handleAddHost={noop}
                  handleOpenHostSettings={noop}
                />
              </div>
            </SidebarToolbarBesideWindow.Provider>
          </SidebarWidthContext.Provider>
        </SidebarModelProvider>
      </PortalProvider>
    </QueryClientProvider>,
  );
}

function assertToolbarFitsWithoutOverlap(container: HTMLDivElement) {
  const hostRect = container.querySelector('[data-testid="toolbar-host"]')!.getBoundingClientRect();
  const toolbar = container.querySelector('[data-testid="sidebar-toolbar"]')!;
  const buttons = Array.from(toolbar.querySelectorAll<HTMLElement>('[role="button"]')).filter(
    (el) => el.getBoundingClientRect().width > 0,
  );
  const rects = buttons
    .map((el) => ({ id: el.getAttribute("data-testid") ?? "", rect: el.getBoundingClientRect() }))
    .sort((a, b) => a.rect.left - b.rect.left);

  expect(rects.length).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < rects.length; i += 1) {
    expect(rects[i - 1]!.rect.right).toBeLessThanOrEqual(rects[i]!.rect.left + 0.5);
  }
  const moreRect = container
    .querySelector('[data-testid="sidebar-footer-overflow"]')!
    .getBoundingClientRect();
  expect(moreRect.right).toBeLessThanOrEqual(hostRect.right + 0.5);
}

it("drops Questions then Scroll to top on narrow scrolled sidebars (170, 200, 260px), never overlaps, and opens Questions modal", async () => {
  // Compact/touch viewport uses 44px controls (3*44+8=140, 4*44+8=184, 5*44+8=228).
  await page.viewport(390, 844);
  useSidebarScrollTop.setState({ scrolled: true, scrollToTop: noop, pastTopBlock: true });

  // 170px: only Collapse, Search, and More fit; both scrolled extras drop cleanly.
  const narrow170 = renderToolbar(170);
  await vi.waitFor(() => {
    expect(narrow170.querySelector('[data-testid="sidebar-collapse"]')).not.toBeNull();
    expect(narrow170.querySelector('[data-testid="sidebar-search"]')).not.toBeNull();
    expect(narrow170.querySelector('[data-testid="sidebar-footer-overflow"]')).not.toBeNull();
    expect(narrow170.querySelector('[data-testid="sidebar-scroll-to-top"]')).toBeNull();
    expect(narrow170.querySelector('[data-testid="sidebar-toolbar-questions"]')).toBeNull();
  });
  assertToolbarFitsWithoutOverlap(narrow170);

  // 200px: fits 4 buttons; drops Questions first and keeps Scroll to top.
  const narrow200 = renderToolbar(200);
  await vi.waitFor(() => {
    expect(narrow200.querySelector('[data-testid="sidebar-scroll-to-top"]')).not.toBeNull();
    expect(narrow200.querySelector('[data-testid="sidebar-toolbar-questions"]')).toBeNull();
  });
  assertToolbarFitsWithoutOverlap(narrow200);

  // 260px: fits 5 buttons; shows Scroll to top and Questions without overlap and opens modal on click.
  const wide260 = renderToolbar(260);
  await vi.waitFor(() => {
    expect(wide260.querySelector('[data-testid="sidebar-scroll-to-top"]')).not.toBeNull();
    expect(wide260.querySelector('[data-testid="sidebar-toolbar-questions"]')).not.toBeNull();
  });
  assertToolbarFitsWithoutOverlap(wide260);

  expect(useQuestionFocusRequest.getState().open).toBe(false);
  await userEvent.click(wide260.querySelector('[data-testid="sidebar-toolbar-questions"]')!);
  expect(useQuestionFocusRequest.getState().open).toBe(true);

  // 260px beside 60px window buttons leaves 200px: drops Questions first and never overflows.
  const beside260 = renderToolbar(260, BESIDE_260_60);
  await vi.waitFor(() => {
    expect(beside260.querySelector('[data-testid="sidebar-scroll-to-top"]')).not.toBeNull();
    expect(beside260.querySelector('[data-testid="sidebar-toolbar-questions"]')).toBeNull();
  });
  assertToolbarFitsWithoutOverlap(beside260);
});

it("fades Scroll to top and Questions in with opacity transition when scrolling down instead of appearing instantly", async () => {
  await page.viewport(1280, 800);
  useSidebarScrollTop.setState({ scrolled: false, scrollToTop: noop, pastTopBlock: false });
  const container = renderToolbar(260);

  expect(container.querySelector('[data-testid="sidebar-scroll-to-top"]')).toBeNull();
  expect(container.querySelector('[data-testid="sidebar-toolbar-questions"]')).toBeNull();

  act(() => {
    useSidebarScrollTop.setState({ scrolled: true, scrollToTop: noop, pastTopBlock: true });
  });

  const scrollSlot = container.querySelector('[data-testid="sidebar-scroll-to-top-fade"]');
  const questionsSlot = container.querySelector('[data-testid="sidebar-toolbar-questions-fade"]');
  expect(scrollSlot).not.toBeNull();
  expect(questionsSlot).not.toBeNull();
  expect(getComputedStyle(scrollSlot!).transitionProperty).toContain("opacity");
  expect(getComputedStyle(questionsSlot!).transitionProperty).toContain("opacity");
  expect(getComputedStyle(scrollSlot!).transitionDuration).not.toBe("0s");
  expect(getComputedStyle(questionsSlot!).transitionDuration).not.toBe("0s");

  await vi.waitFor(() => {
    expect(Number(getComputedStyle(scrollSlot!).opacity)).toBe(1);
    expect(Number(getComputedStyle(questionsSlot!).opacity)).toBe(1);
  });
});

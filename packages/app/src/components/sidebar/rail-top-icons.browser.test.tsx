import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { usePanelStore } from "@/stores/panel-store";
import { isSectionExpanded } from "./global-card-shell";
import { SidebarRailTopIcons } from "./rail-top-icons";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openGraphs: vi.fn(),
  openBuildQueue: vi.fn(),
  questions: { count: 0, fault: false, postponed: 0, state: null as "warning" | "error" | null },
  graphs: {
    shown: true,
    selected: false,
    title: "Graphs",
    label: "Graphs · 2 factories need attention",
    trailing: null,
    total: 2,
    state: "warning" as "warning" | "error" | "success" | null,
    open: () => mocks.openGraphs(),
  },
  buildQueue: {
    shown: true,
    selected: false,
    title: "Build queue",
    label: "Build queue",
    counts: null,
    total: 0,
    state: "error" as "warning" | "error" | "success" | null,
    open: () => mocks.openBuildQueue(),
  },
  livePreviews: {
    shown: true,
    runningCount: 2,
    totalCount: 2,
    state: "success" as "success" | null,
  },
}));

vi.mock("expo-router", () => ({
  router: { navigate: mocks.navigate, push: vi.fn() },
  usePathname: () => "/",
}));
vi.mock("@/open-questions/global-card", () => ({
  useGlobalQuestionsSummary: () => mocks.questions,
}));
vi.mock("@/graph-flows/sidebar-row", () => ({
  useGraphsLink: () => mocks.graphs,
}));
vi.mock("@/build-queue/sidebar-row", () => ({
  useBuildQueueLink: () => mocks.buildQueue,
}));
vi.mock("@/previews/global-live-previews-card", () => ({
  useGlobalLivePreviewsSummary: () => mocks.livePreviews,
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.navigate.mockReset();
  mocks.openGraphs.mockReset();
  mocks.openBuildQueue.mockReset();
  mocks.questions = { count: 105, fault: true, postponed: 1, state: "error" };
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("SidebarRailTopIcons", () => {
  it("orders icons with fault labels, caps bubble at 99+, trims optional icons on short windows, and opens Live previews exclusively under 720px", async () => {
    await page.viewport(1280, 900);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onExpand = vi.fn();

    try {
      act(() => {
        root.render(<SidebarRailTopIcons onExpand={onExpand} />);
      });

      const ids = () =>
        Array.from(container.querySelectorAll('[role="button"]')).map((node) =>
          node.getAttribute("data-testid"),
        );
      await expect
        .poll(ids)
        .toEqual([
          "sidebar-rail-questions",
          "sidebar-rail-graphs",
          "sidebar-rail-build-queue",
          "sidebar-rail-live-previews",
          "sidebar-rail-dashboard",
        ]);
      expect(container.querySelector('[data-testid="questions-bubble-count"]')?.textContent).toBe(
        "99+",
      );
      expect(
        container
          .querySelector('[data-testid="sidebar-rail-questions"]')
          ?.getAttribute("aria-label"),
      ).toContain("needs attention");
      expect(
        container
          .querySelector('[data-testid="sidebar-rail-build-queue"]')
          ?.getAttribute("aria-label"),
      ).toContain("needs attention");

      // Short window under EXCLUSIVE_HEIGHT (720px) still fitting 3 optional icons: even while
      // SidebarGlobalCards is unmounted in rail mode, opening Live previews closes earlier open
      // sections so Live previews actually renders expanded when the sidebar widens.
      usePanelStore.getState().setSupportingCardExpanded("globalPinned", true, "sidebar");
      usePanelStore.getState().setSupportingCardExpanded("globalPreviews", false, "sidebar");
      await page.viewport(1280, 620);
      await expect
        .poll(ids)
        .toEqual([
          "sidebar-rail-questions",
          "sidebar-rail-graphs",
          "sidebar-rail-build-queue",
          "sidebar-rail-live-previews",
        ]);
      act(() => {
        container.querySelector<HTMLElement>('[data-testid="sidebar-rail-live-previews"]')?.click();
      });
      expect(
        isSectionExpanded(
          usePanelStore.getState(),
          "globalPreviews",
          true,
          new Set(["globalPinned", "globalPreviews"]),
        ),
      ).toBe(true);
      expect(onExpand).toHaveBeenCalledTimes(1);

      // Very short window keeps Questions under Search while leaving room for projects.
      await page.viewport(1280, 500);
      await expect.poll(ids).toEqual(["sidebar-rail-questions"]);
    } finally {
      act(() => root.unmount());
    }
  });
});

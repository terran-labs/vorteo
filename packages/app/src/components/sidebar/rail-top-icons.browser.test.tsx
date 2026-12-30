import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/contexts/toast-context";
import { clearQuestionFocusRequest, useQuestionFocusRequest } from "@/open-questions/focus-request";
import { usePanelStore } from "@/stores/panel-store";
import { isSectionExpanded } from "./global-card-shell";
import { SidebarRailTopIcons } from "./rail-top-icons";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openGraphs: vi.fn(),
  openBuildQueue: vi.fn(),
  questions: {
    count: 0,
    unreadCount: 0,
    fault: false,
    postponed: 0,
    state: null as "success" | "error" | null,
  },
  pinned: {
    folders: [] as Array<{ id: string; name: string; parentId: string | null; createdAt: string }>,
    workspaces: [] as SidebarWorkspaceEntry[],
    threads: [] as PinnedSidebarThread[],
    count: 0,
    state: null as "warning" | "error" | "success" | null,
  },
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

vi.mock("expo-router", () => {
  const navigation = {
    navigate: mocks.navigate,
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
  };
  return {
    router: navigation,
    useRouter: () => navigation,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
    useFocusEffect: () => {},
    useRootNavigationState: () => ({ key: "root" }),
    useNavigationContainerRef: () => ({ current: null }),
    Redirect: () => null,
    Stack: Object.assign(() => null, { Screen: () => null }),
    ExpoRoot: () => null,
  };
});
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
vi.mock("./global-pinned-card", () => ({
  useGlobalPinnedItems: () => mocks.pinned,
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.navigate.mockReset();
  mocks.openGraphs.mockReset();
  mocks.openBuildQueue.mockReset();
  clearQuestionFocusRequest();
  mocks.questions = { count: 105, unreadCount: 105, fault: true, postponed: 1, state: "error" };
  mocks.pinned = { folders: [], workspaces: [], threads: [], count: 0, state: null };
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

    const queryClient = new QueryClient();
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <SidebarRailTopIcons onExpand={onExpand} />
            </ToastProvider>
          </QueryClientProvider>,
        );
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
      // Only Questions and Build queue show status dots on the collapsed rail; Graphs/Factories
      // and Live previews stay quiet so running previews and factories never distract.
      expect(container.querySelector('[data-testid="sidebar-rail-questions-dot"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="sidebar-rail-build-queue-dot"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-rail-graphs-dot"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-rail-live-previews-dot"]')).toBeNull();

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

      // Clicking Questions in the collapsed rail opens the global modal instead of navigating to /questions.
      act(() => {
        container.querySelector<HTMLElement>('[data-testid="sidebar-rail-questions"]')?.click();
      });
      expect(useQuestionFocusRequest.getState()).toEqual({ open: true, requestedKey: null });
      expect(mocks.navigate).not.toHaveBeenCalledWith("/questions");

      // Unread open questions show the green status dot; once read (state: null), the dot clears while the count stays.
      mocks.questions = { count: 4, unreadCount: 2, fault: false, postponed: 0, state: "success" };
      act(() => {
        root.render(<SidebarRailTopIcons onExpand={onExpand} />);
      });
      expect(container.querySelector('[data-testid="questions-bubble-count"]')?.textContent).toBe(
        "4",
      );
      expect(container.querySelector('[data-testid="sidebar-rail-questions-dot"]')).not.toBeNull();

      mocks.questions = { count: 4, unreadCount: 0, fault: false, postponed: 0, state: null };
      act(() => {
        root.render(<SidebarRailTopIcons onExpand={onExpand} />);
      });
      expect(container.querySelector('[data-testid="questions-bubble-count"]')?.textContent).toBe(
        "4",
      );
      expect(container.querySelector('[data-testid="sidebar-rail-questions-dot"]')).toBeNull();

      // Zero open questions swaps the count bubble for the rounder checkmark icon.
      mocks.questions = { count: 0, unreadCount: 0, fault: false, postponed: 2, state: null };
      act(() => {
        root.render(<SidebarRailTopIcons onExpand={onExpand} />);
      });
      expect(container.querySelector('[data-testid="questions-bubble-count"]')).toBeNull();
      expect(
        container
          .querySelector('[data-testid="sidebar-rail-questions"]')
          ?.getAttribute("aria-label"),
      ).toBe("Questions · 2 postponed");
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows Pinned immediately under Questions when items are pinned and opens a floating panel without expanding the sidebar", async () => {
    await page.viewport(1280, 900);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onExpand = vi.fn();
    const workspaceEntry = {
      serverId: "host-1",
      workspaceId: "ws-1",
      workspaceKey: "host-1:ws-1",
      projectViewKey: "proj-1",
      projectName: "Vorteo",
      title: "Main",
      workspaceDirectoryLabel: "vorteo",
      statusBucket: "done",
    } as SidebarWorkspaceEntry;
    mocks.pinned = {
      folders: [],
      workspaces: [],
      threads: [
        {
          key: "host-1:agent-1",
          serverId: "host-1",
          agentId: "agent-1",
          workspaceId: "ws-1",
          workspaceKey: "host-1:ws-1",
          projectViewKey: "proj-1",
          projectName: "Vorteo",
          workspaceEntry,
          title: "Fix durable session host",
          state: "running",
          openQuestions: 0,
          pinnedAt: "2026-12-28T10:00:00.000Z",
        },
      ],
      count: 1,
      state: "success",
    };

    const queryClient = new QueryClient();
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <SidebarRailTopIcons onExpand={onExpand} />
            </ToastProvider>
          </QueryClientProvider>,
        );
      });

      const ids = () =>
        Array.from(container.querySelectorAll('[role="button"]')).map((node) =>
          node.getAttribute("data-testid"),
        );
      await expect
        .poll(ids)
        .toEqual([
          "sidebar-rail-questions",
          "sidebar-rail-pinned",
          "sidebar-rail-graphs",
          "sidebar-rail-build-queue",
          "sidebar-rail-live-previews",
          "sidebar-rail-dashboard",
        ]);

      const pinnedTrigger = container.querySelector<HTMLElement>(
        '[data-testid="sidebar-rail-pinned"]',
      );
      expect(pinnedTrigger?.getAttribute("aria-label")).toBe("Pinned · 1 item");
      expect(container.querySelector('[data-testid="sidebar-rail-pinned-dot"]')).toBeNull();

      act(() => {
        pinnedTrigger?.click();
      });

      await expect
        .poll(() => Boolean(document.querySelector('[data-testid="sidebar-rail-pinned-panel"]')))
        .toBe(true);
      expect(onExpand).not.toHaveBeenCalled();

      // Clicking the trigger again toggles the floating panel closed.
      act(() => {
        pinnedTrigger?.click();
      });
      await expect
        .poll(() => Boolean(document.querySelector('[data-testid="sidebar-rail-pinned-panel"]')))
        .toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });
});

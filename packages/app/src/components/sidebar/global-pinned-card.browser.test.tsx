import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastProvider } from "@/contexts/toast-context";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { FolderSidebarProvider } from "@/folders-view/state/folder-sidebar-provider";
import {
  createSidebarWorkspaceEntry,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import {
  THREAD_PINNED_AT_LABEL,
  usePinnedThreadOptimisticStore,
} from "@/hooks/use-sidebar-thread-pins";
import { SidebarNavRows } from "./sidebar-nav-rows";
import { SidebarGlobalCards } from "./global-cards";

vi.mock("expo-router", () => {
  const navigation = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), navigate: vi.fn() };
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

const updateAgent = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => {
    const unsubscribe = () => undefined;
    return {
      getHosts: () => [],
      getRetiredServerIds: () => new Set<string>(),
      getSnapshot: () => null,
      subscribe: () => unsubscribe,
      subscribeAll: () => unsubscribe,
      subscribeHostList: () => unsubscribe,
      acquireDirectoryDemand: () => unsubscribe,
      getClient: () => ({ updateAgent }),
    };
  },
  getHostRuntimeConnectionStatusSince: () => null,
  hasConfiguredLocalDaemonOverride: () => false,
  isHostRuntimeConnected: () => true,
  isHostRuntimeDirectoryLoading: () => false,
  useHostConfirmation: () => undefined,
  useHostMutations: () => undefined,
  useHostRegistryLoaded: () => true,
  useHostRegistryStatus: () => "ready",
  useHostRuntimeAgentDirectoryStatus: () => "ready",
  useHostRuntimeClient: () => undefined,
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeConnectionStatuses: () => new Map(),
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeIsDirectoryLoading: () => false,
  useHostRuntimeLastError: () => null,
  useHostRuntimeSnapshot: () => null,
  useHosts: () => [{ serverId: "host-1", label: "Home", connections: [] }],
}));

// The model comes from the whole sidebar; the Pinned section reads its Projects and Spaces.
const model = vi.hoisted(() => {
  const spaces = new Map<string, SidebarWorkspaceEntry>();
  return {
    allProjects: [],
    projects: [],
    pinnedGroups: { pinnedChats: [] },
    workspaceEntriesByKey: spaces,
    allWorkspaceEntriesByKey: spaces,
  };
});
vi.mock("@/components/sidebar/sidebar-model", () => ({
  useSidebarModel: () => model,
  useOptionalSidebarModel: () => model,
}));

const space = createSidebarWorkspaceEntry({
  serverId: "host-1",
  workspace: {
    id: "ws-1",
    projectId: "redwood",
    projectDisplayName: "Redwood Homes",
    projectRootPath: "/work/redwood-homes",
    workspaceDirectory: "/work/redwood-homes",
    workspaceKind: "directory",
    projectKind: "directory",
    name: "Oak St Kitchen",
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    lastUserMessageAt: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  },
});

let mount: HTMLDivElement | undefined;
let root: Root | undefined;
const initialSessions = useSessionStore.getState().sessions;
const initialExpanded = { ...usePanelStore.getState().supportingCardExpanded };

afterEach(async () => {
  await act(async () => root?.unmount());
  mount?.remove();
  useSidebarFolderStore.setState(EMPTY_SIDEBAR_FOLDER_STATE);
  useSidebarFocusStore.setState({ focus: null });
  useSessionStore.setState({ sessions: initialSessions });
  usePinnedThreadOptimisticStore.getState().reset();
  model.workspaceEntriesByKey.clear();
  usePanelStore.setState({ supportingCardExpanded: initialExpanded });
  vi.clearAllMocks();
});

function thread(id: string, rest: Partial<Agent>): Agent {
  const at = new Date("2026-12-20T00:00:00.000Z");
  return {
    serverId: "host-1",
    id,
    title: id,
    workspaceId: space.workspaceId,
    parentAgentId: null,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: at,
    lastActivityAt: at,
    availableModes: [],
    pendingPermissions: [],
    labels: {},
    ...rest,
  } as unknown as Agent;
}

function rightClick(element: Element): Promise<MouseEvent> {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 40,
  });
  return act(async () => {
    element.dispatchEvent(event);
    return event;
  });
}

async function renderSidebarTop(threads: Agent[] = []) {
  await page.viewport(1280, 800);
  useSidebarFolderStore.setState({
    ...EMPTY_SIDEBAR_FOLDER_STATE,
    treeFolders: {
      "folder-1": {
        id: "folder-1",
        name: "Release work",
        parentId: null,
        createdAt: "2026-12-20T00:00:00.000Z",
      },
    },
    treePinned: { "folder-1": true },
  });
  const askingAgent = thread("agent-1", {
    title: "Check deploy",
    questions: [
      {
        id: "q-1",
        question: "Proceed?",
        why: "Confirm before continuing.",
        recommendedDefault: "Yes",
        status: "open",
        audience: "owner",
        askedBy: "agent-1",
        askedAt: "2026-12-22T00:00:00.000Z",
        input: { kind: "confirm" },
      },
    ],
  });
  useSessionStore.setState({
    sessions: {
      ...initialSessions,
      "host-1": {
        agents: new Map([askingAgent, ...threads].map((agent) => [agent.id, agent])),
        hasHydratedAgents: true,
        agentDetails: new Map(),
        workspaces: new Map(),
        serverInfo: { features: { agentQuestions: true } },
      } as (typeof initialSessions)[string],
    },
  });
  usePanelStore.setState({
    supportingCardExpanded: {
      ...initialExpanded,
      globalPinned: true,
      globalQuestions: true,
    },
  });

  mount = document.createElement("div");
  mount.style.width = "300px";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;
  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <ToastProvider>
            <FolderSidebarProvider active workspaceEntries={model.workspaceEntriesByKey}>
              <SidebarNavRows />
              <SidebarGlobalCards />
            </FolderSidebarProvider>
          </ToastProvider>
          <FloatingPanelPortalHost />
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
}

test("renders Pinned as a collapsible top section matching History, Schedules, and Open questions font sizes", async () => {
  await renderSidebarTop();

  await expect.element(page.getByTestId("sidebar-sessions")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-schedules")).toBeVisible();
  await expect.element(page.getByTestId("global-pinned-card")).toBeVisible();
  await expect.element(page.getByTestId("global-pinned-folder-folder-1")).toBeVisible();
  await expect.element(page.getByTestId("global-open-questions-card")).toBeVisible();

  const historyText = page.getByTestId("sidebar-sessions").element().querySelector("[dir='auto']");
  const schedulesText = page
    .getByTestId("sidebar-schedules")
    .element()
    .querySelector("[dir='auto']");
  const pinnedTitle = page.getByTestId("global-pinned-card-toggle-title").element();
  const questionsTitle = page.getByTestId("global-open-questions-card-toggle-title").element();

  expect(historyText).not.toBeNull();
  expect(schedulesText).not.toBeNull();
  const historyFontSize = getComputedStyle(historyText!).fontSize;
  expect(getComputedStyle(schedulesText!).fontSize).toBe(historyFontSize);
  expect(getComputedStyle(pinnedTitle).fontSize).toBe(historyFontSize);
  expect(getComputedStyle(questionsTitle).fontSize).toBe(historyFontSize);
  expect(
    Math.abs(pinnedTitle.getBoundingClientRect().left - historyText!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(
      questionsTitle.getBoundingClientRect().left - historyText!.getBoundingClientRect().left,
    ),
  ).toBeLessThanOrEqual(1);

  // Collapsing Pinned hides its body; clicking again re-expands it.
  const toggle = page.getByTestId("global-pinned-card-toggle");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect
    .poll(
      () => page.getByTestId("global-pinned-card-body").element().getBoundingClientRect().height,
    )
    .toBeLessThanOrEqual(1);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(
      () => page.getByTestId("global-pinned-card-body").element().getBoundingClientRect().height,
    )
    .toBeGreaterThan(20);
});

test("right click on a pinned folder offers Unpin, which takes it out of Pinned", async () => {
  await renderSidebarTop();

  const row = page.getByTestId("global-pinned-folder-folder-1");
  await expect.element(row).toBeVisible();
  const event = await rightClick(row.element());
  // Our menu replaces the browser's own.
  expect(event.defaultPrevented).toBe(true);

  await page.getByTestId("global-pinned-folder-context-folder-1-unpin").click();
  await expect.poll(() => useSidebarFolderStore.getState().treePinned?.["folder-1"]).not.toBe(true);
});

test("a pinned thread counts the threads it started without folding them out, and right click unpins it", async () => {
  model.workspaceEntriesByKey.set(space.workspaceKey, space);
  await renderSidebarTop([
    thread("lead", { labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-21T00:00:00.000Z" } }),
    thread("helper", { parentAgentId: "lead" }),
  ]);

  const row = page.getByTestId("sidebar-workspace-thread-lead");
  await expect.element(row).toBeVisible();
  await expect.element(page.getByTestId("folder-thread-count-lead")).toBeVisible();
  expect(page.getByTestId("folder-thread-count-toggle-lead").query()).toBeNull();
  expect(page.getByTestId("sidebar-workspace-thread-helper").query()).toBeNull();

  await rightClick(row.element());
  await page.getByTestId("sidebar-thread-context-lead-pin").click();
  await expect.poll(() => row.query()).toBeNull();
  expect(updateAgent).toHaveBeenCalledWith("lead", { labels: { [THREAD_PINNED_AT_LABEL]: "" } });
});

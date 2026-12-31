import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { ToastProvider } from "@/contexts/toast-context";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { treeFolderIdForSpace } from "@/folders-view/model/tree-wire";
import { FolderSidebarProvider } from "@/folders-view/state/folder-sidebar-provider";
import {
  createSidebarWorkspaceEntry,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import {
  THREAD_PINNED_AT_LABEL,
  usePinnedThreadOptimisticStore,
  type PinnedSidebarThread,
} from "@/hooks/use-sidebar-thread-pins";
import { PinnedGroups } from "./pinned-rows";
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

const { updateAgent, setWorkspacePinned } = vi.hoisted(() => ({
  updateAgent: vi.fn(async () => undefined),
  setWorkspacePinned: vi.fn(async () => undefined),
}));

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
      getClient: () => ({ updateAgent, setWorkspacePinned }),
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

const folderSetup = vi.hoisted(() => ({ inFlight: false }));
vi.mock("@/folders-view/state/use-folder-setup", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/folders-view/state/use-folder-setup")>();
  return {
    ...original,
    isFolderSetupInFlight: () => folderSetup.inFlight || original.isFolderSetupInFlight(),
  };
});

// The model comes from the whole sidebar; the Pinned section reads its Projects and Spaces.
const model = vi.hoisted(() => {
  const spaces = new Map<string, SidebarWorkspaceEntry>();
  return {
    allProjects: [],
    resolvedProjectFilters: [],
    projects: [],
    pinnedGroups: { pinnedChats: [] as SidebarWorkspaceEntry[] },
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
const NO_PINS: never[] = [];
const onPinnedDrawn = vi.fn();
const initialExpanded = { ...usePanelStore.getState().supportingCardExpanded };

afterEach(async () => {
  await act(async () => root?.unmount());
  mount?.remove();
  useSidebarFolderStore.setState(EMPTY_SIDEBAR_FOLDER_STATE);
  useSidebarFocusStore.setState({ focus: null });
  useSessionStore.setState({ sessions: initialSessions });
  usePinnedThreadOptimisticStore.getState().reset();
  model.workspaceEntriesByKey.clear();
  model.pinnedGroups.pinnedChats = [];
  folderSetup.inFlight = false;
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

function rightClick(element: Element, pointerType = "mouse"): Promise<MouseEvent> {
  const event = new PointerEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 40,
    pointerType,
  });
  return act(async () => {
    element.dispatchEvent(event);
    return event;
  });
}

/** A phone's browser reports a held finger as a touch that starts, and then a right click. */
async function holdFinger(element: Element): Promise<MouseEvent> {
  const finger = new Touch({ identifier: 1, target: element, clientX: 40, clientY: 40 });
  const touch = { bubbles: true, cancelable: true, changedTouches: [finger] };
  await act(async () => {
    element.dispatchEvent(new TouchEvent("touchstart", { ...touch, touches: [finger] }));
  });
  const event = await rightClick(element, "touch");
  await act(async () => {
    element.dispatchEvent(new TouchEvent("touchcancel", touch));
  });
  return event;
}

async function renderSidebarTop(threads: Agent[] = [], pinnedFolderId = "folder-1") {
  await page.viewport(1280, 800);
  useSidebarFolderStore.setState({
    ...EMPTY_SIDEBAR_FOLDER_STATE,
    treeFolders: {
      [pinnedFolderId]: {
        id: pinnedFolderId,
        name: "Release work",
        parentId: null,
        createdAt: "2026-12-20T00:00:00.000Z",
      },
    },
    treePinned: { [pinnedFolderId]: true },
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
  useSessionStore.getState().initializeSession("host-1", null);
  const session = useSessionStore.getState().sessions["host-1"]!;
  useSessionStore.setState({
    sessions: {
      ...initialSessions,
      "host-1": {
        ...session,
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

const treeFolder = (id: string, name: string) => ({
  id,
  name,
  parentId: null,
  createdAt: "2026-12-20T00:00:00.000Z",
});

/** What a message does to a thread's record: new objects, whether or not they say something new. */
function receiveThread(labels: Record<string, string>): void {
  const at = new Date("2026-12-22T00:00:00.000Z");
  const agent: Agent = {
    serverId: "host-1",
    id: "agent-1",
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "claude",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: null,
    lastActivityAt: at,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Plan the beds",
    cwd: "/work",
    model: null,
    labels,
  };
  useSessionStore.getState().setAgents("host-1", new Map([["agent-1", agent]]));
}

test("Pinned is not drawn again by a message, and follows its thread to another folder", async () => {
  await page.viewport(1280, 800);
  useSidebarFolderStore.setState({
    ...EMPTY_SIDEBAR_FOLDER_STATE,
    treeFolders: { garden: treeFolder("garden", "Garden"), roof: treeFolder("roof", "Roof") },
  });
  useSessionStore.getState().initializeSession("host-1", null);
  receiveThread({ [THREAD_FOLDER_ID_LABEL]: "garden" });
  const threads = [
    {
      key: "host-1:agent-1",
      serverId: "host-1",
      agentId: "agent-1",
      workspaceId: "ws-1",
      workspaceKey: "host-1:ws-1",
      projectViewKey: "project-1",
      projectName: "House",
      workspaceEntry: { title: "House", projectName: "House" },
      title: "Plan the beds",
      state: "done",
      openQuestions: 0,
      pinnedAt: "2026-12-22T00:00:00.000Z",
    } as unknown as PinnedSidebarThread,
  ];
  mount = document.createElement("div");
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;
  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <Profiler id="pinned" onRender={onPinnedDrawn}>
            <PinnedGroups folders={NO_PINS} workspaces={NO_PINS} threads={threads} />
          </Profiler>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
  await expect.element(page.getByTestId("global-pinned-group-folder:garden")).toBeVisible();

  // Rows measure themselves once they are on the page; that is not the message's doing.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  onPinnedDrawn.mockClear();
  await act(async () => receiveThread({ [THREAD_FOLDER_ID_LABEL]: "garden" }));
  expect(onPinnedDrawn).not.toHaveBeenCalled();

  await act(async () => receiveThread({ [THREAD_FOLDER_ID_LABEL]: "roof" }));
  await expect.element(page.getByTestId("global-pinned-group-folder:roof")).toBeVisible();
});

test("renders Pinned as a collapsible top section matching History, Schedules, and Open questions font sizes", async () => {
  await renderSidebarTop();

  await expect.element(page.getByTestId("sidebar-sessions")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-schedules")).toBeVisible();
  await expect.element(page.getByTestId("global-pinned-card")).toBeVisible();
  await expect.element(page.getByTestId("global-pinned-folder-folder-1")).toBeVisible();
  const questionsGridRow = page.getByTestId("global-open-questions-card-grid-row");
  await expect.element(questionsGridRow).toBeVisible();
  expect(page.getByTestId("global-open-questions-card-toggle").query()).toBeNull();

  const historyText = page.getByTestId("sidebar-sessions").element().querySelector("[dir='auto']");
  const schedulesText = page
    .getByTestId("sidebar-schedules")
    .element()
    .querySelector("[dir='auto']");
  const pinnedTitle = page.getByTestId("global-pinned-card-toggle-title").element();
  // The tile's count bubble is text too, so find the title by its words.
  const questionsTitle = [...questionsGridRow.element().querySelectorAll("[dir='auto']")].find(
    (element) => element.textContent === "Questions",
  );

  expect(historyText).not.toBeNull();
  expect(schedulesText).not.toBeNull();
  expect(questionsTitle).toBeDefined();
  const historyFontSize = getComputedStyle(historyText!).fontSize;
  expect(getComputedStyle(schedulesText!).fontSize).toBe(historyFontSize);
  expect(getComputedStyle(pinnedTitle).fontSize).toBe(historyFontSize);
  expect(getComputedStyle(questionsTitle!).fontSize).toBe(historyFontSize);
  expect(
    Math.abs(pinnedTitle.getBoundingClientRect().left - historyText!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(1);

  // Questions sits immediately after Dashboard and before Schedules, Previews, and Pinned.
  const dashboardRow = page.getByTestId("sidebar-dashboard").element();
  const schedulesRow = page.getByTestId("sidebar-schedules").element();
  expect(
    Boolean(
      dashboardRow.compareDocumentPosition(questionsGridRow.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);
  expect(
    Boolean(
      questionsGridRow.element().compareDocumentPosition(schedulesRow) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);
  const pinnedCard = page.getByTestId("global-pinned-card").element();
  expect(
    Boolean(
      questionsGridRow.element().compareDocumentPosition(pinnedCard) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);

  // Collapsing Pinned stacks it into the grid right after Questions, and clicking re-expands it.
  const toggle = page.getByTestId("global-pinned-card-toggle");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  const pinnedGridRow = page.getByTestId("global-pinned-card-grid-row");
  await expect.element(pinnedGridRow).toBeVisible();
  expect(
    Boolean(
      questionsGridRow.element().compareDocumentPosition(pinnedGridRow.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);

  await pinnedGridRow.click();
  await expect
    .element(page.getByTestId("global-pinned-card-toggle"))
    .toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(
      () => page.getByTestId("global-pinned-card-body").element().getBoundingClientRect().height,
    )
    .toBeGreaterThan(20);
});

test.each([
  ["right click", rightClick],
  ["a held finger", holdFinger],
])("%s on a pinned folder offers Unpin, which takes it out of Pinned", async (_name, press) => {
  await renderSidebarTop();

  const row = page.getByTestId("global-pinned-folder-folder-1");
  await expect.element(row).toBeVisible();
  // The row takes the right click and opens the folder's one menu.
  const line = row.getByTestId("folder-sidebar-folder-folder-1").element();
  const event = await press(line);
  // Our menu replaces the browser's own.
  expect(event.defaultPrevented).toBe(true);

  await page.getByTestId("folder-sidebar-menu-folder-1-unpin").click();
  await expect.poll(() => useSidebarFolderStore.getState().treePinned?.["folder-1"]).not.toBe(true);
});

test("a workspace pinned with its own folder is listed once, and Unpin clears both pins or neither", async () => {
  const pinned = { ...space, pinnedAt: "2026-12-20T00:00:00.000Z" };
  model.workspaceEntriesByKey.set(space.workspaceKey, pinned);
  model.pinnedGroups.pinnedChats = [pinned];
  const ownFolder = treeFolderIdForSpace("host-1", "ws-1");
  await renderSidebarTop([], ownFolder);

  const row = page.getByTestId("global-pinned-workspace-host-1:ws-1");
  await expect.element(row).toBeVisible();
  expect(page.getByTestId(`global-pinned-folder-${ownFolder}`).query()).toBeNull();
  const folderPinned = () => useSidebarFolderStore.getState().treePinned?.[ownFolder] === true;
  const unpinFromMenu = async () => {
    await page.getByTestId(`folder-sidebar-menu-${ownFolder}`).click();
    await page.getByTestId(`folder-sidebar-menu-${ownFolder}-unpin`).click();
  };
  // While the folders are set up, neither pin can go.
  folderSetup.inFlight = true;
  await unpinFromMenu();
  await expect.element(page.getByTestId("app-toast")).toBeVisible();
  expect(setWorkspacePinned).not.toHaveBeenCalled();
  folderSetup.inFlight = false;
  // A Host that refuses keeps the workspace's pin, so the folder keeps its own.
  setWorkspacePinned.mockRejectedValueOnce(new Error("Refused"));
  await unpinFromMenu();
  await expect.poll(() => setWorkspacePinned.mock.calls.length).toBe(1);
  expect(folderPinned()).toBe(true);
  setWorkspacePinned.mockClear();

  await rightClick(row.getByTestId(`folder-sidebar-folder-${ownFolder}`).element());
  await page.getByTestId(`folder-sidebar-menu-${ownFolder}-unpin`).click();
  await expect.poll(() => setWorkspacePinned.mock.calls).toEqual([["ws-1", false]]);
  await expect.poll(folderPinned).toBe(false);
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

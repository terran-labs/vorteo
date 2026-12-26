// The folder sidebar under the layout settings, drawn from seeded stores with no daemon.
import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { I18nextProvider } from "react-i18next";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { GlobalPinnedCard } from "@/components/sidebar/global-pinned-card";
import { FlatList } from "@/components/ui/scroll-view";
import { ToastProvider } from "@/contexts/toast-context";
import { DEFAULT_CLIENT_SETTINGS, type AppSettings } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import {
  createSidebarWorkspaceEntry,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { THREAD_PINNED_AT_LABEL } from "@/hooks/use-sidebar-thread-pins";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { openConversationTarget } from "@/open-questions/conversation-target";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { getLastWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarThreadOrderStore } from "@/stores/sidebar-thread-order-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import type { SidebarViewMode } from "@/folders-view/directories/view-mode";
import { FolderSidebarProvider } from "../state/folder-sidebar-provider";
import {
  enterSpaceByName,
  NOTHING_SHOWN,
  openThread as revealThread,
  useFoldedFolderAround,
  useOpenFolder,
  useThreadReveal,
} from "../state/reveal-on-open";
import { NO_SPACE_FOLDS, useSpaceFolds } from "../state/space-folds";
import { FOLDER_LIST_SCROLL_ID } from "../state/row-position";
import { useNoteOpenAtStart } from "../state/use-reveal-on-open";
import { useFolderCollapseAllState } from "./folder-requests";
import { FolderSidebarSwitch } from "./folder-sidebar-mount";
import { useShowOpenThread } from "./use-show-open-thread";

const SERVER = "host";
const { route, listedSpaces, workspaceEntries } = vi.hoisted(() => ({
  route: { params: {} as Record<string, string> },
  listedSpaces: new Map<string, SidebarWorkspaceEntry>(),
  workspaceEntries: new Map<string, SidebarWorkspaceEntry>(),
}));

vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, back: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useLocalSearchParams: () => route.params,
    useGlobalSearchParams: () => route.params,
  };
});
vi.mock("@/runtime/host-runtime", () => {
  const hosts = [{ serverId: "host", label: "Studio", connections: [] }];
  const snapshot = {
    connectionStatus: "online",
    client: null,
    clientGeneration: 1,
    connectionEpoch: 1,
    lastError: null,
    agentDirectoryStatus: "ready",
  };
  const statuses = new Map([["host", "online"]]);
  const mutations = {};
  const unsubscribe = () => undefined;
  const retired = new Set<string>();
  const runtime = {
    getHosts: () => hosts,
    getRetiredServerIds: () => retired,
    getSnapshot: () => snapshot,
    subscribe: () => unsubscribe,
    subscribeAll: () => unsubscribe,
    subscribeHostList: () => unsubscribe,
    acquireDirectoryDemand: () => unsubscribe,
    getClient: () => null,
  };
  return {
    getHostRuntimeStore: () => runtime,
    useHosts: () => hosts,
    useHostRegistryLoaded: () => true,
    useHostRegistryStatus: () => "loaded",
    useHostRuntimeClient: () => null,
    useHostRuntimeIsConnected: () => true,
    useHostRuntimeSnapshot: () => snapshot,
    useHostRuntimeConnectionStatus: () => "online",
    useHostRuntimeConnectionStatuses: () => statuses,
    useHostRuntimeAgentDirectoryStatus: () => "ready",
    useHostRuntimeLastError: () => null,
    useHostMutations: () => mutations,
    isHostRuntimeConnected: () => true,
    isHostRuntimeDirectoryLoading: () => false,
    hasConfiguredLocalDaemonOverride: () => false,
  };
});

// The sidebar's model comes from the whole sidebar; the list reads its unfiltered Projects and
// Spaces, and Pinned the Spaces and the pinned ones among them.
vi.mock("@/components/sidebar/sidebar-model", () => {
  const model = {
    allProjects: [],
    resolvedProjectFilters: [],
    projects: [],
    allWorkspaceEntriesByKey: listedSpaces,
    workspaceEntriesByKey: workspaceEntries,
    pinnedGroups: { pinnedChats: [] },
  };
  return { useSidebarModel: () => model, useOptionalSidebarModel: () => model };
});

const day = (date: number) => new Date(Date.UTC(2026, 11, date));

const space: WorkspaceDescriptor = {
  id: "oak",
  projectId: "redwood",
  projectDisplayName: "Redwood Homes",
  projectRootPath: "/work/redwood-homes",
  workspaceDirectory: "/work/redwood-homes",
  workspaceKind: "directory",
  projectKind: "directory",
  name: "Oak St Kitchen",
  createdAt: day(1),
  lastUserMessageAt: null,
  status: "done",
  statusEnteredAt: null,
  archivingAt: null,
  diffStat: null,
  scripts: [],
};
const entry = createSidebarWorkspaceEntry({ serverId: SERVER, workspace: space });
workspaceEntries.set(entry.workspaceKey, entry);

/** A quiet thread filed in the Kitchen folder; `created` and `active` are days of the month. */
function thread(id: string, created: number, active: number, rest: Partial<Agent> = {}): Agent {
  return {
    serverId: SERVER,
    id,
    workspaceId: space.id,
    parentAgentId: null,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: day(created),
    updatedAt: day(active),
    lastUserMessageAt: day(active),
    lastActivityAt: day(active),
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
    title: id,
    cwd: space.workspaceDirectory,
    model: null,
    ...rest,
    labels: { [THREAD_FOLDER_ID_LABEL]: "kitchen", ...rest.labels },
  };
}

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText = "width:320px;height:600px;display:flex";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function mountSidebar(
  threads: Agent[],
  settings: Partial<AppSettings>,
  viewMode: SidebarViewMode = "folders",
  listTopComponent: ReactElement | null = null,
): HTMLDivElement {
  const session = useSessionStore.getState();
  session.initializeSession(SERVER, null);
  session.setWorkspaces(SERVER, new Map([[space.id, space]]));
  session.setAgents(SERVER, new Map(threads.map((agent) => [agent.id, agent])));
  session.setHasHydratedWorkspaces(SERVER, true);
  session.setHasHydratedAgents(SERVER, true);
  useSidebarFolderStore.setState({
    treeFolders: {
      kitchen: { id: "kitchen", name: "Kitchen", parentId: null, createdAt: day(1).toISOString() },
    },
    treeOrder: { "folder:kitchen": ["thread:host:placed"] },
    treeSpots: { "thread:host:placed": { container: "folder:kitchen", below: null, at: 2 } },
    sidebarViewMode: viewMode,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_CLIENT_SETTINGS, ...settings });
  return mount(
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <KeyboardActionDispatcherProvider>
          <PortalProvider>
            <ToastProvider>
              <FolderSidebarProvider active workspaceEntries={workspaceEntries}>
                <FolderSidebarSwitch
                  structure="folders"
                  groupMode="project"
                  workspaceEntries={workspaceEntries}
                  projects={[]}
                  listTopComponent={listTopComponent}
                >
                  {null}
                </FolderSidebarSwitch>
              </FolderSidebarProvider>
            </ToastProvider>
            <FloatingPanelPortalHost />
          </PortalProvider>
        </KeyboardActionDispatcherProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  );
}

function drawnThreads(container: HTMLDivElement): string[] {
  return [...container.querySelectorAll('[role="button"][data-testid]')].flatMap((element) => {
    // A pointer resting on the folder opens its hover preview, which draws the same rows again.
    if (element.closest('[data-testid^="folder-row-preview-"]')) return [];
    const id = /^sidebar-workspace-thread-([a-z]+)$/.exec(element.getAttribute("data-testid")!);
    return id ? [id[1]!] : [];
  });
}

const storedFolders = useSidebarFolderStore.getState();
const syncStatus = useSidebarSyncStatus.getState();

/** The store saves each change, so setting it returns a promise that `act` has to wait for. */
async function setClock(mode: "created" | "recent"): Promise<void> {
  await act(async () => {
    useSidebarThreadOrderStore.getState().setMode(mode);
  });
}

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  await page.viewport(414, 896);
  await setClock("created");
  route.params = {};
  useWorkspaceLayoutStore.getState().purgeWorkspace(workspaceKey);
  useSessionStore.getState().clearSession(SERVER);
  useSidebarFolderStore.setState(storedFolders, true);
  useSidebarSyncStatus.setState(syncStatus, true);
  useThreadReveal.setState(NOTHING_SHOWN, true);
  useSpaceFolds.setState(NO_SPACE_FOLDS, true);
  listedSpaces.clear();
  useSidebarFocusStore.getState().setFocus(null);
  vi.unstubAllGlobals();
});

const orderedThreads = [
  thread("asking", 2, 10, { status: "error" }),
  thread("placed", 9, 11),
  thread("newest", 8, 9),
  thread("busy", 4, 12),
  thread("pinned", 1, 1, { labels: { [THREAD_PINNED_AT_LABEL]: day(5).toISOString() } }),
];

it("sorts a folder's threads newest first, or by recent activity, below pins and around a thread dragged to third", async () => {
  const container = mountSidebar(orderedThreads, { threadOrder: "newest" });
  // The one that stopped with a problem leads either order: need comes before the clock.
  expect(drawnThreads(container)).toEqual(["pinned", "asking", "newest", "placed", "busy"]);
  await setClock("recent");
  expect(drawnThreads(container)).toEqual(["pinned", "asking", "busy", "placed", "newest"]);
});

it.each([
  {
    name: "a right click",
    row: "sidebar-workspace-thread",
    menu: "sidebar-thread-context",
    open: (line: HTMLElement) =>
      line.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
  },
  {
    name: "its menu button",
    row: "folder-sidebar-thread-menu",
    menu: "folder-sidebar-thread-menu-content",
    open: (button: HTMLElement) => button.click(),
  },
])(
  "offers Sort automatically after $name for a dragged thread alone, and it then sorts with the others",
  async ({ row, menu, open }) => {
    // Wide enough for the menu to open beside the row; a phone shows it as a sheet.
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    const container = mountSidebar(orderedThreads, { threadOrder: "newest" });
    async function sortItem(id: string): Promise<HTMLElement | null> {
      await act(async () => void open(find(container, `${row}-${id}`)!));
      await vi.waitFor(() => expect(find(document.body, `${menu}-${id}`)).toBeTruthy());
      return find(document.body, `folder-sidebar-thread-menu-${id}-sort`);
    }
    expect(await sortItem("busy")).toBeNull();
    const item = await sortItem("placed");
    await act(async () => item!.click());
    expect(drawnThreads(container)).toEqual(["pinned", "asking", "placed", "newest", "busy"]);
  },
);

it("opens a folder's own menu at the mouse on a right click, and leaves a held finger to the drag", async () => {
  await page.viewport(1280, 800);
  await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  listedSpaces.set("oak", entry);
  const container = mountSidebar([], {});
  const id = "s:host:oak";
  await act(async () => {
    useSidebarFolderStore.setState({
      treeFolders: {
        [id]: { id, name: space.name, parentId: null, createdAt: day(1).toISOString() },
      },
    });
  });
  const row = find(container, `folder-sidebar-folder-${id}`)!;
  const menuItem = (action: string) => find(document.body, `folder-sidebar-menu-${id}-${action}`);
  const { left, top } = row.getBoundingClientRect();
  const at = { clientX: left + 90, clientY: top + 10, bubbles: true, cancelable: true };

  await act(async () => {
    row.dispatchEvent(new PointerEvent("contextmenu", { ...at, pointerType: "touch" }));
  });
  expect(menuItem("rename")).toBeNull();

  const click = new PointerEvent("contextmenu", { ...at, pointerType: "mouse" });
  await act(async () => void row.dispatchEvent(click));
  await vi.waitFor(() => expect(menuItem("rename")).not.toBeNull());
  expect(click.defaultPrevented).toBe(true);
  // The Space's own actions stand in the folder's menu, for its row is the only one the Space has.
  expect(menuItem("archive")).not.toBeNull();

  // Beside the open menu a right click closes it, and does not count as one on the row again.
  const backdrop = document.querySelector(`[aria-label="${i18n.t("menu.backdrop")}"]`)!;
  await act(async () => {
    backdrop.dispatchEvent(new PointerEvent("contextmenu", { ...at, pointerType: "mouse" }));
  });
  await vi.waitFor(() => expect(menuItem("rename")).toBeNull());
});

it("keeps the most urgent thread first until the setting asks for newest first", async () => {
  const container = mountSidebar(orderedThreads, {});
  await setClock("recent");
  expect(drawnThreads(container)).toEqual(["pinned", "asking", "busy", "placed", "newest"]);
});

it("sorts By directory's threads by the same setting", () => {
  const container = mountSidebar(orderedThreads, { threadOrder: "newest" }, "directory");
  expect(drawnThreads(container)).toEqual(["placed", "newest", "busy", "asking", "pinned"]);
});

const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId: SERVER, workspaceId: space.id })!;

/** Asks for a thread of the Space, whose page is on screen, before its tab is there. */
function openThread(agentId: string): void {
  route.params = { serverId: SERVER, workspaceId: space.id };
  useWorkspaceLayoutStore.setState({
    pendingOpenByWorkspace: {
      [workspaceKey]: { workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" },
    },
  });
}

/** Opens the thread's tab, which is what brings its row into view. */
function openTab(agentId: string): void {
  useWorkspaceLayoutStore.getState().openTab({
    workspaceKey,
    target: { kind: "agent", agentId },
    intent: "reveal",
  });
}

function find(container: HTMLElement, testId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

const asking = thread("asking", 2, 10, { status: "error" });
const loose = thread("loose", 3, 3, { labels: { [THREAD_FOLDER_ID_LABEL]: "" } });

/** Moves a held mouse; the list reads the pointer event, and the drag itself the mouse event. */
async function moveMouse(clientX: number, clientY: number): Promise<void> {
  await act(async () => {
    const at = { clientX, clientY, bubbles: true };
    window.dispatchEvent(new PointerEvent("pointermove", at));
    document.dispatchEvent(new MouseEvent("mousemove", at));
  });
}

it("opens a closed folder above a dragged thread held over it, until the drag ends, and the thread stays under the pointer", async () => {
  useSidebarFolderStore.setState({ treeCollapsed: { kitchen: true } });
  const container = mountSidebar([asking, loose], {});
  // The folder stands above the thread, so what it shows when it opens pushes the thread down.
  await act(async () => {
    useSidebarFolderStore.setState({
      treeOrder: { root: ["folder:kitchen", "thread:host:loose"] },
    });
  });
  expect(drawnThreads(container)).toEqual(["loose"]);
  const row = find(container, "sidebar-workspace-thread-loose")!;
  const from = row.getBoundingClientRect();
  const folder = find(container, "folder-sidebar-folder-kitchen")!.getBoundingClientRect();
  const x = from.left + 30;
  await act(async () => {
    const at = { clientX: x, clientY: from.top + 8, button: 0, bubbles: true };
    row.dispatchEvent(new MouseEvent("mousedown", at));
  });
  await moveMouse(x, from.top + 18);
  const pointerY = folder.top + folder.height / 2;
  await moveMouse(x, pointerY);
  await vi.waitFor(() => expect(drawnThreads(container)).toEqual(["asking", "loose"]), {
    timeout: 3000,
  });
  // Let the list measure the rows it has just drawn, so the place below is where the row stays.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  const staysUnderPointer = () =>
    vi.waitFor(() => {
      const held = find(container, "sidebar-workspace-thread-loose")!;
      expect(held.contains(document.elementFromPoint(x, pointerY))).toBe(true);
    });
  await staysUnderPointer();
  // A notice that appears above the list moves the list, and not the held thread.
  const list = find(container, "folder-sidebar-list")!;
  const listTop = list.getBoundingClientRect().top;
  const notice = document.createElement("div");
  notice.style.cssText = "height:40px;flex-shrink:0";
  list.before(notice);
  expect(list.getBoundingClientRect().top).toBeGreaterThan(listTop);
  await staysUnderPointer();
  notice.remove();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true }));
  });
  await vi.waitFor(() => expect(drawnThreads(container)).toEqual(["loose"]));
  expect(useSidebarFolderStore.getState().treeCollapsed).toEqual({ kitchen: true });
});

it("keeps the place a keyboard drag was sent to when a notice appears above the list", async () => {
  const names = ["one", "two", "three", "four"];
  const container = mountSidebar(
    // The newest comes first, whichever date the list goes by.
    names.map((id, index) =>
      thread(id, 9 - index, 9 - index, { labels: { [THREAD_FOLDER_ID_LABEL]: "" } }),
    ),
    {},
  );
  expect(drawnThreads(container)).toEqual(names);
  await act(async () => {
    useSidebarSyncStatus.setState({
      status: "synced",
      hostSnapshotApplied: true,
      threadFoldersSupported: true,
      threadSpotSupport: "supported",
    });
  });
  const press = (target: EventTarget, code: string) =>
    act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  await press(find(container, "sidebar-workspace-thread-one")!.closest("[data-row-key]")!, "Space");
  await press(document, "ArrowDown");
  await press(document, "ArrowDown");
  const notice = document.createElement("div");
  notice.style.cssText = "height:70px;flex-shrink:0";
  await act(async () => {
    find(container, "folder-sidebar-list")!.before(notice);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  await press(document, "Enter");
  await vi.waitFor(() => expect(drawnThreads(container)).toEqual(["two", "three", "one", "four"]));
  notice.remove();
});

it("leaves a closed folder closed when the list scrolls it away from a still pointer", async () => {
  useSidebarFolderStore.setState({ treeCollapsed: { kitchen: true } });
  const others = Array.from({ length: 60 }, (_, index) =>
    thread(`other-${index}`, 3, 3, { labels: { [THREAD_FOLDER_ID_LABEL]: "" } }),
  );
  const container = mountSidebar([asking, ...others], {});
  const key = (agent: Agent) => `thread:host:${agent.id}`;
  await act(async () => {
    useSidebarFolderStore.setState({
      treeOrder: {
        root: [...others.slice(0, 30).map(key), "folder:kitchen", ...others.slice(30).map(key)],
      },
    });
  });
  const folder = find(container, "folder-sidebar-folder-kitchen")!;
  const scroller = find(container, "folder-sidebar-scroll")!;
  // The middle of the list, where the drag does not scroll it by itself.
  folder.scrollIntoView({ block: "center" });
  const { left, top, height } = folder.getBoundingClientRect();
  const row = document
    .elementFromPoint(left + 60, top + height * 2.5)!
    .closest('[data-testid^="sidebar-workspace-thread-"]')!;
  const from = row.getBoundingClientRect();
  await act(async () => {
    const at = { clientX: left + 30, clientY: from.top + 8, button: 0, bubbles: true };
    row.dispatchEvent(new MouseEvent("mousedown", at));
  });
  await moveMouse(left + 30, from.top + 18);
  await moveMouse(left + 30, top + height / 2);
  await vi.waitFor(() => expect(find(container, "draggable-tree-into")).not.toBeNull());
  const before = scroller.scrollTop;
  scroller.scrollTop = before + height * 3;
  expect(scroller.scrollTop).toBeGreaterThan(before);
  // Longer than a folder waits before it opens.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 900));
  });
  expect(drawnThreads(container)).not.toContain("asking");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true }));
  });
});

/** The browser tests' stand-in for Unistyles has one theme object and no way to update it. */
function dockLook(): void {
  const theme = UnistylesRuntime.getTheme();
  const { chrome } = theme;
  Object.assign(theme, { chrome: "docked" });
  onTestFinished(() => {
    Object.assign(theme, { chrome });
  });
}

it("closes a docked thread's hover card when its menu opens or it is dragged", async () => {
  dockLook();
  // Beside the row there is room for the card only in a wide window.
  await page.viewport(1280, 800);
  await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  const container = mountSidebar([asking, loose], { sidebarRows: "mark" });
  const line = find(container, "sidebar-workspace-thread-loose")!;
  const card = () => find(document.body, "workspace-hover-card");
  async function openCard(): Promise<void> {
    await userEvent.hover(find(container, "folder-sidebar-folder-kitchen")!);
    await userEvent.hover(line);
    await vi.waitFor(() => expect(card()).not.toBeNull());
  }

  await openCard();
  const { left, top } = line.getBoundingClientRect();
  await act(async () => {
    const at = { clientX: left + 30, clientY: top + 8, button: 0, bubbles: true };
    line.dispatchEvent(new MouseEvent("mousedown", at));
  });
  await moveMouse(left + 30, top + 20);
  await vi.waitFor(() => expect(card()).toBeNull());
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true }));
  });

  await openCard();
  await act(async () => {
    line.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(card()).toBeNull());
  // The same button all along: a new one would lose the drag and the menu's way back to it.
  expect(find(container, "sidebar-workspace-thread-loose")).toBe(line);
});

it.each<SidebarViewMode>(["folders", "directory"])(
  "draws threads as marks on a tree line and lights the open one: %s",
  (viewMode) => {
    openThread("newest");
    const container = mountSidebar(
      [asking, thread("newest", 8, 9)],
      { sidebarRows: "mark" },
      viewMode,
    );
    const line = find(container, "sidebar-workspace-thread-asking")!;
    expect(line.textContent).not.toContain("Failed");
    expect(line.getAttribute("aria-label")).toContain("Failed");
    expect(find(container, "sidebar-guide-asking")).not.toBeNull();
    expect(find(container, "sidebar-selected-guide-newest")).not.toBeNull();
  },
);

it("draws no tree line for a thread at the top level", () => {
  const container = mountSidebar([asking, loose], { sidebarRows: "mark" });
  expect(find(container, "sidebar-workspace-thread-loose")).not.toBeNull();
  expect(find(container, "sidebar-guide-loose")).toBeNull();
  expect(find(container, "sidebar-guide-asking")).not.toBeNull();
});

it("keeps the state word and draws no tree line when the setting asks for words", () => {
  openThread("asking");
  const container = mountSidebar([asking], { sidebarRows: "word" });
  const line = find(container, "sidebar-workspace-thread-asking")!;
  expect(line.textContent).toContain("Failed");
  expect(container.querySelector('[data-testid*="-guide-"]')).toBeNull();
});

it("shows a thread opened from elsewhere, leaves Focus for it, and folds its folder again afterwards", async () => {
  const inRoof = { labels: { [THREAD_FOLDER_ID_LABEL]: "roof" } };
  const kitchen = Array.from({ length: 40 }, (_, index) =>
    thread(`k${String.fromCharCode(97 + (index % 26)).repeat(1 + Math.floor(index / 26))}`, 1, 1),
  );
  route.params = { serverId: SERVER, workspaceId: space.id };
  openTab("shingles");
  const container = mountSidebar([...kitchen, thread("shingles", 2, 2, inRoof)], {});
  await act(async () => {
    const { treeFolders } = useSidebarFolderStore.getState();
    useSidebarFolderStore.setState({
      treeFolders: {
        ...treeFolders,
        roof: { id: "roof", name: "Roof", parentId: null, createdAt: day(2).toISOString() },
      },
      treeCollapsed: { roof: true },
    });
    const target = { kind: "folder", folderId: "kitchen" } as const;
    useSidebarFocusStore.getState().setFocus({ target, ancestors: [] });
  });
  const row = (id: string) => find(container, `sidebar-workspace-thread-${id}`);
  function inView(id: string): boolean {
    const view = find(container, "folder-sidebar-scroll")!.getBoundingClientRect();
    const box = row(id)?.getBoundingClientRect();
    return box !== undefined && box.top >= view.top && box.bottom <= view.bottom;
  }
  const askedIn = (agentId: string) =>
    act(async () => {
      openConversationTarget(
        { serverId: SERVER, agentId, kind: "question", id: "colour", seq: 1, epoch: null },
        () => openTab(agentId),
      );
    });
  const roof = () => find(container, "folder-sidebar-folder-roof")!;

  // The thread open at start leaves Focus alone; asked for by name it does not.
  await act(async () =>
    useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true }),
  );
  await expect.poll(() => useThreadReveal.getState().shown?.key).toBe("thread:host:shingles");
  expect(useSidebarFocusStore.getState().focus).not.toBeNull();
  await askedIn("shingles");
  await expect.poll(() => inView("shingles")).toBe(true);
  expect(useSidebarFocusStore.getState().focus).toBeNull();
  expect(useSidebarFolderStore.getState().treeCollapsed).toEqual({ roof: true });
  expect(useOpenFolder.getState().unfolded).toBe("roof");

  // Folded by hand it stays folded, until the question is opened again.
  await act(async () => roof().click());
  expect(row("shingles")).toBeNull();
  expect(useFoldedFolderAround.getState().folderId).toBe("roof");
  expect(useOpenFolder.getState().unfolded).toBeNull();
  await askedIn("shingles");
  await expect.poll(() => inView("shingles")).toBe(true);

  await act(async () => openTab("ka"));
  await expect.poll(() => inView("ka")).toBe(true);
  expect(row("shingles")).toBeNull();
});

it("leaves Focus for a thread opened after the start, first of all or by its Space's name", async () => {
  useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true });
  route.params = { serverId: SERVER, workspaceId: space.id };
  mountSidebar([asking, loose], {});
  const focus = () => useSidebarFocusStore.getState().focus;
  const focusKitchen = () =>
    act(async () => {
      const target = { kind: "folder", folderId: "kitchen" } as const;
      useSidebarFocusStore.getState().setFocus({ target, ancestors: [] });
    });

  await focusKitchen();
  await act(async () => openTab("loose"));
  expect(focus()).toBeNull();

  await focusKitchen();
  await act(async () => openTab("asking"));
  expect(focus()).not.toBeNull();
  await act(async () => {
    const row = { key: "folder:kitchen", top: null };
    const tapped = { leaving: true, isBelow: () => false, row };
    useThreadReveal.setState((state) => enterSpaceByName(state, tapped));
    openTab("loose");
  });
  expect(focus()).toBeNull();
});

it.each([
  { opened: ["loose"], keeps: true },
  { opened: ["asking", "loose"], keeps: false },
])("before the sidebar is first drawn, opening $opened keeps Focus: $keeps", async (start) => {
  function AppFrame() {
    useNoteOpenAtStart();
    return null;
  }
  useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true });
  route.params = { serverId: SERVER, workspaceId: space.id };
  const [restored, ...later] = start.opened;
  openTab(restored!);
  mount(<AppFrame />);
  const atStart = () => useThreadReveal.getState().openAtStart;
  await expect.poll(atStart).toBe(`thread:host:${restored}`);
  await act(async () => later.forEach(openTab));
  const target = { kind: "folder", folderId: "kitchen" } as const;
  useSidebarFocusStore.getState().setFocus({ target, ancestors: [] });
  mountSidebar([asking, loose], {});
  await expect.poll(() => useThreadReveal.getState().shown?.key).toBe("thread:host:loose");
  expect(useSidebarFocusStore.getState().focus !== null).toBe(start.keeps);
});

it("shows an opened thread behind the finished lines above it, and leaves what is folded since", async () => {
  // Three finished threads of one starter stand behind one line, and a thread is finished only
  // when those under it are: tile is behind asking's line and behind wall's.
  const under = (parentAgentId: string, ...ids: string[]) =>
    ids.map((id) => thread(id, 1, 1, { parentAgentId }));
  useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true });
  route.params = { serverId: SERVER, workspaceId: space.id };
  const container = mountSidebar(
    [
      asking,
      thread("newest", 8, 9),
      ...under("asking", "wall", "floor", "sink"),
      ...under("wall", "tile", "grout", "paint"),
    ],
    { sidebarRows: "mark" },
  );
  const row = (id: string) => find(container, `sidebar-workspace-thread-${id}`);
  expect(row("tile")).toBeNull();
  await act(async () => openTab("tile"));
  expect(row("tile")).not.toBeNull();

  const fold = find(container, "folder-thread-count-toggle-asking")!;
  await act(async () => fold.click());
  expect(row("wall")).toBeNull();
  await act(async () => openTab("newest"));
  expect(find(container, "sidebar-selected-guide-newest")).not.toBeNull();
  await act(async () => openTab("tile"));
  expect(useThreadReveal.getState().shown?.key).toBe("thread:host:tile");
  expect(row("wall")).toBeNull();
});

it("opens a docked Space by its name and folds the others on this device alone, while the arrow only folds", async () => {
  dockLook();
  const elm = { ...space, id: "elm", name: "Elm St Bath" };
  listedSpaces
    .set("oak", entry)
    .set("elm", createSidebarWorkspaceEntry({ serverId: SERVER, workspace: elm }));
  // Another Space is open. Neither has a thread, so only the open Space holds its Project open.
  route.params = { serverId: SERVER, workspaceId: "elm" };
  const container = mountSidebar([], {});
  const folder = (id: string, name: string, parentId: string | null) => ({
    id,
    name,
    parentId,
    createdAt: day(1).toISOString(),
  });
  await act(async () => {
    useSidebarFolderStore.setState({
      treeFolders: {
        homes: folder("homes", "Redwood Homes", null),
        "s:host:oak": folder("s:host:oak", "Oak St Kitchen", "homes"),
        "s:host:elm": folder("s:host:elm", "Elm St Bath", "homes"),
        quotes: folder("quotes", "Quotes", "s:host:oak"),
        // Only a Space with something to fold has an arrow.
        tiles: folder("tiles", "Tiles", "s:host:elm"),
      },
      treeCollapsed: { homes: true, "s:host:oak": true },
    });
  });
  const press = (part: "folder" | "arrow", id: string) =>
    act(async () => find(container, `folder-sidebar-${part}-${id}`)!.click());
  const isOpen = (id: string) =>
    find(container, `folder-sidebar-arrow-${id}`)!.getAttribute("aria-expanded") === "true";
  const open = () => ["s:host:oak", "s:host:elm"].filter(isOpen);
  expect(open()).toEqual(["s:host:elm"]);

  // The second press finds the Space open already, and keeps it so.
  for (let presses = 0; presses < 2; presses += 1) {
    await press("folder", "s:host:oak");
    expect(open()).toEqual(["s:host:oak"]);
    expect(getLastWorkspaceSelection()).toEqual({ serverId: SERVER, workspaceId: "oak" });
  }
  expect(find(container, "folder-sidebar-folder-quotes")).not.toBeNull();
  expect(useSidebarFolderStore.getState().treeCollapsed).toEqual({
    homes: true,
    "s:host:oak": true,
  });

  await press("arrow", "s:host:elm");
  expect(open()).toEqual(["s:host:oak", "s:host:elm"]);
  expect(getLastWorkspaceSelection()).toEqual({ serverId: SERVER, workspaceId: "oak" });
  expect(find(container, "folder-sidebar-arrow-s:host:elm")!.closest("button button")).toBeNull();

  // The Project folds by hand around the open Space.
  await press("folder", "homes");
  expect(find(container, "folder-sidebar-folder-s:host:oak")).toBeNull();

  // Expand all and Collapse all count over the folds made here and the folders held open.
  const setAll = (collapsed: boolean) =>
    act(async () => useFolderCollapseAllState.getState().setAllCollapsed!(collapsed));
  await press("folder", "homes");
  await press("folder", "s:host:elm");
  await setAll(false);
  expect(open()).toEqual(["s:host:oak", "s:host:elm"]);
  await setAll(true);
  expect(find(container, "folder-sidebar-folder-s:host:elm")).toBeNull();
});

it("leaves Pinned in view when a pin is pressed, and scrolls to the thread's row once it is not", async () => {
  useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true });
  const kitchen = Array.from({ length: 40 }, (_, index) =>
    thread(`k${String.fromCharCode(97 + (index % 26)).repeat(1 + Math.floor(index / 26))}`, 3, 3),
  );
  // Older than the others, so the folder's last row.
  const last = thread("tiles", 1, 1);
  const pinned = thread("shingles", 2, 2, {
    labels: { [THREAD_FOLDER_ID_LABEL]: "roof", [THREAD_PINNED_AT_LABEL]: day(5).toISOString() },
  });
  route.params = { serverId: SERVER, workspaceId: space.id };
  const container = mountSidebar([...kitchen, last, pinned], {}, "folders", <GlobalPinnedCard />);
  await act(async () => {
    const { treeFolders, treeOrder } = useSidebarFolderStore.getState();
    const roof = { id: "roof", name: "Roof", parentId: null, createdAt: day(2).toISOString() };
    useSidebarFolderStore.setState({
      treeFolders: { ...treeFolders, roof },
      treeOrder: { ...treeOrder, root: ["folder:kitchen", "folder:roof"] },
      treeCollapsed: { roof: true },
    });
  });
  const scroller = find(container, "folder-sidebar-scroll")!;
  const pin = () =>
    find(find(container, "global-pinned-list")!, "sidebar-workspace-thread-shingles");
  const row = (id: string) =>
    scroller.querySelector(`[data-row-key] [data-testid="sidebar-workspace-thread-${id}"]`);
  function inView(element: Element | null): boolean {
    const view = scroller.getBoundingClientRect();
    const box = element?.getBoundingClientRect();
    return box !== undefined && box.top >= view.top && box.bottom <= view.bottom;
  }
  /** Opens the thread, as a press on any of its rows does, and lets the scroll end. */
  async function open(agentId: string): Promise<void> {
    await act(async () => {
      useWorkspaceLayoutStore.getState().openTab({
        workspaceKey,
        target: { kind: "agent", agentId },
        intent: "reveal",
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
  }

  expect(inView(pin())).toBe(true);
  await open("shingles");
  expect(row("shingles")).not.toBeNull();
  expect(inView(row("shingles"))).toBe(false);
  expect(inView(pin())).toBe(true);

  await open("tiles");
  expect(inView(row("tiles"))).toBe(true);
  expect(inView(pin())).toBe(false);
  await open("shingles");
  expect(inView(row("shingles"))).toBe(true);
});

interface DrawerRow {
  key: string;
  testID: string;
}
const DRAWER_TOP = <View style={{ height: 500 }} />;
const DRAWER_ROW = { height: 60 };
const DRAWER_SCROLLER = { flex: 1, overflowY: "auto" } as const;
const DRAWER_OPEN = { display: "flex", width: "100%", height: "100%" };
const DRAWER_CLOSED = { ...DRAWER_OPEN, display: "none" };
const ignoreScrollRef = () => undefined;
const drawerRowKey = (row: DrawerRow) => row.key;
const renderDrawerRow = ({ item }: { item: DrawerRow }) => (
  <View style={DRAWER_ROW} testID={item.testID} />
);

function DrawerList({ rows, plainRows }: { rows: DrawerRow[]; plainRows: boolean }) {
  const showOpenThread = useShowOpenThread({ rows, plainRows, setScrollRef: ignoreScrollRef });
  if (!plainRows) {
    return (
      <FlatList
        {...showOpenThread}
        data={rows}
        renderItem={renderDrawerRow}
        keyExtractor={drawerRowKey}
        ListHeaderComponent={DRAWER_TOP}
      />
    );
  }
  return (
    <div data-testid={FOLDER_LIST_SCROLL_ID} style={DRAWER_SCROLLER}>
      {DRAWER_TOP}
      {rows.map((item) => (
        <div key={item.key} data-row-key={item.key}>
          {renderDrawerRow({ item })}
        </div>
      ))}
    </div>
  );
}

it.each([
  { list: "the web's plain rows", plainRows: true },
  { list: "the virtual list", plainRows: false },
])(
  "scrolls $list to the open thread, in a drawer that opens and after a folder above closed",
  async ({ plainRows }) => {
    const row = (name: string): DrawerRow => ({
      key: `thread:${SERVER}:${name}`,
      testID: `sidebar-workspace-thread-${name}`,
    });
    const after = Array.from({ length: 30 }, (_, index) => row(`after-${index}`));
    // Reduced motion shows the drawer and calls it open in one step, before the list has a size.
    const drawer = (open: boolean, rows: DrawerRow[]) => (
      <RetainedPanelActivity active={open}>
        <div style={open ? DRAWER_OPEN : DRAWER_CLOSED}>
          <DrawerList rows={rows} plainRows={plainRows} />
        </div>
      </RetainedPanelActivity>
    );
    const container = mount(drawer(true, after));
    const { root } = mounted.at(-1)!;
    /** Draws the drawer first and waits after it: inside `act` nothing is drawn until the wait ends. */
    async function show(open: boolean, rows: DrawerRow[], asked?: DrawerRow): Promise<void> {
      await act(async () => {
        root.render(drawer(open, rows));
        if (asked === undefined) return;
        useThreadReveal.setState((state) =>
          revealThread(state, { key: asked.key, requestId: null, folders: [], top: null }),
        );
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    function expectInView({ testID }: DrawerRow): void {
      const view = container.getBoundingClientRect();
      const box = find(container, testID)!.getBoundingClientRect();
      expect(box.height).toBe(60);
      expect(box.top).toBeGreaterThanOrEqual(view.top);
      expect(box.bottom).toBeLessThanOrEqual(view.bottom);
    }

    await show(true, after);
    await show(false, after);
    // The thread's folder opens while the drawer is closed: its rows stand above the others.
    const opened = Array.from({ length: 8 }, (_, index) => row(`before-${index}`));
    const target = row("opened");
    await show(false, [...opened, target, ...after], target);
    await show(true, [...opened, target, ...after]);
    expectInView(target);

    // Another thread opens and that folder closes again: the drawn rows only move up. It is far down,
    // as the list's guess leaves out what is above the rows and would show a near one by luck.
    const far = after[20]!;
    await show(true, after, far);
    expectInView(far);
  },
);

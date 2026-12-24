// The folder sidebar under the layout settings, drawn from seeded stores with no daemon.
import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { DEFAULT_CLIENT_SETTINGS, type AppSettings } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { createSidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { THREAD_PINNED_AT_LABEL } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarThreadOrderStore } from "@/stores/sidebar-thread-order-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import type { SidebarViewMode } from "@/folders-view/directories/view-mode";
import { FolderSidebarProvider } from "../state/folder-sidebar-provider";
import { FolderSidebarSwitch } from "./folder-sidebar-mount";

const SERVER = "host";
const { route } = vi.hoisted(() => ({ route: { params: {} as Record<string, string> } }));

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

// The sidebar's model comes from the whole sidebar; the list reads its unfiltered Projects and Spaces.
vi.mock("@/components/sidebar/sidebar-model", () => {
  const model = { allProjects: [], projects: [], allWorkspaceEntriesByKey: new Map() };
  return { useSidebarModel: () => model };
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
const workspaceEntries = new Map([[entry.workspaceKey, entry]]);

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
        <PortalProvider>
          <ToastProvider>
            <FolderSidebarProvider active workspaceEntries={workspaceEntries}>
              <FolderSidebarSwitch
                structure="folders"
                groupMode="project"
                workspaceEntries={workspaceEntries}
                projects={[]}
                listTopComponent={null}
              >
                {null}
              </FolderSidebarSwitch>
            </FolderSidebarProvider>
          </ToastProvider>
        </PortalProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  );
}

function drawnThreads(container: HTMLDivElement): string[] {
  return [...container.querySelectorAll('[role="button"][data-testid]')].flatMap((element) => {
    const id = /^sidebar-workspace-thread-([a-z]+)$/.exec(element.getAttribute("data-testid")!);
    return id ? [id[1]!] : [];
  });
}

const storedFolders = useSidebarFolderStore.getState();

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
  useWorkspaceLayoutStore.setState({ pendingOpenByWorkspace: {} });
  useSessionStore.getState().clearSession(SERVER);
  useSidebarFolderStore.setState(storedFolders, true);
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
  expect(drawnThreads(container)).toEqual(["pinned", "newest", "busy", "placed", "asking"]);
  await setClock("recent");
  expect(drawnThreads(container)).toEqual(["pinned", "busy", "asking", "placed", "newest"]);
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
    expect(drawnThreads(container)).toEqual(["pinned", "placed", "newest", "busy", "asking"]);
  },
);

it("keeps the most urgent thread first until the setting asks for newest first", async () => {
  const container = mountSidebar(orderedThreads, {});
  await setClock("recent");
  expect(drawnThreads(container)).toEqual(["pinned", "asking", "busy", "placed", "newest"]);
});

it("sorts By directory's threads by the same setting", () => {
  const container = mountSidebar(orderedThreads, { threadOrder: "newest" }, "directory");
  expect(drawnThreads(container)).toEqual(["placed", "newest", "busy", "asking", "pinned"]);
});

/** Puts a thread of the Space on screen, as opening it does. */
function openThread(agentId: string): void {
  route.params = { serverId: SERVER, workspaceId: space.id };
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: SERVER,
    workspaceId: space.id,
  })!;
  useWorkspaceLayoutStore.setState({
    pendingOpenByWorkspace: {
      [workspaceKey]: { workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" },
    },
  });
}

function find(container: HTMLElement, testId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

const asking = thread("asking", 2, 10, { status: "error" });
const loose = thread("loose", 3, 3, { labels: { [THREAD_FOLDER_ID_LABEL]: "" } });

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

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/contexts/toast-context";
import { FolderSidebarList } from "@/folders-view/list/folder-sidebar-list";
import { FolderSidebarProvider } from "@/folders-view/state/folder-sidebar-provider";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { createSidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";

const HOST_SERVER = "host-1";
const DEV_SERVER = "dev-1";
const DAY = new Date("2026-12-20T12:00:00.000Z");

const modelState = vi.hoisted(() => ({
  hasPendingHostLoad: false,
  allProjects: [] as never[],
  resolvedProjectFilters: [],
  allWorkspaceEntriesByKey: new Map(),
}));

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

vi.mock("@/components/sidebar/sidebar-model", () => ({
  useSidebarModel: () => modelState,
  useOptionalSidebarModel: () => modelState,
}));

vi.mock("@/runtime/host-runtime", () => {
  const hosts = [
    { serverId: "host-1", label: "Host", connections: [] },
    { serverId: "dev-1", label: "Dev", connections: [] },
  ];
  const store = {
    getHosts: () => hosts,
    getRetiredServerIds: () => [],
    subscribe: () => () => undefined,
    subscribeAll: () => () => undefined,
    subscribeHostList: () => () => undefined,
    getSnapshot: () => ({ connectionStatus: "online" }),
  };
  return {
    getHostRuntimeStore: () => store,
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
    useHosts: () => hosts,
  };
});

function makeSpace(id: string, name: string, dir: string): WorkspaceDescriptor {
  return {
    id,
    projectId: `project-${id}`,
    projectDisplayName: name,
    projectRootPath: dir,
    workspaceDirectory: dir,
    workspaceKind: "directory",
    projectKind: "directory",
    name,
    createdAt: DAY,
    lastUserMessageAt: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function makeAgent(
  serverId: string,
  workspaceId: string,
  id: string,
  title: string,
  parentAgentId: string | null = null,
): Agent {
  return {
    serverId,
    id,
    workspaceId,
    parentAgentId,
    provider: "claude",
    status: "closed",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: DAY,
    updatedAt: DAY,
    lastUserMessageAt: null,
    lastActivityAt: DAY,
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
    title,
    cwd: "/work",
    model: null,
    labels: {},
  };
}

let mount: HTMLDivElement | undefined;
let root: Root | undefined;
const initialSessions = useSessionStore.getState().sessions;

afterEach(async () => {
  await act(async () => root?.unmount());
  mount?.remove();
  useSessionStore.setState({ sessions: initialSessions });
  useSidebarFolderStore.setState(EMPTY_SIDEBAR_FOLDER_STATE);
  useFolderThreadFoldStore.setState({ opened: {}, finishedShown: {} });
  modelState.hasPendingHostLoad = false;
  vi.clearAllMocks();
});

test("hides unhydrated orphaned subagents and shows no loading bars beside the rows of a loaded host", async () => {
  await page.viewport(1280, 800);
  const hostSpace = makeSpace("ws-host", "Vorteo", "/work/vorteo");
  const devSpace = makeSpace("ws-dev", "Mira", "/work/mira");
  const hostEntry = createSidebarWorkspaceEntry({ serverId: HOST_SERVER, workspace: hostSpace });
  const devEntry = createSidebarWorkspaceEntry({ serverId: DEV_SERVER, workspace: devSpace });
  const workspaceEntries = new Map([
    [hostEntry.workspaceKey, hostEntry],
    [devEntry.workspaceKey, devEntry],
  ]);

  const sampleChild = makeAgent(
    HOST_SERVER,
    hostSpace.id,
    "sample-1",
    "Threads Card Sample One",
    "builds-parent",
  );
  const buildsParent = makeAgent(HOST_SERVER, hostSpace.id, "builds-parent", "Vorteo :: Builds");
  const devThread = makeAgent(DEV_SERVER, devSpace.id, "dev-thread-1", "Mira prototype");

  const store = useSessionStore.getState();
  store.initializeSession(HOST_SERVER, null);
  store.setWorkspaces(HOST_SERVER, new Map([[hostSpace.id, hostSpace]]));
  // Partial / unhydrated Host agent map containing only a subagent without its parent.
  store.setAgents(HOST_SERVER, new Map([[sampleChild.id, sampleChild]]));
  store.setHasHydratedWorkspaces(HOST_SERVER, true);
  store.setHasHydratedAgents(HOST_SERVER, false);

  store.initializeSession(DEV_SERVER, null);
  store.setWorkspaces(DEV_SERVER, new Map([[devSpace.id, devSpace]]));
  store.setAgents(DEV_SERVER, new Map([[devThread.id, devThread]]));
  store.setHasHydratedWorkspaces(DEV_SERVER, true);
  store.setHasHydratedAgents(DEV_SERVER, true);

  modelState.hasPendingHostLoad = true;
  mount = document.createElement("div");
  mount.style.cssText = "width:320px;height:640px;display:flex";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;

  const renderList = () => (
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <ToastProvider>
          <FolderSidebarProvider active workspaceEntries={workspaceEntries}>
            <FolderSidebarList
              workspaceEntries={workspaceEntries}
              projects={[]}
              projectNames={new Map()}
            />
          </FolderSidebarProvider>
        </ToastProvider>
      </PortalProvider>
    </QueryClientProvider>
  );

  await act(async () => componentRoot.render(renderList()));

  // While Host is unhydrated: orphaned subagent must NOT leak, and Dev's rows stand without bars.
  await expect.element(page.getByText("Mira prototype")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-agent-list-skeleton")).not.toBeInTheDocument();
  await expect.element(page.getByText("Threads Card Sample One")).not.toBeInTheDocument();

  // Once Host finishes hydrating with the parent present: parent shows, and subagent stays hidden.
  await act(async () => {
    const nextStore = useSessionStore.getState();
    nextStore.setAgents(
      HOST_SERVER,
      new Map([
        [buildsParent.id, buildsParent],
        [sampleChild.id, sampleChild],
      ]),
    );
    nextStore.setHasHydratedAgents(HOST_SERVER, true);
    modelState.hasPendingHostLoad = false;
    componentRoot.render(renderList());
  });

  await expect.element(page.getByText("Vorteo :: Builds")).toBeVisible();
  await expect.element(page.getByText("Threads Card Sample One")).not.toBeInTheDocument();
});

test("an empty list shows loading bars while a host loads", async () => {
  await page.viewport(1280, 800);
  modelState.hasPendingHostLoad = true;
  mount = document.createElement("div");
  mount.style.cssText = "width:320px;height:640px;display:flex";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;
  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <FolderSidebarProvider active workspaceEntries={new Map()}>
            <FolderSidebarList
              workspaceEntries={new Map()}
              projects={[]}
              projectNames={new Map()}
            />
          </FolderSidebarProvider>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );

  await expect.element(page.getByTestId("sidebar-agent-list-skeleton")).toBeVisible();
});

test("a thread holds the threads it started, folded until opened, and can be focused as a folder can", async () => {
  await page.viewport(1280, 800);
  const leadSpace = makeSpace("ws-lead", "Vorteo", "/work/vorteo");
  const childSpace = makeSpace("ws-child", "Vorteo", "/work/vorteo-child");
  const leadEntry = createSidebarWorkspaceEntry({ serverId: HOST_SERVER, workspace: leadSpace });
  const childEntry = createSidebarWorkspaceEntry({ serverId: HOST_SERVER, workspace: childSpace });
  const workspaceEntries = new Map([
    [leadEntry.workspaceKey, leadEntry],
    [childEntry.workspaceKey, childEntry],
  ]);
  const lead = makeAgent(HOST_SERVER, leadSpace.id, "lead", "Plan the release");
  // A thread started from another workspace keeps a row of its own, drawn under its starter.
  // Both are at work: a done one goes behind its starter's Done line.
  const child: Agent = {
    ...makeAgent(HOST_SERVER, childSpace.id, "child", "Design the relay", "lead"),
    turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
  };
  const other = makeAgent(HOST_SERVER, leadSpace.id, "other", "Unrelated work");
  const sameSpace: Agent = {
    ...makeAgent(HOST_SERVER, leadSpace.id, "same-space", "Check the build", "lead"),
    turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
  };

  const store = useSessionStore.getState();
  store.initializeSession(HOST_SERVER, null);
  store.setWorkspaces(
    HOST_SERVER,
    new Map([
      [leadSpace.id, leadSpace],
      [childSpace.id, childSpace],
    ]),
  );
  store.setAgents(
    HOST_SERVER,
    new Map([
      [lead.id, lead],
      [child.id, child],
      [other.id, other],
      [sameSpace.id, sameSpace],
    ]),
  );
  store.setHasHydratedWorkspaces(HOST_SERVER, true);
  store.setHasHydratedAgents(HOST_SERVER, true);

  mount = document.createElement("div");
  mount.style.cssText = "width:320px;height:640px;display:flex";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;
  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <ToastProvider>
            <FolderSidebarProvider active workspaceEntries={workspaceEntries}>
              <FolderSidebarList
                workspaceEntries={workspaceEntries}
                projects={[]}
                projectNames={new Map()}
              />
            </FolderSidebarProvider>
          </ToastProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );

  // A thread starts folded over the threads it started, in its own Space or another.
  await expect.element(page.getByText("Unrelated work")).toBeVisible();
  await expect.element(page.getByText("Design the relay")).not.toBeInTheDocument();
  await expect.element(page.getByText("Check the build")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Show the threads it started", exact: true }).click();
  await expect.element(page.getByText("Design the relay")).toBeVisible();
  await expect.element(page.getByText("Check the build")).toBeVisible();

  await page.getByRole("button", { name: "Hide the threads it started", exact: true }).click();
  await expect.element(page.getByText("Design the relay")).not.toBeInTheDocument();

  // Focused, the list holds only the thread and what is under it.
  await act(async () => {
    (page.getByTestId("folder-thread-focus-lead").element() as HTMLElement).click();
  });
  await expect.element(page.getByText("Unrelated work")).not.toBeInTheDocument();
  await expect.element(page.getByText("Design the relay")).toBeVisible();
});

test("paints warm cached directory snapshot rows immediately without loading bars while host reconnects", async () => {
  await page.viewport(1280, 800);
  const hostSpace = makeSpace("ws-cached", "Vorteo", "/work/vorteo");
  const hostEntry = createSidebarWorkspaceEntry({ serverId: HOST_SERVER, workspace: hostSpace });
  const workspaceEntries = new Map([[hostEntry.workspaceKey, hostEntry]]);
  const cachedParent = makeAgent(HOST_SERVER, hostSpace.id, "cached-parent", "Mobile Resume Lead");
  const cachedChild = makeAgent(
    HOST_SERVER,
    hostSpace.id,
    "cached-child",
    "Hidden Subagent",
    "cached-parent",
  );

  const store = useSessionStore.getState();
  store.initializeSession(HOST_SERVER, null);
  store.setWorkspaces(HOST_SERVER, new Map([[hostSpace.id, hostSpace]]));
  store.setAgents(
    HOST_SERVER,
    new Map([
      [cachedParent.id, cachedParent],
      [cachedChild.id, cachedChild],
    ]),
  );
  // Warm ReplicaCache directory snapshot restored, live hydration still pending.
  store.setHasWorkspaceDirectorySnapshot(HOST_SERVER, true);
  store.setHasAgentDirectorySnapshot(HOST_SERVER, true);
  store.setHasHydratedWorkspaces(HOST_SERVER, false);
  store.setHasHydratedAgents(HOST_SERVER, false);

  modelState.hasPendingHostLoad = true;
  mount = document.createElement("div");
  mount.style.cssText = "width:320px;height:640px;display:flex";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;

  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <ToastProvider>
            <FolderSidebarProvider active workspaceEntries={workspaceEntries}>
              <FolderSidebarList
                workspaceEntries={workspaceEntries}
                projects={[]}
                projectNames={new Map()}
              />
            </FolderSidebarProvider>
          </ToastProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );

  await expect.element(page.getByText("Mobile Resume Lead")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-agent-list-skeleton")).not.toBeInTheDocument();
  await expect.element(page.getByText("Hidden Subagent")).not.toBeInTheDocument();
});

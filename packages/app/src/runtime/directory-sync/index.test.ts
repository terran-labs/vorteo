import { DatabaseSync } from "node:sqlite";
import { ReplicaCache } from "@/runtime/replica-cache";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type SqliteValue,
} from "@/runtime/replica-cache/row-store-sqlite";
import { deriveSidebarLoadingState } from "@/hooks/sidebar-workspaces-view-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DaemonClient,
  WorkspaceLabelListPayload,
} from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
} from "@/stores/session-store";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import { deriveProjectPlacementFromCwd } from "@/utils/project-placement";
import { selectWorkspaceDirectoryServerIds } from "@/stores/session-store-hooks/selectors";
import { useWorkspaceLabels } from "@/workspace-labels";
import type { DirectoryCheckpoint, DirectoryReplicaMutation } from "@/runtime/replica-cache";
import {
  DirectoryRefreshSupersededError,
  DirectorySync,
  type DirectoryCheckpointStorage,
} from "./index";

import { subscriptionFixture } from "../subscription-fixture";

type WorkspaceFetchResult = Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>;
type ProjectListResult = Awaited<ReturnType<DaemonClient["listProjects"]>>;
type AgentFetchResult = Awaited<ReturnType<DaemonClient["fetchAgents"]>>;
type WorkspaceScriptsResult = Awaited<ReturnType<DaemonClient["listWorkspaceScripts"]>>;

class FakeDirectoryClient {
  supportsBackgroundWorkspaces(): boolean {
    return false;
  }

  supportsWorkspaceLabels = false;
  listWorkspaceLabelsCalls = 0;
  fetchAgentsCalls = 0;
  observeAgentsCalls = 0;
  lastAgentOptions: unknown;
  fetchWorkspacesCalls = 0;
  observeWorkspacesCalls = 0;
  lastWorkspaceOptions: unknown;
  listProjectsCalls = 0;
  lastProjectOptions: unknown;
  projectResult: ProjectListResult | null = null;
  readonly listSnapshots: Promise<unknown>[] = [];
  private pendingAgentFetch: Promise<AgentFetchResult> | null = null;
  private pendingWorkspaceFetch: Promise<WorkspaceFetchResult> | null = null;
  private pendingProjectFetch: Promise<ProjectListResult> | null = null;
  private readonly handlers = new Map<
    SessionOutboundMessage["type"],
    Set<(message: SessionOutboundMessage) => void>
  >();

  on<TType extends SessionOutboundMessage["type"]>(
    type: TType,
    handler: (message: Extract<SessionOutboundMessage, { type: TType }>) => void,
  ): () => void {
    const handlers = this.handlers.get(type) ?? new Set();
    const registered = handler as unknown as (message: SessionOutboundMessage) => void;
    handlers.add(registered);
    this.handlers.set(type, handlers);
    return () => handlers.delete(registered);
  }

  emit<TType extends SessionOutboundMessage["type"]>(
    message: Extract<SessionOutboundMessage, { type: TType }>,
  ): void {
    for (const handler of this.handlers.get(message.type) ?? []) handler(message);
  }

  holdWorkspaceFetch(): (result: WorkspaceFetchResult) => void {
    let complete!: (result: WorkspaceFetchResult) => void;
    this.pendingWorkspaceFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  holdAgentFetch(): (result: AgentFetchResult) => void {
    let complete!: (result: AgentFetchResult) => void;
    this.pendingAgentFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  holdProjectFetch(): (result: ProjectListResult) => void {
    let complete!: (result: ProjectListResult) => void;
    this.pendingProjectFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  async fetchAgents(options?: unknown): Promise<Awaited<ReturnType<DaemonClient["fetchAgents"]>>> {
    this.fetchAgentsCalls += 1;
    this.lastAgentOptions = options;
    if (this.pendingAgentFetch) {
      const pending = this.pendingAgentFetch;
      this.pendingAgentFetch = null;
      return pending;
    }
    return {
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    };
  }

  async fetchWorkspaces(options?: unknown): Promise<WorkspaceFetchResult> {
    this.fetchWorkspacesCalls += 1;
    this.lastWorkspaceOptions = options;
    if (this.pendingWorkspaceFetch) {
      const pending = this.pendingWorkspaceFetch;
      this.pendingWorkspaceFetch = null;
      return pending;
    }
    return {
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    };
  }

  async listProjects(options?: unknown): Promise<ProjectListResult> {
    this.listProjectsCalls += 1;
    this.lastProjectOptions = options;
    if (this.pendingProjectFetch) {
      const pending = this.pendingProjectFetch;
      this.pendingProjectFetch = null;
      return pending;
    }
    if (this.projectResult) return this.projectResult;
    return {
      requestId: "projects",
      projects: [
        {
          projectId: "project-1",
          projectKey: "remote:github.com/acme/app",
          projectDisplayName: "acme/app",
          projectRootPath: "/repo/app",
          projectKind: "git",
        },
      ],
    };
  }

  observeAgents(options: Parameters<DaemonClient["observeAgents"]>[0]) {
    this.observeAgentsCalls += 1;
    const subscription = subscriptionFixture(
      this.fetchAgents({ ...options, subscribe: {} }),
      (receive) => this.on("agent_update", receive),
    );
    this.listSnapshots.push(subscription.ready);
    return subscription;
  }

  observeWorkspaces(options: Parameters<DaemonClient["observeWorkspaces"]>[0]) {
    this.observeWorkspacesCalls += 1;
    const subscription = subscriptionFixture(this.fetchWorkspaces(options), (receive) =>
      this.on("workspace_update", receive),
    );
    this.listSnapshots.push(subscription.ready);
    return subscription;
  }

  observeEvents(events: readonly SessionOutboundMessage["type"][]) {
    return subscriptionFixture(Promise.resolve({ events }), (receive) => {
      const stops = events.map((event) => this.on(event, receive));
      return () => stops.forEach((stop) => stop());
    });
  }

  observeWorkspaceLabels() {
    return subscriptionFixture(this.listWorkspaceLabels(), () => () => {});
  }

  async listWorkspaceLabels(): Promise<WorkspaceLabelListPayload> {
    this.listWorkspaceLabelsCalls += 1;
    return {
      requestId: "workspace-labels",
      labels: [{ name: "Urgent", color: "red", explicitColor: true }],
      sync: { mode: "snapshot", removals: [], generation: "generation-1", headSeq: 0 },
    };
  }

  listWorkspaceScriptsCalls = 0;
  workspaceScripts: WorkspaceScriptsResult["scripts"] = [];
  serverInfoFeatures: Record<string, boolean> | null = null;
  timelineRequests: Array<{
    agentId: string;
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1];
  }> = [];

  async listWorkspaceScripts(workspaceId: string): Promise<WorkspaceScriptsResult> {
    this.listWorkspaceScriptsCalls += 1;
    return { requestId: "scripts", workspaceId, scripts: this.workspaceScripts, error: null };
  }

  async fetchAgentTimeline(
    agentId: string,
    request?: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>> {
    this.timelineRequests.push({ agentId, request });
    return {
      requestId: "timeline-1",
      agentId,
      agent: null,
      direction: request?.direction ?? "tail",
      projection: request?.projection ?? "projected",
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      hasNewer: false,
      entries: [],
      error: null,
    };
  }

  getLastServerInfoMessage() {
    if (this.serverInfoFeatures) {
      return {
        features: {
          ...(this.supportsWorkspaceLabels ? { workspaceLabels: true } : {}),
          ...this.serverInfoFeatures,
        },
      };
    }
    return this.supportsWorkspaceLabels ? { features: { workspaceLabels: true } } : null;
  }
}

const serverIds = new Set<string>();

function createDirectory(
  serverId: string,
  options?: { workspaceLabels?: boolean; checkpoints?: DirectoryCheckpointStorage },
): {
  client: FakeDirectoryClient;
  directory: DirectorySync;
} {
  serverIds.add(serverId);
  const client = new FakeDirectoryClient();
  client.supportsWorkspaceLabels = options?.workspaceLabels === true;
  const directory = new DirectorySync(
    serverId,
    {
      onAgentStoppedRunning: () => undefined,
      markAgentLoading: () => undefined,
      markAgentReady: () => undefined,
      markAgentError: () => undefined,
    },
    options?.checkpoints,
  );
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  return { client, directory };
}

function createAgent(serverId: string, id: string) {
  return {
    ...normalizeAgentSnapshot(
      {
        id,
        provider: "codex",
        cwd: "/repo",
        model: null,
        createdAt: "2026-08-26T00:00:00.000Z",
        updatedAt: "2026-08-26T00:00:00.000Z",
        lastUserMessageAt: null,
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: "Cached",
        labels: {},
      },
      serverId,
    ),
    projectPlacement: null,
  };
}

function createWorkspaceEntry(id: string): WorkspaceFetchResult["entries"][number] {
  return {
    id,
    projectId: "snapshot-project",
    projectDisplayName: "Snapshot project",
    projectRootPath: "/repo",
    workspaceDirectory: `/repo/${id}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function sidebarLoading(serverId: string) {
  const state = useSessionStore.getState();
  return deriveSidebarLoadingState({
    isActive: true,
    serverIds: [serverId],
    hydratedServerIds: selectWorkspaceDirectoryServerIds(state, [serverId]),
    hasProjects: state.sessions[serverId].projects.size > 0,
  });
}

afterEach(() => {
  for (const serverId of serverIds) useSessionStore.getState().clearSession(serverId);
  serverIds.clear();
  useWorkspaceLabels.setState({ hosts: {} });
});

describe("DirectorySync session readiness", () => {
  it.each([0, 1])(
    "keeps a cache miss loading until the live directory returns %i projects",
    async (count) => {
      const serverId = "cold-directory";
      const { client, directory } = createDirectory(serverId, {
        checkpoints: {
          readAgent: async () => undefined,
          readWorkspace: async () => undefined,
          readDirectory: async () => ({
            agents: new Map(),
            workspaces: new Map(),
            projects: new Map(),
          }),
          commitDirectoryMutations: () => undefined,
        },
      });
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      if (!count) client.projectResult = { requestId: "projects", projects: [] };
      try {
        await directory.restoreCachedDirectory();
        expect(selectWorkspaceDirectoryServerIds(useSessionStore.getState(), [serverId])).toEqual(
          [],
        );
        expect(sidebarLoading(serverId).isInitialLoad).toBe(true);
        await directory.refreshWorkspaces();
        expect(sidebarLoading(serverId).isLoading).toBe(false);
        expect(useSessionStore.getState().sessions[serverId].projects.size).toBe(count);
      } finally {
        directory.dispose();
      }
    },
  );

  it.each(["recover", "release"] as const)(
    "backs off after a first project timeout until %s",
    async (outcome) => {
      const serverId = "retry-projects";
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      const demand = {};
      const timeout = new Error("project request timed out");
      const fetch = vi
        .spyOn(client, "listProjects")
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout);
      vi.useFakeTimers();
      try {
        directory.setDemand(demand, true);
        await expect(directory.refreshDemand()).rejects.toBe(timeout);
        expect(sidebarLoading(serverId).isInitialLoad).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(sidebarLoading(serverId).isInitialLoad).toBe(true);
        if (outcome === "release") directory.setDemand(demand, false);
        await vi.advanceTimersByTimeAsync(1999);
        expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(30001);
        if (outcome === "recover") {
          expect(fetch).toHaveBeenCalledTimes(3);
          expect(sidebarLoading(serverId).isLoading).toBe(false);
          expect(useSessionStore.getState().sessions[serverId].projects.has("project-1")).toBe(
            true,
          );
        } else {
          expect(fetch).toHaveBeenCalledTimes(2);
        }
      } finally {
        directory.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("restores the cached directory before network demand", async () => {
    const serverId = "offline-cached-directory";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
          projects: new Map([[cachedProject.projectId, cachedProject]]),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    await directory.restoreCachedDirectory();

    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get(cachedWorkspace.id),
    ).toEqual(cachedWorkspace);
    expect(selectWorkspaceDirectoryServerIds(useSessionStore.getState(), [serverId])).toEqual([
      serverId,
    ]);
    expect(
      useSessionStore.getState().sessions[serverId].projects.get(cachedProject.projectId),
    ).toEqual(cachedProject);
    expect(sidebarLoading(serverId).isInitialLoad).toBe(false);
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);
    directory.dispose();
  });

  it("prepares a cached agent workspace route without sidebar demand", async () => {
    const serverId = "cached-agent-route";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = createAgent(serverId, "agent-1");
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "workspace-1",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    cachedAgent.workspaceId = cachedWorkspace.id;
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => cachedAgent,
        readWorkspace: async () => ({ workspace: cachedWorkspace }),
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    await directory.prepareAgentRoute(cachedAgent.id);

    const session = useSessionStore.getState().sessions[serverId];
    expect(session?.hasHydratedAgents).toBe(false);
    expect(session?.hasWorkspaceDirectorySnapshot).toBe(false);
    expect(session?.agents.get(cachedAgent.id)).toEqual(cachedAgent);
    expect(session?.workspaces.get(cachedWorkspace.id)).toEqual(cachedWorkspace);
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);
    directory.dispose();
  });

  it("persists accepted script status updates through the directory owner", async () => {
    const serverId = "script-status-owner";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const commits: DirectoryReplicaMutation[][] = [];
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: (_serverId, mutations) => commits.push([...mutations]),
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const workspace = normalizeWorkspaceDescriptor({
      id: "workspace-1",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "running",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    directory.setDemand({}, true);
    await directory.refreshDemand();
    directory.acceptWorkspaces([workspace]);
    commits.length = 0;

    client.emit({
      type: "script_status_update",
      payload: {
        workspaceId: workspace.id,
        scripts: [
          {
            scriptName: "web",
            type: "service",
            hostname: "web.paseo.localhost",
            port: 3000,
            proxyUrl: "http://web.paseo.localhost:6767",
            lifecycle: "running",
            health: "healthy",
            exitCode: null,
            terminalId: null,
          },
        ],
      },
    });

    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get(workspace.id)?.scripts[0]
        ?.lifecycle,
    ).toBe("running");
    const persisted = commits
      .flat()
      .find(
        (
          mutation,
        ): mutation is Extract<DirectoryReplicaMutation, { kind: "workspace"; type: "upsert" }> =>
          mutation.kind === "workspace" &&
          mutation.type === "upsert" &&
          mutation.id === workspace.id,
      );
    expect(persisted?.value.scripts[0]?.lifecycle).toBe("running");
    directory.dispose();
  });

  it("keeps a workspace's script status live without demanding the directory", async () => {
    const serverId = "script-status-demand";
    const { client, directory } = createDirectory(serverId);
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
    const workspace = normalizeWorkspaceDescriptor({
      ...createWorkspaceEntry("workspace-1"),
      scripts: [],
    });
    directory.acceptWorkspaces([workspace]);
    const script = {
      scriptName: "worker",
      type: "script" as const,
      hostname: "worker.paseo.localhost",
      port: null,
      proxyUrl: null,
      lifecycle: "running" as const,
      health: null,
      exitCode: null,
      terminalId: "terminal-1",
    };
    const lifecycle = () =>
      useSessionStore.getState().sessions[serverId]?.workspaces.get(workspace.id)?.scripts[0]
        ?.lifecycle;
    client.workspaceScripts = [script];
    const source = {};

    directory.setScriptStatusDemand(source, workspace.id);

    await expect.poll(lifecycle).toBe("running");
    client.emit({
      type: "script_status_update",
      payload: { workspaceId: workspace.id, scripts: [{ ...script, lifecycle: "stopped" }] },
    });
    expect(lifecycle()).toBe("stopped");
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);

    directory.setScriptStatusDemand(source, null);
    client.emit({
      type: "script_status_update",
      payload: { workspaceId: workspace.id, scripts: [script] },
    });
    expect(lifecycle()).toBe("stopped");
    directory.dispose();
  });

  it("subscribes to live agent updates when the directory is demanded", async () => {
    const serverId = "demanded-directory-subscription";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    await directory.refreshAll();

    expect(client.lastAgentOptions).toMatchObject({ subscribe: {} });
    directory.dispose();
  });

  it("coalesces overlapping route and full-directory demand", async () => {
    const serverId = "coalesced-directory-demand";
    const { client, directory } = createDirectory(serverId);
    const releaseAgents = client.holdAgentFetch();
    const releaseWorkspaces = client.holdWorkspaceFetch();
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    directory.setAgentRouteDemand(["agent-1"]);
    directory.setDemand({}, true);
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);

    releaseAgents({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    releaseWorkspaces({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await directory.refreshDemand();

    expect(client.fetchAgentsCalls).toBe(1);
    expect(client.fetchWorkspacesCalls).toBe(1);
    directory.dispose();
  });

  it.each([
    ["full", "before"],
    ["full", "after"],
    ["route", "before"],
    ["route", "after"],
  ] as const)(
    "restores live directory updates when %s demand returns %s refresh completion",
    async (demand, timing) => {
      const serverId = `released-directory-${demand}-${timing}`;
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      const source = {};
      function setDemand(demanded: boolean): void {
        if (demand === "full") directory.setDemand(source, demanded);
        else directory.setAgentRouteDemand(demanded ? ["agent-1"] : []);
      }
      const releaseProjects = client.holdProjectFetch();
      const projects: ProjectListResult = { requestId: "projects", projects: [] };

      try {
        setDemand(true);
        const refresh = directory.refreshDemand();
        await expect
          .poll(() => [client.observeAgentsCalls, client.observeWorkspacesCalls])
          .toEqual([1, 1]);

        await Promise.all(client.listSnapshots);
        setDemand(false);
        if (timing === "before") setDemand(true);
        releaseProjects(projects);
        await refresh;
        if (timing === "after") setDemand(true);

        await expect
          .poll(() => [client.observeAgentsCalls, client.observeWorkspacesCalls])
          .toEqual([2, 2]);
        client.emit({
          type: "agent_update",
          payload: {
            kind: "upsert",
            agent: {
              ...projectAgentSnapshot(createAgent(serverId, "agent-1")),
              title: "Live title",
            },
            project: deriveProjectPlacementFromCwd("/repo"),
          },
        });
        client.emit({
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: { ...createWorkspaceEntry("workspace-1"), name: "Live workspace" },
          },
        });

        await expect
          .poll(() => {
            const session = useSessionStore.getState().sessions[serverId];
            return [
              session.agents.get("agent-1")?.title,
              session.workspaces.get("workspace-1")?.name,
            ];
          })
          .toEqual(["Live title", "Live workspace"]);
      } finally {
        directory.dispose();
      }
    },
  );

  it("publishes cached directory data before the authoritative request completes", async () => {
    const serverId = "cached-directory";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseNetwork = client.holdWorkspaceFetch();
    let cacheReads = 0;
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => {
          cacheReads += 1;
          return {
            agents: new Map(),
            workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
            projects: new Map([[cachedProject.projectId, cachedProject]]),
          };
        },
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    const refresh = directory.refreshWorkspaces();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);

    expect(cacheReads).toBe(1);
    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get("cached-workspace")?.name,
    ).toBe("cached");

    releaseNetwork({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.size).toBe(0);
    directory.dispose();
  });

  it("reconciles workspace changes on top of the accepted cached baseline", async () => {
    const serverId = "cached-workspace-changes";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const releaseNetwork = client.holdWorkspaceFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
          projects: new Map([[cachedProject.projectId, cachedProject]]),
          checkpoint: { workspaces: { generation: "g", afterSeq: 7 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
    });

    const refresh = directory.refreshWorkspaces();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    releaseNetwork({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
    });
    await refresh;

    expect(client.lastWorkspaceOptions).toMatchObject({
      sync: { generation: "g", afterSeq: 7 },
    });
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(cachedWorkspace.id)).toBe(
      true,
    );
    directory.dispose();
  });

  it("asks for full lists when only the startup copy still lists a thread, space or project", async () => {
    const serverId = "stale-startup-copy";
    serverIds.add(serverId);
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    });
    const { hotStartCache } = await import("@/runtime/hot-start-cache");
    const archived = normalizeWorkspaceDescriptor(createWorkspaceEntry("archived"));
    const agent = createAgent(serverId, "archived-agent");
    vi.spyOn(hotStartCache, "readHostSync").mockReturnValue({
      agents: new Map([[agent.id, agent]]),
      workspaces: new Map([[archived.id, archived]]),
      projects: new Map(),
    });
    const client = new FakeDirectoryClient();
    const cursor = { generation: "g", afterSeq: 7 };
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: cursor, workspaces: cursor, projects: cursor },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
    });

    await directory.restoreCachedDirectory();
    expect([...useSessionStore.getState().sessions[serverId]!.workspaces.keys()]).toEqual([
      "archived",
    ]);
    const releaseNetwork = client.holdWorkspaceFetch();
    const refresh = directory.refreshWorkspaces();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    // A Host sends the whole list only when the request carries no cursor.
    const sentCursor = (client.lastWorkspaceOptions as { sync?: { generation?: string } }).sync;
    releaseNetwork({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: {
        generation: "g",
        headSeq: 7,
        mode: sentCursor?.generation ? "changes" : "snapshot",
        removals: [],
      },
    });
    await refresh;

    expect(useSessionStore.getState().sessions[serverId]?.workspaces.size).toBe(0);
    expect(client.lastProjectOptions).toMatchObject({ sync: { generation: "g", afterSeq: 7 } });
    await directory.refreshAgents({ subscribe: {} });
    expect(client.lastAgentOptions).not.toHaveProperty("sync.generation");
    directory.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reconciles agent changes on top of the accepted cached baseline", async () => {
    const serverId = "cached-agent-changes";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const starterFacts = {
      stopSeenByParentAt: "2026-08-26T00:01:00.000Z",
      stopHandledByParentAt: "2026-08-26T00:02:00.000Z",
      resultSummary: "Every check passed.",
      quietSince: "2026-08-26T00:03:00.000Z",
    };
    const cachedAgent = { ...createAgent(serverId, "cached-agent"), ...starterFacts };
    const releaseNetwork = client.holdAgentFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map([[cachedAgent.id, cachedAgent]]),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: { generation: "g", afterSeq: 7 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    const refresh = directory.refreshAgents();
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    releaseNetwork({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
    });
    await refresh;

    expect(client.lastAgentOptions).toMatchObject({
      sync: { generation: "g", afterSeq: 7 },
    });
    // The Host sends an unchanged thread nothing, so what it said before has to stay.
    expect(useSessionStore.getState().sessions[serverId]?.agents.get(cachedAgent.id)).toMatchObject(
      starterFacts,
    );
    directory.dispose();
  });

  it("refreshes only stale cached approval/quiet agents after a delta sync without discarding the cursor", async () => {
    const serverId = "stale-agent-delta-refresh";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const staleAgent = createAgent(serverId, "agent-stale");
    const updatedAgent = createAgent(serverId, "agent-updated");
    const makePayload = (
      id: string,
      overrides: Record<string, unknown> = {},
    ): Awaited<ReturnType<DaemonClient["fetchAgents"]>>["entries"][number]["agent"] => ({
      id,
      provider: "codex",
      cwd: "/repo",
      model: null,
      createdAt: "2026-08-26T00:00:00.000Z",
      updatedAt: "2026-08-26T00:08:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: "Updated",
      labels: {},
      ...overrides,
    });
    const fetchedIds: string[] = [];
    const clearedMarkBatches: Array<readonly string[] | undefined> = [];
    (
      client as unknown as {
        fetchAgent: (agentId: string) => Promise<{
          agent: ReturnType<typeof makePayload>;
        } | null>;
      }
    ).fetchAgent = async (agentId: string) => {
      fetchedIds.push(agentId);
      return {
        agent: makePayload(agentId, {
          updatedAt: "2026-08-26T00:10:00.000Z",
          quietSince: "2026-08-26T00:09:00.000Z",
        }),
      };
    };

    const releaseNetwork = client.holdAgentFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map([
            [staleAgent.id, staleAgent],
            [updatedAgent.id, updatedAgent],
          ]),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: { generation: "g", afterSeq: 12 } },
          staleAgentIds: [staleAgent.id, updatedAgent.id],
        }),
        commitDirectoryMutations: () => undefined,
        clearStaleAgentMarks: (_serverId, agentIds) => {
          clearedMarkBatches.push(agentIds);
        },
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    const refresh = directory.refreshAgents();
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    releaseNetwork({
      requestId: "agents",
      entries: [
        {
          agent: makePayload(updatedAgent.id),
          project: {
            projectKey: "dir:/repo",
            projectName: "repo",
            checkout: {
              cwd: "/repo",
              isGit: false,
              currentBranch: null,
              remoteUrl: null,
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
              worktreeRoot: null,
            },
          },
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 13, mode: "changes", removals: [] },
    });
    await refresh;

    // Cursor preserved for delta sync, and only the uncovered stale agent was individually fetched.
    expect(client.lastAgentOptions).toMatchObject({
      sync: { generation: "g", afterSeq: 12 },
    });
    await expect.poll(() => fetchedIds).toEqual([staleAgent.id]);
    expect(
      useSessionStore.getState().sessions[serverId]?.agents.get(staleAgent.id)?.quietSince,
    ).toBe("2026-08-26T00:09:00.000Z");
    expect(clearedMarkBatches).toEqual([[updatedAgent.id], [staleAgent.id]]);
    directory.dispose();
  });

  it("does not use a cached checkpoint when the corresponding cache read loses its race", async () => {
    const serverId = "late-directory-cache";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    let releaseCache!: (
      value: Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>,
    ) => void;
    const cacheRead = new Promise<Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>>(
      (resolve) => {
        releaseCache = resolve;
      },
    );
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: () => cacheRead,
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    directory.setAgentRouteDemand(["agent-1"]);
    await directory.refreshDemand();
    const refresh = directory.refreshWorkspaces();
    await Promise.resolve();
    client.emit({
      type: "workspace_update",
      payload: { kind: "remove", id: "deleted-live" },
    });
    releaseCache({
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { workspaces: { generation: "stale", afterSeq: 99 } },
    });
    await refresh;

    expect(client.lastWorkspaceOptions).not.toHaveProperty("sync.generation");
    directory.dispose();
  });

  it("does not resurrect an agent deleted while its targeted cache row is loading", async () => {
    const serverId = "late-agent-cache";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = {
      ...normalizeAgentSnapshot(
        {
          id: "agent-1",
          provider: "codex",
          cwd: "/repo",
          model: null,
          createdAt: "2026-08-26T00:00:00.000Z",
          updatedAt: "2026-08-26T00:00:00.000Z",
          lastUserMessageAt: null,
          status: "idle",
          capabilities: {
            supportsStreaming: true,
            supportsSessionPersistence: true,
            supportsDynamicModes: true,
            supportsMcpServers: true,
            supportsReasoningStream: true,
            supportsToolInvocations: true,
          },
          currentModeId: null,
          availableModes: [],
          pendingPermissions: [],
          persistence: null,
          title: "Cached",
          labels: {},
        },
        serverId,
      ),
      projectPlacement: null,
    };
    let releaseAgent!: (agent: typeof cachedAgent) => void;
    const agentRead = new Promise<typeof cachedAgent>((resolve) => {
      releaseAgent = resolve;
    });
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: () => agentRead,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    const load = directory.loadCachedAgent(cachedAgent.id);
    directory.removeAgent(cachedAgent.id);
    releaseAgent(cachedAgent);
    await load;

    expect(useSessionStore.getState().sessions[serverId]?.agents.has(cachedAgent.id)).toBe(false);
    directory.dispose();
  });

  it("does not resurrect an agent removed by an authoritative snapshot while cache loads", async () => {
    const serverId = "late-agent-authoritative-snapshot";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = createAgent(serverId, "agent-1");
    const releaseNetwork = client.holdAgentFetch();
    let releaseAgent!: (agent: typeof cachedAgent) => void;
    const agentRead = new Promise<typeof cachedAgent>((resolve) => {
      releaseAgent = resolve;
    });
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: () => agentRead,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    const refresh = directory.refreshAgents();
    const load = directory.loadCachedAgent(cachedAgent.id);
    releaseNetwork({
      requestId: "authoritative-snapshot",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;
    releaseAgent(cachedAgent);
    await load;

    expect(useSessionStore.getState().sessions[serverId]?.agents.has(cachedAgent.id)).toBe(false);
    directory.dispose();
  });

  it("uses the saved agent sequence while bounding the bootstrap page", async () => {
    const serverId = "agent-list-sequence-page";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: { generation: "generation", afterSeq: 12 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    await directory.refreshAgents({
      subscribe: {},
      page: { limit: 200 },
    });

    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 200 },
      sync: { generation: "generation", afterSeq: 12 },
    });
    directory.dispose();
  });

  it("waits for workspace capability metadata before choosing the workspace protocol", async () => {
    const serverId = "workspace-metadata";
    const { client, directory } = createDirectory(serverId);

    const refresh = directory.refreshWorkspaces({ subscribe: true });
    await Promise.resolve();
    expect(client.fetchWorkspacesCalls).toBe(0);

    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    await Promise.resolve();
    expect(client.fetchWorkspacesCalls).toBe(0);

    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    await refresh;

    expect(client.fetchWorkspacesCalls).toBe(1);
    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(true);
    directory.dispose();
  });

  it("keeps empty projects visible when a sync-capable daemon lacks the project list channel", async () => {
    const serverId = "legacy-empty-project";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });
    const emptyProject = {
      projectId: "empty-project",
      projectDisplayName: "Empty project",
      projectRootPath: "/repo/empty",
      projectKind: "non_git" as const,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const complete = client.holdWorkspaceFetch();
      const refresh = directory.refreshWorkspaces({ subscribe: attempt === 0 });
      await expect.poll(() => client.fetchWorkspacesCalls).toBe(attempt + 1);
      const options = client.lastWorkspaceOptions;
      const usesSync = typeof options === "object" && options !== null && "sync" in options;
      complete({
        requestId: "workspaces",
        entries: [],
        emptyProjects: usesSync ? [] : [emptyProject],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });
      await refresh;
      expect(
        useSessionStore.getState().sessions[serverId]?.projects.get("empty-project"),
      ).toMatchObject(emptyProject);
    }
    await directory.refreshWorkspaces();
    expect(useSessionStore.getState().sessions[serverId]?.projects.has("empty-project")).toBe(
      false,
    );
    expect(client.listProjectsCalls).toBe(0);
    directory.dispose();
  });

  it("fetches the project descriptor channel when the daemon advertises it", async () => {
    const serverId = "project-list";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, projectList: true },
    });

    await directory.refreshWorkspaces();

    expect(client.listProjectsCalls).toBe(1);
    expect(useSessionStore.getState().sessions[serverId]?.projects.get("project-1")).toMatchObject({
      projectId: "project-1",
      projectKey: "remote:github.com/acme/app",
    });
    directory.dispose();
  });

  it("merges project changes from the existing list RPC and advances its cursor", async () => {
    const serverId = "project-list-sequence";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const writes: Array<{
      mutations: readonly DirectoryReplicaMutation[];
      checkpoint: unknown;
    }> = [];
    const cachedProjects = [
      normalizeProjectDescriptor({
        projectId: "project-1",
        projectDisplayName: "Old name",
        projectRootPath: "/repo/one",
        projectKind: "git",
      }),
      normalizeProjectDescriptor({
        projectId: "project-2",
        projectDisplayName: "Removed",
        projectRootPath: "/repo/two",
        projectKind: "git",
      }),
      normalizeProjectDescriptor({
        projectId: "untouched-project",
        projectDisplayName: "Untouched",
        projectRootPath: "/repo/untouched",
        projectKind: "git",
      }),
    ];
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(cachedProjects.map((project) => [project.projectId, project])),
          checkpoint: { projects: { generation: "generation", afterSeq: 4 } },
        }),
        commitDirectoryMutations: (_serverId, mutations, checkpoint) =>
          writes.push({ mutations: [...mutations], checkpoint }),
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, projectList: true, directorySync: true },
    });
    client.projectResult = {
      requestId: "projects",
      projects: [
        {
          projectId: "project-1",
          projectDisplayName: "New name",
          projectRootPath: "/repo/one",
          projectKind: "git",
          syncSeq: 5,
        },
      ],
      sync: {
        generation: "generation",
        headSeq: 6,
        mode: "changes",
        removals: [{ id: "project-2", seq: 6 }],
      },
    };

    await directory.refreshWorkspaces();

    expect(client.lastProjectOptions).toEqual({
      sync: { generation: "generation", afterSeq: 4 },
    });
    const projects = useSessionStore.getState().sessions[serverId]?.projects;
    expect(Array.from(projects?.keys() ?? [])).toEqual(["project-1", "untouched-project"]);
    expect(projects?.get("project-1")?.projectDisplayName).toBe("New name");
    expect(writes.map(({ checkpoint }) => checkpoint)).toContainEqual({
      projects: { generation: "generation", afterSeq: 6 },
    });
    const writtenProjectIds = writes
      .flatMap(({ mutations }) => mutations)
      .filter((mutation) => mutation.kind === "project")
      .map((mutation) => mutation.id);
    expect(writtenProjectIds).toEqual(["project-1", "project-2"]);
    expect(writtenProjectIds).not.toContain("untouched-project");
    directory.dispose();
  });

  it.each(["projects", "workspaces"] as const)(
    "requests projects and workspaces together and commits once when %s responds first",
    async (firstResponse) => {
      const serverId = `parallel-directory-${firstResponse}`;
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      const releaseProjects = client.holdProjectFetch();
      const releaseWorkspaces = client.holdWorkspaceFetch();
      const project = {
        projectId: "parallel-project",
        projectDisplayName: "Project baseline",
        projectRootPath: "/repo/parallel",
        projectKind: "git" as const,
      };
      const projects: ProjectListResult = { requestId: "projects", projects: [project] };
      const workspaces: WorkspaceFetchResult = {
        requestId: "workspaces",
        entries: [createWorkspaceEntry("parallel-workspace")],
        emptyProjects: [{ ...project, projectDisplayName: "Newer workspace overlay" }],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      };
      const refresh = directory.refreshWorkspaces();
      try {
        await expect.poll(() => client.listProjectsCalls).toBe(1);
        await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
        if (firstResponse === "projects") releaseProjects(projects);
        else releaseWorkspaces(workspaces);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(useSessionStore.getState().sessions[serverId].workspaces.size).toBe(0);
        expect(useSessionStore.getState().sessions[serverId].projects.size).toBe(0);
        releaseProjects(projects);
        releaseWorkspaces(workspaces);
        await refresh;
        const session = useSessionStore.getState().sessions[serverId];
        expect(session.workspaces.has("parallel-workspace")).toBe(true);
        expect(session.projects.get(project.projectId)?.projectDisplayName).toBe(
          "Newer workspace overlay",
        );
      } finally {
        releaseProjects(projects);
        releaseWorkspaces(workspaces);
        await refresh;
        directory.dispose();
      }
    },
  );

  it("keeps the accepted baseline when an old connection finishes its workspace request", async () => {
    const serverId = "superseded-workspace-baseline";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });
    directory.acceptWorkspaces([normalizeWorkspaceDescriptor(createWorkspaceEntry("retained"))]);
    const release = client.holdWorkspaceFetch();
    const refresh = directory.refreshWorkspaces();
    const rejected = expect(refresh).rejects.toBeInstanceOf(DirectoryRefreshSupersededError);
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    release({
      requestId: "old-empty-snapshot",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
    });
    await rejected;
    expect([...useSessionStore.getState().sessions[serverId].workspaces.keys()]).toEqual([
      "retained",
    ]);
    directory.dispose();
  });

  it("rejects a session wait on disconnect so the reconnect can refresh", async () => {
    const serverId = "session-wait-reconnect";
    const { client, directory } = createDirectory(serverId);
    const staleRefresh = directory.refreshAgents();
    await Promise.resolve();

    directory.connectionChanged({
      client: null,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    await expect(staleRefresh).rejects.toBeInstanceOf(DirectoryRefreshSupersededError);

    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    const currentRefresh = directory.refreshAgents();
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
    await currentRefresh;

    expect(client.fetchAgentsCalls).toBe(1);
    directory.dispose();
  });

  it("buffers workspace and project updates in the same hydration transaction", async () => {
    const serverId = "workspace-project-transaction";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    const completeFetch = client.holdWorkspaceFetch();

    directory.setDemand({}, true);
    const refresh = directory.refreshDemand();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: "removed-workspace",
        emptyProject: {
          projectId: "workspace-project",
          projectDisplayName: "Project from workspace update",
          projectRootPath: "/repo/workspace-project",
          projectKind: "git",
        },
      },
    });
    client.emit({
      type: "project.update",
      payload: {
        kind: "upsert",
        project: {
          projectId: "snapshot-project",
          projectDisplayName: "Renamed during hydration",
          projectRootPath: "/moved/snapshot-project",
          projectKind: "directory",
        },
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("updated-workspace"), name: "Live name" },
      },
    });
    completeFetch({
      requestId: "workspaces",
      entries: [
        createWorkspaceEntry("removed-workspace"),
        createWorkspaceEntry("updated-workspace"),
      ],
      emptyProjects: [
        {
          projectId: "snapshot-project",
          projectDisplayName: "Stale snapshot project",
          projectRootPath: "/repo/snapshot-project",
          projectKind: "git",
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;

    const projects = useSessionStore.getState().sessions[serverId]?.projects;
    expect(Array.from(projects?.keys() ?? [])).toEqual(["snapshot-project", "workspace-project"]);
    expect(projects?.get("snapshot-project")).toMatchObject({
      projectDisplayName: "Renamed during hydration",
      projectRootPath: "/moved/snapshot-project",
      projectKind: "directory",
    });
    expect(projects?.get("workspace-project")).toMatchObject({
      projectDisplayName: "Project from workspace update",
    });
    expect(
      [...useSessionStore.getState().sessions[serverId].workspaces.values()].map(
        ({ id, name }) => ({ id, name }),
      ),
    ).toEqual([{ id: "updated-workspace", name: "Live name" }]);
    directory.dispose();
  });

  it("ignores passive project events before directory demand", async () => {
    const serverId = "project-before-workspace-hydration";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    client.emit({
      type: "project.update",
      payload: {
        kind: "upsert",
        project: {
          projectId: "early-project",
          projectDisplayName: "Early project",
          projectRootPath: "/repo/early-project",
          projectKind: "git",
        },
      },
    });

    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(false);

    await directory.refreshWorkspaces({ subscribe: true });

    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(true);
    expect(useSessionStore.getState().sessions[serverId]?.projects.has("early-project")).toBe(
      false,
    );
    directory.dispose();
  });
});

function createSqliteCache() {
  const database = new DatabaseSync(":memory:");
  let beforeRead = async () => {};
  const connection: ReplicaSqliteConnection = {
    async exec(sql) {
      database.exec(sql);
    },
    async run(sql, params = []) {
      database.prepare(sql).run(...params);
    },
    async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
      const rows = database.prepare(sql).all(...params) as Row[];
      if (sql.includes("FROM rows") && sql.includes("WHERE")) await beforeRead();
      return rows;
    },
    async transaction(operation) {
      database.exec("BEGIN IMMEDIATE");
      try {
        await operation(connection);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const storage = createSqliteReplicaRowStore({ open: async () => connection }, 1);
  const cache = new ReplicaCache(storage, { clearLegacyCache: async () => {} });
  return {
    cache,
    database,
    storage,
    reopen: () => new ReplicaCache(storage, { clearLegacyCache: async () => {} }),
    holdRead: (operation: () => Promise<void>) => {
      beforeRead = operation;
    },
  };
}

it("fills every cached workspace beneath live updates received during the SQLite read", async () => {
  const serverId = "sqlite-directory-race";
  serverIds.add(serverId);
  const { cache, database, holdRead } = createSqliteCache();
  cache.setHosts([serverId]);
  const project = normalizeProjectDescriptor({
    projectId: "project",
    projectDisplayName: "Cached",
    projectRootPath: "/repo",
    projectKind: "git",
  });
  const workspaces = ["first", "second", "third"].map((id) =>
    normalizeWorkspaceDescriptor({
      id,
      projectId: "project",
      projectDisplayName: "Cached",
      projectRootPath: "/repo",
      workspaceDirectory: `/repo/${id}`,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: id,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    }),
  );
  cache.replaceDirectoryBaseline(serverId, {
    agents: new Map([["agent", createAgent(serverId, "agent")]]),
    workspaces: new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    projects: new Map([[project.projectId, project]]),
  });
  await cache.flush();
  const client = new FakeDirectoryClient();
  const directory = new DirectorySync(
    serverId,
    {
      onAgentStoppedRunning: () => {},
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    },
    cache,
  );
  useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true },
  });
  directory.setAgentRouteDemand(["agent"]);
  await directory.refreshDemand();
  let updated = false;
  holdRead(async () => {
    if (updated) return;
    updated = true;
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: {
          ...workspaces[0],
          createdAt: undefined,
          lastUserMessageAt: null,
          name: "Live",
          activityAt: null,
          statusEnteredAt: null,
        },
      },
    });
  });
  await directory.restoreCachedDirectory();
  const session = useSessionStore.getState().sessions[serverId];
  expect(
    [...session.workspaces.values()]
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    { id: "first", name: "Live" },
    { id: "second", name: "second" },
    { id: "third", name: "third" },
  ]);
  expect(session.agents.get("agent")?.title).toBe("Cached");
  expect(session.hasWorkspaceDirectorySnapshot).toBe(true);
  directory.dispose();
  await cache.flush();
  database.close();
});

function createWorkspaceLabelDirectory(serverId: string) {
  const { client, directory } = createDirectory(serverId, { workspaceLabels: true });
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: {
      directorySync: true,
      projectList: true,
      workspaceLabels: true,
      workspaceMultiplicity: true,
    },
  });
  return { client, directory };
}

async function flushWorkspaceLabels(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

describe("DirectorySync workspace labels", () => {
  it("loads the catalog when an agent route is open before the sidebar", async () => {
    const serverId = "workspace-labels-route-then-full";
    const { directory } = createWorkspaceLabelDirectory(serverId);

    directory.setAgentRouteDemand(["agent-1"]);
    await directory.refreshDemand();
    directory.setDemand({}, true);
    await flushWorkspaceLabels();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });

  it("loads the catalog when the sidebar demands the directory first", async () => {
    const serverId = "workspace-labels-full-first";
    const { directory } = createWorkspaceLabelDirectory(serverId);

    directory.setDemand({}, true);
    await directory.refreshDemand();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });

  it("keeps the picker online during a full refresh", async () => {
    const serverId = "workspace-labels-refresh-no-flicker";
    const { client, directory } = createWorkspaceLabelDirectory(serverId);
    directory.setDemand({}, true);
    await directory.refreshDemand();
    const callsBeforeRefresh = client.listWorkspaceLabelsCalls;
    const statuses: string[] = [];
    const unsubscribe = useWorkspaceLabels.subscribe((state) => {
      const status = state.hosts[serverId]?.status;
      if (status) statuses.push(status);
    });

    await directory.refreshDemand();

    expect(client.listWorkspaceLabelsCalls).toBeGreaterThan(callsBeforeRefresh);
    expect(statuses).not.toContain("offline");
    unsubscribe();
    directory.dispose();
  });

  it("restores the catalog after reconnecting", async () => {
    const serverId = "workspace-labels-reconnect";
    const { client, directory } = createWorkspaceLabelDirectory(serverId);
    directory.setDemand({}, true);
    await directory.refreshDemand();

    directory.connectionChanged({
      client: null,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    expect(useWorkspaceLabels.getState().hosts[serverId]?.status).toBe("offline");
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    await flushWorkspaceLabels();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });
});

it("hydrates unchanged background work from the first timeline read after a cold start", async () => {
  const serverId = "cached-background-work";
  serverIds.add(serverId);
  const { cache, database, reopen } = createSqliteCache();
  const agent = createAgent(serverId, "agent-1");
  const running = {
    id: "watch",
    kind: "monitor",
    status: "running",
    title: "Watch the build",
    startedAt: agent.updatedAt.toISOString(),
  };
  const live = { ...agent, backgroundWork: [running] };
  const cursor = { generation: "g", afterSeq: 7 };
  cache.setHosts([serverId]);
  cache.replaceDirectoryBaseline(serverId, {
    agents: new Map([[agent.id, live]]),
    projects: new Map(),
    workspaces: new Map(),
    checkpoint: { agents: cursor },
  });
  await cache.flush();

  const restoredCache = reopen();
  restoredCache.setHosts([serverId]);
  const client = new FakeDirectoryClient();
  client.serverInfoFeatures = {
    directorySync: true,
    directorySyncPagination: true,
    agentDirectorySummary: true,
    agentBackgroundWork: true,
    timelineOmitAgent: true,
  };
  const readTimeline = client.fetchAgentTimeline.bind(client);
  let completeTimeline!: () => void;
  const pendingTimeline = new Promise<void>((resolve) => {
    completeTimeline = resolve;
  });
  client.fetchAgentTimeline = async (id, request) => {
    const page = await readTimeline(id, request);
    await pendingTimeline;
    return { ...page, agent: projectAgentSnapshot(live) };
  };
  const daemon = client as unknown as DaemonClient;
  useSessionStore.getState().initializeSession(serverId, daemon, 1);
  const directory = new DirectorySync(
    serverId,
    {
      onAgentStoppedRunning: () => undefined,
      markAgentLoading: () => undefined,
      markAgentReady: () => undefined,
      markAgentError: () => undefined,
    },
    restoredCache,
  );
  const current = () => useSessionStore.getState().sessions[serverId]?.agents.get(agent.id);

  try {
    await directory.restoreCachedDirectory();
    expect(current()?.id).toBe(agent.id);
    expect(current()?.backgroundWork).toBeUndefined();
    directory.connectionChanged({
      client: daemon,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const reply = client.holdAgentFetch();
    const refresh = directory.refreshAgents({ subscribe: {} });
    const timeline = directory.fetchTimeline(agent.id, {
      direction: "tail",
      limit: 20,
      projection: "projected",
    });
    reply({
      requestId: "unchanged-agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: {
        generation: cursor.generation,
        headSeq: cursor.afterSeq,
        mode: "changes",
        removals: [],
      },
    });
    await refresh;
    expect(client.lastAgentOptions).toMatchObject({ sync: cursor, projection: "summary" });
    expect(current()?.updatedAt).toEqual(agent.updatedAt);
    expect(current()?.backgroundWork).toBeUndefined();

    completeTimeline();
    await timeline;
    expect(client.timelineRequests[0]?.request).not.toMatchObject({ includeAgent: false });
    expect(current()?.backgroundWork).toEqual([running]);
  } finally {
    completeTimeline();
    directory.dispose();
    await restoredCache.flush();
    database.close();
  }
});

it("keeps a restored monitor when a second caller shares a pending timeline read", async () => {
  const serverId = "coalesced-background-work";
  const { client, directory } = createDirectory(serverId);
  client.serverInfoFeatures = { agentBackgroundWork: true, agentDirectorySummary: true };
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  const saved = createAgent(serverId, "agent-1");
  const monitor = {
    id: "watch",
    kind: "monitor",
    status: "running",
    title: "Watch the build",
    startedAt: saved.updatedAt.toISOString(),
  };
  let releaseReply!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseReply = resolve;
  });
  const read = client.fetchAgentTimeline.bind(client);
  client.fetchAgentTimeline = async (id, request) => {
    const page = await read(id, request);
    await held;
    return { ...page, agent: projectAgentSnapshot(saved) };
  };
  try {
    await directory.refreshAgents({ subscribe: {} });
    directory.acceptAgent(saved);
    const request = { direction: "tail", limit: 20, projection: "projected" } as const;
    const first = directory.fetchTimeline(saved.id, request);
    client.emit({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: projectAgentSnapshot({ ...saved, backgroundWork: [monitor] }),
        project: deriveProjectPlacementFromCwd(saved.cwd),
      },
    });
    const current = () => store.getSession(serverId)?.agents.get(saved.id);
    expect(current()?.backgroundWork).toEqual([monitor]);
    const second = directory.fetchTimeline(saved.id, request);
    releaseReply();
    await Promise.all([first, second]);
    expect(client.timelineRequests).toHaveLength(1);
    expect(current()?.backgroundWork, "the monitor survives both timeline replies").toEqual([
      monitor,
    ]);
  } finally {
    releaseReply();
    directory.dispose();
  }
});

it.each(["before", "during", "before-metadata", "damaged"] as const)(
  "retains unchanged workspaces across route/full demand and restart (cache: %s)",
  async (timing) => {
    const cacheFirst = timing === "before";
    const damaged = timing === "damaged";
    const serverId = `cache-route-overlap-${timing}`;
    serverIds.add(serverId);
    const { cache, database, reopen, storage } = createSqliteCache();
    cache.setHosts([serverId]);
    const projectEntry: ProjectListResult["projects"][number] = {
      projectId: "P",
      projectDisplayName: "Project P",
      projectRootPath: "/repo",
      projectKind: "git",
    };
    const project = normalizeProjectDescriptor(projectEntry);
    const workspaceEntries: WorkspaceFetchResult["entries"] = ["A", "B"].map((id) => ({
      id,
      projectId: "P",
      projectDisplayName: "Project P",
      projectRootPath: "/repo",
      workspaceDirectory: `/repo/${id}`,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: id,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    }));
    const workspaces = workspaceEntries.map(normalizeWorkspaceDescriptor);
    const cursor = { generation: "g", afterSeq: 7 };
    cache.replaceDirectoryBaseline(serverId, {
      agents: new Map(),
      projects: new Map([[project.projectId, project]]),
      workspaces: new Map(
        (damaged ? [] : workspaces).map((workspace) => [workspace.id, workspace]),
      ),
      checkpoint: { projects: cursor, workspaces: cursor, agents: cursor },
    });
    await cache.flush();
    if (damaged) {
      await storage.apply({
        deletes: [],
        upserts: [
          {
            serverId,
            kind: "checkpoint",
            id: "singleton",
            payload: JSON.stringify({ projects: cursor, workspaces: cursor, agents: cursor }),
          },
        ],
      });
    }

    // The host keeps A/B unchanged. A current cursor legitimately receives no rows.
    class UnchangedDirectoryClient extends FakeDirectoryClient {
      readonly workspaceSyncRequests: unknown[] = [];
      override async fetchWorkspaces(
        options?: Parameters<DaemonClient["fetchWorkspaces"]>[0],
      ): Promise<WorkspaceFetchResult> {
        this.fetchWorkspacesCalls += 1;
        this.lastWorkspaceOptions = options;
        this.workspaceSyncRequests.push(options?.sync);
        const changes = options?.sync?.generation === "g" && options.sync.afterSeq === 7;
        return {
          requestId: "workspaces",
          entries: changes ? [] : [workspaceEntries[options?.page?.cursor ? 1 : 0]],
          emptyProjects: [],
          pageInfo: {
            hasMore: !changes && !options?.page?.cursor,
            nextCursor: !changes && !options?.page?.cursor ? "page-2" : null,
            prevCursor: null,
          },
          sync: {
            generation: "g",
            headSeq: 7,
            mode: changes ? "changes" : "snapshot",
            removals: [],
          },
        };
      }
    }
    const client = new UnchangedDirectoryClient();
    const releaseAgents = client.holdAgentFetch();
    const releaseProjects = client.holdProjectFetch();
    const projectResult: ProjectListResult = {
      requestId: "projects",
      projects: [projectEntry],
      sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
    };
    client.projectResult = projectResult;
    const callbacks = {
      onAgentStoppedRunning: () => {},
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    };
    const directory = new DirectorySync(serverId, callbacks, cache);
    const publishServerInfo = () => {
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
      });
    };
    const initializeSession = (ready = true) => {
      useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
      if (ready) publishServerInfo();
    };
    const connection = {
      client: client as unknown as DaemonClient,
      status: "online" as const,
      source: { clientGeneration: 1, connectionEpoch: 1 },
    };
    initializeSession(timing !== "before-metadata");
    directory.connectionChanged(connection);
    const visibleIds = () =>
      [...useSessionStore.getState().sessions[serverId].workspaces.keys()].sort();
    let restarted: DirectorySync | undefined;
    const restartedCache = reopen();
    try {
      if (cacheFirst) await directory.restoreCachedDirectory();
      directory.setAgentRouteDemand(["agent"]);
      if (timing === "before-metadata") {
        await directory.restoreCachedDirectory();
        publishServerInfo();
      }
      await expect.poll(() => client.listProjectsCalls).toBe(1);
      await expect.poll(() => client.fetchAgentsCalls).toBe(1);
      directory.setDemand({}, true);
      await directory.restoreCachedDirectory();
      expect(visibleIds()).toEqual(damaged ? [] : ["A", "B"]);

      releaseProjects(projectResult);
      releaseAgents({
        requestId: "agents",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: {
          generation: "g",
          headSeq: 7,
          mode: cacheFirst ? "changes" : "snapshot",
          removals: [],
        },
      });
      await directory.refreshDemand();
      expect(client.lastProjectOptions).toEqual({ sync: cacheFirst ? cursor : {} });
      expect(client.workspaceSyncRequests).toEqual(cacheFirst ? [cursor] : [{}, {}]);
      expect.soft(visibleIds(), "after overlapping refresh").toEqual(["A", "B"]);
      await cache.flush();
      expect([...(await cache.readDirectory(serverId)).workspaces.keys()].sort()).toEqual([
        "A",
        "B",
      ]);

      await directory.refreshAll();
      await cache.flush();
      directory.dispose();
      useSessionStore.getState().clearSession(serverId);
      restartedCache.setHosts([serverId]);
      const persisted = await restartedCache.readDirectory(serverId);
      expect(persisted.checkpoint?.workspaces).toEqual(cursor);
      expect
        .soft([...persisted.workspaces.keys()].sort(), "persisted baseline")
        .toEqual(["A", "B"]);
      initializeSession();
      restarted = new DirectorySync(serverId, callbacks, restartedCache);
      restarted.connectionChanged(connection);
      await restarted.refreshAll();
      expect.soft(visibleIds(), "after restart and refresh").toEqual(["A", "B"]);
      const beforeUpdate = visibleIds();
      client.emit({
        type: "workspace_update",
        payload: { kind: "upsert", workspace: workspaceEntries[0], generation: "g", seq: 8 },
      });
      expect(visibleIds()).toEqual([...new Set([...beforeUpdate, "A"])].sort());
      client.emit({
        type: "workspace_update",
        payload: { kind: "upsert", workspace: workspaceEntries[1], generation: "g", seq: 9 },
      });
      expect(visibleIds()).toEqual(["A", "B"]);
    } finally {
      directory.dispose();
      restarted?.dispose();
      await cache.flush();
      await restartedCache.flush();
      database.close();
    }
  },
);

describe("agent directory pagination and stale cursor recovery", () => {
  it("paginates cold agent bootstrap in bounded pages without sending an empty sync cursor", async () => {
    const serverId = "cold-agent-paginated";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const directory = new DirectorySync(serverId, {
      onAgentStoppedRunning: () => undefined,
      markAgentLoading: () => undefined,
      markAgentReady: () => undefined,
      markAgentError: () => undefined,
    });
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    await directory.refreshAgents({ subscribe: {} });

    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 100 },
    });
    expect(client.lastAgentOptions).not.toHaveProperty("sync");
    directory.dispose();
  });

  it("skips a stale cached agent cursor when live workspace sync reports a newer generation", async () => {
    const serverId = "stale-agent-generation";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseWorkspaces = client.holdWorkspaceFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: {
            agents: { generation: "old-gen", afterSeq: 9 },
            workspaces: { generation: "old-gen", afterSeq: 2 },
          },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true, projectList: true },
    });

    const workspaceRefresh = directory.refreshWorkspaces({ subscribe: true });
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    releaseWorkspaces({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "new-gen", headSeq: 3, mode: "snapshot", removals: [] },
    });
    await workspaceRefresh;
    await directory.refreshAgents({ subscribe: {} });

    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 100 },
    });
    expect(client.lastAgentOptions).not.toHaveProperty("sync");
    directory.dispose();
  });

  it("avoids sending a stale cached agent cursor during concurrent refreshAll", async () => {
    const serverId = "concurrent-stale-agent-generation";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseWorkspaces = client.holdWorkspaceFetch();
    const writes: Array<{ checkpoint?: DirectoryCheckpoint }> = [];
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: {
            agents: { generation: "old-gen", afterSeq: 9 },
            workspaces: { generation: "old-gen", afterSeq: 2 },
          },
        }),
        commitDirectoryMutations: (_id, _mutations, checkpoint) => {
          writes.push({ checkpoint });
        },
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true, projectList: true },
    });

    const refresh = directory.refreshAll();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    // Agent fetch must wait for workspace page 1 generation before using the cached cursor.
    expect(client.fetchAgentsCalls).toBe(0);

    releaseWorkspaces({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "new-gen", headSeq: 3, mode: "snapshot", removals: [] },
    });
    await refresh;

    expect(client.fetchAgentsCalls).toBe(1);
    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 100 },
    });
    expect(client.lastAgentOptions).not.toHaveProperty("sync");
    // Stale agent cursor should be cleared once the paginated snapshot commits.
    expect(writes.at(-1)?.checkpoint?.agents).toBeUndefined();
    directory.dispose();
  });

  it("paginates across multiple cold pages in bounded pages without sync or duplicate subscribe", async () => {
    const serverId = "cold-multi-page";
    serverIds.add(serverId);
    const seenQueries: unknown[] = [];
    class MultiPageClient extends FakeDirectoryClient {
      override async fetchAgents(options?: unknown): Promise<AgentFetchResult> {
        this.fetchAgentsCalls += 1;
        this.lastAgentOptions = options;
        seenQueries.push(options);
        if (this.fetchAgentsCalls === 1) {
          return {
            requestId: "agents-1",
            entries: [
              {
                agent: projectAgentSnapshot(createAgent(serverId, "agent-1")),
                project: deriveProjectPlacementFromCwd("/repo"),
              },
            ],
            pageInfo: { hasMore: true, nextCursor: "cursor-2", prevCursor: null },
          };
        }
        return {
          requestId: "agents-2",
          entries: [
            {
              agent: projectAgentSnapshot(createAgent(serverId, "agent-2")),
              project: deriveProjectPlacementFromCwd("/repo"),
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: "cursor-2" },
        };
      }
    }
    const client = new MultiPageClient();
    const directory = new DirectorySync(serverId, {
      onAgentStoppedRunning: () => undefined,
      markAgentLoading: () => undefined,
      markAgentReady: () => undefined,
      markAgentError: () => undefined,
    });
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    await directory.refreshAgents({ subscribe: {} });

    expect(seenQueries).toEqual([
      {
        scope: "active",
        sort: [{ key: "updated_at", direction: "desc" }],
        subscribe: {},
        page: { limit: 100 },
      },
      {
        scope: "active",
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 100, cursor: "cursor-2" },
      },
    ]);
    expect(
      Array.from(useSessionStore.getState().sessions[serverId]?.agents.keys() ?? []).sort(),
    ).toEqual(["agent-1", "agent-2"]);
    directory.dispose();
  });

  it("does not blacklist a healthy agent sync cursor when an overlapping refresh supersedes it", async () => {
    const serverId = "overlapping-agent-sync";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseFirst = client.holdAgentFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: {
            agents: { generation: "healthy-gen", afterSeq: 5 },
          },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    const first = directory.refreshAgents({ subscribe: {} });
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    const releaseSecond = client.holdAgentFetch();
    const second = directory.refreshAgents({ subscribe: {} });
    await expect.poll(() => client.fetchAgentsCalls).toBe(2);
    releaseFirst({
      requestId: "agents-stale",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await expect(first).rejects.toThrow();
    releaseSecond({
      requestId: "agents-second",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "healthy-gen", headSeq: 6, mode: "changes", removals: [] },
    });
    await second;

    // A third refresh on the same healthy generation should still reuse the updated cursor.
    await directory.refreshAgents({ subscribe: {} });
    expect(client.lastAgentOptions).toMatchObject({
      sync: { generation: "healthy-gen", afterSeq: 6 },
    });
    directory.dispose();
  });

  it("rejects an agent sync cursor generation that disconnects in flight so reconnect paginates cleanly", async () => {
    const serverId = "failed-agent-sync-recovery";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseFirst = client.holdAgentFetch();
    const directory = new DirectorySync(
      serverId,
      {
        onAgentStoppedRunning: () => undefined,
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: {
            agents: { generation: "stale-gen", afterSeq: 5 },
          },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    const firstAttempt = directory.refreshAgents({ subscribe: {} });
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    expect(client.lastAgentOptions).toMatchObject({
      sync: { generation: "stale-gen", afterSeq: 5 },
    });

    // Simulate the socket dropping while waiting on the oversized sync response.
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    releaseFirst({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await expect(firstAttempt).rejects.toThrow();

    // Reconnect: the rejected generation must not be sent again; paginate instead.
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 3 },
    });
    await directory.refreshAgents({ subscribe: {} });

    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 100 },
    });
    expect(client.lastAgentOptions).not.toHaveProperty("sync");
    directory.dispose();
  });
});

describe("DirectorySync summary projection, pagination, lean timeline, and cold startup", () => {
  function createDetailedAgentFixture(serverId: string) {
    return {
      ...createAgent(serverId, "agent-1"),
      updatedAt: new Date("2026-11-30T10:00:00.000Z"),
      journal: [
        {
          id: "j-1",
          sequence: 1,
          timestamp: "2026-11-30T09:59:00.000Z",
          text: "Hydrated journal entry.",
        },
      ],
      questions: [
        {
          id: "q-open",
          question: "Open question?",
          why: "Blocks work",
          blocks: ["t-1"],
          recommendedDefault: "yes",
          status: "open" as const,
          askedAt: "2026-11-30T09:58:00.000Z",
          askedBy: "agent-1",
        },
        {
          id: "q-closed",
          question: "Closed question?",
          why: "Already answered",
          blocks: [],
          recommendedDefault: "no",
          status: "answered" as const,
          answer: "no",
          answeredAt: "2026-11-30T09:57:00.000Z",
          askedAt: "2026-11-30T09:56:00.000Z",
          askedBy: "agent-1",
        },
      ],
      tasks: [
        {
          id: "t-1",
          text: "Build summary projection",
          completed: false,
          status: "in_progress" as const,
          description: "Detailed task instructions",
          activeForm: "Building summary projection",
          owner: "worker-1",
          blockedBy: ["t-0"],
          metadata: { pr: 42 },
        },
      ],
    };
  }

  function createSummarySnapshotFixture(fullAgent: ReturnType<typeof createDetailedAgentFixture>) {
    return {
      ...projectAgentSnapshot(fullAgent),
      journal: undefined,
      questions: fullAgent.questions.filter((q) => q.status === "open"),
      tasks: [
        {
          id: "t-1",
          text: "Build summary projection",
          completed: false,
          status: "in_progress" as const,
          owner: "worker-1",
        },
      ],
    };
  }

  it("requests projection=summary only when agentDirectorySummary is advertised and preserves hydrated detail on snapshots and deltas", async () => {
    const serverId = "summary-projection-test";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);

    // Without capability, projection is omitted.
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true },
    });
    await directory.refreshAgents({ subscribe: {} });
    expect(client.lastAgentOptions).not.toHaveProperty("projection");

    // With capability, projection="summary" is sent on directory fetches.
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: {
        directorySync: true,
        directorySyncPagination: true,
        agentDirectorySummary: true,
      },
    });

    const running = {
      id: "watch",
      kind: "monitor",
      title: "Watch build",
      status: "running",
      startedAt: "2026-11-30T10:00:00.000Z",
    };
    const fullAgent = { ...createDetailedAgentFixture(serverId), backgroundWork: [running] };
    const summarySnapshotPayload = createSummarySnapshotFixture(fullAgent);
    expect(summarySnapshotPayload.backgroundWork).toEqual([running]);
    directory.acceptAgent(fullAgent);

    // A same-updatedAt summary snapshot preserves hydrated detail (no flicker) while marking
    // isSummary=true so open views re-hydrate mutations that do not advance agent.updatedAt.
    const releaseAgents = client.holdAgentFetch();
    const refresh = directory.refreshAgents({ subscribe: {} });
    await expect.poll(() => client.observeAgentsCalls).toBe(2);
    expect(client.lastAgentOptions).toMatchObject({ projection: "summary" });
    releaseAgents({
      requestId: "agents-summary",
      entries: [
        {
          agent: { ...summarySnapshotPayload, backgroundWork: [] },
          project: deriveProjectPlacementFromCwd("/repo"),
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g-1", headSeq: 1, mode: "snapshot", removals: [] },
    });
    await refresh;

    const afterSnapshot = useSessionStore.getState().sessions[serverId].agents.get("agent-1")!;
    // Background work is complete even on a summary. Never carry forward stale rows.
    expect(afterSnapshot.backgroundWork).toEqual([]);
    expect(afterSnapshot.journal).toEqual(fullAgent.journal);
    expect(afterSnapshot.questions?.map((q) => q.id)).toEqual(["q-open", "q-closed"]);
    expect(afterSnapshot.tasks?.[0]?.description).toBe("Detailed task instructions");
    expect(afterSnapshot.tasks?.[0]?.metadata).toEqual({ pr: 42 });
    expect(afterSnapshot.isSummary).toBe(true);
    expect(afterSnapshot.summaryRevision).toBe(1);

    // A live summary agent_update preserves hydrated detail while bumping summaryRevision.
    client.emit({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: {
          ...summarySnapshotPayload,
          backgroundWork: [{ ...running, status: "completed" }],
          updatedAt: "2026-11-30T10:01:00.000Z",
          tasks: [
            {
              id: "t-1",
              text: "Build summary projection",
              completed: true,
              status: "completed" as const,
              owner: "worker-1",
            },
          ],
        },
        project: deriveProjectPlacementFromCwd("/repo"),
        generation: "g-1",
        seq: 2,
      },
    });
    const afterDelta = useSessionStore.getState().sessions[serverId].agents.get("agent-1")!;
    expect(afterDelta.backgroundWork).toEqual([{ ...running, status: "completed" }]);
    expect(afterDelta.journal).toEqual(fullAgent.journal);
    expect(afterDelta.questions?.map((q) => q.id)).toEqual(["q-open", "q-closed"]);
    expect(afterDelta.tasks?.[0]?.completed).toBe(true);
    expect(afterDelta.tasks?.[0]?.description).toBe("Detailed task instructions");
    expect(afterDelta.isSummary).toBe(true);
    expect(afterDelta.summaryRevision).toBe(2);

    // Hydrating full detail clears isSummary.
    directory.acceptAgent({
      ...createDetailedAgentFixture(serverId),
      updatedAt: new Date("2026-11-30T10:01:00.000Z"),
      journal: [
        ...fullAgent.journal,
        {
          id: "j-2",
          sequence: 2,
          timestamp: "2026-11-30T10:01:00.000Z",
          text: "Fresh journal entry.",
        },
      ],
    });
    const afterFull = useSessionStore.getState().sessions[serverId].agents.get("agent-1")!;
    expect(afterFull.backgroundWork).toBeUndefined();
    expect(afterFull.isSummary).toBeUndefined();
    expect(afterFull.journal).toHaveLength(2);
    directory.dispose();
  });

  it("marks changed same-updatedAt entries as summary on incremental catch-up while keeping untouched agents hydrated", async () => {
    const serverId = "summary-changes-catchup";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: {
        directorySync: true,
        directorySyncPagination: true,
        agentDirectorySummary: true,
      },
    });

    const fullAgent = createDetailedAgentFixture(serverId);
    const untouchedAgent = {
      ...createAgent(serverId, "agent-untouched"),
      updatedAt: new Date("2026-11-30T09:00:00.000Z"),
      journal: [
        {
          id: "j-untouched",
          sequence: 1,
          timestamp: "2026-11-30T09:00:00.000Z",
          text: "Untouched journal.",
        },
      ],
    };
    const summarySnapshotPayload = createSummarySnapshotFixture(fullAgent);
    directory.acceptAgent(fullAgent);
    directory.acceptAgent(untouchedAgent);

    const releaseChanges = client.holdAgentFetch();
    const catchUp = directory.refreshAgents({ subscribe: {} });
    await expect.poll(() => client.observeAgentsCalls).toBe(1);
    releaseChanges({
      requestId: "agents-changes",
      entries: [
        {
          agent: summarySnapshotPayload,
          project: deriveProjectPlacementFromCwd("/repo"),
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g-1", headSeq: 2, mode: "changes", removals: [] },
    });
    await catchUp;

    const afterChanges = useSessionStore.getState().sessions[serverId].agents.get("agent-1")!;
    const afterUntouched = useSessionStore
      .getState()
      .sessions[serverId].agents.get("agent-untouched")!;
    expect(afterChanges.journal).toEqual(fullAgent.journal);
    expect(afterChanges.isSummary).toBe(true);
    expect(afterChanges.summaryRevision).toBe(1);
    expect(afterUntouched.isSummary).toBeUndefined();
    expect(afterUntouched.journal).toEqual(untouchedAgent.journal);
    directory.dispose();
  });

  it("carries the baseline sync cursor across multi-page directory sync snapshots and skips workspace generation wait when directorySyncPagination is advertised", async () => {
    const serverId = "paginated-directory-sync";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: {
        directorySync: true,
        directorySyncPagination: true,
        agentDirectorySummary: true,
      },
    });

    const seenQueries: Array<Record<string, unknown>> = [];
    const originalFetchAgents = client.fetchAgents.bind(client);
    client.fetchAgents = async (options?: unknown) => {
      const query = (options ?? {}) as Record<string, unknown>;
      seenQueries.push(query);
      const cursor = (query.page as { cursor?: string } | undefined)?.cursor;
      if (!cursor) {
        return {
          requestId: "page-1",
          entries: [
            {
              agent: projectAgentSnapshot(createAgent(serverId, "agent-1")),
              project: deriveProjectPlacementFromCwd("/repo"),
            },
          ],
          pageInfo: { hasMore: true, nextCursor: "dsync1:page-2", prevCursor: null },
          sync: { generation: "g-page", headSeq: 2, mode: "snapshot", removals: [] },
        };
      }
      return {
        requestId: "page-2",
        entries: [
          {
            agent: projectAgentSnapshot(createAgent(serverId, "agent-2")),
            project: deriveProjectPlacementFromCwd("/repo"),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: cursor },
        sync: { generation: "g-page", headSeq: 2, mode: "snapshot", removals: [] },
      };
    };

    try {
      await directory.refreshAgents({ subscribe: {}, page: { limit: 1 } });
      expect(seenQueries).toHaveLength(2);
      expect(seenQueries[0]).toMatchObject({
        sync: {},
        projection: "summary",
        page: { limit: 1 },
      });
      expect(seenQueries[1]).toMatchObject({
        sync: {},
        projection: "summary",
        page: { limit: 1, cursor: "dsync1:page-2" },
      });
      const agentIds = [...useSessionStore.getState().sessions[serverId].agents.keys()].sort();
      expect(agentIds).toEqual(["agent-1", "agent-2"]);
    } finally {
      client.fetchAgents = originalFetchAgents;
      directory.dispose();
    }
  });

  it("falls back to client.getLastServerInfoMessage features when session store serverInfo is not populated yet", async () => {
    const serverId = "client-server-info-fallback";
    const { client, directory } = createDirectory(serverId);
    client.serverInfoFeatures = {
      directorySync: true,
      directorySyncPagination: true,
      agentDirectorySummary: true,
      timelineOmitAgent: true,
    };
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    // Intentionally omit updateSessionServerInfo to simulate cold-start race.

    await directory.refreshAgents({ subscribe: {} });
    expect(client.lastAgentOptions).toMatchObject({
      projection: "summary",
      sync: {},
    });

    directory.acceptAgent(createAgent(serverId, "agent-1"));
    await directory.fetchTimeline("agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 10 },
      limit: 20,
      projection: "projected",
    });
    expect(client.timelineRequests[0]?.request).toMatchObject({
      direction: "before",
      includeAgent: false,
    });
    directory.dispose();
  });

  it("omits the agent payload on older timeline pages when timelineOmitAgent is advertised", async () => {
    const serverId = "lean-timeline-pagination";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { timelineOmitAgent: true },
    });
    directory.acceptAgent(createAgent(serverId, "agent-1"));

    await directory.fetchTimeline("agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 20 },
      limit: 20,
      projection: "projected",
    });
    await directory.fetchTimeline("agent-1", {
      direction: "tail",
      limit: 20,
      projection: "projected",
    });

    expect(client.timelineRequests[0]?.request).toMatchObject({
      direction: "before",
      includeAgent: false,
    });
    expect(client.timelineRequests[1]?.request).not.toHaveProperty("includeAgent");
    directory.dispose();
  });

  it.each(["agents-first", "projects-first", "workspaces-first"] as const)(
    "dispatches projects, workspaces, and summary agents concurrently during cold refreshAll (%s)",
    async (order) => {
      const serverId = `cold-startup-${order}`;
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: {
          workspaceMultiplicity: true,
          projectList: true,
          directorySync: true,
          directorySyncPagination: true,
          agentDirectorySummary: true,
        },
      });

      const releaseAgents = client.holdAgentFetch();
      const releaseProjects = client.holdProjectFetch();
      const releaseWorkspaces = client.holdWorkspaceFetch();

      const agentsPayload: AgentFetchResult = {
        requestId: "agents",
        entries: [
          {
            agent: projectAgentSnapshot(createAgent(serverId, "agent-cold")),
            project: deriveProjectPlacementFromCwd("/repo/cold"),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g-cold", headSeq: 1, mode: "snapshot", removals: [] },
      };
      const projectsPayload: ProjectListResult = {
        requestId: "projects",
        projects: [
          {
            projectId: "proj-cold",
            projectDisplayName: "Cold Project",
            projectRootPath: "/repo/cold",
            projectKind: "git",
          },
        ],
        sync: { generation: "g-cold", headSeq: 1, mode: "snapshot", removals: [] },
      };
      const workspacesPayload: WorkspaceFetchResult = {
        requestId: "workspaces",
        entries: [createWorkspaceEntry("ws-cold")],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g-cold", headSeq: 1, mode: "snapshot", removals: [] },
      };

      const refresh = directory.refreshAll();
      try {
        // All three cold directory requests are dispatched concurrently before any resolves.
        await expect.poll(() => client.observeAgentsCalls).toBe(1);
        await expect.poll(() => client.listProjectsCalls).toBe(1);
        await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
        expect(client.lastAgentOptions).toMatchObject({ projection: "summary", sync: {} });

        if (order === "agents-first") {
          releaseAgents(agentsPayload);
          releaseProjects(projectsPayload);
          releaseWorkspaces(workspacesPayload);
        } else if (order === "projects-first") {
          releaseProjects(projectsPayload);
          releaseWorkspaces(workspacesPayload);
          releaseAgents(agentsPayload);
        } else {
          releaseWorkspaces(workspacesPayload);
          releaseAgents(agentsPayload);
          releaseProjects(projectsPayload);
        }

        await refresh;
        const session = useSessionStore.getState().sessions[serverId];
        expect(session.agents.has("agent-cold")).toBe(true);
        expect(session.projects.has("proj-cold")).toBe(true);
        expect(session.workspaces.has("ws-cold")).toBe(true);
      } finally {
        releaseAgents(agentsPayload);
        releaseProjects(projectsPayload);
        releaseWorkspaces(workspacesPayload);
        await refresh;
        directory.dispose();
      }
    },
  );
});

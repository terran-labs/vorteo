import type { OwnedSubscription } from "@getpaseo/client";
import type {
  DaemonClient,
  FetchAgentsEntry,
  FetchAgentsOptions,
} from "@getpaseo/client/internal/daemon-client";
import { fetchAgentTimelineOnce } from "@/timeline/fetch-agent-timeline-once";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  selectAgentTimelineState,
  useSessionStore,
  type Agent,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { hotStartCache, type HotStartCaptureInput } from "@/runtime/hot-start-cache";
import type { AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { AgentDirectoryReplica, type AgentLifecycleToken } from "./agent-replica";
import {
  WorkspaceDirectoryReplica,
  type WorkspaceDirectoryDelta,
  type WorkspaceDirectorySnapshot,
} from "./workspace-replica";
import {
  DirectoryTransactionOwner,
  type DirectorySourceToken,
  type DirectoryTransaction,
} from "./transaction";
import { workspaceLabels } from "@/workspace-labels";
import type {
  CachedDirectory,
  CachedWorkspace,
  DirectoryCheckpoint,
  DirectoryCursor,
  DirectoryReplicaMutation,
} from "@/runtime/replica-cache";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";

type FetchAgentsPayload = Awaited<ReturnType<DaemonClient["fetchAgents"]>>;
type FetchWorkspacesPayload = Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>;

const PAGE_LIMIT = 200;
// Keep agent directory pages bounded so cold/stale reconnects never trigger an
// unpaginated full-directory frame that starves heartbeats over Wi-Fi. Each page costs a round
// trip, so a page holds a typical list: 100 threads stay under 500 KB before compression.
const AGENT_PAGE_LIMIT = 100;
const AGENT_SORT: NonNullable<FetchAgentsOptions["sort"]> = [
  { key: "updated_at", direction: "desc" },
];

function resolveAgentNextPage(pageInfo: AgentPageInfo): {
  hasMore: boolean;
  nextCursor: string | null;
} {
  return {
    hasMore: pageInfo.hasMore ?? pageInfo.hasMoreAfter ?? false,
    nextCursor: pageInfo.nextCursor ?? pageInfo.afterCursor ?? null,
  };
}

interface AgentSnapshot {
  entries: FetchAgentsEntry[];
  subscriptionId: string | null;
  summary: boolean;
  syncMode?: "snapshot" | "changes";
  syncCursor?: DirectoryCursor;
  syncRemovals: Array<{ id: string; seq: number }>;
}

interface WorkspaceRefreshSnapshot extends WorkspaceDirectorySnapshot {
  readonly requestCursors: Readonly<Pick<DirectoryCheckpoint, "projects" | "workspaces">>;
}

interface AgentPageInfo {
  hasMore?: boolean;
  hasMoreAfter?: boolean;
  nextCursor?: string | null;
  afterCursor?: string | null;
}

function applyWorkspaceSnapshotPage(
  snapshot: WorkspaceDirectorySnapshot,
  payload: Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>,
  firstPage: boolean,
): void {
  if (firstPage && payload.sync?.mode !== "changes") snapshot.workspaces.clear();
  if (firstPage) (snapshot.syncModes ??= {}).workspaces = payload.sync?.mode ?? "snapshot";
  for (const entry of payload.entries) {
    const workspace = normalizeWorkspaceDescriptor(entry);
    snapshot.workspaces.set(workspace.id, workspace);
    (snapshot.touchedWorkspaceIds ??= new Set()).add(workspace.id);
    (snapshot.touchedProjectIds ??= new Set()).add(workspace.projectId);
  }
  for (const removal of payload.sync?.removals ?? []) {
    snapshot.workspaces.delete(removal.id);
    (snapshot.touchedWorkspaceIds ??= new Set()).add(removal.id);
  }
  if (payload.sync) {
    (snapshot.syncCursors ??= {}).workspaces = {
      generation: payload.sync.generation,
      afterSeq: payload.sync.headSeq,
    };
  }
  for (const entry of payload.emptyProjects ?? []) {
    const project = normalizeProjectDescriptor(entry);
    snapshot.projects.set(project.projectId, project);
    (snapshot.touchedProjectIds ??= new Set()).add(project.projectId);
  }
}

export interface DirectoryConnection {
  client: DaemonClient | null;
  status: "online" | "offline";
  source: DirectorySourceToken;
}

export interface DirectoryCheckpointStorage {
  readAgent(serverId: string, agentId: string): Promise<Agent | undefined>;
  readWorkspace(serverId: string, workspaceId: string): Promise<CachedWorkspace | undefined>;
  readDirectory(serverId: string): Promise<CachedDirectory>;
  commitDirectoryMutations(
    serverId: string,
    mutations: readonly DirectoryReplicaMutation[],
    checkpoint?: DirectoryCheckpoint,
  ): void;
  replaceDirectoryBaseline?(serverId: string, directory: CachedDirectory): void;
  clearStaleAgentMarks?(serverId: string, agentIds?: readonly string[]): void;
}

export interface RefreshAgentDirectoryInput {
  filter?: FetchAgentsOptions["filter"];
  subscribe?: FetchAgentsOptions["subscribe"];
  page?: FetchAgentsOptions["page"];
}

export interface RefreshAgentDirectoryResult {
  agents: Map<string, Agent>;
  subscriptionId: string | null;
}

export class DirectorySync {
  private readonly agentTransactions = new DirectoryTransactionOwner<
    AgentSnapshot,
    AgentDirectoryDelta
  >();
  private readonly workspaceTransactions = new DirectoryTransactionOwner<
    WorkspaceRefreshSnapshot,
    WorkspaceDirectoryDelta
  >();
  private readonly agents: AgentDirectoryReplica;
  private readonly timelineTokens = new WeakMap<
    ReturnType<typeof fetchAgentTimelineOnce>,
    AgentLifecycleToken
  >();
  private readonly workspaces: WorkspaceDirectoryReplica;
  private connection: DirectoryConnection = {
    client: null,
    status: "offline",
    source: { clientGeneration: 0, connectionEpoch: 0 },
  };
  private agentSubscription: OwnedSubscription<FetchAgentsPayload> | null = null;
  private agentSubscriptionIsSummary = false;
  private workspaceSubscription: OwnedSubscription<FetchWorkspacesPayload> | null = null;
  private eventSubscription: ReturnType<DaemonClient["observeEvents"]> | null = null;
  private scriptStatusSubscription: ReturnType<DaemonClient["observeEvents"]> | null = null;
  private readonly abortSessionWaits = new Set<() => void>();
  private cacheLoad: Promise<void> | null = null;
  private cacheAccepted = false;
  private hotStartApplied = false;
  private readonly hotStartCapture: () => HotStartCaptureInput | null;
  private focusedAgentUnsubscribe: (() => void) | null = null;
  private revision = 0;
  private workspaceRevision = 0;
  private readonly routeDemandIds = new Set<string>();
  private readonly fullDemandSources = new Set<object>();
  private readonly scriptStatusDemand = new Map<object, string>();
  private demandRefresh: Promise<void> | null = null;
  private workspaceRetry: ReturnType<typeof setTimeout> | null = null;
  private workspaceRetryDelay = 1000;
  private subscriptionGeneration = 0;
  private satisfiedDemandSource: DirectorySourceToken | null = null;
  private cursors: DirectoryCheckpoint = {};
  private liveWorkspaceGeneration: string | null = null;
  private liveProjectGeneration: string | null = null;
  private workspaceGenerationReady: Promise<void> | null = null;
  private resolveWorkspaceGenerationReady: (() => void) | null = null;
  private readonly rejectedAgentSyncGenerations = new Set<string>();
  private readonly staleCachedAgentIds = new Set<string>();

  constructor(
    private readonly serverId: string,
    private readonly callbacks: {
      onAgentStoppedRunning: (agentId: string) => void;
      markAgentLoading: () => void;
      markAgentReady: () => void;
      markAgentError: (error: string) => void;
      onCriticalSyncSettled?: () => void;
    },
    private readonly checkpoints?: DirectoryCheckpointStorage,
  ) {
    const persist = (mutations: readonly DirectoryReplicaMutation[]) => {
      this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
      this.scheduleHotStartWrite();
    };
    this.agents = new AgentDirectoryReplica(serverId, callbacks.onAgentStoppedRunning, persist);
    this.workspaces = new WorkspaceDirectoryReplica(serverId);
    this.hotStartCapture = () => this.captureHotStartInput();
    if (this.checkpoints) {
      hotStartCache.registerHostCapture(this.serverId, this.hotStartCapture);
      this.focusedAgentUnsubscribe = useSessionStore.subscribe(
        (state) => state.sessions[this.serverId]?.focusedAgentId ?? null,
        (focusedAgentId, previousFocusedAgentId) => {
          if (focusedAgentId && focusedAgentId !== previousFocusedAgentId) {
            this.scheduleHotStartWrite();
          }
        },
      );
      // Seed synchronously at construction time when the session already exists so first render
      // paints cached workspaces, threads, open questions, and active timeline at t=0ms.
      this.seedHotStartSync();
    }
  }

  connectionChanged(connection: DirectoryConnection): boolean {
    const changed =
      this.connection.client !== connection.client ||
      this.connection.source.clientGeneration !== connection.source.clientGeneration ||
      this.connection.source.connectionEpoch !== connection.source.connectionEpoch;
    const wentOffline = this.connection.status === "online" && connection.status === "offline";
    if (!changed && !wentOffline) {
      this.connection = connection;
      return false;
    }
    this.flushAbortedTransactions();
    this.releaseSubscriptions();
    this.releaseScriptStatusEvents();
    workspaceLabels.disconnect(this.serverId);
    this.liveWorkspaceGeneration = null;
    this.liveProjectGeneration = null;
    this.finishWorkspaceGenerationWait();
    this.connection = connection;
    this.abortPendingSessionWaits();
    if (!connection.client || connection.status !== "online") return true;
    if (this.scriptStatusDemand.size > 0) this.observeScriptStatusEvents();
    // Reattach labels here because route-only demand can satisfy the epoch before full demand requests them.
    void this.connectWorkspaceLabels().catch(() => undefined);
    if (this.hasDemand()) void this.requestDemandRefresh().catch(() => undefined);
    return true;
  }

  setDemand(source: object, demanded: boolean): void {
    const wasDemanded = this.fullDemandSources.size > 0;
    if (demanded) this.fullDemandSources.add(source);
    else this.fullDemandSources.delete(source);
    if (!this.hasDemand()) this.releaseSubscriptions();
    if (!wasDemanded && this.fullDemandSources.size > 0) {
      void this.loadCachedDirectory().catch(() => undefined);
      if (this.getOnlineConnection()) void this.requestDemandRefresh().catch(() => undefined);
    }
  }

  setAgentRouteDemand(agentIds: readonly string[]): void {
    const next = new Set(agentIds);
    if (
      next.size === this.routeDemandIds.size &&
      [...next].every((agentId) => this.routeDemandIds.has(agentId))
    ) {
      return;
    }
    this.routeDemandIds.clear();
    for (const agentId of next) this.routeDemandIds.add(agentId);
    if (!this.hasDemand()) this.releaseSubscriptions();
    if (this.routeDemandIds.size > 0 && this.getOnlineConnection()) {
      void this.requestDemandRefresh().catch(() => undefined);
    }
  }

  /**
   * Keeps one workspace's script status live without demanding the directory: a
   * script_status_update subscription, plus one scripts fetch to cover what changed before it.
   */
  setScriptStatusDemand(source: object, workspaceId: string | null): void {
    if (!workspaceId) {
      this.scriptStatusDemand.delete(source);
      if (!this.wantsScriptStatus()) this.releaseScriptStatusEvents();
      return;
    }
    this.scriptStatusDemand.set(source, workspaceId);
    if (!this.getOnlineConnection()) return;
    // A new subscription fetches every demanded workspace once its snapshot lands.
    if (!this.scriptStatusSubscription) this.observeScriptStatusEvents();
    else
      void this.scriptStatusSubscription.ready
        .then(() => this.fetchScriptStatus(workspaceId))
        .catch(() => undefined);
  }

  dispose(): void {
    this.flushAbortedTransactions();
    this.abortPendingSessionWaits();
    this.finishWorkspaceGenerationWait();
    this.focusedAgentUnsubscribe?.();
    this.focusedAgentUnsubscribe = null;
    hotStartCache.unregisterHostCapture(this.serverId, this.hotStartCapture);
    this.scriptStatusDemand.clear();
    this.releaseSubscriptions();
    this.releaseScriptStatusEvents();
    this.fullDemandSources.clear();
    this.routeDemandIds.clear();
    workspaceLabels.disconnect(this.serverId);
  }

  private releaseSubscriptions(): void {
    this.cancelWorkspaceRetry();
    this.workspaceRetryDelay = 1000;
    this.subscriptionGeneration += 1;
    for (const subscription of [
      this.agentSubscription,
      this.workspaceSubscription,
      this.eventSubscription,
    ]) {
      void subscription?.release().catch(() => undefined);
    }
    this.agentSubscription = null;
    this.agentSubscriptionIsSummary = false;
    this.workspaceSubscription = null;
    this.eventSubscription = null;
    this.satisfiedDemandSource = null;
    if (!this.wantsScriptStatus()) this.releaseScriptStatusEvents();
  }

  private releaseScriptStatusEvents(): void {
    void this.scriptStatusSubscription?.release().catch(() => undefined);
    this.scriptStatusSubscription = null;
  }

  private receiveAgentDelta(source: DirectorySourceToken, delta: AgentDirectoryDelta): void {
    this.revision += 1;
    if (this.agentTransactions.record(source, delta)) return;
    this.agents.applyDelta(delta, { summary: this.agentSubscriptionIsSummary });
    this.noteLiveCursor("agents", delta);
    this.persistCheckpoint();
  }

  private receiveWorkspaceDelta(
    source: DirectorySourceToken,
    delta: WorkspaceDirectoryDelta,
  ): void {
    this.revision += 1;
    this.workspaceRevision += 1;
    if (this.workspaceTransactions.record(source, delta)) return;
    this.applyWorkspaceDelta(delta);
    if (delta.kind !== "script_status")
      this.noteLiveCursor(
        "projectId" in delta || "project" in delta ? "projects" : "workspaces",
        delta,
      );
    this.persistCheckpoint();
  }

  private observeDirectoryEvents(): void {
    if (this.eventSubscription) return;
    const { client, source } = this.requireOnline();
    this.eventSubscription = client.observeEvents(["project.update"]);
    this.eventSubscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (!this.isCurrent(client, source)) return;
        if (message.type === "project.update") this.receiveWorkspaceDelta(source, message.payload);
      },
    });
  }

  // Script status has its own subscription so a workspace screen can hold it without the directory.
  private observeScriptStatusEvents(): void {
    if (this.scriptStatusSubscription) return;
    const { client, source } = this.requireOnline();
    this.scriptStatusSubscription = client.observeEvents(["script_status_update"]);
    this.scriptStatusSubscription.subscribe({
      snapshot: () => {
        for (const workspaceId of new Set(this.scriptStatusDemand.values()))
          void this.fetchScriptStatus(workspaceId).catch(() => undefined);
      },
      update: (message) => {
        if (!this.isCurrent(client, source) || message.type !== "script_status_update") return;
        this.receiveWorkspaceDelta(source, { kind: "script_status", update: message.payload });
      },
    });
  }

  private async fetchScriptStatus(workspaceId: string): Promise<void> {
    const { client, source } = this.requireOnline();
    const result = await client.listWorkspaceScripts(workspaceId);
    if (!this.isCurrent(client, source) || result.error || !result.scripts) return;
    this.receiveWorkspaceDelta(source, {
      kind: "script_status",
      update: { workspaceId, scripts: result.scripts },
    });
  }

  private hasDemand(): boolean {
    return this.fullDemandSources.size > 0 || this.routeDemandIds.size > 0;
  }

  private wantsScriptStatus(): boolean {
    return this.hasDemand() || this.scriptStatusDemand.size > 0;
  }

  private requestDemandRefresh(force = false): Promise<void> {
    if (this.demandRefresh) return this.demandRefresh;
    if (!this.hasDemand()) return Promise.resolve();
    if (!this.getOnlineConnection()) {
      return this.fullDemandSources.size > 0 ? this.loadCachedDirectory() : Promise.resolve();
    }
    this.observeDirectoryEvents();
    this.observeScriptStatusEvents();
    const source = this.connection.source;
    const subscriptionGeneration = this.subscriptionGeneration;
    if (
      !force &&
      this.satisfiedDemandSource?.clientGeneration === source.clientGeneration &&
      this.satisfiedDemandSource.connectionEpoch === source.connectionEpoch
    ) {
      return Promise.resolve();
    }
    const refresh =
      this.fullDemandSources.size > 0
        ? this.refreshAll()
        : (() => {
            this.beginWorkspaceGenerationWait();
            return Promise.all([
              this.refreshAgentsInternal({ subscribe: {} }, false),
              this.refreshWorkspacesInternal({ subscribe: true }, false),
            ]).then(() => undefined);
          })();
    this.demandRefresh = refresh
      .then(() => {
        if (this.subscriptionGeneration === subscriptionGeneration) {
          this.satisfiedDemandSource = source;
        }
        this.callbacks.onCriticalSyncSettled?.();
        return undefined;
      })
      .finally(() => {
        this.demandRefresh = null;
        const current = this.connection.source;
        const sourceChanged =
          current.clientGeneration !== source.clientGeneration ||
          current.connectionEpoch !== source.connectionEpoch;
        const subscriptionsReleased = this.subscriptionGeneration !== subscriptionGeneration;
        if (this.hasDemand() && (sourceChanged || subscriptionsReleased)) {
          void this.requestDemandRefresh().catch(() => undefined);
        }
      });
    return this.demandRefresh;
  }

  refreshDemand(): Promise<void> {
    return this.requestDemandRefresh(true);
  }

  async loadCachedAgent(agentId: string): Promise<void> {
    if (!this.checkpoints) return;
    if (useSessionStore.getState().sessions[this.serverId]?.agents.has(agentId)) return;
    const token = this.agents.captureCache(agentId);
    const agent = await this.checkpoints.readAgent(this.serverId, agentId);
    if (!agent) return;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session || session.agents.has(agentId)) return;
    this.agents.commitCachedAgent(token, agent);
  }

  async prepareAgentRoute(agentId: string): Promise<void> {
    await this.loadCachedAgent(agentId);
    const agent = useSessionStore.getState().sessions[this.serverId]?.agents.get(agentId);
    if (agent?.workspaceId) await this.loadCachedWorkspace(agent.workspaceId);
  }

  async prepareWorkspaceRoute(workspaceId: string): Promise<void> {
    await this.loadCachedWorkspace(workspaceId);
  }

  private async loadCachedWorkspace(workspaceId: string): Promise<void> {
    if (!this.checkpoints) return;
    if (useSessionStore.getState().sessions[this.serverId]?.workspaces.has(workspaceId)) return;
    const revision = this.workspaceRevision;
    const cached = await this.checkpoints.readWorkspace(this.serverId, workspaceId);
    if (!cached) return;
    if (this.workspaceRevision !== revision) return;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session) return;
    this.workspaces.commitCachedWorkspace(cached.workspace, cached.project);
  }

  private seedHotStartSync(): void {
    if (this.hotStartApplied || this.cacheAccepted || !this.checkpoints) return;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session) return;
    this.hotStartApplied = true;
    if (session.hasHydratedAgents && session.hasHydratedWorkspaces) return;
    const snapshot = hotStartCache.readHostSync(this.serverId);
    if (!snapshot) return;
    if (!session.hasHydratedAgents && snapshot.agents.size > 0) {
      this.agents.commitHotStart(snapshot.agents);
    }
    if (
      !session.hasHydratedWorkspaces &&
      (snapshot.workspaces.size > 0 || snapshot.projects.size > 0)
    ) {
      this.workspaces.commitHotStart({
        workspaces: snapshot.workspaces,
        projects: snapshot.projects,
      });
    }
    if (snapshot.activeTimeline && snapshot.activeTimeline.items.length > 0) {
      const latest = useSessionStore.getState().sessions[this.serverId];
      const { agentId, items } = snapshot.activeTimeline;
      const timelineState = selectAgentTimelineState(latest, agentId);
      const hasHead = (latest?.agentStreamHead.get(agentId)?.length ?? 0) > 0;
      if (timelineState.status === "cold" && !hasHead) {
        useSessionStore.getState().applyAgentTimelineResponseState(this.serverId, agentId, {
          items,
          head: [],
          range: null,
          older: "none",
          newer: false,
          synchronized: false,
          acknowledgedClientMessageIds: [],
        });
      }
    }
  }

  private selectHotStartActiveTimeline(
    session: NonNullable<ReturnType<typeof useSessionStore.getState>["sessions"][string]>,
  ): HotStartCaptureInput["activeTimeline"] {
    const readCombined = (agentId: string) => {
      const tail = session.agentStreamTail.get(agentId) ?? [];
      const head = session.agentStreamHead.get(agentId) ?? [];
      return head.length > 0 ? [...tail, ...head] : tail;
    };
    const focusedId = session.focusedAgentId;
    const focused = focusedId ? session.agents.get(focusedId) : undefined;
    if (focusedId && focused && !focused.archivedAt) {
      const items = readCombined(focusedId);
      if (items.length > 0) return { agentId: focusedId, items };
    }
    let bestAgentId: string | null = null;
    let bestActivity = -1;
    for (const [agentId, tail] of session.agentStreamTail) {
      if (tail.length === 0) continue;
      const agent = session.agents.get(agentId);
      if (!agent || agent.archivedAt) continue;
      const activity = agent.lastActivityAt.getTime();
      if (activity >= bestActivity) {
        bestActivity = activity;
        bestAgentId = agentId;
      }
    }
    return bestAgentId ? { agentId: bestAgentId, items: readCombined(bestAgentId) } : null;
  }

  private captureHotStartInput(): HotStartCaptureInput | null {
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session) return null;
    const activeTimeline = this.selectHotStartActiveTimeline(session);
    const isEmpty =
      session.workspaces.size === 0 &&
      session.projects.size === 0 &&
      session.agents.size === 0 &&
      !activeTimeline;
    // Never wipe a saved startup copy before the Host has confirmed an empty directory.
    if (isEmpty && !session.hasHydratedWorkspaces && !session.hasHydratedAgents) {
      return null;
    }
    return {
      workspaces: session.workspaces,
      projects: session.projects,
      agents: session.agents,
      focusedAgentId: session.focusedAgentId,
      activeTimeline,
    };
  }

  private scheduleHotStartWrite(): void {
    if (!this.checkpoints) return;
    hotStartCache.scheduleWrite(this.serverId, this.hotStartCapture);
  }

  private loadCachedDirectory(): Promise<void> {
    const checkpoints = this.checkpoints;
    if (!checkpoints) return Promise.resolve();
    this.seedHotStartSync();
    this.cacheLoad ??= (async () => {
      const revision = this.revision;
      const cached = await checkpoints.readDirectory(this.serverId);
      if (this.cacheAccepted) return;
      if (!useSessionStore.getState().sessions[this.serverId]) return;
      const startupOnly = {
        agents: this.agents.commitCached(cached.agents),
        ...this.workspaces.commitCached(cached),
      };
      if (cached.staleAgentIds?.length) {
        for (const agentId of cached.staleAgentIds) this.staleCachedAgentIds.add(agentId);
      }
      if (this.revision === revision) {
        // A row archived just before the app closed can remain in the startup copy after the saved
        // checkpoint moved past it. Changes since then would never remove it; a full list does.
        this.cursors = { ...cached.checkpoint };
        if (startupOnly.agents) delete this.cursors.agents;
        if (startupOnly.workspaces) delete this.cursors.workspaces;
        if (startupOnly.projects) delete this.cursors.projects;
      }
      this.cacheAccepted = true;
    })();
    return this.cacheLoad;
  }

  restoreCachedDirectory(): Promise<void> {
    return this.loadCachedDirectory();
  }

  applyAgentTurnLiveness(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    this.agents.applyTurnLiveness(agentId, transition);
  }

  acceptAgent(agent: Agent): Agent {
    return this.agents.accept(agent);
  }

  async fetchTimeline(
    agentId: string,
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>> {
    const { client } = this.requireOnline();
    const token = this.agents.captureTimeline(agentId);
    const session = useSessionStore.getState().sessions[this.serverId];
    const hasExistingAgent =
      session?.agents.has(agentId) === true || session?.agentDetails.has(agentId) === true;
    // COMPAT(timelineOmitAgent): added 2026-11-30, remove gate after 2027-05-30.
    const shouldOmitAgent =
      request?.direction === "before" &&
      request.includeAgent === undefined &&
      hasExistingAgent &&
      this.supportsTimelineOmitAgent(client);
    const effectiveRequest = shouldOmitAgent ? { ...request, includeAgent: false } : request;
    const pending = fetchAgentTimelineOnce(client, agentId, effectiveRequest);
    // Callers sharing an in-flight response share the directory state from when it started.
    const requestToken = this.timelineTokens.get(pending) ?? token;
    this.timelineTokens.set(pending, requestToken);
    const page = await pending;
    if (page.agent && this.agents.submitTimelineAgent(requestToken, page.agent)) {
      this.revision += 1;
      this.persistCheckpoint();
    }
    return page;
  }

  async refreshAgents(
    input: RefreshAgentDirectoryInput = {},
  ): Promise<RefreshAgentDirectoryResult> {
    return this.refreshAgentsInternal(input, true);
  }

  private async refreshAgentsInternal(
    input: RefreshAgentDirectoryInput,
    loadDirectoryCache: boolean,
  ): Promise<RefreshAgentDirectoryResult> {
    if (loadDirectoryCache) {
      this.primeAgentTransactionForCacheLoad();
      await this.loadCachedDirectory();
    }
    const onlineConnection = this.getOnlineConnection();
    if (!onlineConnection) {
      this.callbacks.markAgentReady();
      return {
        agents: new Map(useSessionStore.getState().sessions[this.serverId]?.agents),
        subscriptionId: null,
      };
    }
    const { client, source } = onlineConnection;
    const transaction = this.agentTransactions.begin(source, () => ({
      entries: [],
      subscriptionId: null,
      summary: false,
      syncRemovals: [],
    }));
    this.callbacks.markAgentLoading();
    try {
      await this.waitForSession(client, source);
      await this.fetchAgents(client, source, transaction, input);
      if (!this.isCurrent(client, source) || !this.hasMatchingSession(client, source)) {
        throw new DirectoryRefreshSupersededError("agent completion no longer current");
      }
      const completion = this.agentTransactions.complete(transaction);
      if (completion.kind === "stale") {
        throw new DirectoryRefreshSupersededError("agent completion was superseded");
      }
      this.revision += 1;
      const staleRefreshIds = this.reconcileStaleCachedAgentIds(
        completion.snapshot,
        completion.deltas,
      );
      const agents = this.commitAgentSnapshot(completion.snapshot, completion.deltas);
      this.persistAgentCursors(completion.snapshot, completion.deltas);
      this.persistCheckpoint();
      this.callbacks.markAgentReady();
      if (staleRefreshIds.length > 0) {
        void this.refreshStaleCachedAgents(client, source, staleRefreshIds);
      }
      return { agents, subscriptionId: completion.snapshot.subscriptionId };
    } catch (error) {
      const deltas = this.agentTransactions.fail(transaction);
      if (deltas)
        for (const delta of deltas)
          this.agents.applyDelta(delta, { summary: this.agentSubscriptionIsSummary });
      if (!(error instanceof DirectoryRefreshSupersededError)) {
        this.callbacks.markAgentError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  private cancelWorkspaceRetry(): void {
    if (this.workspaceRetry !== null) clearTimeout(this.workspaceRetry);
    this.workspaceRetry = null;
  }

  private retryInitialWorkspaceFetch(): void {
    if (!this.hasDemand()) return;
    if (useSessionStore.getState().sessions[this.serverId]?.hasHydratedWorkspaces) return;

    // Retry only the failed directory. A healthy agent subscription can stay in place.
    this.workspaceRetry = setTimeout(() => {
      this.workspaceRetry = null;
      void this.refreshWorkspacesInternal({ subscribe: true }, false).catch(() => undefined);
    }, this.workspaceRetryDelay);
    this.workspaceRetryDelay = Math.min(this.workspaceRetryDelay * 2, 30_000);
  }

  async refreshWorkspaces(input?: { subscribe?: boolean }): Promise<void> {
    return this.refreshWorkspacesInternal(input, true);
  }

  private async refreshWorkspacesInternal(
    input: { subscribe?: boolean } | undefined,
    loadDirectoryCache: boolean,
  ): Promise<void> {
    if (loadDirectoryCache) await this.loadCachedDirectory();
    const onlineConnection = this.getOnlineConnection();
    if (!onlineConnection) {
      this.finishWorkspaceGenerationWait();
      return;
    }
    const { client, source } = onlineConnection;
    this.cancelWorkspaceRetry();
    const transaction = this.workspaceTransactions.begin(source, () => {
      const baseline = this.workspaces.snapshot();
      return {
        workspaces: new Map(baseline.workspaces),
        projects: new Map(baseline.projects),
        // Cache hydration can advance the live replica while these requests await responses.
        // Every page must use the cursors belonging to the maps captured here.
        requestCursors: { ...this.cursors },
        syncCursors: {},
        syncModes: {},
        touchedWorkspaceIds: new Set(),
        touchedProjectIds: new Set(),
      };
    });
    try {
      await this.waitForSessionMetadata(client, source);
      const serverInfo = useSessionStore.getState().sessions[this.serverId]?.serverInfo;
      const supportsProjectList = serverInfo?.features?.projectList === true;
      const supportsDirectorySync = serverInfo?.features?.directorySync === true;
      if (!supportsProjectList) {
        transaction.snapshot.projects.clear();
      }
      // COMPAT(emptyProjectDirectory): added in v0.11.0, remove after 2027-04-06 once daemon floor advertises projectList.
      // Legacy sequence responses omit emptyProjects, the only registry channel on those hosts.
      const supportsWorkspaceDirectorySync = supportsDirectorySync && supportsProjectList;
      const projectsReady = supportsProjectList
        ? this.fetchProjectSnapshot(client, source, transaction, supportsDirectorySync)
        : Promise.resolve();
      await Promise.all([
        projectsReady,
        this.fetchWorkspaceSnapshot(
          client,
          source,
          transaction,
          input?.subscribe === true,
          supportsWorkspaceDirectorySync,
          projectsReady,
        ),
      ]);
      if (!supportsProjectList) {
        this.buildLegacyProjectSnapshot(transaction.snapshot);
        (transaction.snapshot.syncModes ??= {}).projects =
          transaction.snapshot.syncModes?.workspaces;
      }
      this.completeWorkspaceRefresh(client, source, transaction);
      this.workspaceRetryDelay = 1000;
    } catch (error) {
      const deltas = this.workspaceTransactions.fail(transaction);
      if (deltas) {
        for (const delta of deltas) this.applyWorkspaceDelta(delta);
        if (this.isCurrent(client, source)) this.retryInitialWorkspaceFetch();
      }
      throw error;
    } finally {
      this.finishWorkspaceGenerationWait();
    }
  }

  private async fetchWorkspaceSnapshot(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
    initialSubscribe: boolean,
    supportsDirectorySync: boolean,
    projectsReady: Promise<void>,
  ): Promise<void> {
    let cursor: string | null = null;
    let subscribe = initialSubscribe;
    while (true) {
      const query: Parameters<DaemonClient["observeWorkspaces"]>[0] = {
        ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
        sort: [{ key: "activity_at", direction: "desc" }],
        page: cursor ? { limit: PAGE_LIMIT, cursor } : { limit: PAGE_LIMIT },
        ...(supportsDirectorySync
          ? { sync: transaction.snapshot.requestCursors.workspaces ?? {} }
          : {}),
      };
      let payload: FetchWorkspacesPayload;
      if (subscribe) {
        void this.workspaceSubscription?.release().catch(() => undefined);
        const subscription = client.observeWorkspaces(query);
        this.workspaceSubscription = subscription;
        subscription.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "workspace_update" && this.isCurrent(client, source))
              this.receiveWorkspaceDelta(source, message.payload);
          },
        });
        payload = await subscription.ready;
      } else payload = await client.fetchWorkspaces(query);
      if (this.isCurrent(client, source) && payload.sync?.generation) {
        this.liveWorkspaceGeneration = payload.sync.generation;
      }
      this.finishWorkspaceGenerationWait();
      // Fetch both directories together, but apply the project baseline before the
      // workspace page's empty-project overlays, regardless of response order.
      await projectsReady;
      this.assertWorkspaceTransactionCurrent(client, source, transaction);
      applyWorkspaceSnapshotPage(transaction.snapshot, payload, cursor === null);
      if (!payload.pageInfo.hasMore || !payload.pageInfo.nextCursor) return;
      cursor = payload.pageInfo.nextCursor;
      subscribe = false;
    }
  }

  private buildLegacyProjectSnapshot(snapshot: WorkspaceDirectorySnapshot): void {
    for (const workspace of snapshot.workspaces.values()) {
      if (!snapshot.projects.has(workspace.projectId)) {
        const project = legacyProjectDescriptorFromWorkspace(workspace);
        snapshot.projects.set(project.projectId, project);
      }
    }
  }

  async refreshAll(): Promise<void> {
    this.beginWorkspaceGenerationWait();
    await Promise.all([
      this.refreshAgents({ subscribe: {} }),
      this.refreshWorkspaces({ subscribe: true }),
    ]);
    this.checkpoints?.replaceDirectoryBaseline?.(this.serverId, {
      agents: this.agents.snapshot(),
      ...this.workspaces.snapshot(),
      checkpoint: this.cursors,
    });
    this.scheduleHotStartWrite();
    if (this.getOnlineConnection()) await this.connectWorkspaceLabels();
  }

  async connectWorkspaceLabels(): Promise<void> {
    const { client } = this.requireOnline();
    const serverInfo = client.getLastServerInfoMessage();
    await workspaceLabels.connect({
      serverId: this.serverId,
      client,
      supportsWorkspaceLabels: serverInfo?.features?.workspaceLabels === true,
    });
  }

  acceptWorkspaces(workspaces: readonly WorkspaceDescriptor[]): void {
    const mutations = this.workspaces.acceptWorkspaces(workspaces);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    if (mutations.length > 0) this.scheduleHotStartWrite();
  }

  archiveAgent(agentId: string, archivedAt: string): void {
    this.agents.archive(agentId, archivedAt);
  }

  removeAgent(agentId: string): void {
    this.agents.remove(agentId);
  }

  acceptProject(project: ProjectDescriptor): void {
    const mutations = this.workspaces.acceptProject(project);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    if (mutations.length > 0) this.scheduleHotStartWrite();
  }

  removeWorkspace(workspaceId: string): void {
    const mutations = this.workspaces.removeWorkspaceSnapshot(workspaceId);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    if (mutations.length > 0) this.scheduleHotStartWrite();
  }

  markWorkspacesHydrated(hydrated: boolean): void {
    useSessionStore.getState().setHasHydratedWorkspaces(this.serverId, hydrated);
  }

  private resolveAgentSyncCursor(includeBackground: boolean): DirectoryCursor | undefined {
    const saved = this.readCursors().agents;
    // Never send an empty `{}` sync cursor on cold bootstrap: daemons disable pagination for
    // sequenced agent sync and emit the entire agent directory in one unpaginated frame.
    if (!saved?.generation) return undefined;
    if (this.rejectedAgentSyncGenerations.has(saved.generation)) return undefined;
    if (this.liveWorkspaceGeneration && saved.generation !== this.liveWorkspaceGeneration) {
      return undefined;
    }
    if (this.liveProjectGeneration) {
      const expected = includeBackground
        ? `${this.liveProjectGeneration}:background`
        : this.liveProjectGeneration;
      if (saved.generation !== expected) return undefined;
    }
    return saved;
  }

  private rejectAgentSyncCursor(generation: string): void {
    this.rejectedAgentSyncGenerations.add(generation);
    if (this.cursors.agents?.generation !== generation) return;
    const { agents: _dropped, ...rest } = this.cursors;
    this.cursors = rest;
    this.persistCheckpoint();
  }

  private async fetchAgentsPage(
    client: DaemonClient,
    source: DirectorySourceToken,
    query: Omit<FetchAgentsOptions, "subscribe">,
    subscribe: RefreshAgentDirectoryInput["subscribe"],
    useSummary: boolean,
  ): Promise<FetchAgentsPayload> {
    if (!subscribe) return client.fetchAgents(query);
    if (subscribe.subscriptionId) throw new Error("Subscription IDs are assigned by the host");
    void this.agentSubscription?.release().catch(() => undefined);
    const subscription = client.observeAgents(query);
    this.agentSubscription = subscription;
    this.agentSubscriptionIsSummary = useSummary;
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "agent_update" && this.isCurrent(client, source))
          this.receiveAgentDelta(source, message.payload);
      },
    });
    return subscription.ready;
  }

  private buildAgentPageQuery(
    input: RefreshAgentDirectoryInput,
    includeBackground: boolean,
    cursor: string | null,
    syncCursor: DirectoryCursor | Record<string, never> | undefined,
    projection?: "summary",
  ): Omit<FetchAgentsOptions, "subscribe"> {
    const limit = input.page?.limit ?? AGENT_PAGE_LIMIT;
    return {
      ...(input.filter ? { filter: input.filter } : { scope: "active" as const }),
      ...(includeBackground ? { includeBackground: true } : {}),
      sort: AGENT_SORT,
      page: cursor ? { limit, cursor } : { limit },
      ...(syncCursor ? { sync: syncCursor } : {}),
      ...(projection ? { projection } : {}),
    };
  }

  private beginWorkspaceGenerationWait(): void {
    this.finishWorkspaceGenerationWait();
    this.workspaceGenerationReady = new Promise<void>((resolve) => {
      this.resolveWorkspaceGenerationReady = resolve;
    });
  }

  private finishWorkspaceGenerationWait(): void {
    const resolve = this.resolveWorkspaceGenerationReady;
    this.resolveWorkspaceGenerationReady = null;
    this.workspaceGenerationReady = null;
    resolve?.();
  }

  private shouldRejectAgentSyncCursor(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>,
    error: unknown,
  ): boolean {
    if (!this.isCurrent(client, source)) return true;
    if (!this.agentTransactions.isCurrent(transaction)) return false;
    if (error instanceof DirectoryRefreshSupersededError) return false;
    if (!this.hasDemand() && error instanceof Error && error.message === "Subscription released") {
      return false;
    }
    return true;
  }

  private async resolveNextAgentSyncCursor(params: {
    client: DaemonClient;
    source: DirectorySourceToken;
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>;
    includeBackground: boolean;
    cursor: string | null;
    supportsSync: boolean;
    supportsSyncPagination: boolean;
    paginatedSyncCursor: DirectoryCursor | Record<string, never> | undefined;
  }): Promise<DirectoryCursor | Record<string, never> | undefined> {
    if (params.supportsSyncPagination) {
      return params.paginatedSyncCursor;
    }
    if (!params.supportsSync || params.cursor !== null) {
      return undefined;
    }
    if (this.readCursors().agents?.generation && this.workspaceGenerationReady) {
      await this.workspaceGenerationReady;
      this.assertAgentTransactionCurrent(params.client, params.source, params.transaction);
    }
    return this.resolveAgentSyncCursor(params.includeBackground);
  }

  private maybeRejectFailedAgentSyncCursor(params: {
    client: DaemonClient;
    source: DirectorySourceToken;
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>;
    supportsSyncPagination: boolean;
    syncCursor: DirectoryCursor | Record<string, never> | undefined;
    error: unknown;
  }): void {
    if (params.supportsSyncPagination || !params.syncCursor) return;
    if (!("generation" in params.syncCursor) || !params.syncCursor.generation) return;
    if (
      this.shouldRejectAgentSyncCursor(
        params.client,
        params.source,
        params.transaction,
        params.error,
      )
    ) {
      this.rejectAgentSyncCursor(params.syncCursor.generation);
    }
  }

  private async fetchAgents(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>,
    input: RefreshAgentDirectoryInput,
  ): Promise<void> {
    const includeBackground = client.supportsBackgroundWorkspaces();
    let cursor = input.page?.cursor ?? null;
    let subscribe = input.subscribe;
    // COMPAT(agentDirectorySummary): added 2026-11-30, remove gate after 2027-05-30.
    const useSummary = this.supportsAgentDirectorySummary(client);
    const supportsSync = !input.filter && this.supportsDirectorySync(client);
    // COMPAT(directorySyncPagination): added 2026-11-30, remove gate after 2027-05-30.
    const supportsSyncPagination = this.supportsDirectorySyncPagination(client);
    const paginatedSyncCursor =
      supportsSync && supportsSyncPagination ? (this.readCursors().agents ?? {}) : undefined;
    transaction.snapshot.summary = useSummary;
    while (true) {
      const syncCursor = await this.resolveNextAgentSyncCursor({
        client,
        source,
        transaction,
        includeBackground,
        cursor,
        supportsSync,
        supportsSyncPagination,
        paginatedSyncCursor,
      });
      const query = this.buildAgentPageQuery(
        input,
        includeBackground,
        cursor,
        syncCursor,
        useSummary ? "summary" : undefined,
      );
      let payload: FetchAgentsPayload;
      try {
        payload = await this.fetchAgentsPage(client, source, query, subscribe, useSummary);
        this.assertAgentTransactionCurrent(client, source, transaction);
      } catch (error) {
        this.maybeRejectFailedAgentSyncCursor({
          client,
          source,
          transaction,
          supportsSyncPagination,
          syncCursor,
          error,
        });
        throw error;
      }
      transaction.snapshot.entries.push(...payload.entries);
      transaction.snapshot.subscriptionId ??= payload.subscriptionId ?? null;
      this.recordAgentSync(transaction.snapshot, payload.sync);
      const { hasMore, nextCursor } = resolveAgentNextPage(payload.pageInfo as AgentPageInfo);
      if (!hasMore || !nextCursor) break;
      cursor = nextCursor;
      subscribe = undefined;
    }
  }

  private assertAgentTransactionCurrent(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>,
  ): void {
    if (!this.agentTransactions.isCurrent(transaction) || !this.isCurrent(client, source)) {
      throw new DirectoryRefreshSupersededError("agent page no longer current");
    }
  }

  private assertWorkspaceTransactionCurrent(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
  ): void {
    if (!this.workspaceTransactions.isCurrent(transaction) || !this.isCurrent(client, source)) {
      throw new DirectoryRefreshSupersededError("workspace fetch no longer current");
    }
  }

  private requireOnline(): { client: DaemonClient; source: DirectorySourceToken } {
    const connection = this.getOnlineConnection();
    if (!connection) {
      throw new Error(`Host ${this.serverId} is not connected`);
    }
    return connection;
  }

  private getOnlineConnection(): { client: DaemonClient; source: DirectorySourceToken } | null {
    if (!this.connection.client || this.connection.status !== "online") return null;
    return { client: this.connection.client, source: this.connection.source };
  }

  private primeAgentTransactionForCacheLoad(): void {
    const connection = this.getOnlineConnection();
    if (!connection) return;
    this.agentTransactions.begin(connection.source, () => ({
      entries: [],
      subscriptionId: null,
      summary: false,
      syncRemovals: [],
    }));
  }

  private serverFeatures(client?: DaemonClient | null) {
    return (
      useSessionStore.getState().sessions[this.serverId]?.serverInfo?.features ??
      (client ?? this.connection.client)?.getLastServerInfoMessage()?.features
    );
  }

  private supportsDirectorySync(client?: DaemonClient | null): boolean {
    return this.serverFeatures(client)?.directorySync === true;
  }

  private supportsAgentDirectorySummary(client?: DaemonClient | null): boolean {
    return this.serverFeatures(client)?.agentDirectorySummary === true;
  }

  private supportsDirectorySyncPagination(client?: DaemonClient | null): boolean {
    return this.serverFeatures(client)?.directorySyncPagination === true;
  }

  private supportsTimelineOmitAgent(client?: DaemonClient | null): boolean {
    return this.serverFeatures(client)?.timelineOmitAgent === true;
  }

  private commitAgentSnapshot(
    snapshot: AgentSnapshot,
    deltas: readonly AgentDirectoryDelta[],
  ): Map<string, Agent> {
    const options = { summary: snapshot.summary };
    return snapshot.syncMode === "changes"
      ? this.agents.commitChanges(snapshot.entries, snapshot.syncRemovals, deltas, options)
      : this.agents.commitSnapshot(snapshot.entries, deltas, true, options);
  }

  private persistAgentCursors(
    snapshot: AgentSnapshot,
    deltas: readonly AgentDirectoryDelta[],
  ): void {
    if (snapshot.syncCursor) this.writeCursor("agents", snapshot.syncCursor);
    else if (snapshot.syncMode !== "changes" && this.cursors.agents) {
      const { agents: _dropped, ...rest } = this.cursors;
      this.cursors = rest;
    }
    for (const delta of deltas) this.noteLiveCursor("agents", delta);
  }

  private async fetchProjectSnapshot(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
    supportsDirectorySync: boolean,
  ): Promise<void> {
    const payload = await client.listProjects(
      supportsDirectorySync
        ? { sync: transaction.snapshot.requestCursors.projects ?? {} }
        : undefined,
    );
    this.assertWorkspaceTransactionCurrent(client, source, transaction);
    if (payload.sync?.generation) this.liveProjectGeneration = payload.sync.generation;
    if (payload.sync?.mode !== "changes") transaction.snapshot.projects.clear();
    (transaction.snapshot.syncModes ??= {}).projects = payload.sync?.mode ?? "snapshot";
    for (const entry of payload.projects) {
      const project = normalizeProjectDescriptor(entry);
      transaction.snapshot.projects.set(project.projectId, project);
      (transaction.snapshot.touchedProjectIds ??= new Set()).add(project.projectId);
    }
    for (const removal of payload.sync?.removals ?? []) {
      transaction.snapshot.projects.delete(removal.id);
      (transaction.snapshot.touchedProjectIds ??= new Set()).add(removal.id);
    }
    if (payload.sync) {
      (transaction.snapshot.syncCursors ??= {}).projects = {
        generation: payload.sync.generation,
        afterSeq: payload.sync.headSeq,
      };
    }
  }

  private completeWorkspaceRefresh(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
  ): void {
    if (!this.isCurrent(client, source) || !this.hasMatchingSession(client, source)) {
      throw new DirectoryRefreshSupersededError("workspace completion no longer current");
    }
    const completion = this.workspaceTransactions.complete(transaction);
    if (completion.kind === "stale") {
      throw new DirectoryRefreshSupersededError("workspace completion was superseded");
    }
    this.revision += 1;
    this.workspaceRevision += 1;
    const previous = this.readWorkspaceState();
    const deltaMutations = this.workspaces.commitSnapshot(completion.snapshot, completion.deltas);
    const next = this.workspaces.snapshot();
    const workspaceIds =
      completion.snapshot.syncModes?.workspaces === "changes"
        ? new Set(completion.snapshot.touchedWorkspaceIds)
        : new Set([...previous.workspaces.keys(), ...next.workspaces.keys()]);
    const projectIds =
      completion.snapshot.syncModes?.projects === "changes"
        ? new Set(completion.snapshot.touchedProjectIds)
        : new Set([...previous.projects.keys(), ...next.projects.keys()]);
    for (const mutation of deltaMutations) {
      if (mutation.kind === "workspace") workspaceIds.add(mutation.id);
      if (mutation.kind === "project") projectIds.add(mutation.id);
    }
    this.persistWorkspaceChanges(previous, workspaceIds, projectIds);
    for (const [entity, cursor] of Object.entries(completion.snapshot.syncCursors ?? {})) {
      if (cursor) this.writeCursor(entity as "projects" | "workspaces", cursor);
    }
    for (const delta of completion.deltas) {
      if (delta.kind === "script_status") continue;
      const entity = "projectId" in delta || "project" in delta ? "projects" : "workspaces";
      this.noteLiveCursor(entity, delta);
    }
    this.persistCheckpoint();
  }

  private persistCheckpoint(): void {
    this.checkpoints?.commitDirectoryMutations(this.serverId, [], this.cursors);
  }

  private readWorkspaceState(): WorkspaceDirectorySnapshot {
    return this.workspaces.snapshot();
  }

  private applyWorkspaceDelta(delta: WorkspaceDirectoryDelta): void {
    const mutations = this.workspaces.applyDelta(delta);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    if (mutations.length > 0) this.scheduleHotStartWrite();
  }

  private persistWorkspaceChanges(
    previous: WorkspaceDirectorySnapshot,
    workspaceIds: Set<string>,
    projectIds: Set<string>,
  ): void {
    const next = this.workspaces.snapshot();
    const mutations: DirectoryReplicaMutation[] = [];
    for (const id of workspaceIds) {
      const value = next.workspaces.get(id);
      if (value) mutations.push({ kind: "workspace", type: "upsert", id, value });
      else if (previous.workspaces.has(id))
        mutations.push({ kind: "workspace", type: "delete", id });
    }
    for (const id of projectIds) {
      const value = next.projects.get(id);
      if (value) mutations.push({ kind: "project", type: "upsert", id, value });
      else if (previous.projects.has(id)) mutations.push({ kind: "project", type: "delete", id });
    }
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    if (mutations.length > 0) this.scheduleHotStartWrite();
  }

  private recordAgentSync(
    snapshot: AgentSnapshot,
    sync: Awaited<ReturnType<DaemonClient["fetchAgents"]>>["sync"],
  ): void {
    if (!sync) return;
    snapshot.syncMode = sync.mode;
    snapshot.syncRemovals.push(...sync.removals);
    snapshot.syncCursor = { generation: sync.generation, afterSeq: sync.headSeq };
  }

  private noteLiveCursor(
    entity: keyof DirectoryCheckpoint,
    payload: { generation?: string; seq?: number },
  ): void {
    if (!payload.generation || payload.seq === undefined) return;
    this.writeCursor(entity, {
      generation: payload.generation,
      afterSeq: payload.seq,
    });
  }

  private readCursors(): DirectoryCheckpoint {
    return this.cursors;
  }

  private writeCursor(
    entity: keyof DirectoryCheckpoint,
    cursor: { generation: string; afterSeq: number },
  ): void {
    const current = this.readCursors();
    const previous = current[entity];
    if (previous?.generation === cursor.generation && previous.afterSeq >= cursor.afterSeq) return;
    this.cursors = { ...current, [entity]: cursor };
  }

  private isCurrent(client: DaemonClient, source: DirectorySourceToken): boolean {
    return (
      this.connection.client === client &&
      this.connection.status === "online" &&
      this.connection.source.clientGeneration === source.clientGeneration &&
      this.connection.source.connectionEpoch === source.connectionEpoch
    );
  }

  private async waitForSession(client: DaemonClient, source: DirectorySourceToken): Promise<void> {
    await this.waitForSessionState(client, source, () => this.hasMatchingSession(client, source));
  }

  private async waitForSessionMetadata(
    client: DaemonClient,
    source: DirectorySourceToken,
  ): Promise<void> {
    await this.waitForSessionState(client, source, () => {
      const session = useSessionStore.getState().sessions[this.serverId];
      return this.hasMatchingSession(client, source) && session?.serverInfo !== null;
    });
  }

  private async waitForSessionState(
    client: DaemonClient,
    source: DirectorySourceToken,
    matches: () => boolean,
  ): Promise<void> {
    if (matches()) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: () => void = () => undefined;
      const finish = (result: "ready" | "aborted") => {
        if (settled) return;
        settled = true;
        unsubscribe();
        this.abortSessionWaits.delete(abort);
        if (result === "ready") resolve();
        else reject(new DirectoryRefreshSupersededError("session wait no longer current"));
      };
      const abort = () => finish("aborted");
      const check = () => {
        if (matches()) {
          finish("ready");
        } else if (!this.isCurrent(client, source)) {
          finish("aborted");
        }
      };
      this.abortSessionWaits.add(abort);
      unsubscribe = useSessionStore.subscribe(check);
      check();
    });
  }

  private hasMatchingSession(client: DaemonClient, source: DirectorySourceToken): boolean {
    const session = useSessionStore.getState().sessions[this.serverId];
    return session?.client === client && session.clientGeneration === source.clientGeneration;
  }

  private flushAbortedTransactions(): void {
    for (const delta of this.agentTransactions.abort())
      this.agents.applyDelta(delta, { summary: this.agentSubscriptionIsSummary });
    for (const delta of this.workspaceTransactions.abort()) this.applyWorkspaceDelta(delta);
  }

  private reconcileStaleCachedAgentIds(
    snapshot: AgentSnapshot,
    deltas: readonly AgentDirectoryDelta[],
  ): string[] {
    if (this.staleCachedAgentIds.size === 0) return [];
    if (snapshot.syncMode !== "changes") {
      this.staleCachedAgentIds.clear();
      this.checkpoints?.clearStaleAgentMarks?.(this.serverId);
      return [];
    }
    const covered: string[] = [];
    for (const entry of snapshot.entries) covered.push(entry.agent.id);
    for (const removal of snapshot.syncRemovals) covered.push(removal.id);
    for (const delta of deltas) {
      covered.push(delta.kind === "remove" ? delta.agentId : delta.agent.id);
    }
    if (covered.length > 0) {
      for (const id of covered) this.staleCachedAgentIds.delete(id);
      this.checkpoints?.clearStaleAgentMarks?.(this.serverId, covered);
    }
    return [...this.staleCachedAgentIds];
  }

  private async refreshStaleCachedAgents(
    client: DaemonClient,
    source: DirectorySourceToken,
    agentIds: readonly string[],
  ): Promise<void> {
    if (typeof client.fetchAgent !== "function") return;
    const CONCURRENCY = 4;
    let cursor = 0;
    const runWorker = async (): Promise<void> => {
      while (cursor < agentIds.length) {
        if (!this.isCurrent(client, source)) return;
        const agentId = agentIds[cursor]!;
        cursor += 1;
        try {
          const fetched = await client.fetchAgent(agentId);
          if (!this.isCurrent(client, source)) return;
          this.staleCachedAgentIds.delete(agentId);
          this.checkpoints?.clearStaleAgentMarks?.(this.serverId, [agentId]);
          if (fetched?.agent) {
            this.agents.acceptFetchedAgentDetail(fetched.agent);
          }
        } catch {
          // Leave in staleCachedAgentIds so a subsequent reconnect can retry.
        }
      }
    };
    const workerCount = Math.min(CONCURRENCY, agentIds.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  private abortPendingSessionWaits(): void {
    for (const abort of this.abortSessionWaits) abort();
  }
}

function legacyProjectDescriptorFromWorkspace(workspace: WorkspaceDescriptor): ProjectDescriptor {
  return {
    projectId: workspace.projectId,
    projectKey: null,
    projectDisplayName: workspace.projectDisplayName,
    projectCustomName: workspace.projectCustomName ?? null,
    projectCustomIconRevision: workspace.projectCustomIconRevision ?? null,
    projectColor: workspace.projectColor ?? null,
    projectRootPath: workspace.projectRootPath,
    projectKind: workspace.projectKind,
  };
}

export class DirectoryRefreshSupersededError extends Error {}

export type { DirectorySourceToken } from "./transaction";

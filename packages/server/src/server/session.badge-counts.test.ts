import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AgentSnapshotPayloadSchema,
  ServerInfoStatusPayloadSchema,
  type SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { createTestLogger } from "../test-utils/test-logger.js";
import { Session } from "./session.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import type { AgentManagerEvent, ManagedAgent } from "./agent/agent-manager.js";
import type { ProviderSubagentDescriptor } from "./agent/provider-subagents/store.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { QueueAttachmentStore } from "./message-queue/attachments.js";
import { MessageQueueService } from "./message-queue/service.js";
import { MessageQueueStore } from "./message-queue/store.js";
import {
  asAgentManager,
  asAgentStorage,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asPushNotifications,
  asScheduleService,
  asSessionLogger,
  asTerminalManager,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  filterByType,
  findByType,
} from "./test-utils/session-stubs.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { buildStoredAgentPayload } from "./agent/agent-projections.js";

/** The real file registry, able to hold back its next workspace read until the test releases it. */
class DelayingWorkspaceRegistry extends FileBackedWorkspaceRegistry {
  private holdNext = false;
  private release: (() => void) | null = null;
  private entered: (() => void) | null = null;
  readonly heldReadStarted = new Promise<void>((resolve) => {
    this.entered = resolve;
  });

  holdNextRead(): void {
    this.holdNext = true;
  }

  releaseHeldRead(): void {
    this.release?.();
  }

  override async get(workspaceId: string) {
    if (this.holdNext) {
      this.holdNext = false;
      this.entered?.();
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    }
    return super.get(workspaceId);
  }
}

const WAITING_QUESTION_ID = "3f0c1c52-8a55-4a55-9b7e-6a0c0c6f2d11";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createLiveAgent(input: { id: string; cwd: string; workspaceId: string }): ManagedAgent {
  const now = new Date("2026-12-15T10:00:00.000Z");
  return {
    id: input.id,
    provider: "claude",
    cwd: input.cwd,
    workspaceId: input.workspaceId,
    config: { provider: "claude", cwd: input.cwd, model: "claude-sonnet-4" },
    lifecycle: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    labels: {},
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    attention: { requiresAttention: false },
  } as unknown as ManagedAgent;
}

describe("agent snapshot badge counts", () => {
  test("protocol schemas accept snapshots and server_info with and without badge count fields", () => {
    const baseSnapshot = {
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/repo",
      model: null,
      createdAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-15T10:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: false,
        supportsSessionPersistence: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
    };

    expect(AgentSnapshotPayloadSchema.parse(baseSnapshot).queuedMessageCount).toBeUndefined();
    const withCounts = AgentSnapshotPayloadSchema.parse({
      ...baseSnapshot,
      queuedMessageCount: 3,
      activeProviderSubagentCount: 2,
    });
    expect(withCounts.queuedMessageCount).toBe(3);
    expect(withCounts.activeProviderSubagentCount).toBe(2);

    const serverInfo = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv-1",
      version: "26.12.1500",
      features: { agentSnapshotBadgeCounts: true },
    });
    expect(serverInfo.features?.agentSnapshotBadgeCounts).toBe(true);
  });

  test("populates queuedMessageCount and activeProviderSubagentCount in fetch_agents_response and live agent_update", async () => {
    const home = createTempDir("paseo-badge-counts-");
    const repoCwd = path.join(home, "repo");
    const logger = createTestLogger();
    const projectRegistry = new FileBackedProjectRegistry(path.join(home, "projects.json"), logger);
    const project = createPersistedProjectRecord({
      projectId: "proj-1",
      rootPath: repoCwd,
      kind: "non_git",
      displayName: "Repo",
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:00:00.000Z",
    });
    await projectRegistry.upsert(project);
    const workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(home, "workspaces.json"),
      logger,
    );
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-1",
      projectId: project.projectId,
      cwd: repoCwd,
      kind: "directory",
      displayName: "Repo",
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:00:00.000Z",
    });
    await workspaceRegistry.upsert(workspace);

    const liveAgent = createLiveAgent({
      id: "agent-live",
      cwd: repoCwd,
      workspaceId: workspace.workspaceId,
    });
    const storedRecord: StoredAgentRecord = {
      id: "agent-stored",
      provider: "claude",
      cwd: repoCwd,
      workspaceId: workspace.workspaceId,
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:30:00.000Z",
      lastStatus: "idle",
      title: "Stored thread",
      labels: {},
      questions: [
        {
          id: WAITING_QUESTION_ID,
          question: "Ship tonight?",
          why: "The release notes wait for this.",
          recommendedDefault: "Ship tomorrow",
          askedAt: "2026-12-15T09:10:00.000Z",
          askedBy: "agent-stored",
          status: "answered",
          answer: "Ship tomorrow",
          answeredAt: "2026-12-15T09:20:00.000Z",
        },
      ],
    };

    const queue = new MessageQueueService(
      new MessageQueueStore(path.join(home, "queues")),
      new QueueAttachmentStore(path.join(home, "queue-attachments")),
    );
    await queue.mutate(storedRecord.id, {
      kind: "enqueue",
      operationId: "op-initial-1",
      messageId: "msg-initial-1",
      text: "Queued for stored thread",
      attachments: [],
    });

    const subagents = new Map<string, ProviderSubagentDescriptor[]>();
    const countActive = (parentAgentId: string): number =>
      (subagents.get(parentAgentId) ?? []).filter(
        (item) => item.status === "running" && (item.parentSubagentId ?? null) === null,
      ).length;

    subagents.set(liveAgent.id, [
      {
        id: "child-running-top",
        parentAgentId: liveAgent.id,
        parentSubagentId: null,
        provider: "claude",
        title: "Explore",
        description: null,
        status: "running",
        createdAt: "2026-12-15T10:01:00.000Z",
        updatedAt: "2026-12-15T10:01:00.000Z",
        toolCallId: null,
        cwd: repoCwd,
        subtitle: null,
      },
      {
        id: "child-running-nested",
        parentAgentId: liveAgent.id,
        parentSubagentId: "child-running-top",
        provider: "claude",
        title: "Nested",
        description: null,
        status: "running",
        createdAt: "2026-12-15T10:01:05.000Z",
        updatedAt: "2026-12-15T10:01:05.000Z",
        toolCallId: null,
        cwd: repoCwd,
        subtitle: null,
      },
      {
        id: "child-done-top",
        parentAgentId: liveAgent.id,
        parentSubagentId: null,
        provider: "claude",
        title: "Finished",
        description: null,
        status: "completed",
        createdAt: "2026-12-15T10:00:30.000Z",
        updatedAt: "2026-12-15T10:00:40.000Z",
        toolCallId: null,
        cwd: repoCwd,
        subtitle: null,
      },
    ]);

    let agentListener: ((event: AgentManagerEvent) => void) | null = null;
    const emitted: SessionOutboundMessage[] = [];
    const session = new Session({
      logger: asSessionLogger(createTestLogger()),
      sessionId: "sess-badge-counts",
      paseoHome: home,
      worktreesRoot: path.join(home, "worktrees"),
      onMessage: (message) => emitted.push(message),
      agentManager: asAgentManager({
        subscribe: (listener: (event: AgentManagerEvent) => void) => {
          agentListener = listener;
          return () => {};
        },
        onAgentMoved: () => () => {},
        listAgents: () => [liveAgent],
        getAgent: (agentId: string) => (agentId === liveAgent.id ? liveAgent : null),
        projectStoredAgent: buildStoredAgentPayload,
        countActiveProviderSubagents: countActive,
      }),
      agentStorage: asAgentStorage({
        get: async (id: string) => (id === storedRecord.id ? storedRecord : null),
        list: async () => [storedRecord],
      }),
      providerSnapshotManager: createProviderSnapshotManagerStub({
        listRegisteredProviderIds: () => ["claude"],
      }).manager,
      projectRegistry,
      workspaceRegistry,
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      checkoutDiffManager: asCheckoutDiffManager({}),
      daemonConfigStore: asDaemonConfigStore({}),
      terminalManager: asTerminalManager({}),
      scheduleService: asScheduleService({}),
      pushNotifications: asPushNotifications({}),
      downloadTokens: asDownloadTokenStore({}),
      agentMessageDelivery: createAgentMessageDeliveryStub(),
      messageReceipts: createMessageReceiptsStub(),
      permissions: OWNER_PERMISSIONS,
      messageQueue: queue,
      clientCapabilities: { [CLIENT_CAPS.waitingQuestionAnswers]: true },
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-agents-1",
      projection: "summary",
      subscribe: { subscriptionId: "sub-agents-1" },
    });

    const response = findByType(emitted, "fetch_agents_response");
    expect(response, JSON.stringify(emitted)).toMatchObject({ type: "fetch_agents_response" });
    const byId = new Map(response!.payload.entries.map((entry) => [entry.agent.id, entry.agent]));
    expect(byId.get(liveAgent.id)).toMatchObject({
      queuedMessageCount: 0,
      activeProviderSubagentCount: 1,
    });
    expect(byId.get(storedRecord.id)).toMatchObject({
      queuedMessageCount: 1,
      activeProviderSubagentCount: 0,
    });

    // Mutating the durable message queue emits a live agent_update with the new queuedMessageCount.
    emitted.length = 0;
    await queue.mutate(liveAgent.id, {
      kind: "enqueue",
      operationId: "op-live-1",
      messageId: "msg-live-1",
      text: "Follow up",
      attachments: [],
    });
    await vi.waitFor(() => {
      const updates = filterByType(emitted, "agent_update");
      expect(updates).toContainEqual(
        expect.objectContaining({
          type: "agent_update",
          payload: expect.objectContaining({
            kind: "upsert",
            agent: expect.objectContaining({
              id: liveAgent.id,
              queuedMessageCount: 1,
              activeProviderSubagentCount: 1,
            }),
          }),
        }),
      );
    });

    // Completing the running top-level provider subagent emits a live agent_update with 0 active.
    emitted.length = 0;
    const completedChild: ProviderSubagentDescriptor = {
      ...subagents.get(liveAgent.id)![0]!,
      status: "completed",
      updatedAt: "2026-12-15T10:02:00.000Z",
    };
    subagents.set(liveAgent.id, [
      completedChild,
      subagents.get(liveAgent.id)![1]!,
      subagents.get(liveAgent.id)![2]!,
    ]);
    agentListener?.({
      type: "provider_subagent",
      event: { type: "upsert", subagent: completedChild },
    });

    await vi.waitFor(() => {
      const updates = filterByType(emitted, "agent_update");
      expect(updates).toContainEqual(
        expect.objectContaining({
          type: "agent_update",
          payload: expect.objectContaining({
            kind: "upsert",
            agent: expect.objectContaining({
              id: liveAgent.id,
              queuedMessageCount: 1,
              activeProviderSubagentCount: 0,
            }),
          }),
        }),
      );
    });

    // A timeline event for a provider subagent never emits a spurious agent_update.
    emitted.length = 0;
    agentListener?.({
      type: "provider_subagent",
      event: {
        type: "timeline",
        parentAgentId: liveAgent.id,
        subagentId: completedChild.id,
        provider: "claude",
        epoch: "epoch-1",
        row: {
          seq: 1,
          timestamp: "2026-12-15T10:02:01.000Z",
          item: { type: "assistant_message", text: "Done" },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(filterByType(emitted, "agent_update")).toEqual([]);

    // A saved answer says where it is waiting once it is queued, and again when the owner pauses
    // the queue, which changes no count.
    const latestDelivery = () =>
      filterByType(emitted, "agent_update")
        .flatMap(({ payload }) =>
          payload.kind === "upsert" && payload.agent.id === storedRecord.id ? [payload.agent] : [],
        )
        .at(-1)
        ?.questions?.map((question) => question.answerDelivery);
    const since = "2026-12-15T09:20:00.000Z";
    await queue.queueQuestionAnswer(storedRecord.id, WAITING_QUESTION_ID, "Answer: Ship tomorrow");
    await vi.waitFor(() => expect(latestDelivery()).toEqual([{ state: "next_turn", since }]));
    await queue.pause(storedRecord.id);
    await vi.waitFor(() =>
      expect(latestDelivery()).toEqual([{ state: "not_running", since, reason: "queue_paused" }]),
    );

    session.cleanup();
    queue.close();
  });

  test("serializes stored-agent badge count updates and refreshes counts after delayed placement", async () => {
    const home = createTempDir("paseo-badge-counts-race-");
    const repoCwd = path.join(home, "repo");
    const logger = createTestLogger();
    const projectRegistry = new FileBackedProjectRegistry(path.join(home, "projects.json"), logger);
    const project = createPersistedProjectRecord({
      projectId: "proj-race",
      rootPath: repoCwd,
      kind: "non_git",
      displayName: "Race Repo",
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:00:00.000Z",
    });
    await projectRegistry.upsert(project);
    const workspaceRegistry = new DelayingWorkspaceRegistry(
      path.join(home, "workspaces.json"),
      logger,
    );
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-race",
      projectId: project.projectId,
      cwd: repoCwd,
      kind: "directory",
      displayName: "Race Repo",
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:00:00.000Z",
    });
    await workspaceRegistry.upsert(workspace);

    const storedRecord: StoredAgentRecord = {
      id: "agent-stored-race",
      provider: "claude",
      cwd: repoCwd,
      workspaceId: workspace.workspaceId,
      createdAt: "2026-12-15T09:00:00.000Z",
      updatedAt: "2026-12-15T09:30:00.000Z",
      lastStatus: "idle",
      title: "Stored race thread",
      labels: {},
    };

    const queue = new MessageQueueService(
      new MessageQueueStore(path.join(home, "queues")),
      new QueueAttachmentStore(path.join(home, "queue-attachments")),
    );

    const emitted: SessionOutboundMessage[] = [];
    const session = new Session({
      logger: asSessionLogger(createTestLogger()),
      sessionId: "sess-badge-race",
      paseoHome: home,
      worktreesRoot: path.join(home, "worktrees"),
      onMessage: (message) => emitted.push(message),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        onAgentMoved: () => () => {},
        listAgents: () => [],
        getAgent: () => null,
        projectStoredAgent: buildStoredAgentPayload,
        countActiveProviderSubagents: () => 0,
      }),
      agentStorage: asAgentStorage({
        get: async (id: string) => (id === storedRecord.id ? storedRecord : null),
        list: async () => [storedRecord],
      }),
      providerSnapshotManager: createProviderSnapshotManagerStub({
        listRegisteredProviderIds: () => ["claude"],
      }).manager,
      projectRegistry,
      workspaceRegistry,
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      checkoutDiffManager: asCheckoutDiffManager({}),
      daemonConfigStore: asDaemonConfigStore({}),
      terminalManager: asTerminalManager({}),
      scheduleService: asScheduleService({}),
      pushNotifications: asPushNotifications({}),
      downloadTokens: asDownloadTokenStore({}),
      agentMessageDelivery: createAgentMessageDeliveryStub(),
      messageReceipts: createMessageReceiptsStub(),
      permissions: OWNER_PERMISSIONS,
      messageQueue: queue,
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-agents-race",
      projection: "summary",
      subscribe: { subscriptionId: "sub-agents-race", sync: true },
    });
    emitted.length = 0;

    // 1. Enqueue triggers a stored-agent update whose workspace placement is delayed.
    workspaceRegistry.holdNextRead();
    const enqueued = await queue.mutate(storedRecord.id, {
      kind: "enqueue",
      operationId: "op-race-1",
      messageId: "msg-race-1",
      text: "Transient queued item",
      attachments: [],
    });
    await workspaceRegistry.heldReadStarted;

    // 2. Before placement #1 resolves, delete the queued message so the authoritative count is 0.
    await queue.mutate(storedRecord.id, {
      kind: "delete",
      operationId: "op-race-2",
      messageId: "msg-race-1",
      expectedRevision: enqueued.items[0]!.revision,
    });

    // 3. Release the delayed placement and wait for both serialized updates to finish.
    workspaceRegistry.releaseHeldRead();
    await vi.waitFor(() => {
      const updates = filterByType(emitted, "agent_update");
      expect(updates.length).toBeGreaterThanOrEqual(2);
    });

    const updates = filterByType(emitted, "agent_update").filter(
      (message) =>
        message.payload.kind === "upsert" && message.payload.agent.id === storedRecord.id,
    );
    expect(updates.length).toBeGreaterThanOrEqual(2);
    // Sequence numbers are strictly increasing and no update after the cancel emits a stale count of 1.
    const counts = updates.map((message) =>
      message.payload.kind === "upsert" ? message.payload.agent.queuedMessageCount : -1,
    );
    const seqs = updates.map((message) => message.payload.syncSeq ?? 0);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(counts.at(-1)).toBe(0);
    expect(counts).not.toContain(1);

    session.cleanup();
    queue.close();
  });

  test("summary directory fetch and live agent_update keep unarchived completed tasks and checks while omitting archived tasks", async () => {
    const assertSummaryTasks = (agent: { tasks?: unknown[]; taskHistoryCounts?: unknown }) => {
      const tasks = agent.tasks as
        | Array<{ id?: string; checks?: unknown[]; completedAt?: string; validatedAt?: string }>
        | undefined;
      expect(tasks?.map((t) => t.id)).toEqual(["t-active", "t-done"]);
      expect(tasks?.[0]?.checks).toEqual([{ text: "Passes", done: true }]);
      expect(tasks?.[1]?.completedAt).toBe("2027-01-01T09:10:00.000Z");
      expect(tasks?.[1]?.validatedAt).toBe("2027-01-01T09:15:00.000Z");
      expect(agent.taskHistoryCounts).toEqual({ completed: 0, archived: 1 });
    };
    const findUpsertAgent = (messages: SessionOutboundMessage[], agentId: string) => {
      const update = filterByType(messages, "agent_update").find(
        (msg) => msg.payload.kind === "upsert" && msg.payload.agent.id === agentId,
      );
      expect(update?.payload.kind).toBe("upsert");
      if (!update || update.payload.kind !== "upsert") throw new Error("missing upsert");
      return update.payload.agent;
    };

    const home = createTempDir("paseo-compact-tasks-summary-");
    const repoCwd = path.join(home, "repo");
    const logger = createTestLogger();
    const projectRegistry = new FileBackedProjectRegistry(path.join(home, "projects.json"), logger);
    const project = createPersistedProjectRecord({
      projectId: "proj-cap",
      rootPath: repoCwd,
      kind: "non_git",
      displayName: "Cap Repo",
      createdAt: "2027-01-01T09:00:00.000Z",
      updatedAt: "2027-01-01T09:00:00.000Z",
    });
    await projectRegistry.upsert(project);
    const workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(home, "workspaces.json"),
      logger,
    );
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-cap",
      projectId: project.projectId,
      cwd: repoCwd,
      kind: "directory",
      displayName: "Cap Repo",
      createdAt: "2027-01-01T09:00:00.000Z",
      updatedAt: "2027-01-01T09:00:00.000Z",
    });
    await workspaceRegistry.upsert(workspace);

    const liveAgent = createLiveAgent({
      id: "agent-cap-live",
      cwd: repoCwd,
      workspaceId: workspace.workspaceId,
    });
    liveAgent.tasks = [
      {
        id: "t-active",
        text: "Active task",
        completed: false,
        status: "in_progress",
        source: "vorteo",
        checks: [{ text: "Passes", done: true }],
      },
      {
        id: "t-done",
        text: "Historical done",
        completed: true,
        status: "completed",
        source: "vorteo",
        completedAt: "2027-01-01T09:10:00.000Z",
        validatedAt: "2027-01-01T09:15:00.000Z",
      },
      {
        id: "t-arch",
        text: "Archived done",
        completed: true,
        status: "completed",
        source: "vorteo",
        completedAt: "2027-01-01T09:05:00.000Z",
        validatedAt: "2027-01-01T09:06:00.000Z",
        archivedAt: "2027-01-01T09:07:00.000Z",
      },
    ];

    let listener: ((event: AgentManagerEvent) => void) | null = null;
    const emitted: SessionOutboundMessage[] = [];
    const session = new Session({
      logger: asSessionLogger(createTestLogger()),
      sessionId: "sess-summary-tasks",
      paseoHome: home,
      worktreesRoot: path.join(home, "worktrees"),
      onMessage: (message) => emitted.push(message),
      agentManager: asAgentManager({
        subscribe: (cb: (event: AgentManagerEvent) => void) => {
          listener = cb;
          return () => {};
        },
        onAgentMoved: () => () => {},
        listAgents: () => [liveAgent],
        getAgent: (agentId: string) => (agentId === liveAgent.id ? liveAgent : null),
        projectStoredAgent: buildStoredAgentPayload,
        countActiveProviderSubagents: () => 0,
      }),
      agentStorage: asAgentStorage({
        get: async () => null,
        list: async () => [],
      }),
      providerSnapshotManager: createProviderSnapshotManagerStub({
        listRegisteredProviderIds: () => ["claude"],
      }).manager,
      projectRegistry,
      workspaceRegistry,
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      checkoutDiffManager: asCheckoutDiffManager({}),
      daemonConfigStore: asDaemonConfigStore({}),
      terminalManager: asTerminalManager({}),
      scheduleService: asScheduleService({}),
      pushNotifications: asPushNotifications({}),
      downloadTokens: asDownloadTokenStore({}),
      agentMessageDelivery: createAgentMessageDeliveryStub(),
      messageReceipts: createMessageReceiptsStub(),
      permissions: OWNER_PERMISSIONS,
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-summary",
      projection: "summary",
      subscribe: { subscriptionId: "sub-summary" },
    });

    assertSummaryTasks(findByType(emitted, "fetch_agents_response")!.payload.entries[0]!.agent);

    emitted.length = 0;
    listener?.({ type: "agent_state", agent: liveAgent });
    await vi.waitFor(() => {
      expect(filterByType(emitted, "agent_update").length).toBeGreaterThan(0);
    });
    assertSummaryTasks(findUpsertAgent(emitted, liveAgent.id));

    session.cleanup();
  });
});

import { describe, expect, test } from "vitest";
import type pino from "pino";
import { createAgentUpdatesService, matchesAgentUpdatesFilter } from "./agent-updates-service.js";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  SessionOutboundMessage,
} from "../../messages.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { StoredAgentRecord } from "../../agent/agent-storage.js";
import { DirectorySyncService } from "../../directory-sync/index.js";

// No mocks — every dependency is an injected in-memory fake. The agent payloads
// are supplied through the fake builders, so each test fully controls the
// (agent, project, filter) triple the service reasons about and asserts the
// emitted `agent_update` payloads.

type AgentUpdatePayload = Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function makeAgentPayload(input: {
  id: string;
  workspaceId?: string;
  provider?: string;
  status?: AgentSnapshotPayload["status"];
  updatedAt?: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  requiresAttention?: boolean;
  effectiveThinkingOptionId?: string | null;
  thinkingOptionId?: string | null;
  internal?: boolean;
}): AgentSnapshotPayload {
  const updatedAt = input.updatedAt ?? "2026-03-01T12:00:00.000Z";
  const provider = input.provider ?? "codex";
  return {
    id: input.id,
    provider,
    cwd: "/tmp/repo",
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.internal ? { internal: true } : {}),
    model: null,
    thinkingOptionId: input.thinkingOptionId ?? null,
    effectiveThinkingOptionId: input.effectiveThinkingOptionId ?? null,
    createdAt: updatedAt,
    updatedAt,
    lastUserMessageAt: null,
    status: input.status ?? "running",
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
    runtimeInfo: { provider, sessionId: null },
    title: null,
    labels: input.labels ?? {},
    requiresAttention: input.requiresAttention ?? false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: input.archivedAt ?? null,
  };
}

function makeProject(overrides?: Partial<ProjectPlacementPayload>): ProjectPlacementPayload {
  return {
    projectKey: "proj-1",
    projectName: "repo",
    workspaceName: "main",
    checkout: {
      cwd: "/tmp/repo",
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
    ...overrides,
  };
}

function buildHarness(options?: {
  buildProjectPlacementForWorkspaceId?: (
    workspaceId: string,
  ) => Promise<ProjectPlacementPayload | null>;
}) {
  const emitted: SessionOutboundMessage[] = [];
  const workspaceUpdates: string[] = [];
  const loggedErrors: unknown[][] = [];
  const payloadById = new Map<string, AgentSnapshotPayload>();
  const queuedPayloadBuilds: Promise<AgentSnapshotPayload>[] = [];
  const projectByWorkspaceId = new Map<string, ProjectPlacementPayload | null>();
  let providerVisible: (provider: string) => boolean = () => true;
  let buildAgentPayloadError: Error | null = null;
  let enrichProjectedPayload = false;
  // A held lookup applies to the next call only.
  let placementGate: Promise<void> | null = null;
  let visibilityGate: Promise<void> | null = null;
  const counts = { placements: 0, visibility: 0, sequenced: 0 };
  const directorySync = new DirectorySyncService("test-generation");

  const service = createAgentUpdatesService({
    emit: (message) => emitted.push(message),
    enrichAgentPayload: async (payload) => {
      if (enrichProjectedPayload) {
        return payload;
      }
      const queuedPayload = queuedPayloadBuilds.shift();
      if (queuedPayload) {
        return queuedPayload;
      }
      if (buildAgentPayloadError) {
        throw buildAgentPayloadError;
      }
      const registeredPayload = payloadById.get(payload.id);
      if (!registeredPayload) {
        throw new Error(`no payload registered for ${payload.id}`);
      }
      return registeredPayload;
    },
    buildStoredAgentPayload: (record) => {
      const payload = payloadById.get(record.id);
      if (!payload) {
        throw new Error(`no payload registered for ${record.id}`);
      }
      return payload;
    },
    isProviderVisibleToClient: (provider) => providerVisible(provider),
    includesWorkspace: async () => {
      counts.visibility += 1;
      const gate = visibilityGate;
      visibilityGate = null;
      await gate;
      return true;
    },
    buildProjectPlacementForWorkspaceId: async (workspaceId) => {
      counts.placements += 1;
      if (options?.buildProjectPlacementForWorkspaceId)
        return options.buildProjectPlacementForWorkspaceId(workspaceId);
      // Read when the lookup starts: a held lookup answers from the state it began with.
      const project = projectByWorkspaceId.get(workspaceId) ?? null;
      const gate = placementGate;
      placementGate = null;
      await gate;
      return project;
    },
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      workspaceUpdates.push(workspaceId);
    },
    sequenceAgentUpdate: (payload, agent, project, agentId, includeSequence) => {
      counts.sequenced += 1;
      return directorySync.sequenceAgentUpdate(
        payload,
        agent && project ? { agent, project } : null,
        agentId,
        includeSequence,
      );
    },
    logger: { error: (...args: unknown[]) => loggedErrors.push(args) } as unknown as pino.Logger,
  });

  return {
    service,
    emitted,
    workspaceUpdates,
    loggedErrors,
    // Register the payload a builder returns for an agent id, plus the project
    // its workspaceId resolves to (null = no placement).
    register(
      payload: AgentSnapshotPayload,
      project: ProjectPlacementPayload | null = makeProject(),
    ) {
      payloadById.set(payload.id, payload);
      if (payload.workspaceId) {
        projectByWorkspaceId.set(payload.workspaceId, project);
      }
      return payload;
    },
    setProviderVisible(fn: (provider: string) => boolean) {
      providerVisible = fn;
    },
    useProjectedPayload() {
      enrichProjectedPayload = true;
    },
    failBuildAgentPayload(error: Error) {
      buildAgentPayloadError = error;
    },
    queuePayloadBuilds(...payloads: Promise<AgentSnapshotPayload>[]) {
      queuedPayloadBuilds.push(...payloads);
    },
    holdPlacement(gate: Promise<void>) {
      placementGate = gate;
    },
    holdVisibility(gate: Promise<void>) {
      visibilityGate = gate;
    },
    counts,
    agentUpdates(): AgentUpdatePayload[] {
      return emitted
        .filter((message) => message.type === "agent_update")
        .map(
          (message) =>
            (message as Extract<SessionOutboundMessage, { type: "agent_update" }>).payload,
        );
    },
    managed(id: string): ManagedAgent {
      const payload = payloadById.get(id) ?? makeAgentPayload({ id });
      return {
        ...payload,
        lifecycle: payload.status,
        config: {
          provider: payload.provider,
          cwd: payload.cwd,
        },
        createdAt: new Date(payload.createdAt),
        updatedAt: new Date(payload.updatedAt),
        lastUserMessageAt: null,
        pendingPermissions: new Map(),
        attention: {
          requiresAttention: payload.requiresAttention ?? false,
          attentionReason: null,
          attentionTimestamp: new Date(payload.updatedAt),
        },
        activeTurnId: null,
        activeTurnStartedAt: null,
      } as unknown as ManagedAgent;
    },
    stored(id: string): StoredAgentRecord {
      return { id } as unknown as StoredAgentRecord;
    },
  };
}

describe("matchesAgentUpdatesFilter", () => {
  const project = makeProject();

  test("no filter matches", () => {
    expect(matchesAgentUpdatesFilter({ agent: makeAgentPayload({ id: "a" }), project })).toBe(true);
  });

  test("label match vs mismatch", () => {
    const agent = makeAgentPayload({ id: "a", labels: { surface: "voice" } });
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { labels: { surface: "voice" } } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { labels: { surface: "cli" } } }),
    ).toBe(false);
  });

  test("archived agents are excluded unless includeArchived", () => {
    const agent = makeAgentPayload({ id: "a", archivedAt: "2026-03-02T00:00:00.000Z" });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: {} })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { includeArchived: true } })).toBe(
      true,
    );
  });

  test("internal agents are excluded unless includeInternal", () => {
    const agent = makeAgentPayload({ id: "a", internal: true });
    expect(matchesAgentUpdatesFilter({ agent, project })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: {} })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { includeInternal: true } })).toBe(
      true,
    );
  });

  test("thinking-option filter compares the resolved option", () => {
    const high = makeAgentPayload({ id: "a", effectiveThinkingOptionId: "high" });
    expect(
      matchesAgentUpdatesFilter({ agent: high, project, filter: { thinkingOptionId: "high" } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({ agent: high, project, filter: { thinkingOptionId: "low" } }),
    ).toBe(false);
    // undefined means "don't filter on thinking option".
    expect(matchesAgentUpdatesFilter({ agent: high, project, filter: {} })).toBe(true);
  });

  test("status filter", () => {
    const agent = makeAgentPayload({ id: "a", status: "running" });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { statuses: ["running"] } })).toBe(
      true,
    );
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { statuses: ["closed"] } })).toBe(
      false,
    );
  });

  test("requiresAttention filter", () => {
    const agent = makeAgentPayload({ id: "a", requiresAttention: true });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { requiresAttention: true } })).toBe(
      true,
    );
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { requiresAttention: false } }),
    ).toBe(false);
  });

  test("projectKeys filter, ignoring blank entries", () => {
    const agent = makeAgentPayload({ id: "a" });
    const inProject = makeProject({ projectKey: "proj-1" });
    const otherProject = makeProject({ projectKey: "proj-2" });
    expect(
      matchesAgentUpdatesFilter({ agent, project: inProject, filter: { projectKeys: ["proj-1"] } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({
        agent,
        project: otherProject,
        filter: { projectKeys: ["proj-1"] },
      }),
    ).toBe(false);
    // A whitespace-only key is trimmed away, leaving no constraint.
    expect(
      matchesAgentUpdatesFilter({ agent, project: otherProject, filter: { projectKeys: ["  "] } }),
    ).toBe(true);
  });
});

describe("forwardLiveAgent", () => {
  test("emits snapshots for one agent in forward call order", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    const idle = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "idle" });
    const running = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" });
    h.register(running);
    const delayedIdleBuild = deferred<AgentSnapshotPayload>();
    h.queuePayloadBuilds(delayedIdleBuild.promise, Promise.resolve(running));

    const idleForward = h.service.forwardLiveAgent(h.managed("a"));
    const runningForward = h.service.forwardLiveAgent(h.managed("a"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedIdleBuild.resolve(idle);
    await Promise.all([idleForward, runningForward]);

    expect(
      h.agentUpdates().map((update) => update.kind === "upsert" && update.agent.status),
    ).toEqual(["idle", "running"]);
  });

  test("emits removal after an earlier queued upsert for the same agent", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    const running = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" });
    h.register(running);
    const delayedBuild = deferred<AgentSnapshotPayload>();
    h.queuePayloadBuilds(delayedBuild.promise);

    const runningForward = h.service.forwardLiveAgent(h.managed("a"));
    const removal = h.service.removeAgent("a");
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedBuild.resolve(running);
    await Promise.all([runningForward, removal]);

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
      { kind: "remove", agentId: "a" },
    ]);
  });

  test("emits an upsert for a matching agent and updates its workspace", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("never projects MCP credentials into ordinary client updates", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));
    h.useProjectedPayload();
    const agent = h.managed("a");
    agent.config.mcpServers = {
      hub: {
        type: "http",
        url: "https://hub.test/mcp/executions/execution-1",
        headers: { Authorization: "Bearer execution-secret" },
      },
    };
    agent.persistence = {
      provider: "codex",
      sessionId: "session-a",
      metadata: {
        conversationId: "conversation-a",
        mcpServers: agent.config.mcpServers,
      },
    };
    expect(agent.config).toMatchObject({
      provider: "codex",
      mcpServers: {
        hub: {
          type: "http",
          url: "https://hub.test/mcp/executions/execution-1",
          headers: { Authorization: "Bearer execution-secret" },
        },
      },
    });

    await h.service.forwardLiveAgent(agent);

    const update = h.agentUpdates()[0];
    expect(update).toEqual({
      kind: "upsert",
      agent: expect.objectContaining({ id: "a" }),
      project: makeProject(),
    });
    if (update?.kind !== "upsert") {
      throw new Error("Expected an agent upsert");
    }
    expect(update.agent).not.toHaveProperty("config");
    expect(update.agent).not.toHaveProperty("mcpServers");
    expect(update.agent.persistence?.metadata).toEqual({ conversationId: "conversation-a" });
    expect(JSON.stringify(update.agent)).not.toContain("execution-secret");
  });

  test("emits a remove when the agent's workspace resolves to no project", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }), null);

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("emits a remove when the agent does not match the filter", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: { statuses: ["closed"] } });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("with no subscription, emits no agent_update but still updates the workspace", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([]);
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("drops an upsert whose provider is not visible to the client", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.setProviderVisible(() => false);
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", provider: "pi" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([]);
    // The workspace-update tail still fires regardless of visibility.
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("swallows and logs a build error without throwing", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.failBuildAgentPayload(new Error("boom"));

    await expect(h.service.forwardLiveAgent(h.managed("a"))).resolves.toBeUndefined();
    expect(h.loggedErrors).toHaveLength(1);
    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("emitStoredRecord", () => {
  test("returns the built payload and emits an upsert when matching", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    const payload = await h.service.emitStoredRecord(h.stored("a"));

    expect(payload.id).toBe("a");
    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
  });

  test("emits a remove when no project resolves", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }), null);

    await h.service.emitStoredRecord(h.stored("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("emits a remove when the record no longer matches the filter", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: { includeArchived: false } });
    h.service.flushBootstrapped("sub");
    h.register(
      makeAgentPayload({ id: "a", workspaceId: "ws-1", archivedAt: "2026-03-02T00:00:00.000Z" }),
    );

    await h.service.emitStoredRecord(h.stored("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("returns the payload but emits nothing when there is no subscription", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    const payload = await h.service.emitStoredRecord(h.stored("a"));

    expect(payload.id).toBe("a");
    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("bootstrap buffering", () => {
  test("buffers updates while bootstrapping and replays them on flush", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));
    expect(h.agentUpdates()).toEqual([]); // buffered, not emitted yet

    h.service.flushBootstrapped("sub");
    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
  });

  test("keeps only the latest buffered update per agent", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" }));
    await h.service.forwardLiveAgent(h.managed("a"));
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "closed" }));
    await h.service.forwardLiveAgent(h.managed("a"));

    h.service.flushBootstrapped("sub");

    const updates = h.agentUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      kind: "upsert",
      agent: { id: "a", status: "closed" },
    });
  });

  test("skips a buffered upsert that is older than the snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.register(
      makeAgentPayload({ id: "stale", workspaceId: "ws-1", updatedAt: "2026-03-01T00:00:00.000Z" }),
    );
    await h.service.forwardLiveAgent(h.managed("stale"));
    h.register(
      makeAgentPayload({ id: "fresh", workspaceId: "ws-1", updatedAt: "2026-03-05T00:00:00.000Z" }),
    );
    await h.service.forwardLiveAgent(h.managed("fresh"));

    h.service.flushBootstrapped("sub", [
      { agent: { id: "stale", updatedAt: "2026-03-02T00:00:00.000Z" } },
      { agent: { id: "fresh", updatedAt: "2026-03-02T00:00:00.000Z" } },
    ]);

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "fresh" }), project: makeProject() },
    ]);
  });

  test("replays a buffered live update with the same revision as the snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(
      makeAgentPayload({
        id: "equal-revision",
        workspaceId: "ws-1",
        status: "running",
        updatedAt: "2026-03-02T00:00:00.000Z",
      }),
    );

    await h.service.forwardLiveAgent(h.managed("equal-revision"));
    h.service.flushBootstrapped("sub", [
      { agent: { id: "equal-revision", updatedAt: "2026-03-02T00:00:00.000Z" } },
    ]);

    expect(h.agentUpdates()).toEqual([
      {
        kind: "upsert",
        agent: expect.objectContaining({ id: "equal-revision", status: "running" }),
        project: makeProject(),
      },
    ]);
  });

  test("a removed agent is always replayed, even against a snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    await h.service.removeAgent("a");
    expect(h.agentUpdates()).toEqual([]); // buffered

    h.service.flushBootstrapped("sub", [
      { agent: { id: "a", updatedAt: "2030-01-01T00:00:00.000Z" } },
    ]);
    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("does not buffer an upsert for a provider that is not visible", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.setProviderVisible(() => false);
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", provider: "pi" }));

    await h.service.forwardLiveAgent(h.managed("a"));
    h.service.flushBootstrapped("sub");

    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("subscription lifecycle", () => {
  test("attention eligibility follows the active directory subscription filter", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "matching", workspaceId: "ws-1", labels: { team: "a" } }));
    h.register(makeAgentPayload({ id: "excluded", workspaceId: "ws-2", labels: { team: "b" } }));

    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(false);

    h.service.beginSubscription({ subscriptionId: "sub", filter: { labels: { team: "a" } } });
    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(true);
    expect(await h.service.includesLiveAgent(h.managed("excluded"))).toBe(false);

    h.service.clearSubscription("sub");
    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(false);
  });

  test("flushBootstrapped is a no-op for a stale subscription id", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));
    await h.service.forwardLiveAgent(h.managed("a"));

    h.service.flushBootstrapped("other-sub");
    expect(h.agentUpdates()).toEqual([]); // still buffering

    h.service.flushBootstrapped("sub");
    expect(h.agentUpdates()).toHaveLength(1);
  });

  test("clearSubscription only clears the current subscription", () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.service.clearSubscription("other-sub");
    expect(h.service.hasSubscription()).toBe(true);

    h.service.clearSubscription("sub");
    expect(h.service.hasSubscription()).toBe(false);
  });

  test("dispose drops the subscription", () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    expect(h.service.hasSubscription()).toBe(true);

    h.service.dispose();
    expect(h.service.hasSubscription()).toBe(false);
  });

  test("removeAgent is a no-op without a subscription", async () => {
    const h = buildHarness();
    await h.service.removeAgent("a");
    expect(h.agentUpdates()).toEqual([]);
  });

  test("removeAgent emits a remove for a live subscription", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");

    await h.service.removeAgent("a");

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });
});

describe("emitStoredAvailability", () => {
  const activeWorkspace = { workspaceId: "ws-1" };

  function availability(
    h: ReturnType<typeof buildHarness>,
    thread: {
      current: () => StoredAgentRecord | null;
      workspace?: () => object | null;
      signal?: AbortSignal;
    },
  ) {
    return h.service.emitStoredAvailability({
      agentId: "a",
      validProviders: new Set(["codex"]),
      current: thread.current,
      currentWorkspace: thread.workspace ?? (() => activeWorkspace),
      signal: thread.signal ?? new AbortController().signal,
    });
  }

  function storedThread(): StoredAgentRecord {
    return { id: "a", provider: "codex", workspaceId: "ws-1" } as unknown as StoredAgentRecord;
  }

  function subscribed() {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {}, syncEnabled: true });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "closed" }));
    return h;
  }

  function nextTurn() {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  test("a removal queued behind a slow refresh is sent after it", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);

    const refresh = availability(h, { current: storedThread });
    const removal = h.service.removeAgent("a");
    await nextTurn();
    placement.resolve();
    await Promise.all([refresh, removal]);

    expect(h.agentUpdates().map((update) => update.kind)).toEqual(["upsert", "remove"]);
  });

  test("a thread archived during a slow refresh is not sent again", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    let stored: StoredAgentRecord | null = storedThread();

    const refresh = availability(h, { current: () => stored });
    await nextTurn();
    // The thread is archived meanwhile. Its stored record is published through the same
    // per-thread queue, so it goes out after the refresh, which rereads the thread and skips it.
    stored = null;
    h.register(
      makeAgentPayload({ id: "a", workspaceId: "ws-1", archivedAt: "2026-12-15T00:00:00.000Z" }),
    );
    const archived = h.service.emitStoredRecord(storedThread());
    placement.resolve();

    await expect(refresh).resolves.toBe(true);
    await archived;
    expect(h.agentUpdates().map((update) => update.kind)).toEqual(["remove"]);
  });

  test("a thread in an archived workspace is skipped", async () => {
    const h = subscribed();

    await expect(availability(h, { current: storedThread, workspace: () => null })).resolves.toBe(
      true,
    );

    expect(h.agentUpdates()).toEqual([]);
  });

  test("a workspace archived while placement is looked up is not sent as active", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    let workspace: object | null = activeWorkspace;

    const refresh = availability(h, { current: storedThread, workspace: () => workspace });
    await nextTurn();
    workspace = null;
    placement.resolve();

    await expect(refresh).resolves.toBe(true);
    expect(h.agentUpdates()).toEqual([]);
    expect(h.counts.sequenced).toBe(0);
  });

  test("a workspace changed while placement is looked up is looked up again", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    let workspace: object = activeWorkspace;

    const refresh = availability(h, { current: storedThread, workspace: () => workspace });
    await nextTurn();
    workspace = { ...activeWorkspace, projectId: "moved" };
    placement.resolve();

    await expect(refresh).resolves.toBe(true);
    expect(h.counts.placements).toBe(2);
    expect(h.agentUpdates().map((update) => update.kind)).toEqual(["upsert"]);
  });

  test("a lookup with no placement is retried when the workspace changed meanwhile", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {}, syncEnabled: true });
    h.service.flushBootstrapped("sub");
    const thread = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "closed" });
    h.register(thread, null);
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    let workspace: object = activeWorkspace;

    const refresh = availability(h, { current: storedThread, workspace: () => workspace });
    await nextTurn();
    // The workspace joins a project while the first lookup still answers from before.
    workspace = { ...activeWorkspace, projectId: "proj-1" };
    h.register(thread, makeProject());
    placement.resolve();

    await expect(refresh).resolves.toBe(true);
    expect(h.counts.placements).toBe(2);
    expect(h.agentUpdates()).toEqual([
      expect.objectContaining({
        kind: "upsert",
        agent: expect.objectContaining({ id: "a" }),
        project: makeProject(),
      }),
    ]);
  });

  test("a failed refresh resolves false and leaves the thread's queue usable", async () => {
    const h = subscribed();

    await expect(
      availability(h, {
        current: storedThread,
        workspace: () => {
          throw new Error("registry unavailable");
        },
      }),
    ).resolves.toBe(false);
    await expect(availability(h, { current: storedThread })).resolves.toBe(true);

    expect(h.loggedErrors).toHaveLength(1);
    expect(h.agentUpdates().map((update) => update.kind)).toEqual(["upsert"]);
  });

  test("shutdown before a queued thread's turn reads nothing for it", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    const shutdown = new AbortController();
    let reads = 0;

    const first = availability(h, { current: storedThread });
    const queued = availability(h, {
      current: () => {
        reads += 1;
        return storedThread();
      },
      signal: shutdown.signal,
    });
    await nextTurn();
    shutdown.abort();
    placement.resolve();
    await Promise.all([first, queued]);

    expect(reads).toBe(0);
    expect(h.agentUpdates().map((update) => update.kind)).toEqual(["upsert"]);
  });

  test("shutdown during the placement lookup stops before visibility and sending", async () => {
    const h = subscribed();
    const placement = deferred<void>();
    h.holdPlacement(placement.promise);
    const shutdown = new AbortController();

    const refresh = availability(h, { current: storedThread, signal: shutdown.signal });
    await nextTurn();
    shutdown.abort();
    placement.resolve();
    await refresh;

    expect(h.counts.visibility).toBe(0);
    expect(h.counts.sequenced).toBe(0);
    expect(h.agentUpdates()).toEqual([]);
  });

  test("an observer that leaves during the visibility check is not sequenced", async () => {
    const h = subscribed();
    const visibility = deferred<void>();
    h.holdVisibility(visibility.promise);

    const refresh = availability(h, { current: storedThread });
    await nextTurn();
    h.service.clearSubscription("sub");
    visibility.resolve();
    await refresh;

    expect(h.counts.sequenced).toBe(0);
    expect(h.agentUpdates()).toEqual([]);
  });

  test("an observer that cannot see the provider is not sequenced", async () => {
    const h = subscribed();
    h.setProviderVisible(() => false);

    await availability(h, { current: storedThread });

    expect(h.counts.sequenced).toBe(0);
    expect(h.agentUpdates()).toEqual([]);
  });
});

test("an idle session skips agent hydration while preserving workspace updates", async () => {
  const h = buildHarness();
  const agent = { ...h.managed("unobserved"), workspaceId: "workspace" };
  // No payload is registered: attempting to hydrate this agent would fail.
  await h.service.forwardLiveAgent(agent);
  expect(h.loggedErrors).toEqual([]);
  expect(h.agentUpdates()).toEqual([]);
  expect(h.workspaceUpdates).toEqual([agent.workspaceId]);
});

test("summary subscriptions emit summary-projected agent upserts while full subscriptions keep full detail", async () => {
  const h = buildHarness();
  const summaryMessages: unknown[] = [];
  const fullMessages: unknown[] = [];
  h.service.beginSubscription({
    subscriptionId: "sub-summary",
    filter: {},
    projection: "summary",
    emit: (message) => summaryMessages.push(message),
  });
  h.service.beginSubscription({
    subscriptionId: "sub-full",
    filter: {},
    projection: "full",
    emit: (message) => fullMessages.push(message),
  });
  h.service.flushBootstrapped("sub-summary");
  h.service.flushBootstrapped("sub-full");

  h.register({
    ...makeAgentPayload({
      id: "a",
      workspaceId: "ws-1",
    }),
    journal: [
      {
        id: "j-1",
        sequence: 1,
        timestamp: "2026-11-30T00:00:00.000Z",
        text: "Journal entry",
      },
    ],
    questions: [
      {
        id: "q-open",
        question: "Open?",
        why: "Need answer",
        blocks: [],
        recommendedDefault: "yes",
        status: "open",
        askedAt: "2026-11-30T00:00:00.000Z",
        askedBy: "a",
      },
      {
        id: "q-closed",
        question: "Closed?",
        why: "Done",
        blocks: [],
        recommendedDefault: "yes",
        status: "answered",
        answer: "yes",
        answeredAt: "2026-11-30T00:00:05.000Z",
        askedAt: "2026-11-30T00:00:00.000Z",
        askedBy: "a",
      },
    ],
    tasks: [
      {
        id: "t-1",
        text: "Task one",
        completed: false,
        status: "in_progress",
        description: "Heavy task description",
        metadata: { detail: "heavy" },
      },
    ],
  });

  await h.service.forwardLiveAgent(h.managed("a"));

  const summaryUpdate = (
    summaryMessages[0] as { payload: { kind: string; agent: AgentSnapshotPayload } }
  ).payload;
  const fullUpdate = (fullMessages[0] as { payload: { kind: string; agent: AgentSnapshotPayload } })
    .payload;

  expect(summaryUpdate.kind).toBe("upsert");
  expect("journal" in summaryUpdate.agent).toBe(false);
  expect(summaryUpdate.agent.questions?.map((q) => q.id)).toEqual(["q-open"]);
  expect(summaryUpdate.agent.tasks).toEqual([
    { id: "t-1", text: "Task one", completed: false, status: "in_progress" },
  ]);

  expect(fullUpdate.kind).toBe("upsert");
  expect(fullUpdate.agent.journal).toHaveLength(1);
  expect(fullUpdate.agent.questions).toHaveLength(2);
  expect(fullUpdate.agent.tasks?.[0]?.description).toBe("Heavy task description");
});

test("emitStoredRecord surfaces placement rejections without unhandledRejection and lets later updates publish", async () => {
  let failNextPlacement = true;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const h = buildHarness({
      buildProjectPlacementForWorkspaceId: async () => {
        if (failNextPlacement) {
          failNextPlacement = false;
          throw new Error("placement failed");
        }
        return makeProject();
      },
    });
    h.service.beginSubscription({ subscriptionId: "sub-stored", filter: {} });
    h.service.flushBootstrapped("sub-stored");
    h.register(makeAgentPayload({ id: "stored-err", workspaceId: "ws-1" }));

    const record = h.stored("stored-err");
    await expect(h.service.emitStoredRecord(record)).rejects.toThrow("placement failed");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandled).toEqual([]);

    const published = await h.service.emitStoredRecord(record);
    expect(published.id).toBe("stored-err");
    expect(h.agentUpdates()).toHaveLength(1);
    expect(h.agentUpdates()[0]).toMatchObject({
      kind: "upsert",
      agent: { id: "stored-err" },
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

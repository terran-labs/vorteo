import { parseStoredAgentRecord } from "./agent-storage.js";
import { describe, expect, it } from "vitest";

import { AGENT_LIFECYCLE_STATUSES } from "./agent-manager.js";
import {
  buildStoredAgentPayload,
  projectAgentSnapshotSummary,
  toAgentPayload,
  toRecentProviderSessionDescriptorPayload,
  toStoredAgentRecord,
  type ManagedAgent,
} from "./agent-projections.js";
import { withAnswerDelivery } from "./questions/model.js";
import type { AgentSession } from "./agent-sdk-types.js";
import type {
  AgentFeature,
  ImportableProviderSession,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

type ManagedAgentOverrides = Omit<Partial<ManagedAgent>, "config" | "pendingPermissions"> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
};

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = new Date("2025-01-01T00:00:00.000Z");
  const baseConfig: AgentSessionConfig = {
    provider: "claude",
    cwd: "/tmp/project",
    modeId: "plan",
    model: "claude-3.5-sonnet",
    providerOptions: { allowedTools: ["Read"] },
  };

  const basePersistence: AgentPersistenceHandle = {
    provider: "claude",
    sessionId: "persist-1",
    metadata: { branch: "feature/refactor" },
  };

  const configOverrides = overrides.config ?? {};
  const {
    config: _ignoredConfig,
    pendingPermissions: pendingPermissionsOverride,
    lifecycle = "idle",
    ...restOverrides
  } = overrides;

  const sessionValue =
    lifecycle === "closed" ? null : (restOverrides.session ?? ({} as AgentSession));
  const activeForegroundTurnIdValue =
    restOverrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  const lastErrorValue =
    restOverrides.lastError ?? (lifecycle === "error" ? "encountered error" : undefined);

  const agent: ManagedAgent = {
    id: "agent-123",
    provider: "claude",
    cwd: "/tmp/project",
    session: sessionValue,
    sessionId: "session-123",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    config: { ...baseConfig, ...configOverrides },
    lifecycle,
    createdAt: now,
    updatedAt: now,
    availableModes: [
      { id: "plan", label: "Planning" },
      { id: "build", label: "Building", description: "Detailed" },
    ],
    currentModeId: "plan",
    pendingPermissions: pendingPermissionsOverride ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: activeForegroundTurnIdValue,
    activeTurnId: activeForegroundTurnIdValue,
    activeTurnStartedAt: lifecycle === "running" ? new Date("2025-01-01T00:00:01.000Z") : null,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: [],
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    },
    persistence: { ...basePersistence },
    lastUsage: undefined,
    lastError: lastErrorValue,
    historyPrimed: true,
    lastUserMessageAt: now,
    attention: { requiresAttention: false },
  };

  return {
    ...agent,
    ...restOverrides,
    lifecycle,
    config: agent.config,
    pendingPermissions: agent.pendingPermissions,
  };
}

it("projects the daemon-owned active turn identity", () => {
  expect(toAgentPayload(createManagedAgent({ lifecycle: "running" })).activeTurn).toEqual({
    turnId: "test-turn-id",
    startedAt: "2025-01-01T00:00:01.000Z",
  });
});

function createPermission(overrides: Partial<AgentPermissionRequest> = {}): AgentPermissionRequest {
  const base: AgentPermissionRequest = {
    id: "perm-1",
    provider: "claude",
    name: "execute_command",
    kind: "tool",
    title: "Run command",
    description: "Execute shell command",
    input: { command: "ls", args: undefined },
    suggestions: [{ behavior: "allow" }],
    metadata: { requestedAt: new Date("2025-02-01T12:00:00.000Z") },
  };
  return { ...base, ...overrides };
}

function createFeature(overrides: Partial<AgentFeature> = {}): AgentFeature {
  return {
    type: "toggle",
    id: "fast_mode",
    label: "Fast mode",
    value: true,
    ...overrides,
  };
}

describe("toStoredAgentRecord", () => {
  it("captures lifecycle metadata, config, and persistence", () => {
    const agent = createManagedAgent({
      currentModeId: "focus",
      persistence: {
        provider: "claude",
        sessionId: "persist-2",
        metadata: { resumedAt: new Date("2025-01-05T00:00:00.000Z"), note: "warm" },
      },
    });

    const record = toStoredAgentRecord(agent, { title: "Refactor Agent" });

    expect(record).toMatchObject({
      id: agent.id,
      provider: agent.provider,
      cwd: agent.cwd,
      title: "Refactor Agent",
      lastStatus: agent.lifecycle,
      lastModeId: "focus",
    });
    expect(record.createdAt).toBe(agent.createdAt.toISOString());
    expect(record.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastActivityAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(record.persistence).toEqual({
      provider: "claude",
      sessionId: "persist-2",
      metadata: {
        resumedAt: "2025-01-05T00:00:00.000Z",
        note: "warm",
      },
    });
    expect(record.runtimeInfo).toEqual({
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    });
    expect(record.config).toEqual({
      modeId: agent.config.modeId,
      model: agent.config.model,
      providerOptions: { allowedTools: ["Read"] },
    });

    record.config!.providerOptions!.allowedTools = ["Bash"];
    expect(agent.config.providerOptions!.allowedTools).toEqual(["Read"]);
    record.persistence!.sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-2");
  });

  it("falls back to config mode when current mode is null and handles null title", () => {
    const agent = createManagedAgent({
      currentModeId: null,
      config: { modeId: "auto" },
      lastUserMessageAt: null,
    });

    const record = toStoredAgentRecord(agent);
    expect(record.title).toBeNull();
    expect(record.lastModeId).toBe("auto");
    expect(record.lastUserMessageAt).toBeNull();
  });

  it("omits config when no serializable fields exist", () => {
    const agent = createManagedAgent({
      config: {
        modeId: undefined,
        model: undefined,
        providerOptions: undefined,
        toolPolicy: undefined,
      },
    });

    const record = toStoredAgentRecord(agent);
    expect(record.config).toBeNull();
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const record = toStoredAgentRecord(agent);
      expect(record.lastStatus).toBe(status);
    }
  });

  it("keeps the last usage through a stored record, so it survives a daemon restart", () => {
    const usage = { contextWindowMaxTokens: 1_000_000, contextWindowUsedTokens: 40_000 };
    const record = toStoredAgentRecord(createManagedAgent({ lastUsage: usage }));
    expect(parseStoredAgentRecord(JSON.parse(JSON.stringify(record))).lastUsage).toEqual(usage);
    expect(buildStoredAgentPayload(record, ["claude"]).lastUsage).toEqual(usage);
  });
});

describe("toAgentPayload", () => {
  it("marks an agent whose session runs in the durable session host, and only that one", () => {
    const hosted = createManagedAgent({
      session: { isDurablyHosted: () => true } as unknown as AgentSession,
    });
    expect(toAgentPayload(hosted).hosted).toBe(true);
    const local = createManagedAgent({
      session: { isDurablyHosted: () => false } as unknown as AgentSession,
    });
    expect(toAgentPayload(local).hosted).toBeUndefined();
    expect(toAgentPayload(createManagedAgent()).hosted).toBeUndefined();
  });

  it("marks a launch preset modified after a Classic model change without exposing instructions", () => {
    const agent = createManagedAgent({
      config: {
        model: "different-model",
        profileLaunch: {
          profile: {
            id: "saved",
            name: "My preset",
            provider: "claude",
            model: "original-model",
            instructions: "Private launch instructions",
          },
        },
        quotaPausedAt: "2026-09-09T00:00:00Z",
      },
    });
    const payload = toAgentPayload(agent);
    expect(payload.profile).toEqual({ id: "saved", name: "My preset (modified)" });
    expect(payload.quotaPausedAt).toBe("2026-09-09T00:00:00Z");
  });
  it("serializes dates, clones arrays, and hides session", () => {
    const permissionA = createPermission({ id: "perm-a" });
    const permissionB = createPermission({
      id: "perm-b",
      provider: "codex",
      metadata: { requestedAt: new Date("2025-02-02T00:00:00.000Z"), extra: { flag: true } },
    });
    const pending = new Map([
      [permissionA.id, permissionA],
      [permissionB.id, permissionB],
    ]);
    const agent = createManagedAgent({
      pendingPermissions: pending,
      lastUsage: { inputTokens: 10, outputTokens: 20 },
      lastError: "boom",
    });

    const payload = toAgentPayload(agent, { title: "UI Payload" });

    expect(payload.createdAt).toBe(agent.createdAt.toISOString());
    expect(payload.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(payload.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(payload.title).toBe("UI Payload");
    expect(payload.model).toBe(agent.config.model);
    expect(payload.thinkingOptionId).toBeNull();
    expect(payload.pendingPermissions.map((item) => item.id)).toEqual(["perm-a", "perm-b"]);
    expect(payload.pendingPermissions[0]).not.toBe(permissionA);
    expect(payload.pendingPermissions[0].input).toEqual({ command: "ls" });
    expect(payload.pendingPermissions[1].metadata).toEqual({
      requestedAt: "2025-02-02T00:00:00.000Z",
      extra: { flag: true },
    });
    expect(payload.runtimeInfo).toEqual(agent.runtimeInfo);
    expect(payload.runtimeInfo).not.toBe(agent.runtimeInfo);
    expect(payload.availableModes).not.toBe(agent.availableModes);
    expect(payload.availableModes).toEqual(agent.availableModes);
    expect(payload.capabilities).not.toBe(agent.capabilities);
    expect(payload.capabilities).toEqual(agent.capabilities);
    expect(payload.lastUsage).toEqual(agent.lastUsage);
    expect(payload.lastUsage).not.toBe(agent.lastUsage);
    expect(payload.lastError).toBe("boom");
    expect((payload as unknown as { session?: unknown }).session).toBeUndefined();

    payload.availableModes[0].label = "Changed";
    expect(agent.availableModes[0].label).toBe("Planning");
    payload.capabilities.supportsStreaming = false;
    expect(agent.capabilities.supportsStreaming).toBe(true);
    payload.pendingPermissions[0].title = "Mutated title";
    expect(permissionA.title).toBe("Run command");
  });

  it("omits usage when any numeric usage field is NaN", () => {
    const fields = [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "totalCostUsd",
      "contextWindowMaxTokens",
      "contextWindowUsedTokens",
    ] as const;

    for (const field of fields) {
      const agent = createManagedAgent({
        lastUsage: {
          inputTokens: 10,
          cachedInputTokens: 5,
          outputTokens: 20,
          totalCostUsd: 0.5,
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 100_000,
          [field]: Number.NaN,
        },
      });

      const payload = toAgentPayload(agent);
      expect(payload.lastUsage).toBeUndefined();
    }
  });

  it("produces null title and current mode even without overrides", () => {
    const agent = createManagedAgent({ currentModeId: null, lastUserMessageAt: null });
    const payload = toAgentPayload(agent);
    expect(payload.title).toBeNull();
    expect(payload.currentModeId).toBeNull();
    expect(payload.lastUserMessageAt).toBeNull();
    expect(payload.pendingPermissions).toEqual([]);
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const payload = toAgentPayload(agent);
      expect(payload.status).toBe(status);
    }
  });

  it("keeps persistence handles sanitized and detached", () => {
    const agent = createManagedAgent({
      persistence: {
        provider: "codex",
        sessionId: "persist-99",
        nativeHandle: { id: "native" } as unknown,
        metadata: {
          restored: new Date("2025-03-01T00:00:00.000Z"),
          empty: {},
          mcpServers: {
            hub: {
              type: "http",
              headers: { Authorization: "Bearer projection-secret" },
            },
          },
        },
      },
    });
    const payload = toAgentPayload(agent);
    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-99",
      nativeHandle: { id: "native" },
      metadata: { restored: "2025-03-01T00:00:00.000Z" },
    });
    (payload.persistence as AgentPersistenceHandle).sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-99");
  });

  it("removes empty persistence metadata after projecting MCP configuration", () => {
    const payload = toAgentPayload(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-mcp-only",
          metadata: { mcpServers: { hub: { type: "http", url: "https://hub.test/mcp" } } },
        },
      }),
    );

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-mcp-only",
    });
  });

  it("strips MCP and system prompt metadata from stored wire payloads while preserving private persistence", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-stored",
          metadata: {
            conversationId: "conversation-stored",
            systemPrompt: "Large system prompt retained on disk",
            daemonAppendSystemPrompt: "Large daemon append prompt retained on disk",
            mcpServers: {
              hub: {
                type: "http",
                headers: { Authorization: "Bearer stored-projection-secret" },
              },
            },
          },
        },
      }),
    );

    const payload = buildStoredAgentPayload(record, ["codex"]);

    expect(record.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
      systemPrompt: "Large system prompt retained on disk",
      daemonAppendSystemPrompt: "Large daemon append prompt retained on disk",
      mcpServers: {
        hub: {
          type: "http",
          headers: { Authorization: "Bearer stored-projection-secret" },
        },
      },
    });
    expect(payload.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
    });
  });

  it("strips system prompts from live wire persistence metadata without mutating the handle", () => {
    const agent = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      persistence: {
        provider: "codex",
        sessionId: "persist-live-prompts",
        metadata: {
          systemPrompt: "Large live system prompt",
          daemonAppendSystemPrompt: "Large live daemon append prompt",
        },
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-live-prompts",
    });
    expect(agent.persistence?.metadata).toEqual({
      systemPrompt: "Large live system prompt",
      daemonAppendSystemPrompt: "Large live daemon append prompt",
    });
  });

  it("drops the injected tool server and its token from stored persistence", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        config: { provider: "claude" },
        persistence: {
          provider: "claude",
          sessionId: "persist-tools",
          metadata: {
            cwd: "/work",
            mcpServers: {
              paseo: {
                type: "http",
                url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
                headers: { Authorization: "Bearer run-scoped-token" },
              },
              hub: {
                type: "http",
                url: "https://hub.test/mcp",
                headers: { Authorization: "Bearer configured-token" },
              },
            },
          },
        },
      }),
    );

    expect(record.persistence?.metadata).toEqual({
      cwd: "/work",
      mcpServers: {
        hub: {
          type: "http",
          url: "https://hub.test/mcp",
          headers: { Authorization: "Bearer configured-token" },
        },
      },
    });
  });

  it("carries a stored lastError onto the payload", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({ provider: "codex", config: { provider: "codex" }, lastError: "boom" }),
    );

    expect(buildStoredAgentPayload(record, ["codex"]).lastError).toBe("boom");
    expect(buildStoredAgentPayload({ ...record, lastError: null }, ["codex"])).not.toHaveProperty(
      "lastError",
    );
  });

  it("omits lastUsage when not available", () => {
    const agent = createManagedAgent({ lastUsage: undefined });
    const payload = toAgentPayload(agent);
    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("preserves context window usage fields when they are valid numbers", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 42_000,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 42_000,
    });
  });

  it("omits lastUsage when context window usage fields are invalid", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: "200000" as unknown as number,
        contextWindowUsedTokens: NaN,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("keeps existing lastUsage behavior when context window fields are absent", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 1.25,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      totalCostUsd: 1.25,
    });
  });

  it("includes features in the snapshot payload", () => {
    const features = [createFeature()];
    const agent = createManagedAgent({ features });

    const payload = toAgentPayload(agent);

    expect(payload.features).toEqual(features);
  });
});

describe("toRecentProviderSessionDescriptorPayload", () => {
  it("projects provider import rows to provider-opaque public recent sessions", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "codex-custom",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
    };

    const payload = toRecentProviderSessionDescriptorPayload(session, {
      providerLabel: "Custom Codex",
    });

    expect(payload).toEqual({
      providerId: "codex-custom",
      providerLabel: "Custom Codex",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: "2026-04-30T12:34:56.000Z",
    });
    expect(payload).not.toHaveProperty("providerKind");
    expect(payload).not.toHaveProperty("sessionId");
    expect(payload).not.toHaveProperty("nativeHandle");
  });

  it("preserves null prompt previews", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "claude-custom",
      providerHandleId: "provider-session-id",
      cwd: "/tmp/project",
      title: null,
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
      firstPromptPreview: null,
      lastPromptPreview: null,
    };

    expect(
      toRecentProviderSessionDescriptorPayload(session, {
        providerLabel: "Custom Claude",
      }),
    ).toMatchObject({
      providerId: "claude-custom",
      providerLabel: "Custom Claude",
      providerHandleId: "provider-session-id",
      firstPromptPreview: null,
      lastPromptPreview: null,
    });
  });
});

it("persists installation skill selections without fabricating a profile", () => {
  const snapshot = {
    capturedAt: "now",
    provider: "codex",
    skills: [
      { identity: "shared", name: "Shared", path: "/private/frozen", sha256: "a".repeat(64) },
    ],
  };
  const agent = createManagedAgent({ config: { skillSnapshot: snapshot } });
  const stored = parseStoredAgentRecord(toStoredAgentRecord(agent));
  expect(stored.config?.skillSnapshot).toEqual(snapshot);
  expect(stored.config?.profileLaunch).toBeUndefined();
});

it("retains a checklist in live, persisted, and closed directory snapshots", () => {
  const tasks = [{ id: "one", text: "Verify", completed: true }];
  const agent = createManagedAgent({ tasks });
  expect(toAgentPayload(agent).tasks).toEqual(tasks);
  const stored = parseStoredAgentRecord(toStoredAgentRecord(agent));
  expect(stored.tasks).toEqual(tasks);
  expect(buildStoredAgentPayload(stored, ["claude"]).tasks).toEqual(tasks);
});

describe("projectAgentSnapshotSummary", () => {
  it("sends an emptied dependency list, so the app stops showing the old one", () => {
    const agent = createManagedAgent({
      tasks: [
        {
          id: "t-1",
          text: "No longer waiting",
          completed: false,
          status: "pending",
          source: "vorteo",
          blockedBy: [],
        },
      ],
    });
    expect(projectAgentSnapshotSummary(toAgentPayload(agent)).tasks?.[0]?.blockedBy).toEqual([]);
  });

  it("omits journal, closed questions, heavy task fields, and prompt metadata without mutating input", () => {
    const agent = createManagedAgent({
      backgroundWork: [
        {
          id: "watch",
          kind: "monitor",
          title: "Watch build",
          status: "running",
          startedAt: "2026-11-30T10:00:00.000Z",
        },
      ],
      journal: [
        {
          id: "j-1",
          sequence: 1,
          timestamp: "2026-11-30T00:00:00.000Z",
          text: "Completed milestone.",
          machineContext: "commit=abc123",
        },
      ],
      questions: [
        {
          id: "q-open",
          question: "Ship now?",
          why: "Need owner signoff",
          blocks: ["t-1"],
          recommendedDefault: "yes",
          status: "open",
          askedAt: "2026-11-30T00:01:00.000Z",
          askedBy: "agent-1",
        },
        {
          id: "q-postponed",
          question: "Which signing key?",
          why: "Needed for the release",
          recommendedDefault: "the current one",
          status: "open",
          askedAt: "2026-11-30T00:01:30.000Z",
          askedBy: "agent-1",
          postponedAt: "2026-11-30T00:02:00.000Z",
        },
        {
          id: "q-answered",
          question: "Earlier choice?",
          why: "Resolved",
          blocks: [],
          recommendedDefault: "a",
          status: "answered",
          answer: "a",
          answeredAt: "2026-11-30T00:00:30.000Z",
          answerDeliveredAt: "2026-11-30T00:00:31.000Z",
          askedAt: "2026-11-30T00:00:10.000Z",
          askedBy: "agent-1",
        },
        {
          id: "q-waiting",
          question: "Which name?",
          why: "Not delivered yet",
          blocks: [],
          recommendedDefault: "a",
          status: "answered",
          answer: "a",
          answeredAt: "2026-11-30T00:02:00.000Z",
          askedAt: "2026-11-30T00:01:30.000Z",
          askedBy: "agent-1",
        },
      ],
      tasks: [
        {
          id: "t-1",
          text: "Ship projection",
          completed: false,
          status: "in_progress",
          progress: 50,
          source: "vorteo",
          checks: [{ text: "Tests pass", done: true }],
          description: "Long description text that directory cards do not display",
          activeForm: "Working on projection",
          owner: "worker-1",
          blockedBy: ["t-0"],
          metadata: {
            rawLog: "very large metadata blob",
            agentId: "worker-agent-42",
          },
          wakeCondition: { kind: "deadline", at: "2026-12-01T00:00:00.000Z" },
        },
        {
          id: "t-done-history",
          text: "Older validated task",
          completed: true,
          status: "completed",
          source: "vorteo",
          completedAt: "2026-11-29T00:00:00.000Z",
          validatedAt: "2026-11-29T01:00:00.000Z",
        },
        {
          id: "t-archived",
          text: "Archived historical task",
          completed: true,
          status: "completed",
          source: "vorteo",
          archivedAt: "2026-11-30T00:05:00.000Z",
        },
      ],
      persistence: {
        provider: "claude",
        sessionId: "sess-1",
        metadata: {
          systemPrompt: "Huge system prompt",
          daemonAppendSystemPrompt: "Huge daemon prompt",
          model: "claude-opus-4-6",
        },
      },
    });
    const full = {
      ...toAgentPayload(agent),
      persistence: {
        provider: "claude" as const,
        sessionId: "sess-1",
        metadata: {
          systemPrompt: "Huge system prompt",
          daemonAppendSystemPrompt: "Huge daemon prompt",
          model: "claude-opus-4-6",
        },
      },
    };
    const summary = projectAgentSnapshotSummary(full);

    expect(summary.backgroundWork).toEqual(agent.backgroundWork);
    expect("journal" in summary).toBe(false);
    // A postponed question stays listed, with its mark, so every client can file it apart.
    expect(summary.questions?.map((q) => [q.id, q.postponedAt])).toEqual([
      ["q-open", undefined],
      ["q-postponed", "2026-11-30T00:02:00.000Z"],
    ]);
    // An answer still queued is listed only for a client that drops it again afterwards.
    const queue = { paused: false, answers: new Map([["q-waiting", { sending: false }]]) };
    const context = { status: "running", archived: false, usageLimited: false, queue };
    const listed = (change: Partial<Parameters<typeof withAnswerDelivery>[1]>) =>
      projectAgentSnapshotSummary(
        { ...full, questions: withAnswerDelivery(full.questions!, { ...context, ...change }) },
        { waitingAnswers: true },
      ).questions?.map((q) => [q.id, q.answerDelivery?.state, q.answerDelivery?.reason]);
    const open = [
      ["q-open", undefined, undefined],
      ["q-postponed", undefined, undefined],
    ];
    expect(listed({})).toEqual([...open, ["q-waiting", "next_turn", undefined]]);
    expect(listed({ status: "error" })).toEqual([
      ...open,
      ["q-waiting", "not_running", "turn_failed"],
    ]);
    // A usage limit clears by itself, so it is not reported as a failed turn.
    expect(listed({ status: "error", usageLimited: true })).toEqual([
      ...open,
      ["q-waiting", "not_running", "usage_limit"],
    ]);
    // Nothing behind a failed message is delivered, whatever else holds.
    expect(listed({ queue: { ...queue, blocked: "delivery_failed" } })).toEqual([
      ...open,
      ["q-waiting", "not_running", "delivery_failed"],
    ]);
    // Not queued any more, or on an archived thread: it will not be delivered, so it says nothing.
    expect(listed({ queue: null })).toEqual(open);
    expect(listed({ archived: true })).toEqual(open);
    // Directory summaries keep every unarchived task (including completed/validated) and raw checks[],
    // omitting only archived tasks and reporting their count in taskHistoryCounts.archived.
    expect(summary.tasks).toEqual([
      {
        id: "t-1",
        text: "Ship projection",
        completed: false,
        status: "in_progress",
        owner: "worker-1",
        progress: 50,
        checks: [{ text: "Tests pass", done: true }],
        source: "vorteo",
        blockedBy: ["t-0"],
        wakeConditionKind: "deadline",
        linkedAgentId: "worker-agent-42",
      },
      {
        id: "t-done-history",
        text: "Older validated task",
        completed: true,
        status: "completed",
        source: "vorteo",
        completedAt: "2026-11-29T00:00:00.000Z",
        validatedAt: "2026-11-29T01:00:00.000Z",
      },
    ]);
    expect(summary.taskHistoryCounts).toEqual({ completed: 0, archived: 1 });
    expect(summary.persistence).toEqual({
      provider: "claude",
      sessionId: "sess-1",
      metadata: { model: "claude-opus-4-6" },
    });

    // Input snapshot remains untouched.
    expect(full.journal).toHaveLength(1);
    expect(full.questions).toHaveLength(4);
    expect(full.tasks?.[0]?.description).toContain("Long description");
    expect(full.persistence?.metadata).toMatchObject({
      systemPrompt: "Huge system prompt",
      daemonAppendSystemPrompt: "Huge daemon prompt",
    });
  });

  it("drops persistence.metadata when only prompt fields were present", () => {
    const full = {
      ...toAgentPayload(createManagedAgent()),
      persistence: {
        provider: "codex" as const,
        sessionId: "sess-2",
        metadata: {
          systemPrompt: "Only prompt",
          daemonAppendSystemPrompt: "Only append",
        },
      },
    };

    const summary = projectAgentSnapshotSummary(full);
    expect(summary.persistence).toEqual({
      provider: "codex",
      sessionId: "sess-2",
    });
    expect("metadata" in (summary.persistence ?? {})).toBe(false);
  });
});

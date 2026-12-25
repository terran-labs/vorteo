import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { writeFileAtomic } from "../atomic-file.js";
import { toAgentPersistenceHandle } from "../persistence-hooks.js";
import { AgentManager } from "./agent-manager.js";
import {
  ensureAgentLoaded,
  loadTimelineHistory,
  TimelineHistoryRetryError,
  type AgentLoaderManager,
} from "./agent-loading.js";
import { startAgentRun } from "./agent-prompt.js";
import { AgentStorage } from "./agent-storage.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

test("loads archived records for history and active records with the interactive default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-purpose-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("expected Codex test client");
  }

  const resumeOptions: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => await baseClient.createSession(config, launchContext),
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> => {
      resumeOptions.push(options);
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const archivedId = "00000000-0000-4000-8000-000000000301";
  const activeId = "00000000-0000-4000-8000-000000000302";

  try {
    const archived = await manager.createAgent({ provider: "codex", cwd: root }, archivedId, {
      workspaceId: "workspace-archived",
    });
    await manager.archiveAgent(archived.id);

    const active = await manager.createAgent({ provider: "codex", cwd: root }, activeId, {
      workspaceId: "workspace-active",
    });
    await manager.closeAgent(active.id);

    await ensureAgentLoaded(archived.id, { agentManager: manager, agentStorage: storage, logger });
    await ensureAgentLoaded(active.id, { agentManager: manager, agentStorage: storage, logger });

    expect(resumeOptions).toEqual([{ purpose: "history" }, { purpose: "interactive" }]);
  } finally {
    await Promise.all([
      manager.closeAgent(archivedId).catch(() => undefined),
      manager.closeAgent(activeId).catch(() => undefined),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("resuming a stored agent keeps its unread flag and its last-activity time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-resume-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000401";
  const lastActive = "2026-01-02T03:04:05.000Z";
  const markedUnread = "2026-01-09T03:04:05.000Z";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await storage.get(agentId);
    if (!stored) {
      throw new Error("expected a stored agent");
    }
    // The agent finished days ago, and was marked unread later without being opened, which
    // moves `updatedAt` on its own. Clients already hold that newer time, and
    // `acceptAgentDirectoryUpdate` drops anything older, so the resumed agent must not come
    // back carrying only `lastActivityAt`.
    await storage.upsert({
      ...stored,
      updatedAt: markedUnread,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });

    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();

    // Loading the runtime is neither the agent working nor the user reading the chat.
    // Forging either rewrites the workspace's "last used" and drops it out of Ready to review.
    const resumed = await storage.get(agentId);
    expect(resumed?.requiresAttention).toBe(true);
    expect(resumed?.attentionReason).toBe("finished");
    expect(resumed?.updatedAt).toBe(markedUnread);
    expect(resumed?.lastActivityAt).toBe(markedUnread);
    expect(manager.getAgent(agentId)?.attention.requiresAttention).toBe(true);
    expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(markedUnread);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["cold load", "direct resume"] as const)(
  "%s reads the record written by a queued update",
  async (entry) => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-loading-queued-record-"));
    const logger = createTestLogger();
    const writeStarted = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    let holdNextWrite = false;
    const storage = new AgentStorage(path.join(root, "agents"), logger, async (...args) => {
      if (holdNextWrite) {
        holdNextWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      await writeFileAtomic(...args);
    });
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    const agentId = "00000000-0000-4000-8000-000000000402";
    try {
      await manager.createAgent({ provider: "codex", cwd: root, modeId: "auto" }, agentId, {});
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();
      const stored = await storage.get(agentId);
      const handle = toAgentPersistenceHandle(
        manager.getRegisteredProviderIds(),
        stored?.persistence,
      );
      if (!stored || !handle) throw new Error("expected a stored agent with persistence");

      holdNextWrite = true;
      const written = storage.upsert({
        ...stored,
        lastModeId: "read-only",
        launchEnv: { QUEUED_RECORD_TEST: "written" },
      });
      try {
        await writeStarted.promise;
        const loading =
          entry === "cold load"
            ? ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger })
            : manager.resumeAgentFromPersistence(handle, { cwd: root }, agentId);
        // Let the load reach storage while the new record is still being written.
        await setImmediate();
        releaseWrite.resolve();
        await written;
        const loaded = await loading;
        if (entry === "cold load") {
          expect(loaded.config.modeId).toBe("read-only");
        } else {
          expect(loaded.launchEnv).toEqual({ QUEUED_RECORD_TEST: "written" });
        }
      } finally {
        releaseWrite.resolve();
        await written.catch(() => undefined);
      }
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("loads an archived agent's history after its working directory is removed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-cwd-"));
  const worktree = path.join(root, "managed-worktree");
  await mkdir(worktree, { recursive: true });
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000501";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: worktree }, agentId, {
      workspaceId: "workspace-worktree",
    });
    await startAgentRun(manager, agent.id, "what did you change", logger, {});
    // Dispatching a run does not finish it: the provider appends the reply to its
    // history afterwards, and the turn is finalized only once that append lands.
    // Archive after the turn is finalized so the transcript this test reads back is
    // already on disk when the worktree goes away.
    const finished = await manager.waitForAgentEvent(agent.id);
    expect(finished.status).toBe("idle");
    await manager.archiveAgent(agent.id);
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    // Archiving the workspace removes the worktree it owned. The agent's history is
    // persisted and reading it must not depend on that directory still being there.
    await rm(worktree, { recursive: true, force: true });

    const loaded = await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });

    expect(loaded.id).toBe(agentId);
    // The transcript is replayed from the provider's persisted history, so the reply the
    // agent gave before the worktree went away is still readable.
    const replies = manager
      .getTimeline(agentId)
      .filter((item) => item.type === "assistant_message");
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((item) => item.type === "assistant_message" && item.text.length > 0)).toBe(
      true,
    );
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

interface FlakyHistoryClient {
  client: AgentClient;
  historyReads: () => number;
  failNextReads: (count: number) => void;
  holdNextRead: () => () => void;
}

function createFlakyHistoryClient(baseClient: AgentClient): FlakyHistoryClient {
  let reads = 0;
  let failures = 0;
  let gate: Promise<void> | null = null;
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config, launchContext) =>
      await baseClient.createSession(config, launchContext),
    resumeSession: async (handle, overrides, launchContext, options) => {
      const session = await baseClient.resumeSession(handle, overrides, launchContext, options);
      const readHistory = session.streamHistory.bind(session);
      session.streamHistory = async function* () {
        reads += 1;
        if (gate) {
          const held = gate;
          gate = null;
          await held;
        }
        if (failures > 0) {
          failures -= 1;
          throw new Error("Session host connection closed.");
        }
        yield* readHistory();
      };
      return session;
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  return {
    client,
    historyReads: () => reads,
    failNextReads: (count) => {
      failures = count;
    },
    holdNextRead: () => {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

function replyText(items: ReturnType<AgentManager["getTimeline"]>): string {
  return items.map((item) => (item.type === "assistant_message" ? item.text : "")).join("");
}

/** Records a finished turn, then drops the manager the way a daemon restart does. */
async function createStoredAgentWithReply(params: {
  client: AgentClient;
  storage: AgentStorage;
  agentId: string;
  cwd: string;
}): Promise<number> {
  const { client, storage, agentId, cwd } = params;
  const logger = createTestLogger();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd }, agentId, {
    workspaceId: "workspace-history",
  });
  await startAgentRun(manager, agent.id, "summarize the change", logger, {});
  const finished = await manager.waitForAgentEvent(agent.id);
  expect(finished.status).toBe("idle");
  const rowCount = manager.getTimeline(agent.id).length;
  await manager.closeAgent(agent.id);
  await manager.flush();
  await storage.flush();
  return rowCount;
}

test("a registered agent whose history failed to load retries it on the next load", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-retry-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) throw new Error("expected Codex test client");
  const flaky = createFlakyHistoryClient(baseClient);
  const manager = new AgentManager({ clients: { codex: flaky.client }, registry: storage, logger });
  const agentId = "00000000-0000-4000-8000-000000000601";
  const deps = { agentManager: manager, agentStorage: storage, logger };

  try {
    const rowCount = await createStoredAgentWithReply({
      client: baseClient,
      storage,
      agentId,
      cwd: root,
    });
    expect(rowCount).toBeGreaterThan(0);

    flaky.failNextReads(2);
    await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow("Session host connection");
    // Resume registered the agent before its history read failed.
    expect(manager.getAgent(agentId)).not.toBeNull();
    expect(manager.getTimeline(agentId)).toEqual([]);
    expect(manager.needsTimelineHydration(agentId)).toBe(true);

    await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow("Session host connection");
    expect(flaky.historyReads()).toBe(2);

    await ensureAgentLoaded(agentId, deps);
    expect(flaky.historyReads()).toBe(3);
    expect(manager.getTimeline(agentId)).toHaveLength(rowCount);
    expect(manager.fetchTimeline(agentId).rows.length).toBeGreaterThan(0);
    expect(manager.needsTimelineHydration(agentId)).toBe(false);

    // Primed agents return from memory without another provider read.
    await ensureAgentLoaded(agentId, deps);
    expect(flaky.historyReads()).toBe(3);
    expect(manager.getTimeline(agentId)).toHaveLength(rowCount);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent loads share one history retry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-concurrent-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) throw new Error("expected Codex test client");
  const flaky = createFlakyHistoryClient(baseClient);
  const manager = new AgentManager({ clients: { codex: flaky.client }, registry: storage, logger });
  const agentId = "00000000-0000-4000-8000-000000000602";
  const deps = { agentManager: manager, agentStorage: storage, logger };

  try {
    const rowCount = await createStoredAgentWithReply({
      client: baseClient,
      storage,
      agentId,
      cwd: root,
    });

    flaky.failNextReads(1);
    await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow("Session host connection");

    const release = flaky.holdNextRead();
    const first = ensureAgentLoaded(agentId, deps);
    const second = ensureAgentLoaded(agentId, deps);
    release();
    const [firstAgent, secondAgent] = await Promise.all([first, second]);

    expect(firstAgent.id).toBe(agentId);
    expect(secondAgent.id).toBe(agentId);
    expect(flaky.historyReads()).toBe(2);
    expect(manager.getTimeline(agentId)).toHaveLength(rowCount);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a retry after new turns replaces the partial timeline with the full history", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-partial-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) throw new Error("expected Codex test client");
  const flaky = createFlakyHistoryClient(baseClient);
  const manager = new AgentManager({ clients: { codex: flaky.client }, registry: storage, logger });
  const agentId = "00000000-0000-4000-8000-000000000603";
  const deps = { agentManager: manager, agentStorage: storage, logger };

  try {
    await createStoredAgentWithReply({ client: baseClient, storage, agentId, cwd: root });

    flaky.failNextReads(1);
    await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow("Session host connection");

    // The owner keeps chatting: only the new turn reaches the in-memory timeline.
    await startAgentRun(manager, agentId, "and the tests?", logger, {});
    const running = manager.waitForAgentEvent(agentId);
    // A run in flight may hold rows the provider has not written yet.
    expect(manager.needsTimelineHydration(agentId)).toBe(false);
    expect((await running).status).toBe("idle");
    const partialText = replyText(manager.getTimeline(agentId));
    expect(partialText).not.toBe("");
    const partialEpoch = manager.fetchTimeline(agentId).epoch;
    expect(manager.needsTimelineHydration(agentId)).toBe(true);

    await ensureAgentLoaded(agentId, deps);
    // Both turns give the fake's same reply; the replay restores the earlier one too.
    expect(replyText(manager.getTimeline(agentId))).toBe(partialText.repeat(2));
    expect(manager.fetchTimeline(agentId).epoch).not.toBe(partialEpoch);
    expect(manager.needsTimelineHydration(agentId)).toBe(false);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("loading a handle-less switched stored agent preserves timestamps, attention, usage, and switch history across idle close and reopen", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-switched-handleless-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const clients = createTestAgentClients();
  const manager = new AgentManager({
    clients,
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000701";
  const switchId = "00000000-0000-4000-8000-000000000702";
  const createdAt = "2026-02-01T10:00:00.000Z";
  const lastUserMessageAt = "2026-02-02T11:30:00.000Z";
  const updatedAt = "2026-02-03T12:45:00.000Z";
  const switchedAt = "2026-02-03T12:40:00.000Z";
  const marker = {
    type: "profile_switch" as const,
    switchId,
    reason: "manual" as const,
    from: { provider: "codex", model: "gpt-5.4-mini" },
    to: { provider: "claude", model: "sonnet" },
    carriedContextChars: 120,
  };
  const retainedEvents = [
    {
      timestamp: "2026-02-02T11:30:00.000Z",
      item: { type: "user_message" as const, text: "audit the migration plan" },
    },
    {
      timestamp: "2026-02-02T11:31:00.000Z",
      item: { type: "assistant_message" as const, text: "Migration plan looks clean." },
    },
    {
      timestamp: switchedAt,
      item: marker,
    },
  ];

  try {
    await storage.switchHistory.writeSegment(agentId, {
      switchId,
      previousSwitchId: null,
      events: retainedEvents,
    });
    await storage.upsert({
      id: agentId,
      provider: "claude",
      cwd: root,
      workspaceId: "workspace-switched",
      createdAt,
      updatedAt,
      lastActivityAt: switchedAt,
      lastUserMessageAt,
      title: "Switched Coordinator",
      labels: { role: "builder", team: "core" },
      owner: { type: "schedule", id: "sched-1" },
      createdByAgentId: "00000000-0000-4000-8000-000000000700",
      launchEnv: { CUSTOM_FLAG: "1" },
      lastStatus: "closed",
      lastModeId: "auto",
      config: { provider: "claude", cwd: root, model: "sonnet", modeId: "auto" },
      runtimeInfo: { provider: "claude", sessionId: null, model: "sonnet", modeId: "auto" },
      features: [],
      persistence: null,
      lastUsage: { inputTokens: 420, outputTokens: 180 },
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: switchedAt,
      profileSwitches: [{ switchedAt, marker }],
      archivedAt: null,
    });

    const loaded = await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await manager.flush();
    await storage.flush();

    expect(loaded.createdAt.toISOString()).toBe(createdAt);
    expect(loaded.updatedAt.toISOString()).toBe(updatedAt);
    expect(loaded.lastUserMessageAt?.toISOString()).toBe(lastUserMessageAt);
    expect(loaded.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "finished",
    });
    expect(loaded.attention.attentionTimestamp.toISOString()).toBe(switchedAt);
    expect(loaded.lastUsage).toEqual({ inputTokens: 420, outputTokens: 180 });
    expect(loaded.labels).toEqual({ role: "builder", team: "core" });
    expect(loaded.owner).toEqual({ type: "schedule", id: "sched-1" });
    expect(loaded.createdByAgentId).toBe("00000000-0000-4000-8000-000000000700");
    expect(loaded.launchEnv).toEqual({ CUSTOM_FLAG: "1" });
    expect(manager.needsTimelineHydration(agentId)).toBe(false);

    const timelineItems = manager.getTimeline(agentId);
    expect(timelineItems).toEqual(retainedEvents.map((entry) => entry.item));
    const fetched = manager.fetchTimeline(agentId);
    expect(fetched.rows).toHaveLength(retainedEvents.length);

    const persisted = await storage.get(agentId);
    expect(persisted?.createdAt).toBe(createdAt);
    expect(persisted?.updatedAt).toBe(updatedAt);
    expect(persisted?.requiresAttention).toBe(true);

    // Idle release retains the complete hydrated timeline and serves it passively.
    await manager.closeAgent(agentId);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(manager.hasCompleteRetainedTimeline(agentId)).toBe(true);
    const savedWhileClosed = await manager.fetchSavedTimeline(agentId, undefined, undefined, {
      useRetainedTimeline: manager.hasCompleteRetainedTimeline(agentId),
    });
    expect(savedWhileClosed.epoch).toBe(fetched.epoch);
    expect(savedWhileClosed.rows).toHaveLength(retainedEvents.length);

    // Reopening in the same process keeps the same timeline without duplicating rows.
    await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(manager.getTimeline(agentId)).toEqual(retainedEvents.map((entry) => entry.item));
    expect(manager.fetchTimeline(agentId).epoch).toBe(fetched.epoch);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("closing a switched agent with an empty in-memory timeline does not poison completeRetainedTimelines", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-empty-retained-guard-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000703";
  const switchId = "00000000-0000-4000-8000-000000000704";
  const switchedAt = "2026-02-04T09:00:00.000Z";
  const marker = {
    type: "profile_switch" as const,
    switchId,
    reason: "manual" as const,
    from: { provider: "codex", model: "gpt-5.4-mini" },
    to: { provider: "claude", model: "sonnet" },
    carriedContextChars: 64,
  };
  const retainedEvents = [
    {
      timestamp: "2026-02-04T08:55:00.000Z",
      item: { type: "user_message" as const, text: "keep retained history intact" },
    },
    {
      timestamp: switchedAt,
      item: marker,
    },
  ];

  try {
    await storage.switchHistory.writeSegment(agentId, {
      switchId,
      previousSwitchId: null,
      events: retainedEvents,
    });
    const record = {
      id: agentId,
      provider: "claude",
      cwd: root,
      workspaceId: "workspace-guard",
      createdAt: "2026-02-04T08:00:00.000Z",
      updatedAt: switchedAt,
      lastActivityAt: switchedAt,
      lastUserMessageAt: "2026-02-04T08:55:00.000Z",
      title: "Guard Test",
      labels: {},
      lastStatus: "closed" as const,
      lastModeId: "auto",
      config: { provider: "claude", cwd: root, model: "sonnet", modeId: "auto" },
      runtimeInfo: { provider: "claude", sessionId: null, model: "sonnet", modeId: "auto" },
      features: [],
      persistence: null,
      profileSwitches: [{ switchedAt, marker }],
      archivedAt: null,
    };
    await storage.upsert(record);

    // Register with an empty timeline while profileSwitches is present on the agent.
    await manager.createAgent({ provider: "claude", cwd: root, model: "sonnet" }, agentId, {
      workspaceId: "workspace-guard",
    });
    expect(manager.getTimeline(agentId)).toEqual([]);

    await manager.closeAgent(agentId);
    expect(manager.hasCompleteRetainedTimeline(agentId)).toBe(false);

    const saved = await manager.fetchSavedTimeline(
      agentId,
      undefined,
      () => manager.readStoredSwitchHistory(record, (async function* () {})()),
      { useRetainedTimeline: manager.hasCompleteRetainedTimeline(agentId) },
    );
    expect(saved.rows.map((row) => row.item)).toEqual(retainedEvents.map((entry) => entry.item));
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("loading an unstarted unswitched stored agent preserves timestamps and leaves timeline empty", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-unstarted-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000705";
  const createdAt = "2026-02-05T10:00:00.000Z";
  const updatedAt = "2026-02-05T10:05:00.000Z";

  try {
    await storage.upsert({
      id: agentId,
      provider: "claude",
      cwd: root,
      workspaceId: "workspace-unstarted",
      createdAt,
      updatedAt,
      lastActivityAt: updatedAt,
      lastUserMessageAt: null,
      title: "Unstarted Thread",
      labels: {},
      lastStatus: "closed",
      lastModeId: "auto",
      config: { provider: "claude", cwd: root, model: "sonnet", modeId: "auto" },
      runtimeInfo: { provider: "claude", sessionId: null, model: "sonnet", modeId: "auto" },
      features: [],
      persistence: null,
      archivedAt: null,
    });

    const loaded = await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await manager.flush();
    await storage.flush();

    expect(loaded.createdAt.toISOString()).toBe(createdAt);
    expect(loaded.updatedAt.toISOString()).toBe(updatedAt);
    expect(manager.getTimeline(agentId)).toEqual([]);
    expect(manager.needsTimelineHydration(agentId)).toBe(false);
    expect((await storage.get(agentId))?.updatedAt).toBe(updatedAt);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("loading an archived handle-less switched agent hydrates switch history after its cwd is removed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-archived-switched-"));
  const worktree = path.join(root, "removed-worktree");
  await mkdir(worktree, { recursive: true });
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000706";
  const switchId = "00000000-0000-4000-8000-000000000707";
  const switchedAt = "2026-02-06T09:00:00.000Z";
  const marker = {
    type: "profile_switch" as const,
    switchId,
    reason: "manual" as const,
    from: { provider: "codex", model: "gpt-5.4-mini" },
    to: { provider: "claude", model: "sonnet" },
    carriedContextChars: 42,
  };

  try {
    await storage.switchHistory.writeSegment(agentId, {
      switchId,
      previousSwitchId: null,
      events: [
        {
          timestamp: "2026-02-06T08:50:00.000Z",
          item: { type: "user_message", text: "archived switched prompt" },
        },
        { timestamp: switchedAt, item: marker },
      ],
    });
    await storage.upsert({
      id: agentId,
      provider: "claude",
      cwd: worktree,
      workspaceId: "workspace-archived-switched",
      createdAt: "2026-02-06T08:00:00.000Z",
      updatedAt: switchedAt,
      lastActivityAt: switchedAt,
      lastUserMessageAt: "2026-02-06T08:50:00.000Z",
      title: "Archived Switched",
      labels: {},
      lastStatus: "closed",
      lastModeId: "auto",
      config: { provider: "claude", cwd: worktree, model: "sonnet", modeId: "auto" },
      runtimeInfo: { provider: "claude", sessionId: null, model: "sonnet", modeId: "auto" },
      features: [],
      persistence: null,
      profileSwitches: [{ switchedAt, marker }],
      archivedAt: "2026-02-07T00:00:00.000Z",
    });

    await rm(worktree, { recursive: true, force: true });

    await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(manager.getTimeline(agentId)).toEqual([
      { type: "user_message", text: "archived switched prompt" },
      marker,
    ]);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reopening a handle-less switched agent after failed hydration and close re-hydrates switch history cleanly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-failed-hydration-reopen-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().claude;
  if (!baseClient) throw new Error("expected Claude test client");

  let failFirstStream = true;
  const flakyClaude: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config, launchContext) => {
      const session = await baseClient.createSession(config, launchContext);
      const readHistory = session.streamHistory.bind(session);
      session.streamHistory = async function* () {
        if (failFirstStream) {
          failFirstStream = false;
          throw new Error("Transient history read error");
        }
        yield* readHistory();
      };
      return session;
    },
    resumeSession: async (handle, overrides, launchContext, options) =>
      await baseClient.resumeSession(handle, overrides, launchContext, options),
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };

  const manager = new AgentManager({
    clients: { claude: flakyClaude },
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000708";
  const switchId = "00000000-0000-4000-8000-000000000709";
  const switchedAt = "2026-02-08T10:00:00.000Z";
  const marker = {
    type: "profile_switch" as const,
    switchId,
    reason: "manual" as const,
    from: { provider: "codex", model: "gpt-5.4-mini" },
    to: { provider: "claude", model: "sonnet" },
    carriedContextChars: 80,
  };
  const retainedEvents = [
    {
      timestamp: "2026-02-08T09:50:00.000Z",
      item: { type: "user_message" as const, text: "recover after failed hydration" },
    },
    { timestamp: switchedAt, item: marker },
  ];

  try {
    await storage.switchHistory.writeSegment(agentId, {
      switchId,
      previousSwitchId: null,
      events: retainedEvents,
    });
    await storage.upsert({
      id: agentId,
      provider: "claude",
      cwd: root,
      workspaceId: "workspace-reopen",
      createdAt: "2026-02-08T09:00:00.000Z",
      updatedAt: switchedAt,
      lastActivityAt: switchedAt,
      lastUserMessageAt: "2026-02-08T09:50:00.000Z",
      title: "Retry Switched",
      labels: {},
      lastStatus: "closed",
      lastModeId: "auto",
      config: { provider: "claude", cwd: root, model: "sonnet", modeId: "auto" },
      runtimeInfo: { provider: "claude", sessionId: null, model: "sonnet", modeId: "auto" },
      features: [],
      persistence: null,
      profileSwitches: [{ switchedAt, marker }],
      archivedAt: null,
    });

    await expect(
      ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger }),
    ).rejects.toThrow("Transient history read error");
    expect(manager.needsTimelineHydration(agentId)).toBe(true);

    // Close before hydration succeeds: timeline must not be marked complete.
    await manager.closeAgent(agentId);
    expect(manager.hasCompleteRetainedTimeline(agentId)).toBe(false);

    // Reopening resets the incomplete retained timeline and replays switch history once cleanly.
    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    expect(manager.needsTimelineHydration(agentId)).toBe(false);
    expect(manager.getTimeline(agentId)).toEqual(retainedEvents.map((entry) => entry.item));
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a polling client is refused for longer after each failed history read until the thread changes", async () => {
  const manager = {} as AgentLoaderManager;
  let reads = 0;
  const load = async (): Promise<never> => {
    reads += 1;
    throw new Error("The original transcript could not be read.");
  };
  const poll = (version: string) =>
    loadTimelineHistory(manager, "thread", "saved", load, false, { polling: true, version });
  const clock = vi.spyOn(performance, "now");
  try {
    clock.mockReturnValue(0);
    await expect(poll("v1")).rejects.toThrow("could not be read");
    // Past the 30-second pause: the second failure doubles the bridge's wait.
    clock.mockReturnValue(31_000);
    await expect(poll("v1")).rejects.toThrow("could not be read");
    expect(reads).toBe(2);
    clock.mockReturnValue(31_000 + 45_000);
    await expect(poll("v1")).rejects.toBeInstanceOf(TimelineHistoryRetryError);
    expect(reads).toBe(2);
    // The owner's app is held only by the short pause, and a changed thread is read again.
    await expect(
      loadTimelineHistory(manager, "thread", "saved", load, false, { version: "v1" }),
    ).rejects.toThrow("could not be read");
    expect(reads).toBe(3);
    clock.mockReturnValue(31_000 + 45_000 + 31_000);
    await expect(poll("v2")).rejects.toThrow("could not be read");
    expect(reads).toBe(4);
  } finally {
    clock.mockRestore();
  }
});

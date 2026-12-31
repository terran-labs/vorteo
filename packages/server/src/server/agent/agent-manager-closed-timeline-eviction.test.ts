import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";

const AGENT_A = "00000000-0000-4000-8000-000000000501";
const AGENT_B = "00000000-0000-4000-8000-000000000502";
const AGENT_C = "00000000-0000-4000-8000-000000000503";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createControllableClient(options: {
  provider: AgentProvider;
  withNativeSession: boolean;
  failNextResume?: () => boolean;
}): AgentClient {
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("Expected Codex test client");
  }
  let sessionCounter = 0;

  const wrapSession = (session: AgentSession): AgentSession => {
    sessionCounter += 1;
    const handle: AgentPersistenceHandle | null = options.withNativeSession
      ? {
          provider: options.provider,
          sessionId: `native-${options.provider}-${sessionCounter}`,
          nativeHandle: `native-${options.provider}-${sessionCounter}`,
        }
      : null;
    session.describePersistence = () => handle;
    if (!options.withNativeSession) {
      const originalGetRuntimeInfo = session.getRuntimeInfo.bind(session);
      session.getRuntimeInfo = async () => ({
        ...(await originalGetRuntimeInfo()),
        sessionId: null,
      });
    }
    return session;
  };

  return {
    provider: options.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config: AgentSessionConfig, launchContext) =>
      wrapSession(await baseClient.createSession(config, launchContext)),
    resumeSession: async (handle, overrides, launchContext, resumeOptions) => {
      if (options.failNextResume?.()) {
        throw new Error("simulated resume failure");
      }
      return wrapSession(
        await baseClient.resumeSession(handle, overrides, launchContext, resumeOptions),
      );
    },
    fetchCatalog: (opts) => baseClient.fetchCatalog(opts),
    isAvailable: () => baseClient.isAvailable(),
  };
}

function appendRows(store: InMemoryAgentTimelineStore, agentId: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    store.append(agentId, {
      type: i % 2 === 0 ? "user_message" : "assistant_message",
      text: `row-${i}`,
    });
  }
}

async function createHarness(options: {
  maxAgents: number;
  maxRows: number;
  clients?: Record<string, AgentClient>;
  providerDefinitions?: Record<string, { enabled: boolean; derivedFromProviderId?: AgentProvider }>;
}) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-closed-eviction-"));
  tempDirs.push(root);
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const timelineStore = new InMemoryAgentTimelineStore();
  const clients = options.clients ?? {
    codex: createControllableClient({ provider: "codex", withNativeSession: true }),
  };
  const manager = new AgentManager({
    clients,
    providerDefinitions: options.providerDefinitions,
    registry: storage,
    timelineStore,
    logger,
    maxClosedRetainedTimelineAgents: options.maxAgents,
    maxClosedRetainedTimelineRows: options.maxRows,
  });
  return { root, storage, timelineStore, manager };
}

describe("AgentManager closed retained timeline eviction", () => {
  test("evicts oldest closed passive-history native threads over row/agent limits and preserves non-native threads", async () => {
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 2,
      maxRows: 10,
      clients: {
        codex: createControllableClient({ provider: "codex", withNativeSession: true }),
        "claude-account-1": createControllableClient({
          provider: "claude-account-1",
          withNativeSession: true,
        }),
        "claude-non-native": createControllableClient({
          provider: "claude-non-native",
          withNativeSession: false,
        }),
      },
      providerDefinitions: {
        codex: { enabled: true },
        claude: { enabled: true },
        "claude-account-1": { enabled: true, derivedFromProviderId: "claude" },
        "claude-non-native": { enabled: true, derivedFromProviderId: "claude" },
      },
    });

    await manager.createAgent({ provider: "claude-non-native", cwd: root }, AGENT_A, {
      workspaceId: "w",
    });
    appendRows(timelineStore, AGENT_A, 6);
    expect(manager.idleTimelineExclusion(AGENT_A)).toBe("no-saved-session");
    await manager.closeAgent(AGENT_A);

    await manager.createAgent({ provider: "claude-account-1", cwd: root }, AGENT_B, {
      workspaceId: "w",
    });
    appendRows(timelineStore, AGENT_B, 6);
    expect(manager.idleTimelineExclusion(AGENT_B)).toBeNull();
    await manager.closeAgent(AGENT_B);

    await manager.createAgent({ provider: "codex", cwd: root }, AGENT_C, {
      workspaceId: "w",
    });
    appendRows(timelineStore, AGENT_C, 6);
    await manager.closeAgent(AGENT_C);

    // Non-native thread keeps its only copy; oldest passive native thread (B) is evicted
    // so passive retained rows drop from 12 to 6 (<= 10), keeping newest closed thread (C).
    expect(timelineStore.has(AGENT_A)).toBe(true);
    expect(timelineStore.getRowCount(AGENT_A)).toBe(6);
    expect(timelineStore.has(AGENT_B)).toBe(false);
    expect(manager.hasCompleteRetainedTimeline(AGENT_B)).toBe(false);
    expect(timelineStore.has(AGENT_C)).toBe(true);
    expect(timelineStore.getRowCount(AGENT_C)).toBe(6);
  });

  test("exempts providers that cannot read history passively from closed timeline eviction", async () => {
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 0,
      maxRows: 0,
      clients: {
        opencode: createControllableClient({ provider: "opencode", withNativeSession: true }),
        "opencode-custom": createControllableClient({
          provider: "opencode-custom",
          withNativeSession: true,
        }),
        "claude-account-1": createControllableClient({
          provider: "claude-account-1",
          withNativeSession: true,
        }),
      },
      providerDefinitions: {
        opencode: { enabled: true },
        "opencode-custom": { enabled: true, derivedFromProviderId: "opencode" },
        claude: { enabled: true },
        "claude-account-1": { enabled: true, derivedFromProviderId: "claude" },
      },
    });

    await manager.createAgent({ provider: "opencode", cwd: root }, AGENT_A, { workspaceId: "w" });
    appendRows(timelineStore, AGENT_A, 4);
    await manager.closeAgent(AGENT_A);

    await manager.createAgent({ provider: "opencode-custom", cwd: root }, AGENT_B, {
      workspaceId: "w",
    });
    appendRows(timelineStore, AGENT_B, 4);
    await manager.closeAgent(AGENT_B);

    await manager.createAgent({ provider: "claude-account-1", cwd: root }, AGENT_C, {
      workspaceId: "w",
    });
    appendRows(timelineStore, AGENT_C, 4);
    await manager.closeAgent(AGENT_C);

    expect(timelineStore.getRowCount(AGENT_A)).toBe(4);
    expect(manager.hasCompleteRetainedTimeline(AGENT_A)).toBe(true);
    expect(timelineStore.getRowCount(AGENT_B)).toBe(4);
    expect(manager.hasCompleteRetainedTimeline(AGENT_B)).toBe(true);
    expect(timelineStore.has(AGENT_C)).toBe(false);
    expect(manager.hasCompleteRetainedTimeline(AGENT_C)).toBe(false);
  });

  test("reloading a thread over the closed row limit preserves its timeline and historyPrimed flag", async () => {
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 16,
      maxRows: 5,
    });

    await manager.createAgent({ provider: "codex", cwd: root }, AGENT_A, { workspaceId: "w" });
    appendRows(timelineStore, AGENT_A, 8);

    await manager.reloadAgentSession(AGENT_A);

    expect(timelineStore.getRowCount(AGENT_A)).toBe(8);
    expect(
      (manager as unknown as { agents: Map<string, { historyPrimed: boolean }> }).agents.get(
        AGENT_A,
      )?.historyPrimed,
    ).toBe(true);
    expect(manager.getMetricsSnapshot().timelineStats.closedRetainedAgents).toBe(0);
    expect(manager.getMetricsSnapshot().timelineStats.closedRetainedItems).toBe(0);
  });

  test("switching profiles on a thread over the closed row limit preserves its timeline", async () => {
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 16,
      maxRows: 5,
      clients: {
        codex: createControllableClient({ provider: "codex", withNativeSession: true }),
        claude: createControllableClient({ provider: "claude", withNativeSession: true }),
      },
      providerDefinitions: {
        codex: { enabled: true },
        claude: { enabled: true },
      },
    });

    await manager.createAgent({ provider: "codex", cwd: root }, AGENT_A, { workspaceId: "w" });
    appendRows(timelineStore, AGENT_A, 8);

    await manager.switchAgentProfile(AGENT_A, {
      config: { provider: "claude", cwd: root },
      reason: "manual",
      carriedContextChars: 0,
      carryContext: false,
    });

    expect(timelineStore.getRowCount(AGENT_A)).toBeGreaterThanOrEqual(8);
    expect(manager.getMetricsSnapshot().timelineStats.closedRetainedAgents).toBe(0);
  });

  test("resuming a closed thread while another thread closes concurrently keeps the resuming timeline", async () => {
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 1,
      maxRows: 1000,
    });

    for (const id of [AGENT_A, AGENT_B]) {
      await manager.createAgent({ provider: "codex", cwd: root }, id, { workspaceId: "w" });
      appendRows(timelineStore, id, 4);
    }

    const internal = manager as unknown as {
      agents: Map<string, { persistence: AgentPersistenceHandle; historyPrimed: boolean }>;
      restoreGoalPersistence: (...args: unknown[]) => Promise<void>;
    };
    const handle = internal.agents.get(AGENT_A)?.persistence;
    if (!handle) {
      throw new Error("Expected persistence handle");
    }

    await manager.closeAgent(AGENT_A);

    const originalRestoreGoal = internal.restoreGoalPersistence.bind(manager);
    internal.restoreGoalPersistence = async (...args: unknown[]) => {
      const managed = args[0] as { id?: string } | undefined;
      if (managed?.id === AGENT_A) {
        await manager.closeAgent(AGENT_B);
      }
      return originalRestoreGoal(...args);
    };

    await manager.resumeAgentFromPersistence(handle, { cwd: root }, AGENT_A);

    expect(timelineStore.has(AGENT_A)).toBe(true);
    expect(timelineStore.getRowCount(AGENT_A)).toBe(4);
    expect(internal.agents.get(AGENT_A)?.historyPrimed).toBe(true);
    expect(timelineStore.getRowCount(AGENT_B)).toBe(4);

    // Resumed live thread is no longer double-counted in closedRetained metrics.
    const metrics = manager.getMetricsSnapshot().timelineStats;
    expect(metrics.totalItems).toBe(4);
    expect(metrics.closedRetainedAgents).toBe(1);
    expect(metrics.closedRetainedItems).toBe(4);
  });

  test("failed resume unpins the closed thread and enforces closed retention bounds", async () => {
    let shouldFailResume = false;
    const { root, timelineStore, manager } = await createHarness({
      maxAgents: 1,
      maxRows: 1000,
      clients: {
        codex: createControllableClient({
          provider: "codex",
          withNativeSession: true,
          failNextResume: () => shouldFailResume,
        }),
      },
    });

    for (const id of [AGENT_A, AGENT_B]) {
      await manager.createAgent({ provider: "codex", cwd: root }, id, { workspaceId: "w" });
      appendRows(timelineStore, id, 4);
    }

    const internal = manager as unknown as {
      agents: Map<string, { persistence: AgentPersistenceHandle }>;
      followNativeCopy: (...args: unknown[]) => Promise<AgentPersistenceHandle>;
    };
    const handle = internal.agents.get(AGENT_A)?.persistence;
    if (!handle) {
      throw new Error("Expected persistence handle");
    }

    await manager.closeAgent(AGENT_A);

    const originalFollowNativeCopy = internal.followNativeCopy.bind(manager);
    internal.followNativeCopy = async (...args: unknown[]) => {
      await manager.closeAgent(AGENT_B);
      return originalFollowNativeCopy(...args);
    };

    shouldFailResume = true;
    await expect(
      manager.resumeAgentFromPersistence(handle, { cwd: root }, AGENT_A),
    ).rejects.toThrow("simulated resume failure");

    // Once resume failed and unpinned A, the 1-agent cap evicts the oldest closed thread (A).
    expect(timelineStore.has(AGENT_A)).toBe(false);
    expect(timelineStore.has(AGENT_B)).toBe(true);
    expect(manager.getMetricsSnapshot().timelineStats.closedRetainedAgents).toBe(1);
    expect(manager.getMetricsSnapshot().timelineStats.closedRetainedItems).toBe(4);
  });
});

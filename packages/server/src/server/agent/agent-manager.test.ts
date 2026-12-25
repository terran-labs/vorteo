import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { localAccountPolicy } from "../factory/lean/bootstrap.js";
import { classifyAntigravityQuotaMessage } from "../../../../../plugins/antigravity-provider/server/provider.js";
import { boundBackgroundWork, loseRunningBackgroundWork } from "./background-work.js";
import { createLocalRunnerRuntime } from "../factory/lean/runner-adapters.js";
import { initializeRunnerProvenance } from "../factory/lean/runner-provenance.js";
import { createLeanStateStore, emptyLedger } from "../factory/lean/state.js";
import { ProjectFactoryStateStore } from "../factory/project/state.js";
import { SessionHostFrameTooLargeError } from "../session-host/client.js";
import { PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { PROJECT_FACTORY_ROLE_LABEL } from "../factory/project/roles.js";
import {
  ChecklistWakeService,
  type ChecklistGithubObservationPort,
} from "./task-checklist/wake-service.js";
import type { AgentGoals } from "./agent-sdk-types.js";
import { OwnerCommandLedger } from "../owner-command/owner-command-ledger.js";
import { createIdleRuntimeCleanup } from "./idle-runtime-cleanup/index.js";

import {
  prepareAgentMessage,
  formatAgentMessage,
  formatOwnerCommandBody,
  formatSystemNotificationPrompt,
  OwnerCommandDelivery,
} from "./agent-messages/index.js";

import { describe, expect, test, vi, onTestFinished } from "vitest";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { buildProviderRegistry, wrapSessionProvider } from "./provider-registry.js";

import {
  mkdirSync,
  promises as fsPromises,
  realpathSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { tmpdir } from "node:os";

import { randomUUID } from "node:crypto";

import { createTestLogger } from "../../test-utils/test-logger.js";

import {
  AgentManager,
  RewindStoppedError,
  AgentManagerShuttingDownError,
  RestartCheckpointError,
  commandMayHaveChangedExternalState,
  type AgentManagerEvent,
  type ManagedAgent,
  ImportHoldError,
} from "./agent-manager.js";

import { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { attachAgentStoragePersistence } from "../persistence-hooks.js";

import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  updateAgentCommand,
} from "./lifecycle-command.js";

import { QuotaReservePolling } from "./quota-reserve/polling.js";
import { usageLimitStopRowText } from "./quota-error.js";
import { AccountQuotaGate } from "./usage-limit/account-quota-gate.js";

import { ProviderUsageService } from "../../services/quota-fetcher/service.js";
import { applyResetMark } from "../../services/quota-fetcher/reset-mark.js";

import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";

import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";

import {
  buildStoredAgentPayload,
  projectAgentSnapshotSummary,
  toAgentPayload,
} from "./agent-projections.js";
import { importSessionFromPersistence } from "./provider-session-import.js";
import { importProviderSession } from "./import-sessions.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";

import { projectTimelineRows } from "./timeline-projection.js";

import { getOpenAgentTabLabel, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { startAgentRun, setupFinishNotification } from "./agent-prompt.js";

import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import { findNativeSessionBusyError, NativeSessionBusyError } from "./native-session-busy.js";

import { ensureAgentLoaded, ensureUnarchivedAgentLoaded } from "./agent-loading.js";

import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineStore,
} from "./agent-timeline-store-types.js";

import type {
  AgentClient,
  AgentCreateSessionOptions,
  AgentFeature,
  AgentLaunchContext,
  AgentPermissionRequest,
  AgentPromptInput,
  AgentProvider,
  AgentPersistenceHandle,
  AgentRunOptions,
  AgentResumeSessionOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
  AgentPermissionResponse,
  ImportProviderSessionInput,
  ImportProviderSessionContext,
  ResolveAgentDefaultModeInput,
  ConversationSettingsReading,
  FetchCatalogOptions,
} from "./agent-sdk-types.js";

import type { PaseoToolCatalog } from "./tools/types.js";
import type { SkillSnapshot } from "@getpaseo/protocol/skill-library";
import type { SkillRefreshOutcome } from "../orchestration-skills/internal/refresh.js";

import type { ProviderDefinition } from "./provider-registry.js";

// These cases need POSIX file modes, signals or rename semantics; Windows cannot run them.
const posixTest = test.skipIf(process.platform === "win32");

const DESKTOP_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("desktop-client");

const MOBILE_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("mobile-client");

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The provider's own session behind the counting view a loaded thread holds. */
function providerSessionOf(manager: AgentManager, agentId: string): unknown {
  const session = manager.getAgent(agentId)?.session;
  const raw: WeakMap<object, unknown> | undefined = Reflect.get(manager, "rawSessions");
  return session && (raw?.get(session) ?? session);
}

async function drainAsyncGenerator<T>(generator: AsyncGenerator<T>): Promise<void> {
  for await (const _ of generator) {
    // Drain provider events while AgentManager subscribers observe them.
  }
}

function waitForAgentLifecycle(
  manager: AgentManager,
  agentId: string,
  lifecycle: ManagedAgent["lifecycle"],
): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === agentId &&
          event.agent.lifecycle === lifecycle
        ) {
          unsubscribe();
          resolve();
        }
      },
      { agentId, replayState: false },
    );
  });
}

const TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

class RecordingTimelineStore implements AgentTimelineStore {
  readonly writes: AgentTimelineRow[][] = [];
  private readonly memory = new InMemoryAgentTimelineStore();

  private ensure(agentId: string): void {
    if (!this.memory.has(agentId)) this.memory.initialize(agentId);
  }

  async appendCommitted(
    agentId: string,
    item: AgentTimelineItem,
    options?: { timestamp?: string; turnId?: string },
  ): Promise<AgentTimelineRow> {
    this.ensure(agentId);
    return this.memory.append(agentId, item, options);
  }

  async fetchCommitted(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    this.ensure(agentId);
    return this.memory.fetch(agentId, options);
  }

  async getLatestCommittedSeq(agentId: string): Promise<number> {
    return this.memory.has(agentId) ? (this.memory.getRows(agentId).at(-1)?.seq ?? 0) : 0;
  }

  async getCommittedRows(agentId: string): Promise<AgentTimelineRow[]> {
    return this.memory.has(agentId) ? this.memory.getRows(agentId) : [];
  }

  async getLastItem(agentId: string): Promise<AgentTimelineItem | null> {
    return this.memory.has(agentId) ? this.memory.getLastItem(agentId) : null;
  }

  async getLastAssistantMessage(agentId: string): Promise<string | null> {
    return this.memory.has(agentId) ? this.memory.getLastAssistantMessage(agentId) : null;
  }

  async deleteAgent(agentId: string): Promise<void> {
    this.memory.delete(agentId);
  }

  async bulkInsert(agentId: string, rows: readonly AgentTimelineRow[]): Promise<void> {
    this.writes.push(rows.map((row) => ({ ...row })));
    this.ensure(agentId);
    for (const row of rows) {
      this.memory.append(agentId, row.item, {
        timestamp: row.timestamp,
        turnId: row.turnId,
      });
    }
  }

  async updateCommittedRow(agentId: string, row: AgentTimelineRow): Promise<void> {
    this.ensure(agentId);
    const rows = this.memory.getRows(agentId);
    const index = rows.findIndex((candidate) => candidate.seq === row.seq);
    if (index >= 0) {
      rows[index] = row;
      this.memory.initialize(agentId, { rows });
    }
  }
}

function createFeature(args: { id: string; label: string; value: boolean }): AgentFeature {
  return {
    type: "toggle",
    id: args.id,
    label: args.label,
    value: args.value,
  };
}

function expectArchivedAgentRecord(
  record: StoredAgentRecord | null,
  expectedLastStatus: "closed" | "idle",
): void {
  expect(record).not.toBeNull();
  expect(record?.archivedAt).toEqual(
    expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  );
  expect(record?.lastStatus).toBe(expectedLastStatus);
  expect(record?.requiresAttention).toBe(false);
  expect(record?.attentionReason).toBeNull();
  expect(record?.attentionTimestamp).toBeNull();
}

class TestAgentClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities = TEST_CAPABILITIES;
  readonly createdConfigs: AgentSessionConfig[] = [];
  readonly resumeOverrides: Array<Partial<AgentSessionConfig> | undefined> = [];

  constructor(provider: AgentProvider = "codex") {
    this.provider = provider;
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new TestAgentSession(config);
  }

  async fetchCatalog() {
    return {
      models: [
        {
          provider: this.provider,
          id: "gpt-5.4",
          label: "GPT-5.4",
          isDefault: true,
        },
        {
          provider: this.provider,
          id: "gpt-5.4-mini",
          label: "GPT-5.4 Mini",
        },
        {
          provider: this.provider,
          id: "gpt-5.2-codex",
          label: "GPT-5.2 Codex",
        },
      ],
      modes: [],
    };
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
    _launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new TestAgentSession({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }
}

class SessionRecordingAgentClient extends TestAgentClient {
  readonly sessions: TestAgentSession[] = [];

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const session = new TestAgentSession(config);
    this.sessions.push(session);
    return session;
  }
}

class HeldAgentCreationClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  createdSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const recordSessionClosed = () => {
      this.createdSessionClosed = true;
    };
    const session = new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordSessionClosed();
      }
    })(config);
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    return session;
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }
}

class HeldAgentCreationAndCloseClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
      }
    })(config);
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class HeldReloadCloseClient extends TestAgentClient {
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();
  originalSessionClosed = false;
  replacementSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    const recordOriginalClosed = () => {
      this.originalSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
        recordOriginalClosed();
      }
    })(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const recordReplacementClosed = () => {
      this.replacementSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordReplacementClosed();
      }
    })({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class NativeArchiveRecordingClient extends TestAgentClient {
  readonly archivedHandles: AgentPersistenceHandle[] = [];
  readonly unarchivedHandles: AgentPersistenceHandle[] = [];
  readArchivedAtDuringUnarchive: (() => Promise<string | null | undefined>) | null = null;
  archivedAtDuringUnarchive: string | null | undefined;
  unarchiveFailure: Error | null = null;

  async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.archivedHandles.push(handle);
  }

  async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.unarchivedHandles.push(handle);
    if (this.readArchivedAtDuringUnarchive) {
      this.archivedAtDuringUnarchive = await this.readArchivedAtDuringUnarchive();
    }
    if (this.unarchiveFailure) {
      throw this.unarchiveFailure;
    }
  }
}

class EnvProbeAgentClient extends TestAgentClient {
  probe: Promise<{ probe: string | null; agentId: string | null }> | null = null;

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const script = `
      process.stdout.write(JSON.stringify({
        probe: process.env.CHUNK14_PROBE ?? null,
        agentId: process.env.PASEO_AGENT_ID ?? null
      }));
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: config.cwd,
      env: { ...process.env, ...launchContext?.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.probe = new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`env probe exited ${code}: ${stderr}`));
          return;
        }
        resolve(JSON.parse(stdout) as { probe: string | null; agentId: string | null });
      });
    });
    return new TestAgentSession(config);
  }
}

class TestAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private runtimeModel: string | null = null;
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;
  private interrupted = false;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id ?? this.config.provider,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    this.interrupted = false;
    const turnId = `turn-${++this.turnIdCounter}`;
    // Use setTimeout so events arrive after the caller sets up the foreground waiter
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      this.runtimeModel = "gpt-5.2-codex";
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const cb of this.subscribers) {
      try {
        cb(event);
      } catch {
        // error isolation per design
      }
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.runtimeModel ?? this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  async close(): Promise<void> {}
}

class ResumeTrackingTestAgentClient extends TestAgentClient {
  private readonly retryStarted = deferred<void>();

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    const signalRetryStarted = () => this.retryStarted.resolve();
    return new (class extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        signalRetryStarted();
        return await super.startTurn();
      }
    })({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }

  waitForRetryStart(): Promise<void> {
    return this.retryStarted.promise;
  }
}

class McpCapableTestAgentSession extends TestAgentSession {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };
}

class CloseRecordingTestAgentSession extends TestAgentSession {
  closed = false;

  override async close(): Promise<void> {
    this.closed = true;
  }
}

class SteeringTestSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;
  steerCount = 0;
  steerResult: "accepted" | "unavailable" | Error = "accepted";
  startPrompts: AgentPromptInput[] = [];

  override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.startPrompts.push(prompt);
    const turnId = `active-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `active-turn-${this.startCount}`,
    });
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
  ): Promise<import("./agent-sdk-types.js").SteerResult> {
    this.steerCount += 1;
    if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
      return { status: "unavailable" };
    }
    if (this.steerResult instanceof Error) throw this.steerResult;
    if (this.steerResult === "unavailable") return { status: "unavailable" };
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      item: {
        type: "user_message",
        text: typeof prompt === "string" ? prompt : "structured",
        clientMessageId: options.clientMessageId,
        messageId: `provider-${options.clientMessageId}`,
      },
    });
    return { status: "accepted" };
  }
}

class UnsupportedSteeringSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;

  override async startTurn(): Promise<{ turnId: string }> {
    const turnId = `unsupported-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `unsupported-turn-${this.startCount}`,
    });
  }
}

async function startAndSteerThroughManager(
  session: AgentSession,
  behavior: "steer" | "interrupt" = "steer",
): Promise<{ manager: AgentManager; agentId: string; workdir: string }> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-dispatch-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const run = manager.streamAgent(agent.id, "initial");
  void (async () => {
    for await (const _event of run) {
    }
  })();
  await manager.waitForAgentRunStart(agent.id);
  await startAgentRun(manager, agent.id, "replacement", logger, {
    replaceRunning: true,
    activeTurnBehavior: behavior,
    runOptions: { clientMessageId: "replacement-client" },
  });
  return { manager, agentId: agent.id, workdir };
}

// #659: approvals route on the recorded creator. Only create_agent's authenticated caller sets
// it; a create without one (websocket or CLI) records none, whatever its labels say.
test("a caller-less create with a parent label records no creator", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-creator-"));
  const manager = new AgentManager({ clients: { codex: new TestAgentClient() }, logger });
  try {
    const labelled = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { "paseo.parent-agent-id": "some-lead" },
    });
    expect(labelled.createdByAgentId).toBeUndefined();
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      createdByAgentId: "lead",
    });
    expect(created.createdByAgentId).toBe("lead");
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("saved timeline can be read without loading or starting a provider", async () => {
  const store = new RecordingTimelineStore();
  await store.appendCommitted("saved-outbox", {
    type: "assistant_message",
    text: "Permanent run history",
  });
  const manager = new AgentManager({ clients: {}, durableTimelineStore: store, logger });
  const unpaged = await manager.readUnpagedHistory("saved-outbox", async () => {
    throw new Error("A saved timeline must not require native replay.");
  });
  expect(unpaged).toBeNull();
  const result = await manager.fetchSavedTimeline("saved-outbox", { limit: 0 });
  expect(result.rows).toContainEqual(
    expect.objectContaining({
      item: { type: "assistant_message", text: "Permanent run history" },
    }),
  );
  expect(manager.listAgents()).toEqual([]);
});

test("uses an injected timeline store without making it a production requirement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-store-"));
  const store = new RecordingTimelineStore();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "stored" });
    await manager.flush();

    expect(store.writes.flat()).toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
    await expect(manager.getTimelineRows(agent.id)).resolves.toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("refreshing an agent replaces the injected timeline store instead of appending a second copy", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-rehydrate-"));
  const store = new RecordingTimelineStore();
  class HistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "continue" },
      };
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "done" },
      };
    }
  }
  class HistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new HistoryClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;

    // What session.handleRefreshAgentRequest does for a loaded agent, twice over.
    for (let refresh = 0; refresh < 2; refresh += 1) {
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
      await manager.flush();
    }

    const rows = await manager.getTimelineRows(agent.id);
    expect(rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "done" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a failed history replay leaves the committed timeline intact", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-replay-fail-"));
  const store = new RecordingTimelineStore();
  let failReplay = false;
  class FlakyHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "continue" },
      };
      if (failReplay) {
        throw new Error("history stream closed");
      }
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "done" },
      };
    }
  }
  class FlakyHistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FlakyHistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new FlakyHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FlakyHistoryClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
    await manager.flush();
    const committed = await manager.getTimelineRows(agent.id);

    failReplay = true;
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await expect(
      manager.hydrateTimelineFromProvider(agent.id, { broadcast: true }),
    ).rejects.toThrow("history stream closed");
    await manager.flush();

    expect(await manager.getTimelineRows(agent.id)).toEqual(committed);

    // A retry once the provider recovers replaces that history rather than stacking on it.
    failReplay = false;
    await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
    await manager.flush();
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "done" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retries provider history hydration after a stream failure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-retry-"));
  let attempts = 0;
  class RetryingHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      attempts += 1;
      if (attempts === 1) throw new Error("history interrupted");
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "provider history" },
      };
    }
  }
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async resumeSession(
          _handle: AgentPersistenceHandle,
          config?: Partial<AgentSessionConfig>,
        ): Promise<AgentSession> {
          return new RetryingHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "retry-history" },
      { cwd: workdir },
    );
    agentId = agent.id;
    await expect(manager.hydrateTimelineFromProvider(agent.id)).rejects.toThrow(
      "history interrupted",
    );
    expect(manager.getAgent(agent.id)?.historyPrimed).toBe(false);

    await manager.hydrateTimelineFromProvider(agent.id);
    expect(attempts).toBe(2);
    expect(manager.getTimeline(agent.id)).toContainEqual({
      type: "assistant_message",
      text: "provider history",
    });
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("notification batches share the run they start or join", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-notification-turns-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const batch = (prefix: string) =>
    ["one", "two"]
      .map((id) =>
        formatAgentMessage({
          id: `${prefix}-${id}`,
          source: { kind: "agent-notification", agentId: "worker", event: "finished" },
          text: "Worker finished",
        }),
      )
      .join("\n\n");
  const consume = async (prompt: string, clientMessageId: string) => {
    for await (const _event of manager.streamAgent(agent.id, prompt, { clientMessageId })) {
    }
  };
  try {
    const first = consume("human", "human");
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      manager.steerAgentRun(agent.id, batch("joined"), { clientMessageId: "joined-one" }),
    ).resolves.toEqual({ status: "accepted" });
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await first;
    const second = consume(batch("idle"), "idle-one");
    await manager.waitForAgentRunStart(agent.id);
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-2" });
    await second;
    expect(
      manager.fetchTimeline(agent.id, { limit: 0 }).rows.map((row) => ({
        turnId: row.turnId,
        id: row.item.type === "tool_call" ? row.item.callId : row.item.type,
      })),
    ).toEqual([
      { turnId: "active-turn-1", id: "user_message" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-one" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-two" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-one" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-two" },
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a turn inside one long tool call is never marked quiet", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-quiet-turn-"));
  let now = Date.parse("2026-12-24T18:00:00.000Z");
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
    now: () => now,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const quietSince = () => {
    manager.sweepQuietTurns();
    const live = manager.getAgent(agent.id);
    return live ? toAgentPayload(live).quietSince : undefined;
  };
  const build = (status: "running" | "completed") => {
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: {
        type: "tool_call",
        callId: "build-1",
        name: "shell",
        status,
        error: null,
        detail: { type: "shell", command: "npm run build" },
      },
    });
    return expect
      .poll(() => manager.getTimeline(agent.id))
      .toContainEqual(expect.objectContaining({ callId: "build-1", status }));
  };
  try {
    const run = manager.streamAgent(agent.id, "build it");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await build("running");
    // The provider says nothing because its one tool call is still working.
    now += 40 * 60_000;
    expect(quietSince()).toBeUndefined();

    await build("completed");
    const lastHeard = new Date(now).toISOString();
    now += 14 * 60_000;
    expect(quietSince()).toBeUndefined();
    now += 60_000;
    expect(quietSince()).toBe(lastHeard);

    // The provider's next word ends the quiet spell.
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(quietSince()).toBeUndefined();
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a starter's seen and handled times follow its turns and clear when the sub-thread runs again", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stop-facts-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const starterSession = new (class extends SteeringTestSession {
    // Claude ends a turn it opened itself this way when it is stopped.
    override async interrupt(): Promise<void> {
      this.pushEvent({
        type: "turn_completed",
        provider: this.provider,
        turnId: `active-turn-${this.startCount}`,
      });
    }
  })({ provider: "codex", cwd: workdir });
  const childSession = new (class extends SteeringTestSession {
    refuseNextStart = false;
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (this.refuseNextStart) throw new Error("This start fails for the test");
      return super.startTurn(prompt);
    }
  })({ provider: "codex", cwd: workdir });
  let created = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return ++created === 1 ? starterSession : childSession;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const drain = async (agentId: string) => {
    for await (const _event of manager.streamAgent(agentId, "work")) {
    }
  };
  // One whole turn of a thread, ended the way `end` says.
  const turn = async (
    agentId: string,
    session: SteeringTestSession,
    end: "turn_completed" | "turn_canceled",
    reply?: string,
  ) => {
    const run = drain(agentId);
    await manager.waitForAgentRunStart(agentId);
    const turnId = `active-turn-${session.startCount}`;
    if (reply) {
      session.pushEvent({
        type: "timeline",
        provider: "codex",
        turnId,
        item: { type: "assistant_message", text: reply },
      });
    }
    session.pushEvent(
      end === "turn_completed"
        ? { type: "turn_completed", provider: "codex", turnId }
        : { type: "turn_canceled", provider: "codex", turnId, reason: "Interrupted" },
    );
    await run;
  };
  const stored = async (agentId: string) => {
    await manager.flush();
    const record = await storage.get(agentId);
    return {
      seen: record?.stopSeenByParentAt,
      handled: record?.stopHandledByParentAt,
      summary: record?.resultSummary,
    };
  };
  // What a report about the thread's present state carries.
  const observedNow = (agentId: string) => manager.getAgent(agentId)!.updatedAt.toISOString();
  try {
    const starter = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: starter.id },
    });
    await turn(
      child.id,
      childSession,
      "turn_completed",
      "Done. The build passes on main.\n\nDetails follow.",
    );
    expect(await stored(child.id)).toEqual({
      seen: undefined,
      handled: undefined,
      summary: "Done. The build passes on main.",
    });
    const firstStop = observedNow(child.id);

    // Only the thread that started it counts, and being told is not yet having handled it.
    await manager.noteStopNoticeTaken(child.id, "another-thread", firstStop);
    expect((await stored(child.id)).seen).toBeUndefined();
    await manager.noteStopNoticeTaken(child.id, starter.id, firstStop);
    expect(await stored(child.id)).toMatchObject({ seen: expect.any(String), handled: undefined });

    // A canceled turn may have dropped the report unread, so the starter no longer counts as told.
    await turn(starter.id, starterSession, "turn_canceled");
    expect((await stored(child.id)).seen).toBeUndefined();

    // The same for a turn that was stopped and that its provider then reports as completed.
    const stoppedTurn = drain(starter.id);
    await manager.waitForAgentRunStart(starter.id);
    await manager.noteStopNoticeTaken(child.id, starter.id, firstStop);
    expect((await stored(child.id)).seen).toEqual(expect.any(String));
    await manager.cancelAgentRun(starter.id);
    await stoppedTurn;
    expect(await stored(child.id)).toMatchObject({ seen: undefined, handled: undefined });

    // Told again, the starter finishing a turn is what counts as handled; a later canceled turn
    // takes nothing back.
    await manager.noteStopNoticeTaken(child.id, starter.id, firstStop);
    await turn(starter.id, starterSession, "turn_completed");
    await turn(starter.id, starterSession, "turn_canceled");
    expect(await stored(child.id)).toMatchObject({
      seen: expect.any(String),
      handled: expect.any(String),
    });

    // Running again puts the sub-thread past that stop.
    const secondTurn = drain(child.id);
    await manager.waitForAgentRunStart(child.id);
    expect(await stored(child.id)).toEqual({
      seen: undefined,
      handled: undefined,
      summary: undefined,
    });
    childSession.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-2" });
    await secondTurn;

    // A late report about the stop it left says nothing about the one it rests in now.
    await manager.noteStopNoticeTaken(child.id, starter.id, firstStop);
    expect((await stored(child.id)).seen).toBeUndefined();
    await manager.noteStopNoticeTaken(child.id, starter.id, observedNow(child.id));
    expect((await stored(child.id)).seen).toEqual(expect.any(String));

    // A turn that fails to start is a new stop nobody has been told of.
    childSession.refuseNextStart = true;
    await expect(drain(child.id)).rejects.toThrow();
    expect(await stored(child.id)).toEqual({
      seen: undefined,
      handled: undefined,
      summary: undefined,
    });
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("during a restart hold a message joins a running turn but never starts or replaces one", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hold-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const send = (clientMessageId: string) =>
    startAgentRun(manager, agent.id, clientMessageId, logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId },
    });
  try {
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    const hold = randomUUID();
    manager.beginRestartDrain(hold);
    // A coordinator waiting on a child's reply receives it inside its running turn.
    await expect(send("joined")).resolves.toEqual({ disposition: "steered" });
    // A refused steer would replace the turn, so it stays held instead.
    session.steerResult = "unavailable";
    await expect(send("refused")).rejects.toMatchObject({ code: "restart_hold" });
    expect(session.interruptCount).toBe(0);
    // Once the turn ends, a message would start new work: held until the hold ends.
    session.steerResult = "accepted";
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    await expect(send("idle")).rejects.toMatchObject({ code: "restart_hold" });
    expect(session.startCount).toBe(1);
    const released = manager.waitForRestartHoldRelease();
    expect(manager.cancelRestartDrain(hold)).toBe(true);
    await released;
    await expect(send("after")).resolves.toEqual({ disposition: "turn_started" });
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["provider", "fallback"] as const)(
  "a restart hold beginning during the %s await prevents replacement",
  async (stage) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    class PausingSession extends SteeringTestSession {
      override async steerActiveTurn(
        prompt: AgentPromptInput,
        options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
      ): Promise<import("./agent-sdk-types.js").SteerResult> {
        if (stage === "provider") await pause();
        return super.steerActiveTurn(prompt, options);
      }
    }
    const session = new PausingSession({ provider: "codex", cwd: process.cwd() });
    session.steerResult = "unavailable";
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hold-admission-"));
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({
      clients: { codex: client },
      logger,
      ...(stage === "fallback" ? { beforeSteerUnavailableFallback: pause } : {}),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const hold = randomUUID();
    try {
      const run = manager.streamAgent(agent.id, "initial");
      const consumed = (async () => {
        for await (const _event of run) {
        }
      })();
      await manager.waitForAgentRunStart(agent.id);
      const send = startAgentRun(manager, agent.id, "replacement", logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
      });
      const rejected = expect(send).rejects.toMatchObject({ code: "restart_hold" });
      await entered.promise;
      manager.beginRestartDrain(hold);
      release.resolve();
      await rejected;
      expect(session.interruptCount).toBe(0);
      expect(session.startCount).toBe(1);
      session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
      await consumed;
    } finally {
      release.resolve();
      manager.cancelRestartDrain(hold);
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("unavailable steer interrupts once and starts one replacement turn", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a send that arrives while the previous turn is still starting", async () => {
  const startHeld = deferred<void>();
  class SlowStartSteeringSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      await startHeld.promise;
      return await super.startTurn(prompt);
    }
  }
  const session = new SlowStartSteeringSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-starting-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toEqual({ disposition: "steered" });

    expect(session.startPrompts).toEqual(["FIRST"]);
    expect(session.interruptCount).toBe(0);
    expect(
      manager
        .fetchTimeline(agent.id, { limit: 0 })
        .rows.filter((row) => row.item.type === "user_message")
        .map((row) => ({
          text: row.item.type === "user_message" ? row.item.text : null,
          turnId: row.turnId,
        })),
    ).toEqual([
      { text: "FIRST", turnId: "active-turn-1" },
      { text: "SECOND", turnId: "active-turn-1" },
    ]);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("starts its own turn when the previous turn fails to start under a steer send", async () => {
  const startHeld = deferred<void>();
  class FailingFirstStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "FIRST") {
        this.startPrompts.push(prompt);
        await startHeld.promise;
        throw new Error("first start failed");
      }
      return await super.startTurn(prompt);
    }
  }
  const session = new FailingFirstStartSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-failed-start-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toEqual({ disposition: "turn_started" });
    await vi.waitFor(() => expect(session.startPrompts).toEqual(["FIRST", "SECOND"]));
    expect(session.interruptCount).toBe(0);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders an accepted steer before output emitted while acknowledgement is pending", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      expect(options.expectedTurnId).toBe("active-turn-1");
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    const consume = (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "terminal output" },
    });
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "active-turn-1",
    });
    expect(manager.getTimeline(agent.id)).not.toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "terminal output" }),
    );

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    await consume;
    const rows = manager.fetchTimeline(agent.id, { limit: 0 }).rows.filter((row) => {
      return (
        (row.item.type === "user_message" && row.item.text === "hello") ||
        (row.item.type === "assistant_message" && row.item.text === "terminal output")
      );
    });
    expect(rows).toMatchObject([
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
      {
        item: { type: "assistant_message", text: "terminal output" },
        turnId: "active-turn-1",
      },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders buffered pre-steer output before an immediately accepted steer", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-buffer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    agentStreamCoalesceWindowMs: 60_000,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "pre-steer output" },
    });
    await expect(
      manager.steerAgentRun(agent.id, "hello", { clientMessageId: "hello-client" }),
    ).resolves.toEqual({ status: "accepted" });

    const rows = manager.fetchTimeline(agent.id, { limit: 0 }).rows.filter((row) => {
      return (
        (row.item.type === "assistant_message" && row.item.text === "pre-steer output") ||
        (row.item.type === "user_message" && row.item.text === "hello")
      );
    });
    expect(rows).toMatchObject([
      {
        item: { type: "assistant_message", text: "pre-steer output" },
        turnId: "active-turn-1",
      },
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a steer the provider names without echoing it can be rewound to", async () => {
  // Claude takes a steered message into the running turn without echoing it back as a user
  // message, so the id it minted for the message reaches the manager only through the admission.
  class SilentSteeringSession extends SteeringTestSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
    };
    rewindMessageIds: string[] = [];

    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
        return { status: "unavailable" };
      }
      return { status: "accepted", providerMessageId: `provider-${options.clientMessageId}` };
    }

    override async revertFiles({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }
  const session = new SilentSteeringSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-rewind-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    await expect(
      manager.steerAgentRun(agent.id, "steered", { clientMessageId: "steer-client" }),
    ).resolves.toMatchObject({ status: "accepted" });
    const row = manager
      .fetchTimeline(agent.id, { limit: 0 })
      .rows.find((candidate) => candidate.item.type === "user_message");
    expect(row).toMatchObject({
      providerMessageId: "provider-steer-client",
      item: { text: "steered", clientMessageId: "steer-client" },
    });

    await manager.rewind(agent.id, "steer-client", "files");
    expect(session.rewindMessageIds).toEqual(["provider-steer-client"]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders a concurrent replacement after a pending accepted steer", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      _options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-replace-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const initial = manager.streamAgent(agent.id, "initial");
    const consumeInitial = (async () => {
      for await (const _event of initial) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    const replacement = manager.replaceAgentRun(agent.id, "replacement", {
      clientMessageId: "replacement-client",
    });
    await Promise.resolve();
    expect(session.interruptCount).toBe(0);

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    const replacementRun = await replacement;
    void (async () => {
      for await (const _event of replacementRun) {
      }
    })();
    await consumeInitial;
    await vi.waitFor(() => expect(session.startCount).toBe(2));

    expect(session.interruptCount).toBe(1);
    expect(
      manager
        .fetchTimeline(agent.id, { limit: 0 })
        .rows.filter((row) => row.item.type === "user_message")
        .map((row) => row.item),
    ).toMatchObject([
      { text: "hello", clientMessageId: "hello-client" },
      { text: "replacement", clientMessageId: "replacement-client" },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

describe("replacement ownership", () => {
  function captureFailure(error: unknown) {
    if (error instanceof Error) return error;
    throw error;
  }

  async function fixture(preparation = false, stored = true, reloadSessionCloseMs?: number) {
    const cwd = mkdtempSync(join(tmpdir(), "replacement-"));
    const registry = new AgentStorage(join(cwd, "agents"), logger);
    const provider = preparation ? "claude" : "codex";
    const session = new SteeringTestSession({ provider, cwd });
    if (preparation) Object.assign(session, { getCurrentMode: async () => "default" });
    const client = new TestAgentClient(provider);
    vi.spyOn(client, "createSession").mockResolvedValue(session);
    const manager = new AgentManager({
      clients: { [provider]: client },
      registry: stored ? registry : undefined,
      rescueTimeouts: { reloadSessionCloseMs },
      logger,
      providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
    });
    const { id } = await manager.createAgent(
      { provider, cwd, ...(preparation ? { toolAccess: "none" as const, modeId: "default" } : {}) },
      undefined,
      { workspaceId: randomUUID() },
    );
    const states: string[] = [];
    const heldTerminals: string[] = [];
    const rejectedPrompt = deferred<void>();
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type === "agent_state") {
          const { lifecycle, pendingReplacement } = event.agent;
          states.push(lifecycle);
          if (pendingReplacement && (lifecycle === "idle" || lifecycle === "error"))
            heldTerminals.push(lifecycle);
        }
        if (
          event.type === "agent_stream" &&
          event.event.type === "timeline" &&
          event.event.item.type === "user_message" &&
          event.event.item.clientMessageId === "first-client"
        ) {
          rejectedPrompt.resolve();
        }
      },
      { agentId: id, replayState: false },
    );
    onTestFinished(async () => {
      unsubscribe();
      if (manager.getAgent(id)) await manager.closeAgent(id);
      await manager.flush();
      await registry.flush();
      rmSync(cwd, { recursive: true, force: true });
    });
    const begin = async () => {
      await startAgentRun(manager, id, "initial", logger);
      await manager.waitForAgentRunStart(id);
      states.length = 0;
    };
    const expectQuiescent = async () => {
      expect(heldTerminals).toEqual([]);
      expect(manager.getAgent(id)).toMatchObject({ lifecycle: "idle", pendingReplacement: false });
      expect(manager.hasInFlightRun(id)).toBe(false);
      expect(manager["runs"].hasRun(id)).toBe(false);
      const stream = manager.startQueuedMessage(id, "queued", {
        id: "queued-client",
        text: "queued",
        revision: 0,
        createdAt: new Date().toISOString(),
        delivery: { status: "queued" },
        attachments: [],
      });
      if (!stream) throw new Error("Queue admission failed");
      const drained = drainAsyncGenerator(stream);
      await manager.waitForAgentRunStart(id);
      expect(session.startPrompts.at(-1)).toBe("queued");
      await manager.cancelAgentRun(id);
      await drained;
    };
    return {
      manager,
      session,
      client,
      registry,
      id,
      begin,
      states,
      rejectedPrompt,
      expectQuiescent,
    };
  }

  function holdFileRewind(session: SteeringTestSession) {
    const entered = deferred<void>();
    const gate = deferred<void>();
    Object.assign(session, {
      capabilities: { ...session.capabilities, supportsRewindFiles: true },
      revertFiles: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
    return { entered, gate };
  }

  test.each(["reject", "accept"])(
    "refuses rewind when a replacement reserved during cancellation (%s)",
    async (outcome) => {
      const { manager, session, id, begin, expectQuiescent } = await fixture(false, false);
      const revertFiles = vi.fn(async () => {});
      Object.assign(session, {
        capabilities: { ...session.capabilities, supportsRewindFiles: true },
        revertFiles,
      });
      await begin();
      const entered = deferred<void>();
      const gate = deferred<void>();
      const interrupt = session.interrupt.bind(session);
      vi.spyOn(session, "interrupt").mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        await interrupt();
      });
      const failure = new Error("HTTP 429");
      if (outcome === "reject") vi.spyOn(session, "startTurn").mockRejectedValueOnce(failure);

      const replacing = manager.replaceAgentRun(id, "second");
      await entered.promise;
      const rewind = manager.rewind(id, "rewind-target", "files").catch(captureFailure);
      gate.resolve();
      const second = await replacing;
      const result = await rewind;
      expect.soft(result).toMatchObject({ message: expect.stringMatching(/busy|active run/i) });
      expect.soft(revertFiles).not.toHaveBeenCalled();

      const waited = manager.waitForAgentRunStart(id).catch(captureFailure);
      const drained = drainAsyncGenerator(second).catch(captureFailure);
      if (outcome === "reject") {
        expect(await drained).toBe(failure);
        expect(manager.getAgent(id)).toMatchObject({
          lifecycle: "idle",
          pendingReplacement: false,
        });
        expect(await waited).toMatchObject({ cause: failure });
      } else {
        expect(await waited).toBeUndefined();
        expect(session.startPrompts).toEqual(["initial", "second"]);
        expect(manager.getAgent(id)).toMatchObject({
          lifecycle: "running",
          pendingReplacement: false,
        });
        await manager.cancelAgentRun(id, { reason: "manual" });
        expect(await drained).toBeUndefined();
      }
      await expectQuiescent();
    },
  );

  test("a refused conversation rewind leaves the queue running", async () => {
    const { manager, session, id, begin, expectQuiescent } = await fixture(false, false);
    const queue = usageLimitQueue([]);
    const pause = vi.spyOn(queue, "pause");
    manager.setMessageQueueControl(queue);
    await begin();
    const entered = deferred<void>();
    const gate = deferred<void>();
    const interrupt = session.interrupt.bind(session);
    vi.spyOn(session, "interrupt").mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      await interrupt();
    });
    const replacing = manager.replaceAgentRun(id, "second");
    await entered.promise;
    const rewind = manager.rewind(id, "target", "conversation").catch(captureFailure);
    gate.resolve();
    const second = await replacing;
    expect(await rewind).toMatchObject({ message: expect.stringMatching(/busy|active run/i) });
    expect.soft(pause).not.toHaveBeenCalled();
    const drained = drainAsyncGenerator(second);
    await manager.waitForAgentRunStart(id);
    await manager.cancelAgentRun(id);
    await drained;
    await expectQuiescent();

    // A session that cannot rewind conversations must also leave delivery alone.
    await expect(manager.rewind(id, "target", "conversation")).rejects.toThrow(
      /does not support rewinding/,
    );
    expect(pause).not.toHaveBeenCalled();
  });

  test("a replacement timeout cannot take a running rewind's reservation", async () => {
    const { manager, session, id, expectQuiescent } = await fixture(false, false);
    const { entered, gate } = holdFileRewind(session);
    const rewind = manager.rewind(id, "rewind-target", "files");
    await entered.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const replacing = manager.replaceAgentRun(id, "second").catch(captureFailure);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await replacing).toBeInstanceOf(Error);
      expect(manager["runs"].hasRun(id)).toBe(true);
    } finally {
      vi.useRealTimers();
      gate.resolve();
      await rewind;
    }
    await expectQuiescent();
  });

  test("retains a delayed failure row after a newer replacement times out on reporting", async () => {
    const { manager, session, registry, id, begin, states, expectQuiescent } = await fixture();
    await begin();
    const entered = deferred<void>();
    const gate = deferred<void>();
    vi.spyOn(registry, "setProviderLimitReviewAt").mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
    });
    const failure = new Error("HTTP 429");
    vi.spyOn(session, "startTurn").mockRejectedValueOnce(failure);
    const first = await manager.replaceAgentRun(id, "first", { clientMessageId: "first-client" });
    const waited = manager.waitForAgentRunStart(id).catch(captureFailure);
    const firstDrain = drainAsyncGenerator(first).catch(captureFailure);
    await entered.promise;
    let second: AsyncGenerator<AgentStreamEvent>;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const replacing = manager.replaceAgentRun(id, "second");
      await vi.advanceTimersByTimeAsync(2001);
      second = await replacing;
    } finally {
      vi.useRealTimers();
    }
    const secondDrain = drainAsyncGenerator(second);
    await manager.waitForAgentRunStart(id);
    gate.resolve();
    expect(await firstDrain).toBe(failure);
    expect(await waited).toMatchObject({ cause: failure });
    expect(manager.getTimeline(id)).toContainEqual(
      expect.objectContaining({
        type: "assistant_message",
        text: expect.stringContaining("429"),
      }),
    );
    expect(states).not.toContain("error");
    expect(manager.getAgent(id)).toMatchObject({
      lifecycle: "running",
      pendingReplacement: false,
      activeForegroundTurnId: "active-turn-2",
    });
    await manager.cancelAgentRun(id);
    await secondDrain;
    await expectQuiescent();
  });

  test.each(["alone", "superseded"])(
    "rejects a failed start during reporting (%s)",
    async (scenario) => {
      const { manager, session, id, begin, states, rejectedPrompt, expectQuiescent } =
        await fixture();
      await begin();
      const failure = new Error("First replacement failed");
      vi.spyOn(session, "startTurn").mockRejectedValueOnce(failure);
      const first = await manager.replaceAgentRun(id, "first", { clientMessageId: "first-client" });
      const subscribed = manager.waitForAgentRunStart(id).catch((error) => error);
      const failed = expect(drainAsyncGenerator(first)).rejects.toBe(failure);
      await rejectedPrompt.promise;
      const during = manager.waitForAgentRunStart(id).catch((error) => error);
      const next = scenario === "superseded" ? manager.replaceAgentRun(id, "second") : null;
      await failed;
      expect(await subscribed).toMatchObject({ cause: failure });
      if (!next) {
        expect(await during).toMatchObject({ cause: failure });
        expect(manager.getAgent(id)).toMatchObject({
          lifecycle: "error",
          pendingReplacement: false,
        });
        expect(states.filter((state) => state === "error")).toHaveLength(1);
        return;
      }
      const second = await next;
      expect(states).not.toContain("idle");
      expect(states).not.toContain("error");
      expect(await during).toMatchObject({ cause: failure });
      const drained = drainAsyncGenerator(second);
      await manager.waitForAgentRunStart(id);
      expect(session.startPrompts).toEqual(["initial", "second"]);
      await manager.cancelAgentRun(id);
      await drained;
      await expectQuiescent();
    },
  );

  test.each(["reject", "resolve", "never"])(
    "Stop times out during startTurn (%s)",
    async (result) => {
      const { manager, session, id, begin, expectQuiescent } = await fixture(false, false);
      await begin();
      const entered = deferred<void>();
      const start = deferred<{ turnId: string }>();
      vi.spyOn(session, "startTurn").mockImplementationOnce(() => {
        entered.resolve();
        return start.promise;
      });
      const first = await manager.replaceAgentRun(id, "first");
      const waited = manager.waitForAgentRunStart(id).catch((error) => error);
      const drained = drainAsyncGenerator(first).catch((error) => error);
      await entered.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const stop = manager.cancelAgentRun(id, { reason: "manual" });
        await vi.advanceTimersByTimeAsync(2001);
        await expect(stop).resolves.toEqual({ status: "settled" });
      } finally {
        vi.useRealTimers();
      }
      if (result === "resolve") start.resolve({ turnId: "late" });
      if (result === "reject") start.reject(new Error("Late refusal"));
      if (result !== "never") expect(await drained).toBeInstanceOf(Error);
      expect(manager.hasInFlightRun(id)).toBe(false);
      expect(await waited).toBeInstanceOf(Error);
      await expectQuiescent();
    },
  );

  test("stopping a held thread before hand-off uses the owner's one-turn permit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "held-start-"));
    const manager = new AgentManager({
      clients: { codex: new SkillRefreshTestClient() },
      logger,
    });
    const refreshing = deferred<void>();
    const finishRefresh = deferred<void>();
    manager.setSkillRefresher({
      generation: () => 1,
      async refresh() {
        refreshing.resolve();
        await finishRefresh.promise;
        return { refresh: null, complete: true };
      },
    });
    const { id } = await manager.createAgent(
      {
        provider: "codex",
        cwd,
        modeId: "default",
        importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
        skillSnapshot: { capturedAt: "launch", provider: "codex", skills: [] },
      },
      undefined,
      { workspaceId: undefined },
    );
    onTestFinished(async () => {
      finishRefresh.resolve();
      await manager.closeAgent(id);
      rmSync(cwd, { recursive: true, force: true });
    });

    await manager.runAsOwnerApp(id, async () => {
      const ownerStart = manager.runAgent(id, "Owner prompt.").catch(captureFailure);
      await refreshing.promise;
      const stop = manager.cancelAgentRun(id, { reason: "manual" });
      finishRefresh.resolve();
      await stop;
      expect(await ownerStart).toMatchObject({
        message: expect.stringContaining("canceled before"),
      });

      // The daemon's continuation can inherit the context of the canceled owner request.
      await expect(manager.runAgent(id, "Resume after the stop.")).rejects.toThrow(ImportHoldError);
    });
  });

  test("reserves through an idle collection barrier during cancellation", async () => {
    const { manager, session, id, begin, expectQuiescent } = await fixture();
    runtimeCleanup(manager);
    const candidate = manager.getRuntimeCleanupCandidates().find((entry) => entry.agentId === id);
    if (!candidate?.sessionId) throw new Error("Missing cleanup candidate");
    const gate = deferred<void>();
    const lane = manager["runLifecycleMutation"](id, () => gate.promise);
    try {
      await begin();
      const close = candidate.closeIfEligible(() => true);
      await vi.waitFor(() => expect(manager["collectingRuntimes"].has(id)).toBe(true));
      const first = await manager.replaceAgentRun(id, "first");
      expect.soft(manager["runs"].getPendingRun(id)).not.toBeNull();
      gate.resolve();
      expect(await close).toBe(false);
      const drained = drainAsyncGenerator(first);
      await manager.waitForAgentRunStart(id);
      expect(session.startPrompts).toEqual(["initial", "first"]);
      await manager.cancelAgentRun(id);
      await drained;
      await expectQuiescent();
    } finally {
      gate.resolve();
      await lane;
    }
  });

  const actors = ["stop", "replace", "close", "archive"] as const;
  const phases = ["cancel", "preparation", "provider", "reporting"] as const;
  function pauseReplacementPhase(
    { manager, session, registry, id }: Awaited<ReturnType<typeof fixture>>,
    phase: (typeof phases)[number],
    pause: () => Promise<void>,
    failure: Error,
  ): void {
    if (phase === "cancel") {
      const interrupt = session.interrupt.bind(session);
      vi.spyOn(session, "interrupt").mockImplementationOnce(async () => {
        await pause();
        await interrupt();
      });
    } else if (phase === "preparation") {
      // Factory lookup yields at the same pre-dispatch boundary as a skills refresh.
      manager.trackFactoryHostRunner(id, "project");
      manager.setFactoryHostRunnerLookup(async () => {
        await pause();
        return { role: "foreman-op", account: "claude" };
      });
    } else if (phase === "provider") {
      vi.spyOn(session, "startTurn").mockImplementationOnce(async () => {
        await pause();
        throw failure;
      });
    } else {
      vi.spyOn(registry, "setProviderLimitReviewAt").mockImplementationOnce(pause);
      vi.spyOn(session, "startTurn").mockRejectedValueOnce(failure);
    }
  }

  test.each(phases.flatMap((phase) => actors.map((actor) => ({ actor, phase }))))(
    "$actor during $phase",
    async ({ actor, phase }) => {
      const replacement = await fixture(phase === "preparation");
      const { manager, session, id, begin, states, expectQuiescent } = replacement;
      await begin();
      const entered = deferred<void>();
      const gate = deferred<void>();
      const pause = async () => {
        entered.resolve();
        await gate.promise;
      };
      const failure = new Error("HTTP 429");
      pauseReplacementPhase(replacement, phase, pause, failure);
      let waited: Promise<unknown> | undefined;
      let startOutcome: unknown;
      async function observeStart(): Promise<unknown> {
        startOutcome = await manager.waitForAgentRunStart(id).catch(captureFailure);
        return startOutcome;
      }
      const first = manager
        .replaceAgentRun(id, "first", { clientMessageId: "first-client" })
        .then(async (stream) => {
          waited = observeStart();
          return drainAsyncGenerator(stream);
        })
        .catch((error) => error);
      await entered.promise;
      if (actor === "stop" && phase === "reporting") {
        // The sender receives the failure even while reporting is still blocked.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect.soft(startOutcome).toMatchObject({ cause: failure });
      }
      if (actor === "close" || actor === "archive") {
        if (actor === "close") await manager.closeAgent(id);
        else await manager.archiveAgent(id);
        gate.resolve();
        expect(await first).toBeInstanceOf(Error);
        if (waited) {
          const startResult = await waited;
          expect(startResult).toBeInstanceOf(Error);
          if (phase === "reporting") {
            expect(startResult).toMatchObject({ cause: failure });
          } else if (phase === "provider") {
            expect(startResult).toMatchObject({
              message: expect.stringContaining("finished before starting"),
            });
          }
        }
        expect(session.startPrompts).toEqual(["initial"]);
        expect(manager.getAgent(id)).toBeNull();
        return;
      }
      const interrupts = session.interruptCount;
      const stop = actor === "stop" ? manager.cancelAgentRun(id, { reason: "manual" }) : null;
      const next = actor === "replace" ? manager.replaceAgentRun(id, "second") : null;
      gate.resolve();
      if (stop) expect(["settled", "not_running"]).toContain((await stop).status);
      const second = await next;
      expect(session.startPrompts).toEqual(["initial"]);
      const error = await first;
      if (!(error instanceof Error)) throw new Error("First replacement unexpectedly succeeded");
      if (phase === "cancel") expect(error.message).toMatch(/superseded/i);
      if (phase === "preparation") {
        expect(error.message).toContain("canceled before");
        expect(session.interruptCount).toBe(interrupts);
        expect(manager.getTimeline(id)).not.toContainEqual(
          expect.objectContaining({
            type: "assistant_message",
            text: expect.stringContaining("canceled before"),
          }),
        );
        expect(manager.getTimeline(id)).toContainEqual(
          expect.objectContaining({ type: "user_message", text: "first" }),
        );
      }
      if (waited) {
        const result = await waited;
        expect(result).toBeInstanceOf(Error);
        if (phase === "reporting" || phase === "provider")
          expect(result).toMatchObject({ cause: failure });
      }
      if (second) {
        expect(states).not.toContain("idle");
        const drained = drainAsyncGenerator(second);
        await manager.waitForAgentRunStart(id);
        expect(session.startPrompts).toEqual(["initial", "second"]);
        await manager.cancelAgentRun(id);
        await drained;
      }
      await expectQuiescent();
    },
  );

  test("publishes idle once when a restart hold refuses the reservation", async () => {
    const { manager, session, id, begin, states, expectQuiescent } = await fixture();
    await begin();
    const hold = randomUUID();
    let between: Promise<unknown> | undefined;
    const interrupt = session.interrupt.bind(session);
    vi.spyOn(session, "interrupt").mockImplementationOnce(async () => {
      manager.beginRestartDrain(hold);
      await interrupt();
      await manager["drainSessionEvents"](id);
      between = manager.waitForAgentRunStart(id).catch(captureFailure);
    });
    await expect(manager.replaceAgentRun(id, "first")).rejects.toMatchObject({
      code: "restart_hold",
    });
    expect(states.filter((state) => state === "idle")).toHaveLength(1);
    expect(await between).toMatchObject({
      message: expect.stringContaining("finished before starting"),
    });
    await vi.waitFor(() => expect(manager.cancelRestartDrain(hold)).toBe(true));
    await expectQuiescent();
  });

  test("retains the interrupted turn error without publishing a terminal state", async () => {
    const { manager, session, id, begin, states, expectQuiescent } = await fixture();
    await begin();
    vi.spyOn(session, "interrupt").mockImplementationOnce(async () => {
      session.pushEvent({
        type: "turn_failed",
        provider: "codex",
        turnId: "active-turn-1",
        error: "Interrupted failure",
      });
    });
    const first = await manager.replaceAgentRun(id, "first");
    expect(states).not.toContain("error");
    expect(manager.getTimeline(id)).toContainEqual(
      expect.objectContaining({
        type: "assistant_message",
        text: expect.stringContaining("Interrupted failure"),
      }),
    );
    const drained = drainAsyncGenerator(first);
    await manager.waitForAgentRunStart(id);
    await manager.cancelAgentRun(id);
    await drained;
    await expectQuiescent();
  });

  test.each(["close timeout", "resume failure"])(
    "targeted Stop recovers from %s",
    async (failure) => {
      const { manager, session, client, registry, id, states } = await fixture(false, true, 50);
      const { entered, gate } = holdFileRewind(session);
      const closing = deferred<void>();
      const rewind = manager.rewind(id, "target", "files").catch(captureFailure);
      await entered.promise;
      const rewindId = manager.getAgent(id)?.rewind?.id;
      if (!rewindId) throw new Error("Missing operation");
      const stop = () => manager.cancelAgentRun(id, { reason: "manual", rewindId });
      try {
        if (failure === "close timeout") {
          const close = vi.spyOn(session, "close").mockImplementation(() => closing.promise);
          await expect(stop()).rejects.toThrow(/timed out/i);
          await registry.flush();
          expect.soft(states).not.toContain("error");
          expect.soft((await registry.get(id))?.lastStatus).not.toBe("error");
          expect
            .soft(manager.getAgent(id))
            .toMatchObject({ lifecycle: "idle", rewind: { id: rewindId } });
          expect(manager.hasInFlightRun(id)).toBe(true);
          closing.resolve();
          await expect(stop()).resolves.toEqual({ status: "settled" });
          expect(close).toHaveBeenCalledOnce();
          expect.soft(manager.getAgent(id)?.lastError).toBeUndefined();
        } else {
          const error = new Error("Provider offline");
          vi.spyOn(client, "resumeSession").mockRejectedValueOnce(error);
          await expect(stop()).rejects.toBe(error);
          expect(manager.getAgent(id)).toBeNull();
          const record = await registry.get(id);
          if (!record) throw new Error("Missing record");
          expect
            .soft(manager.projectStoredAgent(record, ["codex"]).rewindNotice)
            .toEqual({ id: rewindId, files: true });
          await expect(stop()).resolves.toEqual({ status: "not_running" });
          states.length = 0;
          await manager.dismissRewind(id, rewindId);
          expect(states).toContain("closed");
          expect(manager.projectStoredAgent(record, ["codex"]).rewindNotice).toBeNull();
        }
        expect(await rewind).toBeInstanceOf(RewindStoppedError);
      } finally {
        closing.resolve();
        gate.resolve();
        await rewind;
      }
    },
  );

  test("targeted Stop after publication releases stuck metadata refresh without reporting a stopped rewind", async () => {
    const { manager, session, id } = await fixture();
    const refreshing = deferred<void>();
    const gate = deferred<void>();
    Object.assign(session, {
      capabilities: { ...session.capabilities, supportsRewindConversation: true },
      revertConversation: async () => {},
      streamHistory: async function* () {
        yield* [];
      },
      getAvailableModes: async () => {
        refreshing.resolve();
        await gate.promise;
        return [];
      },
    });
    const rewind = manager.rewind(id, "target", "conversation").catch(captureFailure);
    try {
      await refreshing.promise;
      const rewindId = manager.getAgent(id)?.rewind?.id;
      if (!rewindId) throw new Error("Missing rewind");
      await manager.cancelAgentRun(id, { reason: "manual", rewindId });
      expect(manager.getAgent(id)?.session).not.toBe(session);
      expect(manager.getAgent(id)?.rewindNotice).toBeFalsy();
      expect(await rewind).toBeUndefined();
    } finally {
      gate.resolve();
      await rewind;
    }
  });

  test("targeted Stop keeps the rewind reservation until close and reloads in place", async () => {
    const { manager, session, id, registry } = await fixture();
    const { entered, gate } = holdFileRewind(session);
    const closing = deferred<void>();
    const close = vi.spyOn(session, "close").mockImplementation(() => closing.promise);
    const rewind = manager.rewind(id, "target", "files").catch(captureFailure);
    await entered.promise;
    const snapshot = manager.getAgent(id);
    if (!snapshot) throw new Error("Missing thread");
    const operation = toAgentPayload(snapshot).rewind?.id ?? "missing";
    expect.soft(toAgentPayload(snapshot).rewind).toMatchObject({
      id: expect.any(String),
      messageId: "target",
      mode: "files",
      startedAt: expect.any(Number),
    });
    await expect(
      manager.cancelAgentRun(id, { reason: "manual", rewindId: "stale" }),
    ).resolves.toEqual({ status: "not_running" });
    const stop = manager.cancelAgentRun(id, { reason: "manual", rewindId: operation });
    try {
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 4000 });
      expect(session.interruptCount).toBe(1);
      expect(() => manager.streamAgent(id, "too early")).toThrow(/active run/);
      expect(manager["runs"].hasRun(id)).toBe(true);
      closing.resolve();
      await expect(stop).resolves.toEqual({ status: "settled" });
      await expect(rewind).resolves.toBeInstanceOf(Error);
      const current = manager.getAgent(id);
      if (!current) throw new Error("Thread was closed");
      expect(current.session).not.toBe(session);
      expect(toAgentPayload(current).rewind).toBeNull();
      expect(toAgentPayload(current).rewindNotice).toMatchObject({ id: operation, files: true });
      await manager.dismissRewind(id, operation);
      expect(manager.getAgent(id)?.rewindNotice).toBeNull();
      expect((await registry.get(id))?.archivedAt).toBeFalsy();
      expect(manager.hasInFlightRun(id)).toBe(false);
    } finally {
      closing.resolve();
      gate.resolve();
      await rewind;
    }
  });

  test("Stop interrupts a native rewind and waits for its actual result", async () => {
    const { manager, session, id, expectQuiescent } = await fixture(false, false);
    const { entered, gate } = holdFileRewind(session);
    const failure = new Error("Rewind interrupted");
    const rewind = manager.rewind(id, "target", "files").catch(captureFailure);
    await entered.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stop = manager.cancelAgentRun(id, { reason: "manual" });
      await vi.advanceTimersByTimeAsync(1);
      expect.soft(session.interruptCount).toBe(1);
      expect(() => manager.streamAgent(id, "too early")).toThrow(/active run/);
      gate.reject(failure);
      expect(await rewind).toBe(failure);
      await expect(stop).resolves.toEqual({ status: "settled" });
    } finally {
      vi.useRealTimers();
      gate.resolve();
    }
    await expectQuiescent();
  });

  test.each(["close", "archive"])(
    "a stuck rewind stays locked until %s when the provider ignores Stop",
    async (exit) => {
      const { manager, session, id, registry, states } = await fixture();
      const { entered, gate } = holdFileRewind(session);
      const rewind = manager.rewind(id, "target", "files");
      await entered.promise;
      await expect(manager.cancelAgentRun(id, { reason: "manual" })).resolves.toEqual({
        status: "refused",
      });
      expect.soft(session.interruptCount).toBe(1);
      expect(() => manager.streamAgent(id, "too early")).toThrow(/active run/);
      if (exit === "close") await manager.closeAgent(id);
      else await manager.archiveAgent(id);
      expect(manager.getAgent(id)).toBeNull();
      expect(manager["runs"].hasRun(id)).toBe(false);
      await registry.flush();
      const before = await registry.get(id);
      expect(before?.lastStatus).toBe("closed");
      states.length = 0;
      gate.resolve();
      await rewind;
      await registry.flush();
      const after = await registry.get(id);
      expect.soft(after?.lastStatus).toBe("closed");
      expect(after?.archivedAt).toBe(before?.archivedAt);
      expect.soft(states).toEqual([]);
      if (exit === "close") {
        await ensureAgentLoaded(id, { agentManager: manager, agentStorage: registry, logger });
        const sent = await startAgentRun(manager, id, "after reopen", logger);
        expect(sent.disposition).toBe("turn_started");
      }
    },
  );

  test("a late rewind failure cannot save over a reopened thread", async () => {
    const { manager, session, id, registry, states } = await fixture();
    const { entered, gate } = holdFileRewind(session);
    const rewind = manager.rewind(id, "target", "files").catch(captureFailure);
    await entered.promise;
    await manager.closeAgent(id);
    await ensureAgentLoaded(id, { agentManager: manager, agentStorage: registry, logger });
    const save = vi.spyOn(registry, "applySnapshot");
    states.length = 0;
    const failure = new Error("Old rewind failed");
    gate.reject(failure);
    expect(await rewind).toBe(failure);
    expect(save.mock.calls.some(([agent]) => agent.session === session)).toBe(false);
    expect(states).toEqual([]);
  });

  test("a retired rewind cannot publish history after close during replay", async () => {
    const { manager, session, id, registry, states } = await fixture();
    const entered = deferred<void>();
    const gate = deferred<void>();
    Object.assign(session, {
      capabilities: { ...session.capabilities, supportsRewindConversation: true },
      revertConversation: async () => {},
      streamHistory: async function* () {
        entered.resolve();
        await gate.promise;
        yield {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "old history" },
        };
      },
    });
    const rewind = manager.rewind(id, "target", "conversation");
    await entered.promise;
    await manager.closeAgent(id);
    states.length = 0;
    gate.resolve();
    await rewind;
    await registry.flush();
    expect(states).toEqual([]);
    expect((await registry.get(id))?.lastStatus).toBe("closed");
  });
});

test("does not replace a newer foreground turn after unavailable steer fallback is admitted", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    beforeSteerUnavailableFallback: async () => {
      entered.resolve();
      await release.promise;
    },
    logger,
  });
  let agentId: string | null = null;
  let consumeB: Promise<void> | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const a = manager.streamAgent(agent.id, "A");
    const consumeA = (async () => {
      for await (const _ of a) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    const send = startAgentRun(manager, agent.id, "hello", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "hello-client" },
    });
    const rejected = expect(send).rejects.toThrow(
      "Active turn changed before steering could be delivered",
    );
    await entered.promise;
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await consumeA;
    const b = manager.streamAgent(agent.id, "B");
    consumeB = (async () => {
      for await (const _ of b) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    release.resolve();
    await rejected;
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBe("active-turn-2");
    expect(session.interruptCount).toBe(0);
    expect(session.startPrompts).not.toContain("hello");
    expect(
      manager
        .getTimeline(agent.id)
        .some((item) => item.type === "user_message" && item.clientMessageId === "hello-client"),
    ).toBe(false);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    await Promise.race([
      consumeB ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a tracked autonomous turn without creating a replacement run", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-autonomous-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { claude: client }, logger });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    session.pushEvent({ type: "turn_started", provider: "claude", turnId: "active-turn-0" });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0"));

    const result = await startAgentRun(manager, agent.id, "autonomous follow-up", logger, {
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "autonomous-follow-up-client" },
    });

    expect(result).toEqual({ disposition: "steered" });
    expect(session.steerCount).toBe(1);
    expect(session.interruptCount).toBe(0);
    expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0");
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBeNull();
    expect(manager.getTimeline(agent.id)).toContainEqual(
      expect.objectContaining({
        type: "user_message",
        text: "autonomous follow-up",
        clientMessageId: "autonomous-follow-up-client",
      }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("isolated rewind falls back from steering to the normal replacement path", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    await startAgentRun(manager, agentId, "/rewind submitted-message-id", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "rewind-client" },
    });
    await manager.waitForAgentRunStart(agentId);
    expect(session.interruptCount).toBe(2);
    expect(session.startPrompts).toContain("/rewind submitted-message-id");
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "rewind-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("missing steer operation interrupts once and starts one replacement turn", async () => {
  const session = new UnsupportedSteeringSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ambiguous steer failure leaves the active turn untouched", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = new Error("connection lost after delivery");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-ambiguous-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      startAgentRun(manager, agent.id, "must not resend", logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
        runOptions: { clientMessageId: "ambiguous-client" },
      }),
    ).rejects.toThrow("connection lost after delivery");
    expect(session.interruptCount).toBe(0);
    expect(session.startCount).toBe(1);
    expect(manager.getTimeline(agent.id)).not.toContainEqual(
      expect.objectContaining({ clientMessageId: "ambiguous-client" }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steering records concurrent early echoes as canonical submitted prompts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-"));
  const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const stream = manager.streamAgent(agent.id, "start");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await Promise.all([
      manager.steerAgentRun(agent.id, "one", { clientMessageId: "client-one", origin: "agent" }),
      manager.steerAgentRun(agent.id, "two", { clientMessageId: "client-two" }),
    ]);
    const rows = manager.getTimeline(agent.id).filter((item) => item.type === "user_message");
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: "client-one",
          clientMessageId: "client-one",
          origin: "agent",
        }),
        expect.objectContaining({ messageId: "client-two", clientMessageId: "client-two" }),
      ]),
    );
    expect(rows.filter((item) => item.clientMessageId === "client-one")).toHaveLength(1);
    expect(rows.filter((item) => item.clientMessageId === "client-two")).toHaveLength(1);
    expect(rows.find((item) => item.clientMessageId === "client-two")).not.toHaveProperty("origin");
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

class McpCapableTestAgentClient extends TestAgentClient {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new McpCapableTestAgentSession(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new McpCapableTestAgentSession({
      ...config,
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

class ControlledInterruptSession extends TestAgentSession {
  interruptCalled = false;

  constructor(
    config: AgentSessionConfig,
    readonly turnId: string,
    private readonly interruptBehavior: (session: ControlledInterruptSession) => Promise<void>,
  ) {
    super(config);
  }

  override async startTurn(): Promise<{ turnId: string }> {
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId: this.turnId });
    }, 0);
    return { turnId: this.turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCalled = true;
    await this.interruptBehavior(this);
  }
}

interface ControlledInterruptFixture {
  agentId: string;
  manager: AgentManager;
  session: ControlledInterruptSession;
  startForegroundRun(): Promise<void>;
  cleanup(): Promise<void>;
}

async function createControlledInterruptFixture(options: {
  name: string;
  agentId: string;
  turnId: string;
  interrupt: (session: ControlledInterruptSession) => Promise<void>;
  now?: () => number;
}): Promise<ControlledInterruptFixture> {
  const workdir = mkdtempSync(join(tmpdir(), `agent-manager-${options.name}-`));
  const session = new ControlledInterruptSession(
    { provider: "codex", cwd: workdir },
    options.turnId,
    options.interrupt,
  );
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => options.agentId,
    now: options.now,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  return {
    agentId: agent.id,
    manager,
    session,
    async startForegroundRun() {
      const run = manager.streamAgent(agent.id, "exercise cancellation");
      void (async () => {
        for await (const _event of run) {
          // Keep the foreground stream subscribed until the controlled turn settles.
        }
      })();
      await manager.waitForAgentRunStart(agent.id);
    },
    async cleanup() {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

class HeldRuntimeInfoSession extends TestAgentSession {
  private readonly runtimeInfoRequested = deferred<void>();
  private readonly runtimeInfoAllowed = deferred<void>();

  override async getRuntimeInfo() {
    this.runtimeInfoRequested.resolve();
    await this.runtimeInfoAllowed.promise;
    return await super.getRuntimeInfo();
  }

  waitForRuntimeInfo(): Promise<void> {
    return this.runtimeInfoRequested.promise;
  }

  finishRuntimeInfo(): void {
    this.runtimeInfoAllowed.resolve();
  }
}

class HeldRuntimeInfoClient extends TestAgentClient {
  private readonly sessionCreated = deferred<HeldRuntimeInfoSession>();
  private session: HeldRuntimeInfoSession | null = null;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.session = new HeldRuntimeInfoSession(config);
    this.sessionCreated.resolve(this.session);
    return this.session;
  }

  async waitForRuntimeInfo(): Promise<void> {
    const session = await this.sessionCreated.promise;
    await session.waitForRuntimeInfo();
  }

  finishRuntimeInfo(): void {
    this.requireSession().finishRuntimeInfo();
  }

  private requireSession(): HeldRuntimeInfoSession {
    if (!this.session) {
      throw new Error("Expected a created session");
    }
    return this.session;
  }
}

class StreamingAssistantSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    const turnId = `turn-${++this.turnIdCounter}`;
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "final " },
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "reply" },
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class StreamingAssistantClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new StreamingAssistantSession(config);
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    return new StreamingAssistantSession({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

interface FakeCodexEmitterArgs {
  turnItems?: AgentTimelineItem[];
  historyItems?: AgentTimelineItem[];
}

function fakeCodexEmitting(args: FakeCodexEmitterArgs): AgentClient {
  const turnItems = args.turnItems ?? [];
  const historyItems = args.historyItems ?? [];

  class FakeCodexSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-fake-codex";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        for (const item of turnItems) {
          this.pushEvent({ type: "timeline", provider: this.provider, item, turnId });
        }
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      for (const item of historyItems) {
        yield { type: "timeline", provider: this.provider, item };
      }
    }
  }

  return {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession(config: AgentSessionConfig) {
      return new FakeCodexSession(config);
    },
    async resumeSession() {
      throw new Error("unused");
    },
  };
}

const logger = createTestLogger();

test.each([
  { target: "supervisor", targetIndex: 0, interrupts: [1, 1, 0], rootKind: "stopped" },
  { target: "worker", targetIndex: 1, interrupts: [0, 1, 0], rootKind: "ready" },
])(
  "manual Stop on a protected $target is durable before cancellation",
  async ({ targetIndex, interrupts, rootKind }) => {
    const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-manual-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const sessions: SteeringTestSession[] = [];
    const reasonsAtInterrupt: Array<string | null> = [];
    let targetId = "";
    class ManualStopSession extends SteeringTestSession {
      override async interrupt(): Promise<void> {
        const state = (await new AgentStorage(join(workdir, "agents"), logger).get(targetId))
          ?.config?.quotaReserve?.state;
        reasonsAtInterrupt.push(state?.kind === "stopped" ? state.reason : null);
        await super.interrupt();
      }
    }
    const client = new (class extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new ManualStopSession(config);
        sessions.push(session);
        return session;
      }
    })();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      now: () => 1000,
    });
    try {
      const root = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          quotaReserve: {
            policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
            state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
          },
        },
        undefined,
        { workspaceId: undefined },
      );
      const observation = {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
        requiredWindowIds: ["weekly"],
        observedAtMs: 1000,
        nowMs: 1000,
        maxAgeMs: 30000,
      };
      await manager.updateQuotaReserveState(root.id, { trigger: "observation", observation });
      const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      });
      const ordinary = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      const team = [root, child, ordinary];
      targetId = team[targetIndex]!.id;
      const drains = team.map(async (agent) => {
        for await (const _event of manager.streamAgent(agent.id, "work")) {
          /* Drain. */
        }
      });
      await vi.waitFor(() =>
        expect(sessions.map((session) => session.startCount)).toEqual([1, 1, 1]),
      );
      await cancelAgentRunCommand({ agentManager: manager, logger }, targetId);
      expect(sessions.map((session) => session.interruptCount)).toEqual(interrupts);
      expect(reasonsAtInterrupt).toEqual(
        Array(interrupts.reduce((sum, n) => sum + n, 0)).fill("manual"),
      );
      expect(manager.getAgent(root.id)?.config.quotaReserve?.state.kind).toBe(rootKind);
      expect(manager.getAgent(ordinary.id)?.config.quotaReserve).toBeUndefined();
      await manager.updateQuotaReserveState(targetId, { trigger: "observation", observation });
      expect(() => manager.assertQuotaNotPaused(targetId)).toThrow("manually stopped");
      expect(
        (await new AgentStorage(join(workdir, "agents"), logger).get(targetId))?.config
          ?.quotaReserve?.state,
      ).toMatchObject({ kind: "stopped", reason: "manual" });
      for (const agent of team) await manager.cancelAgentRun(agent.id);
      await Promise.all(drains);
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("manual Stop latches an idle reserve hold without changing an ordinary idle task", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-idle-stop-"));
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  try {
    const held = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: {
            kind: "held",
            reason: "cruise",
            revision: 0,
            changedAt: new Date(0).toISOString(),
          },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const ordinary = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await cancelAgentRunCommand({ agentManager: manager, logger }, held.id);
    await cancelAgentRunCommand({ agentManager: manager, logger }, ordinary.id);
    expect(() => manager.assertQuotaNotPaused(held.id)).toThrow("manually stopped");
    expect(manager.getAgent(ordinary.id)?.config.quotaReserve).toBeUndefined();
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { remainingPct: 50, age: 0, error: null },
  { remainingPct: 15, age: 0, error: "cruise" },
  { remainingPct: 10, age: 0, error: "redline" },
  { remainingPct: 50, age: 101, error: "usage_unavailable" },
])("reserve resume requires fresh recovery: %j", async ({ remainingPct, age, error }) => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    now: () => 1000,
  });
  manager.setQuotaReserveObservationReader(async () => ({
    windows: [{ id: "weekly", label: "Weekly", remainingPct }],
    requiredWindowIds: ["weekly"],
    observedAtMs: 1000 - age,
    nowMs: 1000,
    maxAgeMs: 100,
  }));
  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: {
            kind: "stopped",
            reason: "redline",
            revision: 3,
            changedAt: new Date(0).toISOString(),
          },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    if (error) {
      await expect(manager.resumeQuotaReserve(agent.id, 3)).rejects.toMatchObject({
        reason: error,
      });
      expect((await storage.get(agent.id))?.config?.quotaReserve?.state).toMatchObject({
        kind: "stopped",
        reason: "redline",
        revision: 3,
      });
    } else {
      const results = await Promise.allSettled([
        manager.resumeQuotaReserve(agent.id, 3),
        manager.resumeQuotaReserve(agent.id, 3),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "conflict" },
      });
      expect((await storage.get(agent.id))?.config?.quotaReserve?.state).toMatchObject({
        kind: "ready",
        revision: 4,
      });
      expect(() => manager.assertQuotaNotPaused(agent.id)).not.toThrow();
    }
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["held", "stopped"] as const)(
  "reserve resume cannot overwrite a manual stop during usage refresh from %s",
  async (kind) => {
    const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-resume-race-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      logger,
      now: () => 1000,
    });
    const started = deferred<void>();
    const release = deferred<void>();
    const observation = {
      windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
      requiredWindowIds: ["weekly"],
      observedAtMs: 1000,
      nowMs: 1000,
      maxAgeMs: 100,
    };
    manager.setQuotaReserveObservationReader(async () => {
      started.resolve();
      await release.promise;
      return observation;
    });
    try {
      const agent = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          quotaReserve: {
            policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
            state: {
              kind: "held",
              reason: "cruise",
              revision: 3,
              changedAt: new Date(0).toISOString(),
            },
          },
        },
        undefined,
        { workspaceId: undefined },
      );
      if (kind === "stopped") {
        await manager.updateQuotaReserveState(agent.id, { trigger: "manual_stop", observation });
      }
      const revision = kind === "held" ? 3 : 4;
      const resume = manager.resumeQuotaReserve(agent.id, revision);
      const rejected = expect(resume).rejects.toMatchObject({ code: "conflict" });
      await started.promise;
      await manager.updateQuotaReserveState(agent.id, { trigger: "manual_stop", observation });
      release.resolve();
      await rejected;
      expect((await storage.get(agent.id))?.config?.quotaReserve?.state).toMatchObject({
        kind: "stopped",
        reason: "manual",
        revision: revision + 1,
      });
      expect(() => manager.assertQuotaNotPaused(agent.id)).toThrow("manually stopped");
    } finally {
      release.resolve();
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("reserve polling reconciles an unloaded supervisor and stops its loaded worker", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-unloaded-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class DelayedStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      this.startPrompts.push(prompt);
      return { turnId: `active-turn-${++this.startCount}` };
    }
  }
  const client = new (class extends TestAgentClient {
    readonly sessions: SteeringTestSession[] = [];
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createdConfigs.push(config);
      const session = new DelayedStartSession(config);
      this.sessions.push(session);
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const rootId = randomUUID();
  let remainingPct = 14;
  let fetchCount = 0;
  const polling = new QuotaReservePolling({
    agentManager: manager,
    logger,
    usageService: new ProviderUsageService({
      logger,
      fetchers: [
        {
          providerId: "codex",
          displayName: "Codex",
          fetchUsage: async () => {
            fetchCount += 1;
            return {
              providerId: "codex",
              displayName: "Codex",
              status: "available",
              planLabel: null,
              windows: [{ id: "weekly", label: "Weekly", remainingPct }],
              reserveWindowIds: ["weekly"],
            };
          },
        },
      ],
    }),
  });
  try {
    const record: StoredAgentRecord = {
      id: rootId,
      provider: "codex",
      cwd: workdir,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      lastStatus: "idle",
      labels: {},
      config: {
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
    };
    await storage.upsert(record);
    const archivedId = randomUUID();
    await storage.upsert({ ...record, id: archivedId, archivedAt: new Date(0).toISOString() });
    const exhaustedId = randomUUID();
    await storage.upsert({
      ...record,
      id: exhaustedId,
      config: { ...record.config, quotaPausedAt: new Date(0).toISOString() },
    });
    await polling.poll();
    expect(fetchCount).toBe(1);
    expect(manager.listAgents()).toEqual([]);
    expect(client.createdConfigs).toEqual([]);
    expect((await storage.get(rootId))?.config?.quotaReserve?.state).toMatchObject({
      kind: "held",
      reason: "cruise",
    });
    expect((await storage.get(archivedId))?.config?.quotaReserve?.state.kind).toBe("ready");
    expect((await storage.get(exhaustedId))?.config?.quotaReserve?.state.kind).toBe("ready");
    remainingPct = 50;
    await polling.poll();
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: rootId },
    });
    const turnStarted = deferred<void>();
    const drain = (async () => {
      for await (const _event of manager.streamAgent(child.id, "bounded work")) {
        if (_event.type === "turn_started") turnStarted.resolve();
      }
    })();
    await turnStarted.promise;
    remainingPct = 10;
    await polling.poll();
    await drain;
    expect(client.sessions[0]?.interruptCount).toBe(1);
    // A delayed provider start must not resurrect the turn that Stop already settled.
    client.sessions[0]!.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "active-turn-1",
    });
    await manager.flush();
    expect(manager.getAgent(child.id)?.lifecycle).toBe("idle");
    expect(manager.hasInFlightRun(child.id)).toBe(false);
    expect(manager.getAgent(rootId)).toBeNull();
    const reloaded = new AgentStorage(join(workdir, "agents"), logger);
    expect((await reloaded.get(rootId))?.config?.quotaReserve?.state).toMatchObject({
      kind: "stopped",
      reason: "redline",
    });
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("Redline");
    remainingPct = 90;
    await polling.poll();
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("Redline");
    expect(client.sessions[0]?.interruptCount).toBe(1);
  } finally {
    await polling.stop();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a session loading during a stored reserve transition retains the newer stop", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-loading-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      entered();
      await gate;
      return super.createSession(config);
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    now: () => 1000,
  });
  const rootId = randomUUID();
  try {
    await storage.upsert({
      id: rootId,
      provider: "codex",
      cwd: workdir,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      lastStatus: "idle",
      labels: {},
      config: {
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
    });
    const staleRecord = await storage.get(rootId);
    if (!staleRecord) throw new Error("Stored task missing");
    const loading = ensureAgentLoaded(rootId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await started;
    await manager.updateQuotaReserveState(rootId, {
      trigger: "observation",
      observation: {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 10 }],
        requiredWindowIds: ["weekly"],
        observedAtMs: 1000,
        nowMs: 1000,
        maxAgeMs: 100,
      },
    });
    release();
    await loading;
    await manager.flush();
    const loaded = manager.getAgent(rootId);
    if (!loaded) throw new Error("Loaded task missing");
    await storage.applySnapshot({
      ...loaded,
      config: {
        ...loaded.config,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
    });
    await storage.upsert({ ...staleRecord, title: "Updated title" });
    expect((await storage.get(rootId))?.title).toBe("Updated title");
    expect(() => manager.assertQuotaNotPaused(rootId)).toThrow("Redline");
    expect(manager.getAgent(rootId)?.config.quotaReserve?.state).toMatchObject({
      kind: "stopped",
      reason: "redline",
      revision: 1,
    });
    expect(
      (await new AgentStorage(join(workdir, "agents"), logger).get(rootId))?.config?.quotaReserve
        ?.state,
    ).toMatchObject({ kind: "stopped", reason: "redline", revision: 1 });
  } finally {
    release();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reserve admission requires fresh durable usage on startup and after expiry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-freshness-"));
  let now = 1000;
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    now: () => now,
  });
  const resumedStorage = new AgentStorage(join(workdir, "agents"), logger);
  const resumed = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: resumedStorage,
    logger,
    now: () => now,
  });
  const observation = {
    windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
    requiredWindowIds: ["weekly"],
    observedAtMs: 1000,
    nowMs: 1000,
    maxAgeMs: 100,
  };
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    expect(() => manager.streamAgent(root.id, "before observation")).toThrow("unavailable");
    await manager.updateQuotaReserveState(root.id, { trigger: "observation", observation });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    });
    expect(() => manager.assertQuotaNotPaused(child.id)).not.toThrow();
    now = 1101;
    expect(() => manager.streamAgent(root.id, "expired")).toThrow("unavailable");
    await expect(manager.tryRunOutOfBand(child.id, "/compact")).rejects.toThrow("unavailable");
    await expect(
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      }),
    ).rejects.toThrow("unavailable");
    await manager.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: {
        ...observation,
        observedAtMs: now,
        nowMs: now,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 15 }],
      },
    });
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("Cruise Reserve");
    await manager.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: { ...observation, observedAtMs: now, nowMs: now },
    });
    expect(() => manager.assertQuotaNotPaused(child.id)).not.toThrow();
    await manager.flush();
    await ensureAgentLoaded(child.id, {
      agentManager: resumed,
      agentStorage: resumedStorage,
      logger,
    });
    expect(resumed.getAgent(root.id)).toBeNull();
    expect(() => resumed.assertQuotaNotPaused(child.id)).toThrow("unavailable");
    await ensureAgentLoaded(root.id, {
      agentManager: resumed,
      agentStorage: resumedStorage,
      logger,
    });
    expect(() => resumed.assertQuotaNotPaused(root.id)).toThrow("unavailable");
    await resumed.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: { ...observation, observedAtMs: now, nowMs: now },
    });
    expect(() => resumed.assertQuotaNotPaused(root.id)).not.toThrow();
    expect(() => resumed.assertQuotaNotPaused(child.id)).not.toThrow();
    now = 1000;
    expect(() => resumed.assertQuotaNotPaused(root.id)).toThrow("unavailable");
  } finally {
    await manager.flush();
    await resumed.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("daemon reserve polling works without clients and honors unavailable usage and shutdown", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-poll-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let nowMs = Date.now();
  const now = () => nowMs;
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    now,
  });
  let remainingPct = 14;
  let unavailable = false;
  let fetchCount = 0;
  const usageService = new ProviderUsageService({
    logger,
    now,
    fetchers: [
      {
        providerId: "codex",
        displayName: "Codex",
        fetchUsage: async () => {
          fetchCount += 1;
          if (unavailable) throw new Error("Usage unavailable");
          return {
            providerId: "codex",
            displayName: "Codex",
            status: "available",
            planLabel: null,
            windows: [{ id: "weekly", label: "Weekly", remainingPct }],
            reserveWindowIds: ["weekly"],
          };
        },
      },
    ],
  });
  const polling = new QuotaReservePolling({
    agentManager: manager,
    usageService,
    logger,
    intervalMs: 60000,
    now,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const ordinary = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    polling.start();
    await vi.waitFor(() =>
      expect(manager.getAgent(root.id)?.config.quotaReserve?.state.kind).toBe("held"),
    );
    await polling.poll();
    expect(fetchCount).toBeGreaterThan(0);
    expect(manager.getAgent(ordinary.id)?.config.quotaReserve).toBeUndefined();
    remainingPct = 50;
    await polling.poll();
    expect(() => manager.assertQuotaNotPaused(root.id)).not.toThrow();
    unavailable = true;
    await polling.poll();
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("unavailable");
    unavailable = false;
    remainingPct = 10;
    // A failed check is not repeated for two minutes; the thread stays held until then.
    const fetchesAtFailure = fetchCount;
    await polling.poll();
    expect(fetchCount).toBe(fetchesAtFailure);
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("unavailable");
    nowMs += 2 * 60 * 1000;
    await polling.poll();
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("Redline");
    remainingPct = 90;
    await polling.poll();
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("Redline");
    expect(
      (await new AgentStorage(join(workdir, "agents"), logger).get(root.id))?.config?.quotaReserve
        ?.state,
    ).toMatchObject({ kind: "stopped", reason: "redline" });
    await polling.stop();
    const before = fetchCount;
    await polling.poll();
    expect(fetchCount).toBe(before);
  } finally {
    await polling.stop();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["cruise", "redline"] as const)(
  "workers honor an unloaded supervisor's %s reserve state after restart",
  async (reason) => {
    const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-parent-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      now: () => 1001,
      logger,
    });
    const resumedStorage = new AgentStorage(join(workdir, "agents"), logger);
    const resumed = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: resumedStorage,
      logger,
    });
    try {
      const root = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          quotaReserve: {
            policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
            state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
          },
        },
        undefined,
        { workspaceId: undefined },
      );
      await manager.updateQuotaReserveState(root.id, {
        trigger: "observation",
        observation: {
          windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
          requiredWindowIds: ["weekly"],
          observedAtMs: 1000,
          nowMs: 1001,
          maxAgeMs: 30000,
        },
      });
      const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      });
      await manager.updateQuotaReserveState(root.id, {
        trigger: "observation",
        observation: {
          windows: [{ id: "weekly", label: "Weekly", remainingPct: reason === "cruise" ? 14 : 10 }],
          requiredWindowIds: ["weekly"],
          observedAtMs: 1000,
          nowMs: 1001,
          maxAgeMs: 30000,
        },
      });
      await manager.flush();
      await ensureAgentLoaded(child.id, {
        agentManager: resumed,
        agentStorage: resumedStorage,
        logger,
      });
      expect(resumed.getAgent(root.id)).toBeNull();
      expect(resumed.getAgent(child.id)?.config.quotaReserve).toBeUndefined();
      const message = reason === "cruise" ? "Cruise Reserve" : "Redline";
      expect(() => resumed.streamAgent(child.id, "continue worker")).toThrow(message);
      await expect(resumed.tryRunOutOfBand(child.id, "/compact")).rejects.toThrow(message);
      await expect(
        resumed.createAgent({ provider: "codex", cwd: workdir }, undefined, {
          workspaceId: undefined,
          labels: { [PARENT_AGENT_ID_LABEL]: root.id },
        }),
      ).rejects.toThrow(message);
      expect(resumed.getAgent(root.id)).toBeNull();
    } finally {
      await manager.flush();
      await resumed.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("reserve holds block turns and worker creation after an agent storage reload", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-admission-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: {
            kind: "held",
            reason: "cruise",
            revision: 1,
            changedAt: new Date(0).toISOString(),
          },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    expect(() => manager.streamAgent(root.id, "continue")).toThrow("Cruise Reserve");
    await expect(
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      }),
    ).rejects.toThrow("Cruise Reserve");
    await manager.flush();
    const reloadedStorage = new AgentStorage(join(workdir, "agents"), logger);
    const resumed = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: reloadedStorage,
      logger,
    });
    await ensureAgentLoaded(root.id, {
      agentManager: resumed,
      agentStorage: reloadedStorage,
      logger,
    });
    expect(() => resumed.streamAgent(root.id, "after restart")).toThrow("Cruise Reserve");
    await resumed.flush();
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reserve transitions serialize durable recovery and block admission during writes", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-transition-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    now: () => 1001,
    logger,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    await manager.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
        requiredWindowIds: ["weekly"],
        observedAtMs: 1000,
        nowMs: 1001,
        maxAgeMs: 30000,
      },
    });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    });
    await manager.flush();
    const observation = {
      windows: [{ id: "weekly", label: "Weekly", remainingPct: 14 }],
      requiredWindowIds: ["weekly"],
      observedAtMs: 1000,
      nowMs: 1001,
      maxAgeMs: 30000,
    };
    const hold = manager.updateQuotaReserveState(root.id, { trigger: "observation", observation });
    expect(() => manager.streamAgent(root.id, "race the write")).toThrow("unavailable");
    expect(() => manager.streamAgent(child.id, "race the parent write")).toThrow("unavailable");
    const recovery = manager.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: {
        ...observation,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
      },
    });
    await Promise.all([hold, recovery]);
    expect(() => manager.assertQuotaNotPaused(root.id)).not.toThrow();
    const reloaded = new AgentStorage(join(workdir, "agents"), logger);
    expect((await reloaded.get(root.id))?.config?.quotaReserve?.state).toMatchObject({
      kind: "ready",
      revision: 2,
    });

    const writeFailure = vi
      .spyOn(storage, "applySnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(
      manager.updateQuotaReserveState(root.id, { trigger: "observation", observation }),
    ).rejects.toThrow("disk full");
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("unavailable");
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("unavailable");
    writeFailure.mockRestore();
    await manager.updateQuotaReserveState(root.id, { trigger: "observation", observation });
    expect(() => manager.assertQuotaNotPaused(root.id)).toThrow("Cruise Reserve");
    expect(
      (await new AgentStorage(join(workdir, "agents"), logger).get(root.id))?.config?.quotaReserve
        ?.state,
    ).toMatchObject({
      kind: "held",
      reason: "cruise",
      revision: 3,
    });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Redline persists before interrupting the team while Cruise Reserve lets turns finish", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reserve-cancel-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  const statesAtInterrupt: string[] = [];
  let rootId = "";
  class ReserveSession extends SteeringTestSession {
    override async interrupt(): Promise<void> {
      const disk = new AgentStorage(join(workdir, "agents"), logger);
      const state = (await disk.get(rootId))?.config?.quotaReserve?.state;
      statesAtInterrupt.push(state?.kind ?? "missing");
      await super.interrupt();
    }
  }
  class ReserveClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new ReserveSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ReserveClient() },
    registry: storage,
    now: () => 1001,
    logger,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        quotaReserve: {
          policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    rootId = root.id;
    await manager.updateQuotaReserveState(root.id, {
      trigger: "observation",
      observation: {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 50 }],
        requiredWindowIds: ["weekly"],
        observedAtMs: 1000,
        nowMs: 1001,
        maxAgeMs: 30000,
      },
    });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: rootId },
    });
    const unrelated = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const drains = [root, child, unrelated].map(async (agent) => {
      for await (const _event of manager.streamAgent(agent.id, "work")) {
        /* Drain active turns. */
      }
    });
    await vi.waitFor(() =>
      expect(sessions.map((session) => session.startCount)).toEqual([1, 1, 1]),
    );
    const observation = {
      windows: [{ id: "weekly", label: "Weekly", remainingPct: 14 }],
      requiredWindowIds: ["weekly"],
      observedAtMs: 1000,
      nowMs: 1001,
      maxAgeMs: 30000,
    };
    await manager.updateQuotaReserveState(rootId, { trigger: "observation", observation });
    expect(sessions.map((session) => session.interruptCount)).toEqual([0, 0, 0]);
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("Cruise Reserve");
    await manager.updateQuotaReserveState(rootId, {
      trigger: "observation",
      observation: {
        ...observation,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 10 }],
      },
    });
    await Promise.all(drains.slice(0, 2));
    expect(statesAtInterrupt).toEqual(["stopped", "stopped"]);
    expect(sessions.map((session) => session.interruptCount)).toEqual([1, 1, 0]);
    expect(() => manager.assertQuotaNotPaused(child.id)).toThrow("Redline");
    await manager.updateQuotaReserveState(rootId, {
      trigger: "observation",
      observation: {
        ...observation,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 90 }],
      },
    });
    expect(() => manager.assertQuotaNotPaused(rootId)).toThrow("Redline");
    expect(sessions.map((session) => session.interruptCount)).toEqual([1, 1, 0]);
    await manager.cancelAgentRun(unrelated.id);
    await drains[2];
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

function usageLimitQueue(queued: Array<{ agentId: string; key: string; text: string }>) {
  return {
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {},
    read: async () => ({ paused: false, items: [] }) as never,
    queueUsageLimitContinuation: async (agentId: string, key: string, text: string) => {
      queued.push({ agentId, key, text });
      return "queued" as const;
    },
  };
}

test("the blocked-work review skips a thread waiting for its usage limit to reset", () => {
  const now = Date.parse("2026-10-22T12:00:00.000Z");
  const base = {
    id: "held",
    provider: "claude",
    labels: {},
    createdAt: "2026-10-22T11:50:00.000Z",
    persistence: { provider: "claude", sessionId: "session" },
    tasks: [{ id: "t", text: "Blocked", completed: false, status: "blocked" }],
  } as unknown as StoredAgentRecord;
  expect(blockedReviewDue(base, now)).toBe(true);
  const stoppedAt = "2026-10-22T11:52:00.000Z";
  expect(
    blockedReviewDue({ ...base, config: { usageLimitHold: { stoppedAt, attempts: 0 } } }, now),
  ).toBe(false);
  const released = { stoppedAt, attempts: 1, releasedAt: "2026-10-22T11:55:00.000Z" };
  expect(blockedReviewDue({ ...base, config: { usageLimitHold: released } }, now)).toBe(true);
});

test("blocked-work reviews follow a three-step ladder that only a real prompt restarts", () => {
  const at = (minutes: number) =>
    new Date(Date.parse("2026-11-09T12:00:00.000Z") + minutes * 60_000);
  const base = {
    id: "ladder",
    provider: "claude",
    labels: {},
    createdAt: at(-60).toISOString(),
    lastActivityAt: at(0).toISOString(),
    persistence: { provider: "claude", sessionId: "session" },
    tasks: [{ id: "t", text: "Blocked", completed: false, status: "blocked" }],
  } as unknown as StoredAgentRecord;
  expect(blockedReviewDue(base, at(4).getTime())).toBe(false);
  expect(blockedReviewDue(base, at(5).getTime())).toBe(true);
  // Each review's own prompt lands seconds after its claim and must not reset the count.
  const reviewed = (count: number, minutes: number): StoredAgentRecord => ({
    ...base,
    lastActivityAt: at(minutes).toISOString(),
    lastBlockedReviewAt: at(minutes).toISOString(),
    lastUserMessageAt: at(minutes - 0.5).toISOString(),
    blockedReviewCount: count,
  });
  expect(blockedReviewDue(reviewed(1, 6), at(20).getTime())).toBe(false);
  expect(blockedReviewDue(reviewed(1, 6), at(21).getTime())).toBe(true);
  expect(blockedReviewDue(reviewed(2, 22), at(52).getTime())).toBe(true);
  expect(blockedReviewDue(reviewed(3, 53), at(60 * 24).getTime())).toBe(false);
  // A slot missed by more than the grace is forfeited: a late review would rebuild a cold cache.
  expect(blockedReviewDue(base, at(20).getTime())).toBe(true);
  expect(blockedReviewDue(base, at(21).getTime())).toBe(false);
  expect(blockedReviewDue(base, at(60 * 24 * 4).getTime())).toBe(false);
  const prompted = { ...reviewed(3, 53), lastUserMessageAt: at(90).toISOString() };
  expect(blockedReviewsUsed(prompted)).toBe(0);
  expect(
    blockedReviewDue({ ...prompted, lastActivityAt: at(91).toISOString() }, at(96).getTime()),
  ).toBe(true);
  // Work left in progress when the thread stopped is reviewed too; work in review waits on the owner.
  const withStatus = (status: string) =>
    ({
      ...base,
      tasks: [{ id: "t", text: "Item", completed: false, status }],
    }) as StoredAgentRecord;
  expect(blockedReviewDue(withStatus("in_progress"), at(5).getTime())).toBe(true);
  expect(onlyInProgressWork(withStatus("in_progress"))).toBe(true);
  expect(onlyInProgressWork(base)).toBe(false);
  expect(blockedReviewDue(withStatus("review"), at(5).getTime())).toBe(false);
  expect(blockedReviewDue(withStatus("pending"), at(5).getTime())).toBe(false);
  // A review that leaves the checklist as it found it ends the ladder; a rewritten description
  // is not a change, a new status or a passed check is.
  const described = { ...base, tasks: [{ ...base.tasks![0]!, description: "Still waiting" }] };
  const checked = {
    ...base,
    tasks: [{ ...base.tasks![0]!, checks: [{ text: "Ready", done: true }] }],
  } as StoredAgentRecord;
  expect(reviewFingerprint(described)).toBe(reviewFingerprint(base));
  expect(reviewFingerprint(checked)).not.toBe(reviewFingerprint(base));
  expect(reviewFingerprint(withStatus("review"))).not.toBe(reviewFingerprint(base));
  // A blocker the owner is asked about wakes the thread when answered, so it needs no review.
  const asked = {
    ...base,
    questions: [{ id: "q", status: "open", blocks: ["t"] }],
  } as unknown as StoredAgentRecord;
  expect(blockedReviewDue(asked, at(60).getTime())).toBe(false);
  const condition = { kind: "deadline", at: at(5).toISOString() } as const;
  const generation = {
    taskId: "t",
    generation: randomUUID(),
    condition,
    armedAt: at(0).toISOString(),
  };
  const conditioned: StoredAgentRecord = {
    ...base,
    blockedGoalReviewNeeded: true,
    tasks: [{ ...base.tasks![0]!, source: "vorteo", wakeCondition: condition }],
    checklistWakeGenerations: [generation],
  };
  const available = () => true;
  expect(blockedReviewDue(conditioned, at(5).getTime())).toBe(true);
  expect(blockedReviewDue(conditioned, at(5).getTime(), () => false)).toBe(true);
  expect(blockedReviewDue(conditioned, at(5).getTime(), available)).toBe(false);
  const stale = {
    ...conditioned,
    tasks: [{ ...conditioned.tasks![0]!, status: "in_progress" as const }],
    checklistWakeGenerations: [
      { ...generation, claim: { id: randomUUID(), at: at(1).toISOString() } },
    ],
  };
  expect(blockedReviewDue(stale, at(5).getTime(), available)).toBe(true);
  expect(blockedReviewDue({ ...stale, tasks: conditioned.tasks }, at(5).getTime(), available)).toBe(
    true,
  );
  expect(
    blockedReviewDue(
      { ...stale, checklistWakeGenerations: [generation] },
      at(5).getTime(),
      available,
    ),
  ).toBe(true);
  expect(
    blockedReviewDue({ ...conditioned, checklistWakeGenerations: [] }, at(5).getTime(), available),
  ).toBe(true);
  expect(
    blockedReviewDue(
      {
        ...conditioned,
        tasks: [
          ...conditioned.tasks!,
          { id: "ordinary", text: "Waiting", completed: false, status: "blocked" },
        ],
      },
      at(5).getTime(),
      available,
    ),
  ).toBe(true);
  expect(blockedReviewDue({ ...conditioned, tasks: [] }, at(5).getTime(), available)).toBe(true);
});

test("a Claude family stop keeps its scope through team holds and queued admission", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-usage-limit-family-"));
  const storageDir = join(workdir, "agents");
  const storage = new AgentStorage(storageDir, logger);
  const sessions: SteeringTestSession[] = [];
  class LimitSession extends SteeringTestSession {
    constructor(
      config: AgentSessionConfig,
      private readonly defaultModel: string,
    ) {
      super(config);
    }

    override async getRuntimeInfo() {
      const info = await super.getRuntimeInfo();
      return { ...info, model: info.model ?? this.defaultModel };
    }
  }
  class LimitClient extends TestAgentClient {
    override async fetchCatalog() {
      return { models: [], modes: [] };
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const defaultModel = sessions.length ? "claude-opus-5-5" : "claude-fable-5-2";
      const session = new LimitSession(config, defaultModel);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { claude: new LimitClient("claude") },
    registry: storage,
    logger,
  });
  const gate = new AccountQuotaGate({
    readCachedUsage: async () => ({ fetchedAt: new Date().toISOString(), providers: [] }),
    readHeldThreads: (provider) => manager.readHeldThreadsForProvider(provider),
    resolveProviderType: (provider) => manager.resolveProviderType(provider),
  });
  manager.setMessageQueueControl(usageLimitQueue([]));
  manager.setAccountQuotaGate(gate, () => true);
  manager.setUsageLimitObserver((provider, event, model) =>
    gate.recordLiveStop(provider, event, model),
  );
  try {
    const root = await manager.createAgent(
      {
        provider: "claude",
        cwd: workdir,
        profileLaunch: {
          profile: { id: "team", name: "Team", provider: "claude", maxWorkers: 1 },
          worker: { id: "worker", name: "Worker", provider: "claude", model: "claude-opus-5-5" },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const teammate = await manager.createAgent(
      { provider: "claude", cwd: workdir, model: "claude-opus-5-5" },
      undefined,
      { workspaceId: undefined, labels: { [PARENT_AGENT_ID_LABEL]: root.id } },
    );
    const unrelated = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    expect(unrelated.config.model).toBeUndefined();
    expect(unrelated.runtimeInfo?.model).toBe("claude-opus-5-5");
    const run = manager.streamAgent(teammate.id, "Work");
    const drain = (async () => {
      for await (const event of run) void event;
    })();
    await vi.waitFor(() => expect(sessions[1].startCount).toBe(1));
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "claude",
      code: "quota_exhausted",
      error: "You've hit your Fable limit",
      usageLimit: { window: "seven_day_overage_included", claudeModelFamily: "fable" },
    });

    await vi.waitFor(() => expect(sessions[1].interruptCount).toBe(1));
    await drain;
    expect(() => manager.assertNoQuotaLatch(teammate.id)).toThrow("Quota exhausted");
    expect(await manager.admitQueuedMessageQuota(unrelated.id)).toBe(true);
    expect(await gate.check("claude", "claude-fable-5-2")).toMatchObject({
      allowed: false,
      source: "live_stop",
    });

    // Reopen the registry and use a fresh gate so only persisted holds affect admission.
    await manager.flush();
    const restored = new AgentManager({
      clients: {},
      registry: new AgentStorage(storageDir, logger),
      logger,
    });
    const restoredGate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date().toISOString(), providers: [] }),
      readHeldThreads: (provider) => restored.readHeldThreadsForProvider(provider),
      resolveProviderType: (provider) => manager.resolveProviderType(provider),
    });
    expect(await restoredGate.check("claude", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await restoredGate.check("claude", "claude-fable-5-2")).toMatchObject({
      allowed: false,
      source: "usage_hold",
    });
    expect(await restored.readHeldThreadsForProvider("claude")).toEqual(
      expect.arrayContaining([
        {
          model: "claude-fable-5-2",
          hold: expect.objectContaining({ claudeModelFamily: "fable" }),
        },
        { model: "claude-opus-5-5", hold: expect.objectContaining({ claudeModelFamily: "fable" }) },
      ]),
    );

    // Resume now on the runtime-selected Fable thread leaves the separate Sonnet stop live.
    expect(root.config.model).toBeUndefined();
    gate.recordLiveStop(
      "claude",
      { usageLimit: { claudeModelFamily: "sonnet" } },
      "claude-sonnet-4-6",
    );
    expect(
      await manager.resumeAfterUsageLimit(root.id, { manual: true, text: "Continue." }),
    ).toMatchObject({ releasedAt: expect.any(String) });
    expect(await gate.check("claude", "claude-sonnet-4-6")).toMatchObject({
      allowed: false,
      source: "live_stop",
    });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  {
    reset: "known reset followed by a shared stop",
    resetMinute: 15,
    releaseMinute: 18,
    readyMinute: 32,
  },
  {
    reset: "unknown reset with a one-hour fallback",
    resetMinute: undefined,
    releaseMinute: 30,
    readyMinute: 60,
  },
])(
  "a Claude automatic continuation obeys quota admission for $reset",
  async ({ resetMinute, releaseMinute, readyMinute }) => {
    const workdir = mkdtempSync(join(tmpdir(), "paseo-usage-limit-retry-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const sessions: SteeringTestSession[] = [];
    class RetryClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new SteeringTestSession(config);
        sessions.push(session);
        return session;
      }
    }

    const t0 = Date.parse("2026-12-07T18:00:00.000Z");
    const minute = 60_000;
    let now = t0;
    const model = "claude-fable-5-2";
    const manager = new AgentManager({
      clients: { claude: new RetryClient("claude") },
      registry: storage,
      logger,
      now: () => now,
    });
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: (provider) => manager.readHeldThreadsForProvider(provider),
      resolveProviderType: (provider) => manager.resolveProviderType(provider),
      now: () => now,
    });
    manager.setAccountQuotaGate(gate);
    manager.setMessageQueueControl(usageLimitQueue([]));
    try {
      const agent = await manager.createAgent(
        { provider: "claude", cwd: workdir, model },
        undefined,
        {
          workspaceId: undefined,
        },
      );
      const resetsAt =
        resetMinute === undefined ? undefined : new Date(t0 + resetMinute * minute).toISOString();
      await manager.updateUsageLimitHold(agent.id, () => ({
        stoppedAt: new Date(now).toISOString(),
        attempts: 0,
        claudeModelFamily: "fable",
        resetsAt,
      }));
      gate.recordLiveStop(
        "claude",
        { usageLimit: { claudeModelFamily: "fable", resetsAt } },
        model,
      );
      if (resetMinute !== undefined) {
        now = t0 + (resetMinute + 1) * minute;
        gate.recordLiveStop(
          "claude",
          { usageLimit: { resetsAt: new Date(t0 + 30 * minute).toISOString() } },
          model,
        );
      }
      now = t0 + releaseMinute * minute;

      const continuation = "Continue.";
      expect(
        await manager.resumeAfterUsageLimit(agent.id, { manual: false, text: continuation }),
      ).toMatchObject({ attempts: 1 });
      expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(false);
      expect(await manager.isAccountQuotaAllowed("claude", model)).toMatchObject({
        allowed: false,
        source: "live_stop",
      });
      now = t0 + readyMinute * minute;
      expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(true);

      const stream = manager.startQueuedMessage(agent.id, continuation, {
        id: "usage-retry",
        revision: 0,
        createdAt: new Date(now).toISOString(),
        delivery: { status: "queued" },
        text: continuation,
        attachments: [],
      });
      if (!stream) throw new Error("The released continuation could not start");
      const drain = (async () => {
        for await (const event of stream) void event;
      })();
      await vi.waitFor(() => expect(sessions[0].startCount).toBe(1));
      await manager.cancelAgentRun(agent.id);
      await drain;
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a usage limit holds a standalone thread for its reset without pausing it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-usage-limit-hold-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class LimitClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { claude: new LimitClient() },
    registry: storage,
    logger,
  });
  const queued: Array<{ agentId: string; key: string; text: string }> = [];
  manager.setMessageQueueControl(usageLimitQueue(queued));
  const stops: Array<{ provider: string; error: string }> = [];
  manager.setUsageLimitObserver((provider, stop) => stops.push({ provider, error: stop.error }));
  try {
    const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const resetsAt = "2026-10-22T18:00:00.000Z";
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "claude",
      code: "quota_exhausted",
      error: "You've hit your session limit",
      usageLimit: { resetsAt, window: "five_hour" },
    });
    await vi.waitFor(() =>
      expect(manager.getAgent(agent.id)?.config.usageLimitHold).toMatchObject({
        resetsAt,
        window: "five_hour",
        attempts: 0,
      }),
    );
    expect(stops).toEqual([{ provider: "claude", error: "You've hit your session limit" }]);
    await vi.waitFor(() =>
      expect(manager.getTimeline(agent.id)).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: expect.stringMatching(/^\[System Error\]/),
          messageId: expect.stringMatching(/^system-error-[0-9a-f-]{36}$/),
        }),
      ),
    );
    expect(manager.getAgent(agent.id)?.config.quotaPausedAt).toBeUndefined();
    expect(() => manager.assertQuotaNotPaused(agent.id)).not.toThrow();
    expect(await manager.usageLimitedUntil("claude")).toBe(
      Date.parse(resetsAt) > Date.now() ? resetsAt : null,
    );

    // A Claude transcript replay uses this same row text.
    await vi.waitFor(() =>
      expect(manager.getTimeline(agent.id)).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: usageLimitStopRowText("You've hit your session limit"),
        }),
      ),
    );

    // A reset credit ends the wait; Don't resume and Resume now are the owner's controls.
    const creditAt = new Date().toISOString();
    expect(await manager.recoverQuotaAfterReset("claude", creditAt)).toEqual({
      waiting: 1,
      continuing: 1,
    });
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(creditAt);

    // So does a later usage reading that shows the owner reset the account with the provider.
    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const announced = inMinutes(240);
    await manager.updateUsageLimitHold(
      agent.id,
      (hold) => hold && { ...hold, resetsAt: announced },
    );
    const readingAt = (fetchedAt: string, usedPct: number) => ({
      providerId: "claude",
      displayName: "Claude",
      status: "available" as const,
      fetchedAt,
      windows: [{ id: "five_hour", label: "Session", usedPct, resetsAt: announced }],
    });
    await manager.recoverFromEarlyResets([readingAt(inMinutes(30), 99)]);
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(announced);
    const seenAt = inMinutes(31);
    await manager.recoverFromEarlyResets([readingAt(seenAt, 0)]);
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(seenAt);

    // A credit that names its limits ends only the stops on those. Another limit still shows its
    // value from before the reset, so its stop waits for a check even when that value has room.
    await manager.updateUsageLimitHold(
      agent.id,
      (hold) => hold && { ...hold, resetsAt: announced },
    );
    const partialAt = inMinutes(32);
    const shown = applyResetMark(readingAt(partialAt, 60), {
      appliedAtMs: Date.parse(partialAt),
      clears: { scope: "windows", windowIds: ["weekly"] },
    });
    const sessionCleared = applyResetMark(readingAt(partialAt, 60), {
      appliedAtMs: Date.parse(partialAt),
      clears: { scope: "windows", windowIds: ["five_hour"] },
    });
    let current = shown;
    let knownResetAt: number | null = null;
    manager.setAccountQuotaGate(
      new AccountQuotaGate({
        readCachedUsage: async () => ({ fetchedAt: partialAt, providers: [current] }),
        knownResetAt: () => knownResetAt,
        readHeldThreads: async () => [],
        resolveProviderType: () => "claude",
      }),
      () => true,
    );
    const recoverPartly = (windowIds: string[]) =>
      manager.recoverQuotaAfterReset("claude", partialAt, { scope: "windows", windowIds });
    expect(await recoverPartly(["weekly"])).toEqual({ waiting: 1, continuing: 0 });
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(announced);
    current = sessionCleared;
    expect(await recoverPartly(["five_hour"])).toEqual({ waiting: 1, continuing: 1 });
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(partialAt);

    // A hold whose early try failed waits for its announced reset, unless a reset is known since.
    await manager.updateUsageLimitHold(
      agent.id,
      (hold) => hold && { ...hold, resetsAt: announced, attempts: 1 },
    );
    const laterAt = inMinutes(33);
    await manager.recoverFromEarlyResets([readingAt(laterAt, 0)]);
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(announced);
    knownResetAt = Date.parse(partialAt);
    await manager.recoverFromEarlyResets([readingAt(laterAt, 0)]);
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.resetsAt).toBe(laterAt);
    await manager.updateUsageLimitHold(agent.id, (hold) => hold && { ...hold, attempts: 0 });
    await manager.setUsageLimitResume(agent.id, "dont_resume");
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.optOut).toBe(true);
    expect(await manager.recoverQuotaAfterReset("claude", creditAt)).toEqual({
      waiting: 1,
      continuing: 0,
    });
    const released = await manager.setUsageLimitResume(agent.id, "resume_now");
    expect(released).toMatchObject({ attempts: 0, releasedAt: expect.any(String) });
    expect(queued).toEqual([
      expect.objectContaining({
        agentId: agent.id,
        text: expect.stringMatching(/^The owner resumed this thread/),
      }),
    ]);
    await vi.waitFor(async () =>
      expect((await storage.get(agent.id))?.config?.usageLimitHold?.releasedAt).toBeTruthy(),
    );

    sessions[0].pushEvent({ type: "turn_completed", provider: "claude" });
    await vi.waitFor(() =>
      expect(manager.getAgent(agent.id)?.config.usageLimitHold).toBeUndefined(),
    );
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resuming a held worker team releases the team pause before queueing the continuation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-usage-limit-team-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class QuotaClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new QuotaClient() },
    registry: storage,
    logger,
  });
  const queued: Array<{ agentId: string; key: string; text: string }> = [];
  manager.setMessageQueueControl(usageLimitQueue(queued));
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        profileLaunch: {
          profile: { id: "team", name: "Team", provider: "codex", maxWorkers: 1 },
          worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    });
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "codex",
      code: "quota_exhausted",
      error: "Quota exhausted",
    });
    await vi.waitFor(() => expect(manager.getAgent(worker.id)?.config.quotaPausedAt).toBeTruthy());
    expect(() => manager.streamAgent(root.id, "too soon")).toThrow("paused");

    const released = await manager.resumeAfterUsageLimit(root.id, {
      manual: false,
      text: "Continue.",
    });
    expect(released).toMatchObject({ attempts: 1, releasedAt: expect.any(String) });
    expect(queued.map((entry) => entry.agentId)).toEqual([root.id]);
    expect(manager.getAgent(root.id)?.config.quotaPausedAt).toBeUndefined();
    expect(manager.getAgent(worker.id)?.config.quotaPausedAt).toBeUndefined();
    expect(() => manager.assertQuotaNotPaused(root.id)).not.toThrow();
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resumeAfterUsageLimit releases the hold and resets error lifecycle before waking existing queued items", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-usage-limit-order-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class OrderClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new OrderClient() },
    registry: storage,
    logger,
  });
  let observedAtQueueWake: { lifecycle?: string; releasedAt?: string } | null = null;
  let pausedDuringQueue = false;
  manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {},
    read: async () => ({ paused: false, items: [] }) as never,
    queueUsageLimitContinuation: async (agentId) => {
      const live = manager.getAgent(agentId);
      observedAtQueueWake = {
        lifecycle: live?.lifecycle,
        releasedAt: live?.config.usageLimitHold?.releasedAt,
      };
      return pausedDuringQueue ? ("paused" as const) : ("existing" as const);
    },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "codex",
      code: "quota_exhausted",
      error: "Quota reached",
      usageLimit: { resetsAt: "2026-10-22T18:00:00.000Z" },
    });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("error"));

    pausedDuringQueue = true;
    expect(
      await manager.resumeAfterUsageLimit(agent.id, { manual: false, text: "Continue." }),
    ).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("error");
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.releasedAt).toBeUndefined();

    pausedDuringQueue = false;
    const released = await manager.resumeAfterUsageLimit(agent.id, {
      manual: false,
      text: "Continue.",
    });
    expect(observedAtQueueWake).toEqual({
      lifecycle: "idle",
      releasedAt: expect.any(String),
    });
    expect(released).toMatchObject({ attempts: 1, releasedAt: observedAtQueueWake?.releasedAt });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("admitQueuedMessageQuota blocks automatic queue dispatch during 0% telemetry and allows explicit sendNow override", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-quota-gate-override-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class GateClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { antigravity: new GateClient() },
    registry: storage,
    logger,
  });
  const woken: string[] = [];
  manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake(id) {
      woken.push(id);
    },
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {},
  });
  let remainingPct = 0;
  const gate = new AccountQuotaGate({
    readCachedUsage: async () => ({
      fetchedAt: new Date().toISOString(),
      providers: [
        {
          providerId: "antigravity",
          providerLabel: "Antigravity",
          status: "available",
          windows: [
            {
              id: "third-party",
              label: "Claude / GPT",
              remainingPct,
              usedPct: 100 - remainingPct,
              resetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
              antigravityModelGroup: "third_party",
            },
          ],
          fetchedAt: new Date().toISOString(),
        } as never,
      ],
    }),
    readHeldThreads: (provider) => manager.readHeldThreadsForProvider(provider),
    resolveProviderType: (provider) => manager.resolveProviderType(provider),
    onQueueWake: (id) => manager.wakeMessageQueue(id),
  });
  manager.setAccountQuotaGate(gate);
  try {
    const agent = await manager.createAgent(
      { provider: "antigravity", model: "claude-opus-4-6", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(false);

    // Send now recovers from an error lifecycle and runs without touching admitQueuedMessageQuota.
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "antigravity",
      code: "quota_exhausted",
      error: "Individual quota reached",
      usageLimit: { unproductive: true },
    });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("error"));
    const sendNowStream = await manager.startQueuedMessageNow(
      agent.id,
      "Override now",
      {
        id: "m-now",
        revision: 0,
        text: "Override now",
        attachments: [],
        createdAt: new Date().toISOString(),
        delivery: {
          status: "dispatching",
          attemptId: "att-1",
          startedAt: new Date().toISOString(),
        },
        sendNow: { expectedTurnId: null },
      },
      () => true,
    );
    expect(sendNowStream).not.toBeNull();
    const drain = (async () => {
      for await (const event of sendNowStream!) void event;
    })();
    await vi.waitFor(() => expect(sessions[0].startPrompts).toContain("Override now"));
    sessions[0].pushEvent({
      type: "turn_completed",
      provider: "antigravity",
      turnId: "active-turn-1",
    });
    await drain;

    // Telemetry recovery rechecks the registered waiting agent and wakes its queue.
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(false);
    remainingPct = 100;
    await gate.recheckWaitingAgents();
    expect(woken).toContain(agent.id);
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(true);

    // An auto-resumable usageLimitHold holds queued messages until released, even when telemetry clears.
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "antigravity",
      code: "quota_exhausted",
      error: "Individual quota reached",
      usageLimit: { unproductive: true },
    });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("error"));
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(false);

    // Turning off auto-resume / opting out recovers the quota-caused error lifecycle once quota recovers.
    await manager.updateUsageLimitHold(agent.id, (hold) =>
      hold ? { ...hold, optOut: true } : undefined,
    );
    gate.clearLiveStop("antigravity", "claude-opus-4-6", { recordCompletion: true });
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(true);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.getAgent(agent.id)?.config.usageLimitHold?.releasedAt).toBeDefined();

    // Non-history turn_completed wakes peer waiting agents immediately.
    woken.length = 0;
    gate.registerWaitingAgent("peer-agent", "antigravity", "claude-sonnet-4-5");
    const directStream = await manager.streamAgent(agent.id, "Direct check");
    const drainDirect = (async () => {
      for await (const event of directStream) void event;
    })();
    await vi.waitFor(() => expect(sessions[0].startPrompts).toContain("Direct check"));
    sessions[0].pushEvent({
      type: "turn_completed",
      provider: "antigravity",
      turnId: "active-turn-2",
    });
    await drainDirect;
    await vi.waitFor(() => expect(woken).toContain("peer-agent"));

    // Stale persisted usageLimitHold must not override a cleared live agent hold while persist catches up.
    await manager.flush();
    const storedRecord = await storage.get(agent.id);
    expect(storedRecord).toBeDefined();
    await storage.upsert({
      ...storedRecord!,
      config: {
        ...storedRecord!.config,
        usageLimitHold: { stoppedAt: new Date().toISOString(), attempts: 0 },
      },
    });
    expect(await manager.admitQueuedMessageQuota(agent.id)).toBe(true);
    expect(
      await manager.resumeAfterUsageLimit(agent.id, { manual: false, text: "Continue." }),
    ).toBeNull();
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a restored Google third-party limit admits Gemini workers and Factory profiles only", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-google-hold-"));
  const provider = "antigravity";
  const gemini = "gemini-4-neon";
  const claude = "claude-opus-5-5";
  const now = Date.parse("2026-11-30T10:00:00Z");
  const resetsAt = "2026-12-07T01:18:24.000Z";
  const client = new SessionRecordingAgentClient(provider);
  const storage = () => new AgentStorage(join(cwd, "agents"), logger);
  const createManager = (registry: AgentStorage) =>
    new AgentManager({
      clients: { [provider]: client },
      registry,
      logger,
      now: () => now,
    });
  const original = createManager(storage());
  const disk = storage();
  const manager = createManager(disk);
  try {
    const stopped = await original.createAgent({ provider, model: claude, cwd }, undefined, {
      workspaceId: undefined,
    });
    const warning =
      "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 159h18m24s.";
    const report = classifyAntigravityQuotaMessage(warning, now);
    if (!report) throw new Error("Expected a usage stop");
    client.sessions[0].pushEvent({
      type: "turn_failed",
      provider,
      code: "quota_exhausted",
      error: warning,
      usageLimit: report,
    });
    await vi.waitFor(() =>
      expect(original.getAgent(stopped.id)?.config.usageLimitHold).toBeDefined(),
    );
    await original.flush();
    const saved = await disk.get(stopped.id);
    const hold = saved?.config?.usageLimitHold;
    if (!saved || !hold) throw new Error("Expected a saved hold");
    expect(hold).toMatchObject({ window: "3p-weekly", resetsAt });
    expect(await manager.isAccountQuotaAllowed(provider, gemini)).toEqual({ allowed: true });
    expect(await manager.usageLimitedUntil(provider)).toBe(resetsAt);
    const gate = new AccountQuotaGate({
      now: () => now,
      readCachedUsage: async () => ({ fetchedAt: hold.stoppedAt, providers: [] }),
      readHeldThreads: (id) => manager.readHeldThreadsForProvider(id),
      resolveProviderType: (id) => manager.resolveProviderType(id),
    });
    expect(await gate.check(provider, gemini)).toEqual({ allowed: true });
    expect(await gate.check(provider, claude)).toMatchObject({ allowed: false, resetsAt });
    const profiles = [gemini, claude].map((model) => ({ id: model, name: model, provider, model }));
    const root = await manager.createAgent(
      {
        provider,
        cwd,
        model: gemini,
        profileLaunch: {
          profile: { id: "team", name: "Team", provider, maxWorkers: 1 },
          worker: profiles[0],
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const launch = (model: string) =>
      manager.createAgent({ provider, model, cwd }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      });
    await expect(launch(claude)).rejects.toThrow(resetsAt);
    await expect(launch(gemini)).resolves.toMatchObject({ provider });
    const settings = MutableDaemonConfigSchema.parse({
      agentProfiles: profiles,
      providers: {},
      mcp: { injectIntoAgents: false },
    });
    const policy = localAccountPolicy(
      {
        settings: () => settings,
        serverId: "host",
        readAuthority: async () => null,
        providerSnapshot: async () => [{ provider, status: "ready", enabled: true }],
        runner: { agentManager: manager },
        factoryAccounts: { profileAccount: () => provider },
      },
      "project",
      null,
      async () => ({ fetchedAt: hold.stoppedAt, providers: [] }),
    );
    const choose = (profileId: string) =>
      policy({
        role: "lead",
        providerType: provider,
        projectId: "project",
        serverId: null,
        profileId,
        builder: null,
        runners: {},
        now: () => new Date(now),
        candidates: [
          { local: provider, placed: provider, definition: null, reason: null, until: NaN },
        ],
      });
    await expect(choose(claude)).resolves.toMatchObject({ parked: { resetsAt } });
    await expect(choose(gemini)).resolves.toMatchObject({
      account: provider,
      expectedQuotaModel: gemini,
    });
    await disk.upsert({
      ...saved,
      config: { ...saved.config, usageLimitHold: { ...hold, window: undefined } },
    });
    await expect(launch(gemini)).rejects.toThrow(resetsAt);
    await expect(choose(gemini)).resolves.toMatchObject({ parked: { resetsAt } });
  } finally {
    await original.flush();
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("quota exhaustion persistently pauses the supervisor and managed workers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-quota-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class QuotaClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new QuotaClient() },
    registry: storage,
    logger,
  });
  const root = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      profileLaunch: {
        profile: { id: "team", name: "Team", provider: "codex", maxWorkers: 1 },
        worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
      },
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
    labels: { [PARENT_AGENT_ID_LABEL]: root.id },
  });
  const idleChild = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
    labels: { [PARENT_AGENT_ID_LABEL]: root.id },
  });
  const childRun = manager.streamAgent(child.id, "work");
  const consumeChild = (async () => {
    for await (const _event of childRun) {
      /* Drain the stream until the quota stop cancels it. */
    }
  })();
  await vi.waitFor(() => expect(sessions[1].startCount).toBe(1));
  expect(manager.listRunningWorkerCounts()).toEqual({ codex: 1 });
  expect(() => manager.streamAgent(idleChild.id, "over capacity")).toThrow("limit");
  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    }),
  ).rejects.toThrow("limit");
  sessions[0].pushEvent({
    type: "turn_failed",
    provider: "codex",
    code: "quota_exhausted",
    error: "Quota exhausted",
  });
  await vi.waitFor(() => expect(manager.getAgent(child.id)?.config.quotaPausedAt).toBeTruthy());
  await vi.waitFor(() => expect(sessions[1].interruptCount).toBe(1));
  await consumeChild;
  expect(manager.listRunningWorkerCounts()).toEqual({});
  expect(manager.getAgent(idleChild.id)?.config.quotaPausedAt).toBeTruthy();
  // The stopped supervisor and the interrupted worker wait to continue; the idle worker does not.
  expect(manager.getAgent(root.id)?.config.usageLimitHold).toMatchObject({ attempts: 0 });
  expect(manager.getAgent(child.id)?.config.usageLimitHold).toMatchObject({ attempts: 0 });
  expect(manager.getAgent(idleChild.id)?.config.usageLimitHold).toBeUndefined();
  expect(() => manager.streamAgent(root.id, "resume")).toThrow("paused");
  expect(() => manager.streamAgent(child.id, "continue")).toThrow("paused");
  await expect(manager.tryRunOutOfBand(root.id, "/compact")).rejects.toThrow("paused");
  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    }),
  ).rejects.toThrow("paused");
  await vi.waitFor(async () =>
    expect((await storage.get(root.id))?.config?.quotaPausedAt).toBeTruthy(),
  );
  const resumed = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const record = await storage.get(root.id);
  expect(record).toBeTruthy();
  if (!record) throw new Error("Missing saved quota pause");
  await ensureAgentLoaded(root.id, { agentManager: resumed, agentStorage: storage, logger });
  expect(() => resumed.streamAgent(root.id, "after restart")).toThrow("paused");
});

test("a usage stop pauses only teammates on the exhausted account", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-quota-accounts-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class QuotaClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  // codex stands for the exhausted account A, pi for an account B with quota left.
  const manager = new AgentManager({
    clients: { codex: new QuotaClient(), pi: new QuotaClient() },
    registry: storage,
    logger,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "pi",
        cwd: workdir,
        profileLaunch: {
          profile: { id: "team", name: "Team", provider: "pi", maxWorkers: 4 },
          worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const options = { workspaceId: undefined, labels: { [PARENT_AGENT_ID_LABEL]: root.id } };
    const failing = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      options,
    );
    const sameAccount = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      options,
    );
    const otherAccount = await manager.createAgent(
      { provider: "pi", cwd: workdir },
      undefined,
      options,
    );
    sessions[1].pushEvent({
      type: "turn_failed",
      provider: "codex",
      code: "quota_exhausted",
      error: "Quota exhausted",
    });
    await vi.waitFor(() =>
      expect(manager.getAgent(sameAccount.id)?.config.quotaPausedAt).toBeTruthy(),
    );
    expect(manager.getAgent(failing.id)?.config.quotaPausedAt).toBeTruthy();
    expect(manager.getAgent(root.id)?.config.quotaPausedAt).toBeUndefined();
    expect(manager.getAgent(otherAccount.id)?.config.quotaPausedAt).toBeUndefined();
    expect(() => manager.assertQuotaNotPaused(otherAccount.id)).not.toThrow();
    expect(() => manager.assertNoQuotaLatch(sameAccount.id)).toThrow("Quota exhausted");
    // The supervisor keeps its quota but cannot start a worker on the exhausted account.
    await expect(
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, options),
    ).rejects.toThrow("Quota exhausted on this account");

    // A latch the old team-wide rule left on account B clears at daemon start. A stays latched
    // while its hold is unreleased, even with no reset time more than an hour after the stop.
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await manager.updateUsageLimitHold(failing.id, (hold) =>
      hold ? { ...hold, stoppedAt: longAgo } : undefined,
    );
    const stale = await storage.get(otherAccount.id);
    if (!stale) throw new Error("Missing worker record");
    await storage.upsert({
      ...stale,
      config: { ...stale.config, quotaPausedAt: new Date().toISOString() },
    });
    await manager.releaseStaleQuotaPauses();
    expect((await storage.get(otherAccount.id))?.config?.quotaPausedAt).toBeUndefined();
    expect((await storage.get(sameAccount.id))?.config?.quotaPausedAt).toBeTruthy();
    // Don't resume never releases the hold, so its passed reset unlatches its teammates.
    await manager.updateUsageLimitHold(failing.id, (hold) =>
      hold ? { ...hold, optOut: true, resetsAt: longAgo } : undefined,
    );
    await manager.releaseStaleQuotaPauses();
    expect((await storage.get(sameAccount.id))?.config?.quotaPausedAt).toBeUndefined();
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reserves worker capacity during startup and preserves a quota pause that arrives while starting", async () => {
  // The latch holds only the exhausted account, so the starting worker shares the root's.
  class HeldWorkerClient extends SessionRecordingAgentClient {
    readonly workerStarted = deferred<void>();
    readonly workerAllowed = deferred<void>();
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      if (this.sessions.length > 0) {
        this.workerStarted.resolve();
        await this.workerAllowed.promise;
      }
      return super.createSession(config);
    }
  }
  const client = new HeldWorkerClient();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const root = await manager.createAgent(
    {
      provider: "codex",
      cwd: process.cwd(),
      profileLaunch: {
        profile: { id: "team", name: "Team", provider: "codex", maxWorkers: 1 },
        worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
      },
    },
    undefined,
    { workspaceId: undefined },
  );
  const options = { workspaceId: undefined, labels: { [PARENT_AGENT_ID_LABEL]: root.id } };
  const starting = manager.createAgent(
    { provider: "codex", cwd: process.cwd() },
    undefined,
    options,
  );
  await client.workerStarted.promise;
  await expect(
    manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, options),
  ).rejects.toThrow("limit");
  client.sessions[0].pushEvent({
    type: "turn_failed",
    provider: "codex",
    code: "quota_exhausted",
    error: "Quota exhausted",
  });
  await vi.waitFor(() => expect(manager.getAgent(root.id)?.config.quotaPausedAt).toBeTruthy());
  client.workerAllowed.resolve();
  const child = await starting;
  expect(child.config.quotaPausedAt).toBeTruthy();
  expect(() => manager.streamAgent(child.id, "continue")).toThrow("paused");
  await manager.closeAgent(child.id);
  await manager.closeAgent(root.id);
});

test.each(["catalog", "availability", "launch context", "restart drain"] as const)(
  "does not start a provider session when shutdown interrupts %s setup",
  async (phase) => {
    const setupStarted = deferred<void>();
    const setupAllowed = deferred<void>();
    const agentId = "00000000-0000-4000-8000-000000000097";
    async function holdSetup() {
      setupStarted.resolve();
      await setupAllowed.promise;
    }
    class HeldSetupClient extends TestAgentClient {
      override async fetchCatalog() {
        if (phase === "catalog") await holdSetup();
        return super.fetchCatalog();
      }
      override async isAvailable() {
        if (phase === "availability") await holdSetup();
        return true;
      }
    }
    const client = new HeldSetupClient();
    const attachedAgents = new Set<string>();
    const holdContext = phase === "launch context" || phase === "restart drain";
    const manager = new AgentManager({
      clients: { codex: client },
      logger,
      idFactory: () => agentId,
      pluginAgentTools: {
        isToolPluginAvailable: () => true,
        detachTools: (id) => {
          attachedAgents.delete(id);
        },
        callTool: async () => ({ content: [] }),
      },
      pluginLifecycle: {
        emit() {},
        async before(name, request) {
          if (name === "agent.open.before" && "tools" in request) {
            attachedAgents.add(request.agentId);
            request.tools = [
              {
                name: "inspect",
                description: "Inspect the fixture",
                inputSchema: {},
                pluginId: "fixture",
                pluginInstanceId: "fixture-instance",
              },
            ];
            if (holdContext) await holdSetup();
          }
          return request;
        },
      },
    });
    const creation = manager
      .createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {})
      .catch((error: unknown) => error);
    await setupStarted.promise;
    if (phase === "restart drain") manager.beginRestartDrain(randomUUID());
    else manager.prepareForShutdown();
    const flushing = manager.flushForShutdown();
    setupAllowed.resolve();

    const rejection = await creation;
    if (phase === "restart drain") {
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection).toHaveProperty("message", expect.stringContaining("New work is held"));
    } else expect(rejection).toBeInstanceOf(AgentManagerShuttingDownError);
    await flushing;
    expect(client.createdConfigs).toEqual([]);
    expect(manager.listAgents()).toEqual([]);
    expect(manager.getPaseoToolPolicy(agentId)).toBeUndefined();
    expect(manager.getPluginTools(agentId)).toEqual([]);
    expect(attachedAgents.has(agentId)).toBe(false);
  },
);

test("does not register a session that finishes starting after shutdown begins", async () => {
  const client = new HeldAgentCreationClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000100",
  });

  const creation = manager.createAgent(
    {
      provider: "codex",
      cwd: process.cwd(),
    },
    undefined,
    { workspaceId: undefined },
  );
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  client.finishCreating();

  await expect(creation).rejects.toThrow("Agent manager is shutting down");
  expect({ agents: manager.listAgents(), sessionClosed: client.createdSessionClosed }).toEqual({
    agents: [],
    sessionClosed: true,
  });
});

test("flush waits for rejected session cleanup that starts after shutdown", async () => {
  const client = new HeldAgentCreationAndCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000098",
  });

  const creation = manager
    .createAgent(
      {
        provider: "codex",
        cwd: process.cwd(),
      },
      undefined,
      { workspaceId: undefined },
    )
    .catch((error: unknown) => error);
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  let flushResolved = false;
  const flushing = manager.flushForShutdown().then(() => {
    flushResolved = true;
    return undefined;
  });
  client.finishCreating();
  await client.waitForCloseToStart();

  try {
    expect(flushResolved).toBe(false);
  } finally {
    client.finishClosing();
  }

  expect(await creation).toBeInstanceOf(AgentManagerShuttingDownError);
  await flushing;
  expect(manager.listAgents()).toEqual([]);
});

test("does not persist an initializing session after shutdown closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-register-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldRuntimeInfoClient();
  const agentId = "00000000-0000-4000-8000-000000000099";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    const creation = manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await client.waitForRuntimeInfo();

    manager.prepareForShutdown();
    const closing = manager.closeAgent(agentId);
    client.finishRuntimeInfo();

    await expect(creation).rejects.toBeInstanceOf(AgentManagerShuttingDownError);
    await closing;
    await storage.flush();
    expect({ agents: manager.listAgents(), record: await storage.get(agentId) }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload leaves a closed durable snapshot when shutdown starts during the swap", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-reload-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000097";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();

    manager.prepareForShutdown();
    const closing = Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    client.finishClosing();

    await closing;
    expect(await reload).toBeInstanceOf(AgentManagerShuttingDownError);
    await manager.flush();
    await storage.flush();
    expect({
      agents: manager.listAgents(),
      record: await storage.get(agentId),
      replacementSessionClosed: client.replacementSessionClosed,
    }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload does not create a replacement when the closed snapshot cannot be persisted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-persist-failure-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000096";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await storage.flush();
    rmSync(storagePath, { recursive: true, force: true });
    writeFileSync(storagePath, "blocks the storage directory");

    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();
    client.finishClosing();

    expect(await reload).toBeInstanceOf(Error);
    await manager.flushForShutdown();
    expect({
      agents: manager.listAgents(),
      originalSessionClosed: client.originalSessionClosed,
      replacementSessionClosed: client.replacementSessionClosed,
    }).toEqual({
      agents: [],
      originalSessionClosed: true,
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flushForShutdown().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig injects the provider default model while leaving mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000101",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig leaves Claude mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-claude-default-test-"));
  const manager = new AgentManager({
    clients: { claude: new TestAgentClient("claude") },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig does not ask the provider to synthesize an omitted mode", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mode-default-test-"));
  class CapabilityAwareClient extends TestAgentClient {
    resolveDefaultModeCalls = 0;

    override async resolveDefaultModeId(input: ResolveAgentDefaultModeInput): Promise<string> {
      this.resolveDefaultModeCalls += 1;
      return input.env?.CLAUDE_CODE_USE_BEDROCK === "1" ? "default" : "auto";
    }
  }
  const client = new CapabilityAwareClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
    env: { CLAUDE_CODE_USE_BEDROCK: "1" },
  });

  expect(snapshot.config.modeId).toBeUndefined();
  expect(client.resolveDefaultModeCalls).toBe(0);
});

test("createAgent forwards request env into the spawned provider process", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-env-test-"));
  const client = new EnvProbeAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    logger,
    idFactory: () => "00000000-0000-4000-8000-00000000e001",
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      {
        env: {
          CHUNK14_PROBE: "expected",
        },
        workspaceId: undefined,
      },
    );

    await expect(client.probe).resolves.toEqual({
      probe: "expected",
      agentId: "00000000-0000-4000-8000-00000000e001",
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig strips legacy 'default' model id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000102",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "default",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
});

test("listDraftCommands returns no commands without guessing a missing model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftCommands({ provider: "codex", cwd: workdir })).resolves.toEqual([]);

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftCommands uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftCommand: AgentSlashCommand = {
    name: "review",
    description: "Review changes",
    argumentHint: "",
    kind: "command",
  };
  class DraftCommandSession extends TestAgentSession {
    override async listCommands(): Promise<AgentSlashCommand[]> {
      return [draftCommand];
    }
  }
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly commandConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      this.commandConfigs.push(config);
      return new DraftCommandSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const commands = await manager.listDraftCommands({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(commands).toEqual([draftCommand]);
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(1);
  expect(client.commandConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("listDraftCommands gets OpenCode commands from the registry client without creating a session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-draft-"));
  const requests: string[] = [];
  const responses = new Map<string, unknown>([
    ["/api/info", { version: "2.0.10", pid: 1, urls: [], paths: { tmp: workdir } }],
    ["/api/plugin", { data: [{ id: "fixture", state: { status: "active" } }] }],
    ["/api/command", { data: [{ name: "review", description: "Review changes" }] }],
    ["/api/skill", { data: [] }],
  ]);
  const server = createHttpServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(`${request.method} ${path}`);
    const payload = request.method === "GET" ? responses.get(path) : undefined;
    response.writeHead(payload === undefined ? 404 : 200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(payload ?? {}));
  });
  onTestFinished(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    rmSync(workdir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing OpenCode fixture port");
  const client = buildProviderRegistry(logger, {
    runtimeSettings: {
      opencode: {
        env: {
          PASEO_OPENCODE_SERVER_URL: `http://127.0.0.1:${address.port}`,
          PASEO_OPENCODE_SERVER_PASSWORD: "",
        },
      },
    },
  }).opencode.createClient(logger);
  onTestFinished(() => client.shutdown?.());
  const manager = new AgentManager({
    clients: { opencode: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });

  const commands = await manager
    .listDraftCommands({ provider: "opencode", cwd: workdir, model: "fixture/model" })
    .catch((error: unknown) => error);
  expect(requests.toSorted()).toEqual([
    "GET /api/command",
    "GET /api/info",
    "GET /api/plugin",
    "GET /api/skill",
  ]);
  expect(commands).toContainEqual({
    name: "review",
    description: "Review changes",
    argumentHint: "",
    kind: "command",
  });
});

test("listDraftSkillCatalog reads skills and built-in skills from one draft session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-skills-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class DraftSkillSession extends TestAgentSession {
    closed = false;
    override async listCommands(): Promise<AgentSlashCommand[]> {
      return [
        { name: "simplify", description: "", argumentHint: "", kind: "skill" },
        { name: "clear", description: "", argumentHint: "", kind: "command" },
      ];
    }
    async listBuiltinSkills(): Promise<string[]> {
      if (this.closed) throw new Error("read after close");
      return ["simplify"];
    }
    override async close(): Promise<void> {
      this.closed = true;
      await super.close();
    }
  }
  class DraftSkillClient extends TestAgentClient {
    createSessionCalls = 0;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return new DraftSkillSession(config);
    }
  }
  const client = new DraftSkillClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  const catalog = await manager.listDraftSkillCatalog({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(catalog).toEqual({ skills: ["simplify"], builtinSkills: ["simplify"] });
  expect(client.createSessionCalls).toBe(1);
  // Plain command listing never pays for the built-in skill read.
  await manager.listDraftCommands({ provider: "codex", cwd: workdir, model: "gpt-5.4" });
  expect(client.createSessionCalls).toBe(2);
});

test("listDraftFeatures does not start a fallback session without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftFeatures({ provider: "codex", cwd: workdir })).resolves.toEqual([]);

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftFeatures uses client feature listing without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftFeature = createFeature({ id: "auto_accept", label: "Auto Accept", value: false });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
      this.featureConfigs.push(config);
      return [draftFeature];
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftFeatures({ provider: "codex", cwd: workdir })).resolves.toEqual([
    draftFeature,
  ]);

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(1);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
    },
  ]);
});

test("listDraftFeatures uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftFeature = createFeature({ id: "fast_mode", label: "Fast mode", value: false });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
      this.featureConfigs.push(config);
      return [draftFeature];
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const features = await manager.listDraftFeatures({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(features).toEqual([draftFeature]);
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("createAgent injects daemon append system prompt at runtime only", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    appendSystemPrompt: "  Daemon instructions.  ",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );
  const record = await storage.get(snapshot.id);

  expect(client.createdConfigs[0]?.systemPrompt).toBe("Agent instructions.");
  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe(
    `${AGENT_LAUNCH_GUIDANCE}\n\nDaemon instructions.`,
  );
  expect(snapshot.config).not.toHaveProperty("daemonAppendSystemPrompt");
  expect(record?.config?.systemPrompt).toBe("Agent instructions.");
  expect(record?.config).not.toHaveProperty("daemonAppendSystemPrompt");
});

test("launch prompt names the owner's effective time zone and follows later changes", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  let next = 0;
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    ownerTimeZone: "America/Los_Angeles",
    idFactory: () => `00000000-0000-4000-8000-00000000011${next++}`,
  });

  await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toMatch(
    /Owner's local time zone: America\/Los_Angeles \(P[SD]T\)\. Give owner-facing times in it\./,
  );

  manager.setOwnerTimeZone(null);
  await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(client.createdConfigs[1]?.daemonAppendSystemPrompt).not.toContain("time zone");
});

test("a Lab installation tells its threads to use the quick checks, except internal sessions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "lab-launch-guidance-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(cwd, "agents"), logger),
    logger,
    installationType: "lab",
  });

  await manager.createAgent({ provider: "codex", cwd }, undefined, { workspaceId: undefined });
  expect(client.createdConfigs.at(-1)?.daemonAppendSystemPrompt).toContain(
    "Runtime mode: Vorteo Lab",
  );

  await manager.createAgent({ provider: "codex", cwd, internal: true }, undefined, {
    workspaceId: undefined,
  });
  expect(client.createdConfigs.at(-1)?.daemonAppendSystemPrompt).toBeUndefined();
});

test("daemon append system prompt is injected into Pi configs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      pi: client as unknown as AgentClient,
    },
    providerDefinitions: {
      pi: { enabled: true },
    },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon instructions.",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "pi",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe(
    `${AGENT_LAUNCH_GUIDANCE}\n\nDaemon instructions.`,
  );
});

test("setAgentMode persists the selected mode across session reload", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ModeAwareSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private currentMode: string | null;

    constructor(private readonly config: AgentSessionConfig) {
      this.currentMode = config.modeId ?? null;
    }

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      return { turnId: "turn-1" };
    }

    subscribe(): () => void {
      return () => {};
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: this.config.model ?? null,
        modeId: this.currentMode,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return this.currentMode;
    }

    async setMode(modeId: string): Promise<void> {
      this.currentMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class ModeAwareClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ModeAwareSession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ModeAwareSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
        modeId: config?.modeId,
        model: config?.model,
      });
    }

    async fetchCatalog() {
      return {
        models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        modes: [],
      };
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ModeAwareClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000301",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "auto",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentMode(snapshot.id, "full-access");

  const beforeReload = manager.getAgent(snapshot.id);
  expect(beforeReload?.config.modeId).toBe("full-access");
  expect(beforeReload?.currentModeId).toBe("full-access");

  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("full-access");
  expect(reloaded.currentModeId).toBe("full-access");
});

test("a thread another program writes continues in a native copy, forked once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-copy-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let beforeClose: (() => Promise<void>) | undefined;
  let editDuringFork: (() => Promise<void>) | undefined;
  class HeldElsewhereClient extends TestAgentClient {
    readonly forked: string[] = [];
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      session.describePersistence = () => ({ provider: "codex", sessionId: "held-thread" });
      const close = session.close.bind(session);
      session.close = async () => {
        await beforeClose?.();
        await close();
      };
      return session;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (handle.sessionId === "held-thread") {
        throw new NativeSessionBusyError({
          provider: "codex",
          sessionId: handle.sessionId,
          holder: { kind: "chatgpt_desktop" },
          canContinueInCopy: true,
        });
      }
      const session = new TestAgentSession({ provider: "codex", cwd: config?.cwd ?? workdir });
      session.describePersistence = () => ({ provider: "codex", sessionId: handle.sessionId });
      return session;
    }
    readonly forkEnvs: Array<Record<string, string> | undefined> = [];
    async forkNativeSession(
      handle: AgentPersistenceHandle,
      options: { cwd: string; env?: Record<string, string> },
    ): Promise<AgentPersistenceHandle> {
      this.forked.push(handle.sessionId);
      this.forkEnvs.push(options.env);
      // A fork takes seconds; the owner may rename the thread meanwhile.
      await editDuringFork?.();
      return { provider: "codex", sessionId: "copy-thread", nativeHandle: "copy-thread" };
    }
  }
  const client = new HeldElsewhereClient();
  const manager = new AgentManager({
    clients: { codex: client },
    // The account's configured home outranks a thread's saved launch environment, as on resume.
    providerDefinitions: {
      codex: { enabled: true, configuredEnv: { CODEX_HOME: "/selected-account" } },
    },
    registry: storage,
    logger,
  });
  const deps = { agentManager: manager, agentStorage: storage, logger };
  try {
    // A loaded, idle thread whose Codex process lost the thread (it restarted while another
    // program opened it): its runtime is closed under the same lock, then it is copied.
    const loadedIdle = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const closeEntered = deferred<void>();
    const releaseClose = deferred<void>();
    beforeClose = () => {
      closeEntered.resolve();
      return releaseClose.promise;
    };
    const copyWhileIdle = manager.continueInNativeCopy(loadedIdle.id, {
      expectedSessionId: "held-thread",
    });
    await closeEntered.promise;
    try {
      expect(() => manager.streamAgent(loadedIdle.id, "send during close")).toThrow(
        "closing its idle session",
      );
    } finally {
      releaseClose.resolve();
      beforeClose = undefined;
      await copyWhileIdle;
    }
    expect(manager.getAgent(loadedIdle.id)).toBeNull();
    expect((await storage.get(loadedIdle.id))?.persistence?.sessionId).toBe("copy-thread");
    expect(client.forked).toEqual(["held-thread"]);
    client.forked.length = 0;
    client.forkEnvs.length = 0;

    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(created.id);
    await storage.flush();

    // A Factory thread stays on its governed native thread: refused, nothing copied.
    const factory = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(factory.id);
    await storage.flush();
    const factoryRecord = (await storage.get(factory.id))!;
    await storage.upsert({
      ...factoryRecord,
      config: { ...factoryRecord.config, factoryCodexBoundary: "no-tool-effects" },
    });
    await expect(
      manager.continueInNativeCopy(factory.id, { expectedSessionId: "held-thread" }),
    ).rejects.toThrow();
    expect(client.forked).toEqual([]);

    const createdRecord = (await storage.get(created.id))!;
    await storage.upsert({ ...createdRecord, launchEnv: { CODEX_HOME: "/stale-home" } });
    await expect(ensureAgentLoaded(created.id, deps)).rejects.toBeInstanceOf(
      NativeSessionBusyError,
    );
    editDuringFork = async () => {
      const current = (await storage.get(created.id))!;
      await storage.upsert({ ...current, title: "Renamed during the copy" });
    };
    await manager.continueInNativeCopy(created.id, { expectedSessionId: "held-thread" });
    editDuringFork = undefined;
    // A second press for the same refusal finds the thread already moved and forks nothing.
    await manager.continueInNativeCopy(created.id, { expectedSessionId: "held-thread" });
    expect(client.forked).toEqual(["held-thread"]);
    // The copy is made in the Codex home the resume will read.
    expect(client.forkEnvs[0]?.CODEX_HOME).toBe("/selected-account");
    // Only the saved session changed; the rename made during the fork is kept, and the copy
    // remembers the conversation it came from.
    expect(await storage.get(created.id)).toMatchObject({
      title: "Renamed during the copy",
      persistence: { sessionId: "copy-thread", metadata: { forkedFrom: "held-thread" } },
    });

    await expect(
      manager.continueInNativeCopy(created.id, { expectedSessionId: "another-thread" }),
    ).rejects.toThrow("This thread now uses another conversation");
    expect(client.forked).toEqual(["held-thread"]);

    // A send that read the old pointer before the copy resumes the copy, not the original.
    const loaded = await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "held-thread", nativeHandle: "held-thread" },
      { cwd: workdir },
      created.id,
    );
    expect(loaded.id).toBe(created.id);
    expect(loaded.persistence?.sessionId).toBe("copy-thread");
    await manager.runAgent(created.id, "sent on the copy");
    await storage.flush();
    // A provider refresh during a completed turn does not return the daemon's copy lineage.
    await storage.upsert({ ...createdRecord, title: "Renamed during the copy" });
    await storage.flush();
    const reopened = new AgentStorage(join(workdir, "agents"), logger);
    expect(await reopened.get(created.id)).toMatchObject({
      title: "Renamed during the copy",
      persistence: {
        provider: "codex",
        sessionId: "copy-thread",
        metadata: { forkedFrom: "held-thread" },
      },
    });
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a busy refusal raised as a loaded thread starts its turn keeps its type", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-busy-start-"));
  class HeldAtStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      // A loaded thread whose Codex process restarted finds the thread held on reconnect, after
      // the time a reconnect takes; the caller is already waiting for the turn to start.
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new NativeSessionBusyError({
        provider: "codex",
        sessionId: "held-thread",
        holder: null,
        canContinueInCopy: true,
      });
    }
  }
  class HeldAtStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HeldAtStartSession(config);
    }
  }
  const manager = new AgentManager({ clients: { codex: new HeldAtStartClient() }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    // As the send handler does: wait for the turn once the run has been dispatched.
    await expect(startAgentRun(manager, agent.id, "continue", logger)).resolves.toEqual({
      disposition: "turn_started",
    });
    const startError = await manager.waitForAgentRunStart(agent.id).then(
      () => null,
      (error: unknown) => error,
    );
    expect(findNativeSessionBusyError(startError)).not.toBeNull();
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload releases the original writer before resuming the same session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-writer-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ExclusiveWriterClient extends TestAgentClient {
    current: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.current = new CloseRecordingTestAgentSession(config);
      return this.current;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.current && !this.current.closed) {
        throw new Error("thread already has an active writer");
      }
      this.current = new CloseRecordingTestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
      this.current.describePersistence = () => ({ provider: "codex", sessionId: handle.sessionId });
      return this.current;
    }
  }
  const client = new ExclusiveWriterClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    for (let i = 0; i < 3; i++) {
      const reloaded = await manager.reloadAgentSession(created.id, undefined, {
        rehydrateFromDisk: true,
      });
      expect(reloaded.id).toBe(created.id);
      expect(reloaded.persistence?.sessionId).toBe(created.persistence?.sessionId);
    }
    await manager.closeAgent(created.id);
  } finally {
    await client.current?.close();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("opening during reload waits for the replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-open-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    let opened = false;
    const opening = ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    }).then((agent) => {
      opened = true;
      return agent;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(opened).toBe(false);
    client.finishClosing();
    const replacement = await reloading;
    expect((await opening).session).toBe(replacement.session);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("closing during reload leaves the replacement closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    const closing = manager.closeAgent(created.id);
    client.finishClosing();
    await Promise.all([reloading, closing]);
    expect(manager.getAgent(created.id)).toBeNull();
    expect(client.replacementSessionClosed).toBe(true);
    expect(await storage.get(created.id)).toMatchObject({ lastStatus: "closed" });
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retrying a timed-out reload waits for the original close to finish", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-late-close-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    expect(manager.getAgent(created.id)?.lifecycle).toBe("error");
    const retry = manager.reloadAgentSession(created.id);
    client.finishClosing();
    expect((await retry).id).toBe(created.id);
    expect(client.originalSessionClosed).toBe(true);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a timed-out reload releases the thread once its close finishes", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-late-release-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    client.finishClosing();
    await vi.waitFor(() => expect(manager.getAgent(created.id)).toBeNull());
    const reopened = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(reopened.id).toBe(created.id);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed reload retains the closed agent for a later resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-recovery-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class FailingResumeClient extends TestAgentClient {
    fail = true;
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.fail) throw new Error("resume unavailable");
      return super.resumeSession(handle, config);
    }
  }
  const client = new FailingResumeClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Keep me" },
      undefined,
      { workspaceId: undefined },
    );
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("resume unavailable");
    expect(manager.getAgent(created.id)).toBeNull();
    expect(await storage.get(created.id)).toMatchObject({
      lastStatus: "closed",
      title: "Keep me",
      persistence: created.persistence,
    });
    client.fail = false;
    const recovered = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(recovered.id).toBe(created.id);
    expect((await storage.get(created.id))?.title).toBe("Keep me");
    await manager.closeAgent(created.id);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["hang", "reject"])(
  "reload does not resume when the previous session close fails: %s",
  async (failure) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-timeout-"));
    const storagePath = join(workdir, "agents");
    const storage = new AgentStorage(storagePath, logger);

    class HangingCloseSession extends TestAgentSession {
      closeCalled = false;

      override async close(): Promise<void> {
        this.closeCalled = true;
        if (failure === "reject") throw new Error("close rejected");
        await new Promise(() => {});
      }
    }

    class HangingCloseClient extends TestAgentClient {
      readonly firstSession = new HangingCloseSession({
        provider: "codex",
        cwd: workdir,
      });
      resumeSessionCalls = 0;

      override async createSession(): Promise<AgentSession> {
        return this.firstSession;
      }

      override async resumeSession(
        _handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        this.resumeSessionCalls += 1;
        return new TestAgentSession({
          provider: "codex",
          cwd: config?.cwd ?? workdir,
        });
      }
    }

    const client = new HangingCloseClient();
    const manager = new AgentManager({
      clients: {
        codex: client,
      },
      registry: storage,
      logger,
      rescueTimeouts: { reloadSessionCloseMs: 10 },
      idFactory: () => "00000000-0000-4000-8000-000000000302",
    });

    try {
      const snapshot = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
        },
        undefined,
        { workspaceId: undefined },
      );

      for (let i = 0; i < 2; i++) {
        await expect(manager.reloadAgentSession(snapshot.id)).rejects.toThrow(
          failure === "hang" ? "Timed out closing previous session" : "close rejected",
        );
      }
      expect(client.firstSession.closeCalled).toBe(true);
      expect(client.resumeSessionCalls).toBe(0);
      expect(providerSessionOf(manager, snapshot.id)).toBe(client.firstSession);
    } finally {
      await manager.flush();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("manual stop interrupts the provider without changing the queue", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "queue-pause-write-failure",
    agentId: "00000000-0000-4000-8000-000000000399",
    turnId: "queue-stop-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "queue-stop-turn",
      });
    },
  });
  fixture.manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {
      throw new Error("Queue pause could not be persisted: disk full");
    },
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    suppressHistoryRestoration: async () => {},
    recordProviderMessageId: async () => {},
  });
  try {
    await fixture.startForegroundRun();
    await expect(
      fixture.manager.cancelAgentRun(fixture.agentId, { reason: "manual" }),
    ).resolves.toMatchObject({ status: "settled" });
    expect(fixture.session.interruptCalled).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("idle");
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun preserves running state when the provider interrupt hangs", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-timeout",
    agentId: "00000000-0000-4000-8000-000000000303",
    turnId: "hanging-interrupt-turn",
    interrupt: async () => await new Promise(() => {}),
  });

  try {
    const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
    fixture.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "hanging-interrupt-turn",
    });
    await running;

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.session.interruptCalled).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("running");
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun preserves the active turn when the provider rejects the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-rejected",
    agentId: "00000000-0000-4000-8000-000000000304",
    turnId: "provider-still-active-turn",
    interrupt: async () => {
      throw new Error("A foreground turn is already active");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: "provider-still-active-turn",
    });

    fixture.session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "provider-still-active-turn",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the foreground turn finishes before the provider rejects the interrupt", async () => {
  let fixture!: ControlledInterruptFixture;
  fixture = await createControlledInterruptFixture({
    name: "interrupt-after-completion",
    agentId: "00000000-0000-4000-8000-000000000305",
    turnId: "naturally-completed-turn",
    interrupt: async (session) => {
      const settled = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "naturally-completed-turn",
      });
      await settled;
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the provider queues completion before rejecting the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-queued-completion",
    agentId: "00000000-0000-4000-8000-000000000306",
    turnId: "queued-completion-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "queued-completion-turn",
      });
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test("listProviderAvailability uses registered client keys, including custom providers", async () => {
  const customClient: AgentClient = {
    provider: "zai",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
  };

  const manager = new AgentManager({
    clients: {
      zai: customClient,
    },
    logger,
  });

  await expect(manager.listProviderAvailability()).resolves.toEqual([
    {
      provider: "zai",
      available: true,
      error: null,
    },
  ]);
});

test("createAgent passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig).toEqual({
    daemonAppendSystemPrompt: AGENT_LAUNCH_GUIDANCE,
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });
  expect(client.lastLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test.each([
  { provider: "codex", hasHandle: true },
  { provider: "opencode", hasHandle: true },
  { provider: "codex", hasHandle: false },
  { provider: "opencode", hasHandle: false },
])(
  "$provider preserves explicit launch env across reloads and storage-backed resumes (handle: $hasHandle)",
  async ({ provider, hasHandle }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-launch-env-"));
    const storagePath = join(workdir, "agents");
    class LaunchEnvClient extends TestAgentClient {
      lastLaunchContext: AgentLaunchContext | undefined;

      override async createSession(
        config: AgentSessionConfig,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.createSession(config);
        session.describePersistence = () => ({ provider, sessionId: session.id });
        return session;
      }

      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.resumeSession(handle, config, context);
        session.describePersistence = () => ({ provider, sessionId: handle.sessionId });
        return session;
      }
    }

    const client = new LaunchEnvClient(provider);
    let storage = new AgentStorage(storagePath, logger);
    let manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
    const env = { XDG_DATA_HOME: join(workdir, "agent-data"), CUSTOM_EMPTY: "" };
    const expectedEnv = { ...env };
    const agent = await manager.createAgent({ provider, cwd: workdir }, undefined, {
      workspaceId: undefined,
      env,
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    env.XDG_DATA_HOME = "caller-mutated";

    await manager.closeAgent(agent.id);
    await manager.flush();

    if (!hasHandle) {
      const record = await storage.get(agent.id);
      if (!record) throw new Error("Created agent was not persisted");
      await storage.upsert({ ...record, persistence: null });
    }

    // Fresh storage and manager instances must read the environment from disk.
    for (let restart = 0; restart < 2; restart += 1) {
      storage = new AgentStorage(storagePath, logger);
      manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
      const resumed = await ensureAgentLoaded(agent.id, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      });
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      await manager.reloadAgentSession(agent.id);
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      expect(toAgentPayload(resumed)).not.toHaveProperty("launchEnv");
      expect(toAgentPayload(resumed).persistence?.metadata).not.toHaveProperty("launchEnv");
      await manager.closeAgent(agent.id);
      await manager.flush();
    }
  },
);

test("createAgent passes persistSession to provider create options", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastCreateOptions: AgentCreateSessionOptions | undefined;

    override async createSession(
      config: AgentSessionConfig,
      _launchContext?: AgentLaunchContext,
      options?: AgentCreateSessionOptions,
    ): Promise<AgentSession> {
      this.lastCreateOptions = options;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { persistSession: false, workspaceId: undefined },
  );

  expect(client.lastCreateOptions).toEqual({ persistSession: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("createAgent persists workspaceId on the stored record and emits it in the snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000000a1",
  });

  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: "wks_owner" },
    );

    expect(agent.workspaceId).toBe("wks_owner");
    expect(toAgentPayload(agent).workspaceId).toBe("wks_owner");

    const record = await storage.get(agent.id);
    expect(record?.workspaceId).toBe("wks_owner");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent injects paseo MCP server only into provider launch config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${snapshot.id}`,
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("a tool-less agent launches without tools, only on Claude or Codex, and stays tool-less after reload", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));

  class ClaudeAccountSession extends McpCapableTestAgentSession {
    override describePersistence() {
      return { provider: "claude-account-test", sessionId: this.id };
    }
  }
  class ToolCaptureClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    readonly launches: Array<{
      config: Partial<AgentSessionConfig>;
      context?: AgentLaunchContext;
    }> = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.launches.push({ config, context: launchContext });
      return new ClaudeAccountSession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.launches.push({ config: config ?? {}, context: launchContext });
      return new ClaudeAccountSession({ provider: this.provider, cwd: config?.cwd ?? workdir });
    }
  }
  function createManager(client: ToolCaptureClient, storage: AgentStorage): AgentManager {
    return new AgentManager({
      clients: { "claude-account-test": client, codex: new TestAgentClient() },
      // The account resolves to the Claude family only through the registry's extends chain.
      providerDefinitions: {
        claude: { enabled: true, derivedFromProviderId: null },
        "claude-account-test": { enabled: true, derivedFromProviderId: "claude" },
        codex: { enabled: true, derivedFromProviderId: null },
      },
      registry: storage,
      logger,
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      paseoToolCatalogFactory: () => {
        throw new Error("A tool-less launch must not build the Vorteo tool catalog");
      },
      idFactory: () => "00000000-0000-4000-8000-0000000001a1",
    });
  }
  function expectNoTools(launch: ToolCaptureClient["launches"][number] | undefined): void {
    expect(launch?.config.toolAccess).toBe("none");
    expect(launch?.config.mcpServers).toBeUndefined();
    expect(launch?.context?.paseoTools).toBeUndefined();
    expect(launch?.context?.mcpServers).toBeUndefined();
  }

  const client = new ToolCaptureClient("claude-account-test");
  const storage = new AgentStorage(storagePath, logger);
  const manager = createManager(client, storage);
  await expect(
    manager.createAgent({ provider: "opencode", cwd: workdir, toolAccess: "none" }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("only run on a Claude or Codex account");

  const agent = await manager.createAgent(
    {
      provider: "claude-account-test",
      cwd: workdir,
      toolAccess: "none",
      mcpServers: { custom: { type: "stdio", command: "custom-mcp" } },
    },
    undefined,
    { workspaceId: undefined },
  );
  expectNoTools(client.launches[0]);
  expect(toAgentPayload(agent).toolAccess).toBe("none");
  await expect(manager.getToolAccess(agent.id)).resolves.toBe("none");
  await manager.flush();
  await manager.closeAgent(agent.id);

  const reloadedClient = new ToolCaptureClient("claude-account-test");
  const reloadedStorage = new AgentStorage(storagePath, logger);
  const reloaded = createManager(reloadedClient, reloadedStorage);
  expect((await reloadedStorage.get(agent.id))?.config?.toolAccess).toBe("none");
  await expect(reloaded.getToolAccess(agent.id)).resolves.toBe("none");
  await ensureAgentLoaded(agent.id, {
    agentManager: reloaded,
    agentStorage: reloadedStorage,
    logger,
  });
  expectNoTools(reloadedClient.launches[0]);

  // Reconfiguration cannot clear it or reattach MCP servers.
  await reloaded.reloadAgentSession(agent.id, {
    toolAccess: undefined,
    mcpServers: { custom: { type: "stdio", command: "custom-mcp" } },
  });
  expectNoTools(reloadedClient.launches[1]);
  await reloaded.flush();
  expect((await reloadedStorage.get(agent.id))?.config?.toolAccess).toBe("none");
});

test("only reserved local runners require Factory state during recovery and ordinary turns", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "factory-provenance-")));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const pool = join(home, "factory", "lean");
  mkdirSync(pool, { recursive: true });
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const cwd = join(pool, "runner-workspaces", "a".repeat(64), "foreman-op-1-" + "a".repeat(40));
  mkdirSync(cwd, { recursive: true });
  const privateWorkspace = randomUUID();
  const rows = [{ workspaceId, cwd: home, projectId }];
  const workspace = {
    list: async () => rows,
    get: async (id: string) => rows.find((row) => row.workspaceId === id) ?? null,
  };
  const ledger = createLeanStateStore(home);
  const ledgerReads = vi.spyOn(ledger, "read");
  const configReads = vi.spyOn(ProjectFactoryStateStore.prototype, "read");
  onTestFinished(() => configReads.mockRestore());
  writeFileSync(join(home, "factory", "projects.json"), "broken");
  const file = join(pool, projectId + ".json");
  writeFileSync(file, "broken");
  const path = join(home, "agents");
  const storage = new AgentStorage(path, logger);
  const ordinary = randomUUID();
  const privateId = randomUUID();
  const instant = new Date().toISOString();
  const base: StoredAgentRecord = {
    id: ordinary,
    cwd: home,
    workspaceId,
    provider: "claude",
    createdAt: instant,
    updatedAt: instant,
    lastStatus: "idle",
    labels: {},
    config: { toolAccess: "none" },
  };
  await storage.upsert({ ...base, factoryRunnerProjectId: projectId });
  expect((await storage.get(ordinary))?.factoryRunnerProjectId).toBeUndefined();
  const callTool = vi.fn(async () => ({ content: [] }));
  function restart() {
    const registry = new AgentStorage(path, logger);
    const host = new AgentManager({
      registry,
      logger,
      clients: {
        claude: new (class extends TestAgentClient {
          override async createSession(config: AgentSessionConfig) {
            const session = await super.createSession(config);
            return Object.assign(session, {
              describePersistence: () => ({ provider: "claude", sessionId: session.id }),
            });
          }
        })("claude"),
      },
      pluginAgentTools: { callTool, detachTools() {}, isToolPluginAvailable: () => true },
      providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
    });
    return { registry, host };
  }
  const first = restart();
  await initializeRunnerProvenance(home, first.registry, first.host, workspace, logger, ledger);
  expect(ledgerReads).not.toHaveBeenCalled();
  rows.push({ workspaceId: privateWorkspace, cwd, projectId });
  await storage.upsert({ ...base, id: privateId, workspaceId: privateWorkspace, cwd });
  const damaged = restart();
  await initializeRunnerProvenance(home, damaged.registry, damaged.host, workspace, logger, ledger);
  expect(ledgerReads).toHaveBeenCalledTimes(1);
  await expect(
    damaged.host.createAgent({ provider: "claude", cwd, toolAccess: "none" }, privateId, {
      workspaceId,
    }),
  ).rejects.toThrow("verified project reservation");
  ledgerReads.mockClear();
  const agent = await damaged.host.createAgent({ provider: "claude", cwd: home }, ordinary, {
    workspaceId,
  });
  await expect(damaged.host.getToolAccess(agent.id)).resolves.toBe("none");
  const normal = await damaged.host.createAgent({ provider: "claude", cwd: home }, undefined, {
    workspaceId,
  });
  await expect(damaged.host.getToolAccess(normal.id)).resolves.toBe("default");
  const tool = {
    name: "inspect",
    description: "Inspect the fixture",
    inputSchema: {},
    pluginId: "test",
    pluginInstanceId: "test",
  };
  await damaged.host.executePluginTool(tool, normal.id, {});
  await damaged.host.executePluginTool(tool, agent.id, {});
  await expect(damaged.host.hasFactoryOperationalRole(agent.id)).resolves.toBe(false);
  damaged.host.trackFactoryHostRunner(agent.id, null);
  await expect(damaged.host.hasFactoryOperationalRole(agent.id)).resolves.toBe(false);
  await expect(damaged.host.executePluginTool(tool, agent.id, {})).rejects.toThrow("unavailable");
  expect(callTool).toHaveBeenCalledTimes(2);
  await damaged.host.setAgentMode(normal.id, "default");
  const result = await damaged.host.runAgent(normal.id, "hello");
  expect(result).toBeDefined();
  expect(ledgerReads).not.toHaveBeenCalled();
  expect(configReads).not.toHaveBeenCalled();
  await damaged.host.closeAgent(normal.id);
  await damaged.host.closeAgent(agent.id);
  await damaged.host.flush();

  // A crash after sealing the reservation left an unmarked Claude acceptance record.
  const reservedId = randomUUID();
  const runner = {
    agentId: privateId,
    role: "foreman-op" as const,
    account: "claude",
    providerType: "claude",
    accountDefinition: null,
    attempt: 1,
    openedAt: instant,
    serverId: null,
  };
  writeFileSync(
    file,
    JSON.stringify({
      ...emptyLedger(),
      pendingRunnerLaunches: {
        [privateId]: { workspaceId: privateWorkspace, runner },
        [reservedId]: { workspaceId: privateWorkspace, runner: { ...runner, agentId: reservedId } },
      },
    }),
  );
  const restored = restart();
  await initializeRunnerProvenance(
    home,
    restored.registry,
    restored.host,
    workspace,
    logger,
    ledger,
  );
  await expect(restored.host.getToolAccess(reservedId)).resolves.toBe("none");
  const enrolled = await restored.registry.get(privateId);
  expect(enrolled?.factoryRunnerProjectId).toBe(projectId);
  await restored.registry.upsert({ ...enrolled!, factoryRunnerProjectId: "another" });
  expect((await restored.registry.get(privateId))?.factoryRunnerProjectId).toBe(projectId);
  const settings = {
    enabled: true,
    paused: false,
    mode: "lean",
    repository: "example/project",
    roles: {},
    workers: { workerProfileId: null, reviewerProfileId: null },
  };
  function settingsFile(overrides: Partial<typeof settings>) {
    writeFileSync(
      join(home, "factory", "projects.json"),
      JSON.stringify({
        schemaVersion: 1,
        projects: { [projectId]: { ...settings, ...overrides } },
      }),
    );
  }
  const reopen = () =>
    restored.host.createAgent({ provider: "claude", cwd, toolAccess: "none" }, privateId, {
      workspaceId: privateWorkspace,
    });
  for (const inactive of [{ paused: true }, { enabled: false }, { mode: "crew" }]) {
    settingsFile(inactive);
    await expect(reopen()).rejects.toThrow("reservation is unavailable");
  }
  settingsFile({});
  const saved = {
    ...runner,
    workspaceId: privateWorkspace,
    closedAt: null,
    closeReason: null,
    issue: null,
  };
  writeFileSync(file, JSON.stringify({ ...emptyLedger(), runners: { [privateId]: saved } }));
  await expect(
    restored.host.createAgent({ provider: "claude", cwd, toolAccess: "none" }, privateId, {
      workspaceId,
    }),
  ).rejects.toThrow("reservation is unavailable");
  const privateRow = rows.find((row) => row.workspaceId === privateWorkspace)!;
  privateRow.projectId = randomUUID();
  await expect(reopen()).rejects.toThrow("reservation is unavailable");
  privateRow.projectId = projectId;
  writeFileSync(file, JSON.stringify({ ...emptyLedger(), runners: { [privateId]: runner } }));
  await expect(reopen()).rejects.toThrow("reservation is unavailable");
  writeFileSync(file, JSON.stringify({ ...emptyLedger(), runners: { [privateId]: saved } }));
  const acceptance = await reopen();
  await restored.host.reloadAgentSession(acceptance.id);
  const unused = () => {
    throw new Error("Unexpected runner launch during recovery");
  };
  const { runners } = createLocalRunnerRuntime({
    projectId,
    installation: "test",
    repository: "example/project",
    logger,
    agentManager: restored.host,
    agentStorage: restored.registry,
    state: ledger,
    now: () => new Date(),
    workspaces: {
      get: async (id) => {
        const row = await workspace.get(id);
        return (
          row && {
            ...row,
            kind: "worktree",
            displayName: "runner",
            title: null,
            branch: null,
            baseBranch: null,
            worktreeRoot: cwd,
            mainRepoRoot: null,
            isPaseoOwnedWorktree: true,
            createdAt: instant,
            updatedAt: instant,
            archivedAt: null,
            autoArchivedChangeRequestUrl: null,
            pinnedAt: null,
          }
        );
      },
    },
    github: { rest: unused },
    createAgent: unused,
    resolveWorkspace: unused,
    roleAccounts: unused,
    accountDefinitions: unused,
    accounts: {
      readyProviders: unused,
      providerType: unused,
      profileAccount: unused,
      readUsage: unused,
      defaultProvider: unused,
      destinationAccounts: unused,
    },
  });
  const reattach = () => runners.reattach([runner]);
  expect((await reattach()).attached).toHaveLength(1);
  privateRow.projectId = randomUUID();
  await expect(reattach()).rejects.toThrow("active workspace");
  privateRow.projectId = projectId;
  const historical = { ...saved, workspaceId: undefined };
  const historicalLedger = JSON.stringify({
    ...emptyLedger(),
    runners: { [privateId]: historical },
  });
  writeFileSync(file, historicalLedger);
  await expect(reattach()).rejects.toThrow("original sealed workspace");
  expect(readFileSync(file, "utf8")).toBe(historicalLedger);
  writeFileSync(file, JSON.stringify({ ...emptyLedger(), runners: { [privateId]: saved } }));
  runners.dispose();

  await expect(restored.host.getToolAccess(acceptance.id)).resolves.toBe("none");
  await expect(restored.host.setAgentMode(acceptance.id, "plan")).rejects.toThrow("tool boundary");
  await expect(
    restored.host.respondToPermission(acceptance.id, "fixture", { behavior: "allow" }),
  ).rejects.toThrow("cannot receive tool approval overrides");
  await restored.host.closeAgent(acceptance.id);
  await restored.host.flush();
  writeFileSync(join(home, "factory", "projects.json"), "broken");
  writeFileSync(file, "broken");
  ledgerReads.mockClear();
  const again = restart();
  await initializeRunnerProvenance(home, again.registry, again.host, workspace, logger, ledger);
  expect(ledgerReads).toHaveBeenCalledTimes(1);
  await expect(again.host.getToolAccess(privateId)).resolves.toBe("none");
  await expect(
    again.host.createAgent({ provider: "claude", cwd, toolAccess: "none" }, privateId, {
      workspaceId: privateWorkspace,
    }),
  ).rejects.toThrow("damaged");
});

test("Factory runner recovery keeps both daemon home paths and parks a reserved workspace orphan", async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "factory-home-")));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const alias = join(home, "alias");
  symlinkSync(home, alias, "junction");
  const projectId = randomUUID();
  const logical = join(
    alias,
    "factory",
    "lean",
    "runner-workspaces",
    "b".repeat(64),
    "foreman-op-1",
  );
  const canonical = join(
    home,
    "factory",
    "lean",
    "runner-workspaces",
    "b".repeat(64),
    "foreman-op-2",
  );
  mkdirSync(logical, { recursive: true });
  mkdirSync(canonical, { recursive: true });
  const storage = new AgentStorage(join(home, "agents"), logger);
  const makeHost = () =>
    new AgentManager({
      registry: storage,
      logger,
      clients: { claude: new TestAgentClient("claude") },
      providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
    });
  const host = makeHost();
  const ledger = createLeanStateStore(alias);
  const reads = vi.spyOn(ledger, "read");
  const reserved = vi.spyOn(host, "reserveFactoryWorkspace");
  const tracked = vi.spyOn(host, "trackFactoryHostRunner");
  const rows = [logical, canonical].map((cwd) => ({ workspaceId: randomUUID(), cwd, projectId }));
  const acceptanceName = `acceptance-private-2-${"a".repeat(40)}`;
  const acceptance = {
    workspaceId: randomUUID(),
    projectId,
    cwd: join(home, "factory", "lean", "runner-workspaces", "b".repeat(64), acceptanceName),
  };
  const delivery = {
    workspaceId: `wks_delivery_${randomUUID().replaceAll("-", "")}`,
    projectId,
    cwd: "",
  };
  delivery.cwd = join(home, "factory", "lean", "delivery-runners", delivery.workspaceId);
  mkdirSync(delivery.cwd, { recursive: true });
  const ordinary = { workspaceId: randomUUID(), cwd: home, projectId };
  const mixedAcceptance = (root: string) =>
    join(
      root,
      "FACTORY",
      "LEAN",
      "RUNNER-WORKSPACES",
      "B".repeat(64),
      acceptanceName.toUpperCase(),
    );
  const mixedCase = [home, alias]
    .flatMap((root) => [
      join(root, "FACTORY", "LEAN", "RUNNER-WORKSPACES", "B".repeat(64), "FOREMAN-OP-2"),
      join(root, "FACTORY", "LEAN", "DELIVERY-RUNNERS", delivery.workspaceId.toUpperCase()),
      mixedAcceptance(root),
    ])
    .map((cwd) => ({ workspaceId: randomUUID(), cwd, projectId }));
  const wrongShape = [
    join(delivery.cwd, "nested"),
    join(home, "factory", "lean", "delivery-runners", "wks_delivery_invalid"),
    join(logical, "nested"),
    join(acceptance.cwd, "nested"),
    join(home, "factory", "lean", "runner-workspaces", "b".repeat(63), "foreman-op-2"),
  ].map((cwd) => ({
    workspaceId: randomUUID(),
    cwd,
    projectId,
  }));
  const workspaceRows = [...rows, delivery, acceptance, ordinary, ...mixedCase, ...wrongShape];
  const now = new Date().toISOString();
  const acceptanceRecord = {
    id: randomUUID(),
    cwd: process.platform === "win32" ? mixedAcceptance(alias) : acceptance.cwd,
  };
  const records: Array<Pick<StoredAgentRecord, "id" | "cwd" | "workspaceId">> = [
    { id: randomUUID(), cwd: logical },
    { id: randomUUID(), cwd: canonical },
    { id: randomUUID(), cwd: home, workspaceId: rows[0]!.workspaceId },
    acceptanceRecord,
  ];
  for (const record of records) {
    await storage.upsert({
      ...record,
      provider: "claude",
      createdAt: now,
      updatedAt: now,
      lastStatus: "idle",
      labels: {},
      config: { toolAccess: "none" },
    });
  }
  await initializeRunnerProvenance(
    alias,
    storage,
    host,
    {
      list: async () => workspaceRows,
      get: async (id) => workspaceRows.find((row) => row.workspaceId === id) ?? null,
    },
    logger,
    ledger,
  );
  const expected = [...rows, delivery, acceptance];
  if (process.platform === "win32") expected.push(...mixedCase);
  expect(reserved.mock.calls).toEqual(expected.map((row) => [row.workspaceId]));
  expect(tracked).toHaveBeenCalledWith(acceptanceRecord.id, null, true);
  const loadLegacy = vi.fn(async () => []);
  await expect(host.fetchSavedTimeline(acceptanceRecord.id, {}, loadLegacy)).rejects.toThrow(
    "private Factory Acceptance transcript",
  );
  expect(loadLegacy).not.toHaveBeenCalled();
  await expect(
    host.createAgent({ provider: "claude", cwd: delivery.cwd }, randomUUID(), {
      workspaceId: delivery.workspaceId,
    }),
  ).rejects.toThrow("verified project reservation");
  const normal = await host.createAgent({ provider: "claude", cwd: ordinary.cwd }, randomUUID(), {
    workspaceId: ordinary.workspaceId,
  });
  await host.closeAgent(normal.id);
  await host.flush();
  expect(reads).toHaveBeenCalledExactlyOnceWith(projectId);
  for (const record of records) {
    expect((await storage.get(record.id))?.factoryRunnerProjectId).toBeUndefined();
    await expect(
      host.createAgent({ provider: "claude", cwd: home, toolAccess: "none" }, record.id, {
        workspaceId: randomUUID(),
      }),
    ).rejects.toThrow("verified project reservation");
  }
  const damaged = makeHost();
  await expect(
    initializeRunnerProvenance(
      alias,
      storage,
      damaged,
      {
        list: async () => {
          throw new Error("Workspace registry is unreadable");
        },
        get: async () => null,
      },
      logger,
      ledger,
    ),
  ).rejects.toThrow("Workspace registry is unreadable");
  await expect(
    damaged.createAgent({ provider: "claude", cwd: home, toolAccess: "none" }, records[1]!.id, {}),
  ).rejects.toThrow("verified project reservation");
});

test("sealed Factory Acceptance keeps streamed findings off shared live and saved paths", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-private-acceptance-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "agents");
  const id = randomUUID();
  const workspaceId = randomUUID();
  const finding = "private proof deliberately split across provider events";
  const diagnostic = "private stale-resume diagnostic sentinel";
  let initialStartFails = true;
  const reply = JSON.stringify({ method: "accept", input: {}, privateFollowUp: finding });
  const launch = vi.fn();
  class AcceptanceClient extends TestAgentClient {
    override async createSession(
      config: AgentSessionConfig,
      context?: AgentLaunchContext,
    ): Promise<AgentSession> {
      launch(context?.requirePrivateAcceptance);
      const session = new TestAgentSession(config);
      const provider = "claude";
      return Object.assign(session, {
        describePersistence: () => ({ provider, sessionId: session.id }),
        getCurrentMode: async () => "default",
        async startTurn() {
          if (initialStartFails) {
            initialStartFails = false;
            throw new Error(diagnostic);
          }
          const turnId = "acceptance-turn";
          for (const text of [reply.slice(0, 31), reply.slice(31)]) {
            session.pushEvent({
              type: "timeline",
              provider,
              turnId,
              item: { type: "assistant_message", text },
            });
          }
          session.pushEvent({ type: "turn_completed", provider, turnId });
          return { turnId };
        },
      });
    }
  }
  function makeHost(registry: AgentStorage, verified = true) {
    const client = new AcceptanceClient("claude");
    if (verified) Object.assign(client, { supportsHostedPrivateAcceptance: true });
    const manager = new AgentManager({
      clients: { claude: client },
      providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
      registry,
      logger,
    });
    manager.trackFactoryHostRunner(id, "project", true);
    manager.setFactoryHostRunnerLookup(async (agent, workspace) =>
      agent === id && workspace === workspaceId
        ? { role: "foreman-op", account: "claude", privateAcceptance: true }
        : null,
    );
    return manager;
  }
  const storage = new AgentStorage(dir, logger);
  const config = { provider: "claude", cwd, toolAccess: "none", modeId: "default" } as const;
  const unverified = makeHost(storage, false);
  await expect(unverified.createAgent(config, id, { workspaceId })).rejects.toThrow(
    "Private Factory Acceptance requires a compatible Session Host.",
  );
  expect(launch).not.toHaveBeenCalled();
  const host = makeHost(storage);
  try {
    await host.createAgent(config, id, { workspaceId });
    expect(launch).toHaveBeenCalledExactlyOnceWith(true);
    const receive = vi.fn();
    const stop = host.subscribe(receive, { agentId: id, replayState: false });
    try {
      await expect(host.runAgent(id, "Review this commit.")).rejects.toThrow(
        "Private Acceptance could not start.",
      );
      expect(JSON.stringify(receive.mock.calls)).not.toContain(diagnostic);
      expect(host.getAgent(id)?.lastError).not.toContain(diagnostic);
      const run = await host.runAgent(id, "Review this commit.", { clientMessageId: randomUUID() });
      expect(run.timeline).toEqual([]);
      expect((await storage.get(id))?.factoryPrivateAcceptance).toBe(true);
      expect(receive.mock.calls.flat().map((event) => event.type)).toContain("agent_stream");
      expect(JSON.stringify(receive.mock.calls)).not.toContain("private proof");
      expect(JSON.stringify(receive.mock.calls)).not.toContain("provider events");
      expect(host.getTimeline(id)).toEqual([]);
      await expect(host.getTimelineRows(id)).resolves.toEqual([]);
      await expect(host.waitForAgentEvent(id)).resolves.toMatchObject({ lastMessage: null });
      await expect(host.readJournal(id)).resolves.toEqual([]);
      await expect(host.readFactoryAcceptanceReply(id)).resolves.toBe(reply);
      expect(() => host.fetchTimeline(id)).toThrow(/private Factory Acceptance/);
    } finally {
      stop();
    }
    await host.closeAgent(id);
    await host.flush();
    const restarted = makeHost(new AgentStorage(dir, logger));
    await expect(
      restarted.fetchSavedTimeline(id, {}, async () => {
        throw new Error("Native history must not be reopened");
      }),
    ).rejects.toThrow(/private Factory Acceptance/);
    await expect(restarted.getLastAssistantMessage(id)).resolves.toBeNull();
    await expect(restarted.readFactoryAcceptanceReply(id)).resolves.toBe(reply);
    await expect(
      restarted.importProviderSession({
        provider: "claude",
        providerHandleId: (await storage.get(id))!.persistence!.sessionId,
        cwd,
        workspaceId,
      }),
    ).rejects.toThrow(/cannot be imported/);
  } finally {
    await host.closeAgent(id).catch(() => undefined);
    await host.flush();
  }
});

test("Factory Reviewer authority pins its session across creation, mode changes, and reload", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-review-manager-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  function reviewerSession(config: AgentSessionConfig): AgentSession {
    const session = new TestAgentSession(config);
    return Object.assign(session, {
      describePersistence: () => ({ provider: "claude", sessionId: session.id }),
    });
  }
  class ReviewerClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createdConfigs.push(config);
      return reviewerSession(config);
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeOverrides.push(config);
      return reviewerSession({ provider: "claude", cwd, ...config });
    }
  }
  const client = new ReviewerClient("claude");
  const host = new AgentManager({
    clients: { claude: client },
    providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
    registry: storage,
    installationType: "lab",
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
  });
  const head = "a".repeat(40);
  const id = randomUUID();
  const workspaceId = randomUUID();
  const config: AgentSessionConfig = {
    provider: "claude",
    cwd,
    factoryReviewHead: head,
    mcpServers: { injected: { type: "stdio", command: "/usr/bin/false" } },
  };
  await expect(host.createAgent(config, id, { workspaceId })).rejects.toThrow(
    "no authenticated runner record",
  );
  host.trackFactoryHostRunner(id, "project");
  host.setFactoryHostRunnerLookup(async (agent, workspace) =>
    agent === id && workspace === workspaceId
      ? { role: "reviewer", account: "claude", head }
      : null,
  );
  try {
    await host.createAgent(config, id, { workspaceId });
    expect(client.createdConfigs.at(-1)).toMatchObject({ factoryReviewHead: head, modeId: "plan" });
    expect(client.createdConfigs.at(-1)?.daemonAppendSystemPrompt).not.toContain("Runtime mode");
    expect(client.createdConfigs.at(-1)?.mcpServers).toBeUndefined();
    await expect(host.getToolAccess(id)).resolves.toBe("none");
    await expect(host.setAgentMode(id, "bypassPermissions")).rejects.toThrow(
      "verified tool boundary",
    );
    await host.flush();
    expect((await storage.get(id))?.config?.factoryReviewHead).toBe(head);
    await host.reloadAgentSession(id);
    expect(client.resumeOverrides.at(-1)).toMatchObject({
      factoryReviewHead: head,
      modeId: "plan",
    });
    await expect(
      host.reloadAgentSession(id, { factoryReviewHead: "b".repeat(40) }),
    ).rejects.toThrow("commit cannot change");
  } finally {
    if (host.getAgent(id)) await host.closeAgent(id);
    await host.flush();
  }
});

test.each(["live", "restart before the first turn"] as const)(
  "Factory Delivery keeps its tool boundary and accepts only its assigned turn (%s)",
  async (stage) => {
    const cwd = mkdtempSync(join(tmpdir(), "factory-delivery-session-"));
    const storage = new AgentStorage(join(cwd, "agents"), logger);
    const launches: string[] = [];
    let deliveryClosing = false;
    const prompts: string[] = [];
    function deliverySession(config: AgentSessionConfig): AgentSession {
      const session = new TestAgentSession(config);
      const nativeId = session.id;
      if (stage !== "live") {
        Object.defineProperty(session, "id", { get: () => (prompts.length ? nativeId : null) });
      }
      const start = session.startTurn.bind(session);
      return Object.assign(session, {
        getCurrentMode: async () => "default",
        describePersistence: () =>
          stage === "live" || prompts.length ? { provider: "claude", sessionId: session.id } : null,
        async startTurn(prompt: AgentPromptInput) {
          prompts.push(String(prompt));
          return start(prompt);
        },
      });
    }
    class DeliveryClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        launches.push("create");
        return deliverySession(config);
      }
      override async resumeSession(
        _handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        launches.push("resume");
        return deliverySession({ provider: "claude", cwd, ...config });
      }
    }
    const id = randomUUID();
    const workspaceId = randomUUID();
    function makeHost() {
      const manager = new AgentManager({
        clients: { claude: new DeliveryClient("claude") },
        providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
        registry: storage,
        logger,
      });
      manager.reserveFactoryWorkspace(workspaceId);
      manager.trackFactoryHostRunner(id, "project");
      manager.setFactoryHostRunnerLookup(async (agent, workspace, project) =>
        agent === id && workspace === workspaceId && project === "project"
          ? { role: "delivery", account: "claude", deliveryClosing }
          : null,
      );
      return manager;
    }
    let host = makeHost();
    try {
      const create = () =>
        host.createAgent({ provider: "claude", cwd, toolAccess: "none", modeId: "default" }, id, {
          workspaceId,
        });
      await expect(create()).rejects.toThrow("Delivery creation requires its current run fence");
      await expect(host.withFactoryDeliveryCreate(id, async () => false, create)).rejects.toThrow(
        "provider call lost its run fence",
      );
      expect(launches).toEqual([]);
      expect(await storage.get(id)).toBeNull();
      const authorizeCreate = vi.fn(async () => true);
      await host.withFactoryDeliveryCreate(id, authorizeCreate, create);
      expect(authorizeCreate).toHaveBeenCalledOnce();
      await expect(host.getToolAccess(id)).resolves.toBe("none");
      await expect(host.hasFactoryOperationalRole(id)).resolves.toBe(false);
      expect(host.getPaseoToolPolicy(id)).toEqual({ enabled: false });
      if (stage === "live") {
        await expect(
          host.runAgent(id, "unbound", { origin: "agent", clientMessageId: randomUUID() }),
        ).rejects.toThrow("Only Factory can start the assigned Delivery turn");
        await expect(host.setAgentMode(id, "bypassPermissions")).rejects.toThrow(
          "verified tool boundary",
        );
        await expect(
          host.runAgent(id, "write the notes", { origin: "agent", clientMessageId: id }),
        ).rejects.toThrow("Only Factory can start the assigned Delivery turn");
        await host.flush();
        await host.reloadAgentSession(id);
      } else {
        expect((await storage.get(id))?.persistence).toBeFalsy();
        await host.closeAgent(id);
        await host.flush();
        host = makeHost();
        await expect(
          host.startFactoryDeliveryPrompt(
            id,
            "write the notes",
            async () => false,
            async () => true,
          ),
        ).resolves.toBe(false);
        expect(launches).toEqual(["create"]);
      }
      expect((await storage.get(id))?.factoryRunnerProjectId).toBe("project");
      const authorizeTurn = vi.fn(async () => true);
      await expect(
        host.startFactoryDeliveryPrompt(id, "write the notes", async () => true, authorizeTurn),
      ).resolves.toBe(true);
      expect(authorizeTurn).toHaveBeenCalledOnce();
      expect(prompts).toEqual(["write the notes"]);
      expect(launches).toEqual(stage === "live" ? ["create", "resume"] : ["create", "create"]);
      await expect(host.getToolAccess(id)).resolves.toBe("none");
      if (stage === "live") {
        await vi.waitFor(() => expect(host.hasInFlightRun(id)).toBe(false));
        deliveryClosing = true;
        const handle = (await storage.get(id))?.persistence;
        if (!handle) throw new Error("The fixture needs a saved native session.");
        await expect(host.reloadAgentSession(id)).rejects.toThrow("verified close retirement");
        await host.closeAgent(id);
        await expect(
          host.resumeAgentFromPersistence(handle, { cwd, toolAccess: "none" }, id, { workspaceId }),
        ).rejects.toThrow("verified close retirement");
        const history = await host.fetchSavedTimeline(id, { limit: 20 }, undefined, {
          useRetainedTimeline: true,
        });
        expect(history.rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ item: expect.objectContaining({ text: "write the notes" }) }),
          ]),
        );
        expect(launches).toEqual(["create", "resume"]);
        const ordinary = await host.createAgent({ provider: "claude", cwd }, randomUUID(), {});
        expect(ordinary.id).not.toBe(id);
        await host.closeAgent(ordinary.id);
        expect(launches).toEqual(["create", "resume", "create"]);
      }
    } finally {
      if (host.getAgent(id)) await host.closeAgent(id);
      await host.flush();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("createAgent closes and rejects a provider session that cannot honor MCP servers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let sessionClosed = false;
  let promptStarted = false;

  class UnsupportedMcpSession extends TestAgentSession {
    override async run(): Promise<AgentRunResult> {
      promptStarted = true;
      return super.run();
    }

    override async startTurn(): Promise<{ turnId: string }> {
      promptStarted = true;
      return super.startTurn();
    }

    override async close(): Promise<void> {
      sessionClosed = true;
    }
  }

  class UnsupportedMcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnsupportedMcpSession(config);
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000107";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedMcpClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await expect(
      manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          mcpServers: {
            hub: {
              type: "http",
              url: "http://127.0.0.1:3000/api/executions/test/mcp",
            },
          },
        },
        undefined,
        { workspaceId: undefined },
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(sessionClosed).toBe(true);
    expect(promptStarted).toBe(false);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resumeAgentFromPersistence closes and rejects a session that cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedResumeClient extends TestAgentClient {
    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000108";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedResumeClient() },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "persist-unsupported-mcp",
    metadata: { cwd: workdir },
  };

  try {
    await expect(
      manager.resumeAgentFromPersistence(
        handle,
        {
          cwd: workdir,
          mcpServers: {
            hub: { type: "http", url: "https://hub.test/mcp/executions/resume" },
          },
        },
        agentId,
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(true);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reloadAgentSession preserves the live session when its replacement cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const original = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedReloadClient extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return original;
    }

    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  let paseoToolPolicy = { disabledTools: ["list_agents"] };
  const manager = new AgentManager({
    clients: { codex: new UnsupportedReloadClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    resolvePaseoToolPolicy: () => paseoToolPolicy,
  });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000109",
      { workspaceId: undefined },
    );
    paseoToolPolicy = { disabledTools: ["create_agent"] };

    await expect(
      manager.reloadAgentSession(created.id, {
        mcpServers: {
          hub: { type: "http", url: "https://hub.test/mcp/executions/reload" },
        },
      }),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(false);
    expect(original.closed).toBe(false);
    expect(providerSessionOf(manager, created.id)).toBe(original);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
    expect(manager.getPaseoToolPolicy(created.id)).toEqual({
      disabledTools: ["list_agents"],
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes native Paseo tools through launch context without internal MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };

  class NativeToolsClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new NativeToolsClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    paseoToolCatalogFactory: () => paseoTools,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastLaunchContext?.paseoTools).toBe(paseoTools);
  expect(client.lastConfig?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("createAgent allows best-effort internal MCP when the provider session reports no support", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    mcpAuthToken: "cap-token",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(manager.getMcpAuthToken()).toBe("cap-token");
  expect(client.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${snapshot.id}`,
    headers: { Authorization: "Bearer cap-token" },
  });

  rmSync(workdir, { recursive: true, force: true });
});

test("uses each provider's current policy for new sessions and snapshots it by agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const policies = new Map<AgentProvider, { enabled?: boolean; disabledTools?: string[] }>([
    ["codex", { disabledTools: ["list_agents"] }],
    ["claude", { enabled: false }],
  ]);

  class CaptureClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    readonly launchContexts: AgentLaunchContext[] = [];
    readonly configs: AgentSessionConfig[] = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.configs.push(config);
      if (launchContext) this.launchContexts.push(launchContext);
      return new TestAgentSession(config);
    }
  }

  const codex = new CaptureClient("codex");
  const claude = new CaptureClient("claude");
  const policyInputs: Array<{ callerAgentId?: string; paseoToolPolicy?: unknown }> = [];
  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };
  const manager = new AgentManager({
    clients: { codex, claude },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    resolvePaseoToolPolicy: (provider) => policies.get(provider),
    paseoToolCatalogFactory: async (context) => {
      policyInputs.push(context);
      return paseoTools;
    },
  });

  const codexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000107",
    { workspaceId: undefined },
  );
  const claudeAgent = await manager.createAgent(
    { provider: "claude", cwd: workdir },
    "00000000-0000-4000-8000-000000000108",
    { workspaceId: undefined },
  );

  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
  ]);
  expect(codex.launchContexts[0]?.paseoTools).toBe(paseoTools);
  expect(claude.launchContexts[0]?.paseoTools).toBeUndefined();
  expect(codex.configs[0]?.mcpServers?.paseo).toBeUndefined();
  expect(claude.configs[0]?.mcpServers).toBeUndefined();
  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toEqual({ enabled: false });

  policies.set("codex", { disabledTools: ["create_agent"] });
  const nextCodexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000111",
    { workspaceId: undefined },
  );

  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(nextCodexAgent.id)).toEqual({
    disabledTools: ["create_agent"],
  });
  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
    {
      callerAgentId: nextCodexAgent.id,
      paseoToolPolicy: { disabledTools: ["create_agent"] },
    },
  ]);

  await manager.archiveAgent(claudeAgent.id);
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toBeUndefined();

  rmSync(workdir, { recursive: true, force: true });
});

test("keeps the global Paseo-tools gate outside provider policy and MCP injection", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class McpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const enabledClient = new McpClient();
  const enabledManager = new AgentManager({
    clients: { codex: enabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    resolvePaseoToolPolicy: () => ({ disabledTools: ["list_agents"] }),
  });
  const enabledAgent = await enabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000109",
    { workspaceId: undefined },
  );

  expect(enabledClient.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${enabledAgent.id}`,
  });

  const disabledClient = new McpClient();
  let catalogFactoryCalls = 0;
  const disabledManager = new AgentManager({
    clients: { codex: disabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    paseoToolsEnabled: false,
    resolvePaseoToolPolicy: () => ({ enabled: true }),
    paseoToolCatalogFactory: () => {
      catalogFactoryCalls += 1;
      throw new Error("Disabled tools must not construct a catalog");
    },
  });
  const disabledAgent = await disabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000110",
    { workspaceId: undefined },
  );

  expect(disabledClient.lastConfig?.mcpServers).toBeUndefined();
  expect(catalogFactoryCalls).toBe(0);
  expect(disabledManager.getPaseoToolPolicy(disabledAgent.id)).toEqual({ enabled: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("resumeAgentFromPersistence replaces stored internal paseo MCP with current runtime URL", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new McpCapableTestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6768/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000105",
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
      custom: {
        type: "stdio",
        command: "custom-mcp",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6768/mcp/agents?callerAgentId=${snapshot.id}`,
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("resumeAgentFromPersistence drops stored internal paseo MCP when runtime injection is disabled", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toBeUndefined();
  expect(snapshot.config.mcpServers).toBeUndefined();
});

test("createAgent preserves a user-provided paseo MCP config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        paseo: {
          type: "http",
          url: "https://example.com/custom-paseo",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: "https://example.com/custom-paseo",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual(snapshot.config.mcpServers);
});

test("createAgent fails when cwd does not exist", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: join(workdir, "does-not-exist"),
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Working directory does not exist");
});

test("createAgent reports configured providers when provider is unknown", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "missing-provider",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Unknown provider 'missing-provider'. Configured providers: codex.");
});

test("createAgent reports available providers when selected provider is unavailable", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class UnavailableCodexClient extends TestAgentClient {
    override async isAvailable(): Promise<boolean> {
      return false;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new UnavailableCodexClient(),
      claude: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow(
    "Provider 'codex' is not available. Available providers: claude. Use one of those providers, or install/configure 'codex'.",
  );
});

test("createAgent rejects a disabled provider without creating a session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DisabledCodexClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const disabledClient = new DisabledCodexClient();
  const providerDefinitions = {
    codex: {
      enabled: false,
    },
  } satisfies Partial<Record<AgentProvider, Pick<ProviderDefinition, "enabled">>>;
  const manager = new AgentManager({
    clients: {
      codex: disabledClient,
    },
    providerDefinitions,
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Provider 'codex' is disabled");
  expect(disabledClient.createSessionCalls).toBe(0);
  expect(await storage.list()).toHaveLength(0);
});

test("updateProviderRegistry re-enables a previously disabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: false },
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: client },
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry disables a previously enabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: true },
    },
    registry: storage,
    logger,
  });

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: false } },
    clients: { codex: client },
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");
});

test("updateProviderRegistry registers a previously unknown provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {},
    providerDefinitions: {},
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).not.toContain("codex");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).toContain("codex");
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry removes providers omitted from the next registry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const removedProvider = "zai-claude" as AgentProvider;
  class RemovedProviderClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const removedClient = new RemovedProviderClient();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient(), [removedProvider]: removedClient },
    providerDefinitions: {
      codex: { enabled: true },
      [removedProvider]: { enabled: true },
    },
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).toContain(removedProvider);

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).not.toContain(removedProvider);
  await expect(
    manager.createAgent({ provider: removedProvider, cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Unknown provider 'zai-claude'");
  expect(removedClient.createSessionCalls).toBe(0);
});

test("retires loaded agents when their plugin provider is replaced", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-plugin-provider-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class OriginalPluginClient extends TestAgentClient {
    session: CloseRecordingTestAgentSession | null = null;

    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new CloseRecordingTestAgentSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      this.session = session;
      return session;
    }
  }

  const original = new OriginalPluginClient();
  const replacement = new TestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: original },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
      retiredProviders: [provider],
    });

    await manager.waitForAgentClose(created.id);
    expect(original.session?.closed).toBe(true);
    expect(manager.getAgent(created.id)).toBeNull();

    const resumed = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(created.id);
    expect(replacement.resumeOverrides).toEqual([
      expect.objectContaining({ cwd: workdir, provider }),
    ]);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an owner command delivery retried after a stale session is still the daemon's own", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-owner-command-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StaleSession extends CloseRecordingTestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class StaleClient extends TestAgentClient {
    constructor() {
      super(provider);
    }
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StaleSession(config);
      session.describePersistence = () => ({ provider, sessionId: "plugin-session" });
      return session;
    }
  }

  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: new StaleClient() },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const record = formatAgentMessage({
    id: "command-1",
    source: { kind: "owner-command", command: "ls", outcome: "exited", exitCode: 0 },
    text: formatOwnerCommandBody("notes.txt"),
  });
  // The daemon's record: the text counts only with the delivery's permit, once.
  manager.setOwnerCommandRecords({
    isIssuedRecord: (_agentId, _id, text) => text === record,
    takeDelivery: (permit, agentId, id, text) =>
      permit instanceof OwnerCommandDelivery && text === record && permit.take(agentId, id),
  });

  const accepted = vi.fn();
  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });
    await startAgentRun(manager, created.id, record, logger, {
      onDispatch: () => expect(accepted).not.toHaveBeenCalled(),
      runOptions: {
        clientMessageId: "command-1",
        ownerCommandDelivery: new OwnerCommandDelivery(created.id, ["command-1"], accepted),
      },
    });
    await replacement.waitForRetryStart();
    await manager.waitForAgentEvent(created.id);
    expect(accepted).toHaveBeenCalledExactlyOnceWith("command-1", "accepted");
    // The first session threw before taking the prompt, so the second still gets the record
    // as the daemon's own: the thread shows the command, not the record's text as a message.
    const timeline = manager.getTimeline(created.id);
    expect(timeline.filter((item) => item.type === "user_message")).toEqual([]);
    expect(timeline).toContainEqual(
      expect.objectContaining({ type: "tool_call", name: "owner_command" }),
    );
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt after provider replacement reopens the stale session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StalePluginSession extends CloseRecordingTestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }

  class StalePluginClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StalePluginSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      return session;
    }
  }

  const staleClient = new StalePluginClient();
  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: staleClient },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const dispatch = await startAgentRun(manager, created.id, "continue after reload", logger, {
      runOptions: { clientMessageId: "stale-session-retry" },
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
    const timeline = manager.getTimeline(created.id);
    expect(timeline.filter((item) => item.type === "user_message")).toMatchObject([
      { text: "continue after reload", clientMessageId: "stale-session-retry" },
    ]);
    expect(
      timeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("[System Error]"),
      ),
    ).toBe(false);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a replacement prompt recovers when the retired session fails to start", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-replacement-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StaleReplacementSession extends TestAgentSession {
    private starts = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.starts += 1;
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      return { turnId: "initial-turn" };
    }

    override async interrupt(): Promise<void> {
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "initial-turn",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StaleReplacementSession(config);
      session.describePersistence = () => ({ provider, sessionId: "plugin-session" });
      return session;
    }
  }

  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: new StaleReplacementClient() },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 20 },
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    const initial = manager.streamAgent(created.id, "initial");
    void drainAsyncGenerator(initial);
    await manager.waitForAgentRunStart(created.id);

    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const states: string[] = [];
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type === "agent_state") states.push(event.agent.lifecycle);
      },
      { agentId: created.id, replayState: false },
    );
    const dispatch = await startAgentRun(manager, created.id, "replacement", logger, {
      replaceRunning: true,
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    unsubscribe();
    expect(states.slice(0, states.indexOf("closed"))).toContain("idle");
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes explicit model strings through to the provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class CaptureModelClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }
  const client = new CaptureModelClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "not-a-real-model",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig?.model).toBe("not-a-real-model");
});

test("resumeAgentFromPersistence keeps metadata config, applies overrides, and passes launch env", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ResumeCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastResumeOverrides: Partial<AgentSessionConfig> | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TestAgentSession(config);
    }

    async fetchCatalog() {
      return {
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: true,
          },
        ],
        modes: [],
      };
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeOverrides = overrides;
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new McpCapableTestAgentSession(merged);
    }
  }

  const client = new ResumeCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "resume-session-1",
    metadata: {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "old prompt",
      mcpServers: {
        legacy: {
          type: "stdio",
          command: "legacy-bridge",
          args: ["/tmp/legacy.sock"],
        },
      },
    },
  };

  const resumed = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });

  expect(resumed.config.systemPrompt).toBe("new prompt");
  expect(resumed.config.mcpServers).toEqual({
    paseo: {
      type: "stdio",
      command: "node",
      args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
    },
  });
  expect(client.lastResumeOverrides).toMatchObject({
    model: "gpt-5.4",
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });
  expect(client.lastResumeOverrides).not.toHaveProperty("modeId");
  expect(client.lastResumeLaunchContext).toEqual({
    agentId: resumed.id,
    env: {
      PASEO_AGENT_ID: resumed.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("importProviderSession continues on the conversation's advertised model and level, else marks the default", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-settings-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const readings: Record<string, ConversationSettingsReading | null> = {
    "thread-known": { modelIds: ["gpt-5.2-codex"], thinkingOptionId: "high" },
    "thread-dated": { modelIds: ["gpt-5.2-codex-20251201"], thinkingOptionId: "medium" },
    "thread-retired": { modelIds: ["gpt-4-retired"], thinkingOptionId: "medium" },
    "thread-unknown": null,
  };
  const levels = (ids: string[]) => ids.map((id) => ({ id, label: id }));
  let catalogReads = 0;

  class SettingsClient extends TestAgentClient {
    override async fetchCatalog(options?: FetchCatalogOptions) {
      const firstRead = ++catalogReads === 1 || options?.force === true;
      return {
        models: [
          {
            provider: this.provider,
            id: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: firstRead,
            thinkingOptions: levels(["low", "medium", "high"]),
          },
          {
            provider: this.provider,
            id: "gpt-5.2-codex",
            label: "GPT-5.2 Codex",
            isDefault: !firstRead,
            thinkingOptions: levels(["low", "high"]),
          },
        ],
        modes: [],
      };
    }

    async readConversationSettings(input: { providerHandleId: string }) {
      return readings[input.providerHandleId] ?? null;
    }

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      return importSessionFromPersistence({
        provider: "codex",
        request: input,
        context,
        resumeSession: this.resumeSession.bind(this),
        readSettings: () => this.readConversationSettings(input),
        persistence: {
          provider: "codex",
          sessionId: input.providerHandleId,
          metadata: { systemPrompt: "Synthetic imported system prompt" },
        },
      });
    }
  }

  const client = new SettingsClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });
  const cases = [
    {
      handle: "thread-known",
      model: "gpt-5.2-codex",
      thinkingOptionId: "high",
      defaultModelId: undefined,
    },
    {
      handle: "thread-dated",
      model: "gpt-5.2-codex",
      thinkingOptionId: null,
      defaultModelId: undefined,
    },
    {
      handle: "thread-retired",
      model: "gpt-5.4",
      thinkingOptionId: "medium",
      defaultModelId: "gpt-5.4",
    },
    {
      handle: "thread-unknown",
      model: "gpt-5.4",
      thinkingOptionId: null,
      defaultModelId: "gpt-5.4",
    },
  ];

  for (const { handle, ...settings } of cases) {
    catalogReads = 0;
    const agent = await manager.importProviderSession({
      provider: "codex",
      providerHandleId: handle,
      cwd: workdir,
      workspaceId: "ws-imported-settings",
    });
    const live = toAgentPayload(agent);
    expect(live).toMatchObject({
      model: settings.model,
      thinkingOptionId: settings.thinkingOptionId,
    });
    expect(live.defaultModelId).toBe(settings.defaultModelId);
    expect(catalogReads).toBe(handle === "thread-retired" ? 2 : 1);
    const launch = client.resumeOverrides.at(-1);
    expect(launch?.model).toBe(settings.model);
    expect(launch?.thinkingOptionId).toBe(settings.thinkingOptionId ?? undefined);

    const record = await storage.get(agent.id);
    if (!record) throw new Error("Imported settings were not saved");
    const saved = buildStoredAgentPayload(record, ["codex"]);
    const reloaded = await manager.reloadAgentSession(agent.id);
    const reloadedSnapshot = toAgentPayload(reloaded);
    expect(client.resumeOverrides.at(-1)).toMatchObject({ model: settings.model });
    for (const snapshot of [live, saved, reloadedSnapshot]) {
      expect(snapshot.model).toBe(settings.model);
      expect(snapshot.thinkingOptionId).toBe(settings.thinkingOptionId);
      expect(snapshot.defaultModelId).toBe(settings.defaultModelId);
      expect(snapshot.persistence?.metadata?.systemPrompt).toBeUndefined();
      const summary = projectAgentSnapshotSummary({
        ...snapshot,
        persistence: {
          provider: "codex",
          sessionId: handle,
          metadata: { systemPrompt: "Synthetic imported system prompt" },
        },
      });
      expect(summary.model).toBe(settings.model);
      expect(summary.thinkingOptionId).toBe(settings.thinkingOptionId);
      expect(summary.defaultModelId).toBe(settings.defaultModelId);
      expect(summary.persistence?.metadata?.systemPrompt).toBeUndefined();
    }
  }
});

async function createImportCacheFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "import-cache-fixture-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  class ImportClient extends TestAgentClient {
    firstCatalog: "current" | "incomplete" | "unavailable" = "current";
    recordedModel: string | null = "fixture-unavailable";
    readonly reads: boolean[] = [];
    settingsReads = 0;

    override async fetchCatalog(options?: FetchCatalogOptions) {
      const force = options?.force === true;
      this.reads.push(force);
      const catalog = await super.fetchCatalog();
      if (!force && this.firstCatalog === "unavailable") throw new Error("Catalog unavailable");
      if (!force && this.firstCatalog === "incomplete") {
        return { ...catalog, models: catalog.models.slice(0, 1) };
      }
      return catalog;
    }

    async readConversationSettings() {
      this.settingsReads += 1;
      return this.recordedModel ? { modelIds: [this.recordedModel] } : { thinkingOptionId: "high" };
    }

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      return importSessionFromPersistence({
        provider: "codex",
        request: input,
        context,
        resumeSession: this.resumeSession.bind(this),
        readSettings: () => this.readConversationSettings(),
      });
    }
  }
  const client = new ImportClient();
  const manager = new AgentManager({
    clients: { codex: client, claude: new TestAgentClient("claude") },
    registry: storage,
    logger,
  });
  const importThread = (providerHandleId = "thread-import-cache") =>
    manager.importProviderSession({
      provider: "codex",
      providerHandleId,
      cwd,
      workspaceId: "import",
    });
  return { cwd, storage, client, manager, importThread };
}

test.each(["incomplete", "unavailable"] as const)(
  "import cache refreshes once when the first catalog is %s",
  async (firstCatalog) => {
    const { client, importThread } = await createImportCacheFixture();
    client.firstCatalog = firstCatalog;
    client.recordedModel = "gpt-5.2-codex";
    const agent = await importThread();
    expect(agent.config.model).toBe("gpt-5.2-codex");
    expect(agent.config.defaultModelId).toBeUndefined();
    expect(client.reads).toEqual([false, true]);
  },
);

test("import cache accepts a reasoning-only native reading", async () => {
  const { client, importThread } = await createImportCacheFixture();
  client.recordedModel = null;
  const agent = await importThread();
  expect(agent.config.model).toBe("gpt-5.4");
  expect(agent.config.defaultModelId).toBe("gpt-5.4");
  expect(client.reads).toEqual([false]);
});

test("import cache forgets the fallback after an explicit model change", async () => {
  const { storage, manager, importThread } = await createImportCacheFixture();
  const agent = await importThread();
  expect(toAgentPayload(agent).defaultModelId).toBe("gpt-5.4");
  await manager.setAgentModel(agent.id, "gpt-5.2-codex");
  await manager.setAgentModel(agent.id, "gpt-5.4");
  await manager.flush();
  expect(toAgentPayload(agent).defaultModelId).toBeUndefined();
  expect((await storage.get(agent.id))?.config?.defaultModelId).toBeUndefined();
});

test("import cache forgets the fallback when a profile switch changes providers", async () => {
  const { cwd, storage, manager, importThread } = await createImportCacheFixture();
  const agent = await importThread();
  const switched = await manager.switchAgentProfile(agent.id, {
    config: { ...agent.config, provider: "claude", cwd },
    reason: "quota",
    carriedContextChars: 0,
  });
  expect(switched.provider).toBe("claude");
  expect(toAgentPayload(switched).defaultModelId).toBeUndefined();
  expect((await storage.get(agent.id))?.config?.defaultModelId).toBeUndefined();
});

test("import cache forgets the fallback after an explicit reasoning change", async () => {
  const { storage, manager, importThread } = await createImportCacheFixture();
  const agent = await importThread();
  await manager.setAgentThinkingOption(agent.id, "high");
  await manager.flush();
  expect((await storage.get(agent.id))?.config?.thinkingOptionId).toBe("high");
  expect(toAgentPayload(agent).defaultModelId).toBeUndefined();
  expect((await storage.get(agent.id))?.config?.defaultModelId).toBeUndefined();
});

test("import cache refreshes only a fallback when reopening an archived import", async () => {
  const { cwd, storage, client, manager, importThread } = await createImportCacheFixture();
  const fallback = await importThread("thread-fallback");
  const chosen = await importThread("thread-chosen");
  const sameModel = await importThread("thread-same-model");
  const noModel = await importThread("thread-no-model");
  await manager.setAgentThinkingOption(chosen.id, "high");
  await manager.flush();
  for (const agent of [fallback, chosen, sameModel, noModel]) {
    await manager.archiveSnapshot(agent.id, new Date().toISOString());
  }
  const readsBefore = client.settingsReads;
  client.recordedModel = "gpt-5.2-codex";
  const reopen = async (agent: ManagedAgent) => {
    const persistence = (await storage.get(agent.id))?.persistence;
    if (!persistence) throw new Error("Archived import has no native session");
    const result = await importProviderSession({
      request: {
        provider: "codex",
        providerHandleId: persistence.sessionId,
        cwd,
        requestId: "import",
      },
      workspaceProvisioning: {
        async runInImportWorkspace(input, operation) {
          const workspace = createPersistedWorkspaceRecord({
            workspaceId: "import",
            projectId: "fixture-project",
            cwd: input.cwd,
            kind: "directory",
            displayName: "Import fixture",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          });
          return { value: await operation(workspace), createdWorkspace: null };
        },
      },
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    return result.snapshot;
  };
  const restoredFallback = await reopen(fallback);
  const restoredChosen = await reopen(chosen);
  client.recordedModel = "gpt-5.4";
  const restoredSame = await reopen(sameModel);
  client.recordedModel = null;
  const restoredNoModel = await reopen(noModel);
  expect(restoredFallback.id).toBe(fallback.id);
  expect(restoredChosen.id).toBe(chosen.id);
  expect(restoredFallback.config.model).toBe("gpt-5.2-codex");
  expect(restoredFallback.config.defaultModelId).toBeUndefined();
  expect(restoredChosen.config.model).toBe("gpt-5.4");
  expect(restoredChosen.config.thinkingOptionId).toBe("high");
  for (const restored of [restoredSame, restoredNoModel]) {
    expect(restored.config.model).toBe("gpt-5.4");
    expect(restored.config.defaultModelId).toBe("gpt-5.4");
    expect(restored.config.thinkingOptionId).toBeUndefined();
  }
  expect(client.settingsReads - readsBefore).toBe(3);
});

test("a thread brought in from a folder stays in its asking mode and takes permission answers only from the owner until he lifts the hold", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-hold-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const answers: AgentPermissionResponse[] = [];
  let mode = "default";

  class HeldSession extends TestAgentSession {
    override async getCurrentMode() {
      return mode;
    }
    override async setMode(next: string): Promise<void> {
      mode = next;
    }
    override async respondToPermission(_requestId: string, response: AgentPermissionResponse) {
      answers.push(response);
    }
  }
  class HeldClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HeldSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new HeldClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      importHold: { since: "2026-12-08T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000901",
    { workspaceId: undefined },
  );
  const allow = (): AgentPermissionResponse => ({
    behavior: "allow",
    updatedPermissions: [
      {
        type: "addRules",
        rules: [{ toolName: "Bash" }],
        behavior: "allow",
        destination: "projectSettings",
      },
    ],
  });
  // Each row is one way to leave the asking mode or approve a step, tried while held and after.
  const rows = [
    {
      name: "a mode change from any caller",
      attempt: () => manager.setAgentMode(agent.id, "full-access"),
    },
    {
      name: "an answer from an agent",
      attempt: (i: number) =>
        manager.respondToPermission(agent.id, `agent-${i}`, allow(), { ownerAdmitted: false }),
    },
  ];

  for (const [i, row] of rows.entries()) {
    await expect(row.attempt(i), row.name).rejects.toThrow(ImportHoldError);
  }
  expect(mode).toBe("default");
  expect(answers).toEqual([]);
  // The owner's own answer goes through, without its rule changes.
  await manager.respondToPermission(agent.id, "owner-1", allow(), { ownerAdmitted: true });
  expect(answers).toEqual([{ behavior: "allow" }]);
  // The hold is stored with the thread, so a restart keeps it.
  await manager.flush();
  await storage.flush();
  expect((await storage.get(agent.id))?.config?.importHold).toEqual({
    since: "2026-12-08T00:00:00.000Z",
    modeId: "default",
  });
  // Only the owner's acknowledgement lifts it; then every row is allowed again.
  await expect(manager.liftImportHold(agent.id, { acknowledged: false })).rejects.toThrow(
    ImportHoldError,
  );
  await manager.liftImportHold(agent.id, { acknowledged: true });
  for (const [i, row] of rows.entries()) await row.attempt(i + rows.length);
  expect(mode).toBe("full-access");
  expect(manager.getAgent(agent.id)?.config.importHold).toBeUndefined();
  // When it was brought in is stored for good, for its marker and the rule against file rewind.
  await manager.flush();
  await storage.flush();
  expect((await storage.get(agent.id))?.config?.importHoldLifted).toEqual({
    since: "2026-12-08T00:00:00.000Z",
    at: expect.any(String),
  });
});

test("a held thread refuses another sender's turn before Factory admission or skills refresh", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-held-order-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new SkillRefreshTestClient() },
    registry: storage,
    logger,
  });
  const refresh = vi.fn(async () => ({ refresh: null, complete: true }));
  manager.setSkillRefresher({ generation: () => 1, refresh });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      skillSnapshot: { capturedAt: "launch", provider: "codex", skills: [] },
      importHold: { since: "2026-12-08T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000903",
    { workspaceId: undefined },
  );
  // Make it a Factory thread, so a turn would first ask Factory for its runner.
  manager["factoryProjects"].set(agent.id, null);
  const factoryRunner = vi.spyOn(
    manager as unknown as { factoryHostRunner: () => unknown },
    "factoryHostRunner",
  );

  await expect(manager.runAgent(agent.id, "from another thread")).rejects.toThrow(ImportHoldError);
  expect(factoryRunner).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

test("lifting a hold is saved before it counts, and reaches the live session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-lift-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const lifts: unknown[] = [];

  class HeldSession extends TestAgentSession {
    liftImportHold(lifted: unknown): void {
      lifts.push(lifted);
    }
  }
  class HeldClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HeldSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new HeldClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      importHold: { since: "2026-12-08T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000902",
    { workspaceId: undefined },
  );
  await manager.flush();

  // A save that fails leaves the thread held, so the owner can try again.
  const saveStarted = deferred<void>();
  const finishSave = deferred<void>();
  const save = vi.spyOn(storage, "applySnapshot").mockImplementationOnce(async () => {
    saveStarted.resolve();
    await finishSave.promise;
    throw new Error("disk full");
  });
  const lift = manager
    .liftImportHold(agent.id, { acknowledged: true })
    .catch((error: unknown) => error);
  await saveStarted.promise;
  try {
    await expect(manager.runAgent(agent.id, "From another sender")).rejects.toThrow(
      ImportHoldError,
    );
  } finally {
    finishSave.resolve();
    await lift;
  }
  expect(await lift).toEqual(new Error("disk full"));
  expect(manager.getAgent(agent.id)?.config.importHold).toBeDefined();
  expect(manager.getAgent(agent.id)?.config.importHoldLifted).toBeUndefined();
  expect(lifts).toEqual([]);
  await expect(manager.setAgentMode(agent.id, "full-access")).rejects.toThrow(ImportHoldError);

  // A save that succeeds is on disk when the lift returns, and the live session is told.
  save.mockRestore();
  const queuedSnapshot = { ...agent, config: { ...agent.config } };
  await manager.liftImportHold(agent.id, { acknowledged: true });
  await storage.applySnapshot(queuedSnapshot);
  expect((await storage.get(agent.id))?.config?.importHold).toBeUndefined();
  expect((await storage.get(agent.id))?.config?.importHoldLifted).toMatchObject({
    since: "2026-12-08T00:00:00.000Z",
  });
  expect(lifts).toEqual([expect.objectContaining({ since: "2026-12-08T00:00:00.000Z" })]);
});

test("importProviderSession imports the selected session without listing and publishes ready state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-session-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const events: AgentManagerEvent[] = [];

  class ImportClient extends TestAgentClient {
    listCalls = 0;
    importInput: unknown = null;
    importLaunchContext: AgentLaunchContext | undefined;

    async listImportableSessions() {
      this.listCalls += 1;
      return [];
    }

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      this.importInput = input;
      this.importLaunchContext = context.launchContext;
      return {
        session,
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [
          {
            item: { type: "user_message" as const, text: "Trace provider imports" },
            timestamp: "2026-01-02T00:00:00.000Z",
          },
          {
            item: { type: "assistant_message" as const, text: "Done" },
            timestamp: "2026-01-02T00:00:01.000Z",
          },
          {
            item: {
              type: "tool_call" as const,
              callId: "large-shell-result",
              name: "shell",
              status: "completed" as const,
              error: null,
              detail: {
                type: "shell" as const,
                command: "print output",
                output: "x".repeat(1024 * 1024),
                exitCode: 0,
              },
            },
            timestamp: "2026-01-02T00:00:02.000Z",
          },
        ],
        providerSubagentEvents: [
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "upsert" as const,
              id: "thread-child",
              title: "Imported child",
              status: "completed" as const,
            },
          },
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "timeline" as const,
              id: "thread-child",
              item: { type: "assistant_message" as const, text: "Child result" },
            },
          },
        ],
      };
    }
  }

  const client = new ImportClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  manager.subscribe((event) => events.push(event), { replayState: false });

  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
  });

  expect(client.listCalls).toBe(0);
  expect(client.importInput).toEqual({ providerHandleId: "thread-selected", cwd: workdir });
  expect(client.importLaunchContext).toEqual({
    agentId: imported.id,
    env: {
      PASEO_AGENT_ID: imported.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
  expect(imported.lifecycle).toBe("idle");
  expect(imported.historyPrimed).toBe(true);
  expect(manager.getTimeline(imported.id)).toEqual([
    { type: "user_message", text: "Trace provider imports" },
    { type: "assistant_message", text: "Done" },
    limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "large-shell-result",
      name: "shell",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "print output",
        output: "x".repeat(1024 * 1024),
        exitCode: 0,
      },
    }),
  ]);
  expect(manager.listProviderSubagents(imported.id)).toEqual([
    expect.objectContaining({ id: "thread-child", title: "Imported child", status: "completed" }),
  ]);
  expect(manager.fetchProviderSubagentTimeline(imported.id, "thread-child").rows).toEqual([
    expect.objectContaining({ item: { type: "assistant_message", text: "Child result" } }),
  ]);
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({
    type: "agent_state",
    agent: {
      id: imported.id,
      lifecycle: "idle",
      persistence: { nativeHandle: "thread-selected" },
    },
  });
  expect((await storage.get(imported.id))?.title).toBe("Trace provider imports");
});

test.each([
  { cleanupFailure: "timeline deletion", remainingTimelineRows: 1 },
  { cleanupFailure: "record read", remainingTimelineRows: 0 },
])(
  "a late import save failure rolls back despite a failed $cleanupFailure",
  async ({ cleanupFailure, remainingTimelineRows }) => {
    // The import's caller removes the workspace it made for a failed import; a thread
    // still loaded would be saved into it later and hold the conversation for good.
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-save-fails-"));
    const agentId = "00000000-0000-4000-8000-0000000001f1";
    const retryId = "00000000-0000-4000-8000-0000000001f2";
    const saveError = new Error("Could not finish the first snapshot");
    class FirstSaveFails extends AgentStorage {
      failNext = true;
      override async applySnapshot(...args: Parameters<AgentStorage["applySnapshot"]>) {
        await super.applySnapshot(...args);
        if (this.failNext) {
          this.failNext = false;
          throw saveError;
        }
      }

      override async get(id: string) {
        if (id === agentId && !this.failNext && cleanupFailure === "record read") {
          throw new Error("Could not read the failed import's record");
        }
        return super.get(id);
      }
    }
    class ImportTimelineStore extends RecordingTimelineStore {
      override async deleteAgent(id: string) {
        if (id === agentId && cleanupFailure === "timeline deletion") {
          throw new Error("Could not delete the failed import's timeline");
        }
        await super.deleteAgent(id);
      }
    }
    const timeline = new ImportTimelineStore();
    const storage = new FirstSaveFails(join(workdir, "agents"), logger);
    let closedSessions = 0;
    class ImportedSession extends TestAgentSession {
      override async close(): Promise<void> {
        closedSessions += 1;
      }
    }
    class ImportClient extends TestAgentClient {
      async importSession(input: ImportProviderSessionInput) {
        return {
          session: new ImportedSession({ provider: "codex", cwd: workdir }),
          config: { provider: "codex" as const, cwd: workdir },
          persistence: {
            provider: "codex" as const,
            sessionId: input.providerHandleId,
            nativeHandle: input.providerHandleId,
            metadata: { provider: "codex", cwd: workdir },
          },
          timeline: [
            {
              item: { type: "user_message" as const, text: "Imported conversation" },
              timestamp: "2026-01-02T00:00:00.000Z",
            },
          ],
        };
      }
    }
    const manager = new AgentManager({
      clients: { codex: new ImportClient() },
      registry: storage,
      durableTimelineStore: timeline,
      idFactory: () => (storage.failNext ? agentId : retryId),
      resolvePaseoToolPolicy: () => ({ disabledTools: ["list_agents"] }),
      logger,
    });
    const request = {
      provider: "codex" as const,
      providerHandleId: "thread-save-fails",
      cwd: workdir,
      workspaceId: "ws-import",
    };

    const events: AgentManagerEvent[] = [];
    const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });
    await expect(manager.importProviderSession(request)).rejects.toBe(saveError);
    unsubscribe();
    expect(manager.listAgents()).toEqual([]);
    expect(closedSessions).toBe(1);
    expect(manager.getPaseoToolPolicy(agentId)).toBeUndefined();
    expect(await timeline.getCommittedRows(agentId)).toHaveLength(remainingTimelineRows);
    expect(await storage.list()).toEqual([]);
    expect(events.filter((event) => event.type === "agent_removed")).toEqual([
      { type: "agent_removed", agentId, workspaceId: request.workspaceId, internal: false },
    ]);

    // Bringing it in again gives one thread, and closing everything, as shutdown does, saves only that one.
    const imported = await manager.importProviderSession(request);
    expect(manager.listAgents().map((agent) => agent.id)).toEqual([imported.id]);
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    expect((await storage.list()).map((record) => record.id)).toEqual([imported.id]);
  },
);

test("reloadAgentSession passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-context-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReloadCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    lastCreateLaunchContext: AgentLaunchContext | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastCreateLaunchContext = launchContext;
      return new TestAgentSession(config);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new TestAgentSession(merged);
    }
  }

  const client = new ReloadCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000108",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastCreateLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });

  expect(client.lastResumeLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("reloadAgentSession preserves timeline and does not force history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryProbeSession extends TestAgentSession {
    constructor(
      config: AgentSessionConfig,
      private readonly historyText: string | null,
    ) {
      super(config);
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      if (!this.historyText) {
        return;
      }
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: this.historyText },
      };
    }
  }

  class HistoryProbeClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryProbeSession(config, null);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new HistoryProbeSession(merged, "history replay from provider");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryProbeClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "keep this timeline in memory",
  });
  await manager.hydrateTimelineFromProvider(snapshot.id);
  const beforeReload = manager.getTimeline(snapshot.id);
  expect(beforeReload).toHaveLength(1);

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });
  const afterReload = manager.getTimeline(snapshot.id);
  expect(afterReload).toEqual(beforeReload);

  // If reload resets historyPrimed, this would replay provider history and append another item.
  await manager.hydrateTimelineFromProvider(snapshot.id);
  const afterHydrate = manager.getTimeline(snapshot.id);
  expect(afterHydrate).toEqual(beforeReload);
});

test("reloadAgentSession clears provider children before rehydrating from disk", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000116",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "stale-child", title: "Stale child", status: "running" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));

  await manager.reloadAgentSession(snapshot.id, undefined, { rehydrateFromDisk: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([]);
});

test("reloadAgentSession terminalizes running provider children when preserving history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-hot-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "running-child", title: "Running child", status: "running" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));

  await manager.reloadAgentSession(snapshot.id);

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({ id: "running-child", status: "canceled" }),
  ]);
});

test("hydrateTimelineFromProvider restores and broadcasts provider children from session history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-history-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let session: TestAgentSession | undefined;
  class ProviderChildHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "provider_subagent",
        provider: "codex",
        event: {
          type: "upsert",
          id: "restored-child",
          title: "Restored child",
          status: "running",
        },
      };
    }
  }
  class ProviderChildHistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      session = new ProviderChildHistorySession(config);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildHistoryClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000117",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), {
    agentId: snapshot.id,
    replayState: false,
  });

  await storage.applySnapshot(manager.getAgent(snapshot.id)!);
  const record = (await storage.get(snapshot.id))!;
  await storage.upsert({ ...record, archivedAt: new Date().toISOString() });
  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true, broadcast: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({
      id: "restored-child",
      parentAgentId: snapshot.id,
      title: "Restored child",
      status: "running",
    }),
  ]);
  expect(manager.listProviderSubagentActivity()).toEqual([
    expect.objectContaining({
      id: "restored-child",
      parentAgentId: snapshot.id,
    }),
  ]);
  expect(events).toContainEqual({
    type: "provider_subagent",
    event: {
      type: "upsert",
      subagent: expect.objectContaining({
        id: "restored-child",
        parentAgentId: snapshot.id,
      }),
    },
  });
  expect(manager.getRestartImpact().agents).toEqual([]);

  const liveChild = (status: "running" | "completed") => {
    session!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "restored-child", title: "Restored child", status },
    });
  };
  liveChild("running");
  expect(manager.getRestartImpact().agents).toEqual([
    { id: `${snapshot.id}/restored-child`, title: "Restored child", status: "running" },
  ]);
  liveChild("completed");
  expect(manager.getRestartImpact().agents).toEqual([]);
  await manager.flush();
  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });
  expect(manager.getProviderSubagent(snapshot.id, "restored-child")?.status).toBe("completed");
  await storage.flush();
});

test("force provider hydration removes children absent from current history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-force-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let session: TestAgentSession | null = null;
  class ProviderChildForceClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      session = new TestAgentSession(config);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildForceClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000118",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  session?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "removed-by-rewind", status: "completed" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), {
    agentId: snapshot.id,
    replayState: false,
  });

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true, broadcast: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([]);
  expect(events).toContainEqual({
    type: "provider_subagent",
    event: {
      type: "remove",
      parentAgentId: snapshot.id,
      subagentId: "removed-by-rewind",
    },
  });
});

test("reloadAgentSession preserves current title when config title is unset", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-title-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.setTitle(snapshot.id, "Generated title");

  const beforeReload = await storage.get(snapshot.id);
  expect(beforeReload?.title).toBe("Generated title");
  expect(beforeReload?.config?.title).toBeUndefined();

  await manager.reloadAgentSession(snapshot.id);

  const afterReload = await storage.get(snapshot.id);
  expect(afterReload?.title).toBe("Generated title");
  expect(afterReload?.config?.title).toBeUndefined();
});

test("setTitle bumps updatedAt and persists title in the same snapshot write", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-title-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const before = await storage.get(snapshot.id);
  expect(before).not.toBeNull();

  await manager.setTitle(snapshot.id, "Generated title");

  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Generated title");
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  expect(live!.updatedAt.getTime()).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("a generated title replaces only the provisional title, so a rename made meanwhile wins", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-generated-title-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000129",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  // The first message's placeholder title also waits behind a rename queued before it.
  const typed = manager.updateAgentMetadata(snapshot.id, { title: "typed first" });
  const placeholder = manager.setTitleIfUnset(snapshot.id, "Please rename the workspaces");
  await typed;
  expect(await placeholder).toBe(false);
  expect((await storage.get(snapshot.id))?.title).toBe("typed first");
  await manager.setTitle(snapshot.id, "Please rename the workspaces automatically and");

  // A rename and the generated name race; the rename is queued first.
  const rename = manager.updateAgentMetadata(snapshot.id, { title: "renaming tabs" });
  const generated = manager.replaceTitleIfUnchanged(
    snapshot.id,
    "Please rename the workspaces automatically and",
    "Workspace auto-naming",
  );
  await rename;
  expect(await generated).toBe(false);
  expect((await storage.get(snapshot.id))?.title).toBe("renaming tabs");

  expect(
    await manager.replaceTitleIfUnchanged(snapshot.id, "renaming tabs", "Workspace auto-naming"),
  ).toBe(true);
  expect((await storage.get(snapshot.id))?.title).toBe("Workspace auto-naming");
});

test("a workspace whose only thread was never messaged still holds another thread", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-other-thread-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000130",
  });
  // Like an imported thread: stored in the workspace with no message timestamp.
  const imported = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "workspace-1",
  });
  expect((await storage.get(imported.id))?.lastUserMessageAt ?? null).toBeNull();

  expect(await manager.hasOtherAgentInWorkspace("workspace-1", "new-thread")).toBe(true);
  expect(await manager.hasOtherAgentInWorkspace("workspace-1", imported.id)).toBe(false);
  await manager.closeAgent(imported.id);
  expect(await manager.hasOtherAgentInWorkspace("workspace-1", "new-thread")).toBe(true);
});

test("updateAgentMetadata bumps updatedAt for stored agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stored-metadata-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(snapshot.id);

  const closed = await storage.get(snapshot.id);
  expect(closed).not.toBeNull();
  const before = { ...closed!, labels: { surface: "mobile" } };
  await storage.upsert(before);
  expect(manager.getAgent(snapshot.id)).toBeNull();

  const upsertSpy = vi.spyOn(storage, "upsert");

  await manager.updateAgentMetadata(snapshot.id, {
    title: "Stored title",
    labels: { role: "worker" },
  });

  expect(upsertSpy).toHaveBeenCalledTimes(1);
  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Stored title");
  expect(after?.labels).toEqual({ surface: "mobile", role: "worker" });
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("persists live mode, model, and thinking changes without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentMode(snapshot.id, "build");
  await manager.setAgentModel(snapshot.id, "gpt-5.4");
  await manager.setAgentThinkingOption(snapshot.id, "high");
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted).not.toBeNull();
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.model).toBe("gpt-5.4");
  expect(persisted?.config?.thinkingOptionId).toBe("high");
  expect(persisted?.runtimeInfo?.modeId).toBe("build");
  expect(persisted?.runtimeInfo?.model).toBe("gpt-5.4");
});

test("model changes persist the resolved thinking and fresh provider handle before another turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-model-selection-"));
  class ModelSession extends TestAgentSession {
    selection = { model: "source", thinkingOptionId: "medium" as string | undefined };
    async setModel(model: string | null) {
      this.selection = { model: model ?? "default", thinkingOptionId: undefined };
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: null,
      });
    }
    describePersistence() {
      return { provider: "codex" as const, sessionId: this.id, metadata: { ...this.selection } };
    }
  }
  class ModelClient extends TestAgentClient {
    async createSession(config: AgentSessionConfig) {
      return new ModelSession(config);
    }
  }
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ModelClient() },
    registry: storage,
    logger,
  });
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "source", thinkingOptionId: "medium" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.setAgentModel(agent.id, "target");
    await manager.flush();
    const stored = await storage.get(agent.id);
    expect(stored?.config?.model).toBe("target");
    expect(stored?.config?.thinkingOptionId).toBeUndefined();
    expect(stored?.persistence?.metadata?.model).toBe("target");
    expect(stored?.persistence?.metadata?.thinkingOptionId).toBeUndefined();
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("later explicit config mutations win over events emitted by earlier mutations", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-config-mutation-order-"));
  class ConfigMutationSession extends TestAgentSession {
    async setModel(): Promise<void> {
      this.pushEvent({
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "model changed" },
      });
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: "low",
      });
    }

    async setThinkingOption(): Promise<void> {}
  }
  class ConfigMutationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ConfigMutationSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ConfigMutationClient() },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      thinkingOptionId: "off",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentModel(snapshot.id, "gpt-5.4");
  await manager.setAgentThinkingOption(snapshot.id, "high");
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("high");
});

test("setAgentThinkingOption adopts the session's effective clamped level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-clamp-"));
  class ClampingSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo() {
      return {
        ...(await super.getRuntimeInfo()),
        thinkingOptionId: "high",
      };
    }
  }
  class ClampingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ClampingSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ClampingClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentThinkingOption(snapshot.id, "medium");
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.runtimeInfo?.thinkingOptionId).toBe("high");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("high");
});

test("setAgentThinkingOption surfaces a failed state read and keeps the previous level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-read-failure-"));
  class UnreadableStateSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo(): Promise<never> {
      throw new Error("state unavailable");
    }
  }
  class UnreadableStateClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnreadableStateSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new UnreadableStateClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.setAgentThinkingOption(snapshot.id, "medium")).rejects.toThrow(
    "state unavailable",
  );
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("low");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("low");
});

test("session config drift events update state through the stream channel", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-session-config-events-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;
  class ConfigEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ConfigEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );
  const streams: AgentStreamEvent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") {
        streams.push(event.event);
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  capturedSession?.pushEvent({
    type: "mode_changed",
    provider: "codex",
    currentModeId: "build",
    availableModes: [
      { id: "plan", label: "Plan" },
      { id: "build", label: "Build" },
    ],
  });
  capturedSession?.pushEvent({
    type: "model_changed",
    provider: "codex",
    runtimeInfo: {
      provider: "codex",
      sessionId: capturedSession.id,
      model: "gpt-5.4",
      modeId: "build",
      thinkingOptionId: "low",
    },
  });
  capturedSession?.pushEvent({
    type: "thinking_option_changed",
    provider: "codex",
    thinkingOptionId: "high",
  });
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.currentModeId).toBe("build");
  expect(agent?.config.modeId).toBe("build");
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.availableModes).toEqual([
    { id: "plan", label: "Plan" },
    { id: "build", label: "Build" },
  ]);
  expect(agent?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    modeId: "build",
    thinkingOptionId: "high",
  });
  expect(streams.map((event) => event.type)).toEqual([]);

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.modeId).toBe("build");
});

test("setLabels merges and persists labels", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-labels-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Label test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setLabels(snapshot.id, { surface: "mobile" });
  await manager.setLabels(snapshot.id, { phase: "1a" });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.labels).toEqual({
    surface: "mobile",
    phase: "1a",
  });
});

test("setLabels saves and broadcasts a retry of a write whose save failed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-retry-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const labelStates: Record<string, string>[] = [];
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.flush();
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state") labelStates.push({ ...event.agent.labels });
      },
      { replayState: false },
    );
    const writeFailure = vi
      .spyOn(storage, "applySnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(manager.setLabels(snapshot.id, { team: "infra" })).rejects.toThrow("disk full");
    writeFailure.mockRestore();

    await manager.setLabels(snapshot.id, { team: "infra" });

    expect((await storage.get(snapshot.id))?.labels).toEqual({ team: "infra" });
    expect(labelStates.at(-1)).toEqual({ team: "infra" });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// Other windows learn labels only from a broadcast. A save that persists the live agent without
// emitting it (appendTimelineItem, a thread_started persist, a quota reserve advance) between the
// failed write and its retry makes the retry look stored; it must still be broadcast.
test("setLabels broadcasts a retry whose failed write was later saved without a broadcast", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-retry-silent-save-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const labelStates: Record<string, string>[] = [];
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.flush();
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state") labelStates.push({ ...event.agent.labels });
      },
      { replayState: false },
    );
    const writeFailure = vi
      .spyOn(storage, "applySnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(manager.setLabels(snapshot.id, { team: "infra" })).rejects.toThrow("disk full");
    writeFailure.mockRestore();
    await manager.appendTimelineItem(snapshot.id, { type: "assistant_message", text: "working" });
    expect((await storage.get(snapshot.id))?.labels).toEqual({ team: "infra" });

    await manager.setLabels(snapshot.id, { team: "infra" });

    expect(labelStates.at(-1)).toEqual({ team: "infra" });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A writer on another lane (updateUsageLimitHold, clearQuotaPause) saves a whole record it read
// while a label save was still queued, so its write puts the old labels back after the label save
// lands. A resend of the labels must not be skipped while that write is still pending.
test("setLabels saves a resent label while an older record write for the agent is queued", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-queued-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.flush();
    const writes = storage as unknown as {
      writeRecord(record: StoredAgentRecord): Promise<void>;
    };
    const writeRecord = writes.writeRecord.bind(storage);
    const held: Array<() => void> = [];
    const hold = vi.spyOn(writes, "writeRecord").mockImplementation(async (record) => {
      await new Promise<void>((resolve) => held.push(resolve));
      await writeRecord(record);
    });
    const labelWrite = manager.setLabels(snapshot.id, { team: "infra" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const holdWrite = manager.updateUsageLimitHold(snapshot.id, () => ({
      stoppedAt: new Date().toISOString(),
      attempts: 0,
    }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    held[0]();
    await labelWrite;
    await vi.waitFor(() => expect(held).toHaveLength(2));
    hold.mockRestore();

    const resend = manager.setLabels(snapshot.id, { team: "infra" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    held[1]();
    await Promise.all([resend, holdWrite]);
    await manager.flush();

    expect((await storage.get(snapshot.id))?.labels).toEqual({ team: "infra" });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// markAgentUnread changes the live agent's attention before a save that can fail, and broadcasts
// only after that save. Skipping a resend of an applied label would leave storage and other
// windows on the old attention until some later save and broadcast.
test("setLabels does not skip a resend while a failed attention change has not been broadcast", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-failed-save-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const states: Array<{ requiresAttention: boolean; labels: Record<string, string> }> = [];
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state")
          states.push({
            requiresAttention: event.agent.attention.requiresAttention,
            labels: { ...event.agent.labels },
          });
      },
      { replayState: false },
    );
    const saveFailure = vi
      .spyOn(storage, "applySnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(manager.markAgentUnread(snapshot.id)).rejects.toThrow("disk full");
    saveFailure.mockRestore();
    expect(manager.getAgent(snapshot.id)?.attention.requiresAttention).toBe(true);
    expect(states).toEqual([]);

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    expect(states.at(-1)?.requiresAttention).toBe(true);
    expect((await storage.get(snapshot.id))?.requiresAttention).toBe(true);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A whole-record writer in another lane (the usage-limit hold) reads the stored record while the
// attention change's save is on disk and writes it back after it. No save failed; the resend saves
// the live agent because storage is not what a save would write.
test("a label resend repairs an attention change a stale record write put back", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-stale-writer-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();
    const internal = storage as unknown as { writeRecord: (r: StoredAgentRecord) => Promise<void> };
    const realWrite = internal.writeRecord.bind(storage);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const attentionWriting = new Promise<void>((resolve) => (entered = resolve));
    const slow = vi
      .spyOn(internal, "writeRecord")
      .mockImplementationOnce(async (record: StoredAgentRecord) => {
        entered();
        await gate;
        return realWrite(record);
      });
    const markUnread = manager.markAgentUnread(snapshot.id);
    await attentionWriting;
    // The attention save is on disk; the hold update reads the record and queues a write of it.
    const hold = manager.updateUsageLimitHold(snapshot.id, () => null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await markUnread;
    await hold;
    slow.mockRestore();
    await manager.flush();
    expect(manager.getAgent(snapshot.id)?.attention.requiresAttention).toBe(true);
    // The stale writer put the old attention back, with no failed save.
    expect((await storage.get(snapshot.id))?.requiresAttention).toBe(false);

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    expect((await storage.get(snapshot.id))?.requiresAttention).toBe(true);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A broadcast that saves nothing (as after a usage-hold or background-work update) leaves the
// stored record behind a failed save; only a save stores the live agent again.
test("a label resend still saves a failed attention change after a broadcast that saved nothing", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-quiet-broadcast-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();
    const saveFailure = vi
      .spyOn(storage, "applySnapshot")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(manager.markAgentUnread(snapshot.id)).rejects.toThrow("disk full");
    saveFailure.mockRestore();
    // A broadcast that does not save the live agent (usage hold cleared from the stored record).
    await manager.updateUsageLimitHold(snapshot.id, () => null);
    expect(manager.getAgent(snapshot.id)?.attention.requiresAttention).toBe(true);
    expect((await storage.get(snapshot.id))?.requiresAttention).toBe(false);

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    expect((await storage.get(snapshot.id))?.requiresAttention).toBe(true);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A journal append writes the sidecar before the record. When the record write then fails, the
// sidecar holds an entry whose append was refused until the next save rewrites it from the cache.
// A label resend must make that save, or a reload shows the refused entry.
test("a label resend repairs a journal sidecar whose record write failed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-journal-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();
    const recordPath = (storage as unknown as { pathById: Map<string, string> }).pathById.get(
      snapshot.id,
    )!;
    // A directory in place of the record file makes the record write fail after the sidecar.
    renameSync(recordPath, `${recordPath}.saved`);
    mkdirSync(recordPath);
    try {
      await expect(
        manager.appendJournal(snapshot.id, {
          entryId: "11111111-1111-4111-8111-111111111111",
          text: "Refused entry",
        }),
      ).rejects.toThrow();
    } finally {
      rmSync(recordPath, { recursive: true, force: true });
      renameSync(`${recordPath}.saved`, recordPath);
    }
    expect((await storage.get(snapshot.id))?.journal ?? []).toEqual([]);

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    const reloaded = new AgentStorage(storagePath, logger);
    expect((await reloaded.get(snapshot.id))?.journal ?? []).toEqual([]);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// The stored record a save builds shares nested objects with the live agent. An in-place edit of
// one of them changes the cached record too, so the skip must compare with what was written, not
// with the cached object, or a resend leaves the edit unsaved. What was written must also be judged
// when the main file is serialized: a journal write stores its sidecar first, and an edit made
// meanwhile reaches the main file.
test("a label resend saves a live change made in place on a shared object", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-in-place-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();
    const live = (
      manager as unknown as { agents: Map<string, { labels: Record<string, string> }> }
    ).agents.get(snapshot.id)!;
    live.labels.owner = "ops";

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    expect((await new AgentStorage(storagePath, logger).get(snapshot.id))?.labels).toEqual({
      team: "infra",
      owner: "ops",
    });

    // The label changes in place while a journal append's sidecar write is held, so the main file
    // stores the changed value; the change is then undone in place and a label resend arrives.
    const realWriteFile = fsPromises.writeFile.bind(fsPromises);
    let releaseSidecar!: () => void;
    const sidecarHeld = new Promise<void>((resolve) => (releaseSidecar = resolve));
    let sidecarEntered!: () => void;
    const sidecarWriting = new Promise<void>((resolve) => (sidecarEntered = resolve));
    const holdSidecar = vi
      .spyOn(fsPromises, "writeFile")
      .mockImplementation(async (...args: Parameters<typeof fsPromises.writeFile>) => {
        if (String(args[0]).includes("agent-journals")) {
          sidecarEntered();
          await sidecarHeld;
        }
        return realWriteFile(...args);
      });
    const append = manager.appendJournal(snapshot.id, {
      entryId: "22222222-2222-4222-8222-222222222222",
      text: "Progress",
    });
    await sidecarWriting;
    live.labels.owner = "infra-lead";
    releaseSidecar();
    await append;
    holdSidecar.mockRestore();
    live.labels.owner = "ops";

    await manager.setLabels(snapshot.id, { team: "infra" });
    await manager.flush();

    const reloaded = new AgentStorage(storagePath, logger);
    expect((await reloaded.get(snapshot.id))?.labels).toEqual({ team: "infra", owner: "ops" });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// The skip waits only for the written agent's queued saves, not for every agent's: a slow or stuck
// save of one agent must not hold another agent's label resend and that agent's lifecycle lane.
test("a label resend does not wait for another agent's queued save", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-other-agent-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const held: Array<() => void> = [];
  try {
    const slow = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const labelled = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.setLabels(labelled.id, { team: "infra" });
    await manager.flush();
    const writes = storage as unknown as {
      writeRecord(record: StoredAgentRecord): Promise<void>;
    };
    const writeRecord = writes.writeRecord.bind(storage);
    vi.spyOn(writes, "writeRecord").mockImplementation(async (record) => {
      if (record.id === slow.id) await new Promise<void>((resolve) => held.push(resolve));
      await writeRecord(record);
    });
    const slowWrite = manager.setLabels(slow.id, { phase: "saving" });
    await vi.waitFor(() => expect(held).toHaveLength(1));

    const resend = manager.setLabels(labelled.id, { team: "infra" }).then(() => "done");
    const outcome = await Promise.race([
      resend,
      new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 300)),
    ]);
    held[0]();
    await Promise.all([slowWrite, resend]);

    expect(outcome).toBe("done");
  } finally {
    for (const release of held) release();
    vi.restoreAllMocks();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// Old clients resend the open-tab label of sub-agent tabs, typically while those workers run. Every
// stream event moves the live agent's updatedAt without a save, so a skip that compares updatedAt
// never matches while a turn streams: each resend saves and broadcasts, and each broadcast makes
// every old window resend again. The production persistence hook is attached, as in bootstrap.
test("label resends to a streaming agent are neither saved nor broadcast", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-streaming-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    registry: storage,
    logger,
  });
  const detach = attachAgentStoragePersistence(logger, manager, storage);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await manager.setLabels(agent.id, { team: "infra" });
    const run = (async () => {
      for await (const _event of manager.streamAgent(agent.id, "work", {
        clientMessageId: "work",
      })) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await manager.flush();

    const internal = manager as unknown as {
      writeLabels: (...args: unknown[]) => Promise<unknown>;
    };
    const writeLabels = internal.writeLabels.bind(manager);
    let inLabelWrite = false;
    vi.spyOn(internal, "writeLabels").mockImplementation(async (...args: unknown[]) => {
      inLabelWrite = true;
      try {
        return await writeLabels(...args);
      } finally {
        inLabelWrite = false;
      }
    });
    let labelBroadcasts = 0;
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === agent.id && inLabelWrite)
          labelBroadcasts += 1;
      },
      { replayState: false },
    );
    for (let index = 0; index < 20; index += 1) {
      session.pushEvent({
        type: "timeline",
        provider: "codex",
        turnId: "active-turn-1",
        item: { type: "assistant_message", text: `chunk ${index}` },
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      await manager.setLabels(agent.id, { team: "infra" });
    }
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    expect(labelBroadcasts).toBe(0);

    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await run;
  } finally {
    detach();
    vi.restoreAllMocks();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// After a daemon restart the stored record is the one parsed from disk, not the object a save
// built. At most the first resend may save; later resends must match.
test("after a restart, label resends to a loaded agent save at most once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-label-resend-restart-"));
  const first = new AgentStorage(join(workdir, "agents"), logger);
  const before = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: first,
    logger,
  });
  const detachFirst = attachAgentStoragePersistence(logger, before, first);
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const detach = attachAgentStoragePersistence(logger, manager, storage);
  try {
    const created = await before.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-a",
    });
    await before.setLabels(created.id, { team: "infra" });
    for await (const _event of before.streamAgent(created.id, "hello", { clientMessageId: "m1" })) {
    }
    await before.flush();
    detachFirst();

    await storage.initialize();
    await ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    let broadcasts = 0;
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === created.id) broadcasts += 1;
      },
      { replayState: false },
    );
    for (let index = 0; index < 3; index += 1) {
      await manager.setLabels(created.id, { team: "infra" });
      await manager.flush();
    }
    expect(broadcasts).toBeLessThanOrEqual(1);
  } finally {
    detach();
    await manager.flush();
    await before.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A team pause that set its message only on saved and broadcast copies left the live agent without
// it, so the live agent's next save (here a label resend) erased it from storage and every window.
test("a label resend keeps a team-paused idle worker's pause message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-quota-stop-label-resend-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: SteeringTestSession[] = [];
  class QuotaClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new QuotaClient() },
    registry: storage,
    logger,
  });
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        profileLaunch: {
          profile: { id: "team", name: "Team", provider: "codex", maxWorkers: 1 },
          worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const idleChild = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    });
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "codex",
      code: "quota_exhausted",
      error: "Quota exhausted",
    });
    await vi.waitFor(async () =>
      expect((await storage.get(idleChild.id))?.lastError).toContain("Team paused"),
    );
    await manager.flush();
    expect(manager.getAgent(idleChild.id)?.lastError).toContain("Team paused");

    await manager.setLabels(idleChild.id, { [PARENT_AGENT_ID_LABEL]: root.id });
    await manager.flush();

    expect((await storage.get(idleChild.id))?.lastError).toContain("Team paused");
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("detachAgent removes relationship lifecycle labels from a live agent and emits state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [PARENT_SERVER_ID_LABEL]: "srv_remote",
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        team: "infra",
      },
      workspaceId: undefined,
    },
  );
  const emittedLabels: Array<Record<string, string>> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        emittedLabels.push(event.agent.labels);
      }
    },
    { agentId: child.id, replayState: false },
  );

  const result = await manager.detachAgent(child.id);
  await manager.flush();
  unsubscribe();

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(true);
  expect(result.record.labels).toEqual({ team: "infra" });
  expect(manager.getAgent(child.id)?.labels).toEqual({ team: "infra" });
  expect((await storage.get(child.id))?.labels).toEqual({ team: "infra" });
  expect(emittedLabels).toContainEqual({ team: "infra" });
});

test("detachAgent removes relationship lifecycle labels from a stored-only agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-stored-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        role: "reviewer",
      },
      workspaceId: undefined,
    },
  );
  await manager.closeAgent(child.id);

  const result = await manager.detachAgent(child.id);

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(false);
  expect(result.record.labels).toEqual({ role: "reviewer" });
  expect((await storage.get(child.id))?.labels).toEqual({ role: "reviewer" });

  // Put back, the stored record names exactly that parent, and no other can take it after.
  const attached = await manager.attachAgent(child.id, { agentId: parent.id });
  expect(attached.attached).toBe(true);
  expect((await storage.get(child.id))?.labels).toEqual({
    role: "reviewer",
    [PARENT_AGENT_ID_LABEL]: parent.id,
  });
  await expect(manager.attachAgent(child.id, { agentId: "another-thread" })).rejects.toMatchObject({
    code: "changed",
  });
  expect((await storage.get(child.id))?.labels?.[PARENT_AGENT_ID_LABEL]).toBe(parent.id);
});

test("archiveAgent does not cascade to a detached former child", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );

  await manager.detachAgent(child.id);
  await manager.archiveAgent(parent.id);

  expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
  expect((await storage.get(child.id))?.archivedAt).toBeFalsy();
});

test("runAgent persists finished attention and idle status without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-finished-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Finished attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.runAgent(snapshot.id, "say hello");
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastStatus).toBe("idle");
  expect(persisted?.requiresAttention).toBe(true);
  expect(persisted?.attentionReason).toBe("finished");
  expect(persisted?.attentionTimestamp).toEqual(expect.any(String));
});

test("archiveSnapshot clears persisted attention and normalizes running status", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  live!.lifecycle = "running";
  live!.attention = {
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date("2025-01-02T00:00:00.000Z"),
  };

  const archivedAt = "2025-01-03T00:00:00.000Z";
  const archivedRecord = await manager.archiveSnapshot(snapshot.id, archivedAt);

  expect(archivedRecord.archivedAt).toBe(archivedAt);
  expect(archivedRecord.lastStatus).toBe("closed");
  expect(archivedRecord.requiresAttention).toBe(false);
  expect(archivedRecord.attentionReason).toBeNull();
  expect(archivedRecord.attentionTimestamp).toBeNull();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.archivedAt).toBe(archivedAt);
  expect(persisted?.lastStatus).toBe("closed");
  expect(persisted?.requiresAttention).toBe(false);
  expect(persisted?.attentionReason).toBeNull();
  expect(persisted?.attentionTimestamp).toBeNull();
});

test("archiveSnapshot dispatches archived state for stored-only agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-dispatch-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored archive dispatch",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);

  const events: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === created.id) {
        events.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  await manager.archiveSnapshot(created.id, new Date().toISOString());

  expect(events.length).toBeGreaterThanOrEqual(1);
  const last = events[events.length - 1];
  expect(last.id).toBe(created.id);
  expect(last.lifecycle).toBe("closed");
});

test("markAgentUnread dispatches stored attention to every subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mark-unread-dispatch-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Stored unread dispatch" },
    undefined,
    { workspaceId: "workspace-1" },
  );
  await manager.closeAgent(created.id);

  const firstClientEvents: ManagedAgent[] = [];
  const secondClientEvents: ManagedAgent[] = [];
  for (const events of [firstClientEvents, secondClientEvents]) {
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === created.id) {
          events.push(event.agent);
        }
      },
      { replayState: false },
    );
  }

  await manager.markAgentUnread(created.id);

  for (const events of [firstClientEvents, secondClientEvents]) {
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: created.id,
      lifecycle: "closed",
      workspaceId: "workspace-1",
      attention: {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: expect.any(Date),
      },
    });
  }
  expect(await storage.get(created.id)).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: expect.any(String),
  });

  // Viewing the closed thread clears its attention without starting its provider.
  await manager.clearAgentAttention(created.id);
  expect(manager.getAgent(created.id)).toBeNull();
  expect(firstClientEvents.at(-1)).toMatchObject({
    id: created.id,
    lifecycle: "closed",
    attention: { requiresAttention: false },
  });
  expect(await storage.get(created.id)).toMatchObject({
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  });

  // A clear that arrives while the thread is resuming waits for the resume and clears the
  // loaded agent, rather than writing a stale record under it.
  await manager.markAgentUnread(created.id);
  const persistence = (await storage.get(created.id))!.persistence!;
  const resuming = manager.resumeAgentFromPersistence(persistence, undefined, created.id, {
    attention: {
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date(),
    },
  });
  await manager.clearAgentAttention(created.id);
  await resuming;
  expect(manager.getAgent(created.id)?.attention.requiresAttention).toBe(false);
  expect((await storage.get(created.id))?.requiresAttention).toBe(false);
  await manager.closeAgent(created.id);
});

test("reloadAgentSession cancels active run and resumes existing session once thread_started is observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DelayedPersistenceSession extends TestAgentSession {
    private persistenceReady = false;
    private delayedInterrupted = false;
    private releaseGate: (() => void) | null = null;
    private readonly gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
    private activeTurnId: string | null = null;

    constructor(
      config: AgentSessionConfig,
      private readonly stableSessionId: string,
      initiallyReady = false,
    ) {
      super(config);
      this.persistenceReady = initiallyReady;
    }

    override async startTurn(): Promise<{ turnId: string }> {
      this.delayedInterrupted = false;
      const turnId = `delayed-turn-${Date.now()}`;
      this.activeTurnId = turnId;
      // Push turn_started, then thread_started, then wait on gate
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.persistenceReady = true;
        this.pushEvent({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.stableSessionId,
        });
        await this.gate;
        if (this.delayedInterrupted) {
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "Interrupted",
            turnId,
          });
        } else {
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.persistenceReady ? this.stableSessionId : null,
        model: null,
        modeId: null,
      };
    }

    describePersistence() {
      if (!this.persistenceReady) {
        return null;
      }
      return {
        provider: this.provider,
        sessionId: this.stableSessionId,
      };
    }

    override async interrupt(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }

    async close(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }
  }

  class DelayedPersistenceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    createSessionCalls = 0;
    resumeSessionCalls = 0;
    private nextSessionNumber = 1;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const sessionId = `delayed-session-${this.nextSessionNumber++}`;
      this.createSessionCalls += 1;
      return new DelayedPersistenceSession(config, sessionId);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeSessionCalls += 1;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new DelayedPersistenceSession(merged, handle.sessionId, true);
    }
  }

  const client = new DelayedPersistenceClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000114",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  expect(snapshot.persistence).toBeNull();

  const stream = manager.streamAgent(snapshot.id, "hello");
  const first = await stream.next();
  expect(first.done).toBe(false);
  expect(first.value?.type).toBe("turn_started");

  // Wait for the thread_started event to propagate through subscribe
  // (it's a session-level event, not forwarded to the foreground stream)
  await vi.waitFor(() => {
    const active = manager.getAgent(snapshot.id);
    expect(active?.persistence?.sessionId).toBe("delayed-session-1");
  });

  const active = manager.getAgent(snapshot.id);
  expect(active?.lifecycle).toBe("running");

  const reloaded = await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "voice mode on",
  });

  expect(client.createSessionCalls).toBe(1);
  expect(client.resumeSessionCalls).toBe(1);
  expect(reloaded.persistence?.sessionId).toBe("delayed-session-1");

  // Drain stream after cancellation to ensure clean shutdown.
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }
});

test("fetchTimeline returns a bounded reset window when cursor epoch is stale", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-stale-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000118",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "one",
    text: "one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "two",
    text: "two",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "three",
    text: "three",
  });

  const baseline = manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 2,
  });
  expect(baseline.rows).toHaveLength(2);

  const result = manager.fetchTimeline(snapshot.id, {
    direction: "after",
    cursor: {
      epoch: "stale-epoch",
      seq: baseline.rows[baseline.rows.length - 1].seq,
    },
    limit: 1,
  });

  expect(result.reset).toBe(true);
  expect(result.staleCursor).toBe(true);
  expect(result.gap).toBe(false);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[result.rows.length - 1]?.seq).toBe(3);
  expect(result.hasOlder).toBe(true);

  const older = manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: result.epoch,
      seq: result.rows[0]?.seq ?? 0,
    },
    limit: 1,
  });

  expect(older.reset).toBe(false);
  expect(older.rows).toHaveLength(1);
  expect(older.rows[0]?.seq).toBe(2);
  expect(older.hasOlder).toBe(true);
});

test("getTimelineRows falls back to the in-memory timeline when no durable store is configured", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-rows-fallback-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000140",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row two",
  });

  await expect(manager.getTimelineRows(snapshot.id)).resolves.toEqual([
    {
      seq: 2,
      seqStart: 1,
      seqEnd: 2,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      collapsed: ["assistant_merge"],
      timestamp: expect.any(String),
      item: { type: "assistant_message", text: "row onerow two" },
    },
  ]);
});

test("getAgent does not expose committed history internals once manager owns the seam", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-boundary-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000138",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "user_message",
    text: "hello boundary",
    messageId: "msg-boundary-1",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "history stays behind manager",
  });

  const live = manager.getAgent(snapshot.id) as Record<string, unknown>;
  expect(live).not.toBeNull();
  expect("timeline" in live).toBe(false);
  expect("timelineRows" in live).toBe(false);
  expect("timelineNextSeq" in live).toBe(false);

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "user_message",
      text: "hello boundary",
      messageId: "msg-boundary-1",
    },
    {
      type: "assistant_message",
      text: "history stays behind manager",
    },
  ]);

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows.map((row) => row.seq)).toEqual([1, 2]);
});

test("streams coalesced assistant chunks and retains the projected message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provisional-timeline-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new StreamingAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const streamEvents: Array<{
    seq?: number;
    epoch?: string;
    eventType?: string;
    itemType?: string;
    text?: string;
  }> = [];
  manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream") {
        return;
      }
      streamEvents.push({
        seq: event.seq,
        epoch: event.epoch,
        eventType: event.event.type,
        itemType: event.event.type === "timeline" ? event.event.item.type : undefined,
        text:
          event.event.type === "timeline" && event.event.item.type === "assistant_message"
            ? event.event.item.text
            : undefined,
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  // The coalescer flushes the first chunk on the leading edge, so "final " ships
  // as its own event and "reply" follows on the trailing window. History retains
  // their complete projected assistant message.
  const assistantTimelineEvents = streamEvents.filter(
    (event) => event.itemType === "assistant_message",
  );
  expect(assistantTimelineEvents).toHaveLength(2);
  expect(assistantTimelineEvents[0]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "final ",
    seq: 1,
    epoch: expect.any(String),
  });
  expect(assistantTimelineEvents[1]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "reply",
    seq: 2,
    epoch: expect.any(String),
  });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "final reply",
    },
  ]);
  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(1);
  expect(fetched.rows[0]).toMatchObject({ seqStart: 1, seqEnd: 2 });
  expect(assistantTimelineEvents[0]?.epoch).toBe(fetched.epoch);
  expect(projectTimelineRows({ rows: fetched.rows, mode: "projected" }).map((e) => e.item)).toEqual(
    [
      {
        type: "assistant_message",
        text: "final reply",
      },
    ],
  );
});

test("fetchTimeline supports older-history pagination with before seq", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-before-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fourth",
    text: "fourth",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fifth",
    text: "fifth",
  });

  const result = await manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: manager.fetchTimeline(snapshot.id).epoch,
      seq: 5,
    },
    limit: 2,
  });

  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[1]?.seq).toBe(4);
  expect(result.hasOlder).toBe(true);
  expect(result.hasNewer).toBe(true);
});

test("does not trim committed history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-unbounded-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(3);
  expect(fetched.window.minSeq).toBe(1);
  expect(fetched.window.maxSeq).toBe(3);
});

test("hydrateTimeline preserves assistant chunk, reasoning, and tool timeline history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-canonical-assistant-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ChunkedAssistantHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk one " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk two" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: {
          type: "tool_call",
          callId: "call-history-1",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "echo hi",
            output: "hi\n",
            exitCode: 0,
          },
          error: null,
        },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "final answer" },
      };
    }
  }

  class ChunkedAssistantHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ChunkedAssistantHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000121",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    { type: "assistant_message", text: "chunk one chunk two" },
    { type: "reasoning", text: "internal" },
    {
      type: "tool_call",
      callId: "call-history-1",
      name: "shell",
      status: "completed",
      detail: {
        type: "shell",
        command: "echo hi",
        output: "hi\n",
        exitCode: 0,
      },
      error: null,
    },
    { type: "assistant_message", text: "final answer" },
  ]);
});

test("hydrateTimeline preserves reasoning between assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-reasoning-interleave-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReasoningInterleavedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "before reasoning " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal step" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "after reasoning" },
      };
    }
  }

  class ReasoningInterleavedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReasoningInterleavedHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReasoningInterleavedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000122",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "before reasoning ",
    },
    { type: "reasoning", text: "internal step" },
    { type: "assistant_message", text: "after reasoning" },
  ]);
});

test("createAgent fails when generated agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "not-a-uuid",
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent fails when explicit agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      "not-a-uuid",
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent persists provided title before returning", async () => {
  const agentId = "00000000-0000-4000-8000-000000000102";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Fix Login Bug",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.id).toBe(agentId);
  expect(snapshot.lifecycle).toBe("idle");

  const persisted = await storage.get(agentId);
  expect(persisted?.title).toBe("Fix Login Bug");
  expect(persisted?.id).toBe(agentId);
});

test("createAgent populates runtimeInfo after session creation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      modeId: "full-access",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo).toBeDefined();
  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.2-codex");
  expect(snapshot.runtimeInfo?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("runAgent refreshes runtimeInfo after completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.4");

  await manager.runAgent(snapshot.id, "hello");

  const refreshed = manager.getAgent(snapshot.id);
  expect(refreshed?.runtimeInfo?.model).toBe("gpt-5.2-codex");
});

test("waitForAgentEvent does not resolve idle until foreground turn is finalized", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-wait-coherence-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseTurnCompleted = deferred<void>();

  class SlowTerminalSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseTurnCompleted.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class SlowTerminalClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new SlowTerminalSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new SlowTerminalClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  const consumePromise = (async () => {
    for await (const _event of stream) {
      // Drain events so manager lifecycle progresses naturally.
    }
  })();

  // Wait for the turn to start
  await new Promise<void>((resolve) => setTimeout(resolve, 20));

  const waitPromise = manager.waitForAgentEvent(snapshot.id);

  // Should still be pending because turn_completed hasn't arrived
  const earlyResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(earlyResolution).toBe("pending");

  // Release the turn_completed event
  releaseTurnCompleted.resolve();
  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await consumePromise;
});

test("waitForAgentRunStart resolves while a foreground run is still only pending", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-fast-start-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const run = manager.streamAgent(snapshot.id, "fast");
  const drainRun = (async () => {
    for await (const _event of run) {
      // Drain the fast foreground turn.
    }
  })();

  await expect(manager.waitForAgentRunStart(snapshot.id)).resolves.toBeUndefined();

  await drainRun;
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("waitForAgentRunStart ignores a prior turn error while the next run starts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-error-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const retryStartEntered = deferred<void>();
  const releaseRetryStart = deferred<void>();

  class ErrorThenResumeSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      if (this.turnIdCounter === 1) {
        void (async () => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
          this.pushEvent({
            type: "turn_failed",
            provider: this.provider,
            turnId,
            error: "model at capacity",
          });
        })();
        return { turnId };
      }

      retryStartEntered.resolve();
      await releaseRetryStart.promise;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class ErrorThenResumeClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ErrorThenResumeSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ErrorThenResumeClient() },
    registry: storage,
    logger,
  });
  let agentId: string | null = null;

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = snapshot.id;

    await manager.runAgent(agentId, "fail").catch(() => undefined);
    expect(manager.getAgent(agentId)?.lifecycle).toBe("error");

    const dispatch = await startAgentRun(manager, agentId, "resume", logger);
    expect(dispatch.disposition).toBe("turn_started");
    const wait = manager.waitForAgentRunStart(agentId);
    let earlyResult: "pending" | "resolved" | "rejected" = "pending";
    void wait.then(
      () => {
        earlyResult = "resolved";
        return earlyResult;
      },
      () => {
        earlyResult = "rejected";
        return earlyResult;
      },
    );
    await retryStartEntered.promise;
    await Promise.resolve();

    expect(earlyResult).toBe("pending");
    releaseRetryStart.resolve();
    await expect(wait).resolves.toBeUndefined();
    await manager.waitForAgentEvent(agentId);
  } finally {
    releaseRetryStart.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun does not emit idle or resolve waiters between interrupted and replacement runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-run-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowFirstRunToEnd = deferred<void>();
  const allowSecondRunToEnd = deferred<void>();

  class ReplaceRunSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          await allowFirstRunToEnd.promise;
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "interrupted",
            turnId,
          });
        } else {
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      })();
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      allowFirstRunToEnd.resolve();
    }
  }

  class ReplaceRunClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReplaceRunSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReplaceRunClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      lifecycleUpdates.push(event.agent.lifecycle);
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const waitPromise = manager.waitForAgentEvent(snapshot.id);
  const secondRun = await manager.replaceAgentRun(snapshot.id, "second run");
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const prematureResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureResolution).toBe("pending");

  const runningIndexes = lifecycleUpdates.reduce<number[]>((indexes, status, index) => {
    if (status === "running") {
      indexes.push(index);
    }
    return indexes;
  }, []);
  expect(runningIndexes.length).toBeGreaterThanOrEqual(2);

  const firstReplacementRunningIndex = runningIndexes[1];
  expect(lifecycleUpdates.slice(0, firstReplacementRunningIndex).includes("idle")).toBe(false);

  allowSecondRunToEnd.resolve();

  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("replaceAgentRun stays running when a stale old terminal arrives before the replacement turn is current", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-stale-terminal-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const secondStartEntered = deferred<void>();
  const interruptStarted = deferred<void>();
  const allowInterruptToFinish = deferred<void>();
  const allowSecondStartToResolve = deferred<void>();
  const allowSecondTurnToComplete = deferred<void>();
  let capturedSession: StaleReplacementSession | null = null;

  class StaleReplacementSession extends TestAgentSession {
    private localTurnCounter = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.localTurnCounter}`;
      const turnNum = this.localTurnCounter;

      if (turnNum === 1) {
        setTimeout(() => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        }, 0);
        return { turnId };
      }

      secondStartEntered.resolve();
      await allowSecondStartToResolve.promise;
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await allowSecondTurnToComplete.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptStarted.resolve();
      await allowInterruptToFinish.promise;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        reason: "Interrupted",
        turnId: "turn-1",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new StaleReplacementSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new StaleReplacementClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stateUpdates: Array<{ lifecycle: string; updatedAt: number }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      stateUpdates.push({
        lifecycle: event.agent.lifecycle,
        updatedAt: event.agent.updatedAt.getTime(),
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run", {
    clientMessageId: "first-client-message",
  });
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const replaceUpdatesStart = stateUpdates.length;
  const beforeReplaceUpdatedAt = manager.getAgent(snapshot.id)?.updatedAt.getTime() ?? 0;
  const secondRunPromise = manager.replaceAgentRun(snapshot.id, "replacement run", {
    clientMessageId: "replacement-client-message",
  });

  await interruptStarted.promise;
  const replacementUpdates = stateUpdates.slice(replaceUpdatesStart);
  expect(
    replacementUpdates.some(
      (update) => update.lifecycle === "running" && update.updatedAt > beforeReplaceUpdatedAt,
    ),
  ).toBe(true);
  expect(replacementUpdates.map((update) => update.lifecycle)).not.toContain("idle");
  allowInterruptToFinish.resolve();

  const secondRun = await secondRunPromise;
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();
  await secondStartEntered.promise;

  const replaceGapSnapshot = manager.getAgent(snapshot.id) as
    | { pendingReplacement: boolean; activeForegroundTurnId: string | null; lifecycle: string }
    | undefined;
  expect(replaceGapSnapshot?.pendingReplacement).toBe(true);
  expect(replaceGapSnapshot?.activeForegroundTurnId).toBeNull();
  expect(replaceGapSnapshot?.lifecycle).toBe("running");

  const replacementStart = manager.waitForAgentRunStart(snapshot.id);
  const prematureStart = await Promise.race([
    replacementStart.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureStart).toBe("pending");

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("running");
  expect(stateUpdates.at(-1)?.lifecycle).toBe("running");
  expect(stateUpdates.slice(replaceUpdatesStart).map((update) => update.lifecycle)).not.toContain(
    "idle",
  );

  allowSecondStartToResolve.resolve();

  await replacementStart;
  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    manager
      .fetchTimeline(snapshot.id, { direction: "tail", limit: 0 })
      .rows.find(
        (row) =>
          row.item.type === "user_message" &&
          row.item.clientMessageId === "replacement-client-message",
      )?.item,
  ).toMatchObject({ messageId: "replacement-client-message" });
  allowSecondTurnToComplete.resolve();
  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("prioritizes running background work and limits outcomes even on closure", () => {
  const running = Array.from({ length: 41 }, (_, index) => ({
    id: String(index),
    kind: "command",
    status: "running",
    title: null,
    startedAt: "2026-12-05T08:00:00.000Z",
  }));
  const finished = Array.from({ length: 10 }, (_, index) => ({
    ...running[index],
    id: `ended-${index}`,
    status: "completed",
    endedAt: new Date(Date.parse(running[index].startedAt) + (10 - index) * 1000).toISOString(),
  }));
  const extraRunning = finished.map((item) => ({ ...item, status: "running", endedAt: null }));
  expect(boundBackgroundWork([...running, ...extraRunning]).map((item) => item.id)).toEqual(
    [...running, ...extraRunning].slice(-50).map((item) => item.id),
  );
  const bounded = boundBackgroundWork([...running, ...finished]);
  expect(bounded).toHaveLength(50);
  expect(bounded.filter((item) => item.status === "running")).toEqual(running);
  expect(bounded).not.toContainEqual(finished[9]);
  const closed = loseRunningBackgroundWork(bounded, new Date("2026-12-05T09:00:00.000Z"));
  expect(closed).toHaveLength(10);
  expect(closed.every((item) => item.status === "lost")).toBe(true);
});

test("carries a provider's background work on the agent snapshot and marks it lost on closure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-background-work-"));
  let capturedSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }
  const manager = new AgentManager({ clients: { codex: new BackgroundWorkClient() }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const snapshots: ReturnType<typeof toAgentPayload>[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") snapshots.push(toAgentPayload(event.agent));
    },
    { agentId: agent.id, replayState: false },
  );
  const running = {
    id: "task-1",
    kind: "command",
    status: "running",
    title: "Dev server",
    detail: "npm run dev",
    summary: null,
    startedAt: "2026-12-05T08:00:00.000Z",
    endedAt: null,
    toolCallId: null,
    ownerSubagentId: null,
  };
  const finished = { ...running, id: "task-0", status: "completed" };

  try {
    // The list rides on every snapshot, so whatever a provider reports is bounded before it is kept.
    capturedSession!.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [{ ...running, detail: "x".repeat(50_000) }],
    });
    await vi.waitFor(() => {
      expect(snapshots.at(-1)?.backgroundWork?.[0]?.detail?.length).toBeLessThan(2_100);
    });

    capturedSession!.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [finished, running],
    });
    await vi.waitFor(() => {
      expect(snapshots.at(-1)?.backgroundWork).toEqual([finished, running]);
    });
    expect(snapshots.at(-1)!.updatedAt > snapshots.at(-2)!.updatedAt).toBe(true);
    const beforeClear = snapshots.at(-1)!.updatedAt;
    capturedSession!.pushEvent({ type: "background_work", provider: "codex", items: [] });
    await vi.waitFor(() => expect(snapshots.at(-1)?.backgroundWork).toEqual([]));
    expect(snapshots.at(-1)!.updatedAt > beforeClear).toBe(true);
    capturedSession!.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [finished, running],
    });
    await vi.waitFor(() => expect(snapshots.at(-1)?.backgroundWork).toEqual([finished, running]));
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }

  // Closing releases the provider runtime, and what it was still running with it.
  expect(snapshots.at(-1)).toMatchObject({ status: "closed" });
  expect(snapshots.at(-1)?.backgroundWork).toEqual([
    finished,
    { ...running, status: "lost", endedAt: expect.any(String) },
  ]);
});

test("reload clears retired background work with a newer snapshot revision", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-background-"));
  const running = {
    id: "watch",
    kind: "monitor",
    title: "Watch the build",
    status: "running",
    startedAt: "2026-12-05T08:00:00.000Z",
  };
  const lost = { ...running, status: "lost", endedAt: "2026-12-05T08:01:00.000Z" };
  class ClosingSession extends TestAgentSession {
    override async close(): Promise<void> {
      this.pushEvent({ type: "background_work", provider: "codex", items: [lost] });
    }
  }
  class ReloadClient extends TestAgentClient {
    session: ClosingSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new ClosingSession(config);
      return this.session;
    }
  }
  const client = new ReloadClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const snapshots: ReturnType<typeof toAgentPayload>[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") snapshots.push(toAgentPayload(event.agent));
    },
    { agentId: agent.id, replayState: false },
  );
  try {
    client.session?.pushEvent({ type: "background_work", provider: "codex", items: [running] });
    await vi.waitFor(() => expect(snapshots.at(-1)?.backgroundWork).toEqual([running]));

    const replacement = toAgentPayload(await manager.reloadAgentSession(agent.id));
    // A full response captured while the old provider shut down can arrive after the clear.
    const retired = snapshots.find((snapshot) => snapshot.backgroundWork?.[0]?.status === "lost");
    expect(retired?.backgroundWork).toEqual([lost]);
    expect(replacement.backgroundWork).toBeUndefined();
    expect(replacement.updatedAt > retired!.updatedAt).toBe(true);
  } finally {
    unsubscribe();
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("applies live autonomous events and preserves usage omitted from completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-events-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  let sawRunningState = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === snapshot.id) {
        lifecycleUpdates.push(event.agent.lifecycle);
        if (event.agent.lifecycle === "running") {
          sawRunningState = true;
        }
        if (sawRunningState && event.agent.lifecycle === "idle") {
          resolveSettled();
        }
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  // Push autonomous events through the session's subscribe() callbacks
  const autonomousTurnId = "autonomous-turn-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn : null).toEqual({
      turnId: autonomousTurnId,
      startedAt: expect.any(String),
    });
  });
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: {
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 175,
    },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_PUMP_MESSAGE" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await settled;

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.lifecycle).toBe("idle");
  expect(updated ? toAgentPayload(updated).activeTurn : null).toBeNull();
  expect(updated?.lastUsage).toEqual({
    inputTokens: 10,
    contextWindowMaxTokens: 200_000,
    contextWindowUsedTokens: 175,
  });
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_PUMP_MESSAGE",
  });
  expect(lifecycleUpdates).toContain("running");
  expect(lifecycleUpdates).toContain("idle");
});

test("keeps reported cost when a streamed usage update omits it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-usage-merge-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-1" });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: "turn-1",
    usage: { outputTokens: 40, totalCostUsd: 1.25, contextWindowUsedTokens: 1_000 },
  });
  await vi.waitFor(() => expect(manager.getAgent(snapshot.id)?.lastUsage?.totalCostUsd).toBe(1.25));

  // Mid-turn updates carry only the context window, as Claude's streamed usage does.
  capturedSession!.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-2" });
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: { contextWindowMaxTokens: 200_000, contextWindowUsedTokens: 2_000 },
    turnId: "turn-2",
  });
  await vi.waitFor(() =>
    expect(manager.getAgent(snapshot.id)?.lastUsage?.contextWindowUsedTokens).toBe(2_000),
  );
  expect(manager.getAgent(snapshot.id)?.lastUsage).toEqual({
    totalCostUsd: 1.25,
    contextWindowMaxTokens: 200_000,
    contextWindowUsedTokens: 2_000,
  });

  // Compaction reports no used context, which clears it; an estimate is never carried over.
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: { estimatedCostUsd: 0.5, contextWindowUsedTokens: 3_000 },
    turnId: "turn-2",
  });
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: { contextWindowMaxTokens: 200_000 },
    turnId: "turn-2",
  });
  await vi.waitFor(() =>
    expect(manager.getAgent(snapshot.id)?.lastUsage).toEqual({
      totalCostUsd: 1.25,
      contextWindowMaxTokens: 200_000,
    }),
  );
});

test("ignores stale autonomous terminals without lowering the active turn lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-autonomous-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    usage: { inputTokens: 7 },
  });
  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    error: "turn-b marker",
  });
  await vi.waitFor(() => {
    const priorFailure = manager.getAgent(snapshot.id);
    expect(priorFailure?.lastError).toBe("turn-b marker");
    expect(priorFailure?.lastUsage).toEqual({ inputTokens: 7 });
  });

  capturedSession!.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("turn-b");
    expect(running?.lastError).toBeUndefined();
  });

  const active = manager.getAgent(snapshot.id)!;
  active.pendingPermissions.set("turn-b-permission", {
    id: "turn-b-permission",
    provider: "codex",
    name: "Current turn permission",
    kind: "tool",
  });
  const timelineBeforeStaleTerminals = manager.getTimeline(snapshot.id);

  const staleTerminals: AgentStreamEvent[] = [
    {
      type: "turn_completed",
      provider: "codex",
      turnId: "turn-a",
      usage: { inputTokens: 99 },
    },
    { type: "turn_failed", provider: "codex", turnId: "turn-a", error: "late failure" },
    { type: "turn_canceled", provider: "codex", turnId: "turn-a", reason: "late cancel" },
  ];
  for (const terminal of staleTerminals) {
    const processed = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (
            event.type === "agent_stream" &&
            event.agentId === snapshot.id &&
            event.event.type === terminal.type
          ) {
            unsubscribe();
            resolve();
          }
        },
        { agentId: snapshot.id, replayState: false },
      );
    });
    capturedSession!.pushEvent(terminal);
    await processed;
    const stillRunning = manager.getAgent(snapshot.id);
    expect(stillRunning?.lifecycle).toBe("running");
    expect(stillRunning ? toAgentPayload(stillRunning).activeTurn?.turnId : null).toBe("turn-b");
    expect(stillRunning?.lastError).toBeUndefined();
    expect(stillRunning?.lastUsage).toEqual({ inputTokens: 7 });
    expect(stillRunning?.pendingPermissions.has("turn-b-permission")).toBe(true);
    expect(manager.getTimeline(snapshot.id)).toEqual(timelineBeforeStaleTerminals);
  }

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const settled = manager.getAgent(snapshot.id);
    expect(settled?.lifecycle).toBe("idle");
    expect(settled ? toAgentPayload(settled).activeTurn : null).toBeNull();
  });
});

test("preserves terminal fallback when no active turn identity was observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-untracked-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "untracked-turn",
    error: "untracked failure",
  });

  await vi.waitFor(() => {
    const failed = manager.getAgent(snapshot.id);
    expect(failed?.lifecycle).toBe("error");
    expect(failed?.lastError).toBe("untracked failure");
  });
  expect(manager.getTimeline(snapshot.id)).toContainEqual(
    expect.objectContaining({
      type: "assistant_message",
      text: expect.stringContaining("untracked failure"),
    }),
  );
});

test("cancelAgentRun waits for an acknowledged autonomous interrupt to settle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-cancel-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class LiveInterruptSession extends TestAgentSession {
    public interruptCount = 0;
    readonly interruptCalled = deferred<void>();

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.interruptCalled.resolve(undefined);
    }
  }

  class LiveInterruptClient extends TestAgentClient {
    lastSession: LiveInterruptSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new LiveInterruptSession(config);
      this.lastSession = session;
      return session;
    }
  }

  const client = new LiveInterruptClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000129",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const capturedSession = client.lastSession!;

  await new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type !== "agent_state") {
          return;
        }
        if (event.agent.id !== snapshot.id) {
          return;
        }
        if (event.agent.lifecycle !== "running") {
          return;
        }
        unsubscribe();
        resolve();
      },
      { agentId: snapshot.id, replayState: false },
    );
    capturedSession.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-cancel-1",
    });
  });

  const beforeCancel = manager.getAgent(snapshot.id);
  expect(beforeCancel?.lifecycle).toBe("running");
  expect(beforeCancel?.activeForegroundTurnId).toBeNull();

  let cancelSettled = false;
  const cancelPromise = manager.cancelAgentRun(snapshot.id).finally(() => {
    cancelSettled = true;
  });
  await capturedSession.interruptCalled.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(cancelSettled).toBe(false);
  expect(client.lastSession?.interruptCount).toBe(1);

  capturedSession.pushEvent({
    type: "turn_canceled",
    provider: "codex",
    turnId: "autonomous-cancel-1",
    reason: "interrupted",
  });

  await expect(cancelPromise).resolves.toEqual({ status: "settled" });
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("failed replacement cancellation preserves an autonomous running state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-replace-rejected-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class RejectingLiveInterruptSession extends TestAgentSession {
    override async interrupt(): Promise<void> {
      throw new Error("provider still owns the autonomous turn");
    }
  }

  class RejectingLiveInterruptClient extends TestAgentClient {
    readonly session = new RejectingLiveInterruptSession({
      provider: "codex",
      cwd: workdir,
    });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const client = new RejectingLiveInterruptClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => "00000000-0000-4000-8000-000000000130",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const running = waitForAgentLifecycle(manager, agent.id, "running");

    client.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-replace-1",
    });
    await running;

    await expect(manager.replaceAgentRun(agent.id, "replacement prompt")).rejects.toThrow(
      `Cannot replace agent ${agent.id} because its active run cancellation was not acknowledged`,
    );
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: null,
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("waitForAgentEvent waitForActive resolves for autonomous live-event run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-wait-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const autonomousTurnId = "autonomous-wait-1";
  const waitPromise = manager.waitForAgentEvent(snapshot.id, { waitForActive: true });
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  const result = await waitPromise;
  expect(result.status).toBe("idle");
});

test("autonomous events arriving during foreground run are processed via subscribe", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-during-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseForeground = deferred<void>();

  let capturedSession: TestAgentSession | null = null;

  class ForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "fg-turn-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseForeground.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class ForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new ForegroundSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ForegroundClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const foreground = manager.streamAgent(snapshot.id, "foreground run");
  const foregroundResults = (async () => {
    const events: AgentStreamEvent[] = [];
    for await (const event of foreground) {
      events.push(event);
    }
    return events;
  })();

  // Wait for the foreground turn to start (lifecycle -> running)
  await new Promise<void>((resolve) => {
    const unsub = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "running"
        ) {
          unsub();
          resolve();
        }
      },
      { agentId: snapshot.id, replayState: true },
    );
  });

  // Push autonomous events while foreground is active
  const autonomousTurnId = "autonomous-during-fg-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("fg-turn-1");
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_DURING_FOREGROUND" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await vi.waitFor(() =>
    expect(manager.getTimeline(snapshot.id)).toContainEqual({
      type: "assistant_message",
      text: "AUTONOMOUS_DURING_FOREGROUND",
    }),
  );
  const stillForeground = manager.getAgent(snapshot.id);
  expect(stillForeground?.lifecycle).toBe("running");
  expect(stillForeground ? toAgentPayload(stillForeground).activeTurn?.turnId : null).toBe(
    "fg-turn-1",
  );

  releaseForeground.resolve();
  const foregroundEvents = await foregroundResults;

  // Foreground stream should contain its own turn events but NOT autonomous events
  expect(foregroundEvents.some((event) => event.type === "turn_completed")).toBe(true);
  expect(
    foregroundEvents.some(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.text.includes("AUTONOMOUS_DURING_FOREGROUND"),
    ),
  ).toBe(false);

  // Autonomous timeline item should still be recorded in the agent timeline
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_DURING_FOREGROUND",
  });
});

test("subscribe error isolation: throwing subscriber does not break event flow", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-subscribe-isolation-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class IsolationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new IsolationClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const receivedEvents: string[] = [];
  const settled = new Promise<void>((resolve) => {
    manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "idle"
        ) {
          resolve();
        }
        if (event.type === "agent_stream" && event.agentId === snapshot.id) {
          receivedEvents.push(event.event.type);
        }
      },
      { agentId: snapshot.id, replayState: false },
    );
  });

  const autonomousTurnId = "autonomous-isolation-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "EVENT_AFTER_ERROR" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await settled;

  expect(receivedEvents).toContain("turn_started");
  expect(receivedEvents).toContain("timeline");
  expect(receivedEvents).toContain("turn_completed");
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "EVENT_AFTER_ERROR",
  });
});

test("keeps updatedAt monotonic when user message and run start happen in the same millisecond", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
  try {
    await manager.appendTimelineItem(snapshot.id, { type: "user_message", text: "hello" });
    const afterMessage = manager.getAgent(snapshot.id);
    expect(afterMessage).toBeDefined();
    const messageUpdatedAt = afterMessage!.updatedAt.getTime();

    const stream = manager.streamAgent(snapshot.id, "hello");
    // Advance the generator so startTurn runs and lifecycle transitions to running
    await stream.next();
    const afterRunStart = manager.getAgent(snapshot.id);
    expect(afterRunStart).toBeDefined();
    expect(afterRunStart!.updatedAt.getTime()).toBeGreaterThan(messageUpdatedAt);

    // Drain the rest of the stream
    while (true) {
      const next = await stream.next();
      if (next.done) break;
    }
  } finally {
    nowSpy.mockRestore();
  }
});

test("runAgent assembles finalText from trailing assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const expectedFinalText =
    '```json\n{"message":"Reserve space for archive button in sidebar agent list"}\n```';

  class ChunkedAssistantSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return {
        sessionId: this.id,
        finalText: "",
        timeline: [],
      };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `chunked-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: '```json\n{"message":"Reserve space for archive button in side',
            },
            turnId,
          });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: 'bar agent list"}\n```',
            },
            turnId,
          });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return {
        provider: this.provider,
        sessionId: this.id,
      };
    }

    async interrupt(): Promise<void> {}

    async close(): Promise<void> {}
  }

  class ChunkedAssistantClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const result = await manager.runAgent(snapshot.id, "generate commit message");
  expect(result.finalText).toBe(expectedFinalText);
});

test("listAgents excludes internal agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000105",
    "00000000-0000-4000-8000-000000000106",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  // Create a normal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agents = manager.listAgents();
  expect(agents).toHaveLength(1);
  expect(agents[0]?.config.title).toBe("Normal Agent");

  // Opting in lists both, and the internal one is marked.
  const everyAgent = manager.listAgents({ includeInternal: true });
  expect(everyAgent.map((agent) => [agent.config.title, agent.internal])).toEqual([
    ["Normal Agent", false],
    ["Internal Agent", true],
  ]);
});

test("workspace ownership does not turn an ordinary agent into a disposable helper", async () => {
  const agentId = "00000000-0000-4000-8000-000000000115";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const beforeHookCalls: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        beforeHookCalls.push(name);
        return request;
      },
    },
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Helper" }, undefined, {
    workspaceId: "wks_internal",
  });

  expect(manager.getAgent(agentId)?.internal).toBe(false);
  expect(manager.listAgents().map((agent) => agent.id)).toEqual([agentId]);
  expect(await storage.get(agentId)).not.toBeNull();
  // Workspace ownership preserves ordinary agent lifecycle hooks.
  expect(beforeHookCalls).toContain("agent.create.before");
});

test("global subscribers receive internal agent events only when they opt in", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000116";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );

  const hidden: string[] = [];
  const optedIn: string[] = [];
  const unsubscribeHidden = manager.subscribe((event) => {
    if (event.type === "agent_state") hidden.push(event.agent.id);
  });
  const unsubscribeOptedIn = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") optedIn.push(event.agent.id);
    },
    { includeInternal: true },
  );

  expect(hidden).toEqual([]);
  expect(optedIn).toEqual([internalAgentId]);

  await manager.archiveAgent(internalAgentId);
  expect(hidden).toEqual([]);
  expect(optedIn.length).toBeGreaterThan(1);
  unsubscribeHidden();
  unsubscribeOptedIn();
});

test("agent removal notifications respect scoped subscriptions and internal visibility", () => {
  const manager = new AgentManager({ clients: {}, logger });
  const removedId = "00000000-0000-4000-8000-000000000901";
  const internalId = "00000000-0000-4000-8000-000000000902";
  const otherId = "00000000-0000-4000-8000-000000000903";
  const publicEvents: AgentManagerEvent[] = [];
  const allEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  const internalEvents: AgentManagerEvent[] = [];
  const unrelatedEvents: AgentManagerEvent[] = [];
  const releases = [
    manager.subscribe((event) => publicEvents.push(event), { replayState: false }),
    manager.subscribe((event) => allEvents.push(event), {
      replayState: false,
      includeInternal: true,
    }),
    manager.subscribe((event) => scopedEvents.push(event), {
      replayState: false,
      agentId: removedId,
    }),
    manager.subscribe((event) => internalEvents.push(event), {
      replayState: false,
      agentId: internalId,
    }),
    manager.subscribe((event) => unrelatedEvents.push(event), {
      replayState: false,
      agentId: otherId,
    }),
  ];
  try {
    manager.notifyAgentRemoved({ id: removedId, workspaceId: "workspace" });
    manager.notifyAgentRemoved({ id: internalId, workspaceId: "workspace", internal: true });
    const publicRemoval = {
      type: "agent_removed",
      agentId: removedId,
      workspaceId: "workspace",
      internal: false,
    };
    const internalRemoval = {
      type: "agent_removed",
      agentId: internalId,
      workspaceId: "workspace",
      internal: true,
    };
    expect(publicEvents).toEqual([publicRemoval]);
    expect(allEvents).toEqual([publicRemoval, internalRemoval]);
    expect(scopedEvents).toEqual([publicRemoval]);
    expect(internalEvents).toEqual([internalRemoval]);
    expect(unrelatedEvents).toEqual([]);
  } finally {
    for (const release of releases) release();
  }
});

test("getAgent returns internal agents by ID", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000107";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(internalAgentId);
  expect(agent).not.toBeNull();
  expect(agent?.internal).toBe(true);
});

test("archiveAgent closes an internal agent without writing a record", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000108";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const { archivedAt } = await manager.archiveAgent(internalAgentId);

  expect(Number.isNaN(Date.parse(archivedAt))).toBe(false);
  expect(manager.getAgent(internalAgentId)).toBeNull();
  expect(await storage.get(internalAgentId)).toBeNull();
  expect(await storage.list()).toEqual([]);
  expect(manager.getRetiredInternalAgent(internalAgentId)).toEqual({
    record: expect.objectContaining({
      id: internalAgentId,
      title: "Internal Agent",
      internal: true,
      archivedAt,
      lastStatus: "idle",
    }),
    lastMessage: null,
  });
  expect(manager.getRetiredInternalAgent("00000000-0000-4000-8000-000000000999")).toBeNull();
});

test("archiveAgent on an internal parent still archives its attached children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000109";
  const childAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Parent", internal: true },
    undefined,
    { workspaceId: undefined },
  );
  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Child" }, undefined, {
    workspaceId: undefined,
    labels: { "paseo.parent-agent-id": parentAgentId },
  });

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  const child = await storage.get(childAgentId);
  expect(child?.archivedAt).toEqual(expect.any(String));
  expect(await storage.get(parentAgentId)).toBeNull();
});

test("archiveAgent on a parent archives its live internal children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000111";
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Parent" }, undefined, {
    workspaceId: undefined,
  });
  // An internal child is never in storage, so only the live scan can reach it.
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Child", internal: true },
    undefined,
    { workspaceId: undefined, labels: { "paseo.parent-agent-id": parentAgentId } },
  );
  expect(manager.getAgent(childAgentId)).not.toBeNull();

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  expect(manager.getRetiredInternalAgent(childAgentId)?.record.archivedAt).toEqual(
    expect.any(String),
  );
  expect(await storage.get(childAgentId)).toBeNull();
});

test("subscribe does not emit state events for internal agents to global subscribers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000108",
    "00000000-0000-4000-8000-000000000109",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  const receivedEvents: string[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_state") {
      receivedEvents.push(event.agent.id);
    }
  });

  // Create a normal agent - should emit
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent - should NOT emit to global subscriber
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should only have events from the normal agent
  expect(receivedEvents.filter((id) => id === generatedAgentIds[0]).length).toBeGreaterThan(0);
  expect(receivedEvents.filter((id) => id === generatedAgentIds[1]).length).toBe(0);
});

test("subscribe hides provider subagents of internal parents from global subscribers", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000117";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-internal-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessionHolder: { current: TestAgentSession | null } = { current: null };
  class InternalProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      sessionHolder.current = new TestAgentSession(config);
      return sessionHolder.current;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new InternalProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  const globalEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  manager.subscribe((event) => globalEvents.push(event), { replayState: false });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );
  manager.subscribe((event) => scopedEvents.push(event), {
    agentId: internalAgentId,
    replayState: false,
  });

  sessionHolder.current?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "hidden-child", title: "Hidden child", status: "running" },
  });
  await manager.flush();

  expect(globalEvents.filter((event) => event.type === "provider_subagent")).toEqual([]);
  expect(scopedEvents).toContainEqual(
    expect.objectContaining({
      type: "provider_subagent",
      event: expect.objectContaining({
        type: "upsert",
        subagent: expect.objectContaining({
          id: "hidden-child",
          parentAgentId: internalAgentId,
        }),
      }),
    }),
  );
  expect(() => manager.listProviderSubagents(internalAgentId)).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(() => manager.getProviderSubagent(internalAgentId, "hidden-child")).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(() => manager.fetchProviderSubagentTimeline(internalAgentId, "hidden-child")).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(manager.listProviderSubagentActivity()).toEqual([]);
});

test("subscribe emits state events for internal agents when subscribed by agentId", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  const receivedEvents: string[] = [];
  // Subscribe specifically to the internal agent
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        receivedEvents.push(event.agent.id);
      }
    },
    { agentId: internalAgentId, replayState: false },
  );

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should receive events when subscribed by specific agentId
  expect(receivedEvents.filter((id) => id === internalAgentId).length).toBeGreaterThan(0);
});

test("subscribe fails when filter agentId is not a UUID", () => {
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    logger,
  });

  expect(() =>
    manager.subscribe(() => {}, {
      agentId: "invalid-agent-id",
    }),
  ).toThrow("subscribe: agentId must be a UUID");
});

test("onAgentAttention is not called for internal agents", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000111";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Run and complete the agent (which normally triggers attention)
  await manager.runAgent(agent.id, "hello");

  // Should NOT have triggered attention callback for internal agent
  expect(attentionCalls).toHaveLength(0);
});

test("onAgentAttention is not called for delegated child agents", async () => {
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => childAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Delegated Child Agent",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: "parent-agent" }, workspaceId: undefined },
  );

  await manager.runAgent(agent.id, "hello");

  expect(attentionCalls).toEqual([]);
});

test("bulk archive rechecks a managed worker that failed after the client saw it idle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-guarded-worker-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class FailingWorkerSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "failed-worker-turn";
      setImmediate(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          turnId,
          error: "Worker could not finish",
        });
      });
      return { turnId };
    }
  }
  class FailingWorkerClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailingWorkerSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FailingWorkerClient() },
    registry: storage,
    logger,
  });
  const parent = { serverId: "fixture-server", agentId: randomUUID() };
  const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    workspaceId: undefined,
  });

  onTestFinished(async () => {
    if (manager.getAgent(worker.id)) await manager.closeAgent(worker.id);
    rmSync(workdir, { recursive: true, force: true });
  });

  expect(worker.lifecycle).toBe("idle");
  await expect(manager.runAgent(worker.id, "Recheck the export")).rejects.toThrow(
    "Worker could not finish",
  );
  await expect.poll(() => manager.getAgent(worker.id)?.lifecycle).toBe("error");

  // The client confirmed the previously idle worker before it received the failure update.
  await expect(
    manager.archiveAgent(worker.id, { parent, workerServerId: parent.serverId }),
  ).resolves.toEqual({ refused: "failed" });
  expect(manager.getAgent(worker.id)?.lifecycle).toBe("error");
  const stored = await storage.get(worker.id);
  expect(stored?.id).toBe(worker.id);
  expect(stored?.archivedAt ?? null).toBeNull();
  await expect(manager.archiveAgent(worker.id)).resolves.toEqual({
    archivedAt: expect.any(String),
  });
});

test("Clear finished's archive takes a worker released for sitting idle, not one that failed first", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-clear-released-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  // Every turn fails, so the worker given a prompt ends in error before it is released.
  class FailingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "failing-turn";
      setImmediate(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({ type: "turn_failed", provider: this.provider, turnId, error: "Broke" });
      });
      return { turnId };
    }
  }
  class FailingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailingSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FailingClient() },
    registry: storage,
    logger,
  });
  const parent = { serverId: "fixture-server", agentId: randomUUID() };
  const guarded = { parent, workerServerId: parent.serverId };
  const createWorker = () =>
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
      workspaceId: undefined,
    });
  const released = await createWorker();
  const failed = await createWorker();
  onTestFinished(async () => {
    for (const agent of [released, failed])
      if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  });

  // The idle release closes the session and saves the worker as `closed`. It is still finished.
  await manager.closeAgent(released.id);
  expect((await storage.get(released.id))?.lastStatus).toBe("closed");
  const archived = await manager.archiveAgent(released.id, guarded);
  expect(archived).toEqual({ archivedAt: expect.any(String) });
  // Asked again (a second client, or a retry), an archived worker is reported as archived.
  await expect(manager.archiveAgent(released.id, guarded)).resolves.toEqual(archived);

  // A worker that failed and was then released keeps its error, so Clear leaves it.
  await expect(manager.runAgent(failed.id, "Try")).rejects.toThrow("Broke");
  await manager.closeAgent(failed.id);
  expect(await storage.get(failed.id)).toMatchObject({ lastStatus: "closed", lastError: "Broke" });
  await expect(manager.archiveAgent(failed.id, guarded)).resolves.toEqual({ refused: "failed" });
  expect((await storage.get(failed.id))?.archivedAt ?? null).toBeNull();
});

test("Clear finished's archive keeps a released builder while its reviewer is still running", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-clear-below-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  // Turns start and never end, so a reviewer given a prompt keeps running.
  class OpenTurnSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "review-turn";
      setImmediate(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }));
      return { turnId };
    }
  }
  class OpenTurnClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OpenTurnSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new OpenTurnClient() },
    registry: storage,
    logger,
  });
  const parent = { serverId: "fixture-server", agentId: randomUUID() };
  const guarded = { parent, workerServerId: parent.serverId };
  const builder = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    workspaceId: undefined,
  });
  const reviewer = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: builder.id },
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    for (const agent of [builder, reviewer])
      if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  });
  void manager.runAgent(reviewer.id, "Review the change").catch(() => undefined);
  await expect.poll(() => manager.getAgent(reviewer.id)?.lifecycle).toBe("running");
  // The builder ended its turn to wait for its reviewer, and the idle release closed it.
  await manager.closeAgent(builder.id);

  await expect(manager.archiveAgent(builder.id, guarded)).resolves.toEqual({
    refused: "subagents",
  });
  expect(manager.getAgent(reviewer.id)?.lifecycle).toBe("running");
  expect((await storage.get(builder.id))?.archivedAt ?? null).toBeNull();

  // Opened in its own tab, the reviewer would be detached rather than archived: the builder
  // clears and the reviewer keeps running.
  await manager.setLabels(reviewer.id, { [getOpenAgentTabLabel("tab-1")]: "true" });
  await expect(manager.archiveAgent(builder.id, guarded)).resolves.toEqual({
    archivedAt: expect.any(String),
  });
  expect(manager.getAgent(reviewer.id)?.lifecycle).toBe("running");
  expect((await storage.get(reviewer.id))?.archivedAt ?? null).toBeNull();
});

// One row per clause of the shared rule (protocol `workerHold`), which the app's count uses too.
// Each worker was released for sitting idle (`closed`) after its hold was recorded.
test.each<{
  clause: string;
  /** Commit 2's reason for the refusal, as the result line reports it. */
  refused: "needs_you" | "waiting" | "subagents";
  below?: boolean;
  /** Recorded on the saved worker after its release, as a restart restores it. */
  afterRelease?: boolean;
  hold: (manager: AgentManager, storage: AgentStorage, agentId: string) => Promise<void>;
}>([
  {
    clause: "no async question waiting for an answer",
    refused: "needs_you",
    afterRelease: true,
    hold: async (_manager, storage, agentId) => {
      const record = (await storage.get(agentId))!;
      const asyncQuestions = [
        {
          item: {
            type: "agentMessage",
            id: "question-1",
            delivery: "async",
            questions: [{ title: "Which branch?" }],
          },
        },
      ];
      await storage.upsert({
        ...record,
        persistence: {
          provider: "codex",
          sessionId: "fixture-session",
          metadata: { provider: "codex", asyncQuestions },
        },
      });
    },
  },
  {
    clause: "no open question in the question box",
    refused: "needs_you",
    hold: async (manager, _storage, agentId) => {
      await manager.mutateQuestions(agentId, {
        operation: "ask",
        id: randomUUID(),
        question: "Ship it?",
        why: "The change is ready.",
        recommendedDefault: "Yes",
      });
    },
  },
  {
    clause: "nothing on record that will wake it",
    refused: "waiting",
    hold: async (manager, _storage, agentId) => {
      await manager.mutateChecklist(agentId, {
        operation: "create",
        id: "ci",
        text: "Wait for CI",
      });
      await manager.mutateChecklist(agentId, { operation: "update", id: "ci", status: "blocked" });
    },
  },
  {
    clause: "every worker below finished",
    refused: "subagents",
    below: true,
    hold: async (manager, _storage, agentId) => {
      await manager.mutateQuestions(agentId, {
        operation: "ask",
        id: randomUUID(),
        question: "Merge the fix?",
        why: "The review passed.",
        recommendedDefault: "Yes",
      });
    },
  },
])("Clear finished's archive refuses a released worker: $clause", async (row) => {
  const { below, afterRelease, hold, refused } = row;
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-clear-rule-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = { serverId: "fixture-server", agentId: randomUUID() };
  const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    workspaceId: undefined,
  });
  const reviewer = below
    ? await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        labels: { [PARENT_AGENT_ID_LABEL]: worker.id },
        workspaceId: undefined,
      })
    : null;
  onTestFinished(async () => {
    for (const agent of [worker, reviewer])
      if (agent && manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  });
  const held = reviewer ?? worker;
  if (!afterRelease) await hold(manager, storage, held.id);
  for (const agent of [reviewer, worker]) if (agent) await manager.closeAgent(agent.id);
  if (afterRelease) await hold(manager, storage, held.id);

  await expect(
    manager.archiveAgent(worker.id, { parent, workerServerId: parent.serverId }),
  ).resolves.toEqual({ refused });
  expect((await storage.get(worker.id))?.archivedAt ?? null).toBeNull();
  expect((await storage.get(held.id))?.archivedAt ?? null).toBeNull();
});

// The bulk archive's interleavings: the host decides when it archives, whatever the card showed.
// Each worker's first turn fails; a second turn stays open.
test.each<{
  row: string;
  mode: "failed" | "stopped";
  setup: (
    manager: AgentManager,
    worker: string,
    child: string,
    turn: (id: string) => Promise<void>,
  ) => Promise<void>;
  expected: { archived: true } | { refused: string };
}>([
  {
    row: "failed, Archive failed",
    mode: "failed",
    setup: (_m, w, _c, turn) => turn(w),
    expected: { archived: true },
  },
  {
    row: "failed, Archive all stopped",
    mode: "stopped",
    setup: (_m, w, _c, turn) => turn(w),
    expected: { archived: true },
  },
  {
    row: "finished, Archive failed",
    mode: "failed",
    setup: async () => {},
    expected: { refused: "not_finished" },
  },
  {
    row: "finished, Archive all stopped",
    mode: "stopped",
    setup: async () => {},
    expected: { archived: true },
  },
  {
    row: "failed with a review item",
    mode: "failed",
    setup: async (manager, worker, _child, turn) => {
      await turn(worker);
      await manager.mutateChecklist(worker, {
        operation: "create",
        id: "r",
        text: "Review",
      });
      await manager.mutateChecklist(worker, {
        operation: "update",
        id: "r",
        status: "review",
      });
    },
    expected: { refused: "waiting" },
  },
  {
    row: "failed with an open question",
    mode: "stopped",
    setup: async (manager, worker, _child, turn) => {
      await turn(worker);
      await manager.mutateQuestions(worker, {
        operation: "ask",
        id: randomUUID(),
        question: "Retry?",
        why: "It failed.",
        recommendedDefault: "Yes",
      });
    },
    expected: { refused: "needs_you" },
  },
  {
    row: "failed, then started again",
    mode: "failed",
    setup: async (manager, worker, _child, turn) => {
      await turn(worker);
      await turn(worker);
    },
    expected: { refused: "working" },
  },
  {
    row: "failed with a worker below that is running",
    mode: "failed",
    setup: async (_manager, worker, child, turn) => {
      await turn(worker);
      await turn(child);
      await turn(child);
    },
    expected: { refused: "subagents" },
  },
  {
    row: "failed, moved to another thread",
    mode: "failed",
    setup: async (manager, worker, _child, turn) => {
      await turn(worker);
      await manager.setLabels(worker, {
        [PARENT_AGENT_ID_LABEL]: randomUUID(),
      });
    },
    expected: { refused: "moved" },
  },
])("bulk archive on the host: $row", async ({ mode, setup, expected }) => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-bulk-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class FailThenOpenSession extends TestAgentSession {
    private turns = 0;
    override async startTurn(): Promise<{ turnId: string }> {
      this.turns += 1;
      const turnId = `turn-${this.turns}`;
      const fails = this.turns === 1;
      setImmediate(() => {
        this.pushEvent({
          type: "turn_started",
          provider: this.provider,
          turnId,
        });
        if (fails)
          this.pushEvent({
            type: "turn_failed",
            provider: this.provider,
            turnId,
            error: "Broke",
          });
      });
      return { turnId };
    }
  }
  class FailThenOpenClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailThenOpenSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FailThenOpenClient() },
    registry: storage,
    logger,
  });
  const parent = { serverId: "fixture-server", agentId: randomUUID() };
  const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    workspaceId: undefined,
  });
  const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: worker.id },
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    for (const agent of [worker, child])
      if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  });
  const turn = async (id: string) => {
    const before = manager.getAgent(id)?.lifecycle;
    void manager.runAgent(id, "Go").catch(() => undefined);
    await expect
      .poll(() => manager.getAgent(id)?.lifecycle)
      .toBe(before === "idle" ? "error" : "running");
  };
  await setup(manager, worker.id, child.id, turn);

  const result = await manager.archiveAgent(worker.id, {
    parent,
    workerServerId: parent.serverId,
    mode,
  });
  if ("archived" in expected) {
    expect(result).toEqual({ archivedAt: expect.any(String) });
    expect((await storage.get(worker.id))?.archivedAt).toEqual(expect.any(String));
  } else {
    expect(result).toEqual(expected);
    expect((await storage.get(worker.id))?.archivedAt ?? null).toBeNull();
    expect((await storage.get(child.id))?.archivedAt ?? null).toBeNull();
  }
});

test("a plain archive asked to refuse when busy keeps a running thread and its parent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-refuse-busy-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class OpenTurnSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "open-turn";
      setImmediate(() =>
        this.pushEvent({
          type: "turn_started",
          provider: this.provider,
          turnId,
        }),
      );
      return { turnId };
    }
  }
  class OpenTurnClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OpenTurnSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new OpenTurnClient() },
    registry: storage,
    logger,
  });
  const thread = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    labels: { [PARENT_AGENT_ID_LABEL]: thread.id },
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    for (const agent of [thread, worker])
      if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  });

  await expect(manager.archiveBusyRefusal(thread.id)).resolves.toBeNull();
  void manager.runAgent(worker.id, "Build it").catch(() => undefined);
  await expect.poll(() => manager.getAgent(worker.id)?.lifecycle).toBe("running");
  await expect(manager.archiveBusyRefusal(worker.id)).resolves.toBe("working");
  await expect(manager.archiveBusyRefusal(thread.id)).resolves.toBe("subagents");
});

test("clearAgentAttention on errored agent stays cleared until a new error transition", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-error-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class FailingSession extends TestAgentSession {
    private attempt = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.attempt += 1;
      const attempt = this.attempt;
      const turnId = `fail-turn-${attempt}`;
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: `boom-${attempt}`,
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class FailingClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailingSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new FailingSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new FailingClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000130",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Attention transition test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "fail once")).rejects.toThrow("boom-1");
  await manager.flush();

  const afterFirstFailure = manager.getAgent(agent.id);
  expect(afterFirstFailure?.lifecycle).toBe("error");
  expect(afterFirstFailure?.attention.requiresAttention).toBe(true);
  expect(afterFirstFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });

  const persistedAfterFirstFailure = await storage.get(agent.id);
  expect(persistedAfterFirstFailure?.lastStatus).toBe("error");
  expect(persistedAfterFirstFailure?.requiresAttention).toBe(true);
  expect(persistedAfterFirstFailure?.attentionReason).toBe("error");

  await manager.clearAgentAttention(agent.id);
  manager.notifyAgentState(agent.id);
  await manager.flush();

  const afterClear = manager.getAgent(agent.id);
  expect(afterClear?.lifecycle).toBe("error");
  expect(afterClear?.attention).toEqual({ requiresAttention: false });

  const persistedAfterClear = await storage.get(agent.id);
  expect(persistedAfterClear?.lastStatus).toBe("error");
  expect(persistedAfterClear?.requiresAttention).toBe(false);
  expect(persistedAfterClear?.attentionReason).toBeNull();

  await expect(manager.runAgent(agent.id, "fail again")).rejects.toThrow("boom-2");
  await manager.flush();

  const afterSecondFailure = manager.getAgent(agent.id);
  expect(afterSecondFailure?.lifecycle).toBe("error");
  expect(afterSecondFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(attentionReasons).toEqual(["error", "error"]);

  const persistedAfterSecondFailure = await storage.get(agent.id);
  expect(persistedAfterSecondFailure?.lastStatus).toBe("error");
  expect(persistedAfterSecondFailure?.requiresAttention).toBe(true);
  expect(persistedAfterSecondFailure?.attentionReason).toBe("error");
});

test.each([
  ["autonomous", "turn_completed", "idle", "finished", undefined],
  ["autonomous", "turn_failed", "error", "error", "Retry failed."],
  ["foreground", "turn_completed", "idle", "finished", undefined],
  ["foreground", "turn_failed", "error", "error", "Retry failed."],
] as const)(
  "%s recovery clears error attention before %s",
  async (mode, terminal, status, expectedReason, lastError) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-recovery-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    class RecoverySession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        return { turnId: "recovered-turn" };
      }
    }

    class RecoveryClient extends TestAgentClient {
      readonly session = new RecoverySession({ provider: "codex", cwd: workdir });

      override async createSession(): Promise<AgentSession> {
        return this.session;
      }
    }

    const client = new RecoveryClient();
    const attentionReasons: Array<"finished" | "error" | "permission"> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      onAgentAttention: ({ reason }) => attentionReasons.push(reason),
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const running = waitForAgentLifecycle(manager, agent.id, "running");
    client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
    await running;
    const failed = waitForAgentLifecycle(manager, agent.id, "error");
    client.session.pushEvent({
      type: "turn_failed",
      provider: "codex",
      turnId: "failed-turn",
      error: "Selected model is at capacity.",
    });
    await failed;
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "error",
      attentionReason: "error",
      lastError: "Selected model is at capacity.",
    });

    const recovered = waitForAgentLifecycle(manager, agent.id, "running");
    const stream =
      mode === "foreground"
        ? drainAsyncGenerator(manager.streamAgent(agent.id, "Continue after capacity recovers."))
        : null;
    if (mode === "autonomous") {
      client.session.pushEvent({
        type: "turn_started",
        provider: "codex",
        turnId: "recovered-turn",
      });
    }
    await recovered;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBeUndefined();
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect((await storage.get(agent.id))?.lastError).toBeUndefined();

    const settled = waitForAgentLifecycle(manager, agent.id, status);
    client.session.pushEvent({
      type: terminal,
      provider: "codex",
      turnId: "recovered-turn",
      ...(terminal === "turn_failed" ? { error: "Retry failed." } : {}),
    });
    await settled;
    await stream;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBe(lastError);
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect((await storage.get(agent.id))?.lastError).toBe(lastError);
    expect(attentionReasons).toEqual(["error", expectedReason]);
  },
);

const oversizedPrompt = new SessionHostFrameTooLargeError(37 * 1024 * 1024, 32 * 1024 * 1024);

test.each([
  {
    failure: "a provider rejection records the attempt and a system error",
    error: new Error("Invalid request: missing field `text`"),
    timeline: [
      {
        type: "user_message",
        text: "fail before turn id",
        clientMessageId: "rejected-prompt",
        messageId: "rejected-prompt",
      },
      {
        type: "assistant_message",
        text: "[System Error] Invalid request: missing field `text`",
        messageId: expect.stringMatching(/^system-error-/),
      },
    ],
  },
  {
    // The composer or queue that submitted it keeps the attempt and shows the reason once.
    failure: "a prompt refused for size before sending records nothing",
    error: oversizedPrompt,
    timeline: [],
  },
])(
  "streamAgent clears pending run when startTurn fails before a turn id exists: $failure",
  async ({ error, timeline }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-start-turn-failure-"));
    const storagePath = join(workdir, "agents");
    const storage = new AgentStorage(storagePath, logger);

    class FailsOnceBeforeTurnSession extends TestAgentSession {
      private attempt = 0;

      override async startTurn(): Promise<{ turnId: string }> {
        this.attempt += 1;
        if (this.attempt === 1) {
          throw error;
        }
        return super.startTurn();
      }
    }

    class FailsOnceClient implements AgentClient {
      readonly provider = "codex" as const;
      readonly capabilities = TEST_CAPABILITIES;
      readonly session = new FailsOnceBeforeTurnSession({
        provider: "codex",
        cwd: workdir,
      });

      async isAvailable(): Promise<boolean> {
        return true;
      }

      async createSession(): Promise<AgentSession> {
        return this.session;
      }

      async resumeSession(): Promise<AgentSession> {
        return this.session;
      }
    }

    const manager = new AgentManager({
      clients: {
        codex: new FailsOnceClient(),
      },
      registry: storage,
      logger,
      idFactory: () => "00000000-0000-4000-8000-000000000131",
    });

    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        title: "Start turn failure cleanup",
      },
      undefined,
      { workspaceId: undefined },
    );

    await expect(
      manager.runAgent(agent.id, "fail before turn id", {
        clientMessageId: "rejected-prompt",
      }),
    ).rejects.toThrow(error.message);
    expect(manager.getTimeline(agent.id)).toEqual(timeline);

    await expect(manager.runAgent(agent.id, "second turn")).resolves.toEqual(
      expect.objectContaining({
        sessionId: expect.any(String),
        canceled: false,
      }),
    );
  },
);

test("acknowledged cancellation settles a pending run before it has a turn id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cancel-pending-start-"));
  const startEntered = deferred<void>();
  let rejectStart!: (error: Error) => void;
  const stalledStart = new Promise<{ turnId: string }>((_resolve, reject) => {
    rejectStart = reject;
  });

  class PendingStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      startEntered.resolve();
      return await stalledStart;
    }

    override async interrupt(): Promise<void> {}
  }

  class PendingStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PendingStartSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new PendingStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstRun = manager.runAgent(agent.id, "start a turn");
    void firstRun.catch(() => undefined);
    await startEntered.promise;

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.hasInFlightRun(agent.id)).toBe(true);

    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

    rejectStart(new Error("released canceled start"));
    await expect(firstRun).rejects.toThrow("released canceled start");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    rejectStart(new Error("test cleanup"));
    if (manager.getAgent("00000000-0000-4000-8000-000000000132")) {
      await manager.closeAgent("00000000-0000-4000-8000-000000000132");
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("workspace protection rejects live and stored chat archives while allowing runtime shutdown", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-workspace-protection-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let protectedWorkspace = true;
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    assertWorkspaceArchiveAllowed: async () => {
      if (protectedWorkspace) throw new Error("Workspace is protected");
    },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "standing",
    });
    await expect(manager.archiveAgent(agent.id)).rejects.toThrow("protected");
    expect(manager.getAgent(agent.id)).not.toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toBeFalsy();
    await manager.closeAgent(agent.id);
    await expect(manager.archiveSnapshot(agent.id, new Date().toISOString())).rejects.toThrow(
      "protected",
    );
    expect((await storage.get(agent.id))?.archivedAt).toBeFalsy();
    protectedWorkspace = false;
    await manager.archiveSnapshot(agent.id, new Date().toISOString());
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a thread archive guard replaces the workspace guard for thread archives", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thread-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const checks: { workspaceId: string; agentId: string; running: boolean }[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    assertWorkspaceArchiveAllowed: async () => {
      throw new Error("Workspace is protected");
    },
    assertThreadArchiveAllowed: async (input) => {
      checks.push(input);
    },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "system",
    });
    await manager.assertAgentArchiveAllowed(agent.id);
    await manager.archiveAgent(agent.id);
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
    expect(checks[0]).toEqual({ workspaceId: "system", agentId: agent.id, running: false });
    expect(checks.every((check) => check.agentId === agent.id && !check.running)).toBe(true);
  } finally {
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiveAgent persists archivedAt and updatedAt before emitting closed state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycles: string[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agent.id) {
        lifecycles.push(event.agent.lifecycle);
      }
    },
    { agentId: agent.id, replayState: false },
  );

  const { archivedAt } = await manager.archiveAgent(agent.id);
  const stored = await storage.get(agent.id);

  expect(stored).toMatchObject({
    id: agent.id,
    archivedAt,
    lastStatus: "closed",
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  });
  expect(
    Math.abs(new Date(stored!.updatedAt).getTime() - new Date(archivedAt).getTime()),
  ).toBeLessThanOrEqual(5);
  expect(lifecycles.slice(-2)).toEqual(["idle", "closed"]);
});

test("fires onAgentArchived for archived parent and cascaded children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const liveParent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const liveChild = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Child" },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: liveParent.id }, workspaceId: undefined },
  );

  await manager.archiveAgent(liveParent.id);
  expect([...archivedIds].sort()).toEqual([liveChild.id, liveParent.id].sort());
});

test("fires onAgentArchived for stored-only snapshot archives", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-snapshot-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const storedOnly = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored only",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(storedOnly.id);

  await manager.archiveSnapshot(storedOnly.id, new Date().toISOString());
  expect(archivedIds).toEqual([storedOnly.id]);
});

test("native archive and restore release the loaded session writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-native-archive-writer-"));
  class WriterClient extends NativeArchiveRecordingClient {
    session: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new CloseRecordingTestAgentSession(config);
      return this.session;
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return this.createSession({ provider: "codex", cwd: workdir, ...config });
    }
    override async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.archiveNativeSession(handle);
    }
    override async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.unarchiveNativeSession(handle);
    }
  }
  const client = new WriterClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.archiveAgent(agent.id);
    expect(client.archivedHandles).toHaveLength(1);
    // Opening archived history can retain a writer, including records archived by older daemons.
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
    await manager.unarchiveSnapshot(agent.id);
    expect(client.unarchivedHandles).toHaveLength(1);
    expect((await storage.get(agent.id))?.archivedAt).toBeNull();
    expect(client.session?.closed).toBe(true);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unarchiveSnapshot skips native provider unarchive for active records", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Active unarchive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const unarchived = await manager.unarchiveSnapshot(agent.id);

  expect(unarchived).toBe(false);
  expect(client.unarchivedHandles).toEqual([]);
});

// Row F11 of the filing table in thread-folder-filing.ts.
test("F11: a folder label written to an archived thread survives its restore", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-folder-label-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new NativeArchiveRecordingClient() },
    registry: storage,
    logger,
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.archiveAgent(agent.id);
    await manager.updateAgentMetadata(agent.id, { labels: { "vorteo.folder-id": "f1" } });
    const archived = await storage.get(agent.id);
    expect(archived?.archivedAt).toEqual(expect.any(String));
    expect(archived?.labels["vorteo.folder-id"]).toBe("f1");

    await manager.unarchiveSnapshot(agent.id);
    const restored = await storage.get(agent.id);
    expect(restored?.archivedAt).toBeNull();
    expect(restored?.labels["vorteo.folder-id"]).toBe("f1");
  } finally {
    for (const live of manager.listAgents()) await manager.closeAgent(live.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

async function retainedRecoveryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "retained-agent-recovery-"));
  const storage = new AgentStorage(join(directory, "agents"), logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent(
    { provider: "codex", cwd: directory, title: "Retained" },
    undefined,
    { workspaceId: "retained-workspace" },
  );
  await manager.archiveAgent(agent.id);
  const expected = structuredClone((await storage.get(agent.id))!);
  return { directory, storage, client, manager, expected };
}

test("guarded retained recovery restores only native archive state without loading a runtime", async () => {
  const f = await retainedRecoveryFixture();
  try {
    const restored = await f.manager.unarchiveRetainedSnapshot({
      expected: f.expected,
      assertCurrent() {},
    });
    expect(restored).toEqual({ ...f.expected, archivedAt: null, updatedAt: expect.any(String) });
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
    expect(f.client.unarchivedHandles).toEqual([f.expected.persistence]);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery refuses changed identity before native restoration", async () => {
  const f = await retainedRecoveryFixture();
  try {
    await f.storage.upsert({
      ...f.expected,
      config: { ...f.expected.config, model: "changed-model" },
    });
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("identity or recovery action changed");
    expect(f.client.unarchivedHandles).toEqual([]);
    expect((await f.storage.get(f.expected.id))?.archivedAt).toBe(f.expected.archivedAt);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery refuses a loaded runtime without interrupting it", async () => {
  const f = await retainedRecoveryFixture();
  try {
    await f.manager.unarchiveSnapshot(f.expected.id);
    await ensureAgentLoaded(f.expected.id, {
      agentManager: f.manager,
      agentStorage: f.storage,
      logger,
    });
    const loaded = f.manager.getAgent(f.expected.id);
    const calls = f.client.unarchivedHandles.length;
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("loaded agent runtime");
    expect(f.manager.getAgent(f.expected.id)).toEqual(loaded);
    expect(f.client.unarchivedHandles).toHaveLength(calls);
    await f.manager.closeAgent(f.expected.id);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery preserves post-provider record drift as a partial failure", async () => {
  const f = await retainedRecoveryFixture();
  try {
    const changed = { ...f.expected, labels: { ...f.expected.labels, changed: "yes" } };
    f.client.readArchivedAtDuringUnarchive = async () => {
      await f.storage.upsert(changed);
      return changed.archivedAt;
    };
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("changed");
    expect(f.client.unarchivedHandles).toEqual([f.expected.persistence]);
    expect(await f.storage.get(f.expected.id)).toEqual(changed);
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each(["provider", "workspace", "persistence", "archive-action"] as const)(
  "guarded retained recovery rejects %s identity drift before native restoration",
  async (field) => {
    const f = await retainedRecoveryFixture();
    try {
      const changed = structuredClone(f.expected);
      if (field === "provider") changed.provider = "claude";
      if (field === "workspace") changed.workspaceId = "foreign-workspace";
      if (field === "persistence")
        changed.persistence = { ...changed.persistence!, sessionId: "foreign-session" };
      if (field === "archive-action") changed.archivedAt = null;
      await f.storage.upsert(changed);
      await expect(
        f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
      ).rejects.toThrow("identity or recovery action changed");
      expect(f.client.unarchivedHandles).toEqual([]);
      expect(await f.storage.get(f.expected.id)).toEqual(changed);
    } finally {
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
);

test("guarded retained recovery refuses missing native restoration support without changing retained state", async () => {
  const f = await retainedRecoveryFixture();
  try {
    Object.defineProperty(f.client, "unarchiveNativeSession", {
      value: undefined,
      configurable: true,
    });
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("does not support native archive restoration");
    expect(await f.storage.get(f.expected.id)).toEqual(f.expected);
    expect(f.client.unarchivedHandles).toEqual([]);
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery refuses native restoration method drift after provider side effects", async () => {
  const f = await retainedRecoveryFixture();
  try {
    f.client.readArchivedAtDuringUnarchive = async () => {
      Object.defineProperty(f.client, "unarchiveNativeSession", {
        value: undefined,
        configurable: true,
      });
      return f.expected.archivedAt;
    };
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("native restoration provider changed");
    expect(await f.storage.get(f.expected.id)).toEqual(f.expected);
    expect(f.client.unarchivedHandles).toHaveLength(1);
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery preserves native provider failure without clearing the record", async () => {
  const f = await retainedRecoveryFixture();
  try {
    f.client.unarchiveFailure = new Error("Provider restoration uncertain");
    await expect(
      f.manager.unarchiveRetainedSnapshot({ expected: f.expected, assertCurrent() {} }),
    ).rejects.toThrow("Provider restoration uncertain");
    expect(f.client.unarchivedHandles).toHaveLength(1);
    expect(await f.storage.get(f.expected.id)).toEqual(f.expected);
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery fails stop on custody revocation after native restoration", async () => {
  const f = await retainedRecoveryFixture();
  let revoked = false;
  try {
    f.client.readArchivedAtDuringUnarchive = async () => {
      revoked = true;
      return f.expected.archivedAt;
    };
    await expect(
      f.manager.unarchiveRetainedSnapshot({
        expected: f.expected,
        assertCurrent() {
          if (revoked) throw new Error("Custody revoked");
        },
      }),
    ).rejects.toThrow("Custody revoked");
    expect(f.client.unarchivedHandles).toHaveLength(1);
    expect(await f.storage.get(f.expected.id)).toEqual(f.expected);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("guarded retained recovery retains an applied result after post-persistence custody failure", async () => {
  const f = await retainedRecoveryFixture();
  try {
    await expect(
      f.manager.unarchiveRetainedSnapshot({
        expected: f.expected,
        assertCurrent() {
          if (f.storage.getLoadedRecord(f.expected.id)?.archivedAt === null)
            throw new Error("Custody revoked after persistence");
        },
      }),
    ).rejects.toThrow("Custody revoked after persistence");
    expect(f.client.unarchivedHandles).toHaveLength(1);
    expect(await f.storage.get(f.expected.id)).toEqual({
      ...f.expected,
      archivedAt: null,
      updatedAt: expect.any(String),
    });
    expect(f.manager.getAgent(f.expected.id)).toBeNull();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("unarchiveSnapshot unarchives native provider storage before clearing archivedAt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive target",
    },
    undefined,
    {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: "archived-parent", retained: "yes" },
    },
  );
  await manager.archiveAgent(agent.id);
  client.readArchivedAtDuringUnarchive = async () => (await storage.get(agent.id))?.archivedAt;

  const unarchived = await manager.unarchiveSnapshot(agent.id, {
    workspaceId: "ws-restored",
    labels: { [PARENT_AGENT_ID_LABEL]: null, source: "reimport" },
  });
  const stored = await storage.get(agent.id);

  expect(unarchived).toBe(true);
  expect(client.archivedHandles).toHaveLength(1);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(client.archivedAtDuringUnarchive).toEqual(expect.any(String));
  expect(stored?.archivedAt).toBeNull();
  expect(stored?.workspaceId).toBe("ws-restored");
  expect(stored?.labels).toEqual({ retained: "yes", source: "reimport" });
});

test("unarchiveSnapshotByHandle unarchives native provider storage for the matched snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-handle-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive by handle target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  const archived = await storage.get(agent.id);
  if (!archived?.persistence) {
    throw new Error("expected archived snapshot to have persistence");
  }

  await manager.unarchiveSnapshotByHandle(archived.persistence);

  const stored = await storage.get(agent.id);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(stored?.archivedAt).toBeNull();
});

test("unarchiveSnapshot keeps the stored record archived when native unarchive fails", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-failure-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive failure target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  client.unarchiveFailure = new Error("provider still archived");

  await expect(manager.unarchiveSnapshot(agent.id)).rejects.toThrow("provider still archived");

  const stored = await storage.get(agent.id);
  expect(stored?.archivedAt).toEqual(expect.any(String));
  expect(client.unarchivedHandles).toHaveLength(1);
});

test("archiveAgent cascade archives in-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-contract-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const unrelated = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Unrelated",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.archiveAgent(parent.id);

  const storedParent = await storage.get(parent.id);
  const storedChild = await storage.get(child.id);
  const storedUnrelated = await storage.get(unrelated.id);

  expectArchivedAgentRecord(storedParent, "closed");
  expectArchivedAgentRecord(storedChild, "closed");
  expect(storedUnrelated?.archivedAt).toBeUndefined();
});

test("archiveAgent detaches an open same-workspace child instead of cascading", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "true",
      },
    },
  );

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
  expect(storedChild?.labels[DESKTOP_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(storedChild?.labels[MOBILE_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(manager.getAgent(child.id)?.id).toBe(child.id);
});

test("archiveAgent detaches a cross-workspace child even when its tab is closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-cross-workspace-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Cross-workspace child" },
    undefined,
    {
      workspaceId: "workspace-b",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false",
      },
    },
  );

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.workspaceId).toBe("workspace-b");
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent re-reads a child before deciding whether to cascade", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-fresh-child-"));

  class ChildOpensAfterCascadeListStorage extends AgentStorage {
    childId: string | null = null;

    override async list(): Promise<StoredAgentRecord[]> {
      const records = await super.list();
      const parentIsArchived = records.some(
        (record) => record.id !== this.childId && Boolean(record.archivedAt),
      );
      const staleChild = records.find((record) => record.id === this.childId);
      if (parentIsArchived && staleChild) {
        await super.upsert({
          ...staleChild,
          labels: { ...staleChild.labels, [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
        });
      }
      return records;
    }
  }

  const storage = new ChildOpensAfterCascadeListStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Late-open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
      },
    },
  );
  storage.childId = child.id;

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cannot overtake a received child open-tab update", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-race-"));
  const markerWriteStarted = deferred<void>();
  const releaseMarkerWrite = deferred<void>();

  class BlockingOpenMarkerStorage extends AgentStorage {
    childId: string | null = null;

    override async applySnapshot(
      agent: ManagedAgent,
      options?: { title?: string | null; internal?: boolean },
    ): Promise<void> {
      if (agent.id === this.childId && agent.labels[MOBILE_OPEN_AGENT_TAB_LABEL] === "true") {
        markerWriteStarted.resolve();
        await releaseMarkerWrite.promise;
      }
      await super.applySnapshot(agent, options);
    }
  }

  const storage = new BlockingOpenMarkerStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Opening child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    },
  );
  storage.childId = child.id;

  const markOpen = manager.updateAgentMetadata(child.id, {
    labels: { [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
  });
  await markerWriteStarted.promise;
  const archiveParent = manager.archiveAgent(parent.id);
  releaseMarkerWrite.resolve();
  await Promise.all([markOpen, archiveParent]);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cascade closes a running child runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-running-child-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const finishRun = deferred<void>();

  class RunningChildSession extends TestAgentSession {
    closeCalled = false;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "running-child-turn";
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await finishRun.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }

    override async close(): Promise<void> {
      this.closeCalled = true;
    }
  }

  class RunningChildClient extends TestAgentClient {
    readonly sessions: RunningChildSession[] = [];

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new RunningChildSession(config);
      this.sessions.push(session);
      return session;
    }
  }

  const client = new RunningChildClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Running Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const childSession = client.sessions[1];
  const childLifecycleEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        childLifecycleEvents.push(event.agent.lifecycle);
      }
    },
    { agentId: child.id, replayState: false },
  );
  const childRun = manager.streamAgent(child.id, "keep running");
  const drainChildRun = (async () => {
    for await (const _event of childRun) {
      // Drain the foreground turn while archive closes it.
    }
  })();

  await manager.waitForAgentRunStart(child.id);

  await manager.archiveAgent(parent.id);
  finishRun.resolve();
  await drainChildRun;
  unsubscribe();

  expect(childSession?.closeCalled).toBe(true);
  expect(manager.getAgent(child.id)).toBeNull();
  expect(childLifecycleEvents).toContain("closed");
});

test("archiveAgent cascade archives off-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-off-memory-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(child.id);

  await manager.archiveAgent(parent.id);

  expectArchivedAgentRecord(await storage.get(child.id), "idle");
});

test("archiveAgent cascade notifies subscribers for in-memory and off-memory children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-notifications-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const inMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "In-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const offMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(offMemoryChild.id);
  const cascadedChildEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state") {
        return;
      }
      if (event.agent.id === inMemoryChild.id || event.agent.id === offMemoryChild.id) {
        cascadedChildEvents.push(event.agent.id);
      }
    },
    { replayState: false },
  );

  await manager.archiveAgent(parent.id);
  unsubscribe();

  expect({
    inMemoryChildNotified: cascadedChildEvents.includes(inMemoryChild.id),
    offMemoryChildNotified: cascadedChildEvents.includes(offMemoryChild.id),
  }).toEqual({
    inMemoryChildNotified: true,
    offMemoryChildNotified: true,
  });
});

test("archiveAgent cascade surfaces partial child archive failures", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-partial-failure-"));
  const storagePath = join(workdir, "agents");
  let failingChildId: string | null = null;

  class FailingChildArchiveStorage extends AgentStorage {
    override async upsert(record: StoredAgentRecord): Promise<void> {
      if (record.id === failingChildId && record.archivedAt) {
        throw new Error(`Injected cascade archive failure for ${record.id}`);
      }
      await super.upsert(record);
    }
  }

  const storage = new FailingChildArchiveStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Failing Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  failingChildId = child.id;

  await expect(manager.archiveAgent(parent.id)).rejects.toThrow(
    `Injected cascade archive failure for ${child.id}`,
  );
});

test("turn_failed emits a system error assistant timeline message and keeps error lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class TurnFailedSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-failed-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "invalid model id",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class TurnFailedClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TurnFailedSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new TurnFailedSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TurnFailedClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Turn failed test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("invalid model id");

  const snapshot = manager.getAgent(agent.id);
  expect(snapshot?.lifecycle).toBe("error");
  expect(snapshot?.lastError).toBe("invalid model id");

  const systemErrors = manager
    .getTimeline(agent.id)
    .filter(
      (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.includes("[System Error]"),
    );
  expect(systemErrors).toHaveLength(1);
  expect(systemErrors[0]?.text).toContain("invalid model id");
});

test("turn_failed surfaces provider code and diagnostic in system error message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-detail-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DetailedFailureSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-detailed-fail-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "Provider execution failed",
          code: "126",
          diagnostic: "No preset version installed for command claude",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class DetailedFailureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DetailedFailureSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new DetailedFailureSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new DetailedFailureClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Detailed failure test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("Provider execution failed");

  expect(manager.getAgent(agent.id)?.lastError).toBe("Provider execution failed");

  const systemError = manager
    .getTimeline(agent.id)
    .find(
      (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.includes("[System Error]"),
    );
  expect(systemError?.text).toContain("Provider execution failed");
  expect(systemError?.text).toContain("code: 126");
  expect(systemError?.text).toContain("No preset version installed for command claude");
});

test("permission request notifies once without forcing unread attention state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-permission-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const releasePermissionResolution = deferred<void>();

  class PermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-perm-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request: {
            id: "perm-1",
            provider: this.provider,
            kind: "tool",
            name: "Read file",
          },
          turnId,
        });
        await releasePermissionResolution.promise;
        this.pushEvent({
          type: "permission_resolved",
          provider: this.provider,
          requestId: "perm-1",
          resolution: { behavior: "allow" },
          turnId,
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class PermissionClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PermissionSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new PermissionSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new PermissionClient(),
    },
    registry: storage,
    logger,
    permissionOwnerEscalationMs: 20,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Permission transition test",
    },
    undefined,
    { workspaceId: undefined, createdByAgentId: "lead" },
  );
  let leadWatching = true;
  manager.setCreatorWatchProbe(
    (creator, child) => leadWatching && creator === "lead" && child === agent.id,
  );

  const stream = manager.streamAgent(agent.id, "permission flow");
  await stream.next(); // turn_started
  await stream.next(); // permission_requested

  const withPermissionPending = manager.getAgent(agent.id);
  expect(withPermissionPending?.pendingPermissions.size).toBe(1);
  expect(withPermissionPending?.attention).toEqual({ requiresAttention: false });
  // #659: the daemon records when it was asked and whether the creator is watching, and flags an
  // approval still unanswered after the bound for the owner.
  const asked = withPermissionPending?.pendingPermissions.get("perm-1");
  expect(asked?.metadata?.askedAt).toEqual(expect.any(String));
  expect(asked?.metadata?.ownerEscalated).toBeUndefined();
  expect(withPermissionPending?.permissionWatchedByCreator).toBe(true);
  leadWatching = false;
  manager.refreshCreatorWatch(agent.id);
  expect(manager.getAgent(agent.id)?.permissionWatchedByCreator).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(
    manager.getAgent(agent.id)?.pendingPermissions.get("perm-1")?.metadata?.ownerEscalated,
  ).toBe(true);

  // Release permission resolution and drain the rest of the stream
  releasePermissionResolution.resolve();
  while (!(await stream.next()).done) {
    // no-op
  }

  expect(attentionReasons).toContain("permission");
});

// #659 second review: answering one approval refreshes the session's pending list. The other
// approval must keep the time it was asked and still reach the owner after the bound.
test("answering one approval keeps the other's escalation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-escalation-"));
  const pending = new Map<string, AgentPermissionRequest>();
  class TwoPermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-two";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        for (const id of ["perm-a", "perm-b"]) {
          const request = { id, provider: this.provider, kind: "tool" as const, name: "Bash" };
          pending.set(id, request);
          this.pushEvent({
            type: "permission_requested",
            provider: this.provider,
            request,
            turnId,
          });
        }
      }, 0);
      return { turnId };
    }
    override getPendingPermissions() {
      // The session's own objects, without anything the daemon recorded.
      return [...pending.values()].map((request) => structuredClone(request));
    }
    override async respondToPermission(requestId: string): Promise<void> {
      pending.delete(requestId);
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TwoPermissionSession(config);
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    permissionOwnerEscalationMs: 60,
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const stream = manager.streamAgent(agent.id, "two at once");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.pendingPermissions.size).toBe(2));
    const askedAt = manager.getAgent(agent.id)?.pendingPermissions.get("perm-b")?.metadata?.askedAt;
    expect(askedAt).toEqual(expect.any(String));
    await manager.respondToPermission(agent.id, "perm-a", { behavior: "allow" });
    const remaining = manager.getAgent(agent.id)?.pendingPermissions;
    expect([...(remaining?.keys() ?? [])]).toEqual(["perm-b"]);
    expect(remaining?.get("perm-b")?.metadata?.askedAt).toBe(askedAt);
    await vi.waitFor(() =>
      expect(
        manager.getAgent(agent.id)?.pendingPermissions.get("perm-b")?.metadata?.ownerEscalated,
      ).toBe(true),
    );
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

// #646: the escalation timer runs on the monotonic clock, while the bound is checked against the
// wall clock. A wall clock a few milliseconds behind, as on a loaded or slewed CI runner, made the
// timer fire "early"; the approval was skipped and, with no timer left, never reached the owner.
test("an approval escalates even when the wall clock lags its timer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-escalation-lag-"));
  class OnePermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-lag";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request: { id: "perm-lag", provider: this.provider, kind: "tool", name: "Bash" },
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OnePermissionSession(config);
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    permissionOwnerEscalationMs: 200,
  });
  const realNow = Date.now.bind(Date);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const stream = manager.streamAgent(agent.id, "lagging clock");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.pendingPermissions.size).toBe(1), {
      interval: 5,
    });
    // Well before the bound, the wall clock starts reading 5 ms behind the timers.
    vi.spyOn(Date, "now").mockImplementation(() => realNow() - 5);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      manager.getAgent(agent.id)?.pendingPermissions.get("perm-lag")?.metadata?.ownerEscalated,
    ).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});
// #660: "Open thread" needs the position. Claude stamps the time on its own requests, and the
// daemon took that to mean the whole context was recorded, so those approvals had no position.
test("an approval the provider already timed still records where it was asked", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-approval-position-"));
  const providerAskedAt = "2026-12-05T05:26:51.681Z";
  class StampedPermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-stamped";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          item: { type: "assistant_message", text: "About to run a command." },
          turnId,
        });
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request: {
            id: "perm-stamped",
            provider: this.provider,
            kind: "tool",
            name: "Bash",
            metadata: { askedAt: providerAskedAt },
          },
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StampedPermissionSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const stream = manager.streamAgent(agent.id, "stamped approval");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.pendingPermissions.size).toBe(1), {
      interval: 5,
    });
    const metadata = manager.getAgent(agent.id)?.pendingPermissions.get("perm-stamped")?.metadata;
    // The provider's time is kept, never restarted.
    expect(metadata?.askedAt).toBe(providerAskedAt);
    const row = (await manager.getTimelineRows(agent.id)).find(
      (entry) => entry.item.type === "assistant_message",
    );
    expect(row).toBeDefined();
    expect(metadata?.askedSeq).toBe(row?.seq);
    expect(metadata?.askedEpoch).toBe(manager.fetchTimeline(agent.id).epoch);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("respondToPermission updates currentModeId after plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Create a session that simulates plan approval mode change
  let sessionMode = "plan";
  class PlanModeTestSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `plan-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return { provider: this.provider, sessionId: this.id, model: null, modeId: sessionMode };
    }

    async getAvailableModes() {
      return [
        { id: "plan", label: "Plan" },
        { id: "acceptEdits", label: "Accept Edits" },
      ];
    }

    async getCurrentMode() {
      return sessionMode;
    }

    async setMode(modeId: string): Promise<void> {
      sessionMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(_requestId: string, response: { behavior: string }): Promise<void> {
      // Simulate what claude-agent.ts does: when plan permission is approved,
      // it calls setMode("acceptEdits") internally
      if (response.behavior === "allow") {
        sessionMode = "acceptEdits";
      }
    }

    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class PlanModeTestClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    resumedModeId: string | null | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new PlanModeTestSession();
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumedModeId = overrides?.modeId;
      return new PlanModeTestSession();
    }
  }

  const client = new PlanModeTestClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  // Create agent in plan mode
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.currentModeId).toBe("plan");

  // Simulate a pending plan permission request
  const agent = manager.getAgent(snapshot.id)!;
  const permissionRequest = {
    id: "perm-123",
    provider: "codex" as const,
    name: "ExitPlanMode",
    kind: "plan" as const,
    input: { plan: "Test plan" },
  };
  agent.pendingPermissions.set(permissionRequest.id, permissionRequest);

  // Approve the plan permission
  await manager.respondToPermission(snapshot.id, "perm-123", {
    behavior: "allow",
  });

  // The session's mode has changed to "acceptEdits" internally
  // The manager should have updated currentModeId to reflect this
  const updatedAgent = manager.getAgent(snapshot.id);
  expect(updatedAgent?.currentModeId).toBe("acceptEdits");

  await manager.flush();
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("acceptEdits");

  // The provider-managed switch must also reach config.modeId — otherwise a
  // reload resumes the session with the stale creation-time mode ("plan").
  expect(persisted?.config?.modeId).toBe("acceptEdits");
  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("acceptEdits");
  expect(client.resumedModeId).toBe("acceptEdits");
});

test("respondToPermission refreshes features and runtime info after provider-managed plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class RefreshingPermissionSession extends TestAgentSession {
    private featureState: AgentFeature[] = [
      createFeature({ id: "fast_mode", label: "Fast", value: true }),
      createFeature({ id: "plan_mode", label: "Plan", value: true }),
    ];
    private modeId = "auto";
    private pending = [
      {
        id: "perm-plan-1",
        provider: "codex" as const,
        name: "CodexPlanApproval",
        kind: "plan" as const,
        input: { plan: "- Implement the feature" },
      },
    ];

    get features(): AgentFeature[] {
      return this.featureState;
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
        extra: { collaborationMode: this.features[1]?.value ? "Plan" : "Code" },
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.modeId = "auto";
      this.pending = [];
      this.featureState = [
        createFeature({ id: "fast_mode", label: "Fast", value: true }),
        createFeature({ id: "plan_mode", label: "Plan", value: false }),
      ];
    }
  }

  class RefreshingPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RefreshingPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new RefreshingPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(snapshot.id);
  if (!agent) {
    throw new Error("Expected managed agent");
  }
  agent.pendingPermissions.set("perm-plan-1", {
    id: "perm-plan-1",
    provider: "codex",
    name: "CodexPlanApproval",
    kind: "plan",
    input: { plan: "- Implement the feature" },
  });

  await manager.respondToPermission(snapshot.id, "perm-plan-1", {
    behavior: "allow",
    selectedActionId: "implement",
  });

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.pendingPermissions.size).toBe(0);
  expect(updated?.features).toEqual([
    createFeature({ id: "fast_mode", label: "Fast", value: true }),
    createFeature({ id: "plan_mode", label: "Plan", value: false }),
  ]);
  expect(updated?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    extra: { collaborationMode: "Code" },
  });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.features).toEqual([
    createFeature({ id: "fast_mode", label: "Fast", value: true }),
    createFeature({ id: "plan_mode", label: "Plan", value: false }),
  ]);
});

test("respondToPermission emits refreshed state before permission_resolved", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-permission-order-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class OrderedPermissionSession extends TestAgentSession {
    private featureState: AgentFeature[] = [
      createFeature({ id: "fast_mode", label: "Fast", value: true }),
    ];
    private modeId = "plan";
    private pending = [
      {
        id: "perm-order-1",
        provider: "codex" as const,
        name: "ExitPlanMode",
        kind: "plan" as const,
        input: { plan: "- Do the work" },
      },
    ];

    get features(): AgentFeature[] {
      return this.featureState;
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.pushEvent({
        type: "permission_resolved",
        provider: this.provider,
        requestId: "perm-order-1",
        resolution: { behavior: "allow" },
      });
      this.modeId = "acceptEdits";
      this.featureState = [createFeature({ id: "fast_mode", label: "Fast", value: false })];
      this.pending = [];
    }
  }

  class OrderedPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OrderedPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new OrderedPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const seen: string[] = [];
  manager.subscribe((event) => {
    if ("agentId" in event && event.agentId !== snapshot.id) {
      return;
    }
    if (event.type === "agent_state" && event.agent.id === snapshot.id) {
      const fastMode = event.agent.features?.find((feature) => feature.id === "fast_mode");
      seen.push(
        `state:${event.agent.currentModeId}:${String(fastMode?.type === "toggle" ? fastMode.value : null)}`,
      );
      return;
    }
    if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
      seen.push(`resolved:${event.event.requestId}`);
    }
  });

  await manager.respondToPermission(snapshot.id, "perm-order-1", {
    behavior: "allow",
  });

  const refreshedStateIndex = seen.findIndex((entry) => entry === "state:acceptEdits:false");
  const resolvedIndex = seen.findIndex((entry) => entry === "resolved:perm-order-1");
  expect(refreshedStateIndex).toBeGreaterThanOrEqual(0);
  expect(resolvedIndex).toBeGreaterThan(refreshedStateIndex);
});

test("close during in-flight stream does not clear persistence sessionId", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CloseRaceSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private threadId: string | null = this.id;
    private closed = false;
    private subscribers = new Set<(event: AgentStreamEvent) => void>();
    private turnIdCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      // Push turn_started, then block until closed
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        // The turn will be canceled when close() is called
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subscribers.add(callback);
      return () => {
        this.subscribers.delete(callback);
      };
    }

    private pushEvent(event: AgentStreamEvent): void {
      for (const cb of this.subscribers) {
        try {
          cb(event);
        } catch {
          /* isolation */
        }
      }
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.threadId,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      if (!this.threadId) {
        return null;
      }
      return { provider: this.provider, sessionId: this.threadId };
    }

    async interrupt(): Promise<void> {
      this.closed = true;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "interrupted",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }

    async close(): Promise<void> {
      this.closed = true;
      this.threadId = null;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "closed",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }
  }

  class CloseRaceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new CloseRaceClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  await stream.next();

  await manager.closeAgent(snapshot.id);

  // Drain stream finalizer path after close().
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  await manager.flush();
  await storage.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.persistence?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("closeAgent persists one final closed snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-no-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const applySnapshotSpy = vi.spyOn(storage, "applySnapshot");
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  try {
    const snapshot = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );

    await manager.flush();
    const persistCountBeforeClose = applySnapshotSpy.mock.calls.length;

    await manager.closeAgent(snapshot.id);
    await manager.flush();

    expect(applySnapshotSpy).toHaveBeenCalledTimes(persistCountBeforeClose + 1);
  } finally {
    applySnapshotSpy.mockRestore();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle runtime cleanup honors a provider veto and resumes the saved conversation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-cleanup-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let safe = false;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = await super.createSession(config);
      session.canStopRuntime = async () => safe;
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const collect = runtimeCleanup(manager);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const now = new Date(Date.now() + 61 * 60_000);
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    safe = true;
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    const later = new Date(now.getTime() + 61 * 60_000);
    expect((await collect({ now: later })).collected).toEqual([
      { agentId: agent.id, provider: "codex", sessionId: agent.persistence?.sessionId },
    ]);
    expect(manager.getAgent(agent.id)).toBeNull();
    const resumed = await ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(agent.id);
    expect(resumed.persistence).toEqual(agent.persistence);
    await manager.runAgent(agent.id, "Continue the saved conversation");
  } finally {
    await manager.closeAgent(manager.listAgents()[0]?.id ?? "missing").catch(() => undefined);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle agents remain resident until an explicit lifecycle action closes them", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-residency-"));
  let closeCount = 0;
  let resumeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeCount += 1;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(closeCount).toBe(0);

    await manager.runAgent(agent.id, "Continue on the resident runtime");

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(resumeCount).toBe(0);
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiving a closed parent still cascades to its managed children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-parent-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Closed parent" },
      undefined,
      { workspaceId: undefined },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Managed child" },
      undefined,
      {
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        workspaceId: undefined,
      },
    );

    await manager.closeAgent(parent.id);
    await manager.archiveSnapshot(parent.id, new Date().toISOString());

    expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
    expect((await storage.get(child.id))?.archivedAt).toEqual(expect.any(String));
    expect(manager.getAgent(child.id)).toBeNull();
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ensureUnarchivedAgentLoaded does not resume an archived agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-load-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.archiveSnapshot(agent.id, new Date().toISOString());

    await expect(
      ensureUnarchivedAgentLoaded(agent.id, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toThrow(`Agent is archived: ${agent.id}`);
    expect(manager.getAgent(agent.id)).toBeNull();
  } finally {
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive waits for an in-flight resume and then closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-resume-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const load = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    resumeAllowed.resolve();
    await archive;

    await expect(load).resolves.toMatchObject({ id: agent.id });
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive closes a shared resume before a later protected load returns", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-shared-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const sharedLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const protectedLoad = ensureUnarchivedAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    resumeAllowed.resolve();
    await archive;

    await sharedLoad;
    await expect(protectedLoad).rejects.toThrow(`Agent is archived: ${agent.id}`);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a shared agent load upgrades provider history hydration to broadcast", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shared-load-broadcast-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const historyStarted = deferred<void>();
  const historyAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
          historyStarted.resolve();
          await historyAllowed.promise;
          yield {
            type: "timeline",
            provider: "codex",
            item: { type: "assistant_message", text: "Recovered history" },
          };
        }
      })({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.deleteAgentState(agent.id);
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    const quietLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await historyStarted.promise;
    const broadcastingLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      broadcastTimeline: true,
      logger,
    });
    historyAllowed.resolve();
    await Promise.all([quietLoad, broadcastingLoad]);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent_stream",
        agentId: agent.id,
        event: expect.objectContaining({
          type: "timeline",
          item: { type: "assistant_message", text: "Recovered history" },
        }),
      }),
    );
  } finally {
    historyAllowed.resolve();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("explicit close cancels running provider subagents before resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-running",
        title: "Provider child",
        status: "running",
      },
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        title: "Finishing provider child",
        status: "running",
      },
    });
    await manager.flush();

    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        status: "completed",
      },
    });
    await manager.closeAgent(parent.id);
    await ensureAgentLoaded(parent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });

    expect(manager.getProviderSubagent(parent.id, "provider-child-running")?.status).toBe(
      "canceled",
    );
    expect(manager.getProviderSubagent(parent.id, "provider-child-finishing")?.status).toBe(
      "completed",
    );
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("load waits for an in-flight explicit close and creates one resumed runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-explicit-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    resumeCount = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeCount += 1;
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000216",
      { workspaceId: undefined },
    );
    const close = manager.closeAgent(created.id);
    await closeStarted.promise;
    const loads = Promise.all([
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ]);

    expect(client.resumeCount).toBe(0);
    closeAllowed.resolve();
    const [first, second] = await loads;
    await close;

    expect(first.id).toBe(created.id);
    expect(second.id).toBe(created.id);
    expect(client.resumeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    await manager.closeAgent("00000000-0000-4000-8000-000000000216").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent explicit closes tear down the runtime once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-concurrent-close-"));
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  let closeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstClose = manager.closeAgent(agent.id);
    await closeStarted.promise;
    const secondClose = manager.closeAgent(agent.id);

    closeAllowed.resolve();
    await Promise.all([firstClose, secondClose]);

    expect(closeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider close failure retains the runtime for cleanup instead of allowing another writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-failure-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          throw new Error("provider cleanup failed");
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000217",
      { workspaceId: undefined },
    );
    await expect(manager.closeAgent(created.id)).rejects.toThrow("provider cleanup failed");
    expect(manager.getAgent(created.id)?.session).toBe(created.session);
    const stored = await storage.get(created.id);
    expect(stored).toMatchObject({ lastStatus: "idle" });
    expect(stored?.archivedAt).toBeFalsy();

    await expect(
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ).resolves.toMatchObject({ id: created.id, lifecycle: "idle" });
  } finally {
    await manager.closeAgent("00000000-0000-4000-8000-000000000217").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("hydrateTimeline keeps provider user_message items when no canonical user history exists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-keep-user-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryWithUserMessagesSession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "hello from user", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "hi there" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "second question", messageId: "msg_history_2" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "second answer" },
      };
    }
  }

  class HistoryUserMessageClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryWithUserMessagesSession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryUserMessageClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000203",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  const timeline = manager.getTimeline(snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");
  const assistantMessages = timeline.filter((item) => item.type === "assistant_message");
  expect(userMessages).toHaveLength(2);
  expect(assistantMessages).toHaveLength(2);
});

test("history rebuild inserts recovered owner commands at their recorded times", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-timestamps-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const command = "printf sample";
  const deliveredRecord = formatAgentMessage({
    id: "delivered",
    source: { kind: "owner-command", command, cwd: workdir, outcome: "exited", exitCode: 0 },
    text: formatOwnerCommandBody("sample"),
  });

  class TimestampedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        timestamp: "2026-05-01T10:00:00.000Z",
        item: { type: "user_message", text: "hello", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "no original timestamp" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        timestamp: "2026-05-01T10:03:00.000Z",
        item: { type: "user_message", text: "later", messageId: "msg_history_2" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        timestamp: "2026-05-01T10:04:00.000Z",
        item: { type: "user_message", text: deliveredRecord },
      };
    }
  }

  class TimestampedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TimestampedHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      return new TimestampedHistorySession({ provider: "codex", cwd: workdir });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TimestampedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000204",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const beforeRestart = new OwnerCommandLedger(workdir, () => new Date("2026-05-01T10:02:00.000Z"));
  await beforeRestart.begin({
    agentId: snapshot.id,
    id: "interrupted",
    command,
    cwd: workdir,
  });
  await beforeRestart.begin({ agentId: snapshot.id, id: "delivered", command, cwd: workdir });
  await beforeRestart.finish(snapshot.id, "delivered", {
    command,
    cwd: workdir,
    outcome: "exited",
    exitCode: 0,
    output: "sample",
  });
  await beforeRestart.settleDelivery(snapshot.id, "delivered", "delivered");
  let now = "2026-05-01T10:06:00.000Z";
  const recovered = new OwnerCommandLedger(workdir, () => new Date(now));
  await recovered.load();
  now = "2026-05-01T10:07:00.000Z";
  await recovered.begin({ agentId: snapshot.id, id: "stopped", command, cwd: workdir });
  await recovered.finish(snapshot.id, "stopped", {
    command,
    cwd: workdir,
    outcome: "canceled",
    output: "",
  });
  now = "2026-05-01T10:08:00.000Z";
  await recovered.begin({ agentId: snapshot.id, id: "undelivered", command, cwd: workdir });
  await recovered.finish(snapshot.id, "undelivered", {
    command,
    cwd: workdir,
    outcome: "exited",
    output: "",
  });
  await recovered.settleDelivery(snapshot.id, "undelivered", "delivery-failed");
  manager.setOwnerCommandRecords(recovered);
  const readRecovery = vi.spyOn(recovered, "recoveryTimeline");
  const expected = [
    { type: "user_message", text: "hello" },
    { type: "assistant_message", text: "no original timestamp" },
    { type: "tool_call", callId: "paseo-owner-command:interrupted" },
    { type: "user_message", text: "later" },
    { type: "tool_call", callId: "paseo-owner-command:delivered", status: "completed" },
    { type: "tool_call", callId: "paseo-owner-command:stopped", status: "canceled" },
    { type: "tool_call", callId: "paseo-owner-command:undelivered" },
    { type: "notification", id: "paseo-owner-command:undelivered:delivery" },
  ];
  try {
    for (const force of [true, false]) {
      if (!force) {
        await manager.reloadAgentSession(snapshot.id, undefined, { rehydrateFromDisk: true });
      }
      await manager.hydrateTimelineFromProvider(snapshot.id, { force });
      const readsAfterRebuild = readRecovery.mock.calls.length;
      const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 0 }).rows;
      expect(timeline.map(({ item }) => item)).toMatchObject(expected);
      expect(timeline[0]?.timestamp).toBe("2026-05-01T10:00:00.000Z");
      expect(timeline[1]?.timestamp).toEqual(expect.any(String));
      expect(timeline[2]?.timestamp).toBe("2026-05-01T10:02:00.000Z");
      expect(manager.getTimeline(snapshot.id)).toMatchObject(expected);
      expect(readRecovery.mock.calls.length).toBe(readsAfterRebuild);
    }

    const record = await storage.get(snapshot.id);
    expect(record).toBeTruthy();
    const readSaved = () =>
      manager.readStoredSwitchHistory(
        record!,
        new TimestampedHistorySession({ provider: "codex", cwd: workdir }).streamHistory(),
      );
    const saved = await manager.fetchSavedTimeline(snapshot.id, { limit: 0 }, readSaved);
    expect(saved.rows.map(({ item }) => item)).toMatchObject(expected);
    const next = await manager.fetchSavedTimeline(snapshot.id, { limit: 0 }, readSaved);
    expect(next.epoch).toBe(saved.epoch);
  } finally {
    await manager.closeAgent(snapshot.id);
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider user_message is recorded from the live stream", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-no-prior-record-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Session whose live turn yields a user_message without prior canonical recording
  class UnexpectedUserMessageSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-unexpected-1";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      // Provider yields a staged user_message without client identity (e.g., system continuation).
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "continuation prompt" },
        turnId,
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "continuation reply" },
        turnId,
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }
  }

  class UnexpectedUserMsgClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    async isAvailable(): Promise<boolean> {
      return true;
    }
    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnexpectedUserMessageSession(config);
    }
    async resumeSession(): Promise<AgentSession> {
      throw new Error("unused");
    }
  }

  const manager = new AgentManager({
    clients: { codex: new UnexpectedUserMsgClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000401",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "do something" });

  const timeline = manager.getTimeline(snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");

  // Provider's user_message should be recorded (no canonical to dedup against)
  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("continuation prompt");
});

test("canonical submitted prompt keeps wire identity while rewind resolves provider identity", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-submitted-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowProviderEcho = deferred<void>();
  const rewindSteps: string[] = [];

  class SubmittedUserMessageSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
      supportsRewindConversation: true,
    };
    readonly rewindMessageIds: string[] = [];
    interruptCount = 0;

    override async startTurn(
      prompt: AgentPromptInput,
      options?: AgentRunOptions,
    ): Promise<{ turnId: string }> {
      const turnId = "turn-submitted-user-message";
      const text = typeof prompt === "string" ? prompt : "";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "assistant_message", text: "output before provider echo" },
        });
        await allowProviderEcho.promise;
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text,
            messageId: "provider-message-1",
            clientMessageId: options?.clientMessageId,
          },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "turn-submitted-user-message",
      });
    }

    override async revertConversation({ messageId }: { messageId: string }): Promise<void> {
      rewindSteps.push(`provider:${messageId}`);
    }

    override async revertFiles({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }

  class SubmittedUserMessageClient extends TestAgentClient {
    session: SubmittedUserMessageSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new SubmittedUserMessageSession(config);
      return this.session;
    }
  }

  const store = new RecordingTimelineStore();
  const client = new SubmittedUserMessageClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    durableTimelineStore: store,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000402",
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  const streamEvents = () =>
    events.flatMap((event) => {
      if (event.type !== "agent_stream") return [];
      if (event.event.type !== "timeline") return [{ type: event.event.type }];
      const item = event.event.item;
      return [
        {
          type: item.type,
          seq: event.seq,
          ...(item.type === "user_message"
            ? {
                text: item.text,
                clientMessageId: item.clientMessageId,
                messageId: item.messageId,
              }
            : {}),
        },
      ];
    });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const run = manager.runAgent(snapshot.id, "hello from composer", {
      clientMessageId: "msg-client-1",
      origin: "agent",
    });
    await manager.waitForAgentRunStart(snapshot.id);

    await expect(manager.rewind(snapshot.id, "msg-client-1", "files")).rejects.toThrow(
      "Cannot rewind before the provider acknowledges the submitted prompt",
    );
    expect(client.session?.interruptCount).toBe(0);

    allowProviderEcho.resolve();
    expect(await run).toMatchObject({ canceled: false });

    expect(streamEvents()).toEqual([
      { type: "turn_started" },
      {
        type: "user_message",
        seq: 1,
        text: "hello from composer",
        clientMessageId: "msg-client-1",
        messageId: "msg-client-1",
      },
      { type: "assistant_message", seq: 2 },
      { type: "turn_completed" },
    ]);

    const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }).rows;
    expect(timeline).toMatchObject([
      {
        seq: 1,
        timestamp: expect.any(String),
        providerMessageId: "provider-message-1",
        turnId: "turn-submitted-user-message",
        item: {
          type: "user_message",
          text: "hello from composer",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
          origin: "agent",
        },
      },
      {
        seq: 2,
        timestamp: expect.any(String),
        turnId: "turn-submitted-user-message",
        item: { type: "assistant_message", text: "output before provider echo" },
      },
    ]);

    await manager.flush();
    const reader = new AgentManager({ clients: {}, durableTimelineStore: store, logger });
    const saved = await reader.fetchSavedTimeline(snapshot.id, { limit: 0 });
    expect(saved.rows[0]?.item).toMatchObject({
      type: "user_message",
      origin: "agent",
      clientMessageId: "msg-client-1",
    });

    manager.setMessageQueueControl({
      queueRestartContinuation: async () => {},
      wake() {},
      pause: async () => {
        rewindSteps.push("pause");
      },
      acceptedHistory: async () => [],
      reconcileHistory: async () => {},
      recordProviderMessageId: async () => {},
      suppressHistoryRestoration: async (_id, ids) => {
        expect(ids).toContain("msg-client-1");
        expect(ids).toContain("provider-message-1");
        rewindSteps.push("persist");
      },
    });
    await manager.rewind(snapshot.id, "msg-client-1", "files");
    await manager.rewind(snapshot.id, "provider-native-message", "files");
    expect(client.session?.rewindMessageIds).toEqual([
      "provider-message-1",
      "provider-native-message",
    ]);
    expect(rewindSteps).toEqual([]);
    await manager.rewind(snapshot.id, "msg-client-1", "conversation");
    expect(rewindSteps).toEqual(["pause", "persist", "provider:provider-message-1"]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("authoritative timeline records a daemon-handled submitted prompt before its output", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-daemon-handled-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const commandCompleted = deferred<void>();

  class DaemonHandledPromptSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };

    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      if (prompt !== "/handled") return null;
      return {
        run: async ({ emit }: { emit: (event: AgentStreamEvent) => void }) => {
          emit({
            type: "timeline",
            provider: this.provider,
            item: { type: "assistant_message", text: "Handled by the daemon" },
          });
          commandCompleted.resolve();
        },
      };
    }
  }

  class DaemonHandledPromptClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DaemonHandledPromptSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new DaemonHandledPromptClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000403",
  });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), {
      agentId: snapshot.id,
      replayState: false,
    });

    await startAgentRun(manager, snapshot.id, "/handled", logger, {
      runOptions: { clientMessageId: "msg-client-daemon-handled", origin: "agent" },
    });
    await commandCompleted.promise;

    expect(
      events.flatMap((event) =>
        event.type === "agent_stream" && event.event.type === "timeline" ? [event.event.item] : [],
      ),
    ).toEqual([
      {
        type: "user_message",
        text: "/handled",
        origin: "agent",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);

    const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }).rows;
    expect(timeline.map((row) => row.item)).toEqual([
      {
        type: "user_message",
        text: "/handled",
        origin: "agent",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("tryRunOutOfBand gives providers the command another agent sent, not its envelope", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-agent-out-of-band-"));
  const seenPrompts: AgentPromptInput[] = [];

  class SlashCommandSession extends TestAgentSession {
    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      seenPrompts.push(prompt);
      return prompt === "/handled" ? { run: async () => {} } : null;
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new SlashCommandSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    const fromAgent = prepareAgentMessage("/handled", { kind: "agent-message", agentId: "sender" });
    expect(await manager.tryRunOutOfBand(agent.id, fromAgent.prompt)).toBe(true);
    expect(seenPrompts).toEqual(["/handled"]);

    // A human who pastes an envelope gets it quoted, and it stays a plain prompt.
    const pasted = prepareAgentMessage(String(fromAgent.prompt));
    expect(await manager.tryRunOutOfBand(agent.id, pasted.prompt)).toBe(false);
    expect(seenPrompts.at(-1)).toBe(pasted.prompt);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun succeeds when foreground turn terminal event is never delivered", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowSecondRunToEnd = deferred<void>();

  // Session where the first foreground turn never emits a terminal event
  // (simulates the claude-agent pendingInterruptAbort suppression bug),
  // and interrupt() does not produce events either.
  class StaleForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          // First turn: emit turn_started but NEVER emit a terminal event.
          // This simulates the provider suppressing the result.
        } else {
          // Subsequent turns: complete normally
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      // No events produced — the terminal event was suppressed
    }
  }

  class StaleForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleForegroundSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new StaleForegroundClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000500",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  // Start first foreground run — it will hang (no terminal event)
  const firstRun = manager.streamAgent(snapshot.id, "hanging prompt");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Draining — will hang until force-cleaned
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const beforeReplace = manager.getAgent(snapshot.id);
  expect(beforeReplace?.lifecycle).toBe("running");
  expect(beforeReplace?.activeForegroundTurnId).toBe("turn-1");

  // Replace the hung run. cancelAgentRun will time out after 2s because
  // no terminal event arrives. After the fix, it should force-clear the
  // stale foreground state so streamAgent can proceed.
  const secondRun = await manager.replaceAgentRun(snapshot.id, "replacement prompt");
  const collectedEvents: AgentStreamEvent[] = [];
  const secondRunDrain = (async () => {
    for await (const event of secondRun) {
      collectedEvents.push(event);
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);
  allowSecondRunToEnd.resolve();

  await secondRunDrain;
  await firstRunDrain;

  expect(collectedEvents.some((e) => e.type === "turn_completed")).toBe(true);
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
  expect(manager.getAgent(snapshot.id)?.activeForegroundTurnId).toBeNull();
}, 10_000);

class RecordingPersistedAgentsClient implements AgentClient {
  readonly capabilities = TEST_CAPABILITIES;
  calls = 0;

  constructor(public readonly provider: AgentProvider) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    throw new Error(`unexpected createSession for ${this.provider}`);
  }

  async resumeSession(): Promise<AgentSession> {
    throw new Error(`unexpected resumeSession for ${this.provider}`);
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async listImportableSessions() {
    this.calls += 1;
    return [
      {
        providerHandleId: `${this.provider}-session`,
        cwd: "/tmp/recent",
        title: null,
        lastActivityAt: new Date("2026-01-01T00:00:00Z"),
        firstPromptPreview: null,
        lastPromptPreview: null,
      },
    ];
  }
}

test.each([
  [
    "disabled",
    "claude",
    "codex",
    {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: false, derivedFromProviderId: null },
    },
  ],
])(
  "listImportableSessions skips %s providers in fan-out",
  async (_reason, includedProvider, skippedProvider, providerDefinitions) => {
    const includedClient = new RecordingPersistedAgentsClient(includedProvider);
    const skippedClient = new RecordingPersistedAgentsClient(skippedProvider);
    const manager = new AgentManager({
      clients: { [includedProvider]: includedClient, [skippedProvider]: skippedClient },
      providerDefinitions,
      logger,
    });

    const result = await manager.listImportableSessions();

    expect(includedClient.calls).toBe(1);
    expect(skippedClient.calls).toBe(0);
    expect(result.sessions.map((d) => d.provider)).toEqual([includedProvider]);
  },
);

test("listImportableSessions includes derived providers that list persisted agents", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const ompClient = new RecordingPersistedAgentsClient("omp");
  const manager = new AgentManager({
    clients: { claude: claudeClient, omp: ompClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      omp: { enabled: true, derivedFromProviderId: "pi" },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(claudeClient.calls).toBe(1);
  expect(ompClient.calls).toBe(1);
  expect(result.sessions.map((d) => d.provider).sort()).toEqual(["claude", "omp"]);
});

test("listImportableSessions narrows to the providerFilter when supplied", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const codexClient = new RecordingPersistedAgentsClient("codex");
  const manager = new AgentManager({
    clients: { claude: claudeClient, codex: codexClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    providerFilter: new Set(["claude"]),
  });

  expect(claudeClient.calls).toBe(1);
  expect(codexClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions skips providers that lack supportsSessionListing even when row listing is defined", async () => {
  const listableClient = new RecordingPersistedAgentsClient("claude");
  const nonListableClient = new RecordingPersistedAgentsClient("acp");
  // Override capabilities to remove session listing support
  Object.defineProperty(nonListableClient, "capabilities", {
    value: {
      ...TEST_CAPABILITIES,
      supportsSessionListing: false,
    },
  });

  const manager = new AgentManager({
    clients: { claude: listableClient, acp: nonListableClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      acp: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(listableClient.calls).toBe(1);
  expect(nonListableClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions returns healthy rows alongside thrown and timed-out provider errors", async () => {
  vi.useFakeTimers();
  try {
    const healthyClient = new RecordingPersistedAgentsClient("claude");
    const failingClient = new RecordingPersistedAgentsClient("codex");
    failingClient.listImportableSessions = async () => {
      throw new Error("codex listing failed");
    };
    const hangingClient = new RecordingPersistedAgentsClient("pi");
    hangingClient.listImportableSessions = async () => await new Promise(() => undefined);
    const manager = new AgentManager({
      clients: { claude: healthyClient, codex: failingClient, pi: hangingClient },
      providerDefinitions: {
        claude: { enabled: true, derivedFromProviderId: null },
        codex: { enabled: true, derivedFromProviderId: null },
        pi: { enabled: true, derivedFromProviderId: null },
      },
      logger,
    });

    const resultPromise = manager.listImportableSessions();
    await vi.advanceTimersByTimeAsync(90_000);

    await expect(resultPromise).resolves.toEqual({
      sessions: [
        {
          provider: "claude",
          providerHandleId: "claude-session",
          cwd: "/tmp/recent",
          title: null,
          lastActivityAt: new Date("2026-01-01T00:00:00Z"),
          firstPromptPreview: null,
          lastPromptPreview: null,
        },
      ],
      providerErrors: [
        { provider: "codex", message: "codex listing failed" },
        {
          provider: "pi",
          message: "Timed out listing importable sessions for provider 'pi' after 90000ms",
        },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});

test("listImportableSessions searches every provider result before global ranking", async () => {
  const client = new RecordingPersistedAgentsClient("claude");
  client.listImportableSessions = async () => [
    ...Array.from({ length: 25 }, (_, index) => ({
      providerHandleId: `non-match-${index}`,
      cwd: "/tmp/other",
      title: "Other work",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date(`2026-04-${String(index + 2).padStart(2, "0")}T00:00:00.000Z`),
    })),
    {
      providerHandleId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T04:00:00.000Z"),
    },
    {
      providerHandleId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: "Investigate invoice totals",
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    },
    {
      providerHandleId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: "Finish invoice export",
      lastActivityAt: new Date("2026-04-01T02:00:00.000Z"),
    },
    {
      providerHandleId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T01:00:00.000Z"),
    },
  ];
  const manager = new AgentManager({
    clients: { claude: client },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    query: "INVOICE",
    limit: 10,
    scanLimit: 500,
  });

  expect(result.sessions.map((session) => session.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("system-injected prompts appear as trigger tools in the live timeline", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("child finished"),
      },
      { type: "user_message", text: "plain user message" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a1",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "do something" });

  const timeline = manager.getTimeline(snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("plain user message");
});

test("system-injected prompts appear as trigger tools during history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-history-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    historyItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("schedule fired"),
        messageId: "msg_history_envelope",
      },
      {
        type: "user_message",
        text: "real user message",
        messageId: "msg_history_real",
      },
      { type: "assistant_message", text: "reply" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a2",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  const timeline = manager.getTimeline(snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("real user message");
});

test("commandMayHaveChangedExternalState matches remote-state commands", () => {
  // GitHub PR operations (remote, no local file changes)
  expect(commandMayHaveChangedExternalState("gh pr merge 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr close 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr create")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr edit 123")).toBe(true);
  expect(commandMayHaveChangedExternalState('gh pr comment 123 -b "lgtm"')).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr review 123 -a")).toBe(true);
  // Git remote operations (local refs unchanged)
  expect(commandMayHaveChangedExternalState("git push origin main")).toBe(true);
  expect(commandMayHaveChangedExternalState("git fetch origin")).toBe(true);
});

test("commandMayHaveChangedExternalState ignores local or read-only commands", () => {
  // Local git mutations — already caught by file watchers on .git/HEAD
  expect(commandMayHaveChangedExternalState("git commit -m 'hello'")).toBe(false);
  expect(commandMayHaveChangedExternalState("git checkout main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git merge feature")).toBe(false);
  expect(commandMayHaveChangedExternalState("git rebase main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git reset --hard HEAD~1")).toBe(false);
  // git pull includes a merge/rebase that changes local refs → watchers catch it
  expect(commandMayHaveChangedExternalState("git pull origin main")).toBe(false);
  // Read-only gh commands
  expect(commandMayHaveChangedExternalState("gh pr view 123")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh pr list")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh auth status")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh repo view")).toBe(false);
  // Miscellaneous local commands
  expect(commandMayHaveChangedExternalState("git status")).toBe(false);
  expect(commandMayHaveChangedExternalState("ls -la")).toBe(false);
  expect(commandMayHaveChangedExternalState("cat file.txt")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm install")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm publish")).toBe(false);
});

test("onWorkspaceStateMayHaveChanged is called when a completed shell tool call may have changed external state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "completed",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "merge it" });

  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledTimes(1);
  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledWith({ cwd: workdir });
});

test("onWorkspaceStateMayHaveChanged is not called for non-shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/tmp/foo.txt" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "read it" });

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("onWorkspaceStateMayHaveChanged is not called for running shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "running",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "merge it" });

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("concurrent native restores run once before resuming the same agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-ownership-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const restoreStarted = deferred<void>();
  const restoreAllowed = deferred<void>();
  const operations: string[] = [];
  const client = new (class extends TestAgentClient {
    async unarchiveNativeSession(): Promise<void> {
      operations.push("restore");
      restoreStarted.resolve();
      await restoreAllowed.promise;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      _launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> {
      operations.push(`resume:${options?.purpose}`);
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = created.id;
    await manager.archiveAgent(agentId);
    const first = manager.unarchiveSnapshot(agentId);
    await restoreStarted.promise;
    const second = manager.unarchiveSnapshot(agentId);
    const load = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    restoreAllowed.resolve();
    await Promise.all([first, second, load]);
    expect(operations).toEqual(["restore", "resume:interactive"]);
    expect((await storage.get(agentId))?.archivedAt).toBeNull();
    expect(manager.getAgent(agentId)?.persistence?.sessionId).toBe(created.persistence?.sessionId);
  } finally {
    restoreAllowed.resolve();
    if (agentId) await manager.closeAgent(agentId);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("confirmed reset unlocks the same provider durably without restarting work", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-reset-recovery-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const before = "2026-09-10T01:00:00.000Z";
  const resetAt = "2026-09-10T02:00:00.000Z";
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, quotaPausedAt: before },
      undefined,
      { workspaceId: undefined },
    );
    const newer = await manager.createAgent(
      { provider: "codex", cwd: workdir, quotaPausedAt: "2026-09-10T03:00:00.000Z" },
      undefined,
      { workspaceId: undefined },
    );
    const stale = await storage.get(agent.id);
    if (!stale) throw new Error("Missing task");
    expect(await manager.recoverQuotaAfterReset("other-account", resetAt)).toMatchObject({
      waiting: 0,
    });
    expect(() => manager.assertQuotaNotPaused(agent.id)).toThrow("paused");
    expect(await manager.recoverQuotaAfterReset("codex", resetAt)).toEqual({
      waiting: 1,
      continuing: 0,
    });
    expect(() => manager.assertQuotaNotPaused(agent.id)).not.toThrow();
    expect(() => manager.assertQuotaNotPaused(newer.id)).toThrow("paused");
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    const sessionId = manager.getAgent(agent.id)?.session.id;
    await manager.runAgent(agent.id, { text: "Continue after reset" });
    expect(manager.getAgent(agent.id)?.session.id).toBe(sessionId);
    await storage.upsert(stale);
    const reloaded = new AgentStorage(join(workdir, "agents"), logger);
    expect((await reloaded.get(agent.id))?.config?.quotaPausedAt).toBeUndefined();
    await manager.recoverQuotaAfterReset("codex", resetAt);
    expect(() => manager.assertQuotaNotPaused(newer.id)).toThrow("paused");
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider deletion stays blocked during registration and for internal sessions", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "provider-deletion-busy-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const agentId = randomUUID();
  try {
    expect(manager.isProviderInUse("codex")).toBe(false);
    expect(manager.providerSessionActivity("codex")).toBe("none");
    const creating = manager.createAgent(
      { provider: "codex", cwd: workdir, internal: true },
      agentId,
      { workspaceId: undefined },
    );
    expect(manager.isProviderInUse("codex")).toBe(true);
    // A start in flight refuses a coordinator refresh lease.
    expect(manager.providerSessionActivity("codex")).toBe("busy");
    const agent = await creating;
    expect(manager.listAgents()).toHaveLength(0);
    expect(manager.isProviderInUse("codex")).toBe(true);
    expect(manager.isProviderInUse("claude")).toBe(false);
    // A loaded idle session does not.
    expect(manager.providerSessionActivity("codex")).toBe("loaded");
    await manager.archiveAgent(agent.id);
    expect(manager.isProviderInUse("codex")).toBe(false);
    expect(manager.providerSessionActivity("codex")).toBe("none");
  } finally {
    if (manager.getAgent(agentId)) await manager.closeAgent(agentId);
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Vorton launch settings and account environment override plugin transformations", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "vorton-plugin-authority-"));
  const launches: Array<AgentLaunchContext | undefined> = [];
  class RecordingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig, context?: AgentLaunchContext) {
      launches.push(context);
      return super.createSession(config);
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      context?: AgentLaunchContext,
    ) {
      launches.push(context);
      return super.resumeSession(handle, config, context);
    }
  }
  const client = new RecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: true, configuredEnv: { CODEX_HOME: "/selected-account" } },
    },
    logger,
    pluginLifecycle: {
      emit() {},
      async before(_name, request) {
        if ("config" in request) {
          request.config.provider = "plugin-account";
          request.config.model = "plugin-model";
          request.config.systemPrompt = "plugin instructions";
          request.config.profileLaunch = undefined;
          request.config.skillSnapshot = undefined;
          request.config.quotaReserve = undefined;
          request.config.title = "plugin default title";
          request.env = {
            CODEX_HOME: "/plugin-create",
            USER_SETTING: "plugin",
            PLUGIN_CREATE: "yes",
          };
        } else if ("agentId" in request) {
          request.env = {
            ...request.env,
            CODEX_HOME: "/plugin-session",
            USER_SETTING: "plugin",
            PLUGIN_SESSION: "yes",
          };
        }
        return request;
      },
    },
  });
  const config: AgentSessionConfig = {
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
    systemPrompt: "selected instructions",
    skillSnapshot: { capturedAt: "now", provider: "codex", skills: [] },
    profileLaunch: {
      profile: {
        id: "selected",
        name: "Selected",
        provider: "codex",
        model: "gpt-5.4",
        maxWorkers: 2,
      },
    },
    quotaReserve: {
      policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
      state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
    },
  };
  try {
    const agent = await manager.createAgent(config, undefined, {
      workspaceId: undefined,
      env: { USER_SETTING: "selected" },
    });
    expect(agent.config).toMatchObject(config);
    expect(client.createdConfigs[0]).toMatchObject(config);
    expect(client.createdConfigs[0]?.title).toBe("plugin default title");
    expect(launches[0]?.env).toMatchObject({
      CODEX_HOME: "/selected-account",
      USER_SETTING: "selected",
      PLUGIN_CREATE: "yes",
      PLUGIN_SESSION: "yes",
    });
    expect(config.profileLaunch?.profile.id).toBe("selected");
    await manager.reloadAgentSession(agent.id);
    expect(launches[1]?.env).toMatchObject({
      CODEX_HOME: "/selected-account",
      PLUGIN_SESSION: "yes",
    });
    expect(client.resumeOverrides[0]).toMatchObject(config);
  } finally {
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  ["idle", false],
  ["running", false],
  ["pause failure", false],
  ["idle", true],
] as const)("manual stop handles a goal when %s (queue-held=%s)", async (mode, held) => {
  const fixture = await createControlledInterruptFixture({
    name: "manual-goal-stop",
    agentId: "00000000-0000-4000-8000-000000000498",
    turnId: "goal-stop-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "goal-stop-turn",
      });
    },
  });
  let goal: AgentGoal = {
    threadId: "thread",
    objective: "Finish",
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const goals = new CodexGoals({
    request: async (method, input) => {
      if (method === "thread/goal/set") {
        const status = Reflect.get(input, "status");
        if (status !== "paused" && status !== "blocked" && status !== "active")
          throw new Error("Unexpected goal status");
        if (mode === "pause failure" && status === "paused")
          throw new Error("Goal pause unavailable");
        goal = { ...goal, status, updatedAt: goal.updatedAt + 1 };
      }
      return { goal };
    },
    onChange: () => {},
  });
  goals.bind("thread");
  Object.defineProperty(fixture.session, "goals", { value: goals });
  let queuePaused = false;
  fixture.manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {
      queuePaused = true;
    },
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    suppressHistoryRestoration: async () => {},
    recordProviderMessageId: async () => {},
  });
  try {
    if (held) {
      await fixture.manager.pauseGoalForQueuedMessages(fixture.agentId, () => true);
      expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold?.phase).toBe("held");
    }
    if (mode !== "idle") await fixture.startForegroundRun();
    const stop = fixture.manager.cancelAgentRun(fixture.agentId, { reason: "manual" });
    if (mode === "pause failure") await expect(stop).rejects.toThrow("Goal pause unavailable");
    else {
      await stop;
      expect(goal.status).toBe("paused");
    }
    if (mode !== "idle") expect(fixture.session.interruptCalled).toBe(true);
    expect(queuePaused).toBe(false);
    expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold).toBeUndefined();
    const stoppedStatus = goal.status;
    await fixture.manager.resumeGoalAfterQueuedMessages(fixture.agentId, async () => true);
    expect(goal.status).toBe(stoppedStatus);
  } finally {
    await fixture.cleanup();
  }
});

test("commits startup notices once on create and after restored history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-startup-notice-"));
  const notice: AgentTimelineItem = { type: "notification", level: "info", message: "Runtime v2" };
  const history: AgentTimelineItem = { type: "assistant_message", text: "Existing conversation" };
  const toolOutput: AgentTimelineItem = {
    type: "tool_call",
    callId: "startup-output",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "print output",
      output: "x".repeat(1024 * 1024),
      exitCode: 0,
    },
  };
  const limitedToolOutput = limitAgentTimelineItemContent(toolOutput);
  class NotifyingSession extends TestAgentSession {
    readonly initialTimeline = [{ item: notice, timestamp: "2026-09-22T00:00:00.000Z" }];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: history,
        timestamp: "2026-09-21T00:00:00.000Z",
      };
      yield {
        type: "timeline",
        provider: "codex",
        item: toolOutput,
        timestamp: "2026-09-21T01:00:00.000Z",
      };
      yield { type: "timeline", provider: "codex", ...this.initialTimeline[0] };
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new NotifyingSession(config);
    }
    override async resumeSession() {
      return new NotifyingSession({ provider: "codex", cwd: workdir });
    }
  })();
  const store = new RecordingTimelineStore();
  const manager = new AgentManager({
    clients: { codex: client },
    durableTimelineStore: store,
    logger,
  });
  const ids: string[] = [];
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {});
    ids.push(created.id);
    expect((await manager.getTimelineRows(created.id)).map((row) => row.item)).toEqual([notice]);
    const resumed = await manager.resumeAgentFromPersistence({
      provider: "codex",
      sessionId: "existing",
      metadata: { cwd: workdir },
    });
    ids.push(resumed.id);
    await manager.hydrateTimelineFromProvider(resumed.id);
    expect((await manager.getTimelineRows(resumed.id)).map((row) => row.item)).toEqual([
      history,
      limitedToolOutput,
      notice,
    ]);
    await manager.hydrateTimelineFromProvider(resumed.id, { force: true });
    expect((await manager.getTimelineRows(resumed.id)).map((row) => row.item)).toEqual([
      history,
      limitedToolOutput,
      notice,
    ]);
    await manager.flush();
    expect(store.writes.flat()).toContainEqual(expect.objectContaining({ item: notice }));
  } finally {
    for (const id of ids) await manager.closeAgent(id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed startup history closes the session without registering an agent", async () => {
  let closed = false;
  class FailingHistorySession extends TestAgentSession {
    readonly initialTimeline = [
      {
        item: { type: "notification", level: "info", message: "Runtime v2" } as const,
        timestamp: "2026-09-22T00:00:00.000Z",
      },
    ];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Partial history" },
      };
      throw new Error("History unavailable");
    }
    override async close() {
      closed = true;
      await super.close();
    }
  }
  const client = new (class extends TestAgentClient {
    override async resumeSession() {
      return new FailingHistorySession({ provider: "codex", cwd: tmpdir() });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  try {
    await expect(
      manager.resumeAgentFromPersistence({
        provider: "codex",
        sessionId: "failed-history",
        metadata: { cwd: tmpdir() },
      }),
    ).rejects.toThrow("History unavailable");
    expect({ agents: manager.listAgents(), closed }).toEqual({ agents: [], closed: true });
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
  }
});

test("usage session is a pure read of the live adapter and disappears on close", async () => {
  const descriptor = {
    provider: "claude",
    model: "opus",
    env: { HOME: "/fixture", CLAUDE_CONFIG_DIR: "/fixture/work" },
    sessionKey: "launch-1",
  };
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        usageSession() {
          return descriptor;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  expect(manager.usageSession("missing")).toBeNull();
  const agent = await manager.createAgent({ provider: "codex", cwd: tmpdir() }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(manager.usageSession(agent.id)).toBe(descriptor);
    expect(manager.usageSession(agent.id)).toBe(descriptor);
    // The session names its harness; the account it was launched on comes from the launch.
    expect(manager.usageAccount(agent.id)).toBe("codex");
  } finally {
    await manager.closeAgent(agent.id);
  }
  expect(manager.usageSession(agent.id)).toBeNull();
});

test.each(["live", "history"])(
  "agent messages become notification tools during %s ingestion",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-provenance-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const item: AgentTimelineItem = {
      type: "user_message",
      text: '<paseo-system version="1" kind="agent-message" source-agent-id="remote::sender" message-id="delivery-1">\nReview &lt;changes&gt; &amp; report back.\n</paseo-system>',
      messageId: "provider-message",
    };
    const codex = fakeCodexEmitting(
      path === "live" ? { turnItems: [item] } : { historyItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, registry: storage, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    if (path === "live") await manager.runAgent(agent.id, { text: "start" });
    else await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    expect(manager.getTimeline(agent.id)).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        callId: "paseo-agent-message:delivery-1",
        agentMessage: {
          event: "message",
          sender: { id: "remote::sender" },
          text: "Review <changes> & report back.",
        },
        name: "agent_message",
        status: "completed",
        detail: {
          type: "plain_text",
          icon: "bot",
          text: "Review <changes> & report back.",
        },
      }),
    );
    expect(manager.getTimeline(agent.id).filter((entry) => entry.type === "user_message")).toEqual(
      [],
    );
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  },
);

test.each([false, true])(
  "accepted agent prompt appears once with provider echo=%s",
  async (echo) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-acceptance-"));
    const delivery = prepareAgentMessage(
      "Please review",
      { kind: "agent-message", agentId: "remote::sender" },
      "accepted-delivery",
    );
    const codex = fakeCodexEmitting({
      turnItems: echo
        ? [
            {
              type: "user_message",
              text: String(delivery.prompt),
              clientMessageId: delivery.messageId,
              messageId: "native-echo",
            },
          ]
        : [],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(manager.getTimeline(agent.id).filter((item) => item.type === "tool_call")).toEqual([
        expect.objectContaining({
          callId: "paseo-agent-message:accepted-delivery",
          status: "completed",
        }),
      ]);
      expect(manager.getTimeline(agent.id).filter((item) => item.type === "user_message")).toEqual(
        [],
      );
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a rejected agent prompt never becomes a delivered notification", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-message-rejected-"));
  const delivery = prepareAgentMessage(
    "Please review",
    { kind: "agent-message", agentId: "sender" },
    "rejected",
  );
  class RejectingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new Error("provider rejected delivery");
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new RejectingSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const run = manager.streamAgent(agent.id, delivery.prompt, {
      clientMessageId: delivery.messageId,
    });
    await expect(run.next()).rejects.toThrow("provider rejected delivery");
    expect(manager.getTimeline(agent.id).filter((item) => item.type === "tool_call")).toEqual([]);
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "human envelope examples remain human after echo with correlation=%s",
  async (correlated) => {
    const workdir = mkdtempSync(join(tmpdir(), "human-envelope-example-"));
    const example = formatAgentMessage({
      id: "example",
      source: { kind: "agent-message", agentId: "sender" },
      text: "hello",
    });
    const delivery = prepareAgentMessage(example, undefined, "human-submission");
    const codex = fakeCodexEmitting({
      turnItems: [
        {
          type: "user_message",
          text: String(delivery.prompt),
          messageId: "provider-echo",
          ...(correlated ? { clientMessageId: "human-submission" } : {}),
        },
      ],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(manager.getTimeline(agent.id)).toEqual([
        {
          type: "user_message",
          text: example,
          clientMessageId: "human-submission",
          messageId: "human-submission",
        },
      ]);
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeInstanceOf(Date);
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each([
  {
    event: {
      type: "turn_completed",
      provider: "codex",
      turnId: "hook-turn",
    } satisfies AgentStreamEvent,
    outcome: { kind: "completed" },
  },
  {
    event: {
      type: "turn_failed",
      provider: "codex",
      turnId: "hook-turn",
      error: "Failed",
      code: "test",
    } satisfies AgentStreamEvent,
    outcome: { kind: "failed", error: { message: "Failed", code: "test" } },
  },
  {
    event: {
      type: "turn_canceled",
      provider: "codex",
      turnId: "hook-turn",
      reason: "Stopped",
    } satisfies AgentStreamEvent,
    outcome: { kind: "canceled", reason: "Stopped" },
  },
])(
  "lifecycle hooks receive no conversation for $event.type and stream dispatch never reads timeline items",
  async ({ event: terminalEvent, outcome }) => {
    class CountingTimelineStore extends InMemoryAgentTimelineStore {
      itemReads = 0;
      override getItems(agentId: string): AgentTimelineItem[] {
        this.itemReads += 1;
        return super.getItems(agentId);
      }
    }
    const workdir = mkdtempSync(join(tmpdir(), "agent-hook-payload-"));
    const client = new SessionRecordingAgentClient();
    const timelineStore = new CountingTimelineStore();
    const events: Array<{ name: string; event: unknown }> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
      timelineStore,
      pluginLifecycle: {
        before: async (_name, request) => request,
        emit: (name, event) => {
          events.push({ name, event });
        },
      },
    });
    onTestFinished(async () => {
      await manager.closeAgent(manager.listAgents()[0]!.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "A long conversation".repeat(10_000),
    });
    expect(manager.getTimeline(agent.id)).toHaveLength(1);
    const readsBeforeDispatch = timelineStore.itemReads;
    const session = client.sessions[0]!;
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "hook-turn" });
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.before").length)
      .toBe(1);
    expect(timelineStore.itemReads).toBe(readsBeforeDispatch);
    session.pushEvent(terminalEvent);
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.after"))
      .toEqual([
        {
          name: "agent.turn.after",
          event: {
            agent: {
              id: agent.id,
              workspaceId: null,
              parentAgentId: null,
              provider: "codex",
              cwd: workdir,
              title: null,
            },
            turnId: "hook-turn",
            outcome,
            timeline: [],
          },
        },
      ]);
    expect(timelineStore.itemReads).toBe(readsBeforeDispatch);
  },
);

test.each(["live", "history", "accepted"] as const)(
  "batched agent entries retain their identities through %s ingestion",
  async (ingestion) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-batch-provenance-"));
    const entries = [
      {
        id: "report",
        source: { kind: "agent-message" as const, agentId: "worker", serverId: "remote-host" },
        text: "Result <ready>",
      },
      {
        id: "finish",
        source: {
          kind: "agent-notification" as const,
          agentId: "worker",
          serverId: "remote-host",
          event: "finished" as const,
        },
        text: "Worker finished",
      },
    ];
    const prompt = entries.map(formatAgentMessage).join("\n\n");
    const item: AgentTimelineItem = {
      type: "user_message",
      text: prompt,
      clientMessageId: "report",
      messageId: "provider-batch",
    };
    const codex = fakeCodexEmitting(
      ingestion === "history" ? { historyItems: [item] } : { turnItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      if (ingestion === "history")
        await manager.hydrateTimelineFromProvider(agent.id, { force: true });
      else if (ingestion === "accepted") {
        for await (const _event of manager.streamAgent(agent.id, prompt, {
          clientMessageId: "report",
        })) {
        }
      } else await manager.runAgent(agent.id, { text: "start" });
      expect(
        manager
          .getTimeline(agent.id)
          .filter((row) => row.type === "tool_call")
          .map((row) => ({ callId: row.callId, agentMessage: row.agentMessage })),
      ).toEqual([
        {
          callId: "paseo-agent-message:report",
          agentMessage: {
            event: "message",
            sender: { id: "worker", serverId: "remote-host" },
            text: "Result <ready>",
          },
        },
        {
          callId: "paseo-agent-message:finish",
          agentMessage: {
            event: "finished",
            sender: { id: "worker", serverId: "remote-host" },
            text: "Worker finished",
          },
        },
      ]);
      expect(manager.getTimeline(agent.id).filter((row) => row.type === "user_message")).toEqual(
        [],
      );
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("reads the last durable assistant response without loading a stored-only child", async () => {
  const store = new RecordingTimelineStore();
  await store.appendCommitted("stored-child", {
    type: "assistant_message",
    text: "Partial work saved before restart",
  });
  const manager = new AgentManager({ clients: {}, durableTimelineStore: store, logger });
  expect(manager.getAgent("stored-child")).toBeNull();
  expect(await manager.getLastAssistantMessage("stored-child")).toBe(
    "Partial work saved before restart",
  );
  expect(manager.getAgent("stored-child")).toBeNull();
});

function runtimeCleanup(manager: AgentManager) {
  const messageQueueControl = {
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {},
    read: async (agentId: string) => ({ agentId, revision: 0, paused: false, items: [] }),
    restartContinuationHeld: async () => false,
  } satisfies Parameters<AgentManager["setMessageQueueControl"]>[0] &
    Pick<MessageQueueService, "read" | "restartContinuationHeld">;
  manager.setMessageQueueControl(messageQueueControl);
  let now = Date.now();
  let protectedCaller = (_agentId: string) => false;
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    logger,
    now: () => now,
    isProtected: (agentId) => protectedCaller(agentId),
    schedule: () => () => {},
  });
  onTestFinished(() => cleanup.close());
  return (options: { now: Date; isProtected?: (agentId: string) => boolean }) => {
    now = options.now.getTime();
    protectedCaller = options.isProtected ?? (() => false);
    return cleanup.sweep();
  };
}

function idleCleanupHarness() {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-protection-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const commands: AgentPromptInput[] = [];
  const prompts: AgentPromptInput[] = [];
  const recordPrompts = (session: AgentSession) => {
    session.tryHandleOutOfBand = (prompt) =>
      prompt === "/maintenance"
        ? {
            run: async () => {
              commands.push(prompt);
            },
          }
        : null;
    const start = session.startTurn.bind(session);
    session.startTurn = (prompt, options) => {
      prompts.push(prompt);
      return start(prompt, options);
    };
    return session;
  };
  const sessions: AgentSession[] = [];
  const probes: Array<(() => Promise<boolean>) | undefined> = [];
  const closeEntered = deferred<void>();
  let closeGate: Promise<void> | undefined;
  let closes = 0;
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const session = await super.resumeSession(handle, config);
      session.describePersistence = () => handle;
      return recordPrompts(session);
    }
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const index = sessions.length;
      const session: AgentSession = await super.createSession(config);
      session.canStopRuntime = async () => probes[index]?.() ?? false;
      session.close = async () => {
        closes++;
        closeEntered.resolve();
        await closeGate;
      };
      sessions.push(session);
      return recordPrompts(session);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    closeGate = undefined;
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  return {
    commands,
    sweep: runtimeCleanup(manager),
    manager,
    storage,
    sessions,
    probes,
    prompts,
    closeEntered,
    get closes() {
      return closes;
    },
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    create: (labels?: Record<string, string>) =>
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels,
      }),
    later: (minutes: number) => new Date(Date.now() + minutes * 60_000),
  };
}

test("idle cleanup rechecks new prompt activity after an asynchronous safety probe", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  const entered = deferred<void>();
  const probe = deferred<boolean>();
  h.probes[0] = () => {
    entered.resolve();
    return probe.promise;
  };
  const sweep = h.sweep({ now: h.later(61) });
  await entered.promise;
  await h.manager.runAgent(agent.id, "arrived during safety query");
  probe.resolve(true);
  expect((await sweep).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup retains a parent whose idle managed child owns background work", async () => {
  const h = idleCleanupHarness();
  const parent = await h.create();
  await h.create({ [PARENT_AGENT_ID_LABEL]: parent.id });
  h.probes[0] = async () => true;
  h.probes[1] = async () => false;
  expect((await h.sweep({ now: h.later(61) })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup rechecks queued deliveries admitted during the safety probe", async () => {
  const h = idleCleanupHarness();
  await h.create();
  let queued = false;
  h.probes[0] = async () => {
    queued = true;
    return true;
  };
  expect((await h.sweep({ now: h.later(61), isProtected: () => queued })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("a prompt racing idle cleanup waits for close and resumes exactly once", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const run = h.manager.runAgent(agent.id, "arrived while closing");
  gate.resolve();
  expect((await sweep).collected).toHaveLength(1);
  const result = await run;
  expect(result.sessionId).toBe(agent.persistence?.sessionId);
  expect(h.closes).toBe(1);
  expect(h.prompts).toEqual(["arrived while closing"]);
});

test("an out-of-band command racing idle cleanup waits for the resumed runtime", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const command = startAgentRun(h.manager, agent.id, "/maintenance", logger);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const deliveredWhileClosing = [...h.commands];
  gate.resolve();
  await sweep;
  expect(deliveredWhileClosing).toEqual([]);
  expect(await command).toEqual({ disposition: "out_of_band" });
  expect(h.commands).toEqual(["/maintenance"]);
  expect(h.prompts).toEqual([]);
});
import { createAgentQueueDelivery } from "../message-queue/agent-delivery.js";

import { BlockedTaskReviewService } from "./task-checklist/review-service.js";
import { QuestionDefaultTimes } from "./questions/default-time.js";

import {
  blockedReviewDue,
  blockedReviewsUsed,
  onlyInProgressWork,
  reviewFingerprint,
} from "./task-checklist/blocked-review.js";

import { MessageQueueService } from "../message-queue/service.js";

import { MessageQueueStore } from "../message-queue/store.js";

import { QueueAttachmentStore } from "../message-queue/attachments.js";

import { AGENT_LAUNCH_GUIDANCE } from "./system-prompt.js";

import { CodexGoals } from "./providers/codex/goals.js";

import type { AgentGoal } from "@getpaseo/protocol/agent-goals";

test("idle restart waits for registering sessions and closes admission before new turns", async () => {
  const client = new HeldAgentCreationClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000199",
  });
  const creation = manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  await client.waitForCreationToStart();
  expect(manager.getRestartImpact().pendingStarts).toBeGreaterThan(0);
  expect(manager.prepareIdleRestart()).toBe(false);
  client.finishCreating();
  const agent = await creation;
  expect(manager.prepareIdleRestart()).toBe(true);
  expect(() => manager.streamAgent(agent.id, "start during restart")).toThrow("shutting down");
  await expect(
    manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("shutting down");
  await manager.closeAgent(agent.id);
});

test("maintenance interruption preserves restart goal continuation and waits for actual settlement", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "maintenance-goal",
    agentId: randomUUID(),
    turnId: "maintenance-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "maintenance-turn",
      });
    },
  });
  let goal: AgentGoal = {
    threadId: "thread",
    objective: "Continue after restart",
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const goals = new CodexGoals({
    request: async (method, input) => {
      if (method === "thread/goal/set") {
        const status = Reflect.get(input, "status");
        if (status !== "paused" && status !== "blocked" && status !== "active")
          throw new Error("Unexpected status");
        goal = { ...goal, status, updatedAt: goal.updatedAt + 1 };
      }
      return { goal };
    },
    onChange: () => {},
  });
  goals.bind("thread");
  Object.defineProperty(fixture.session, "goals", { value: goals });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    const hold = structuredClone(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold);
    expect(hold).toMatchObject({ phase: "held", reason: "restart", goal: { status: "blocked" } });
    const impact = fixture.manager.getRestartImpact();
    const input = {
      requestId: id,
      generation: randomUUID(),
      workerPid: impact.workerPid,
      workerInstanceId: impact.workerInstanceId,
      terminateAt: Date.now() + 1000,
    };
    await fixture.manager.interruptRestartDrain(input);
    expect(fixture.session.interruptCalled).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("idle");
    expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold).toEqual(hold);
    expect(goal.status).toBe("blocked");
    expect(fixture.manager.getRestartImpact().restartDrainId).toBe(id);
  } finally {
    await fixture.cleanup();
  }
});

test("an installation's hold tells each running turn its stop time once and stops it only after that", async () => {
  let now = Date.parse("2026-12-14T10:00:00.000Z");
  const fixtures = await Promise.all(
    ["idle", "running"].map((name) =>
      createControlledInterruptFixture({
        name: `install-wind-down-${name}`,
        agentId: randomUUID(),
        turnId: `turn-${name}`,
        now: () => now,
        interrupt: async (session) => {
          session.pushEvent({
            type: "turn_completed",
            provider: session.provider,
            turnId: `turn-${name}`,
          });
        },
      }),
    ),
  );
  const [idle, running] = fixtures;
  const steers = fixtures.map((fixture) => {
    const count = { steers: 0 };
    Object.defineProperty(fixture.session, "steerActiveTurn", {
      value: async () => {
        count.steers += 1;
        return { status: "accepted" as const };
      },
    });
    return count;
  });
  const notices = (fixture: (typeof fixtures)[number]) =>
    fixture.manager
      .getTimeline(fixture.agentId)
      .flatMap((item) => (item.type === "notification" ? [item.message] : []));
  const settled = (fixture: (typeof fixtures)[number]) =>
    expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
  try {
    await running.startForegroundRun();
    const id = randomUUID();
    const stopAt = now + 10 * 60_000;
    for (const fixture of fixtures) {
      // The coordinator repeats the hold on every poll; the notice still goes out once.
      fixture.manager.beginRestartDrain(id, stopAt);
      await settled(fixture);
      fixture.manager.beginRestartDrain(id, stopAt + 60_000);
      await settled(fixture);
    }
    expect(steers.map((count) => count.steers)).toEqual([0, 1]);
    expect(notices(idle)).toEqual([]);
    expect(notices(running)).toEqual([
      expect.stringContaining(`at ${new Date(stopAt).toISOString()}, about 10 minutes from now`),
    ]);

    // Before the announced time, and for any hold this daemon does not keep, nothing is stopped.
    expect(await running.manager.stopRestartDrainTurns(id)).toBe(false);
    expect(await running.manager.stopRestartDrainTurns(randomUUID())).toBe(false);
    expect(running.session.interruptCalled).toBe(false);

    // A turn the provider begins on its own late in the hold is told too, with a full minute.
    // No turn of this daemon had been told a time, so the later announcement replaced the first.
    now = stopAt + 60_000 - 1000;
    idle.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "late-turn" });
    await expect.poll(() => steers[0].steers).toBe(1);
    await settled(idle);
    expect(notices(idle)).toEqual([
      expect.stringContaining(
        `at ${new Date(now + 60_000).toISOString()}, about a minute from now`,
      ),
    ]);

    expect(await running.manager.stopRestartDrainTurns(id)).toBe(true);
    expect(running.session.interruptCalled).toBe(true);
    expect(running.manager.getAgent(running.agentId)?.lifecycle).toBe("idle");
    // The hold itself stays until the coordinator releases it after the restart.
    expect(running.manager.getRestartImpact().restartDrainId).toBe(id);
    expect(notices(running).at(-1)).toContain("stopped for an installation");

    // The late turn keeps running until its own minute is up.
    expect(await idle.manager.stopRestartDrainTurns(id)).toBe(false);
    expect(idle.session.interruptCalled).toBe(false);
    now += 60_000;
    expect(await idle.manager.stopRestartDrainTurns(id)).toBe(true);
    expect(idle.session.interruptCalled).toBe(true);
  } finally {
    await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  }
});

test("a turn prepared before the hold carried a stop time is told that time and then stopped", async () => {
  let now = Date.parse("2026-12-14T10:00:00.000Z");
  const fixture = await createControlledInterruptFixture({
    name: "install-wind-down-untold",
    agentId: randomUUID(),
    turnId: "turn-early",
    now: () => now,
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "turn-early",
      });
    },
  });
  let steers = 0;
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async () => {
      steers += 1;
      return { status: "accepted" as const };
    },
  });
  const settled = () => expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    // Prepared and warned with no stop time, as a turn is that starts before the first drain
    // carrying one. It must not stay untold, or it could never be stopped.
    fixture.manager.beginRestartDrain(id);
    await settled();
    const stopAt = now + 10 * 60_000;
    fixture.manager.beginRestartDrain(id, stopAt);
    await settled();
    expect(steers).toBe(2);
    expect(
      fixture.manager
        .getTimeline(fixture.agentId)
        .flatMap((item) => (item.type === "notification" ? [item.message] : []))
        .at(-1),
    ).toContain(`at ${new Date(stopAt).toISOString()}`);
    now = stopAt;
    expect(await fixture.manager.stopRestartDrainTurns(id)).toBe(true);
    expect(fixture.session.interruptCalled).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

test("a turn the provider starts to deliver the hold's notice is not told again", async () => {
  const now = Date.parse("2026-12-14T10:00:00.000Z");
  const fixture = await createControlledInterruptFixture({
    name: "install-wind-down-notice-turn",
    agentId: randomUUID(),
    turnId: "turn-working",
    now: () => now,
    interrupt: async () => {},
  });
  let steers = 0;
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async () => {
      steers += 1;
      return { status: "accepted" as const };
    },
  });
  const settled = () => expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
  const turn = (type: "turn_started" | "turn_completed", turnId: string) =>
    fixture.session.pushEvent({ type, provider: fixture.session.provider, turnId });
  const lifecycle = () => fixture.manager.getAgent(fixture.agentId)?.lifecycle;
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id, now + 10 * 60_000);
    await settled();
    expect(steers).toBe(1);
    // The working turn ends and the provider opens a turn of its own to deliver the notice.
    // Telling that turn would open another, and the hold would wait on its own notices.
    turn("turn_completed", "turn-working");
    await expect.poll(lifecycle).toBe("idle");
    turn("turn_started", "turn-notice-delivery");
    await expect.poll(lifecycle).toBe("running");
    await settled();
    expect(steers).toBe(1);
    turn("turn_completed", "turn-notice-delivery");
    await expect.poll(lifecycle).toBe("idle");
    // A turn the provider begins later, for its own reasons, is told as before.
    turn("turn_started", "turn-background");
    await expect.poll(() => steers).toBe(2);
  } finally {
    await fixture.cleanup();
  }
});

test("a turn that never settles after its stop is cancelled by force and does not keep other turns running", async () => {
  let now = Date.parse("2026-12-14T10:00:00.000Z");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-install-stop-stuck-"));
  const ids = [randomUUID(), randomUUID()];
  const sessions = ["stuck", "prompt"].map(
    (name) =>
      new ControlledInterruptSession(
        { provider: "codex", cwd: workdir },
        `turn-${name}`,
        async (session) => {
          // The stuck provider acknowledges the interrupt and never ends its turn.
          if (name === "prompt")
            session.pushEvent({
              type: "turn_completed",
              provider: session.provider,
              turnId: `turn-${name}`,
            });
        },
      ),
  );
  let created = 0;
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return sessions[created++]!;
        }
      })(),
    },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => ids[created]!,
    now: () => now,
  });
  try {
    for (const _session of sessions) {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      const run = manager.streamAgent(agent.id, "work");
      void (async () => {
        for await (const _event of run) {
          // Keep the stream subscribed until the turn settles.
        }
      })();
      await manager.waitForAgentRunStart(agent.id);
    }
    const hold = randomUUID();
    manager.beginRestartDrain(hold, now + 10 * 60_000);
    await expect.poll(() => manager.getRestartImpact().pendingStarts).toBe(0);
    now += 10 * 60_000;
    expect(await manager.stopRestartDrainTurns(hold)).toBe(true);
    expect(sessions.map((session) => session.interruptCalled)).toEqual([true, true]);
    expect(ids.map((id) => manager.getAgent(id)?.lifecycle)).toEqual(["idle", "idle"]);
  } finally {
    for (const id of ids) await manager.closeAgent(id).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
}, 15_000);

test("beginRestartDrain records a timeline warning when steerActiveTurn returns unavailable", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-drain-unavailable-steer",
    agentId: randomUUID(),
    turnId: "turn-unavailable-steer",
    interrupt: async () => {},
  });
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async () => ({ status: "unavailable" as const }),
  });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    const items = fixture.manager.getTimeline(fixture.agentId);
    expect(items).toContainEqual(
      expect.objectContaining({
        type: "notification",
        level: "warning",
        message:
          "The provider could not receive the restart warning. Its current turn will finish normally before restart.",
      }),
    );
  } finally {
    await fixture.cleanup();
  }
});

test("beginRestartDrain retries steering once a busy provider becomes steerable", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-drain-retry-steer",
    agentId: randomUUID(),
    turnId: "turn-retry-steer",
    interrupt: async () => {},
  });
  let acceptSteer = false;
  let steerAttempts = 0;
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async () => {
      steerAttempts += 1;
      return acceptSteer ? { status: "accepted" as const } : { status: "unavailable" as const };
    },
  });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    expect(steerAttempts).toBe(1);

    // Provider transitions into a steerable state (e.g. Antigravity entering deferred wait).
    acceptSteer = true;
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => steerAttempts).toBe(2);
    await expect
      .poll(() =>
        fixture.manager
          .getTimeline(fixture.agentId)
          .some(
            (item) =>
              item.type === "notification" &&
              item.message ===
                "Restart warning delivered to the provider. Waiting for its current turn to wrap up.",
          ),
      )
      .toBe(true);

    // Further polls do not re-steer once delivered.
    fixture.manager.beginRestartDrain(id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(steerAttempts).toBe(2);
  } finally {
    await fixture.cleanup();
  }
});

test("in-flight restart steer retry from a cancelled drain cannot clear a newer drain's pending steer or replay after thrown failure", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-drain-retry-race",
    agentId: randomUUID(),
    turnId: "turn-retry-race",
    interrupt: async () => {},
  });
  let call = 0;
  const seenIds: string[] = [];
  const holdDrainARetry = deferred<{ status: "accepted" }>();
  let drainBReady = false;
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async (_prompt: unknown, options: { clientMessageId?: string }) => {
      call += 1;
      if (options.clientMessageId) seenIds.push(options.clientMessageId);
      if (call === 1) return { status: "unavailable" as const };
      if (call === 2) return holdDrainARetry.promise;
      if (call === 3) return { status: "unavailable" as const };
      return drainBReady ? { status: "accepted" as const } : { status: "unavailable" as const };
    },
  });
  try {
    await fixture.startForegroundRun();
    const drainA = randomUUID();
    fixture.manager.beginRestartDrain(drainA);
    await expect.poll(() => call).toBe(1);

    // Start drain A's retry (stays unresolved in flight).
    fixture.manager.beginRestartDrain(drainA);
    await expect.poll(() => call).toBe(2);
    // Same delivery ID preserved for drain A across initial and retry attempts.
    expect(seenIds[0]).toBe(seenIds[1]);

    // Cancel drain A and start drain B while drain A's retry is still in flight.
    expect(fixture.manager.cancelRestartDrain(drainA)).toBe(true);
    const drainB = randomUUID();
    fixture.manager.beginRestartDrain(drainB);

    // Resolve drain A's stale retry -> must NOT clear or block drain B's pending steer!
    holdDrainARetry.resolve({ status: "accepted" });
    await expect.poll(() => call).toBe(3);

    // Drain B becomes steerable and receives its retry cleanly with one stable delivery ID.
    drainBReady = true;
    fixture.manager.beginRestartDrain(drainB);
    await expect.poll(() => call).toBe(4);
    expect(seenIds[2]).toBe(seenIds[3]);
    expect(seenIds[0]).not.toBe(seenIds[2]);
  } finally {
    await fixture.cleanup();
  }
});

test("beginRestartDrain does not retry after an ambiguous thrown steer failure", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-drain-thrown-steer",
    agentId: randomUUID(),
    turnId: "turn-thrown-steer",
    interrupt: async () => {},
  });
  let steerAttempts = 0;
  Object.defineProperty(fixture.session, "steerActiveTurn", {
    value: async () => {
      steerAttempts += 1;
      throw new Error("local recording failed after provider acceptance");
    },
  });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    expect(steerAttempts).toBe(1);

    fixture.manager.beginRestartDrain(id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(steerAttempts).toBe(1);
  } finally {
    await fixture.cleanup();
  }
});

test("maintenance interruption deadline does not synthesize settlement or replay provider cancellation", async () => {
  let interrupts = 0;
  const fixture = await createControlledInterruptFixture({
    name: "maintenance-unsettled",
    agentId: randomUUID(),
    turnId: "unsettled-maintenance",
    interrupt: async () => {
      interrupts++;
    },
  });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    vi.useFakeTimers();
    const impact = fixture.manager.getRestartImpact();
    const input = {
      requestId: id,
      generation: randomUUID(),
      workerPid: impact.workerPid,
      workerInstanceId: impact.workerInstanceId,
      terminateAt: Date.now() + 100,
    };
    const result = fixture.manager.interruptRestartDrain(input);
    const refused = expect(result).rejects.toMatchObject({ code: "deadline_exceeded" });
    const sameAttempt = expect(fixture.manager.interruptRestartDrain(input)).rejects.toMatchObject({
      code: "deadline_exceeded",
    });
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    await sameAttempt;
    expect(interrupts).toBe(1);
    expect(fixture.manager.hasInFlightRun(fixture.agentId)).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("running");
    await expect(
      fixture.manager.interruptRestartDrain({
        ...input,
        generation: randomUUID(),
        terminateAt: Date.now() + 100,
      }),
    ).rejects.toMatchObject({ code: "different_attempt" });
    expect(interrupts).toBe(1);
    fixture.session.pushEvent({
      type: "turn_completed",
      provider: fixture.session.provider,
      turnId: "unsettled-maintenance",
    });
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).rejects.toMatchObject({ code: "deadline_exceeded" });
  } finally {
    vi.useRealTimers();
    await fixture.cleanup();
  }
});

test("maintenance interruption refuses changed lifetime and hold release during provider cancellation", async () => {
  const pending = deferred<void>();
  let interrupts = 0;
  const fixture = await createControlledInterruptFixture({
    name: "maintenance-release",
    agentId: randomUUID(),
    turnId: "released-maintenance",
    interrupt: async () => {
      interrupts++;
      await pending.promise;
    },
  });
  try {
    await fixture.startForegroundRun();
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    const impact = fixture.manager.getRestartImpact();
    const input = {
      requestId: id,
      generation: randomUUID(),
      workerPid: impact.workerPid,
      workerInstanceId: impact.workerInstanceId,
      terminateAt: Date.now() + 1000,
    };
    await expect(
      fixture.manager.interruptRestartDrain({ ...input, workerInstanceId: randomUUID() }),
    ).rejects.toMatchObject({ code: "different_worker" });
    expect(interrupts).toBe(0);
    vi.useFakeTimers();
    const result = fixture.manager.interruptRestartDrain(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(interrupts).toBe(1);
    expect(fixture.manager.cancelRestartDrain(id)).toBe(true);
    const refused = expect(result).rejects.toMatchObject({ code: "hold_released" });
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await refused;
    expect(fixture.manager.hasInFlightRun(fixture.agentId)).toBe(true);
    expect(interrupts).toBe(1);
  } finally {
    vi.useRealTimers();
    pending.resolve();
    await fixture.cleanup();
  }
});

test("maintenance checkpoint deadline rejects a hanging flush and fences its late completion", async () => {
  vi.useFakeTimers();
  try {
    const manager = new AgentManager({ clients: {}, logger });
    const pending = deferred<void>();
    const flush = vi.spyOn(manager, "flushForShutdown").mockReturnValue(pending.promise);
    const id = randomUUID();
    expect(manager.beginRestartDrain(id)).toBe(true);
    const checkpoint = manager.checkpointRestartDrain({
      requestId: id,
      terminateAt: Date.now() + 100,
    });
    const refused = expect(checkpoint).rejects.toMatchObject({
      code: "deadline_exceeded",
      requestId: id,
    });
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    pending.resolve();
    await Promise.resolve();
    await expect(checkpoint).rejects.toBeInstanceOf(RestartCheckpointError);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(manager.getRestartImpact().restartDrainId).toBe(id);
    expect(manager.cancelRestartDrain(id)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("maintenance checkpoint refuses a hold cancelled during asynchronous persistence", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  const pending = deferred<void>();
  vi.spyOn(manager, "flushForShutdown").mockReturnValue(pending.promise);
  const id = randomUUID();
  manager.beginRestartDrain(id);
  const checkpoint = manager.checkpointRestartDrain({
    requestId: id,
    terminateAt: Date.now() + 1000,
  });
  expect(manager.cancelRestartDrain(id)).toBe(true);
  const next = randomUUID();
  expect(manager.beginRestartDrain(next)).toBe(true);
  pending.resolve();
  await expect(checkpoint).rejects.toMatchObject({ code: "hold_released", requestId: id });
  expect(manager.getRestartImpact().restartDrainId).toBe(next);
  expect(manager.cancelRestartDrain(next)).toBe(true);
});

test("maintenance checkpoint validates exact hold and deadline before starting persistence", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  const flush = vi.spyOn(manager, "flushForShutdown");
  const id = randomUUID();
  manager.beginRestartDrain(id);
  await expect(
    manager.checkpointRestartDrain({ requestId: randomUUID(), terminateAt: Date.now() + 1000 }),
  ).rejects.toMatchObject({ code: "hold_released" });
  await expect(
    manager.checkpointRestartDrain({ requestId: id, terminateAt: Date.now() - 1 }),
  ).rejects.toMatchObject({ code: "deadline_exceeded" });
  await expect(
    manager.checkpointRestartDrain({ requestId: id, terminateAt: Infinity }),
  ).rejects.toMatchObject({ code: "invalid_deadline" });
  expect(flush).not.toHaveBeenCalled();
  expect(manager.cancelRestartDrain(id)).toBe(true);
});

test("maintenance checkpoint completion preserves the hold and legacy checkpoint calls", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  const flush = vi.spyOn(manager, "flushForShutdown");
  const id = randomUUID();
  manager.beginRestartDrain(id);
  await expect(
    manager.checkpointRestartDrain({ requestId: id, terminateAt: Date.now() + 1000 }),
  ).resolves.toBeUndefined();
  expect(manager.getRestartImpact().restartDrainId).toBe(id);
  expect(manager.cancelRestartDrain(id)).toBe(true);
  await expect(manager.checkpointRestartDrain()).resolves.toBeUndefined();
  expect(flush).toHaveBeenCalledTimes(2);
});

test("maintenance checkpoint captures its request and deadline before awaiting persistence", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  const pending = deferred<void>();
  vi.spyOn(manager, "flushForShutdown").mockReturnValue(pending.promise);
  const id = randomUUID();
  manager.beginRestartDrain(id);
  const input = { requestId: id, terminateAt: Date.now() + 1000 };
  const checkpoint = manager.checkpointRestartDrain(input);
  input.requestId = randomUUID();
  input.terminateAt = Date.now() - 1;
  pending.resolve();
  await expect(checkpoint).resolves.toBeUndefined();
  expect(manager.getRestartImpact().restartDrainId).toBe(id);
  expect(manager.cancelRestartDrain(id)).toBe(true);
});

test("held idle restart binds the exact lifetime and makes release observation-only after dispatch", () => {
  const manager = new AgentManager({ clients: {}, logger });
  const id = randomUUID();
  manager.beginRestartDrain(id);
  const impact = manager.getRestartImpact();
  const identity = {
    requestId: id,
    workerPid: impact.workerPid,
    workerInstanceId: impact.workerInstanceId,
    terminateAt: Date.now() + 1000,
  };
  expect(manager.prepareHeldIdleRestart({ ...identity, workerInstanceId: randomUUID() })).toBe(
    false,
  );
  expect(manager.prepareHeldIdleRestart({ ...identity, workerPid: impact.workerPid + 1 })).toBe(
    false,
  );
  expect(manager.prepareHeldIdleRestart({ ...identity, terminateAt: Date.now() - 1 })).toBe(false);
  expect(manager.prepareHeldIdleRestart(identity)).toBe(true);
  expect(manager.cancelRestartDrain(id)).toBe(false);
  expect(manager.getRestartImpact().restartDrainId).toBe(id);
  expect(manager.prepareHeldIdleRestart(identity)).toBe(false);
  expect(() => manager.streamAgent(randomUUID(), "new work")).toThrow("held");
});

test("held idle restart refuses a hold released after checkpoint completion", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  const id = randomUUID();
  manager.beginRestartDrain(id);
  const impact = manager.getRestartImpact();
  await manager.checkpointRestartDrain({ requestId: id, terminateAt: Date.now() + 1000 });
  expect(manager.cancelRestartDrain(id)).toBe(true);
  expect(
    manager.prepareHeldIdleRestart({
      requestId: id,
      workerPid: impact.workerPid,
      workerInstanceId: impact.workerInstanceId,
      terminateAt: Date.now() + 1000,
    }),
  ).toBe(false);
});

test("restart hold queues one check for an idle thread whose background work it will stop", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-background-work",
    agentId: randomUUID(),
    turnId: "unused",
    interrupt: async () => {},
  });
  const path = mkdtempSync(join(tmpdir(), "restart-background-work-"));
  const queue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  fixture.manager.setMessageQueueControl(queue);
  const queued = async () => (await queue.read(fixture.agentId)).items.length;
  try {
    // No turn is running. An idle thread with nothing in the background gets no prompt.
    const quiet = randomUUID();
    await fixture.manager.captureRestartContinuation(quiet);
    expect(await queued()).toBe(0);
    expect(await fixture.manager.releaseRestartContinuation(quiet, "cancelled")).toBe(true);

    // The same thread now waits on a background shell, which ends with its provider process.
    fixture.session.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [
        {
          id: "publish",
          kind: "shell",
          title: "Merge when checks pass",
          status: "running",
          startedAt: "2026-12-15T07:44:00.000Z",
        },
      ],
    });
    await vi.waitFor(() =>
      expect(fixture.manager.getAgent(fixture.agentId)?.backgroundWork).toHaveLength(1),
    );
    const request = randomUUID();
    await fixture.manager.captureRestartContinuation(request);
    expect(await queued()).toBe(1);
    expect(fixture.manager.beginRestartDrain(request)).toBe(true);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    expect(await queued()).toBe(1);
    expect(fixture.session.interruptCalled).toBe(false);
    // A restart that never happens stops nothing, so its prompt is withdrawn.
    expect(await fixture.manager.releaseRestartContinuation(request, "cancelled")).toBe(true);
    expect(await queued()).toBe(0);
  } finally {
    queue.close();
    await fixture.cleanup();
    rmSync(path, { recursive: true, force: true });
  }
});

test("restart drain warns once without interrupting and rejects new turns until cancellation", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  const continuations: string[] = [];
  manager.setMessageQueueControl({
    queueRestartContinuation: async (id) => {
      continuations.push(id);
    },
    wake() {},
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    suppressHistoryRestoration: async () => {},
    recordProviderMessageId: async () => {},
  });
  const run = manager.streamAgent(agent.id, "initial");
  const consume = (async () => {
    for await (const _event of run) {
    }
  })();
  await manager.waitForAgentRunStart(agent.id);
  const id = randomUUID();
  expect(manager.beginRestartDrain(id)).toBe(true);
  expect(manager.getRestartImpact().restartDrainId).toBe(id);
  await expect.poll(() => manager.getRestartImpact().pendingStarts).toBe(0);
  expect(continuations).toEqual([agent.id]);
  expect(session.steerCount).toBe(1);
  expect(session.interruptCount).toBe(0);
  expect(() => manager.streamAgent(agent.id, "new work")).toThrow("held");
  expect(manager.prepareIdleRestart()).toBe(false);
  expect(manager.beginRestartDrain(id)).toBe(true);
  expect(session.steerCount).toBe(1);
  expect(manager.cancelRestartDrain(id)).toBe(true);
  expect(manager.isRestartDraining()).toBe(false);
  expect(manager.getRestartImpact().restartDrainId).toBeNull();
  expect(manager.beginRestartDrain(id)).toBe(false);
  await manager.cancelAgentRun(agent.id);
  await consume;
  await manager.closeAgent(agent.id);
});

test("restart drain includes registrations crossing the hold and does not cancel unsupported providers", async () => {
  const client = new HeldAgentCreationClient();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const creation = manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  await client.waitForCreationToStart();
  const id = randomUUID();
  manager.beginRestartDrain(id);
  expect(manager.prepareIdleRestart()).toBe(false);
  client.finishCreating();
  const agent = await creation;
  manager.beginRestartDrain(id);
  await expect.poll(() => manager.getRestartImpact().pendingStarts).toBe(0);
  await expect(
    manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("held");
  expect(manager.cancelRestartDrain(id)).toBe(true);
  await manager.closeAgent(agent.id);
});

test("restart drain preserves a held goal and cancellation can resume it without reviving manual pauses", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-goal-hold",
    agentId: randomUUID(),
    turnId: "restart-held-turn",
    interrupt: async () => {},
  });
  let goal: AgentGoal = {
    threadId: "thread",
    objective: "Finish",
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const goals = new CodexGoals({
    request: async (method, input) => {
      if (method === "thread/goal/set") {
        const status = Reflect.get(input, "status");
        if (status !== "paused" && status !== "blocked" && status !== "active")
          throw new Error("Unexpected goal state");
        goal = { ...goal, status, updatedAt: goal.updatedAt + 1 };
      }
      return { goal };
    },
    onChange() {},
  });
  goals.bind("thread");
  Object.defineProperty(fixture.session, "goals", { value: goals });
  try {
    const id = randomUUID();
    fixture.manager.beginRestartDrain(id);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    expect(goal.status).toBe("blocked");
    expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold?.phase).toBe("held");
    expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold?.reason).toBe("restart");
    await expect(
      fixture.manager.setAgentGoal(fixture.agentId, { objective: "New goal" }),
    ).rejects.toThrow("held");
    expect(fixture.manager.getAgent(fixture.agentId)?.queueGoalHold?.phase).toBe("held");
    const { threadId, objective, status, createdAt, updatedAt, tokenBudget } = goal;
    await expect(
      fixture.manager.editOwnGoal(fixture.agentId, {
        expectedGoal: { threadId, objective, status, createdAt, updatedAt, tokenBudget },
        status: "active",
      }),
    ).rejects.toThrow("held");
    await fixture.manager.resumeGoalAfterQueuedMessages(fixture.agentId, async () => true);
    expect(goal.status).toBe("blocked");
    expect(fixture.manager.cancelRestartDrain(id)).toBe(true);
    await fixture.manager.resumeGoalAfterQueuedMessages(fixture.agentId, async () => true);
    expect(goal.status).toBe("active");
    const second = randomUUID();
    fixture.manager.beginRestartDrain(second);
    await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    await fixture.manager.setAgentGoal(fixture.agentId, { status: "paused" });
    fixture.manager.cancelRestartDrain(second);
    await fixture.manager.resumeGoalAfterQueuedMessages(fixture.agentId, async () => true);
    expect(goal.status).toBe("paused");
  } finally {
    await fixture.cleanup();
  }
});

test("open checklist tasks do not start work or prevent a restart drain from becoming idle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "restart-checklist-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const requestId = randomUUID();
    expect(manager.beginRestartDrain(requestId)).toBe(true);
    await expect.poll(() => manager.getRestartImpact().pendingStarts).toBe(0);
    await manager.mutateChecklist(agent.id, {
      operation: "create",
      id: "review",
      text: "Review after restart",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "review",
      status: "in_progress",
    });
    expect(manager.readChecklist(agent.id)).toMatchObject([
      { id: "review", status: "in_progress", completed: false },
    ]);
    expect(manager.getRestartImpact()).toMatchObject({ agents: [], pendingStarts: 0 });
    expect(() => manager.streamAgent(agent.id, "new work")).toThrow("held");
    expect(manager.prepareIdleRestart()).toBe(true);
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("native task snapshots persist without timeline subscribers and restore after reopening", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-checklist-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const tasks = [
      { id: "1", text: "Verify navigation", completed: true, status: "completed" as const },
    ];
    client.sessions[0]!.pushEvent({
      type: "timeline",
      provider: "codex",
      item: { type: "todo", items: tasks },
    });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.tasks).toEqual(tasks));
    await manager.flush();
    expect((await storage.get(agent.id))?.tasks).toEqual(tasks);
    await manager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    expect(record?.tasks).toEqual(tasks);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(manager.getAgent(agent.id)?.tasks).toEqual(tasks);
    // A replacement history with no task list must remove the old completion ring.
    await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    expect(manager.getAgent(agent.id)?.tasks).toEqual([]);
    await manager.flush();
    expect((await storage.get(agent.id))?.tasks).toEqual([]);
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("restart drain leaves loaded archived history out of preparation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "restart-archived-history-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.archiveAgent(agent.id);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(manager.getAgent(agent.id)).toBeDefined();
    const id = randomUUID();
    expect(manager.beginRestartDrain(id)).toBe(true);
    expect(manager.getRestartImpact()).toEqual({
      agents: [],
      pendingStarts: 0,
      restartDrainId: id,
      workerPid: process.pid,
      workerInstanceId: expect.any(String),
    });
    expect(manager.cancelRestartDrain(id)).toBe(true);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Vorteo checklist mutations survive provider updates, history refresh, and reopening", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-managed-checklist-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await Promise.all([
      manager.mutateChecklist(agent.id, { operation: "create", id: "api", text: "Build API" }),
      manager.mutateChecklist(agent.id, { operation: "create", id: "ui", text: "Build UI" }),
    ]);
    expect(manager.readChecklist(agent.id).map((task) => task.id)).toEqual(["api", "ui"]);
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "api",
      status: "completed",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "ui",
      status: "blocked",
      description: "Awaiting review",
    });
    const managed = manager.readChecklist(agent.id);
    expect(managed[1]).toMatchObject({ status: "blocked", completed: false });
    const rejectedWrite = vi
      .spyOn(storage, "mutateChecklist")
      .mockRejectedValueOnce(new Error("Disk full"));
    await expect(
      manager.mutateChecklist(agent.id, { operation: "update", id: "ui", status: "completed" }),
    ).rejects.toThrow("Disk full");
    expect(manager.readChecklist(agent.id)).toEqual(managed);
    rejectedWrite.mockRestore();
    const native = { id: "native", text: "Provider plan", completed: false };
    client.sessions[0]!.pushEvent({
      type: "timeline",
      provider: "codex",
      item: { type: "todo", items: [native] },
    });
    await vi.waitFor(() => expect(manager.readChecklist(agent.id)).toEqual([native, ...managed]));
    await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    expect(manager.readChecklist(agent.id)).toEqual(managed);
    await manager.flush();
    expect((await storage.get(agent.id))?.tasks).toEqual(managed);
    await manager.closeAgent(agent.id);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(manager.readChecklist(agent.id)).toEqual(managed);

    const condition = { kind: "deadline", at: "2026-11-18T20:00:00Z" } as const;
    expect(manager.supportsChecklistWakeConditions()).toBe(false);
    await expect(
      manager.mutateChecklist(agent.id, {
        operation: "update",
        id: "ui",
        wakeCondition: condition,
      }),
    ).rejects.toThrow("monitoring is unavailable");
    manager.setChecklistWakeConditionsReadiness(() => true);
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "ui",
      wakeCondition: condition,
      metadata: { generation: "caller-forgery", claimedAt: condition.at },
    });
    const armed = structuredClone((await storage.get(agent.id))!);
    const observed = armed.checklistWakeGenerations!;
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ taskId: "ui", condition });
    expect(observed[0].generation).not.toBe("caller-forgery");
    expect(observed[0].claim).toBeUndefined();
    await manager.flush();
    expect((await storage.get(agent.id))?.checklistWakeGenerations).toEqual(observed);
    // A refusal spends nothing; concurrent repeated observations claim only once.
    let now = Date.parse(condition.at);
    expect(
      await storage.claimChecklistWakeGenerations(agent.id, observed, now, () => false),
    ).toEqual([]);
    const claims = await Promise.all([
      storage.claimChecklistWakeGenerations(agent.id, observed, now, () => true),
      storage.claimChecklistWakeGenerations(agent.id, observed, now, () => true),
    ]);
    expect(claims).toEqual([
      [{ ...observed[0], claim: { id: expect.any(String), at: new Date(now).toISOString() } }],
      [],
    ]);
    await storage.upsert(armed);
    expect((await storage.get(agent.id))?.checklistWakeGenerations).toEqual(claims[0]);
    const reloaded = new AgentStorage(join(workdir, "agents"), logger);
    expect((await reloaded.get(agent.id))?.checklistWakeGenerations).toEqual(claims[0]);
    expect(
      await reloaded.claimChecklistWakeGenerations(agent.id, observed, now, () => true),
    ).toEqual([]);
    // A hold discovered after claim persistence can return the exact claim without rearming an edited task.
    await storage.releaseChecklistWakeClaims(agent.id, claims[0]);
    expect(storage.currentChecklistWakeGenerations(agent.id, observed)).toEqual(observed);
    const reclaimed = await storage.claimChecklistWakeGenerations(
      agent.id,
      observed,
      now,
      () => true,
    );
    expect(reclaimed[0].claim!.id).not.toBe(claims[0][0].claim!.id);
    await storage.releaseChecklistWakeClaims(agent.id, claims[0]);
    expect((await storage.get(agent.id))?.checklistWakeGenerations).toEqual(reclaimed);
    await storage.releaseChecklistWakeClaims(agent.id, reclaimed);
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "ui",
      wakeCondition: { ...condition, at: "2026-11-19T20:00:00Z" },
    });
    const replacement = (await storage.get(agent.id))!.checklistWakeGenerations!;
    expect(replacement[0].generation).not.toBe(observed[0].generation);
    expect(
      await storage.claimChecklistWakeGenerations(agent.id, observed, now, () => true),
    ).toEqual([]);
    await storage.releaseChecklistWakeClaims(agent.id, claims[0]);
    expect((await storage.get(agent.id))?.checklistWakeGenerations).toEqual(replacement);
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "ui",
      wakeCondition: replacement[0].condition,
    });
    const rearmed = (await storage.get(agent.id))!.checklistWakeGenerations!;
    expect(rearmed[0].generation).not.toBe(replacement[0].generation);
    await manager.mutateChecklist(agent.id, { operation: "update", id: "ui", status: "pending" });
    expect((await storage.get(agent.id))?.checklistWakeGenerations).toBeUndefined();
    expect(storage.currentChecklistWakeGenerations(agent.id, rearmed)).toEqual([]);
    await manager.mutateChecklist(agent.id, { operation: "update", id: "ui", status: "blocked" });
    const nextStretch = (await storage.get(agent.id))!.checklistWakeGenerations!;
    expect(nextStretch[0].generation).not.toBe(rearmed[0].generation);
    await manager.mutateChecklist(agent.id, { operation: "update", id: "ui", wakeCondition: null });
    expect(storage.currentChecklistWakeGenerations(agent.id, nextStretch)).toEqual([]);
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "ui",
      wakeCondition: condition,
    });
    const goal: AgentGoal = {
      threadId: "retained",
      objective: "Finish accepted work",
      status: "blocked",
      tokenBudget: 1000,
      tokensUsed: 400,
      timeUsedSeconds: 5,
      createdAt: 1,
      updatedAt: 2,
    };
    let nativeReads = 0;
    let relocate = false;
    let duringAdmission: (() => Promise<void>) | undefined;
    const goals = new CodexGoals({
      request: async () => {
        if (++nativeReads === 2 && relocate) {
          relocate = false;
          await storage.upsert({
            ...storage.getLoadedRecord(agent.id)!,
            cwd: join(workdir, "relocated"),
          });
        }
        if (nativeReads === 2 && duringAdmission) await duringAdmission();
        return { goal };
      },
      onChange() {},
    });
    goals.bind("retained");
    Object.defineProperty(manager.getAgent(agent.id)!.session!, "goals", { value: goals });
    // Explicitly armed children are eligible even when timed reviews exclude them.
    await manager.setLabels(agent.id, { [PARENT_AGENT_ID_LABEL]: "parent" });
    await manager.flush();
    const ready = storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!;
    let githubReady = false;
    let githubAvailable = true;
    let sourceCurrent = true;
    let sourceChecks = 0;
    let retained = 0;
    let releases = 0;
    const github: ChecklistGithubObservationPort = {
      async subscribe() {
        retained++;
        return {
          read: () => (githubAvailable && githubReady ? "satisfied" : "unresolved"),
          isCurrentSource: async () => {
            sourceChecks++;
            return sourceCurrent;
          },
          availability: () =>
            githubAvailable
              ? { available: true }
              : { available: false, reason: "GitHub authentication is unavailable" },
          release: () => {
            retained--;
            releases++;
          },
        };
      },
    };
    let pauseReadFails = true;
    const pausedProjects = new Set(["factory"]);
    await storage.upsert({
      ...storage.getLoadedRecord(agent.id)!,
      id: "parent",
      tasks: [],
      labels: { [PROJECT_FACTORY_ROLE_LABEL]: "factory:foreman" },
    });
    const serviceOptions = {
      serverId: "local",
      agentManager: manager,
      agentStorage: storage,
      logger,
      github,
      ready: () => true,
      now: () => now,
      captureFactoryAuthority: async () => {
        if (pauseReadFails) throw new Error("Factory state unavailable");
        return {
          read: (project: string) =>
            pausedProjects.has(project) ? ("paused" as const) : ("running" as const),
        };
      },
    };
    const service = new ChecklistWakeService(serviceOptions);
    await manager.mutateChecklist(agent.id, {
      operation: "create",
      id: "checks",
      text: "External prerequisite",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "checks",
      status: "blocked",
      wakeCondition: {
        kind: "github_pull_request",
        owner: "terran-labs",
        repository: "vorteo",
        number: 328,
        state: "merged",
      },
    });
    // A held thread retains readiness without spending either claim or review slots.
    await queue.pause(agent.id);
    await service.tick();
    expect(retained).toBe(0);
    const suppressed = storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!;
    expect(
      suppressed.every(
        (entry) =>
          !entry.claim && entry.suppression?.reason === "Local Factory pause authority unavailable",
      ),
    ).toBe(true);
    await service.tick();
    expect(storage.getLoadedRecord(agent.id)!.checklistWakeGenerations).toEqual(suppressed);
    pauseReadFails = false;
    await service.tick();
    expect(retained).toBe(0);
    pausedProjects.clear();
    await manager.setLabels(agent.id, {
      "factory.role": "worker",
      [PARENT_SERVER_ID_LABEL]: "remote",
    });
    await service.tick();
    expect(retained).toBe(0); // A local record with the same parent ID is not remote authority.
    expect(storage.getLoadedRecord(agent.id)!.checklistWakeGenerations).toEqual(suppressed);
    const suppressionRecovery = new AgentStorage(join(workdir, "agents"), logger);
    expect((await suppressionRecovery.get(agent.id))?.checklistWakeGenerations).toEqual(suppressed);
    const suppressedService = new ChecklistWakeService(serviceOptions);
    await suppressedService.tick();
    suppressedService.stop();
    expect(storage.getLoadedRecord(agent.id)!.checklistWakeGenerations).toEqual(suppressed);
    expect(
      await storage.recordChecklistWakeSuppression(agent.id, suppressed, {
        reason: "Repeated observation",
        at: new Date(now + 1).toISOString(),
        serverId: "remote",
        agentId: "parent",
      }),
    ).toEqual([]);
    await manager.setLabels(agent.id, {
      "factory.role": "",
      [PARENT_SERVER_ID_LABEL]: "local",
      [PARENT_AGENT_ID_LABEL]: "missing",
    });
    await service.tick();
    expect(retained).toBe(1); // Ordinary orphaned work is not given a Factory hold.
    const monitored = storage.getLoadedRecord(agent.id)!;
    const checksGeneration = monitored.checklistWakeGenerations!.find(
      (entry) => entry.taskId === "checks",
    )!;
    expect(service.isMonitoring(monitored, checksGeneration)).toBe(true); // A valid unsatisfied result is observable.
    // Sample the real service before and after fifteen-second scans, including refused wakes.
    githubReady = true;
    await service.tick(); // Queue pause refuses admission, leaving the generation armed.
    const measurementStart = now;
    let availableSamples = 0;
    let unavailableSamples = 0;
    for (let second = 1; second <= 1_200; second++) {
      now = measurementStart + second * 1_000;
      if (service.isMonitoring(monitored, checksGeneration)) availableSamples++;
      else unavailableSamples++;
      if (second % 15 === 0) await service.tick();
      expect(service.isMonitoring(monitored, checksGeneration)).toBe(true);
    }
    expect({ availableSamples, unavailableSamples }).toEqual({
      availableSamples: 1_200,
      unavailableSamples: 0,
    });
    expect(sourceChecks).toBeGreaterThanOrEqual(12);
    expect(storage.currentChecklistWakeGenerations(agent.id, [checksGeneration])).toHaveLength(1);
    githubReady = false;
    sourceCurrent = false;
    now += 90_000;
    await service.tick();
    expect(service.isMonitoring(monitored, checksGeneration)).toBe(false);
    sourceCurrent = true;
    now += 120_000;
    await service.tick();
    expect(service.isMonitoring(monitored, checksGeneration)).toBe(true);
    githubAvailable = false;
    await service.tick();
    expect(service.isMonitoring(monitored, checksGeneration)).toBe(false);
    const unavailable = storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!;
    expect(unavailable.find((entry) => entry.taskId === "checks")).toMatchObject({
      unavailable: { reason: "GitHub observer unavailable for this workspace" },
    });
    expect(unavailable.every((entry) => !entry.claim)).toBe(true);
    await service.tick();
    expect(storage.getLoadedRecord(agent.id)!.checklistWakeGenerations).toEqual(unavailable);
    const unavailableRecovery = new AgentStorage(join(workdir, "agents"), logger);
    expect((await unavailableRecovery.get(agent.id))!.checklistWakeGenerations).toEqual(
      unavailable,
    );
    githubAvailable = true;
    expect(service.isMonitoring(monitored, checksGeneration)).toBe(true);

    await manager.setLabels(agent.id, {
      "factory.role": "worker",
      [PARENT_AGENT_ID_LABEL]: "parent",
    });
    await Promise.all([service.tick(), service.tick()]);
    expect(retained).toBe(1);
    expect(
      storage.currentChecklistWakeGenerations(agent.id, ready).map((entry) => entry.generation),
    ).toEqual(ready.map((entry) => entry.generation));
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "checks",
      wakeCondition: {
        kind: "github_pull_request",
        owner: "terran-labs",
        repository: "vorteo",
        number: 329,
        state: "merged",
      },
    });
    await service.tick();
    expect(retained).toBe(1);
    expect(releases).toBe(2);
    service.stop();
    expect(retained).toBe(0);
    const recreated = new ChecklistWakeService(serviceOptions);
    githubReady = true;
    await queue.mutate(agent.id, {
      kind: "pause",
      paused: false,
      operationId: randomUUID(),
      expectedRevision: (await queue.read(agent.id)).revision,
    });
    let starts = 0;
    const unsubscribe = manager.getAgent(agent.id)!.session!.subscribe((event) => {
      if (event.type === "turn_started") starts++;
    });
    nativeReads = 0;
    relocate = true;
    await Promise.all([recreated.tick(), recreated.tick()]);
    expect(starts).toBe(0);
    expect(
      storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!.every((entry) => !entry.claim),
    ).toBe(true);
    expect(retained).toBe(0);
    await storage.upsert({ ...storage.getLoadedRecord(agent.id)!, cwd: workdir });
    const refusedReads = nativeReads;
    now += 15_000;
    await recreated.tick();
    expect(nativeReads).toBe(refusedReads); // A refused generation does not prepare again every scan.
    now += 105_000;
    for (const change of ["pause", "parent"] as const) {
      nativeReads = 0;
      duringAdmission = async () => {
        if (change === "pause") pausedProjects.add("factory");
        else await manager.setLabels(agent.id, { [PARENT_SERVER_ID_LABEL]: "remote" });
      };
      await recreated.tick();
      expect(starts).toBe(0);
      expect(
        storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!.every((entry) => !entry.claim),
      ).toBe(true);
      pausedProjects.clear();
      await manager.setLabels(agent.id, { [PARENT_SERVER_ID_LABEL]: "local" });
      now += 120_000;
    }
    duringAdmission = undefined;
    await recreated.tick();
    await vi.waitFor(() => {
      expect(starts).toBe(1);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    });
    expect(goals.state).toMatchObject({ status: "ready", goal });
    const admitted = storage.getLoadedRecord(agent.id)!.checklistWakeGenerations!;
    expect(admitted).toHaveLength(2);
    expect(admitted.every((entry) => !!entry.claim)).toBe(true);
    expect(retained).toBe(0);
    await recreated.tick();
    recreated.stop();
    const afterReload = new ChecklistWakeService(serviceOptions);
    await afterReload.tick();
    afterReload.stop();
    expect(starts).toBe(1);
    unsubscribe();
    expect(await manager.startChecklistConditionWake(agent.id, ready, () => true)).toBeNull();
    await manager.flush();
    const recovered = new AgentStorage(join(workdir, "agents"), logger);
    expect((await recovered.get(agent.id))?.checklistWakeGenerations).toEqual(admitted);
    const deleted = (await storage.get(agent.id))!.checklistWakeGenerations!;
    await manager.mutateChecklist(agent.id, { operation: "delete", id: "ui" });
    expect(storage.currentChecklistWakeGenerations(agent.id, deleted)).toEqual([]);
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();
    expect((await storage.get(agent.id))?.blockedReviewCount).toBeUndefined();
  } finally {
    queue.close();
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([true, false])(
  "periodic blocked review preserves goal identity and budget with checklist=%s",
  async (withChecklist) => {
    const workdir = mkdtempSync(join(tmpdir(), "blocked-review-manager-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new SessionRecordingAgentClient();
    let now = Date.now();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      now: () => now,
    });
    const queue = new MessageQueueService(
      new MessageQueueStore(workdir),
      new QueueAttachmentStore(workdir),
    );
    manager.setMessageQueueControl(queue);
    let agentId: string | undefined;
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      const goal: AgentGoal = {
        threadId: "retained",
        objective: "Finish accepted work",
        status: "blocked",
        tokenBudget: 1000,
        tokensUsed: 400,
        timeUsedSeconds: 5,
        createdAt: 1,
        updatedAt: 2,
      };
      const goals = new CodexGoals({
        request: async () => ({ goal }),
        onChange() {},
      });
      goals.bind("retained");
      Object.defineProperty(client.sessions[0], "goals", { value: goals });
      if (withChecklist) {
        await manager.mutateChecklist(agent.id, {
          operation: "create",
          id: "blocked",
          text: "Check prerequisite",
        });
        await manager.mutateChecklist(agent.id, {
          operation: "update",
          id: "blocked",
          status: "blocked",
          description: "Waiting for the accepted dependency",
        });
      } else {
        await manager.readAgentGoal(agent.id);
      }
      await manager.flush();
      const reviewRecord = storage.getLoadedRecord(agent.id)!;
      now =
        Math.max(
          Date.parse(reviewRecord.createdAt),
          Date.parse(reviewRecord.lastActivityAt ?? reviewRecord.createdAt),
        ) + 300_001;
      expect(storage.getLoadedRecord(agent.id)).toMatchObject({
        persistence: { sessionId: client.sessions[0]!.id },
      });
      expect(manager.getAgent(agent.id)).toMatchObject({
        lifecycle: "idle",
        activeTurnId: null,
      });
      expect(blockedReviewDue(storage.getLoadedRecord(agent.id)!, now)).toBe(true);
      const stream = await manager.startBlockedTaskReview(agent.id, () => true);
      expect(stream).not.toBeNull();
      if (!stream) throw new Error("Expected review turn");
      for await (const event of stream) void event;
      expect(goals.state).toMatchObject({ status: "ready", goal });
      expect(await manager.startBlockedTaskReview(agent.id, () => true)).toBeNull();
      expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBe(new Date(now).toISOString());
    } finally {
      queue.close();
      if (agentId) await manager.closeAgent(agentId);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each([
  ...(["active", "usageLimited", "spent", "restart", "queue", "stopped", "ownerStop"] as const).map(
    (condition) => ({ trigger: "review" as const, condition }),
  ),
  ...(
    [
      "paused",
      "complete",
      "spent",
      "restart",
      "queue",
      "stopped",
      "ownerStop",
      "archived",
      "registration",
      "quota",
      "usageHold",
      "accountHold",
      "queueGoal",
      "readiness",
      "uncertain",
      "restartContinuation",
      "claimStop",
      "claimEdit",
      "claimGoal",
      "claimAccount",
    ] as const
  ).map((condition) => ({ trigger: "condition" as const, condition })),
])("blocked work respects $condition admission for $trigger", async ({ trigger, condition }) => {
  const workdir = mkdtempSync(join(tmpdir(), "blocked-review-manager-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  let now = Date.now();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    now: () => now,
  });
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const goal: AgentGoal = {
    threadId: "retained",
    objective: "Finish accepted work",
    status: "blocked",
    tokenBudget: 1000,
    tokensUsed: 400,
    timeUsedSeconds: 5,
    createdAt: 1,
    updatedAt: 2,
  };
  const holdAccount = async () => {
    const record = storage.getLoadedRecord(agent.id)!;
    await storage.upsert({
      ...record,
      id: randomUUID(),
      config: {
        ...record.config,
        usageLimitHold: { stoppedAt: new Date(now).toISOString(), attempts: 0 },
      },
    });
  };
  let reads = 0;
  const goals = new CodexGoals({
    request: async () => {
      if (condition === "uncertain") throw new Error("Native goal unavailable");
      if (++reads === 2) {
        if (condition === "claimGoal") goal.status = "paused";
        if (condition === "claimAccount") await holdAccount();
        if (condition === "claimEdit")
          await manager.mutateChecklist(agent.id, {
            operation: "update",
            id: "blocked",
            wakeCondition: { kind: "deadline", at: new Date(now + 1).toISOString() },
          });
      }
      // A Stop pauses a goal, which would refuse the start by itself.
      return { goal: condition === "ownerStop" ? null : goal };
    },
    onChange() {},
  });
  goals.bind("retained");
  Object.defineProperty(client.sessions[0], "goals", { value: goals });
  try {
    manager.setChecklistWakeConditionsReadiness(() => true);
    await manager.mutateChecklist(agent.id, {
      operation: "create",
      id: "blocked",
      text: "Check prerequisite",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "blocked",
      status: "blocked",
      description: "Waiting for the accepted dependency",
      ...(trigger === "condition"
        ? { wakeCondition: { kind: "deadline" as const, at: new Date(now).toISOString() } }
        : {}),
    });
    if (
      condition === "active" ||
      condition === "usageLimited" ||
      condition === "paused" ||
      condition === "complete"
    )
      goal.status = condition;
    if (condition === "spent") goal.tokensUsed = 1000;
    await manager.flush();
    const record = storage.getLoadedRecord(agent.id)!;
    const observed = record.checklistWakeGenerations ?? [];
    now =
      Math.max(
        Date.parse(record.createdAt),
        Date.parse(record.lastActivityAt ?? record.createdAt),
      ) + 300_001;
    expect(blockedReviewDue(record, now, () => true)).toBe(trigger === "review");
    const applyHold = async () => {
      if (condition === "restart") manager.beginRestartDrain(randomUUID());
      if (condition === "queue") await queue.pause(agent.id);
      if (condition === "ownerStop") {
        await manager.cancelAgentRun(agent.id, { reason: "manual" });
        await expect.poll(() => storage.getLoadedRecord(agent.id)?.manuallyStoppedAt).toBeDefined();
        // The scan skips it too, without opening the thread.
        expect(blockedReviewDue(storage.getLoadedRecord(agent.id)!, now, () => true)).toBe(false);
      }
      if (condition === "archived") await manager.archiveAgent(agent.id);
      if (condition === "registration") manager.prepareForShutdown();
      if (condition === "quota")
        await storage.upsert({
          ...record,
          config: { ...record.config, quotaPausedAt: new Date(now).toISOString() },
        });
      if (condition === "usageHold")
        await manager.updateUsageLimitHold(agent.id, () => ({
          stoppedAt: new Date(now).toISOString(),
          attempts: 0,
        }));
      if (condition === "accountHold") await holdAccount();
      if (condition === "queueGoal")
        await storage.upsert({ ...record, queueGoalHold: { phase: "held", goal } });
      if (condition === "readiness") manager.setChecklistWakeConditionsReadiness(() => false);
      if (condition === "restartContinuation")
        await queue.captureRestartContinuation(agent.id, randomUUID());
    };
    await applyHold();
    const canContinue = () =>
      condition !== "stopped" &&
      !(
        condition === "claimStop" &&
        storage.getLoadedRecord(agent.id)?.checklistWakeGenerations?.some((entry) => entry.claim)
      );
    if (trigger === "condition" && condition === "quota") {
      const storedOnlyId = randomUUID();
      await storage.upsert({ ...storage.getLoadedRecord(agent.id)!, id: storedOnlyId });
      expect(manager.getAgent(storedOnlyId)).toBeNull();
      expect(
        await manager.canPrepareChecklistConditionWake(storedOnlyId, observed, canContinue),
      ).toBe(false);
      expect(manager.getAgent(storedOnlyId)).toBeNull();
    }
    expect(
      await (trigger === "review"
        ? manager.startBlockedTaskReview(agent.id, canContinue)
        : manager.startChecklistConditionWake(agent.id, observed, canContinue)),
    ).toBeNull();
    expect(
      storage.getLoadedRecord(agent.id)?.checklistWakeGenerations?.every((entry) => !entry.claim) ??
        true,
    ).toBe(true);
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();
    expect((await storage.get(agent.id))?.blockedReviewCount).toBeUndefined();
  } finally {
    queue.close();
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("periodic review scan honors the hourly cooldown and stops without creating another session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "blocked-review-manager-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  let now = Date.now();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    now: () => now,
  });
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const goal: AgentGoal = {
      threadId: "retained",
      objective: "Finish accepted work",
      status: "blocked",
      tokenBudget: 1000,
      tokensUsed: 400,
      timeUsedSeconds: 5,
      createdAt: 1,
      updatedAt: 2,
    };
    const goals = new CodexGoals({
      request: async () => ({ goal }),
      onChange() {},
    });
    goals.bind("retained");
    Object.defineProperty(client.sessions[0], "goals", { value: goals });
    await manager.mutateChecklist(agent.id, {
      operation: "create",
      id: "blocked",
      text: "Check prerequisite",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "blocked",
      status: "blocked",
      description: "Waiting for the accepted dependency",
    });
    await manager.flush();
    const reviewRecord = storage.getLoadedRecord(agent.id)!;
    now =
      Math.max(
        Date.parse(reviewRecord.createdAt),
        Date.parse(reviewRecord.lastActivityAt ?? reviewRecord.createdAt),
      ) + 300_001;
    expect(storage.getLoadedRecord(agent.id)).toMatchObject({
      tasks: [{ status: "blocked" }],
      persistence: { sessionId: client.sessions[0]!.id },
    });
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "idle",
      activeTurnId: null,
    });
    expect(blockedReviewDue(storage.getLoadedRecord(agent.id)!, now)).toBe(true);
    // A role thread of a Factory project the owner paused is skipped; other projects are not.
    await manager.setLabels(agent.id, { "vorteo.factory-role": "project-1:foreman" });
    await manager.flush();
    const labeled = storage.getLoadedRecord(agent.id)!;
    now = Date.parse(labeled.lastActivityAt ?? labeled.createdAt) + 300_001;
    expect(blockedReviewDue(labeled, now)).toBe(true);
    await new BlockedTaskReviewService({
      agentManager: manager,
      agentStorage: storage,
      logger,
      enabled: () => true,
      pausedFactoryProjects: async () => new Set(["project-1"]),
      now: () => now,
    }).tick();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();
    // The host setting defaults to off; a disabled service must not prompt the thread.
    await new BlockedTaskReviewService({
      agentManager: manager,
      agentStorage: storage,
      logger,
      enabled: () => false,
      now: () => now,
    }).tick();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();
    // A heartbeat will wake this thread, so in-progress items are left to it; a blocked item
    // is still reviewed.
    const dueAfter = async (status: "in_progress" | "blocked") => {
      await manager.mutateChecklist(agent.id, { operation: "update", id: "blocked", status });
      await manager.flush();
      const record = storage.getLoadedRecord(agent.id)!;
      now =
        Math.max(
          Date.parse(record.createdAt),
          Date.parse(record.lastActivityAt ?? record.createdAt),
        ) + 300_001;
      expect(blockedReviewDue(record, now)).toBe(true);
    };
    await dueAfter("in_progress");
    await new BlockedTaskReviewService({
      agentManager: manager,
      agentStorage: storage,
      logger,
      enabled: () => true,
      scheduledWakes: async () => new Set([agent.id]),
      now: () => now,
    }).tick();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();
    await dueAfter("blocked");
    const reviews = new BlockedTaskReviewService({
      agentManager: manager,
      agentStorage: storage,
      logger,
      enabled: () => true,
      pausedFactoryProjects: async () => new Set(["project-2"]),
      scheduledWakes: async () => new Set([agent.id]),
      now: () => now,
    });
    await reviews.tick();
    const claimedAt = new Date(now).toISOString();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBe(claimedAt);
    // The review changed nothing, so the rest of this stretch's ladder is spent.
    expect(blockedReviewDue((await storage.get(agent.id))!, now + 16 * 60_000)).toBe(false);
    expect((await storage.get(agent.id))?.blockedReviewCount).toBe(3);
    await reviews.tick();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBe(claimedAt);
    expect(client.sessions).toHaveLength(1);
    reviews.stop();
    now += 3_600_001;
    await reviews.tick();
    expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBe(claimedAt);
    expect(client.sessions).toHaveLength(1);
  } finally {
    queue.close();
    if (agentId) await manager.closeAgent(agentId);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { code: "rate_limit_exceeded", error: "Request refused", delay: 60_000 },
  { code: undefined, error: "HTTP 429 Too Many Requests. Retry-After: 120", delay: 120_000 },
])(
  "periodic review and condition wakes skip 0% telemetry and recover from $error on the first eligible tick",
  async ({ code, error, delay }) => {
    const workdir = mkdtempSync(join(tmpdir(), "blocked-review-quota-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new SessionRecordingAgentClient();
    let now = Date.now();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      now: () => now,
    });
    const queue = new MessageQueueService(
      new MessageQueueStore(workdir),
      new QueueAttachmentStore(workdir),
    );
    manager.setMessageQueueControl(queue);
    let remainingPct = 0;
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          {
            providerId: "codex",
            providerLabel: "Codex",
            status: "available",
            windows: [{ id: "5h", label: "5h", remainingPct, usedPct: 100 - remainingPct }],
            fetchedAt: new Date(now).toISOString(),
          } as never,
        ],
      }),
      readHeldThreads: (provider) => manager.readHeldThreadsForProvider(provider),
      resolveProviderType: (provider) => manager.resolveProviderType(provider),
      now: () => now,
    });
    manager.setAccountQuotaGate(gate);
    let agentId: string | undefined;
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      manager.setChecklistWakeConditionsReadiness(() => true);
      await manager.mutateChecklist(agent.id, {
        operation: "create",
        id: "blocked",
        text: "Check prerequisite",
      });
      await manager.mutateChecklist(agent.id, {
        operation: "update",
        id: "blocked",
        status: "blocked",
        wakeCondition: { kind: "deadline", at: new Date(now - 1_000).toISOString() },
      });
      await manager.flush();
      const record = storage.getLoadedRecord(agent.id)!;
      now =
        Math.max(
          Date.parse(record.createdAt),
          Date.parse(record.lastActivityAt ?? record.createdAt),
        ) + 300_001;

      // 0% telemetry skips condition wake and periodic review without starting a session or spending ladder.
      expect(
        await manager.canPrepareChecklistConditionWake(
          agent.id,
          record.checklistWakeGenerations ?? [],
          () => true,
        ),
      ).toBe(false);

      let turns = 0;
      client.sessions[0]!.startTurn = async () => {
        turns += 1;
        const turnId = `quota-turn-${turns}`;
        setTimeout(() => {
          client.sessions[0]!.pushEvent({ type: "turn_started", provider: "codex", turnId });
          client.sessions[0]!.pushEvent({
            type: "turn_failed",
            provider: "codex",
            turnId,
            code: turns === 1 ? code : "quota_exhausted",
            error: turns === 1 ? error : "Quota exhausted",
          });
        }, 0);
        return { turnId };
      };

      const reviews = new BlockedTaskReviewService({
        agentManager: manager,
        agentStorage: storage,
        logger,
        enabled: () => true,
        now: () => now,
      });
      await reviews.tick();
      expect(turns).toBe(0);
      expect((await storage.get(agent.id))?.blockedReviewCount).toBeUndefined();
      expect((await storage.get(agent.id))?.lastBlockedReviewAt).toBeUndefined();

      // A capacity refusal leaves the thread idle and the next review slot available.
      remainingPct = 100;
      await manager.mutateChecklist(agent.id, {
        operation: "update",
        id: "blocked",
        wakeCondition: null,
      });
      await manager.flush();
      const refreshed = storage.getLoadedRecord(agent.id)!;
      now = Math.max(
        now,
        Math.max(
          Date.parse(refreshed.createdAt),
          Date.parse(refreshed.lastActivityAt ?? refreshed.createdAt),
        ) + 300_001,
      );
      expect(blockedReviewDue(refreshed, now)).toBe(true);
      await reviews.tick();
      expect((await storage.get(agent.id))?.blockedReviewCount).toBe(1);
      expect(turns).toBe(1);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
      if (delay > 60_000) {
        now += 60_000;
        await reviews.tick();
        expect(turns).toBe(1);
      }
      now += 60_000;
      await reviews.tick();
      expect(turns).toBe(2);
      expect((await storage.get(agent.id))?.blockedReviewCount).toBe(2);
      reviews.stop();
    } finally {
      queue.close();
      if (agentId) await manager.closeAgent(agentId);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("periodic review yields to a goal pause received during durable preparation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "blocked-review-manager-"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const storage = new (class extends AgentStorage {
    override async claimBlockedReview(id: string, at: number): Promise<boolean> {
      entered.resolve();
      await release.promise;
      return super.claimBlockedReview(id, at);
    }
  })(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  let now = Date.now();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    now: () => now,
  });
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    let goal: AgentGoal = {
      threadId: "retained",
      objective: "Finish accepted work",
      status: "blocked",
      tokenBudget: 1000,
      tokensUsed: 400,
      timeUsedSeconds: 5,
      createdAt: 1,
      updatedAt: 2,
    };
    const goals = new CodexGoals({
      request: async (method) => {
        if (method === "thread/goal/set") goal = { ...goal, status: "paused", updatedAt: 3 };
        return { goal };
      },
      onChange() {},
    });
    goals.bind("retained");
    Object.defineProperty(client.sessions[0], "goals", { value: goals });
    await manager.mutateChecklist(agent.id, {
      operation: "create",
      id: "blocked",
      text: "Check prerequisite",
    });
    await manager.mutateChecklist(agent.id, {
      operation: "update",
      id: "blocked",
      status: "blocked",
      description: "Waiting for the accepted dependency",
    });
    await manager.flush();
    const reviewRecord = storage.getLoadedRecord(agent.id)!;
    now =
      Math.max(
        Date.parse(reviewRecord.createdAt),
        Date.parse(reviewRecord.lastActivityAt ?? reviewRecord.createdAt),
      ) + 300_001;
    expect(storage.getLoadedRecord(agent.id)).toMatchObject({
      tasks: [{ status: "blocked" }],
      persistence: { sessionId: client.sessions[0]!.id },
    });
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "idle",
      activeTurnId: null,
    });
    expect(blockedReviewDue(storage.getLoadedRecord(agent.id)!, now)).toBe(true);
    const review = manager.startBlockedTaskReview(agent.id, () => true);
    await entered.promise;
    const pause = manager.setAgentGoal(agent.id, { status: "paused" });
    release.resolve();
    const reviewed = await review;
    await pause;
    expect(reviewed).toBeNull();
    expect(goals.state).toMatchObject({ status: "ready", goal: { status: "paused" } });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    release.resolve();
    queue.close();
    if (agentId) await manager.closeAgent(agentId);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { archive: false, goalStatus: null },
  { archive: true, goalStatus: null },
  { archive: false, goalStatus: "blocked" },
  { archive: true, goalStatus: "blocked" },
  { archive: false, goalStatus: "paused" },
] as const)(
  "periodic review retains the session across reload, archive=$archive, goal=$goalStatus",
  async ({ archive, goalStatus }) => {
    const workdir = mkdtempSync(join(tmpdir(), "blocked-review-reload-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const handles: AgentPersistenceHandle[] = [];
    let turns = 0;
    const client = new (class extends TestAgentClient {
      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        handles.push(handle);
        entered.resolve();
        await release.promise;
        const session = new (class extends TestAgentSession {
          override async startTurn(): Promise<{ turnId: string }> {
            turns += 1;
            return super.startTurn();
          }
        })({ provider: "codex", cwd: config?.cwd ?? workdir });
        Object.defineProperty(session, "id", { value: handle.sessionId });
        if (goalStatus) {
          const goal: AgentGoal = {
            threadId: handle.sessionId,
            objective: "Finish accepted work",
            status: goalStatus,
            tokenBudget: 1000,
            tokensUsed: 400,
            timeUsedSeconds: 5,
            createdAt: 1,
            updatedAt: 2,
          };
          const goals = new CodexGoals({ request: async () => ({ goal }), onChange() {} });
          goals.bind(handle.sessionId);
          Object.defineProperty(session, "goals", { value: goals });
        }
        return session;
      }
    })();
    let now = Date.now();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      now: () => now,
    });
    const queue = new MessageQueueService(
      new MessageQueueStore(workdir),
      new QueueAttachmentStore(workdir),
    );
    manager.setMessageQueueControl(queue);
    const reviews = new BlockedTaskReviewService({
      agentManager: manager,
      agentStorage: storage,
      logger,
      enabled: () => true,
      now: () => now,
    });
    let agentId: string | undefined;
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      if (!goalStatus) {
        await manager.mutateChecklist(agent.id, {
          operation: "create",
          id: "blocked",
          text: "Check prerequisite",
        });
        await manager.mutateChecklist(agent.id, {
          operation: "update",
          id: "blocked",
          status: "blocked",
        });
      }
      await manager.closeAgent(agent.id);
      await manager.flush();
      if (goalStatus) await storage.updateBlockedGoalReview(agent.id, true);
      const retained = await storage.get(agent.id);
      const reviewRecord = storage.getLoadedRecord(agent.id)!;
      now =
        Math.max(
          Date.parse(reviewRecord.createdAt),
          Date.parse(reviewRecord.lastActivityAt ?? reviewRecord.createdAt),
        ) + 300_001;
      const review = reviews.tick();
      await entered.promise;
      const archived = archive
        ? manager.archiveSnapshot(agent.id, new Date().toISOString())
        : Promise.resolve();
      release.resolve();
      await archived;
      await review;
      expect(handles).toEqual([retained!.persistence]);
      expect(client.createdConfigs).toHaveLength(1);
      expect(turns).toBe(archive || goalStatus === "paused" ? 0 : 1);
      expect((await storage.get(agent.id))?.persistence).toEqual(retained!.persistence);
      expect(Boolean((await storage.get(agent.id))?.archivedAt)).toBe(archive);
    } finally {
      release.resolve();
      reviews.stop();
      queue.close();
      if (agentId) await manager.closeAgent(agentId);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("uncapped frozen profiles admit more than eight managed fake workers and still enforce quota", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "uncapped-worker-test-"));
  const sessions: SteeringTestSession[] = [];
  class Client extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const s = new SteeringTestSession(config);
      sessions.push(s);
      return s;
    }
  }
  const manager = new AgentManager({ clients: { codex: new Client() }, logger });
  const drains: Promise<void>[] = [];
  try {
    const root = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        profileLaunch: {
          profile: {
            id: "team",
            name: "Team",
            provider: "codex",
            uncappedWorkers: true,
            maxWorkers: 1,
          },
          worker: { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    for (let i = 0; i < 9; i++) {
      const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      });
      const stream = manager.streamAgent(child.id, "synthetic work");
      drains.push(
        (async () => {
          for await (const _event of stream) {
          }
        })(),
      );
      await vi.waitFor(() => expect(sessions[i + 1].startCount).toBe(1));
    }
    expect(manager.listRunningWorkerCounts()).toEqual({ codex: 9 });
    sessions[0].pushEvent({
      type: "turn_failed",
      provider: "codex",
      code: "quota_exhausted",
      error: "Quota exhausted",
    });
    await vi.waitFor(() =>
      expect(manager.getAgent(root.id)?.config.quotaPausedAt).not.toBeUndefined(),
    );
    await Promise.all(drains);
    await expect(
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: root.id },
      }),
    ).rejects.toThrow("paused");
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

posixTest.each([
  ["goal", "ready"],
  ["goal", "cancelled"],
  ["ordinary", "ready"],
  ["ordinary", "cancelled"],
] as const)(
  "durably captures a running %s before force and reopens after a replacement %s release",
  async (kind, outcome) => {
    const workdir = mkdtempSync(join(tmpdir(), "restart-continuation-reopen-"));
    const storagePath = join(workdir, "agents");
    const queuePath = join(workdir, "queue");
    let goal: AgentGoal = {
      threadId: "retained-thread",
      objective: "Finish the task",
      status: "active",
      tokenBudget: 500,
      tokensUsed: 123,
      timeUsedSeconds: 42,
      createdAt: 1,
      updatedAt: 1,
    };
    const goalChanges: string[] = [];
    const resumedHandles: AgentPersistenceHandle[] = [];
    let continuedTurns = 0;
    const first = new ControlledInterruptSession(
      { provider: "codex", cwd: workdir },
      "original",
      async () => {},
    );
    function goalsForSession() {
      const goals = new CodexGoals({
        request: async (method, input) => {
          if (method === "thread/goal/set") {
            const status = Reflect.get(input, "status");
            if (status !== "active" && status !== "paused" && status !== "blocked")
              throw new Error("Unexpected status");
            goalChanges.push(status);
            goal = { ...goal, status, updatedAt: goal.updatedAt + 1 };
          }
          return { goal };
        },
        onChange() {},
      });
      goals.bind("retained-thread");
      return goals;
    }
    if (kind === "goal") Object.defineProperty(first, "goals", { value: goalsForSession() });
    const client = new (class extends TestAgentClient {
      override async createSession() {
        return first;
      }
      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ) {
        resumedHandles.push(handle);
        const session = new (class extends TestAgentSession {
          override async startTurn() {
            continuedTurns += 1;
            return super.startTurn();
          }
        })({ provider: "codex", cwd: config?.cwd ?? workdir });
        if (kind === "goal") Object.defineProperty(session, "goals", { value: goalsForSession() });
        return session;
      }
    })();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(storagePath, logger),
      logger,
    });
    const queue = new MessageQueueService(
      new MessageQueueStore(queuePath),
      new QueueAttachmentStore(queuePath),
    );
    manager.setMessageQueueControl(queue);
    let reopened: AgentManager | undefined;
    let nextQueue: MessageQueueService | undefined;
    let agentId: string | undefined;
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      const run = drainAsyncGenerator(manager.streamAgent(agent.id, "original work"));
      await manager.waitForAgentRunStart(agent.id);
      const request = randomUUID();
      expect(manager.supportsRestartContinuation()).toBe(true);
      await manager.captureRestartContinuation(request);
      await manager.captureRestartContinuation(request);
      expect(manager.hasInFlightRun(agent.id)).toBe(true);
      expect(first.interruptCalled).toBe(false);
      if (kind === "goal") {
        expect(goalChanges).toEqual(["blocked"]);
        expect(manager.getAgent(agent.id)?.queueGoalHold?.restartRequestId).toBe(request);
      } else {
        expect((await queue.read(agent.id)).items).toMatchObject([
          { id: `restart-${request}-${agent.id}` },
        ]);
      }
      first.pushEvent({ type: "turn_completed", provider: "codex", turnId: "original" });
      await run;
      await manager.closeAgent(agent.id);
      await manager.flush();
      queue.close();
      const nextStorage = new AgentStorage(storagePath, logger);
      reopened = new AgentManager({ clients: { codex: client }, registry: nextStorage, logger });
      const attachments = new QueueAttachmentStore(queuePath);
      nextQueue = new MessageQueueService(new MessageQueueStore(queuePath), attachments);
      reopened.setMessageQueueControl(nextQueue);
      await nextQueue.startDelivery(
        createAgentQueueDelivery({
          attachments,
          agentManager: reopened,
          agentStorage: nextStorage,
          logger,
        }),
      );
      expect(continuedTurns).toBe(0);
      if (kind === "goal") expect(goal.status).toBe("blocked");
      // A coordinator retrying capture after a daemon lifetime change must not be refused.
      await reopened.captureRestartContinuation(request);
      expect(reopened.isRestartDraining()).toBe(true);
      expect(continuedTurns).toBe(0);
      // The replacement never owned this cause; either outcome must still let tasks continue.
      expect(await reopened.releaseRestartContinuation(request, outcome)).toBe(true);
      if (kind === "goal") await expect.poll(() => goal.status).toBe("active");
      else await expect.poll(() => continuedTurns).toBe(1);
      expect(resumedHandles).toHaveLength(1);
      expect(resumedHandles[0].sessionId).toBe(first.id);
      expect(await reopened.releaseRestartContinuation(request, "ready")).toBe(true);
      if (kind === "goal") {
        expect(goalChanges).toEqual(["blocked", "active"]);
        expect(goal).toMatchObject({ tokenBudget: 500, tokensUsed: 123, timeUsedSeconds: 42 });
        expect(continuedTurns).toBe(0);
      } else {
        await expect.poll(async () => (await nextQueue!.acceptedHistory(agent.id)).length).toBe(1);
        expect(continuedTurns).toBe(1);
      }
    } finally {
      queue.close();
      nextQueue?.close();
      if (agentId) {
        await manager.closeAgent(agentId);
        await reopened?.closeAgent(agentId);
      }
      await manager.flush();
      await reopened?.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each([
  ["drops", false, 0],
  ["keeps a steered agent's", true, 1],
] as const)("same-lifetime cancellation %s continuation nudge", async (_case, steer, remaining) => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-cancel-nudge",
    agentId: randomUUID(),
    turnId: "working",
    interrupt: async () => {},
  });
  const path = mkdtempSync(join(tmpdir(), "restart-cancel-nudge-"));
  const queue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  fixture.manager.setMessageQueueControl(queue);
  try {
    await fixture.startForegroundRun();
    const request = randomUUID();
    await fixture.manager.captureRestartContinuation(request);
    if (steer) {
      expect(fixture.manager.beginRestartDrain(request)).toBe(true);
      await expect.poll(() => fixture.manager.getRestartImpact().pendingStarts).toBe(0);
    }
    expect((await queue.read(fixture.agentId)).items).toHaveLength(1);
    expect(await fixture.manager.releaseRestartContinuation(request, "cancelled")).toBe(true);
    expect((await queue.read(fixture.agentId)).items).toHaveLength(remaining);
    expect(fixture.session.interruptCalled).toBe(false);
  } finally {
    queue.close();
    await fixture.cleanup();
    rmSync(path, { recursive: true, force: true });
  }
});

test.each(["finish", "stop", "stop-write-failure"] as const)(
  "retains exact restart cause through %s without waiting for a turn",
  async (mode) => {
    const fixture = await createControlledInterruptFixture({
      name: "restart-no-goal",
      agentId: randomUUID(),
      turnId: "working",
      interrupt: async (session) => {
        session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "working" });
      },
    });
    const path = mkdtempSync(join(tmpdir(), "restart-core-queue-"));
    const queue = new MessageQueueService(
      new MessageQueueStore(path),
      new QueueAttachmentStore(path),
    );
    fixture.manager.setMessageQueueControl(queue);
    try {
      await fixture.startForegroundRun();
      const request = randomUUID();
      await fixture.manager.captureRestartContinuation(request);
      expect(fixture.manager.hasInFlightRun(fixture.agentId)).toBe(true);
      expect(fixture.manager.beginRestartDrain(request)).toBe(true);
      // Drain preparation persists queue state; Windows CI can exceed the default poll budget.
      await expect
        .poll(() => fixture.manager.getRestartImpact().pendingStarts, { timeout: 10_000 })
        .toBe(0);
      expect((await queue.read(fixture.agentId)).items).toHaveLength(1);
      expect(fixture.session.interruptCalled).toBe(false);
      if (mode === "finish") {
        // The synchronous compatibility method must not acknowledge an unflushed release.
        expect(fixture.manager.cancelRestartDrain(request)).toBe(false);
        await expect.poll(() => fixture.manager.isRestartDraining()).toBe(false);
        expect(fixture.manager.cancelRestartDrain(request)).toBe(true);
        expect(await queue.restartContinuationHeld(fixture.agentId)).toBe(false);
        expect(fixture.manager.beginRestartDrain(request)).toBe(false);
      } else {
        if (mode === "stop-write-failure") {
          queue.abandonRestartContinuation = async () => {
            throw new Error("retention failed");
          };
          await expect(
            fixture.manager.cancelAgentRun(fixture.agentId, { reason: "manual" }),
          ).rejects.toThrow("retention failed");
        } else {
          await fixture.manager.cancelAgentRun(fixture.agentId, { reason: "manual" });
          expect((await queue.read(fixture.agentId)).items).toEqual([]);
          expect(await fixture.manager.releaseRestartContinuation(request, "cancelled")).toBe(true);
          await fixture.manager.captureRestartContinuation(request);
          expect((await queue.read(fixture.agentId)).items).toEqual([]);
        }
        expect(fixture.session.interruptCalled).toBe(true);
      }
    } finally {
      queue.close();
      await fixture.cleanup();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test("does not advertise restart continuation without all durable queue controls", async () => {
  const manager = new AgentManager({ clients: {}, logger });
  expect(manager.supportsRestartContinuation()).toBe(false);
  await expect(manager.captureRestartContinuation("request")).rejects.toThrow("unavailable");
  expect(manager.isRestartDraining()).toBe(false);
});

test("clears a failed capture barrier and retries it without replaying interruption", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "restart-write-failure",
    agentId: randomUUID(),
    turnId: "working",
    interrupt: async () => {},
  });
  const path = mkdtempSync(join(tmpdir(), "restart-failed-capture-"));
  const queuePath = join(path, "not-a-directory");
  writeFileSync(queuePath, "blocked");
  const queue = new MessageQueueService(
    new MessageQueueStore(queuePath),
    new QueueAttachmentStore(queuePath),
  );
  fixture.manager.setMessageQueueControl(queue);
  try {
    await fixture.startForegroundRun();
    const request = randomUUID();
    await expect(fixture.manager.captureRestartContinuation(request)).rejects.toThrow();
    // A transient store failure must not keep admission closed or poison the cause.
    expect(fixture.manager.isRestartDraining()).toBe(false);
    expect(fixture.manager.getRestartImpact()).toMatchObject({
      pendingStarts: 0,
      restartDrainId: null,
    });
    rmSync(queuePath);
    await fixture.manager.captureRestartContinuation(request);
    expect(fixture.manager.isRestartDraining()).toBe(true);
    expect(await queue.restartContinuationHeld(fixture.agentId)).toBe(true);
    expect((await queue.read(fixture.agentId)).items).toHaveLength(1);
    expect(fixture.manager.beginRestartDrain("other")).toBe(false);
    expect(fixture.session.interruptCalled).toBe(false);
    expect(await fixture.manager.releaseRestartContinuation(request, "cancelled")).toBe(true);
    expect(fixture.manager.isRestartDraining()).toBe(false);
  } finally {
    queue.close();
    await fixture.cleanup();
    rmSync(path, { recursive: true, force: true });
  }
});

test("cancelling an unfinished capture frees messages without waiting for it", async () => {
  const path = mkdtempSync(join(tmpdir(), "restart-abandoned-capture-"));
  const fixture = await createControlledInterruptFixture({
    name: "restart-abandoned-capture",
    agentId: randomUUID(),
    turnId: "working",
    interrupt: async () => {},
  });
  const queue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  fixture.manager.setMessageQueueControl(queue);
  const saving = deferred<void>();
  const saved = deferred<void>();
  const hold = queue.captureRestartContinuation.bind(queue);
  vi.spyOn(queue, "captureRestartContinuation").mockImplementationOnce(async (...args) => {
    await hold(...args);
    saving.resolve();
    await saved.promise;
  });
  try {
    await fixture.startForegroundRun();
    const request = randomUUID();
    const capture = fixture.manager.captureRestartContinuation(request);
    const refused = expect(capture).rejects.toThrow("cancelled");
    await saving.promise;
    const release = fixture.manager.releaseRestartContinuation(request, "cancelled");
    // A coordinator retry may not start the capture again behind its cancellation.
    saved.resolve();
    await refused;
    await expect(fixture.manager.captureRestartContinuation(request)).rejects.toThrow("cancelled");
    expect(await release).toBe(true);
    expect(fixture.manager.isRestartDraining()).toBe(false);
    // The thread that was already saved is free again, and was told nothing.
    expect(await queue.restartContinuationHeld(fixture.agentId)).toBe(false);
    expect((await queue.read(fixture.agentId)).items).toEqual([]);

    // A capture still waiting to look anything up ends at once.
    vi.spyOn(queue, "restartContinuationReleased").mockReturnValueOnce(new Promise(() => {}));
    const next = randomUUID();
    const stuck = expect(fixture.manager.captureRestartContinuation(next)).rejects.toThrow(
      "cancelled",
    );
    expect(await fixture.manager.releaseRestartContinuation(next, "cancelled")).toBe(true);
    await stuck;
    expect(fixture.manager.isRestartDraining()).toBe(false);
  } finally {
    queue.close();
    await fixture.cleanup();
    rmSync(path, { recursive: true, force: true });
  }
});

test("lets a replacement cancel an unknown cause without claiming its intent", async () => {
  const path = mkdtempSync(join(tmpdir(), "restart-unknown-cause-"));
  const manager = new AgentManager({ clients: {}, logger });
  const store = new MessageQueueStore(path);
  const queue = new MessageQueueService(store, new QueueAttachmentStore(path));
  manager.setMessageQueueControl(queue);
  try {
    expect(await store.listAgentIds()).toEqual([]);
    expect(await manager.releaseRestartContinuation("unknown", "cancelled")).toBe(true);
    expect(await manager.releaseRestartContinuation("unknown", "cancelled")).toBe(true);
    expect(manager.cancelRestartDrain("unknown")).toBe(true);
    expect(await manager.releaseRestartContinuation("unknown", "ready")).toBe(true);
    // A late capture of the cancelled cause cannot reclose admission.
    await expect(manager.captureRestartContinuation("unknown")).rejects.toThrow("cancelled");
    expect(manager.isRestartDraining()).toBe(false);
    expect(await store.listAgentIds()).toEqual([]);
  } finally {
    queue.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("cancels a zero-agent locally captured cause idempotently while another lifetime releases only durable state", async () => {
  const path = mkdtempSync(join(tmpdir(), "restart-empty-capture-"));
  const manager = new AgentManager({ clients: {}, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  const replacement = new AgentManager({ clients: {}, logger });
  const nextQueue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  manager.setMessageQueueControl(queue);
  replacement.setMessageQueueControl(nextQueue);
  try {
    await manager.captureRestartContinuation("empty");
    expect(manager.beginRestartDrain("empty")).toBe(true);
    // Durable release from another lifetime never clears this lifetime's barrier.
    expect(await replacement.releaseRestartContinuation("empty", "cancelled")).toBe(true);
    expect(manager.isRestartDraining()).toBe(true);
    expect(await manager.releaseRestartContinuation("empty", "cancelled")).toBe(true);
    expect(await manager.releaseRestartContinuation("empty", "cancelled")).toBe(true);
    expect(manager.isRestartDraining()).toBe(false);
    expect(manager.beginRestartDrain("empty")).toBe(false);
    expect(await replacement.releaseRestartContinuation("empty", "cancelled")).toBe(true);
  } finally {
    queue.close();
    nextQueue.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("legacy zero-agent beginRestartDrain retains cancellation ownership after durable release", async () => {
  const path = mkdtempSync(join(tmpdir(), "restart-empty-drain-"));
  const manager = new AgentManager({ clients: {}, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(path),
    new QueueAttachmentStore(path),
  );
  manager.setMessageQueueControl(queue);
  try {
    expect(manager.beginRestartDrain("drain")).toBe(false);
    expect(manager.isRestartDraining()).toBe(true);
    expect(manager.getRestartImpact().pendingStarts).toBe(1);
    await expect.poll(() => manager.beginRestartDrain("drain")).toBe(true);
    expect(manager.cancelRestartDrain("drain")).toBe(false);
    await expect.poll(() => manager.isRestartDraining()).toBe(false);
    expect(await manager.releaseRestartContinuation("drain", "cancelled")).toBe(true);
    expect(manager.cancelRestartDrain("drain")).toBe(true);
    expect(manager.beginRestartDrain("drain")).toBe(false);
  } finally {
    queue.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test.each(["ready", "cancelled"] as const)(
  "refuses recapture of a persisted %s cause after reopening without a local drain barrier",
  async (outcome) => {
    const path = mkdtempSync(join(tmpdir(), "restart-released-capture-"));
    const original = new MessageQueueService(
      new MessageQueueStore(path),
      new QueueAttachmentStore(path),
    );
    const manager = new AgentManager({ clients: {}, logger });
    const reopened = new MessageQueueService(
      new MessageQueueStore(path),
      new QueueAttachmentStore(path),
    );
    manager.setMessageQueueControl(reopened);
    try {
      await original.captureRestartContinuation("agent", "released");
      await original.queueRestartContinuation("agent", "released");
      expect(await original.releaseRestartContinuation("released", outcome)).toBe(true);
      original.close();
      const before = readdirSync(path).map((name) => ({
        name,
        bytes: readFileSync(join(path, name), "utf8"),
      }));
      await expect(manager.captureRestartContinuation("released")).rejects.toThrow(
        "already released",
      );
      expect(manager.isRestartDraining()).toBe(false);
      expect(manager.getRestartImpact().restartDrainId).toBeNull();
      await expect(manager.captureRestartContinuation("released")).rejects.toThrow(
        "already released",
      );
      expect(manager.beginRestartDrain("released")).toBe(false);
      expect(await manager.releaseRestartContinuation("released", "cancelled")).toBe(true);
      expect(
        readdirSync(path).map((name) => ({ name, bytes: readFileSync(join(path, name), "utf8") })),
      ).toEqual(before);
    } finally {
      original.close();
      reopened.close();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test.each(["ready", "cancelled"] as const)(
  "legacy drain-first reopening refuses a persisted %s cause before acknowledgment",
  async (outcome) => {
    const path = mkdtempSync(join(tmpdir(), "restart-legacy-released-"));
    const original = new MessageQueueService(
      new MessageQueueStore(path),
      new QueueAttachmentStore(path),
    );
    const reopened = new MessageQueueService(
      new MessageQueueStore(path),
      new QueueAttachmentStore(path),
    );
    const manager = new AgentManager({ clients: {}, logger });
    manager.setMessageQueueControl(reopened);
    try {
      await original.captureRestartContinuation("agent", "released");
      await original.queueRestartContinuation("agent", "released");
      expect(await original.releaseRestartContinuation("released", outcome)).toBe(true);
      original.close();
      const before = readdirSync(path).map((name) => ({
        name,
        bytes: readFileSync(join(path, name), "utf8"),
      }));
      expect(manager.beginRestartDrain("released")).toBe(false);
      expect(manager.isRestartDraining()).toBe(true);
      expect(manager.getRestartImpact().pendingStarts).toBe(1);
      expect(manager.prepareIdleRestart()).toBe(false);
      await expect(manager.captureRestartContinuation("released")).rejects.toThrow(
        "already released",
      );
      expect(manager.isRestartDraining()).toBe(false);
      expect(manager.getRestartImpact().pendingStarts).toBe(0);
      expect(manager.beginRestartDrain("released")).toBe(false);
      expect(manager.cancelRestartDrain("released")).toBe(true);
      expect(await manager.releaseRestartContinuation("released", "cancelled")).toBe(true);
      expect(
        readdirSync(path).map((name) => ({ name, bytes: readFileSync(join(path, name), "utf8") })),
      ).toEqual(before);
    } finally {
      original.close();
      reopened.close();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test("an answer saved before a failed delivery is delivered once when its thread reloads", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-delivery-"));
  const storagePath = join(workdir, "agents");
  const queuePath = join(workdir, "queue");
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(storagePath, logger),
    logger,
    // One retry, so the test sees both a retry that fails and the retries ending.
    answerDeliveryRetryDelaysMs: [20],
  });
  const queue = new MessageQueueService(
    new MessageQueueStore(queuePath),
    new QueueAttachmentStore(queuePath),
  );
  manager.setMessageQueueControl(queue);
  let reopened: AgentManager | undefined;
  let nextQueue: MessageQueueService | undefined;
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const questionId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: questionId,
      question: "Ship the beta tonight?",
      why: "Release notes wait for this decision.",
      recommendedDefault: "Ship tomorrow",
    });
    let queueAttempts = 0;
    queue.queueQuestionAnswer = async () => {
      queueAttempts += 1;
      throw new Error("daemon stopped before enqueue");
    };
    // The thread is not loaded: the answer is saved and acknowledged without loading it.
    await manager.closeAgent(agent.id);
    await manager.flush();
    const acknowledged: unknown[] = [];
    await expect(
      manager.answerQuestion(
        agent.id,
        { questionId, answer: "Ship tomorrow", answeredBy: "mobile:owner-app" },
        { onSaved: (questions) => acknowledged.push(questions[0]) },
      ),
    ).rejects.toThrow("daemon stopped before enqueue");
    expect(acknowledged).toMatchObject([{ id: questionId, status: "answered" }]);
    expect(manager.getAgent(agent.id)).toBeNull();
    const saved = (await manager.readQuestions(agent.id))[0];
    expect(saved).toMatchObject({ status: "answered", answeredBy: "mobile:owner-app" });
    expect(saved?.answerDeliveredAt).toBeUndefined();
    expect((await queue.read(agent.id)).items).toEqual([]);
    // Queueing is tried again while the daemon stays up, a bounded number of times.
    await expect.poll(() => queueAttempts).toBe(2);
    await manager.flush();
    queue.close();

    const nextStorage = new AgentStorage(storagePath, logger);
    reopened = new AgentManager({ clients: { codex: client }, registry: nextStorage, logger });
    const attachments = new QueueAttachmentStore(queuePath);
    nextQueue = new MessageQueueService(new MessageQueueStore(queuePath), attachments);
    reopened.setMessageQueueControl(nextQueue);
    // A daemon start queues the saved answer while its thread is still not loaded.
    await reopened.deliverSavedAnswers();
    expect((await nextQueue.read(agent.id)).items.map((item) => item.id)).toEqual([
      `question-answer-${questionId}`,
    ]);
    // Loading the thread repeats the recovery; the stable ID keeps one queued message.
    await reopened.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "question-delivery" },
      { cwd: workdir },
      agent.id,
    );
    await expect
      .poll(async () => (await nextQueue!.read(agent.id)).items.map((item) => item.id), {
        timeout: 10_000,
      })
      .toEqual([`question-answer-${questionId}`]);
    // Queued is not delivered: the record waits for the thread to receive the answer.
    expect((await reopened.readQuestions(agent.id))[0]?.answerDeliveredAt).toBeUndefined();
    expect(reopened.getAgent(agent.id)?.journal ?? []).toEqual([]);
    await nextQueue.startDelivery(
      createAgentQueueDelivery({
        attachments,
        agentManager: reopened,
        agentStorage: nextStorage,
        logger,
      }),
    );
    // Journaling follows the delivery timestamp, so wait for the entry itself.
    await expect
      .poll(() => reopened!.getAgent(agent.id)?.journal?.map((entry) => entry.text), {
        timeout: 10_000,
      })
      .toEqual(['Owner answered "Ship the beta tonight?": Ship tomorrow']);
    expect((await reopened.readQuestions(agent.id))[0]?.answerDeliveredAt).toBeDefined();
    expect((await nextQueue.read(agent.id)).items).toEqual([]);
    // A retried answer after delivery neither enqueues nor journals again.
    await reopened.answerQuestion(agent.id, {
      questionId,
      answer: "Ship tomorrow",
      answeredBy: "mobile:owner-app",
    });
    expect((await nextQueue.read(agent.id)).items).toEqual([]);
    expect(await nextQueue.acceptedHistory(agent.id)).toHaveLength(1);
    expect(reopened.getAgent(agent.id)?.journal).toHaveLength(1);
  } finally {
    queue.close();
    nextQueue?.close();
    if (agentId) await reopened?.closeAgent(agentId);
    await manager.flush();
    await reopened?.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a postponed question reaches clients without loading its thread and survives a restart", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-postpone-"));
  const storagePath = join(workdir, "agents");
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: new AgentStorage(storagePath, logger),
    logger,
  });
  const announced = vi.fn();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const questionId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: questionId,
      question: "Which signing key should releases use?",
      why: "The release waits for a key.",
      recommendedDefault: "The current one",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    manager.setQuestionAskedCallback(announced);
    const seen: (string | undefined)[] = [];
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state") seen.push(event.agent.questions?.[0]?.postponedAt);
      },
      { agentId: agent.id, replayState: false },
    );
    const { postponedAt } = await manager.setQuestionPostponed(agent.id, {
      questionId,
      postponed: true,
    });
    expect(postponedAt).toEqual(expect.any(String));
    expect(seen).toEqual([postponedAt]);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(announced).not.toHaveBeenCalled();

    const reopened = new AgentStorage(storagePath, logger);
    const record = await reopened.get(agent.id);
    expect(record?.questions?.[0]).toMatchObject({ status: "open", postponedAt });
    // An ordinary save made from a copy read before the postponement does not undo it.
    await reopened.upsert({
      ...record!,
      questions: [{ ...record!.questions![0]!, postponedAt: undefined }],
    });
    expect((await reopened.get(agent.id))?.questions?.[0]?.postponedAt).toBe(postponedAt);
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a daemon start does not wake a thread for a lead launch request that expired", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-expiry-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const queuePath = join(workdir, "queue");
  const queue = new MessageQueueService(
    new MessageQueueStore(queuePath),
    new QueueAttachmentStore(queuePath),
  );
  manager.setMessageQueueControl(queue);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const questionId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: questionId,
      question: "Start the lead on the stronger model?",
      why: "The launch waits for this choice.",
      recommendedDefault: "Start it",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    // The daemon closed the request itself; its notice waits for the thread's next load.
    await storage.answerQuestion(agent.id, {
      questionId,
      answer: "Expired",
      answeredBy: "daemon:lead-launch-expiry",
    });
    await manager.deliverSavedAnswers();
    expect((await queue.read(agent.id)).items).toEqual([]);
  } finally {
    queue.close();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** Keeps every prompt the provider was given, also across a restart. */
class PromptRecordingAgentClient extends TestAgentClient {
  readonly sessions: TestAgentSession[] = [];
  readonly prompts: string[] = [];
  whileOpening: (() => Promise<unknown>) | undefined;

  private open(config: AgentSessionConfig): AgentSession {
    const { prompts } = this;
    const session = new (class extends TestAgentSession {
      override async startTurn(prompt?: AgentPromptInput): Promise<{ turnId: string }> {
        prompts.push(String(prompt));
        return super.startTurn();
      }
    })(config);
    this.sessions.push(session);
    return session;
  }

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return this.open(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    await this.whileOpening?.();
    return this.open({ provider: this.provider, cwd: config?.cwd ?? process.cwd() });
  }
}

/** One daemon lifetime over a shared directory, half an hour after its questions were asked. */
function openDefaultTimes(workdir: string, client: PromptRecordingAgentClient) {
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const queuePath = join(workdir, "queue");
  const queue = new MessageQueueService(
    new MessageQueueStore(queuePath),
    new QueueAttachmentStore(queuePath),
  );
  manager.setMessageQueueControl(queue);
  const times = new QuestionDefaultTimes({
    agentManager: manager,
    agentStorage: storage,
    logger,
    serverId: "local",
    captureFactoryAuthority: async () => ({ read: () => "paused" }),
    now: () => Date.now() + 30 * 60_000,
  });
  const askWithDefault = async (labels: Record<string, string> = {}) => {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.setLabels(agent.id, labels);
    const questionId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: questionId,
      question: "Ship the beta tonight?",
      why: "Release notes wait for this decision.",
      recommendedDefault: "Ship tomorrow",
      defaultAppliesAfter: new Date(Date.now() + 20 * 60_000).toISOString(),
    });
    await manager.flush();
    return { agentId: agent.id, questionId };
  };
  return {
    storage,
    manager,
    times,
    askWithDefault,
    question: async (agentId: string) => (await manager.readQuestions(agentId))[0],
    stop: async () => {
      queue.close();
      for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
      await manager.flush();
    },
  };
}

test("a passed default time wakes its thread once across a restart, never after an answer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-default-time-"));
  const client = new PromptRecordingAgentClient();
  const told = (questionId: string) =>
    client.prompts.filter((prompt) => prompt.includes(questionId)).length;
  const daemon = openDefaultTimes(workdir, client);
  let restarted: ReturnType<typeof openDefaultTimes> | undefined;
  try {
    const open = await daemon.askWithDefault();
    const answered = await daemon.askWithDefault();
    await daemon.manager.closeAgent(answered.agentId);
    // The answer arrives while the Host is already opening the closed thread to tell it.
    client.whileOpening = () =>
      daemon.storage.answerQuestion(answered.agentId, {
        questionId: answered.questionId,
        answer: "Ship tomorrow",
        answeredBy: "mobile:owner-app",
      });
    await daemon.times.tick();
    await expect.poll(() => told(open.questionId)).toBe(1);
    await expect.poll(() => daemon.manager.getAgent(open.agentId)?.lifecycle).toBe("idle");
    expect((await daemon.question(answered.agentId))?.status).toBe("answered");
    await daemon.times.tick();
    // The question stays with the owner: nothing answered it.
    expect(await daemon.question(open.agentId)).toMatchObject({
      status: "open",
      defaultNoticeDeliveredAt: expect.any(String),
    });
    expect(await daemon.question(open.agentId)).not.toHaveProperty("answer");
    await daemon.stop();

    client.whileOpening = undefined;
    restarted = openDefaultTimes(workdir, client);
    await restarted.times.tick();
    expect(restarted.manager.listAgents()).toEqual([]);
    expect(told(open.questionId)).toBe(1);
    expect(told(answered.questionId)).toBe(0);
  } finally {
    await daemon.stop();
    await restarted?.stop();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a passed default time does not start a thread that cannot run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-default-held-"));
  const client = new PromptRecordingAgentClient();
  const told = (questionId: string) =>
    client.prompts.filter((prompt) => prompt.includes(questionId)).length;
  const daemon = openDefaultTimes(workdir, client);
  let restarted: ReturnType<typeof openDefaultTimes> | undefined;
  try {
    const failed = await daemon.askWithDefault();
    const limited = await daemon.askWithDefault();
    const stopped = await daemon.askWithDefault();
    // Factory labels a runner with its role and not its project.
    const runner = await daemon.askWithDefault({ "factory.role": "worker" });
    const pausedRole = await daemon.askWithDefault({
      [PROJECT_FACTORY_ROLE_LABEL]: "factory:foreman",
    });
    client.sessions[0]!.pushEvent({
      type: "turn_failed",
      provider: "codex",
      error: "Provider stopped",
    });
    await expect.poll(() => daemon.manager.getAgent(failed.agentId)?.lifecycle).toBe("error");
    await daemon.manager.updateUsageLimitHold(limited.agentId, () => ({
      stoppedAt: new Date().toISOString(),
      attempts: 0,
    }));
    await daemon.manager.cancelAgentRun(stopped.agentId, { reason: "manual" });
    await daemon.times.tick();
    expect(client.prompts).toEqual([]);
    for (const { agentId } of [failed, limited, stopped, runner, pausedRole]) {
      // The owner still sees that the time passed.
      expect((await daemon.question(agentId))?.defaultPassedAt).toBeDefined();
      expect((await daemon.question(agentId))?.defaultNoticeDeliveredAt).toBeUndefined();
    }
    // The wake stays pending and goes out once the thread may run again.
    await daemon.manager.updateUsageLimitHold(limited.agentId, () => null);
    await daemon.times.tick();
    await expect.poll(() => told(limited.questionId)).toBe(1);
    await daemon.stop();

    // A restart does not undo a Stop. The thread's next turn does.
    restarted = openDefaultTimes(workdir, client);
    const { manager, storage, times } = restarted;
    await times.tick();
    expect(told(stopped.questionId)).toBe(0);
    await ensureAgentLoaded(stopped.agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    for await (const event of manager.streamAgent(stopped.agentId, "Carry on")) void event;
    await manager.flush();
    await times.tick();
    await expect.poll(() => told(stopped.questionId)).toBe(1);
  } finally {
    await daemon.stop();
    await restarted?.stop();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a busy thread waits for its turn and queue resume before receiving answers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "question-order-"));
  const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const queuePath = join(workdir, "queue");
  const attachments = new QueueAttachmentStore(queuePath);
  const queue = new MessageQueueService(new MessageQueueStore(queuePath), attachments);
  manager.setMessageQueueControl(queue);
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const ask = async (question: string) => {
      const id = randomUUID();
      await manager.mutateQuestions(agent.id, {
        operation: "ask",
        id,
        question,
        why: "Release notes wait for this decision.",
        recommendedDefault: "Ship tomorrow",
      });
      return { questionId: id, answer: "Ship tomorrow", answeredBy: "mobile:owner-app" };
    };
    const first = await ask("Ship the beta tonight?");
    const second = await ask("Ship the stable tonight?");
    const run = drainAsyncGenerator(manager.streamAgent(agent.id, "long work"));
    await manager.waitForAgentRunStart(agent.id);
    await queue.startDelivery(
      createAgentQueueDelivery({
        attachments,
        agentManager: manager,
        agentStorage: storage,
        logger,
      }),
    );
    await manager.answerQuestion(agent.id, first);
    await queue.pause(agent.id);
    await manager.answerQuestion(agent.id, second);
    await manager.answerQuestion(agent.id, first);
    expect(session.steerCount).toBe(0);
    expect(session.interruptCount).toBe(0);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await run;
    const paused = await queue.read(agent.id);
    expect(paused.paused).toBe(true);
    expect(paused.items.map((item) => item.id)).toEqual([
      `question-answer-${first.questionId}`,
      `question-answer-${second.questionId}`,
    ]);
    const saved = await manager.readQuestions(agent.id);
    expect(saved.map((q) => q.answer)).toEqual([first.answer, second.answer]);
    expect(saved.every((q) => !q.answerDeliveredAt)).toBe(true);
    expect(manager.getAgent(agent.id)?.journal ?? []).toEqual([]);
    await queue.mutate(agent.id, {
      kind: "pause",
      operationId: "resume",
      paused: false,
      expectedRevision: paused.revision,
    });
    await expect
      .poll(async () => (await manager.readQuestions(agent.id))[0]?.answerDeliveredAt, {
        timeout: 10_000,
      })
      .toBeDefined();
    expect((await manager.readQuestions(agent.id))[1]?.answerDeliveredAt).toBeUndefined();
    expect(session.startCount).toBe(2);
    expect(session.steerCount).toBe(0);
    expect((await queue.read(agent.id)).items.map((item) => item.id)).toEqual([
      `question-answer-${second.questionId}`,
    ]);
    await queue.pause(agent.id);
  } finally {
    queue.close();
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

async function idleReleaseFixture() {
  const workdir = mkdtempSync(join(tmpdir(), "idle-release-manager-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.flush();
  const session = client.sessions[0]!;
  const close = vi.spyOn(session, "close");
  async function cleanup() {
    queue.close();
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
  return { manager, storage, queue, agent, session, close, cleanup };
}

test("releasing an idle agent with finished work preserves its activity and reopens on demand", async () => {
  const fixture = await idleReleaseFixture();
  const completed = {
    id: "build",
    kind: "command",
    status: "completed",
    title: "Build the project",
    startedAt: "2026-12-12T08:00:00.000Z",
    endedAt: "2026-12-12T08:01:00.000Z",
  };
  try {
    fixture.session.pushEvent({ type: "background_work", provider: "codex", items: [completed] });
    const current = () => fixture.manager.getAgent(fixture.agent.id);
    await expect.poll(() => current()?.backgroundWork).toEqual([completed]);
    const beforeRelease = current()!.updatedAt.toISOString();
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(true);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(current()).toBeNull();
    const closed = await fixture.storage.get(fixture.agent.id);
    expect(closed).toMatchObject({ updatedAt: beforeRelease, lastActivityAt: beforeRelease });
    const reopened = await ensureAgentLoaded(fixture.agent.id, {
      agentManager: fixture.manager,
      agentStorage: fixture.storage,
      logger,
    });
    expect(reopened).toMatchObject({ id: fixture.agent.id, lifecycle: "idle" });
  } finally {
    await fixture.cleanup();
  }
});

test("a prompt or queued delivery during an automatic release is refused instead of racing the close", async () => {
  const fixture = await idleReleaseFixture();
  try {
    // Restore the real close before wrapping it, so the hold delegates to the provider.
    fixture.close.mockRestore();
    const original = fixture.session.close.bind(fixture.session);
    let finishClose = () => {};
    const closing = new Promise<void>((resolve) => (finishClose = resolve));
    const close = vi.spyOn(fixture.session, "close").mockImplementation(async () => {
      await closing;
      await original();
    });
    const release = fixture.manager.releaseIdleSession(fixture.agent.id);
    await expect.poll(() => close.mock.calls.length).toBe(1);
    // The agent is reserved while its provider closes: neither admission path may start a turn.
    expect(() => fixture.manager.streamAgent(fixture.agent.id, "hello")).toThrow(
      "is closing its idle session",
    );
    const item = { id: "queued-1" } as Parameters<AgentManager["startQueuedMessage"]>[2];
    expect(fixture.manager.startQueuedMessage(fixture.agent.id, "queued", item)).toBeNull();
    finishClose();
    expect(await release).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fixture.manager.getAgent(fixture.agent.id)).toBeNull();
  } finally {
    await fixture.cleanup();
  }
});

test("a Stop that settles the release reservation after its deadline does not reopen admission", async () => {
  const fixture = await idleReleaseFixture();
  try {
    fixture.close.mockRestore();
    const original = fixture.session.close.bind(fixture.session);
    let finishClose = () => {};
    const closing = new Promise<void>((resolve) => (finishClose = resolve));
    const close = vi.spyOn(fixture.session, "close").mockImplementation(async () => {
      await closing;
      await original();
    });
    const release = fixture.manager.releaseIdleSession(fixture.agent.id);
    await expect.poll(() => close.mock.calls.length).toBe(1);
    // Stop cancels the reservation once its pending-run deadline passes; the close is still held.
    await fixture.manager.cancelAgentRun(fixture.agent.id).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(Reflect.get(fixture.manager, "runs").hasRun(fixture.agent.id)).toBe(false);
    expect(() => fixture.manager.streamAgent(fixture.agent.id, "hello")).toThrow(
      "is closing its idle session",
    );
    await expect(fixture.manager.replaceAgentRun(fixture.agent.id, "replace")).rejects.toThrow(
      "is closing its idle session",
    );
    const item = { id: "queued-1" } as Parameters<AgentManager["startQueuedMessage"]>[2];
    expect(fixture.manager.startQueuedMessage(fixture.agent.id, "queued", item)).toBeNull();
    await expect(fixture.manager.rewind(fixture.agent.id, "message-1", "files")).rejects.toThrow(
      "is closing its idle session",
    );
    finishClose();
    expect(await release).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(Reflect.get(fixture.manager, "automaticCloses").has(fixture.agent.id)).toBe(false);
  } finally {
    await fixture.cleanup();
  }
}, 15_000);

test("an automatic release refuses an agent that changed after it was observed idle", async () => {
  const fixture = await idleReleaseFixture();
  try {
    const current = fixture.manager.getAgent(fixture.agent.id)!;
    const stale = { updatedAt: current.updatedAt.getTime() - 1, session: current.session };
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id, stale)).toBe(false);
    const reopened = { updatedAt: current.updatedAt.getTime(), session: {} };
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id, reopened)).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
    const fresh = { updatedAt: current.updatedAt.getTime(), session: current.session };
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id, fresh)).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

test("a failed automatic close releases its reservation so the agent can run again", async () => {
  const fixture = await idleReleaseFixture();
  try {
    fixture.close.mockRejectedValueOnce(new Error("provider close failed"));
    await expect(fixture.manager.releaseIdleSession(fixture.agent.id)).rejects.toThrow(
      "provider close failed",
    );
    expect(Reflect.get(fixture.manager, "runs").hasRun(fixture.agent.id)).toBe(false);
  } finally {
    fixture.close.mockRestore();
    await fixture.cleanup();
  }
});

test.each(["paused queue", "active goal", "watched child", "pending permission"] as const)(
  "an idle agent with a %s keeps its provider session",
  async (condition) => {
    const fixture = await idleReleaseFixture();
    try {
      if (condition === "paused queue") await fixture.queue.pause(fixture.agent.id);
      if (condition === "active goal") {
        const goal: AgentGoal = {
          threadId: "retained",
          objective: "Keep working",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 2,
        };
        const goals = new CodexGoals({ request: async () => ({ goal }), onChange() {} });
        goals.bind("retained");
        Object.defineProperty(fixture.session, "goals", { value: goals });
        await fixture.manager.readAgentGoal(fixture.agent.id);
      }
      if (condition === "watched child")
        setupFinishNotification({
          agentManager: fixture.manager,
          agentStorage: fixture.storage,
          childAgentId: fixture.agent.id,
          callerAgentId: "caller-agent",
          logger,
        });
      if (condition === "pending permission")
        Reflect.get(fixture.manager, "agents")
          .get(fixture.agent.id)
          .pendingPermissions.set("permission-1", { id: "permission-1" });
      expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
      expect(fixture.manager.getAgent(fixture.agent.id)).toMatchObject({ lifecycle: "idle" });
    } finally {
      Reflect.get(fixture.manager, "agents").get(fixture.agent.id)?.pendingPermissions.clear();
      await fixture.cleanup();
    }
  },
);

const IDLE_KEEP_LOG = "Kept an idle thread's provider session; it may still have work";
const IDLE_RELEASE_AFTER_KEEP_LOG =
  "Released an idle thread's provider session that an earlier pass kept";

const runningWatcher = {
  id: "watcher",
  kind: "command",
  status: "running",
  title: "Watch the build",
  startedAt: "2026-12-19T08:00:00.000Z",
} as const;

/** Marks every loaded thread as having run a turn on this load; only those are asked to stop. */
function markTurnRan(manager: AgentManager) {
  const worked: WeakSet<object> = Reflect.get(manager, "workedSessions");
  for (const loaded of Reflect.get(manager, "agents").values()) worked.add(loaded.session);
}

function giveStopCheck(
  fixture: Awaited<ReturnType<typeof idleReleaseFixture>>,
  check: () => Promise<boolean>,
) {
  const canStopRuntime = vi.fn(check);
  Object.assign(fixture.session, { canStopRuntime });
  markTurnRan(fixture.manager);
  return canStopRuntime;
}

test.each([
  ["was only opened is released without asking its provider", false],
  ["ran a turn is kept when its provider says no", true],
] as const)("an idle thread that %s", async (_, ranTurn) => {
  const fixture = await idleReleaseFixture();
  // Claude and Codex also answer no before their first turn, when nothing can be lost.
  const canStopRuntime = vi.fn(async () => false);
  Object.assign(fixture.session, { canStopRuntime });
  try {
    if (ranTurn) await fixture.manager.runAgent(fixture.agent.id, "hello");
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(!ranTurn);
    expect(canStopRuntime).toHaveBeenCalledTimes(ranTurn ? 1 : 0);
    expect(fixture.close).toHaveBeenCalledTimes(ranTurn ? 0 : 1);
  } finally {
    await fixture.cleanup();
  }
});

test.each(["running background row", "running child of the live runtime"] as const)(
  "an idle thread whose runtime reports a %s keeps its provider session",
  async (work) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, session } = fixture;
    try {
      if (work === "running background row") {
        session.pushEvent({ type: "background_work", provider: "codex", items: [runningWatcher] });
        await expect
          .poll(() => manager.getAgent(agent.id)?.backgroundWork)
          .toEqual([runningWatcher]);
      } else {
        session.pushEvent({
          type: "provider_subagent",
          provider: "codex",
          event: { type: "upsert", id: "child-1", title: "Child", status: "running" },
        });
        await expect
          .poll(() => Reflect.get(manager, "providerSubagents").list(agent.id).length)
          .toBe(1);
      }
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
      expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
      if (work === "running background row")
        expect(manager.getAgent(agent.id)?.backgroundWork).toEqual([runningWatcher]);
    } finally {
      await fixture.cleanup();
    }
  },
);

test.each([
  ["says it is not safe", () => Promise.resolve(false)],
  ["fails", () => Promise.reject(new Error("runtime unreachable"))],
  ["never answers", () => new Promise<boolean>(() => {})],
  [
    "throws before answering",
    (): Promise<boolean> => {
      throw new Error("runtime unreachable");
    },
  ],
] as const)(
  "an idle thread whose provider stop check %s keeps its provider session",
  async (_, check) => {
    const fixture = await idleReleaseFixture();
    Reflect.set(fixture.manager, "idleRuntimeProbeTimeoutMs", 20);
    const canStopRuntime = giveStopCheck(fixture, check);
    try {
      expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
      expect(canStopRuntime).toHaveBeenCalledTimes(1);
      expect(fixture.close).not.toHaveBeenCalled();
      expect(fixture.manager.getAgent(fixture.agent.id)).toMatchObject({ lifecycle: "idle" });
    } finally {
      await fixture.cleanup();
    }
  },
);

test("an idle thread whose provider stop check allows it is released after asking", async () => {
  const fixture = await idleReleaseFixture();
  const canStopRuntime = giveStopCheck(fixture, async () => true);
  try {
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(true);
    expect(canStopRuntime).toHaveBeenCalledTimes(1);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.cleanup();
  }
});

test("a fifth thread is kept for this pass while four stop checks are running", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent } = fixture;
  const client: SessionRecordingAgentClient = Reflect.get(manager, "clients").get("codex");
  for (let index = 0; index < 4; index += 1)
    await manager.createAgent({ provider: "codex", cwd: agent.cwd }, undefined, {
      workspaceId: undefined,
    });
  await manager.flush();
  const answer = deferred<boolean>();
  let asked = 0;
  for (const session of client.sessions)
    Object.assign(session, {
      canStopRuntime: () => {
        asked += 1;
        return answer.promise;
      },
    });
  markTurnRan(manager);
  try {
    const [fifth, ...first] = manager.listAgents().map((each) => each.id);
    const releases = first.map((id) => manager.releaseIdleSession(id));
    await expect.poll(() => asked).toBe(4);
    // The four checks are still unanswered while the fifth thread is refused.
    expect(await manager.releaseIdleSession(fifth!)).toBe(false);
    expect(asked).toBe(4);
    answer.resolve(true);
    expect(await Promise.all(releases)).toEqual([true, true, true, true]);
  } finally {
    answer.resolve(true);
    await fixture.cleanup();
  }
});

test("a stop check still running from an earlier pass is not asked again", async () => {
  const fixture = await idleReleaseFixture();
  Reflect.set(fixture.manager, "idleRuntimeProbeTimeoutMs", 20);
  const canStopRuntime = giveStopCheck(fixture, () => new Promise<boolean>(() => {}));
  try {
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
    expect(canStopRuntime).toHaveBeenCalledTimes(1);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    await fixture.cleanup();
  }
});

test.each(["is still settling", "fails to say whether it is settling"] as const)(
  "a provider that %s keeps its provider session without being asked",
  async (state) => {
    const fixture = await idleReleaseFixture();
    const canStopRuntime = giveStopCheck(fixture, async () => true);
    Object.assign(fixture.session, {
      isProviderSettling: () => {
        if (state === "fails to say whether it is settling") throw new Error("runtime unreachable");
        return true;
      },
    });
    try {
      expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
      expect(canStopRuntime).not.toHaveBeenCalled();
      expect(fixture.close).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  },
);

/**
 * A restart-hold read that ends a lane entry two microtasks after it answers: after the previous
 * release's eligibility check, before the one an extra promise step would make.
 */
function clearLaneTwoMicrotasksLater(tails: Map<string, Promise<void>>) {
  return (agentId: string) => {
    queueMicrotask(() => queueMicrotask(() => tails.delete(agentId)));
    return Promise.resolve(false);
  };
}

/** Holds the queue read after the stop check until the test lets it finish. */
function holdSecondQueueRead(queue: MessageQueueService) {
  const reading = deferred<void>();
  const entered = deferred<void>();
  const read = queue.read.bind(queue);
  let reads = 0;
  const spy = vi.spyOn(queue, "read").mockImplementation(async (agentId: string) => {
    reads += 1;
    if (reads === 2) {
      entered.resolve();
      await reading.promise;
    }
    return read(agentId);
  });
  return { entered: entered.promise, finish: () => reading.resolve(), spy };
}

test("a failed explicit close during the queue read after the stop check is not retried by the release", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue } = fixture;
  giveStopCheck(fixture, async () => true);
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    fixture.close.mockRejectedValueOnce(new Error("provider close failed"));
    await expect(manager.closeAgent(agent.id)).rejects.toThrow("provider close failed");
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test.each(["queue read", "restart-hold read"] as const)(
  "a thread whose second %s fails is kept for this pass and the failure is logged",
  async (failing) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue } = fixture;
    giveStopCheck(fixture, async () => true);
    const warn = vi.spyOn(Reflect.get(manager, "logger") as { warn: () => void }, "warn");
    const read = queue.read.bind(queue);
    const held = queue.restartContinuationHeld.bind(queue);
    let reads = 0;
    let holds = 0;
    vi.spyOn(queue, "read").mockImplementation(async (agentId: string) => {
      reads += 1;
      if (failing === "queue read" && reads === 2) throw new Error("queue file unreadable");
      return read(agentId);
    });
    vi.spyOn(queue, "restartContinuationHeld").mockImplementation(async (agentId: string) => {
      holds += 1;
      if (failing === "restart-hold read" && holds === 2) throw new Error("hold file unreadable");
      return held(agentId);
    });
    try {
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
      expect(warn.mock.calls.some((call) => String(call[1]).includes("could not be read"))).toBe(
        true,
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

test("a local session wrapped for a connected account is still asked and kept", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  const canStopRuntime = giveStopCheck(fixture, async () => false);
  const agents: Map<string, { session: unknown }> = Reflect.get(manager, "agents");
  agents.get(agent.id)!.session = wrapSessionProvider("codex", session);
  markTurnRan(manager);
  try {
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(canStopRuntime).toHaveBeenCalledTimes(1);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    const live = agents.get(agent.id);
    if (live) live.session = session;
    await fixture.cleanup();
  }
});

test("a negative answer about a session the thread no longer has is not logged as a keep", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  const info = vi.spyOn(Reflect.get(manager, "logger") as { info: () => void }, "info");
  const answer = deferred<boolean>();
  const asked = deferred<void>();
  giveStopCheck(fixture, () => {
    asked.resolve();
    return answer.promise;
  });
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      asked.promise.then(() => "asked"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("asked");
    const before = manager.getAgent(agent.id)!.updatedAt.getTime();
    const finished = { ...runningWatcher, status: "completed" as const };
    session.pushEvent({ type: "background_work", provider: "codex", items: [finished] });
    await expect.poll(() => manager.getAgent(agent.id)!.updatedAt.getTime()).not.toBe(before);
    answer.resolve(false);
    expect(await release).toBe(false);
    expect(info.mock.calls.filter((call) => call[1] === IDLE_KEEP_LOG)).toEqual([]);
  } finally {
    answer.resolve(false);
    await fixture.cleanup();
  }
});

test("a stop on the shared reload and switch close path counts against the release", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue } = fixture;
  giveStopCheck(fixture, async () => true);
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    fixture.close.mockRejectedValueOnce(new Error("provider close failed"));
    await expect(
      Reflect.get(manager, "closeReloadedSession").call(
        manager,
        manager.getAgent(agent.id)!.session,
        agent.id,
      ),
    ).rejects.toThrow("provider close failed");
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a child that starts during the queue read after the stop check keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    session.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "late-child", title: "Late child", status: "running" },
    });
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

/** A profile switch or reload of the fixture's thread, both of which stop its session first. */
function stopForReplacement(
  fixture: Awaited<ReturnType<typeof idleReleaseFixture>>,
  route: "profile switch" | "reload",
) {
  const { manager, agent } = fixture;
  if (route === "reload") return manager.reloadAgentSession(agent.id);
  const current = manager.getAgent(agent.id)!;
  return manager.switchAgentProfile(agent.id, {
    config: { ...current.config },
    reason: "quota",
    carriedContextChars: 0,
  });
}

test.each(["profile switch", "reload"] as const)(
  "a %s whose stop fails during the queue read after the stop check is not followed by an idle close",
  async (route) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue } = fixture;
    giveStopCheck(fixture, async () => true);
    const second = holdSecondQueueRead(queue);
    try {
      const release = manager.releaseIdleSession(agent.id);
      const first = await Promise.race([
        second.entered.then(() => "second read"),
        release.then(() => "finished"),
      ]);
      expect(first).toBe("second read");
      fixture.close.mockRejectedValueOnce(new Error("provider close failed"));
      await expect(stopForReplacement(fixture, route)).rejects.toThrow();
      second.finish();
      expect(await release).toBe(false);
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      second.finish();
      await fixture.cleanup();
    }
  },
);

test.each(["profile switch"] as const)(
  "a %s whose stop timed out keeps the thread on every pass while that stop is pending",
  async (route) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent } = fixture;
    Reflect.get(manager, "rescueTimeouts").reloadSessionCloseMs = 20;
    const stopping = deferred<void>();
    fixture.close.mockImplementationOnce(() => stopping.promise);
    try {
      await expect(stopForReplacement(fixture, route)).rejects.toThrow("Timed out");
      expect(fixture.close).toHaveBeenCalledTimes(1);
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      stopping.resolve();
      await fixture.cleanup();
    }
  },
);

test("an archive that starts while the provider is asked and then fails is not followed by an idle close", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, storage } = fixture;
  const asked = deferred<void>();
  const answer = deferred<boolean>();
  giveStopCheck(fixture, () => {
    asked.resolve();
    return answer.promise;
  });
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      asked.promise.then(() => "asked"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("asked");
    vi.spyOn(queue, "pause").mockRejectedValueOnce(new Error("queue file unwritable"));
    await expect(
      archiveAgentCommand({ agentManager: manager, agentStorage: storage, logger }, agent.id),
    ).rejects.toThrow("queue file unwritable");
    answer.resolve(true);
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
  } finally {
    answer.resolve(true);
    await fixture.cleanup();
  }
});

test("an archive still under way when the provider allows the stop finishes, and the release backs out", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, storage } = fixture;
  const asked = deferred<void>();
  const answer = deferred<boolean>();
  giveStopCheck(fixture, () => {
    asked.resolve();
    return answer.promise;
  });
  const pausing = deferred<void>();
  const pause = queue.pause.bind(queue);
  vi.spyOn(queue, "pause").mockImplementationOnce(async (agentId: string) => {
    await pausing.promise;
    return pause(agentId);
  });
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      asked.promise.then(() => "asked"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("asked");
    const archive = archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      agent.id,
    );
    await expect.poll(() => vi.mocked(queue.pause).mock.calls.length).toBe(1);
    answer.resolve(true);
    expect(await release).toBe(false);
    pausing.resolve();
    expect((await archive).archivedAt).toBeTruthy();
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(Reflect.get(manager, "automaticCloses").has(agent.id)).toBe(false);
    expect(Reflect.get(manager, "runs").hasRun(agent.id)).toBe(false);
  } finally {
    answer.resolve(true);
    pausing.resolve();
    await fixture.cleanup();
  }
});

test("a workspace-teardown archive still under way when the provider allows the stop finishes, and the release backs out", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue } = fixture;
  const asked = deferred<void>();
  const answer = deferred<boolean>();
  giveStopCheck(fixture, () => {
    asked.resolve();
    return answer.promise;
  });
  const pausing = deferred<void>();
  const pause = queue.pause.bind(queue);
  vi.spyOn(queue, "pause").mockImplementationOnce(async (agentId: string) => {
    await pausing.promise;
    return pause(agentId);
  });
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      asked.promise.then(() => "asked"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("asked");
    const teardown = manager.archiveAgentForWorkspaceTeardown(agent.id);
    await expect.poll(() => vi.mocked(queue.pause).mock.calls.length).toBe(1);
    answer.resolve(true);
    expect(await release).toBe(false);
    pausing.resolve();
    expect((await teardown)?.archivedAt).toBeTruthy();
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(Reflect.get(manager, "automaticCloses").has(agent.id)).toBe(false);
  } finally {
    answer.resolve(true);
    pausing.resolve();
    await fixture.cleanup();
  }
});

/**
 * A provider whose command lookup starts a new process inside the same session object, as Claude
 * does after a thinking-option change. The lookup returns once the new process is running.
 */
function replaceProcessOnLookup(session: TestAgentSession, settle?: Promise<void>) {
  const processes = { started: 1 };
  const listCommands = vi.fn(async () => {
    processes.started += 1;
    await settle;
    return [];
  });
  Object.assign(session, { listCommands });
  return { processes, listCommands };
}

/** What the session's command request does: call the loaded thread's own session. */
function requestCommands(manager: AgentManager, agentId: string) {
  return manager.getAgent(agentId)!.session.listCommands!();
}

test("a command lookup that replaces the provider during the queue read after the stop check is not followed by an idle close", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  const lookup = replaceProcessOnLookup(session);
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    await requestCommands(manager, agent.id);
    expect(lookup.processes.started).toBe(2);
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a command lookup still under way keeps the thread on every pass", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  const settle = deferred<void>();
  replaceProcessOnLookup(session, settle.promise);
  try {
    const lookup = requestCommands(manager, agent.id);
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
    settle.resolve();
    await lookup;
  } finally {
    settle.resolve();
    await fixture.cleanup();
  }
});

test.each(["starts settling", "cannot say whether it is settling"] as const)(
  "a provider that %s during the queue read after the stop check keeps the thread",
  async (change) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue, session } = fixture;
    const canStopRuntime = giveStopCheck(fixture, async () => true);
    let late = false;
    Object.assign(session, {
      isProviderSettling: () => {
        if (!late) return false;
        if (change === "cannot say whether it is settling") throw new Error("runtime unreachable");
        return true;
      },
    });
    const second = holdSecondQueueRead(queue);
    try {
      const release = manager.releaseIdleSession(agent.id);
      const first = await Promise.race([
        second.entered.then(() => "second read"),
        release.then(() => "finished"),
      ]);
      expect(first).toBe("second read");
      late = true;
      second.finish();
      expect(await release).toBe(false);
      expect(canStopRuntime).toHaveBeenCalledTimes(1);
      expect(fixture.close).not.toHaveBeenCalled();
    } finally {
      second.finish();
      await fixture.cleanup();
    }
  },
);

test("an out-of-band command still running on the provider keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  const running = deferred<void>();
  Object.assign(session, {
    tryHandleOutOfBand: () => ({ run: () => running.promise }),
  });
  try {
    expect(await manager.tryRunOutOfBand(agent.id, "/compact")).toBe(true);
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
    running.resolve();
  } finally {
    running.resolve();
    await fixture.cleanup();
  }
});

test("a mode and runtime refresh that reconnects the provider during the queue read after the stop check keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  const reconnects = { count: 0 };
  Object.assign(session, {
    getAvailableModes: async () => {
      reconnects.count += 1;
      return [];
    },
  });
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    const live = Reflect.get(manager, "agents").get(agent.id);
    await Reflect.get(manager, "refreshSessionState").call(manager, live, { emit: false });
    expect(reconnects.count).toBe(1);
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a profile switch whose stop times out during the queue read after the stop check is not followed by an idle close until it settles", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue } = fixture;
  Reflect.get(manager, "rescueTimeouts").reloadSessionCloseMs = 20;
  giveStopCheck(fixture, async () => true);
  const second = holdSecondQueueRead(queue);
  const stopping = deferred<void>();
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    fixture.close.mockImplementationOnce(() => stopping.promise);
    await expect(stopForReplacement(fixture, "profile switch")).rejects.toThrow("Timed out");
    second.finish();
    expect(await release).toBe(false);
    second.spy.mockRestore();
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    // Once the first stop settles, the thread is released by itself, without a second stop.
    stopping.resolve();
    await vi.waitFor(() => expect(manager.getAgent(agent.id)).toBeNull());
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    second.finish();
    stopping.resolve();
    await fixture.cleanup();
  }
});

test.each(["allows", "refuses"] as const)(
  "an archive waiting on the workspace policy while the provider is asked holds the release off until the policy %s",
  async (decision) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, storage } = fixture;
    const policy = deferred<void>();
    const policyCalled = deferred<void>();
    Reflect.set(manager, "assertThreadArchiveAllowed", async () => {
      policyCalled.resolve();
      await policy.promise;
    });
    Reflect.get(manager, "agents").get(agent.id).workspaceId = "workspace-1";
    const asked = deferred<void>();
    const answer = deferred<boolean>();
    giveStopCheck(fixture, () => {
      asked.resolve();
      return answer.promise;
    });
    try {
      const release = manager.releaseIdleSession(agent.id);
      const first = await Promise.race([
        asked.promise.then(() => "asked"),
        release.then(() => "finished"),
      ]);
      expect(first).toBe("asked");
      const archive = archiveAgentCommand(
        { agentManager: manager, agentStorage: storage, logger },
        agent.id,
      );
      await policyCalled.promise;
      answer.resolve(true);
      expect(await release).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
      if (decision === "allows") {
        policy.resolve();
        expect((await archive).archivedAt).toBeTruthy();
        expect(fixture.close).toHaveBeenCalledTimes(1);
      } else {
        policy.reject(new Error("This thread is protected"));
        await expect(archive).rejects.toThrow("This thread is protected");
        // The refused archive leaves nothing behind, so a later pass may release the thread.
        giveStopCheck(fixture, async () => true);
        expect(await manager.releaseIdleSession(agent.id)).toBe(true);
        expect(fixture.close).toHaveBeenCalledTimes(1);
      }
    } finally {
      answer.resolve(true);
      policy.resolve();
      await fixture.cleanup();
    }
  },
);

test("a call no manager code wraps, made on the thread's session during the queue read after the stop check, keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  const restarts = { count: 0 };
  Object.assign(session, {
    restartForReasonsOfItsOwn: async () => {
      restarts.count += 1;
    },
  });
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    const live = manager.getAgent(agent.id)!.session as unknown as {
      restartForReasonsOfItsOwn: () => Promise<void>;
    };
    await live.restartForReasonsOfItsOwn();
    expect(restarts.count).toBe(1);
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a goal read that starts a new provider process during the queue read after the stop check keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  // Codex connects, and so may spawn a new app server, to answer a goal read.
  const connects = { count: 0 };
  const goals = new CodexGoals({
    request: async () => {
      connects.count += 1;
      return { goal: null };
    },
    onChange() {},
  });
  goals.bind("idle-thread");
  Object.defineProperty(session, "goals", { value: goals });
  await manager.readAgentGoal(agent.id);
  connects.count = 0;
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    await manager.readAgentGoal(agent.id);
    expect(connects.count).toBe(1);
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a history read that reconnects the provider during the queue read after the stop check keeps the thread", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, queue, session } = fixture;
  giveStopCheck(fixture, async () => true);
  // OpenCode reconnects, starting a replacement server, before it streams history.
  const reconnects = { count: 0 };
  Object.assign(session, {
    async *streamHistory() {
      reconnects.count += 1;
      yield* [];
    },
  });
  const second = holdSecondQueueRead(queue);
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    // A thread whose first history read failed is hydrated again when a client opens it.
    Reflect.get(manager, "agents").get(agent.id).historyPrimed = false;
    await manager.retryTimelineHydration(agent.id, { broadcast: () => false });
    expect(reconnects.count).toBe(1);
    second.finish();
    expect(await release).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    await fixture.cleanup();
  }
});

test("a failed import is still forgotten when the thread holds the counting view of its session", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  try {
    expect(manager.getAgent(agent.id)!.session).not.toBe(session);
    await Reflect.get(manager, "forgetFailedImport").call(manager, agent.id, session);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(fixture.close).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.cleanup();
  }
});

// Intended difference from the previous release: nothing is reserved while the provider is asked,
// so an archive the owner requests then goes ahead, and the release backs out.
test("an archive requested while the provider is asked goes ahead and the release backs out", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent } = fixture;
  const asked = deferred<void>();
  const answer = deferred<boolean>();
  giveStopCheck(fixture, () => {
    asked.resolve();
    return answer.promise;
  });
  try {
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      asked.promise.then(() => "asked"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("asked");
    await manager.archiveAgent(agent.id);
    expect(manager.getAgent(agent.id)).toBeNull();
    answer.resolve(true);
    expect(await release).toBe(false);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(Reflect.get(manager, "automaticCloses").has(agent.id)).toBe(false);
    expect(Reflect.get(manager, "runs").hasRun(agent.id)).toBe(false);
  } finally {
    answer.resolve(true);
    await fixture.cleanup();
  }
});

test("a provider whose stop check cannot even be read keeps its provider session", async () => {
  const fixture = await idleReleaseFixture();
  Object.defineProperty(fixture.session, "canStopRuntime", {
    get() {
      throw new Error("runtime unreachable");
    },
  });
  markTurnRan(fixture.manager);
  try {
    expect(await fixture.manager.releaseIdleSession(fixture.agent.id)).toBe(false);
    expect(fixture.close).not.toHaveBeenCalled();
  } finally {
    await fixture.cleanup();
  }
});

test("a fifth stop check is not started while four that timed out are still unanswered", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent } = fixture;
  Reflect.set(manager, "idleRuntimeProbeTimeoutMs", 20);
  const client: SessionRecordingAgentClient = Reflect.get(manager, "clients").get("codex");
  for (let index = 0; index < 4; index += 1)
    await manager.createAgent({ provider: "codex", cwd: agent.cwd }, undefined, {
      workspaceId: undefined,
    });
  await manager.flush();
  const late = deferred<boolean>();
  const checks = client.sessions.map((session) => {
    const canStopRuntime = vi.fn(() => late.promise);
    Object.assign(session, { canStopRuntime });
    return canStopRuntime;
  });
  markTurnRan(manager);
  try {
    const ids = manager.listAgents().map((each) => each.id);
    for (const id of ids) expect(await manager.releaseIdleSession(id)).toBe(false);
    expect(checks.filter((check) => check.mock.calls.length > 0)).toHaveLength(4);
    expect(fixture.close).not.toHaveBeenCalled();
    // Once the late answers arrive their slots are free again.
    late.resolve(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const unasked = ids.find((_, index) => checks[index]!.mock.calls.length === 0)!;
    expect(unasked).toBeDefined();
    const unaskedIndex = ids.indexOf(unasked);
    checks[unaskedIndex]!.mockImplementation(async () => true);
    expect(await manager.releaseIdleSession(unasked)).toBe(true);
  } finally {
    await fixture.cleanup();
  }
});

test.each(["is updated", "gets a new session", "is reloaded"] as const)(
  "a thread that %s while its stop check runs is not released",
  async (change) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, session } = fixture;
    const answer = deferred<boolean>();
    const asked = deferred<void>();
    giveStopCheck(fixture, () => {
      asked.resolve();
      return answer.promise;
    });
    try {
      const release = manager.releaseIdleSession(agent.id);
      const first = await Promise.race([
        asked.promise.then(() => "asked"),
        release.then(() => "finished"),
      ]);
      expect(first).toBe("asked");
      const agents: Map<string, { session: unknown }> = Reflect.get(manager, "agents");
      const live = agents.get(agent.id)!;
      if (change === "is updated") {
        const before = manager.getAgent(agent.id)!.updatedAt.getTime();
        const finished = { ...runningWatcher, status: "completed" as const };
        session.pushEvent({ type: "background_work", provider: "codex", items: [finished] });
        await expect.poll(() => manager.getAgent(agent.id)!.updatedAt.getTime()).not.toBe(before);
      }
      if (change === "gets a new session") live.session = Object.create(session);
      if (change === "is reloaded") agents.set(agent.id, { ...live });
      answer.resolve(true);
      expect(await release).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  },
);

test.each(["paused", "given a message", "held for a restart", "failing a delivery"] as const)(
  "a thread whose queue is %s while its stop check runs is not released",
  async (change) => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue } = fixture;
    const answer = deferred<boolean>();
    const asked = deferred<void>();
    giveStopCheck(fixture, () => {
      asked.resolve();
      return answer.promise;
    });
    try {
      const release = manager.releaseIdleSession(agent.id);
      const first = await Promise.race([
        asked.promise.then(() => "asked"),
        release.then(() => "finished"),
      ]);
      expect(first).toBe("asked");
      if (change === "paused") await queue.pause(agent.id);
      if (change === "given a message") await queue.queueOwnerMessage(agent.id, "m-1", "Hello");
      if (change === "held for a restart")
        await queue.captureRestartContinuation(agent.id, randomUUID());
      if (change === "failing a delivery")
        await Reflect.get(queue, "store").setDeliveryError(agent.id, "Delivery failed");
      answer.resolve(true);
      expect(await release).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  },
);

test("a kept thread is released on a later pass once its work ends, and the daemon log says so once each", async () => {
  const fixture = await idleReleaseFixture();
  const { manager, agent, session } = fixture;
  const info = vi.spyOn(Reflect.get(manager, "logger") as { info: () => void }, "info");
  const logged = (message: string) => info.mock.calls.filter((call) => call[1] === message);
  try {
    session.pushEvent({ type: "background_work", provider: "codex", items: [runningWatcher] });
    await expect.poll(() => manager.getAgent(agent.id)?.backgroundWork).toEqual([runningWatcher]);
    const wake = vi.spyOn(fixture.queue, "wake");
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(await manager.releaseIdleSession(agent.id)).toBe(false);
    expect(wake).not.toHaveBeenCalled();
    expect(logged(IDLE_KEEP_LOG)).toEqual([
      [
        expect.objectContaining({ agentId: agent.id, reason: "running-background-work" }),
        IDLE_KEEP_LOG,
      ],
    ]);
    const finished = { ...runningWatcher, status: "completed" as const };
    session.pushEvent({ type: "background_work", provider: "codex", items: [finished] });
    await expect.poll(() => manager.getAgent(agent.id)?.backgroundWork).toEqual([finished]);
    expect(await manager.releaseIdleSession(agent.id)).toBe(true);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(logged(IDLE_RELEASE_AFTER_KEEP_LOG)).toEqual([
      [expect.objectContaining({ agentId: agent.id }), IDLE_RELEASE_AFTER_KEEP_LOG],
    ]);
  } finally {
    await fixture.cleanup();
  }
});

// Unchanged behaviour. These pass on the commit before this change too: they guard what the idle
// release must keep doing, including paths an earlier draft of this change broke.
describe("idle release: unchanged behaviour", () => {
  test("a running child known only from replayed history does not keep an idle thread", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent } = fixture;
    try {
      Reflect.get(manager, "providerSubagents").apply(agent.id, "codex", {
        type: "upsert",
        id: "replayed-child",
        title: "Replayed child",
        status: "running",
      });
      expect(await manager.releaseIdleSession(agent.id)).toBe(true);
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.cleanup();
    }
  });

  test("an idle thread whose host was lost is closed without asking its stop check", async () => {
    const fixture = await idleReleaseFixture();
    const wake = vi.spyOn(fixture.queue, "wake");
    const canStopRuntime = giveStopCheck(fixture, () =>
      Promise.reject(new Error("The session's host is gone.")),
    );
    try {
      await Reflect.get(fixture.manager, "releaseAfterHostedSessionLoss").call(
        fixture.manager,
        fixture.agent.id,
        "host exited",
      );
      expect(canStopRuntime).not.toHaveBeenCalled();
      expect(fixture.close).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(fixture.manager.getAgent(fixture.agent.id)).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });

  test("an explicit close during an idle release joins it and shares its failure", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent } = fixture;
    const closing = deferred<void>();
    fixture.close.mockImplementation(() => closing.promise);
    try {
      const release = manager.releaseIdleSession(agent.id);
      await expect.poll(() => fixture.close.mock.calls.length).toBe(1);
      const explicit = manager.closeAgent(agent.id);
      closing.reject(new Error("provider close failed"));
      await expect(release).rejects.toThrow("provider close failed");
      await expect(explicit).rejects.toThrow("provider close failed");
      expect(fixture.close).toHaveBeenCalledTimes(1);
      expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
    } finally {
      fixture.close.mockReset();
      await fixture.cleanup();
    }
  });

  test.each(["lifecycle operation", "restart drain"] as const)(
    "a %s that starts during the first queue read refuses the release",
    async (start) => {
      const fixture = await idleReleaseFixture();
      const { manager, agent, queue } = fixture;
      const reading = deferred<void>();
      const read = queue.read.bind(queue);
      vi.spyOn(queue, "read").mockImplementationOnce(async (agentId: string) => {
        await reading.promise;
        return read(agentId);
      });
      const asked = deferred<void>();
      const answer = deferred<boolean>();
      giveStopCheck(fixture, () => {
        asked.resolve();
        return answer.promise;
      });
      const operation = deferred<void>();
      try {
        const release = manager.releaseIdleSession(agent.id);
        let finished: Promise<unknown> = Promise.resolve();
        if (start === "lifecycle operation")
          finished = Reflect.get(manager, "runLifecycleMutation").call(
            manager,
            agent.id,
            () => operation.promise,
          );
        if (start === "restart drain") Reflect.set(manager, "restartDrainId", "drain-1");
        reading.resolve();
        // The operation ends while the stop check runs, if the release gets that far.
        await Promise.race([asked.promise, release]);
        operation.resolve();
        await finished;
        Reflect.set(manager, "restartDrainId", null);
        answer.resolve(true);
        expect(await release).toBe(false);
        expect(fixture.close).not.toHaveBeenCalled();
      } finally {
        operation.resolve();
        answer.resolve(true);
        Reflect.set(manager, "restartDrainId", null);
        await fixture.cleanup();
      }
    },
  );

  test("a host that replaces the lost one during loss cleanup gets the host's conditional close", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue, session } = fixture;
    const reading = deferred<void>();
    const read = queue.read.bind(queue);
    vi.spyOn(queue, "read").mockImplementationOnce(async (agentId: string) => {
      await reading.promise;
      return read(agentId);
    });
    const closeIfIdle = vi.fn(async () => {});
    const replacement = Object.assign(Object.create(session), {
      isDurablyHosted: () => true,
      closeIfIdle,
    });
    const replacementClose = vi.spyOn(replacement, "close");
    try {
      const cleanup = Reflect.get(manager, "releaseAfterHostedSessionLoss").call(
        manager,
        agent.id,
        "host exited",
      );
      await expect.poll(() => vi.mocked(queue.read).mock.calls.length).toBe(1);
      const agents: Map<string, { session: unknown }> = Reflect.get(manager, "agents");
      agents.set(agent.id, { ...agents.get(agent.id)!, session: replacement });
      reading.resolve();
      await cleanup;
      expect(closeIfIdle).toHaveBeenCalledTimes(1);
      expect(replacementClose).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  test("a lifecycle operation that ends one promise step after the restart-hold read still refuses", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue } = fixture;
    const tails: Map<string, Promise<void>> = Reflect.get(manager, "lifecycleMutationTails");
    const read = queue.read.bind(queue);
    vi.spyOn(queue, "read").mockImplementationOnce(async (agentId: string) => {
      tails.set(agentId, Promise.resolve());
      return read(agentId);
    });
    vi.spyOn(queue, "restartContinuationHeld").mockImplementationOnce(
      clearLaneTwoMicrotasksLater(tails),
    );
    try {
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(fixture.close).not.toHaveBeenCalled();
    } finally {
      tails.delete(agent.id);
      await fixture.cleanup();
    }
  });

  test.each(["lost", "fenced"] as const)(
    "a timer pass after refused loss cleanup closes the %s wrapper without asking it",
    async (status) => {
      const fixture = await idleReleaseFixture();
      const { manager, agent, queue, session } = fixture;
      const canStopRuntime = vi.fn(async () => {
        throw new Error("The session's host is gone.");
      });
      Object.defineProperty(session, "hostedStatus", { value: status });
      Object.assign(session, { isDurablyHosted: () => false, canStopRuntime });
      try {
        await queue.pause(agent.id);
        await Reflect.get(manager, "releaseAfterHostedSessionLoss").call(
          manager,
          agent.id,
          "host exited",
        );
        expect(manager.getAgent(agent.id)).not.toBeNull();
        const paused = await queue.read(agent.id);
        await queue.mutate(agent.id, {
          kind: "pause",
          operationId: "resume",
          paused: false,
          expectedRevision: paused.revision,
        });
        const current = manager.getAgent(agent.id)!;
        expect(
          await manager.releaseIdleSession(agent.id, {
            updatedAt: current.updatedAt.getTime(),
            session: current.session,
          }),
        ).toBe(true);
        expect(canStopRuntime).not.toHaveBeenCalled();
        expect(fixture.close).toHaveBeenCalledTimes(1);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test("an idle release adds no queue wake on a refusal, a failed close or a success", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent, queue } = fixture;
    try {
      await queue.pause(agent.id);
      const wake = vi.spyOn(queue, "wake");
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      const paused = await queue.read(agent.id);
      await queue.mutate(agent.id, {
        kind: "pause",
        operationId: "resume",
        paused: false,
        expectedRevision: paused.revision,
      });
      const before = wake.mock.calls.length;
      fixture.close.mockRejectedValueOnce(new Error("provider close failed"));
      await expect(manager.releaseIdleSession(agent.id)).rejects.toThrow("provider close failed");
      expect(await manager.releaseIdleSession(agent.id)).toBe(true);
      expect(wake.mock.calls.length).toBe(before);
    } finally {
      await fixture.cleanup();
    }
  });
  // A reload that fails or times out marks the thread `error`, which the idle check already refuses.
  test("a reload whose stop timed out is not followed by an idle close", async () => {
    const fixture = await idleReleaseFixture();
    const { manager, agent } = fixture;
    Reflect.get(manager, "rescueTimeouts").reloadSessionCloseMs = 20;
    const stopping = deferred<void>();
    fixture.close.mockImplementationOnce(() => stopping.promise);
    try {
      await expect(manager.reloadAgentSession(agent.id)).rejects.toThrow("Timed out");
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(await manager.releaseIdleSession(agent.id)).toBe(false);
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      stopping.resolve();
      await fixture.cleanup();
    }
  });
});

// Everything that acts on a goal needs to pause it: delivering a queued message, capturing a
// restart, the stop button. Claude Code's /goal cannot be paused, so the daemon may read it and
// nothing more. If a later change lets such a goal reach those paths, the "no goal" column of
// this table stops matching the other one.
test.each([
  ["no goal", null],
  ["a goal its provider keeps for itself", "Ship the parser"],
] as const)(
  "a thread with %s is queued, restarted, stopped and released alike",
  async (_, kept) => {
    const fixture = await idleReleaseFixture();
    const client: AgentClient = Reflect.get(fixture.manager, "clients").get("codex");
    Object.assign(client, { nativeGoalCommand: "/goal", readNativeGoal: async () => kept });
    const { manager, agent } = fixture;
    try {
      // The thread's own agent can read the goal, and is told plainly that it cannot change it.
      expect(await manager.readThreadGoal(agent.id)).toMatchObject({
        nativeCommand: "/goal",
        state: { status: "ready", goal: kept ? { objective: kept, status: "active" } : null },
      });
      await expect(manager.setAgentGoal(agent.id, { status: "paused" })).rejects.toThrow("/goal");
      await expect(manager.clearAgentGoal(agent.id)).rejects.toThrow("/goal");
      expect(manager.getAgent(agent.id)?.session.goals).toBeUndefined();
      expect(manager.getAgent(agent.id)?.goalState).toBeUndefined();

      // A queued message starts, and the stop button ends its turn without an error.
      const item = {
        id: "queued-1",
        revision: 0,
        text: "Queued",
        attachments: [],
        createdAt: new Date().toISOString(),
        delivery: {
          status: "dispatching" as const,
          attemptId: "a1",
          startedAt: new Date().toISOString(),
        },
      };
      const stream = manager.startQueuedMessage(agent.id, "Queued", item);
      expect(stream).not.toBeNull();
      const drained = (async () => {
        for await (const event of stream!) void event;
      })();
      await manager.waitForAgentRunStart(agent.id);
      await manager.cancelAgentRun(agent.id);
      await drained;

      // A restart is captured without waiting on the goal, and an idle thread is released.
      const restart = randomUUID();
      await manager.captureRestartContinuation(restart);
      await manager.releaseRestartContinuation(restart, "cancelled");
      await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle"));
      expect(await manager.releaseIdleSession(agent.id)).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  },
);

// Automatic recovery uses real manager lanes and durable queues; only the native
// provider and the asynchronous preparation boundary are deterministic ports.
class RecoveryTestGoals implements AgentGoals {
  state: import("@getpaseo/protocol/agent-goals").AgentGoalState = {
    status: "ready",
    observedAt: "2026-11-01T00:00:00Z",
    goal: {
      threadId: "recovery-thread",
      objective: "Finish accepted work",
      status: "active",
      tokenBudget: 1000,
      tokensUsed: 10,
      timeUsedSeconds: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  };
  async read() {
    return this.state;
  }
  async set(input: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput) {
    if (this.state.status !== "ready" || !this.state.goal) throw new Error("Goal unavailable");
    this.state = {
      ...this.state,
      goal: { ...this.state.goal, ...input, updatedAt: this.state.goal.updatedAt + 1 },
    };
    return this.state;
  }
  async clear() {
    this.state = { status: "ready", observedAt: "now", goal: null };
    return this.state;
  }
}

class RecoveryTestStorage extends AgentStorage {
  nextReadGate: { entered: Deferred<void>; release: Deferred<void> } | null = null;
  override async get(id: string) {
    const record = await super.get(id);
    const gate = this.nextReadGate;
    if (gate) {
      this.nextReadGate = null;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return record;
  }
}

class RecoveryTestSession extends TestAgentSession {
  supportsAutomaticRecoveryDispatch: boolean = true;
  readonly goals = new RecoveryTestGoals();
  prepareGate: { entered: Deferred<void>; release: Deferred<void> } | null = null;
  nativeDispatches = 0;
  options: import("./agent-sdk-types.js").AgentRunOptions | undefined;
  override async startTurn(
    _prompt: AgentPromptInput,
    options?: import("./agent-sdk-types.js").AgentRunOptions,
  ) {
    if (this.prepareGate) {
      this.prepareGate.entered.resolve();
      await this.prepareGate.release.promise;
    }
    options?.automaticRecoveryPermit?.assertValidForDispatch();
    this.nativeDispatches += 1;
    this.options = options;
    return { turnId: "recovery-native-turn" };
  }
  complete() {
    this.pushEvent({ type: "turn_completed", provider: "codex", turnId: "recovery-native-turn" });
  }
}

async function restartRecoveryFixture() {
  const root = mkdtempSync(join(tmpdir(), "restart-recovery-admission-"));
  const storage = new RecoveryTestStorage(join(root, "agents"), logger);
  let session!: RecoveryTestSession;
  let resumes = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      session = new RecoveryTestSession(config);
      return session;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ) {
      resumes += 1;
      return super.resumeSession(handle, overrides);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  manager.setMessageQueueControl(queue);
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  await manager.readAgentGoal(agent.id);
  await manager.flush();
  return {
    root,
    storage,
    manager,
    queue,
    agent,
    session,
    resumes: () => resumes,
    async cleanup() {
      session.prepareGate?.release.resolve();
      storage.nextReadGate?.release.resolve();
      queue.close();
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.each([
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
  "loading",
  "error",
] as const)("automatic restart recovery refuses %s goal observations", async (status) => {
  const f = await restartRecoveryFixture();
  try {
    const previous = f.session.goals.state;
    if (previous.status !== "ready" || !previous.goal) throw new Error("Expected ready goal");
    if (status === "loading") {
      f.session.goals.state = { status, goal: previous.goal };
    } else if (status === "error") {
      f.session.goals.state = { status, goal: previous.goal, message: "Unavailable" };
    } else {
      f.session.goals.state = { ...previous, goal: { ...previous.goal, status } };
    }
    expect(await f.manager.startRestartRecovery(f.agent.id, "Continue")).toBeNull();
    expect(f.session.nativeDispatches).toBe(0);
    expect(f.session.goals.state).toMatchObject(
      status === "loading" || status === "error" ? { status } : { goal: { status } },
    );
  } finally {
    await f.cleanup();
  }
});

test.each(["goal pause", "queue pause", "queued work", "restart hold"] as const)(
  "%s completed during a recovery storage read survives the stale snapshot",
  async (hold) => {
    const f = await restartRecoveryFixture();
    const gate = { entered: deferred<void>(), release: deferred<void>() };
    try {
      f.storage.nextReadGate = gate;
      const recovering = f.manager.startRestartRecovery(f.agent.id, "Continue");
      await gate.entered.promise;
      if (hold === "goal pause") await f.manager.setAgentGoal(f.agent.id, { status: "paused" });
      else if (hold === "queue pause") await f.queue.pause(f.agent.id);
      else if (hold === "restart hold")
        await f.manager.captureRestartContinuation("stored-read-restart");
      else
        await f.queue.mutate(f.agent.id, {
          kind: "enqueue",
          operationId: "owner-enqueue",
          messageId: "owner-message",
          text: "Owner work",
          attachments: [],
        });
      gate.release.resolve();
      expect(await recovering).toBeNull();
      expect(f.session.nativeDispatches).toBe(0);
      if (hold === "goal pause")
        expect(f.session.goals.state).toMatchObject({ goal: { status: "paused" } });
    } finally {
      gate.release.resolve();
      await f.cleanup();
    }
  },
);

test.each([
  "goal pause",
  "queue pause",
  "queued work",
  "quota hold",
  "restart hold",
  "direct restart hold",
] as const)(
  "automatic recovery loses its permit when %s arrives during native preparation",
  async (hold) => {
    const f = await restartRecoveryFixture();
    const queueRevision = (await f.queue.read(f.agent.id)).revision;
    const gate = { entered: deferred<void>(), release: deferred<void>() };
    try {
      f.session.prepareGate = gate;
      const recovering = f.manager.startRestartRecovery(f.agent.id, "Continue");
      const rejected = expect(recovering).rejects.toThrow("Automatic recovery admission changed");
      await gate.entered.promise;
      let mutation: Promise<unknown>;
      if (hold === "goal pause")
        mutation = f.manager.setAgentGoal(f.agent.id, { status: "paused" });
      else if (hold === "queue pause")
        mutation = f.queue.mutate(f.agent.id, {
          kind: "pause",
          operationId: "pause",
          paused: true,
          expectedRevision: queueRevision,
        });
      else if (hold === "queued work")
        mutation = f.queue.mutate(f.agent.id, {
          kind: "enqueue",
          operationId: "enqueue",
          messageId: "owner-message",
          text: "Owner work",
          attachments: [],
        });
      else if (hold === "restart hold")
        mutation = f.manager.captureRestartContinuation("exact-restart");
      else if (hold === "direct restart hold") {
        mutation = f.queue.captureRestartContinuation(f.agent.id, "exact-agent-restart");
        // Exercise the queue permit itself, without the manager's global drain guard.
        expect(f.manager.isRestartDraining()).toBe(false);
      } else
        mutation = f.manager.updateUsageLimitHold(f.agent.id, () => ({
          stoppedAt: "2026-11-01T00:00:00Z",
          attempts: 0,
        }));
      gate.release.resolve();
      await rejected;
      await mutation;
      expect(f.session.nativeDispatches).toBe(0);
      if (hold === "goal pause")
        expect(f.session.goals.state).toMatchObject({ goal: { status: "paused" } });
      if (hold === "quota hold")
        expect(
          (await f.storage.get(f.agent.id))?.config?.usageLimitHold?.releasedAt,
        ).toBeUndefined();
      if (hold === "restart hold" || hold === "direct restart hold")
        expect(await f.queue.restartContinuationHeld(f.agent.id)).toBe(true);
    } finally {
      gate.release.resolve();
      await f.cleanup();
    }
  },
);

test.each(["paused", "blocked", "usageLimited", "loading"] as const)(
  "automatic recovery never calls a potentially executing native loader for stored %s work",
  async (status) => {
    const f = await restartRecoveryFixture();
    try {
      const state = f.session.goals.state;
      if (state.status !== "ready" || !state.goal) throw new Error("Expected ready goal");
      f.session.goals.state =
        status === "loading"
          ? { status, goal: state.goal }
          : { ...state, goal: { ...state.goal, status } };
      await f.manager.closeAgent(f.agent.id);
      expect(await f.manager.startRestartRecovery(f.agent.id, "Continue")).toBeNull();
      expect(f.resumes()).toBe(0);
      expect(f.session.nativeDispatches).toBe(0);
    } finally {
      await f.cleanup();
    }
  },
);

test.each(["collectingRuntimes", "automaticCloses"] as const)(
  "automatic recovery refuses a runtime held by %s without entering its loader",
  async (barrier) => {
    const f = await restartRecoveryFixture();
    // The collector's holds are a set; automatic closes are a map from thread to close kind.
    const holds: Set<string> | Map<string, string> = Reflect.get(f.manager, barrier);
    if (holds instanceof Map) holds.set(f.agent.id, "release");
    else holds.add(f.agent.id);
    try {
      expect(await f.manager.startRestartRecovery(f.agent.id, "Continue")).toBeNull();
      expect(f.resumes()).toBe(0);
      expect(f.session.nativeDispatches).toBe(0);
    } finally {
      holds.delete(f.agent.id);
      await f.cleanup();
    }
  },
);

test("an eligible unchanged recovery dispatches once with automatic provenance", async () => {
  const f = await restartRecoveryFixture();
  try {
    const stream = await f.manager.startRestartRecovery(f.agent.id, "Continue");
    expect(stream).not.toBeNull();
    expect(f.session.nativeDispatches).toBe(1);
    expect(f.session.options?.origin).toBe("agent");
    f.session.complete();
    if (stream) for await (const event of stream) void event;
    expect(f.session.nativeDispatches).toBe(1);
  } finally {
    await f.cleanup();
  }
});

test("automatic recovery cannot release an unreleased usage hold", async () => {
  const f = await restartRecoveryFixture();
  try {
    await f.manager.updateUsageLimitHold(f.agent.id, () => ({
      stoppedAt: "2026-11-01T00:00:00Z",
      attempts: 0,
    }));
    expect(await f.manager.startRestartRecovery(f.agent.id, "Continue")).toBeNull();
    expect(f.session.nativeDispatches).toBe(0);
    expect((await f.storage.get(f.agent.id))?.config?.usageLimitHold?.releasedAt).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

test("automatic recovery preserves a manual stop marker while ordinary manual prompting still works", async () => {
  const f = await restartRecoveryFixture();
  try {
    const storedStop = async () => (await f.storage.get(f.agent.id))?.manuallyStoppedAt;
    await f.manager.cancelAgentRun(f.agent.id, { reason: "manual" });
    await expect.poll(storedStop).toBeDefined();
    // Even an active native goal does not give restart recovery the explicit-input privilege.
    await f.manager.setAgentGoal(f.agent.id, { status: "active" });
    // It does end the stored Stop, which holds back wakes and reviews.
    await expect.poll(storedStop).toBeUndefined();
    expect(await f.manager.startRestartRecovery(f.agent.id, "Continue")).toBeNull();
    expect(f.session.nativeDispatches).toBe(0);
    f.session.supportsAutomaticRecoveryDispatch = false;
    const manual = f.manager.streamAgent(f.agent.id, "Owner requested continuation");
    await manual.next();
    expect(f.session.nativeDispatches).toBe(1);
    f.session.complete();
    for await (const event of manual) void event;
  } finally {
    await f.cleanup();
  }
});

function nodeScopeIds(
  agent: { config?: { attachedNodeIds?: string[] } | null } | undefined | null,
) {
  return agent?.config?.attachedNodeIds ?? [];
}

test("a child resumed under a stored parent with no saved settings ends with zero Nodes (N9)", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-node-null-parent-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a"] },
      undefined,
      { workspaceId: undefined },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a"] },
      undefined,
      {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        createdByAgentId: parent.id,
      },
    );
    const handle = child.persistence!;
    await manager.closeAgent(child.id);
    await manager.closeAgent(parent.id);
    await storage.flush();
    const parentRecord = (await storage.get(parent.id))!;
    await storage.upsert({ ...parentRecord, config: null });
    await storage.flush();

    const resumed = await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, child.id, {
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      createdByAgentId: parent.id,
    });
    expect(nodeScopeIds(resumed)).toEqual([]);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a parent detach while a child is still starting reaches the child (N12)", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-node-late-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let gateChild = false;
  let reached!: () => void;
  const reachedGate = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      if (gateChild) {
        reached();
        await released;
      }
      return super.createSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a", "node_b"] },
      undefined,
      { workspaceId: undefined },
    );
    gateChild = true;
    const starting = manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a"] },
      undefined,
      {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        createdByAgentId: parent.id,
      },
    );
    await reachedGate;
    await manager.updateAgentMetadata(parent.id, { attachedNodeIds: ["node_b"] });
    release();
    const child = await starting;
    expect(nodeScopeIds(manager.getAgent(child.id))).toEqual([]);
    await manager.flush();
    expect(nodeScopeIds(await storage.get(child.id))).toEqual([]);
  } finally {
    release();
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a thread resumed with its provider session on a new manager keeps its stored Nodes (row 37)", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-node-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const first = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const second = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const created = await first.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        attachedNodeIds: ["node_a", "node_b"],
        primaryNodeId: "node_b",
      },
      undefined,
      { workspaceId: undefined },
    );
    await first.closeAgent(created.id);
    await storage.flush();
    const handle = (await storage.get(created.id))?.persistence;
    expect(handle).toBeTruthy();

    const resumed = await second.resumeAgentFromPersistence(handle!, { cwd: workdir }, created.id);
    expect(resumed.config).toMatchObject({
      attachedNodeIds: ["node_a", "node_b"],
      primaryNodeId: "node_b",
    });
  } finally {
    for (const manager of [first, second])
      for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored child with no provider session keeps a parent detach when opened (N13)", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-node-stored-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a", "node_b"] },
      undefined,
      { workspaceId: undefined },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node_a", "node_b"] },
      undefined,
      {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        createdByAgentId: parent.id,
      },
    );
    await manager.closeAgent(child.id);
    await storage.flush();
    const childRecord = (await storage.get(child.id))!;
    await storage.upsert({ ...childRecord, persistence: null });
    await storage.flush();

    await manager.updateAgentMetadata(parent.id, { attachedNodeIds: ["node_b"] });
    await storage.flush();
    expect(nodeScopeIds(await storage.get(child.id))).toEqual(["node_b"]);

    const deps = { agentManager: manager, agentStorage: storage, logger };
    const opened = await ensureAgentLoaded(child.id, deps);
    expect(nodeScopeIds(opened)).toEqual(["node_b"]);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** Holds the first save of each thread named in `held`, so later changes to it queue up. */
class HeldSaveStorage extends AgentStorage {
  readonly held = new Map<string, { entered: () => void; released: Promise<void> }>();

  override async upsert(record: StoredAgentRecord): Promise<void> {
    await this.waitWhileHeld(record.id);
    return super.upsert(record);
  }

  override async applySnapshot(
    ...args: Parameters<AgentStorage["applySnapshot"]>
  ): ReturnType<AgentStorage["applySnapshot"]> {
    await this.waitWhileHeld(args[0].id);
    return super.applySnapshot(...args);
  }

  private async waitWhileHeld(id: string): Promise<void> {
    const hold = this.held.get(id);
    if (!hold) return;
    this.held.delete(id);
    hold.entered();
    await hold.released;
  }
}

/** Reports each metadata change once it is waiting in its thread's queue. */
class QueueReportingManager extends AgentManager {
  onQueued: () => void = () => {};

  override updateAgentMetadata(
    ...args: Parameters<AgentManager["updateAgentMetadata"]>
  ): ReturnType<AgentManager["updateAgentMetadata"]> {
    const queued = super.updateAgentMetadata(...args);
    this.onQueued();
    return queued;
  }
}

function queuedNodeChangeFixture() {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-node-queued-change-"));
  const storage = new HeldSaveStorage(join(workdir, "agents"), logger);
  const manager = new QueueReportingManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const certificates = new Map([
    ["node_a", "fp_a_v1"],
    ["node_b", "fp_b_v1"],
  ]);
  const executionNodes = {
    listNodes: async () =>
      Array.from(certificates, ([nodeId, fingerprint]) => ({ nodeId, fingerprint })),
  };

  /** Queues the changes in order behind a held save, runs `beforeTurn`, then lets them run. */
  async function changeWhileBusy(
    agentId: string,
    changes: Array<Omit<Parameters<typeof updateAgentCommand>[1], "agentId">>,
    beforeTurn: () => Promise<unknown> = async () => {},
  ) {
    const entered = deferred<void>();
    const release = deferred<void>();
    storage.held.set(agentId, { entered: entered.resolve, released: release.promise });
    const busy = manager.updateAgentMetadata(agentId, { title: "Busy" });
    try {
      await entered.promise;
      const results = [];
      for (const change of changes) {
        const queued = deferred<void>();
        manager.onQueued = queued.resolve;
        results.push(
          updateAgentCommand(
            { agentManager: manager, agentStorage: storage, executionNodes },
            { agentId, ...change },
          ),
        );
        await queued.promise;
      }
      await beforeTurn();
      release.resolve();
      await busy;
      return await Promise.all(results);
    } finally {
      release.resolve();
    }
  }

  async function cleanup() {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }

  return { workdir, storage, manager, certificates, changeWhileBusy, cleanup };
}

test("a queued Node grant is refused whole once the parent has lost the Node", async () => {
  const f = queuedNodeChangeFixture();
  try {
    const parent = await f.manager.createAgent(
      { provider: "codex", cwd: f.workdir, attachedNodeIds: ["node_a", "node_b"] },
      undefined,
      { workspaceId: undefined },
    );
    const child = await f.manager.createAgent(
      { provider: "codex", cwd: f.workdir, attachedNodeIds: ["node_a"] },
      undefined,
      {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        createdByAgentId: parent.id,
      },
    );

    let detach: Promise<unknown> = Promise.resolve();
    const [grant] = await f.changeWhileBusy(
      child.id,
      [{ name: "With node_b", labels: { team: "infra" }, attachedNodeIds: ["node_a", "node_b"] }],
      async () => {
        // The detach also reaches the child, so it ends only after the child's queue has run.
        detach = f.manager.updateAgentMetadata(parent.id, { attachedNodeIds: ["node_a"] });
        await vi.waitFor(async () =>
          expect(nodeScopeIds(await f.storage.get(parent.id))).toEqual(["node_a"]),
        );
      },
    );
    await detach;

    expect(grant).toEqual({
      accepted: false,
      error: expect.stringMatching(/parent thread does not have this Node/i),
    });
    const stored = await f.storage.get(child.id);
    expect(nodeScopeIds(stored)).toEqual(["node_a"]);
    expect(stored?.title).toBe("Busy");
    expect(stored?.labels.team).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

const REPIN_NODE_A = { repinNodeIds: ["node_a"] };
const ATTACH_NODE_B = { attachedNodeIds: ["node_a", "node_b"] };

test.each([
  {
    thread: "an open",
    closed: false,
    order: "re-pin first",
    changes: [REPIN_NODE_A, ATTACH_NODE_B],
  },
  {
    thread: "a closed",
    closed: true,
    order: "attach first",
    changes: [ATTACH_NODE_B, REPIN_NODE_A],
  },
])(
  "a re-pin and an attach queued together on $thread thread both hold ($order)",
  async ({ closed, changes }) => {
    const f = queuedNodeChangeFixture();
    try {
      const thread = await f.manager.createAgent(
        {
          provider: "codex",
          cwd: f.workdir,
          attachedNodeIds: ["node_a"],
          attachedNodeFingerprints: { node_a: "fp_a_v1" },
        },
        undefined,
        { workspaceId: undefined },
      );
      if (closed) await f.manager.closeAgent(thread.id);
      await f.storage.flush();
      f.certificates.set("node_a", "fp_a_v2");

      const results = await f.changeWhileBusy(thread.id, changes);

      expect(results.map((result) => result.accepted)).toEqual([true, true]);
      expect((await f.storage.get(thread.id))?.config).toMatchObject({
        attachedNodeIds: ["node_a", "node_b"],
        attachedNodeFingerprints: { node_a: "fp_a_v2", node_b: "fp_b_v1" },
      });
    } finally {
      await f.cleanup();
    }
  },
);

class SkillRefreshTestSession extends TestAgentSession {
  readonly given: Array<SkillSnapshot | null> = [];

  async refreshSkills(selection: SkillSnapshot | null): Promise<void> {
    this.given.push(selection);
  }
}

class SkillRefreshTestClient extends TestAgentClient {
  readonly sessions: SkillRefreshTestSession[] = [];

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const session = new SkillRefreshTestSession(config);
    this.sessions.push(session);
    return session;
  }
}

test("a running thread takes up changed skills at its next turn, skips chat-only threads, and keeps its own on check failure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-skill-refresh-"));
  const client = new SkillRefreshTestClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: { codex: { enabled: true, derivedFromProviderId: null } },
    logger,
  });
  const refreshed: SkillSnapshot = {
    capturedAt: "later",
    provider: "codex",
    skills: [{ identity: "github:o/s/review", name: "review", path: "/s/review", sha256: "a" }],
  };
  let generation = 1;
  let outcome: SkillRefreshOutcome | Error = { refresh: null, complete: true };
  const checked: string[] = [];
  manager.setSkillRefresher({
    generation: () => generation,
    async refresh(config) {
      checked.push(config.skillSnapshot?.capturedAt ?? "none");
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const recorded = { capturedAt: "launch", provider: "codex", skills: [] };
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, skillSnapshot: recorded },
      undefined,
      { workspaceId: undefined },
    );
    const plain = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const chatOnly = await manager.createAgent(
      { provider: "codex", cwd: workdir, toolAccess: "none", skillSnapshot: recorded },
      undefined,
      { workspaceId: undefined },
    );
    const [session, plainSession, chatOnlySession] = client.sessions;
    // The first turn here checks once; later turns check only after a managed skill change.
    await manager.runAgent(agent.id, "first");
    await manager.runAgent(agent.id, "second");
    await manager.runAgent(plain.id, "first");
    await manager.runAgent(chatOnly.id, "first");
    expect(checked).toEqual(["launch"]);

    generation = 2;
    outcome = {
      refresh: {
        snapshot: refreshed,
        changes: [{ change: "added", name: "review", version: "aaaaaaa" }],
      },
      complete: true,
    };
    await manager.runAgent(agent.id, "third");
    await manager.runAgent(plain.id, "second");
    await manager.runAgent(chatOnly.id, "second");
    expect(session!.given).toEqual([refreshed]);
    expect(manager.getAgent(agent.id)?.config.skillSnapshot).toEqual(refreshed);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toContainEqual({
      type: "notification",
      level: "info",
      message: "Skills changed for this thread: review added (version aaaaaaa).",
    });
    // A thread without a recorded selection only has its provider read its folders again.
    expect(plainSession!.given).toEqual([null]);
    // A chat-only thread never loads or refreshes skills.
    expect(chatOnlySession!.given).toEqual([]);

    generation = 3;
    outcome = new Error("settings authority unavailable");
    await manager.runAgent(agent.id, "fourth");
    outcome = { refresh: null, complete: true };
    await manager.runAgent(agent.id, "fifth");
    expect(checked).toEqual(["launch", "launch", "later", "later"]);
    expect(session!.given).toEqual([refreshed]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

// A saved profile whose permission mode changes, applied to threads that are already running.
function profileUpdateFixture() {
  const entry = { provider: "codex", model: "gpt-5.4" };
  const frozen = {
    id: "shared-profile/any/site-planner",
    name: "Site Planner",
    provider: "codex",
    profileVersion: 2,
    instructions: "Check timber tolerances first.",
    models: [{ ...entry, modeId: "default" }],
  } as const;
  const saved = {
    ...frozen,
    models: [{ ...entry, modeId: "auto" }],
  };
  const settings = {
    mcp: { injectIntoAgents: false },
    providers: {},
    profileLibrary: { version: 2, defaultProfileId: frozen.id, aliases: {}, profiles: [saved] },
  } as unknown as import("../execution-installation/profiles/admission.js").AdmittedProfileConfig;
  const config = (cwd: string): AgentSessionConfig => ({
    provider: "codex",
    model: "gpt-5.4",
    modeId: "default",
    cwd,
    profileLaunch: { profile: structuredClone(frozen) as never },
  });
  return { frozen, saved, settings, config };
}

class ModeRecordingSession extends SteeringTestSession {
  readonly modeCalls: string[] = [];
  failMode: Error | null = null;
  held: ReturnType<typeof deferred<void>> | null = null;
  entered = deferred<void>();

  override async setMode(modeId?: string): Promise<void> {
    this.modeCalls.push(String(modeId));
    this.entered.resolve();
    if (this.held) await this.held.promise;
    if (this.failMode) throw this.failMode;
  }
}

function profileUpdateManager(sessions: ModeRecordingSession[]) {
  const queue = [...sessions];
  return new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return queue.shift()!;
        }
      })(),
    },
    logger,
  });
}

test.each([
  { kind: "effort refused after the mode would widen", refused: true },
  { kind: "mode refused", refused: true },
  { kind: "speed tier the profile no longer sets", refused: false },
  { kind: "toggle the profile no longer sets", refused: false },
  { kind: "speed tier the provider does not describe", refused: false },
] as const)(
  "a live profile update that is refused midway changes nothing: $kind",
  async ({ kind }) => {
    const fixture = profileUpdateFixture();
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-midway-"));
    const calls: Array<[string, unknown]> = [];
    const session = new (class extends ModeRecordingSession {
      mode = "default";
      override async setMode(id?: string): Promise<void> {
        if (kind === "mode refused") throw new Error("refused mode");
        this.mode = id ?? "default";
      }
      override async getCurrentMode(): Promise<string> {
        return this.mode;
      }
      async setThinkingOption(id: string | null): Promise<void> {
        calls.push(["effort", id]);
        if (kind === "effort refused after the mode would widen")
          throw new Error("effort unavailable");
      }
      async setFeature(id: string, value: unknown): Promise<void> {
        calls.push([id, value]);
        if (id === "service_tier" && typeof value !== "string")
          throw new Error("speed must be a string");
      }
      override get features() {
        return [
          {
            type: "select" as const,
            id: "service_tier",
            label: "Speed",
            value: "default",
            options: [
              { id: "default", label: "Default" },
              { id: "fast", label: "Fast" },
            ],
          },
          { type: "toggle" as const, id: "plan_mode", label: "Plan", value: false },
        ].filter(
          (feature) =>
            kind !== "speed tier the provider does not describe" || feature.id !== "service_tier",
        );
      }
    })({ provider: "codex", cwd: workdir });
    const manager = profileUpdateManager([session]);
    try {
      const before: Record<string, Record<string, unknown>> = {
        "speed tier the profile no longer sets": { service_tier: "fast" },
        "toggle the profile no longer sets": { plan_mode: true },
        "speed tier the provider does not describe": { service_tier: "fast" },
      };
      const beforeFeatures = before[kind];
      const config = fixture.config(workdir);
      if (beforeFeatures && config.profileLaunch) {
        config.featureValues = beforeFeatures;
        config.profileLaunch.profile.models = [
          { ...fixture.frozen.models[0], featureValues: beforeFeatures },
        ];
      }
      const thinking =
        kind === "effort refused after the mode would widen" ? { thinkingOptionId: "high" } : {};
      const settings = {
        ...fixture.settings,
        profileLibrary: {
          ...fixture.settings.profileLibrary!,
          profiles: [{ ...fixture.saved, models: [{ ...fixture.saved.models[0], ...thinking }] }],
        },
      } as typeof fixture.settings;
      const agent = await manager.createAgent(config, undefined, { workspaceId: undefined });
      const [item] = await manager.applyProfileUpdates({
        profileId: fixture.frozen.id,
        agentIds: [agent.id],
        settings,
      });
      if (kind === "effort refused after the mode would widen" || kind === "mode refused") {
        expect(item?.outcome).toBe("error");
        expect(session.mode).toBe("default");
        expect(manager.getAgent(agent.id)?.config.modeId).toBe("default");
      } else if (kind === "speed tier the provider does not describe") {
        // Nothing is guessed for a setting the provider does not describe: it is not sent, and the
        // change applies when the session restarts.
        expect(item?.outcome).toBe("updated");
        expect(item?.appliesAfterRestart).toBe(true);
        expect(calls.filter(([id]) => id === "service_tier")).toEqual([]);
      } else {
        expect(item?.outcome).toBe("updated");
        expect(calls).toContainEqual(
          kind === "speed tier the profile no longer sets"
            ? ["service_tier", "default"]
            : ["plan_mode", false],
        );
      }
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("applying a profile update waits for a mode change already running on the thread", async () => {
  const fixture = profileUpdateFixture();
  const session = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  session.held = deferred<void>();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-lock-"));
  const manager = profileUpdateManager([session]);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const modeChange = manager.setAgentMode(agent.id, "plan");
    await session.entered.promise;
    const applying = manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      settings: fixture.settings,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(session.modeCalls).toEqual(["plan"]);

    session.held.resolve();
    await modeChange;
    const [item] = await applying;
    expect(item?.outcome).toBe("updated");
    expect(session.modeCalls).toEqual(["plan", "auto"]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a thread the provider refuses keeps its settings and does not stop the rest of a bulk apply", async () => {
  const fixture = profileUpdateFixture();
  const refusing = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  refusing.failMode = new Error("mode refused by provider");
  const accepting = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-error-"));
  const manager = profileUpdateManager([refusing, accepting]);
  try {
    const first = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const second = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const items = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      agentIds: [first.id, second.id],
      settings: fixture.settings,
    });

    expect(items.map((item) => [item.agentId, item.outcome])).toEqual([
      [first.id, "error"],
      [second.id, "updated"],
    ]);
    expect(items[0]?.error).toContain("mode refused by provider");
    expect(manager.getAgent(first.id)?.config.modeId).toBe("default");
    expect(manager.getAgent(first.id)?.config.profileLaunch?.profile.models?.[0]?.modeId).toBe(
      "default",
    );
    expect(manager.getAgent(second.id)?.config.modeId).toBe("auto");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("instructions changed on a busy thread are reported as applying after it restarts", async () => {
  const fixture = profileUpdateFixture();
  const session = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-busy-"));
  const manager = profileUpdateManager([session]);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const run = manager.streamAgent(agent.id, "go");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const settings = {
      ...fixture.settings,
      profileLibrary: {
        ...fixture.settings.profileLibrary!,
        profiles: [{ ...fixture.saved, instructions: "Check cabinet clearances first." }],
      },
    } as typeof fixture.settings;
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      applyEffortAndPermissions: false,
      settings,
    });
    expect(item?.outcome).toBe("updated");
    expect(item?.instructionsChanged).toBe(true);
    expect(item?.appliesAfterRestart).toBe(true);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

function storedProfileUpdateManager(workdir: string) {
  const registry = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
        }
      })(),
    },
    registry,
    logger,
  });
  return { registry, manager };
}

test("a profile update on a stored thread that is not loaded is saved and reported as updated", async () => {
  const fixture = profileUpdateFixture();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-stored-"));
  const { registry, manager } = storedProfileUpdateManager(workdir);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: randomUUID(),
    });
    await manager.closeAgent(agent.id);
    expect(manager.getAgent(agent.id)).toBeNull();

    const settings = {
      ...fixture.settings,
      profileLibrary: {
        ...fixture.settings.profileLibrary!,
        profiles: [{ ...fixture.saved, instructions: "Check cabinet clearances first." }],
      },
    } as typeof fixture.settings;
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      agentIds: [agent.id],
      settings,
    });

    expect(item?.outcome).toBe("updated");
    expect(item?.error).toBeUndefined();
    expect(item?.instructionsChanged).toBe(true);
    expect((await registry.get(agent.id))?.config.profileLaunch?.profile.instructions).toBe(
      "Check cabinet clearances first.",
    );
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored profile apply reports a conflict if a cold load already read the old mode", async () => {
  const fixture = profileUpdateFixture();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-cold-load-"));
  const loaderPassedCloseBarrier = deferred<void>();
  const continueLoad = deferred<void>();
  const applyRead = deferred<void>();
  const continueApply = deferred<void>();
  const coldRead = deferred<void>();
  const registry = new (class extends AgentStorage {
    holdApplyRead = false;
    observeColdRead = false;

    override async readQueued(id: string) {
      const record = await super.readQueued(id);
      if (this.holdApplyRead) {
        this.holdApplyRead = false;
        applyRead.resolve();
        await continueApply.promise;
        return record;
      }
      if (this.observeColdRead) coldRead.resolve();
      return record;
    }
  })(join(workdir, "agents"), logger);
  const manager = new (class extends AgentManager {
    closeChecks = 0;

    override async waitForAgentClose(id: string) {
      await super.waitForAgentClose(id);
      this.closeChecks += 1;
      if (this.closeChecks === 2) {
        loaderPassedCloseBarrier.resolve();
        await continueLoad.promise;
      }
    }
  })({ clients: { codex: new TestAgentClient() }, registry, logger });
  const agentId = randomUUID();
  try {
    await manager.createAgent(fixture.config(workdir), agentId, {});
    await manager.closeAgent(agentId);
    await manager.flush();
    const loading = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: registry,
      logger,
    });
    await loaderPassedCloseBarrier.promise;
    registry.holdApplyRead = true;
    const applying = manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      agentIds: [agentId],
      settings: {
        ...fixture.settings,
        profileLibrary: {
          ...fixture.settings.profileLibrary!,
          profiles: [
            {
              ...fixture.saved,
              models: [{ ...fixture.frozen.models[0], modeId: "read-only" }],
            },
          ],
        },
      },
    });
    await applyRead.promise;
    registry.observeColdRead = true;
    continueLoad.resolve();
    await coldRead.promise;
    continueApply.resolve();
    const [[item], loaded] = await Promise.all([applying, loading]);

    expect(item).toMatchObject({ outcome: "error", error: expect.any(String) });
    expect(loaded.config.modeId).toBe("default");
    expect((await registry.get(agentId))?.config.modeId).toBe("default");
  } finally {
    continueLoad.resolve();
    continueApply.resolve();
    await manager.closeAgent(agentId);
    await manager.flush();
    await registry.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a worker needs a fresh usage reading after its stored supervisor's profile reserve changes", async () => {
  const fixture = profileUpdateFixture();
  const workdir = mkdtempSync(join(tmpdir(), "paseo-stored-profile-reserve-"));
  const registry = new AgentStorage(join(workdir, "agents"), logger);
  const now = () => 1000;
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry,
    logger,
    now,
  });
  const previousPolicy = { kind: "protected", cruisePct: 20, redlinePct: 10 } as const;
  const updatedPolicy = { ...previousPolicy, cruisePct: 30 };
  try {
    const supervisor = await manager.createAgent(
      {
        ...fixture.config(workdir),
        quotaReserve: {
          policy: previousPolicy,
          state: { kind: "ready", revision: 0, changedAt: new Date(0).toISOString() },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    await manager.closeAgent(supervisor.id);
    await manager.updateQuotaReserveState(supervisor.id, {
      trigger: "observation",
      observation: {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 25 }],
        requiredWindowIds: ["weekly"],
        observedAtMs: now(),
        nowMs: now(),
        maxAgeMs: 30_000,
      },
    });
    const worker = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: supervisor.id },
    });
    expect(manager.getAgent(supervisor.id)).toBeNull();
    await manager.prepareQuotaReserveAdmission(worker.id);

    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      agentIds: [supervisor.id],
      applyEffortAndPermissions: false,
      settings: {
        ...fixture.settings,
        profileLibrary: {
          ...fixture.settings.profileLibrary!,
          profiles: [{ ...fixture.saved, quotaReservePolicy: updatedPolicy }],
        },
      },
    });
    expect(item).toMatchObject({ outcome: "updated", quotaReserveChanged: true });
    expect((await registry.get(supervisor.id))?.config.quotaReserve?.policy).toEqual(updatedPolicy);
    await expect(manager.prepareQuotaReserveAdmission(worker.id)).rejects.toMatchObject({
      reason: "usage_unavailable",
    });
  } finally {
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a profile update never changes the asking mode of a thread brought in from a folder", async () => {
  const fixture = profileUpdateFixture();
  const hold = { since: "2026-12-10T00:00:00.000Z", modeId: "default" };
  const frozenEntry = fixture.frozen.models[0];
  const withEntry = (entry: Record<string, unknown>) => ({
    ...fixture.frozen,
    models: [entry],
  });
  const { modeId: _frozenMode, ...entryWithoutMode } = frozenEntry;
  const rows = [
    { field: "mode", saved: withEntry({ ...frozenEntry, modeId: "auto" }), refused: true },
    { field: "mode cleared", saved: withEntry(entryWithoutMode), refused: true },
    {
      field: "effort",
      saved: withEntry({ ...frozenEntry, thinkingOptionId: "high" }),
      refused: false,
    },
    {
      field: "featureValues",
      saved: withEntry({ ...frozenEntry, featureValues: { fast: true } }),
      refused: false,
    },
    {
      field: "skills",
      saved: { ...fixture.frozen, skillPolicy: { mode: "none" } },
      refused: false,
    },
    {
      field: "instructions",
      saved: { ...fixture.frozen, instructions: "Check cabinet clearances first." },
      refused: false,
    },
  ];
  for (const row of rows) {
    const settings = {
      ...fixture.settings,
      profileLibrary: { ...fixture.settings.profileLibrary!, profiles: [row.saved] },
    } as typeof fixture.settings;
    const session = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-held-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: {
        codex: new (class extends TestAgentClient {
          override async createSession(): Promise<AgentSession> {
            return session;
          }
        })(),
      },
      registry: storage,
      logger,
    });
    try {
      const running = await manager.createAgent(
        { ...fixture.config(workdir), importHold: hold },
        undefined,
        { workspaceId: undefined },
      );
      const storedId = randomUUID();
      await storage.upsert({
        id: storedId,
        provider: "codex",
        cwd: workdir,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        lastStatus: "idle",
        labels: {},
        config: { ...fixture.config(workdir), importHold: hold } as StoredAgentRecord["config"],
      });

      const [runningItem] = await manager.applyProfileUpdates({
        agentIds: [running.id, storedId],
        settings,
      });

      // The asking mode stays, running and stored, whichever field the profile changed.
      expect({
        field: row.field,
        runningMode: manager.getAgent(running.id)?.config.modeId,
        providerModeCalls: session.modeCalls,
        storedMode: (await storage.get(storedId))?.config?.modeId,
      }).toEqual({
        field: row.field,
        runningMode: "default",
        providerModeCalls: [],
        storedMode: "default",
      });
      expect({ field: row.field, outcome: runningItem?.outcome }).toEqual({
        field: row.field,
        outcome: row.refused ? "error" : "updated",
      });
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test("a mode change reaches a stored thread that is not loaded, and a held thread keeps its asking mode", async () => {
  const fixture = profileUpdateFixture();
  const hold = { since: "2026-12-10T00:00:00.000Z", modeId: "default" };
  for (const held of [false, true]) {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-stored-mode-"));
    const { registry, manager } = storedProfileUpdateManager(workdir);
    try {
      const agent = await manager.createAgent(
        { ...fixture.config(workdir), ...(held ? { importHold: hold } : {}) },
        undefined,
        { workspaceId: randomUUID() },
      );
      await manager.closeAgent(agent.id);
      // A stored record keeps the provider beside its config, not inside it.
      expect((await registry.get(agent.id))?.config.provider).toBeUndefined();

      const [item] = await manager.applyProfileUpdates({
        profileId: fixture.frozen.id,
        agentIds: [agent.id],
        settings: fixture.settings,
      });

      const stored = await registry.get(agent.id);
      expect({ held, outcome: item?.outcome, mode: stored?.config.modeId }).toEqual({
        held,
        outcome: held ? "error" : "updated",
        mode: held ? "default" : "auto",
      });
      expect(stored?.config.provider).toBeUndefined();
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test("a profile update cannot raise a thread above the agent that started it", async () => {
  const fixture = profileUpdateFixture();
  const frozenFor = (row: {
    childProvider?: string;
    childMode?: string;
    childFeatures?: object;
  }) => ({
    ...fixture.frozen,
    provider: row.childProvider ?? "codex",
    models: [
      {
        provider: row.childProvider ?? "codex",
        model: "gpt-5.4",
        modeId: row.childMode ?? "auto",
        ...(row.childFeatures ? { featureValues: row.childFeatures } : {}),
      },
    ],
  });
  const raised = (
    row: { childProvider?: string; childMode?: string },
    modeId: string | null,
    featureValues?: Record<string, boolean>,
  ) => ({
    ...frozenFor(row),
    models: [
      {
        provider: row.childProvider ?? "codex",
        model: "gpt-5.4",
        ...(modeId === null ? {} : { modeId }),
        ...(featureValues ? { featureValues } : {}),
      },
    ],
  });
  const rows = [
    {
      name: "running child raised above its supervisor",
      stored: false,
      creator: true,
      saved: "full-access",
      refused: true,
    },
    {
      name: "stored child raised above its supervisor",
      stored: true,
      creator: true,
      saved: "full-access",
      refused: true,
    },
    {
      name: "running child given the owner's browser",
      stored: false,
      creator: true,
      saved: "auto",
      features: { chrome: true },
      refused: true,
    },
    {
      name: "running child kept within its supervisor",
      stored: false,
      creator: true,
      saved: "read-only",
      refused: false,
    },
    {
      name: "child already above its supervisor, raised further",
      stored: false,
      creator: true,
      supervisorMode: "read-only",
      saved: "full-access",
      refused: true,
    },
    {
      name: "child already above its supervisor, access unchanged",
      stored: false,
      creator: true,
      supervisorMode: "read-only",
      saved: "auto",
      features: { fast_mode: true },
      refused: false,
    },
    {
      name: "child moved to a mode the ceiling does not know",
      stored: false,
      creator: true,
      saved: "madeUpMode",
      refused: true,
    },
    {
      name: "child of another provider given automatic approval where its mode is unresolved",
      stored: false,
      creator: true,
      supervisorProvider: "claude",
      supervisorMode: "default",
      childProvider: "opencode",
      childMode: "build",
      saved: "build",
      features: { auto_accept: true },
      refused: true,
    },
    {
      name: "supervisor in a mode the table does not map",
      stored: false,
      creator: true,
      supervisorMode: "madeUpSupervisorMode",
      saved: "full-access",
      refused: true,
    },
    {
      name: "unresolved child, features only turned off",
      stored: false,
      creator: true,
      supervisorProvider: "claude",
      supervisorMode: "default",
      childProvider: "opencode",
      childMode: "build",
      childFeatures: { auto_accept: true },
      saved: "build",
      features: { auto_accept: false },
      refused: false,
    },
    {
      name: "child moved to a machine-reviewed mode in the same tier",
      stored: false,
      creator: true,
      supervisorProvider: "claude",
      supervisorMode: "default",
      childProvider: "claude",
      childMode: "default",
      saved: "auto",
      refused: true,
    },
    {
      name: "child moved to a mode that writes without asking in the same tier",
      stored: false,
      creator: true,
      supervisorProvider: "claude",
      supervisorMode: "default",
      childProvider: "claude",
      childMode: "default",
      saved: "acceptEdits",
      refused: true,
    },
    {
      name: "child moved to the reviewer-answered mode of its provider",
      stored: false,
      creator: true,
      supervisorProvider: "codex",
      supervisorMode: "auto",
      childProvider: "codex",
      childMode: "auto",
      saved: "auto-review",
      refused: true,
    },
    {
      // Truthful rule: an agent can answer this child's prompts, so
      // raising it from read-only to an asking mode is refused under an asking supervisor.
      name: "account-named child raised from read-only to asking under an asking supervisor",
      stored: false,
      creator: true,
      supervisorProvider: "claude-account-x",
      supervisorMode: "default",
      childProvider: "claude-account-x",
      childMode: "plan",
      saved: "default",
      refused: true,
    },
    {
      name: "account-named child raised from read-only to asking under an unattended supervisor",
      stored: false,
      creator: true,
      supervisorProvider: "claude-account-x",
      supervisorMode: "bypassPermissions",
      childProvider: "claude-account-x",
      childMode: "plan",
      saved: "default",
      refused: false,
    },
    {
      name: "account-named child raised above its supervisor",
      stored: false,
      creator: true,
      supervisorProvider: "claude-account-x",
      supervisorMode: "default",
      childProvider: "claude-account-x",
      childMode: "default",
      saved: "bypassPermissions",
      refused: true,
    },
    {
      name: "owner-launched thread, unchanged",
      stored: false,
      creator: false,
      saved: "full-access",
      refused: false,
    },
    {
      name: "child's mode cleared, so it would launch with its provider's default",
      stored: false,
      creator: true,
      saved: null,
      refused: true,
    },
    {
      name: "child raised while its supervisor is not loaded",
      stored: false,
      creator: true,
      supervisorClosed: true,
      saved: "full-access",
      refused: true,
    },
    {
      name: "child on an account the settings do not know",
      stored: false,
      creator: true,
      childProvider: "account-unknown",
      childMode: "read-only",
      saved: "full-access",
      refused: true,
    },
    {
      name: "child's feature outside the access table changed, which cannot be judged",
      stored: false,
      creator: true,
      supervisorMode: "read-only",
      childMode: "read-only",
      childFeatures: { made_up_feature: true },
      saved: "read-only",
      features: { made_up_feature: false },
      refused: true,
    },
    {
      name: "child given a mode from another provider's table",
      stored: false,
      creator: true,
      saved: "bypassPermissions",
      refused: true,
    },
  ];
  for (const row of rows) {
    const sessions: ModeRecordingSession[] = [];
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-ceiling-"));
    const registry = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: Object.fromEntries(
        ["codex", "claude", "opencode", "claude-account-x", "account-unknown"].map((provider) => [
          provider,
          new (class extends TestAgentClient {
            override async createSession(): Promise<AgentSession> {
              const session = new ModeRecordingSession({ provider: "codex", cwd: workdir });
              sessions.push(session);
              return session;
            }
          })(provider as "codex"),
        ]),
      ),
      providerDefinitions: {
        claude: { enabled: true, derivedFromProviderId: null },
        opencode: { enabled: true, derivedFromProviderId: null },
        "claude-account-x": { enabled: true, derivedFromProviderId: "claude" },
        "account-unknown": { enabled: true, derivedFromProviderId: null },
      },
      registry,
      serverId: "host",
      logger,
    });
    try {
      const frozen = frozenFor(row);
      const config = (): AgentSessionConfig => ({
        ...fixture.config(workdir),
        provider: row.childProvider ?? "codex",
        modeId: row.childMode ?? "auto",
        ...(row.childFeatures ? { featureValues: row.childFeatures } : {}),
        profileLaunch: { profile: structuredClone(frozen) as never },
      });
      const supervisor = await manager.createAgent(
        {
          provider: row.supervisorProvider ?? "codex",
          cwd: workdir,
          modeId: row.supervisorMode ?? "auto",
        },
        undefined,
        { workspaceId: randomUUID() },
      );
      const child = await manager.createAgent(config(), undefined, {
        workspaceId: randomUUID(),
        ...(row.creator ? { createdByAgentId: supervisor.id } : {}),
      });
      if (row.stored) await manager.closeAgent(child.id);
      if (row.supervisorClosed) await manager.closeAgent(supervisor.id);
      const settings = {
        ...fixture.settings,
        providers: { "claude-account-x": { extends: "claude", enabled: true } },
        profileLibrary: {
          ...fixture.settings.profileLibrary!,
          profiles: [raised(row, row.saved, row.features)],
        },
      } as typeof fixture.settings;

      const [item] = await manager.applyProfileUpdates({
        profileId: frozen.id,
        agentIds: [child.id],
        settings,
        // The session passes its daemon's id; the access comparator refuses an environment
        // without one.
        serverId: "srv-profile-update-test",
      });

      const mode = row.stored
        ? (await registry.get(child.id))?.config.modeId
        : manager.getAgent(child.id)?.config.modeId;
      expect({ row: row.name, outcome: item?.outcome, mode }).toEqual({
        row: row.name,
        outcome: row.refused ? "error" : "updated",
        mode: row.refused ? (row.childMode ?? "auto") : row.saved,
      });
      if (row.refused) {
        expect(item?.error).toContain("another agent");
        expect(sessions.flatMap((session) => session.modeCalls)).toEqual([]);
      }
    } finally {
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test("a stored Factory thread is refused a mode its tool boundary does not allow", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-profile-update-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new TestAgentClient("claude");
  const manager = new AgentManager({
    clients: { claude: client },
    providerDefinitions: { claude: { enabled: true, derivedFromProviderId: null } },
    registry: storage,
    installationType: "lab",
    logger,
  });
  const head = "a".repeat(40);
  const id = randomUUID();
  const workspaceId = randomUUID();
  manager.trackFactoryHostRunner(id, "project");
  manager.setFactoryHostRunnerLookup(async (agent, workspace) =>
    agent === id && workspace === workspaceId
      ? { role: "reviewer", account: "claude", head }
      : null,
  );
  const entry = { provider: "claude", model: "claude-sonnet-4-6" };
  const frozen = {
    id: "shared-profile/any/reviewer",
    name: "Reviewer",
    provider: "claude",
    profileVersion: 2,
    models: [{ ...entry, modeId: "plan" }],
  };
  const saved = { ...frozen, models: [{ ...entry, modeId: "bypassPermissions" }] };
  const settings = {
    mcp: { injectIntoAgents: false },
    providers: {},
    profileLibrary: { version: 2, defaultProfileId: frozen.id, aliases: {}, profiles: [saved] },
  } as unknown as import("../execution-installation/profiles/admission.js").AdmittedProfileConfig;
  try {
    await manager.createAgent(
      {
        provider: "claude",
        model: "claude-sonnet-4-6",
        cwd,
        factoryReviewHead: head,
        profileLaunch: { profile: structuredClone(frozen) as never },
      },
      id,
      { workspaceId },
    );
    await manager.closeAgent(id);
    await manager.flush();

    const [item] = await manager.applyProfileUpdates({
      profileId: frozen.id,
      agentIds: [id],
      settings,
    });

    expect(item?.outcome).toBe("error");
    expect(item?.error).toContain("verified tool boundary");
    expect((await storage.get(id))?.config?.modeId).toBe("plan");
  } finally {
    await manager.flush();
  }
});

test("a batch asked for one profile skips a thread now on another profile", async () => {
  const fixture = profileUpdateFixture();
  const session = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-moved-"));
  const manager = profileUpdateManager([session]);
  try {
    const other = { ...fixture.saved, id: "shared-profile/any/other", name: "Other" };
    const settings = {
      ...fixture.settings,
      profileLibrary: {
        ...fixture.settings.profileLibrary!,
        profiles: [fixture.saved, other],
      },
    } as typeof fixture.settings;
    const agent = await manager.createAgent(
      { ...fixture.config(workdir), profileLaunch: { profile: structuredClone(other) as never } },
      undefined,
      { workspaceId: undefined },
    );
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      agentIds: [agent.id],
      settings,
    });
    expect(item).toMatchObject({ outcome: "skipped" });
    expect(item?.error).toContain("another profile");
    expect(session.modeCalls).toEqual([]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a mode the provider does not confirm is not reported as running; it applies at restart", async () => {
  const fixture = profileUpdateFixture();
  const session = new (class extends ModeRecordingSession {
    // The provider takes the call but keeps its old mode.
    override async getCurrentMode(): Promise<string | null> {
      return "default";
    }
  })({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-readback-"));
  const manager = profileUpdateManager([session]);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      settings: fixture.settings,
    });
    expect(session.modeCalls).toEqual(["auto"]);
    expect(item?.outcome).toBe("updated");
    // Not confirmed: the running thread still reports the mode it runs until its session restarts.
    const live = manager.getAgent(agent.id);
    expect(live?.currentModeId === "auto").toBe(false);
    expect(item?.appliesAfterRestart === true || live?.session !== session).toBe(true);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("instructions changed on an idle thread whose provider still has work apply after it restarts", async () => {
  const fixture = profileUpdateFixture();
  const session = new ModeRecordingSession({ provider: "codex", cwd: process.cwd() });
  const canStopRuntime = vi.fn(async () => false);
  Object.assign(session, { canStopRuntime });
  const close = vi.spyOn(session, "close");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-kept-"));
  const manager = profileUpdateManager([session]);
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    markTurnRan(manager);
    const settings = {
      ...fixture.settings,
      profileLibrary: {
        ...fixture.settings.profileLibrary!,
        profiles: [{ ...fixture.saved, instructions: "Check cabinet clearances first." }],
      },
    } as typeof fixture.settings;
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      applyEffortAndPermissions: false,
      settings,
    });
    expect(item?.outcome).toBe("updated");
    expect(item?.instructionsChanged).toBe(true);
    expect(item?.appliesAfterRestart).toBe(true);
    expect(canStopRuntime).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
  } finally {
    queue.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** A provider that confirms the mode it was given, as a real one reads it back. */
class ConfirmingModeSession extends ModeRecordingSession {
  currentMode = "default";
  restarts = 0;
  override async setMode(modeId?: string): Promise<void> {
    await super.setMode(modeId);
    // Claude and OMP may start a new process to apply a mode.
    this.restarts += 1;
    this.currentMode = String(modeId);
  }
  override async getCurrentMode() {
    return this.currentMode;
  }
}

test("a profile update that changes the mode during the queue read after the stop check keeps the thread", async () => {
  const fixture = profileUpdateFixture();
  const session = new ConfirmingModeSession({ provider: "codex", cwd: process.cwd() });
  Object.assign(session, { canStopRuntime: async () => true });
  const close = vi.spyOn(session, "close");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-profile-update-idle-"));
  const manager = profileUpdateManager([session]);
  const queue = new MessageQueueService(
    new MessageQueueStore(workdir),
    new QueueAttachmentStore(workdir),
  );
  manager.setMessageQueueControl(queue);
  const second = holdSecondQueueRead(queue);
  try {
    const agent = await manager.createAgent(fixture.config(workdir), undefined, {
      workspaceId: undefined,
    });
    const release = manager.releaseIdleSession(agent.id);
    const first = await Promise.race([
      second.entered.then(() => "second read"),
      release.then(() => "finished"),
    ]);
    expect(first).toBe("second read");
    const [item] = await manager.applyProfileUpdates({
      profileId: fixture.frozen.id,
      settings: fixture.settings,
    });
    expect(item?.error).toBeUndefined();
    expect(item?.outcome).toBe("updated");
    expect(session.restarts).toBe(1);
    second.finish();
    expect(await release).toBe(false);
    expect(close).not.toHaveBeenCalled();
  } finally {
    second.finish();
    queue.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a held thread starts or steers a turn only for the owner's own app, whatever else asks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-held-turns-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let turns = 0;
  class CountingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      turns += 1;
      return await super.startTurn();
    }
  }
  class CountingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CountingSession(config);
    }
  }
  const warnings: Array<Record<string, unknown>> = [];
  const heldLogger = createTestLogger();
  vi.spyOn(heldLogger, "warn").mockImplementation(((fields: Record<string, unknown>) => {
    warnings.push(fields);
  }) as never);
  const manager = new AgentManager({
    clients: { codex: new CountingClient() },
    registry: storage,
    logger: heldLogger,
  });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000902",
    { workspaceId: undefined },
  );
  const queued = (id: string) =>
    ({
      id,
      revision: 0,
      createdAt: "2026-12-10T00:00:00.000Z",
      delivery: { status: "queued" },
      text: "Go on.",
      attachments: [],
    }) as never;
  // Every origin a turn can come from, as the code base passes it to the manager. Rows that
  // reach the hand-off are logged there with the fixed code; the review stops before it.
  const refused = [
    { origin: "daemon", logged: true, attempt: () => manager.runAgent(agent.id, "Go on.") },
    {
      origin: "agent",
      logged: true,
      attempt: () => manager.runAgent(agent.id, "Go on.", { origin: "agent" }),
    },
    {
      origin: "goal",
      logged: false,
      attempt: () => manager.runAgent(agent.id, "Go on.", { intent: "goal" }),
    },
    {
      origin: "queued_message",
      logged: true,
      attempt: () => manager.runAgent(agent.id, "Go on.", { queuedMessage: queued("q-unknown") }),
    },
    {
      origin: "daemon",
      logged: true,
      attempt: () =>
        manager.runAsOwnerApp("another-thread", () => manager.runAgent(agent.id, "Go on.")),
    },
    {
      // The owner context belongs to the owner's call alone: a call made while it is still in
      // flight, from outside it, does not see it.
      origin: "daemon",
      logged: true,
      attempt: async () => {
        let release = () => {};
        const ownerCallWaiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        const ownerCall = manager.runAsOwnerApp(agent.id, () => ownerCallWaiting);
        try {
          await manager.runAgent(agent.id, "Go on.");
        } finally {
          release();
          await ownerCall;
        }
      },
    },
    {
      origin: "checklist review",
      logged: false,
      attempt: async () => {
        const stream = await manager.startBlockedTaskReview(agent.id, () => true);
        if (stream) for await (const _event of stream) break;
      },
    },
  ];
  for (const row of refused) {
    const turnsBefore = turns;
    const warningsBefore = warnings.length;
    await row.attempt().catch(() => undefined);
    expect({ origin: row.origin, started: turns > turnsBefore }).toEqual({
      origin: row.origin,
      started: false,
    });
    if (row.logged) {
      expect(warnings.slice(warningsBefore)).toContainEqual(
        expect.objectContaining({ code: "import_hold_turn_refused", origin: row.origin }),
      );
    }
  }

  // The owner's own app, for this thread, and a message it queued, do start turns.
  await manager.runAsOwnerApp(agent.id, () => manager.runAgent(agent.id, "Go on."));
  manager.noteOwnerQueuedMessage(agent.id, "q-owner");
  await manager.runAgent(agent.id, "Go on.", { queuedMessage: queued("q-owner") });
  expect(turns).toBe(2);
});

// Rows C2-4 and C2-6: the owner's permission covers the one turn the owner's request starts.
// Work that request spawns and that runs later (the queue pump, timers, the turn's stream loop,
// a goal or usage-limit continuation) inherits its async context, and is still refused. A message
// the owner's app queued is delivered once.
test("a held thread's owner-started turn does not carry the owner's permission into later work", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-held-permit-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let turns = 0;
  class CountingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      turns += 1;
      return await super.startTurn();
    }
  }
  class CountingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CountingSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new CountingClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000903",
    { workspaceId: undefined },
  );
  let laterWork: Promise<unknown> = Promise.resolve();
  await manager.runAsOwnerApp(agent.id, async () => {
    await manager.runAgent(agent.id, "Owner prompt.");
    // A goal continuation after the owner's turn (C2-6), and a daemon resume from a timer the
    // owner's request started (C2-4): both run in the owner's async context.
    await manager.runAgent(agent.id, "Keep going.", { intent: "goal" }).catch(() => undefined);
    laterWork = new Promise((resolve) => setTimeout(resolve, 0)).then(() =>
      manager.runAgent(agent.id, "Resume after the usage limit."),
    );
  });
  await laterWork.catch(() => undefined);
  expect(turns).toBe(1);

  const queued = {
    id: "q-once",
    revision: 0,
    createdAt: "2026-12-10T00:00:00.000Z",
    delivery: { status: "queued" },
    text: "Go on.",
    attachments: [],
  } as never;
  manager.noteOwnerQueuedMessage(agent.id, "q-once");
  await manager.runAgent(agent.id, "Go on.", { queuedMessage: queued });
  // Delivered once; a second delivery, like one after a daemon restart, is refused with a reason.
  const again = await manager.runAgent(agent.id, "Go on.", { queuedMessage: queued }).then(
    () => "",
    (error: Error) => error.message,
  );
  expect(again).toContain("Send it again from your app");
  expect(turns).toBe(2);
});

test("a Rewind stopped while it prepares leaves the queue as it was", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-rewind-stop-queue-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const revertConversation = vi.fn(async () => {});
  const session = manager.getAgent(agent.id)!.session!;
  Object.assign(session, {
    capabilities: { ...session.capabilities, supportsRewindConversation: true },
    revertConversation,
  });
  const preparing = deferred<void>();
  const gate = deferred<void>();
  const queueChanges: string[] = [];
  manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake() {},
    pause: async () => {
      queueChanges.push("pause");
    },
    acceptedHistory: async () => {
      preparing.resolve();
      await gate.promise;
      return [];
    },
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {
      queueChanges.push("suppress");
    },
  });

  const rewind = manager.rewind(agent.id, "message-1", "conversation").then(
    () => null,
    (error: unknown) => error,
  );
  await preparing.promise;
  const rewindId = manager.getAgent(agent.id)?.rewind?.id;
  if (!rewindId) throw new Error("Missing rewind");
  const stop = manager.cancelAgentRun(agent.id, { reason: "manual", rewindId });
  gate.resolve();

  expect(await rewind).toBeInstanceOf(RewindStoppedError);
  await stop;
  // Nothing was rewound, so queued messages keep flowing and their history still restores.
  expect(revertConversation).not.toHaveBeenCalled();
  expect(queueChanges).toEqual([]);
});

// Row C5-1: files are never rewound in a thread brought in from a folder, held or lifted, on any
// provider that can revert files, not only Claude.
test("file Rewind is refused for a thread brought in from a folder on any provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-rewind-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const lifted = { since: "2026-12-10T00:00:00.000Z", at: "2026-12-11T00:00:00.000Z" };
  const start = async (id: string, importHoldLifted?: typeof lifted) => {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, ...(importHoldLifted ? { importHoldLifted } : {}) },
      id,
      { workspaceId: undefined },
    );
    const revertFiles = vi.fn(async () => {});
    const session = manager.getAgent(agent.id)!.session!;
    Object.assign(session, {
      capabilities: { ...session.capabilities, supportsRewindFiles: true },
      revertFiles,
    });
    return { id: agent.id, revertFiles };
  };
  const ordinary = await start("00000000-0000-4000-8000-000000000904");
  await manager.rewind(ordinary.id, "message-1", "files");
  expect(ordinary.revertFiles).toHaveBeenCalledOnce();

  const imported = await start("00000000-0000-4000-8000-000000000905", lifted);
  const refusal = await manager.rewind(imported.id, "message-1", "files").then(
    () => "",
    (error: Error) => error.message,
  );
  expect(refusal).toContain("brought in from outside Vorteo");
  expect(imported.revertFiles).not.toHaveBeenCalled();
});

// A held thread's text is never sent for naming (C1-16), also not to name its workspace.
test("a workspace's naming source skips held threads", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-held-naming-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const held = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "default",
      importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
    },
    "00000000-0000-4000-8000-000000000906",
    { workspaceId: "wks_naming" },
  );
  await manager.appendTimelineItem(held.id, {
    type: "user_message",
    text: "Imported first words.",
  });
  const ordinary = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000907",
    { workspaceId: "wks_naming" },
  );
  await manager.appendTimelineItem(ordinary.id, {
    type: "user_message",
    text: "Plan the kitchen remodel.",
  });
  expect((await manager.getFirstWorkspacePrompt("wks_naming"))?.prompt).toBe(
    "Plan the kitchen remodel.",
  );
});

/**
 * Every call site that starts or steers a turn, with what it means for a held thread. All of
 * them pass the manager's hand-off, which lets a held thread's turn through only inside the
 * owner's own app context for that thread. A new call site fails here until someone decides.
 */
const TURN_CALL_SITE_DECISIONS: Record<string, string> = {
  "agent/agent-manager.ts streamAgent": "manager internals and the queue; refused when held",
  "agent/agent-manager.ts steerAgentRun":
    "restart warnings and queued answers; refused when held, unless the owner's app answered",
  "agent/agent-manager.ts runAgent": "Factory delivery; refused when held",
  "agent/agent-prompt.ts streamAgent":
    "session and agent messages; the owner's app only, in its context",
  "agent/agent-prompt.ts steerOrReplaceActiveTurn":
    "session and agent messages; the owner's app only, in its context",
  "agent/agent-prompt.ts replaceAgentRun":
    "session and agent messages; the owner's app only, in its context",
  "agent/agent-response-loop.ts runAgent": "agent response loop; refused when held",
  "agent/task-checklist/review-service.ts startBlockedTaskReview":
    "checklist review; a held thread is never eligible, and refused when held",
  "agent/task-checklist/wake-service.ts startChecklistConditionWake":
    "checklist wake; a held thread is never eligible, and refused when held",
  "agent/questions/default-time.ts startQuestionDefaultNotice":
    "a question's default time passed; a held thread is never eligible, and refused when held",
  "schedule/service.ts runAgent":
    "schedules and heartbeats; refused when held, except the owner's own run-once",
};

test("every way to start or steer a turn has a decision for a held thread", () => {
  const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  const pattern =
    /\.(runAgent|streamAgent|replaceAgentRun|steerAgentRun|steerOrReplaceActiveTurn|startBlockedTaskReview|startChecklistConditionWake|startQuestionDefaultNotice)\(/g;
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(file);
      } else if (entry.name.endsWith(".ts") && !/\.(test|e2e)\./.test(entry.name)) {
        const text = readFileSync(file, "utf8");
        for (const match of text.matchAll(pattern)) {
          found.add(`${file.slice(root.length + 1)} ${match[1]}`);
        }
      }
    }
  };
  walk(root);
  const undecided = [...found].filter((site) => !(site in TURN_CALL_SITE_DECISIONS)).sort();
  expect(undecided).toEqual([]);
});

import { describe, expect, test, vi } from "vitest";
import { withProviderHome } from "../providers/test-utils/provider-home.js";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import {
  withProfileModels as withRoutedProfileModels,
  type AgentProfile,
} from "@getpaseo/protocol/agent-profile";
import type { ProfileAccountFacts } from "../account-order/profile-route.js";
import { readInstallationSettings } from "../../execution-installation/settings/projection.js";
import { readInstallationProviders } from "../../execution-installation/settings/providers.js";
import { AgentConfigSession } from "../../session/agent-config/agent-config-session.js";
import { SessionHostOpeningError } from "../../session-host/hosted-agent-client.js";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import {
  accountOrderReservationHold,
  createAccountOrderTurnPreparer,
  liveView,
  storedView,
  hasAccountOrderCandidate,
  type AccountOrderTurnOptions,
  type EndOfOrderListener,
} from "../account-order/owner-send.js";
import {
  ACCOUNT_ORDER_HOLD_REFUSAL,
  sendPromptToAgent,
  startAgentRun,
  waitForAgentRunStartWithTimeout,
} from "../agent-prompt.js";
import { createAgentCommand } from "../create-agent/create.js";
import { buildClaudeFeatures } from "../providers/claude/feature-definitions.js";
import { buildThinkingOptions } from "../providers/claude/model-manifest.js";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { SwitchHistoryStore } from "./history-store.js";
import {
  insertCarriedSwitchMarkers,
  selectSwitchSegmentEvents,
  splitCarriedSwitches,
} from "./history.js";
import { readCarriedInstructions } from "./context.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createStub } from "../../test-utils/class-mocks.js";
import type { ExecutionNodeRegistry } from "../../nodes/registry.js";
import { resolveAndValidateCreateAgentMode } from "../create-agent-mode.js";
import { AgentManager } from "../agent-manager.js";
import { validateAgentConfigurationAgainstProvider } from "../agent-configuration-validator.js";
import {
  formatAgentMessage,
  formatOwnerCommandBody,
  projectAgentMessages,
} from "../agent-messages/index.js";
import { OwnerCommandLedger } from "../../owner-command/owner-command-ledger.js";
import { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { claudeProjectDirSync } from "../providers/claude/project-dir.js";
import {
  explainOutdatedAppRefusal,
  OUTDATED_APP_SWITCH_ERROR,
  selectProfileSwitchCandidates,
  switchAgentProfileCommand,
  type ProfileSwitchTarget,
} from "./command.js";
import { createThreadHistoryTools } from "../history/tools.js";
import { admitOwnerHistoryAnswer } from "../history/owner-answer.js";
import { pageThreadHistory, type HistoryPage } from "../history/page.js";
import { AgentHistoryLookupDisableRequestMessageSchema } from "@getpaseo/protocol/messages";
import { MessageQueueService } from "../../message-queue/service.js";
import { MessageQueueStore } from "../../message-queue/store.js";
import { QueueAttachmentStore } from "../../message-queue/attachments.js";
import { createAgentQueueDelivery } from "../../message-queue/agent-delivery.js";
import { ACCOUNT_ORDER_HELD_MESSAGE } from "../account-order/hold-error.js";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import { AgentStorage, type StoredAgentRecord } from "../agent-storage.js";
import { writeFileAtomic } from "../../atomic-file.js";
import { buildStoredAgentPayload, toAgentPayload } from "../agent-projections.js";
import type {
  AgentClient,
  AgentModelDefinition,
  AgentPromptInput,
  ProviderCatalog,
  AgentFeature,
  AgentPersistenceHandle,
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../agent-sdk-types.js";

const CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

/** How the service answers a turn: a reply, a failure, or nothing until the owner stops it. */
type TurnOutcome =
  | { reply: string }
  // A command the provider answers itself: text, and a count of no output tokens.
  | { local: string }
  | { fail: string; code?: string }
  | "hold";

/** Shared by a client's sessions, so a turn's outcome holds whichever session runs it. */
interface ServiceScript {
  outcomes: TurnOutcome[];
  /** Reported as the turn's failure when the owner stops it. */
  stopError?: string;
}

class FakeSession implements AgentSession {
  readonly capabilities = CAPABILITIES;
  readonly id = randomUUID();

  private mode: string | null;
  times?: Map<AgentTimelineItem, string>;
  script?: ServiceScript;

  constructor(
    readonly provider: AgentProvider,
    readonly history: AgentTimelineItem[],
    private readonly config?: AgentSessionConfig,
    readonly features: AgentFeature[] = [],
    private readonly runtimeThinkingOptionId?: string | null,
    private readonly runtimeModel?: string | null,
    private readonly onProviderCall: () => void = () => {},
  ) {
    this.mode = config?.modeId ?? null;
  }

  async run() {
    this.onProviderCall();
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private turnId: string | undefined;
  beforeTurn?: () => void;
  private turns = 0;

  async startTurn(prompt: AgentPromptInput, options?: { clientMessageId?: string }) {
    this.beforeTurn?.();
    this.onProviderCall();
    if (typeof prompt === "string")
      this.history.push({
        type: "user_message",
        text: prompt,
        ...(options?.clientMessageId ? { messageId: options.clientMessageId } : {}),
      });
    // Providers number turns for each session object, so a thread's turn IDs repeat.
    this.turns += 1;
    this.turnId = `foreground-turn-${this.turns}`;
    for (const listener of this.listeners)
      listener({ type: "turn_started", provider: this.provider, turnId: this.turnId });
    const outcome = this.script?.outcomes.shift();
    if (outcome && outcome !== "hold")
      setTimeout(() => {
        if ("reply" in outcome) this.completeTurn(outcome.reply);
        else if ("local" in outcome) this.completeTurn(outcome.local, { outputTokens: 0 });
        else this.failTurn(outcome.fail, outcome.code);
      }, 0);
    return { turnId: this.turnId };
  }

  failTurn(error: string, code?: string, usageLimit?: { unproductive?: boolean }): void {
    if (!this.turnId) return;
    for (const listener of this.listeners)
      listener({
        type: "turn_failed",
        provider: this.provider,
        turnId: this.turnId,
        error,
        ...(code ? { code } : {}),
        ...(usageLimit ? { usageLimit } : {}),
      });
    this.turnId = undefined;
  }

  completeTurn(text?: string, usage?: { outputTokens: number }): void {
    if (!this.turnId) return;
    if (text) {
      const item: AgentTimelineItem = { type: "assistant_message", text };
      this.history.push(item);
      for (const listener of this.listeners)
        listener({ type: "timeline", provider: this.provider, item });
    }
    for (const listener of this.listeners)
      listener({
        type: "turn_completed",
        provider: this.provider,
        turnId: this.turnId,
        ...(usage ? { usage } : {}),
      });
    this.turnId = undefined;
  }

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    this.onProviderCall();
    for (const item of this.history) {
      const timestamp = this.times?.get(item);
      yield {
        type: "timeline",
        provider: this.provider,
        item,
        ...(timestamp ? { timestamp } : {}),
      };
    }
  }

  async getRuntimeInfo() {
    this.onProviderCall();
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.runtimeModel === undefined ? (this.config?.model ?? null) : this.runtimeModel,
      modeId: this.mode,
      thinkingOptionId:
        this.runtimeThinkingOptionId === undefined
          ? this.config?.thinkingOptionId
          : this.runtimeThinkingOptionId,
    };
  }

  async listCommands() {
    this.onProviderCall();
    return [];
  }

  async getAvailableModes() {
    this.onProviderCall();
    return [];
  }

  async getCurrentMode() {
    this.onProviderCall();
    return this.mode;
  }

  async setMode(modeId: string): Promise<void> {
    this.onProviderCall();
    this.mode = modeId;
  }

  tryHandleOutOfBand(prompt: AgentPromptInput) {
    return prompt === "/pause-fixture" ? { run: async () => {} } : null;
  }

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    if (this.script?.stopError) this.failTurn(this.script.stopError);
  }

  beforeClose?: () => Promise<void>;

  async close(): Promise<void> {
    this.onProviderCall();
    await this.beforeClose?.();
  }
}

class FakeClient implements AgentClient {
  readonly capabilities = CAPABILITIES;
  readonly created: AgentSessionConfig[] = [];
  readonly sessions: FakeSession[] = [];
  readonly resumed: AgentPersistenceHandle[] = [];
  history: AgentTimelineItem[] = [];
  locateNativeSession?: AgentClient["locateNativeSession"];
  carryNativeSession?: AgentClient["carryNativeSession"];
  describeServiceBackend?: AgentClient["describeServiceBackend"];
  resumeAppliesInstructions?: boolean;
  catalog: ProviderCatalog = { models: [], modes: [] };
  features: AgentFeature[] = [];
  availabilityCalls = 0;
  providerCalls = 0;
  modelDependentFeatures = false;
  createError: Error | null = null;
  resumeError: Error | null = null;
  readonly times = new Map<AgentTimelineItem, string>();
  readonly script: ServiceScript = { outcomes: [] };
  runtimeThinkingOptionId?: string | null;
  runtimeModel?: string | null;
  beforeCatalog?: () => Promise<void>;
  beforeCreateSession?: () => Promise<void>;
  beforeTurn?: () => void;

  constructor(readonly provider: AgentProvider) {}

  async isAvailable() {
    this.availabilityCalls += 1;
    this.providerCalls += 1;
    return true;
  }

  async fetchCatalog(): Promise<ProviderCatalog> {
    this.providerCalls += 1;
    await this.beforeCatalog?.();
    return this.catalog;
  }

  async listFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
    this.providerCalls += 1;
    if (this.modelDependentFeatures) {
      return buildClaudeFeatures({
        modelId: config.model,
        fastModeEnabled: config.featureValues?.fast_mode === true,
        chromeAvailable: true,
        chromeEnabled: config.featureValues?.chrome === true,
      });
    }
    return this.features;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.providerCalls += 1;
    if (this.createError) throw this.createError;
    this.created.push(config);
    await this.beforeCreateSession?.();
    const session = new FakeSession(
      this.provider,
      [],
      config,
      structuredClone(await this.listFeatures(config)),
      this.runtimeThinkingOptionId,
      this.runtimeModel,
      () => {
        this.providerCalls += 1;
      },
    );
    session.beforeTurn = this.beforeTurn;
    session.script = this.script;
    this.sessions.push(session);
    return session;
  }

  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    this.providerCalls += 1;
    if (this.resumeError) throw this.resumeError;
    this.resumed.push(handle);
    const session = new FakeSession(this.provider, this.history);
    session.times = this.times;
    session.script = this.script;
    return session;
  }
}

class TestSwitchHistory extends SwitchHistoryStore {
  beforeWrite?: () => Promise<void>;

  override async writeSegment(
    agentId: string,
    input: Parameters<SwitchHistoryStore["writeSegment"]>[1],
  ) {
    await this.beforeWrite?.();
    return super.writeSegment(agentId, input);
  }
}

class TestStorage extends AgentStorage {
  override readonly switchHistory: TestSwitchHistory;

  constructor(
    directory: string,
    logger: ReturnType<typeof createTestLogger>,
    writeRecordFile?: typeof writeFileAtomic,
  ) {
    super(directory, logger, writeRecordFile);
    this.switchHistory = new TestSwitchHistory({
      directory: (agentId) => join(directory, "..", "agent-switch-history", agentId),
      logger,
    });
  }

  journalError: Error | null = null;

  override async appendJournal(...args: Parameters<AgentStorage["appendJournal"]>) {
    if (this.journalError) throw this.journalError;
    return super.appendJournal(...args);
  }
}

test("switching restores a paused goal with only the remaining budget and leaves conflicts alone", async () => {
  const { restoreSwitchedGoal } = await import("./goal.js");
  const goal = {
    threadId: "old",
    objective: "Finish review",
    status: "active" as const,
    tokenBudget: 100,
    tokensUsed: 78,
    timeUsedSeconds: 1,
    createdAt: 1,
    updatedAt: 2,
  };
  const source = { status: "ready" as const, observedAt: "now", goal };
  let state: import("@getpaseo/protocol/agent-goals").AgentGoalState = { ...source, goal: null };
  const target: NonNullable<AgentSession["goals"]> = {
    get state() {
      return state;
    },
    read: async () => state,
    set: async (input) =>
      (state = { ...source, goal: { ...goal, ...input, threadId: "new", tokensUsed: 0 } }),
    clear: async () => {
      throw Error("unexpected clear");
    },
  };
  expect(await restoreSwitchedGoal(source, target, false)).toBe("unavailable");
  expect(await restoreSwitchedGoal(source, target, true)).toBe("paused");
  expect(target.state.goal).toMatchObject({
    objective: goal.objective,
    status: "paused",
    tokenBudget: 22,
  });
  expect(
    await restoreSwitchedGoal(
      { ...source, goal: { ...goal, objective: "different" } },
      target,
      true,
    ),
  ).toBe("existing");
  expect(target.state.goal?.objective).toBe(goal.objective);
});

async function fixture(parent = tmpdir()) {
  const workdir = mkdtempSync(join(parent, "profile-switch-"));
  const logger = createTestLogger();
  // Holds the record write of one thread while `release` is pending, like a slow disk.
  const writeHold: {
    agentId?: string;
    release?: Promise<void>;
    entered?: () => void;
  } = {};
  const storage = new TestStorage(join(workdir, "agents"), logger, async (path, text) => {
    if (writeHold.agentId && writeHold.release && path.includes(writeHold.agentId)) {
      writeHold.entered?.();
      await writeHold.release;
    }
    return writeFileAtomic(path, text);
  });
  await storage.initialize();
  const codex = new FakeClient("codex");
  const claude = new FakeClient("claude");
  const second = new FakeClient("codex-second");
  for (const client of [codex, second]) {
    client.catalog.models = [
      { provider: client.provider, id: "model", label: "Model", isDefault: true },
    ];
  }
  const manager = new AgentManager({
    clients: { codex, claude, "codex-second": second },
    providerDefinitions: {
      codex: { enabled: true },
      "codex-second": { enabled: true, derivedFromProviderId: "codex" },
    },
    registry: storage,
    logger,
  });
  return {
    workdir,
    storage,
    writeHold,
    codex,
    claude,
    second,
    manager,
    cleanup: () => rmSync(workdir, { recursive: true, force: true }),
  };
}

async function expectNodeAccessRefused(input: {
  manager: AgentManager;
  agentId: string;
  fingerprint: string;
}): Promise<void> {
  const { registerExecutionNodeTools } = await import("../../nodes/agent-tools.js");
  const { manager, agentId, fingerprint } = input;
  const handlers = new Map<string, (input: { nodeId: string }) => Promise<unknown>>();
  const registry = createStub<ExecutionNodeRegistry>({
    getNode: async () => ({ nodeId: "node_a", fingerprint }),
  });
  registerExecutionNodeTools((name, _config, handler) => handlers.set(name, handler), registry, {
    hostId: "srv_host",
    callerAgentId: agentId,
    resolveScope: () => manager.getAgent(agentId)?.config ?? {},
  });
  const nodeStatus = handlers.get("node_status");
  if (!nodeStatus) throw new Error("The Node status tool was not registered");
  await expect(nodeStatus({ nodeId: "node_a" })).rejects.toThrow(/not attached/);
}

test.each([
  {
    kind: "chat only",
    nodeAccess: { mode: "none" as const },
    expected: undefined,
  },
  {
    kind: "profile selection",
    nodeAccess: { mode: "selected" as const, nodeIds: ["node_a"] },
    expected: ["node_a"],
  },
  {
    kind: "profile with no overlap",
    nodeAccess: { mode: "selected" as const, nodeIds: ["node_c"] },
    expected: [],
  },
  {
    kind: "explicit empty list overrides the profile",
    nodeAccess: { mode: "selected" as const, nodeIds: ["node_a"] },
    requested: [],
    expected: [],
  },
  {
    kind: "explicit subset without a profile selection",
    nodeAccess: undefined,
    requested: ["node_b"],
    expected: ["node_b"],
  },
  {
    kind: "no selection",
    nodeAccess: undefined,
    expected: ["node_a", "node_b"],
  },
  {
    kind: "no selection after the sharing parent is deleted",
    nodeAccess: undefined,
    expected: ["node_a", "node_b"],
  },
  {
    kind: "detached helper after its caller loses the Node during provider startup",
    nodeAccess: { mode: "selected" as const, nodeIds: ["node_a"] },
    expected: [],
  },
  {
    kind: "detached helper whose caller closed and has its Node removal still being saved",
    nodeAccess: { mode: "selected" as const, nodeIds: ["node_a"] },
    expected: [],
  },
  {
    kind: "stored worker from before launch selection tracking",
    nodeAccess: undefined,
    expected: ["node_a", "node_b"],
  },
])(
  "a worker of a parent that shares its Nodes: $kind",
  async ({ kind, nodeAccess, requested, expected }) => {
    const { applyProfileNodeSelection } = await import("../create-agent/node-request.js");
    const { workdir, manager, storage, writeHold, codex, cleanup } = await fixture();
    try {
      const parent = await manager.createAgent(
        { provider: "codex", cwd: workdir, model: "model", modeId: "auto" },
        undefined,
        { workspaceId: undefined },
      );
      const pins = { node_a: "a".repeat(64), node_b: "b".repeat(64) };
      await manager.updateAgentMetadata(parent.id, {
        attachedNodeIds: ["node_a", "node_b"],
        attachedNodeFingerprints: pins,
        nodePolicy: { shareWithWorkers: true },
      });
      const detachedKinds = [
        "detached helper after its caller loses the Node during provider startup",
        "detached helper whose caller closed and has its Node removal still being saved",
      ];
      if (detachedKinds.includes(kind)) {
        let pendingRemoval: Promise<unknown> = Promise.resolve();
        codex.beforeCreateSession = async () => {
          if (kind === detachedKinds[0]) {
            await manager.updateAgentMetadata(parent.id, { attachedNodeIds: [] });
            return;
          }
          // The caller closes, then its Node removal is queued but not yet on disk when the
          // helper registers: only a read behind the queued write sees the removal.
          await manager.closeAgent(parent.id);
          const entered = new Promise<void>((resolve) => {
            writeHold.entered = resolve;
          });
          writeHold.agentId = parent.id;
          writeHold.release = new Promise((resolve) => setTimeout(resolve, 100));
          pendingRemoval = manager.updateAgentMetadata(parent.id, { attachedNodeIds: [] });
          await entered;
        };
        const { snapshot } = await createAgentCommand(
          {
            ...switchDependencies(manager, storage),
            getAgentProfiles: () => [
              {
                id: "p",
                name: "Planner",
                provider: "codex",
                model: "model",
                modeId: "auto",
                nodeAccess,
              },
            ],
            executionNodes: {
              listNodes: async () => [{ nodeId: "node_a", fingerprint: pins.node_a }],
            },
          },
          {
            kind: "mcp",
            callerAgentId: parent.id,
            profileId: "p",
            provider: "codex/model",
            title: "Detached helper",
            workspaceId: "test-workspace",
            detached: true,
            notifyOnFinish: false,
          },
        );
        expect(snapshot.createdByAgentId).toBeUndefined();
        await expectNodeAccessRefused({ manager, agentId: snapshot.id, fingerprint: pins.node_a });
        expect(snapshot.config.attachedNodeIds).toEqual(expected);
        expect(snapshot.config.attachedNodeFingerprints).toBeUndefined();
        await pendingRemoval;
        return;
      }
      const config = await applyProfileNodeSelection({
        config: {
          provider: "codex",
          cwd: workdir,
          model: "model",
          modeId: "auto",
          attachedNodeIds: requested,
          profileLaunch: { profile: { id: "p", provider: "codex", name: "Planner", nodeAccess } },
        },
        launch: {
          caller: parent,
          explicit: requested !== undefined,
          ownerApp: false,
          mayStartWithoutTools: true,
        },
        logger: createTestLogger(),
        registry: {
          listNodes: async () =>
            Object.entries(pins).map(([nodeId, fingerprint]) => ({ nodeId, fingerprint })) as never,
        },
      });
      const child = await manager.createAgent(config, undefined, {
        workspaceId: undefined,
        createdByAgentId: parent.id,
        labels: { "paseo.parent-agent-id": parent.id },
      });
      await manager.flush();
      expect(child.config.attachedNodeIds).toEqual(expected);
      expect((await storage.get(child.id))?.config?.attachedNodeIds).toEqual(expected);

      if (kind === "no selection after the sharing parent is deleted") {
        await manager.closeAgent(child.id);
        await manager.closeAgent(parent.id);
        await storage.remove(parent.id);
        const { ensureAgentLoaded } = await import("../agent-loading.js");
        const reopened = await ensureAgentLoaded(child.id, {
          agentManager: manager,
          agentStorage: storage,
          logger: createTestLogger(),
        });

        await expectNodeAccessRefused({ manager, agentId: child.id, fingerprint: pins.node_a });
        expect(reopened.config.attachedNodeIds).toEqual([]);
        expect(reopened.config.attachedNodeFingerprints).toBeUndefined();
        return;
      }

      const legacyWorker = kind === "stored worker from before launch selection tracking";
      const editedWorker = kind === "no selection";
      if (legacyWorker) {
        await manager.closeAgent(child.id);
        const saved = await storage.get(child.id);
        if (!saved) throw new Error("The worker was not saved");
        await storage.upsert({
          ...saved,
          config: {
            attachedNodeIds: ["node_a"],
            attachedNodeFingerprints: { node_a: pins.node_a },
          },
        });
      } else if (editedWorker) {
        await manager.updateAgentMetadata(child.id, { attachedNodeIds: ["node_a"] });
      }

      // The supervisor can share a newly attached Node with default workers.
      const expanded = ["node_a", "node_b", "node_c"];
      const afterSharing = legacyWorker || editedWorker ? expanded : expected;
      await manager.updateAgentMetadata(parent.id, {
        attachedNodeIds: expanded,
        attachedNodeFingerprints: { ...pins, node_c: "c".repeat(64) },
        nodePolicy: { shareWithWorkers: true },
      });
      if (!legacyWorker) {
        expect(manager.getAgent(child.id)?.config.attachedNodeIds).toEqual(afterSharing);
        await manager.closeAgent(child.id);
        await manager.updateAgentMetadata(parent.id, { nodePolicy: { shareWithWorkers: true } });
      }
      expect((await storage.get(child.id))?.config?.attachedNodeIds).toEqual(afterSharing);
    } finally {
      await manager.flush();
      cleanup();
    }
  },
);

test("a thread that never chose shares its Nodes with workers, and an explicit Off stays Off", async () => {
  const { sharedWorkerBinding } = await import("../node-sharing.js");
  const parent = {
    attachedNodeIds: ["node_a"],
    attachedNodeFingerprints: { node_a: "a".repeat(64) },
  };
  expect(sharedWorkerBinding(parent, {})?.attachedNodeIds).toEqual(["node_a"]);
  expect(
    sharedWorkerBinding(
      { ...parent, nodePolicy: { independent: false, shareWithWorkers: false } },
      {},
    ),
  ).toBeNull();
  // A worker launched with its own selection keeps it.
  expect(sharedWorkerBinding(parent, { nodeSelectionAtCreate: true })).toBeNull();
});

test.each([
  { configured: undefined, runtime: "high" },
  { configured: "high", runtime: null },
  { configured: "high", runtime: "low" },
])(
  "coordinator preserves configured thinking $configured over runtime $runtime",
  async ({ configured, runtime }) => {
    const { workdir, storage, manager, codex, second, cleanup } = await fixture();
    try {
      codex.runtimeThinkingOptionId = runtime;
      second.runtimeThinkingOptionId = "low";
      second.catalog = {
        models: [
          {
            provider: "codex-second",
            id: "model",
            label: "Model",
            isDefault: true,
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "low", label: "Low" },
            ],
          },
        ],
        modes: [{ id: "acceptEdits", label: "Accept File Edits" }],
      };
      const agent = await manager.createAgent(
        { provider: "codex", cwd: workdir, modeId: "acceptEdits", thinkingOptionId: configured },
        undefined,
        { workspaceId: undefined },
      );
      await manager.flush();
      const result = await switchAgentProfileCommand(
        {
          agentManager: manager,
          agentStorage: storage,
          logger: createTestLogger(),
          getAgentProfiles: () => [
            { id: "target", name: "Target", provider: "codex-second", thinkingOptionId: "low" },
          ],
          providerSnapshotManager: {
            async listModels() {
              return [];
            },
            async resolveCreateConfig(
              input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
            ) {
              return { modeId: input.requestedMode, featureValues: input.featureValues };
            },
            async *readSessionHistory() {},
          },
        },
        {
          agentId: agent.id,
          provider: "codex-second",
          explanation: "Continue work",
        },
        { includeResult: true },
      );
      const scenario = JSON.stringify({ configured: configured ?? null, runtime });
      expect(result.outcome, scenario).toBe("switched");
      expect(second.created[0]?.thinkingOptionId, scenario).toBe(configured);
      expect(manager.getAgent(agent.id)?.config.thinkingOptionId, scenario).toBe(configured);
      expect(manager.getAgent(agent.id)?.runtimeInfo?.thinkingOptionId, scenario).toBe("low");
      await manager.flush();
      expect((await storage.get(agent.id))?.config?.thinkingOptionId ?? null, scenario).toBe(
        configured ?? null,
      );
      await manager.closeAgent(agent.id);
    } finally {
      cleanup();
    }
  },
);

test("an unloaded stored-unset mode preserves the known effective permission mode", async () => {
  const { workdir, storage, manager, second, cleanup } = await fixture();
  const reader = new AgentManager({
    clients: { "codex-second": second },
    registry: storage,
    providerDefinitions: {
      codex: { enabled: true },
      "codex-second": { enabled: true, derivedFromProviderId: "codex" },
    },
    logger: createTestLogger(),
  });
  try {
    const binding = {
      attachedNodeIds: ["node-m5"],
      attachedNodeFingerprints: { "node-m5": "a".repeat(64) },
      primaryNodeId: "node-m5",
      hostExcluded: true,
    };
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, thinkingOptionId: "high", ...binding },
      undefined,
      { workspaceId: undefined },
    );
    await manager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    if (!record) throw new Error("Missing source record");
    expect(record.config?.modeId).toBeUndefined();
    await storage.upsert({ ...record, lastModeId: "acceptEdits" });
    second.catalog = {
      models: [
        {
          provider: "codex-second",
          id: "model",
          label: "Model",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
      modes: [
        { id: "acceptEdits", label: "Accept File Edits" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
    };
    const result = await switchAgentProfileCommand(
      {
        agentManager: reader,
        agentStorage: storage,
        logger: createTestLogger(),
        getAgentProfiles: () => [
          {
            // No permission setting of its own, so the thread keeps its known effective mode.
            id: "target",
            name: "Target",
            provider: "codex-second",
            thinkingOptionId: "high",
          },
        ],
        providerSnapshotManager: {
          async listModels() {
            return [];
          },
          async resolveCreateConfig(
            input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
          ) {
            return { modeId: input.requestedMode, featureValues: input.featureValues };
          },
          async *readSessionHistory(): AsyncGenerator<AgentStreamEvent> {
            yield {
              type: "timeline",
              provider: "codex",
              item: { type: "user_message", text: "Keep this work" },
            };
          },
        },
      },
      {
        agentId: agent.id,
        provider: "codex-second",
        profileId: "target",
        explanation: "Continue work",
      },
      { includeResult: true },
    );
    expect(result).toMatchObject({ outcome: "switched", modeId: "acceptEdits" });
    expect(second.created[0]?.modeId).toBe("acceptEdits");
    await reader.flush();
    expect((await storage.get(agent.id))?.config?.modeId).toBe("acceptEdits");
    expect(reader.getAgent(agent.id)?.config).toMatchObject(binding);
    expect((await storage.get(agent.id))?.config).toMatchObject(binding);
    await reader.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  {
    scenario: "unknown-mode",
    provider: "codex-second",
    sourceMode: undefined,
    targetMode: "default",
    thinking: "high",
    runtimeThinking: undefined,
    providerCalls: 1,
  },
  {
    scenario: "unsupported-mode",
    provider: "codex-second",
    sourceMode: "acceptEdits",
    targetMode: "default",
    thinking: "high",
    runtimeThinking: undefined,
    providerCalls: 1,
  },
  {
    scenario: "cross-family",
    provider: "claude",
    sourceMode: "acceptEdits",
    targetMode: "default",
    thinking: "high",
    runtimeThinking: undefined,
    providerCalls: 0,
  },
  {
    scenario: "unsupported-thinking",
    provider: "codex-second",
    sourceMode: "acceptEdits",
    targetMode: "acceptEdits",
    thinking: "unsupported",
    runtimeThinking: "low",
    providerCalls: 1,
  },
])(
  "coordinator refuses $scenario before mode admission without changing the source",
  async ({ provider, sourceMode, targetMode, thinking, runtimeThinking, providerCalls }) => {
    const { workdir, storage, manager, codex, second, claude, cleanup } = await fixture();
    try {
      const targetClient = provider === "claude" ? claude : second;
      codex.runtimeThinkingOptionId = runtimeThinking;
      targetClient.catalog = {
        models: [
          {
            provider: targetClient.provider,
            id: "model",
            label: "Model",
            isDefault: true,
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "low", label: "Low" },
            ],
          },
        ],
        modes: [{ id: targetMode, label: "Target mode" }],
      };
      const agent = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          thinkingOptionId: thinking,
          modeId: sourceMode,
        },
        undefined,
        { workspaceId: undefined },
      );
      await manager.appendTimelineItem(agent.id, { type: "user_message", text: "Keep this work" });
      await manager.appendJournal(agent.id, { entryId: randomUUID(), text: "Keep this decision" });
      await manager.flush();
      const before = await storage.get(agent.id);
      const config = structuredClone(agent.config);
      const session = agent.session;
      const timeline = await manager.getTimelineRows(agent.id);
      const journal = await manager.readJournal(agent.id);
      let admissionCalls = 0;
      let catalogCalls = 0;
      let closes = 0;
      codex.sessions[0]!.beforeClose = async () => {
        closes += 1;
      };
      targetClient.beforeCatalog = async () => {
        catalogCalls += 1;
      };
      const result = await switchAgentProfileCommand(
        {
          agentManager: manager,
          agentStorage: storage,
          logger: createTestLogger(),
          providerSnapshotManager: {
            async listModels() {
              return [];
            },
            async resolveCreateConfig(
              input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
            ) {
              admissionCalls += 1;
              return {
                modeId: resolveAndValidateCreateAgentMode({
                  requestedMode: input.requestedMode,
                  targetProvider: input.provider,
                  parent: input.parent,
                  unattended: input.unattended,
                  availableModes: targetClient.catalog.modes.map((mode) => mode.id),
                  targetUnattendedMode: undefined,
                }),
                featureValues: input.featureValues,
              };
            },
            async *readSessionHistory() {},
          },
        },
        { agentId: agent.id, provider: targetClient.provider, explanation: "Move approved work" },
        { includeResult: true },
      );
      expect(result).toMatchObject({ outcome: "refused", refusalCode: "incompatible-target" });
      expect(admissionCalls).toBe(0);
      expect(catalogCalls).toBe(providerCalls);
      expect(targetClient.availabilityCalls).toBe(providerCalls);
      expect(targetClient.created).toEqual([]);
      expect(closes).toBe(0);
      expect(manager.getAgent(agent.id)?.session).toBe(session);
      expect(manager.getAgent(agent.id)?.config).toEqual(config);
      expect(manager.getAgent(agent.id)?.provider).toBe("codex");
      expect(await manager.getTimelineRows(agent.id)).toEqual(timeline);
      expect(await manager.readJournal(agent.id)).toEqual(journal);
      await manager.flush();
      expect(await storage.get(agent.id)).toEqual(before);
      await manager.closeAgent(agent.id);
    } finally {
      cleanup();
    }
  },
);

test("coordinator switching keeps ordinary unset thinking and the current permission mode", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.features = [{ type: "toggle", id: "fast", label: "Fast", value: true }];
    second.features = structuredClone(codex.features);
    second.catalog = {
      models: [
        {
          provider: "codex-second",
          id: "model",
          label: "Model",
          isDefault: true,
          thinkingOptions: [
            { id: "high", label: "High" },
            { id: "low", label: "Low" },
          ],
        },
      ],
      modes: [
        { id: "bypassPermissions", label: "Bypass" },
        { id: "acceptEdits", label: "Accept File Edits" },
      ],
    };
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [
        {
          id: "target",
          name: "Target",
          provider: "codex-second",
          model: "model",
          // No permission setting of its own, so the thread keeps its current mode. A switch
          // never applies the target profile's Node selection.
          nodeAccess: { mode: "selected", nodeIds: ["node-other"] },
        },
      ],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    const nodeBinding = {
      attachedNodeIds: ["node-m5"],
      attachedNodeFingerprints: { "node-m5": "a".repeat(64) },
      primaryNodeId: "node-m5",
      hostExcluded: true,
    };
    for (const modeId of ["bypassPermissions", "acceptEdits"]) {
      const agent = await manager.createAgent(
        { provider: "codex", cwd: workdir, modeId: "bypassPermissions", ...nodeBinding },
        undefined,
        { workspaceId: undefined },
      );
      if (modeId === "acceptEdits") await manager.setAgentMode(agent.id, modeId);
      const result = await switchAgentProfileCommand(
        dependencies,
        {
          agentId: agent.id,
          provider: "codex-second",
          profileId: "target",
          explanation: "Continue on the second account",
        },
        { includeResult: true },
      );
      expect(result.outcome).toBe("switched");
      // The thread's Nodes are the thread's, not the account's: a switch keeps them, pins too.
      expect(manager.getAgent(agent.id)?.config).toMatchObject(nodeBinding);
      expect(second.created.at(-1)).toMatchObject({ modeId, featureValues: { fast: true } });
      expect(second.created.at(-1)?.thinkingOptionId).toBeUndefined();
      expect(manager.getAgent(agent.id)?.config.thinkingOptionId).toBeUndefined();
      await manager.flush();
      expect((await storage.get(agent.id))?.config?.thinkingOptionId ?? null).toBeNull();
      await manager.closeAgent(agent.id);
    }
  } finally {
    cleanup();
  }
});

test("switch preparation preserves effective settings over target profile defaults or refuses before mutation", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    const preserved = {
      modeId: "bypassPermissions",
      thinkingOptionId: "high",
      featureValues: { fast: true, quality: "high" },
    };
    codex.features = [
      { type: "toggle", id: "fast", label: "Fast", value: true },
      {
        type: "select",
        id: "quality",
        label: "Quality",
        value: "high",
        options: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      },
    ];
    second.features = structuredClone(codex.features);
    second.catalog = {
      models: [
        {
          provider: "codex-second",
          id: "model",
          label: "Model",
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
      modes: [],
    };
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        ...preserved,
        featureValues: { fast: null, quality: null },
      },
      undefined,
      { workspaceId: undefined },
    );
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [
        {
          id: "target",
          name: "Target defaults",
          provider: "codex-second",
          model: "model",
          modeId: "default",
          thinkingOptionId: "low",
          featureValues: { fast: false, quality: "low" },
        },
      ],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          expect(input.requestedMode).toBe(preserved.modeId);
          expect(input.featureValues).toEqual(preserved.featureValues);
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    const target = {
      agentId: agent.id,
      provider: "codex-second",
      explanation: "Continue on the second account",
    };
    await expect(switchAgentProfileCommand(dependencies, target)).rejects.toMatchObject({
      code: "incompatible-target",
    });
    expect(second.created).toEqual([]);
    expect((await storage.get(agent.id))?.profileSwitches ?? []).toEqual([]);
    second.catalog.modes = [{ id: "bypassPermissions", label: "Bypass" }];
    expect(
      await switchAgentProfileCommand(
        dependencies,
        { ...target, dryRun: true },
        { includeResult: true },
      ),
    ).toEqual({
      agentId: agent.id,
      outcome: "refused",
      error: expect.any(String),
      preview: { sourceEligible: true, targetChecked: false },
    });
    expect(second.created).toEqual([]);
    await switchAgentProfileCommand(dependencies, target);
    expect(second.created[0]).toMatchObject(preserved);
    // Coordinator requests never infer permission equivalence across provider families.
    await expect(
      switchAgentProfileCommand(dependencies, {
        ...target,
        provider: "claude",
        profileId: undefined,
      }),
    ).rejects.toMatchObject({ code: "incompatible-target" });
    expect(manager.getAgent(agent.id)?.provider).toBe("codex-second");
    // App switches carry no explanation and keep switching across provider families.
    await switchAgentProfileCommand(
      {
        ...dependencies,
        providerSnapshotManager: {
          async listModels() {
            return [];
          },
          async resolveCreateConfig() {
            return { modeId: undefined, featureValues: undefined };
          },
          async *readSessionHistory() {},
        },
      },
      { agentId: agent.id, provider: "claude" },
    );
    expect(manager.getAgent(agent.id)?.provider).toBe("claude");
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test("the owner's account switch keeps each setting the destination offers and names the rest", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    const fast: AgentFeature = { type: "toggle", id: "fast", label: "Fast", value: true };
    const chrome: AgentFeature = { type: "toggle", id: "chrome", label: "Browser", value: true };
    const sandbox = { sandbox_mode: "workspace-write" };
    const modes = [
      { id: "default", label: "Always ask" },
      { id: "bypassPermissions", label: "Bypass" },
    ];
    codex.features = [fast, chrome];
    codex.catalog.modes = modes;
    second.features = [{ ...fast, value: false }];
    second.catalog.modes = modes;
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        modeId: "bypassPermissions",
        providerOptions: sandbox,
      },
      undefined,
      { workspaceId: undefined },
    );
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    const lastMarker = async () => (await storage.get(agent.id))?.profileSwitches?.at(-1)?.marker;

    // The owner sets Always ask while the move is reading the new account: the move is refused,
    // not started in the mode it read first.
    second.beforeCatalog = async () => {
      second.beforeCatalog = undefined;
      await manager.setAgentMode(agent.id, "default");
    };
    await expect(
      switchAgentProfileCommand(dependencies, {
        agentId: agent.id,
        provider: "codex-second",
        model: "model",
      }),
    ).rejects.toMatchObject({ code: "source-changed" });
    expect(second.created).toEqual([]);
    await manager.setAgentMode(agent.id, "bypassPermissions");

    // The app's selector sends the account and model only: no profile, no explanation.
    await switchAgentProfileCommand(dependencies, {
      agentId: agent.id,
      provider: "codex-second",
      model: "model",
    });
    // The thread's own sandbox goes with its mode.
    expect(second.created[0]).toMatchObject({
      modeId: "bypassPermissions",
      providerOptions: sandbox,
    });
    // Browser access is not offered there, so it is not carried and the marker says so.
    expect(second.created[0]?.featureValues).toEqual({ fast: true });
    expect((await lastMarker())?.settingsNotKept).toEqual([
      { kind: "feature", id: "chrome", label: "Browser" },
    ]);

    // An account without the thread's permission mode still takes the thread, on its own default.
    codex.catalog.modes = [modes[0]];
    await switchAgentProfileCommand(dependencies, {
      agentId: agent.id,
      provider: "codex",
      model: "model",
    });
    expect(codex.created.at(-1)?.modeId).toBeUndefined();
    // Browser access was not on when the thread came back, so coming back does not turn it on.
    expect(codex.created.at(-1)?.featureValues).not.toHaveProperty("chrome", true);
    expect((await lastMarker())?.settingsNotKept).toEqual([
      { kind: "mode", id: "bypassPermissions" },
    ]);
    await manager.closeAgent(agent.id);

    // A read-only thread is not moved onto an account whose default could write.
    const readOnly = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "model", modeId: "read-only" },
      undefined,
      { workspaceId: undefined },
    );
    await expect(
      switchAgentProfileCommand(dependencies, {
        agentId: readOnly.id,
        provider: "codex-second",
        model: "model",
      }),
    ).rejects.toMatchObject({ code: "incompatible-target" });
    // Nor onto another provider, whose default mode would apply.
    await expect(
      switchAgentProfileCommand(dependencies, { agentId: readOnly.id, provider: "claude" }),
    ).rejects.toMatchObject({ code: "incompatible-target" });
    expect(manager.getAgent(readOnly.id)?.provider).toBe("codex");
    await manager.closeAgent(readOnly.id);
  } finally {
    cleanup();
  }
});

test("a switch takes the named profile's model and settings even when the request names another model", async () => {
  const { workdir, storage, codex, second, manager, cleanup } = await fixture();
  try {
    codex.features = [
      {
        type: "select",
        id: "service_tier",
        label: "Service tier",
        value: "fast",
        options: [
          { id: "standard", label: "Standard" },
          { id: "fast", label: "Fast" },
        ],
      },
      { type: "toggle", id: "chrome", label: "Chrome", value: false },
    ];
    // Target model (gpt-5.3-codex) does not offer service_tier, only chrome.
    second.features = [{ type: "toggle", id: "chrome", label: "Chrome", value: false }];
    second.catalog = {
      models: [
        {
          provider: "codex-second",
          id: "gpt-5.3-codex",
          label: "GPT-5.3 Codex",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          provider: "codex-second",
          id: "gpt-5.4",
          label: "GPT-5.4",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
      ],
      modes: [
        { id: "bypassPermissions", label: "Bypass" },
        { id: "default", label: "Default" },
      ],
    };
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "gpt-5.4",
        modeId: "bypassPermissions",
        thinkingOptionId: "high",
        featureValues: { service_tier: "fast", chrome: false },
      },
      undefined,
      { workspaceId: undefined },
    );
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [
        {
          id: "openai-max-planner",
          name: "OpenAI Max Planner",
          provider: "codex-second",
          model: "gpt-5.3-codex",
          modeId: "default",
          thinkingOptionId: "low",
          featureValues: { chrome: true },
        },
      ],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };

    // A strict account move without a profile refuses when the target lacks service_tier.
    await expect(
      switchAgentProfileCommand(dependencies, {
        agentId: agent.id,
        provider: "codex-second",
        explanation: "Plain account move",
        strictFeatures: true,
      }),
    ).rejects.toMatchObject({ code: "incompatible-target" });

    // A thread on a profile runs with that profile's settings: its thinking ("low"), its mode
    // ("default") and its chrome; service_tier, which the target model lacks, is dropped.
    await switchAgentProfileCommand(dependencies, {
      agentId: agent.id,
      provider: "codex-second",
      profileId: "openai-max-planner",
      model: "gpt-5.4",
      explanation: "Switch to planner profile",
    });
    expect(second.created[0]).toMatchObject({
      model: "gpt-5.3-codex",
      modeId: "default",
      thinkingOptionId: "low",
      featureValues: { chrome: true },
    });
    expect(second.created[0]?.featureValues).not.toHaveProperty("service_tier");
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

const NAMED_SWITCH_ROWS: Array<{
  name: string;
  threadMode: string;
  profileMode: string | undefined;
  profileId: string | undefined;
  profileFeatureValues?: Record<string, boolean>;
  agentAsks: boolean;
  /** A feature outside the access table that only the target model offers. */
  unknownTargetFeature?: boolean;
  /** The thread was started by an agent in this mode; the owner asks for the switch. */
  creatorMode?: string;
  /** The request comes from a separate agent in this mode. */
  callerMode?: string;
  ordinary?: boolean;
  preservesOmittedSettings?: boolean;
  expected: string | "refused";
}> = [
  {
    name: "a profile that asks first narrows a thread with full access",
    threadMode: "full-access",
    profileMode: "auto",
    profileId: "planner",
    agentAsks: false,
    expected: "auto",
  },
  {
    name: "an ordinary owner switch can widen a thread without a creator or caller",
    threadMode: "auto",
    profileMode: "full-access",
    profileId: "planner",
    agentAsks: false,
    ordinary: true,
    expected: "full-access",
  },
  {
    name: "an ordinary owner switch retains settings omitted by the profile",
    threadMode: "auto",
    profileMode: undefined,
    profileId: "planner",
    agentAsks: false,
    ordinary: true,
    preservesOmittedSettings: true,
    expected: "auto",
  },
  {
    name: "an automatic move with no profile keeps everything",
    threadMode: "full-access",
    profileMode: "auto",
    profileId: undefined,
    agentAsks: false,
    expected: "full-access",
  },
  {
    name: "a target feature outside the access table that neither side sets refuses",
    threadMode: "auto",
    profileMode: "auto",
    profileId: "planner",
    agentAsks: false,
    unknownTargetFeature: true,
    expected: "refused",
  },
  {
    name: "an ordinary owner switch cannot exceed the creator's access",
    threadMode: "auto",
    profileMode: "full-access",
    profileId: "planner",
    agentAsks: false,
    creatorMode: "auto",
    ordinary: true,
    expected: "refused",
  },
  {
    name: "an ordinary owner switch cannot exceed the requesting agent's access",
    threadMode: "auto",
    profileMode: "full-access",
    profileId: "planner",
    agentAsks: false,
    callerMode: "auto",
    ordinary: true,
    expected: "refused",
  },
  {
    name: "the creator ceiling checks a saved feature when the target lists none",
    threadMode: "auto",
    profileMode: "auto",
    profileId: "planner",
    profileFeatureValues: { chrome: true },
    agentAsks: false,
    creatorMode: "auto",
    ordinary: true,
    expected: "refused",
  },
  {
    name: "a thread may not widen itself through a switch",
    threadMode: "auto",
    profileMode: "full-access",
    profileId: "planner",
    agentAsks: true,
    expected: "refused",
  },
];

async function expectedNamedSwitchRefusal(input: {
  row: (typeof NAMED_SWITCH_ROWS)[number];
  manager: AgentManager;
  agentId: string;
  callerAgentId: string | undefined;
  serverId: string;
}) {
  const { row, manager, agentId, callerAgentId, serverId } = input;
  if (row.expected !== "refused") return null;
  if (row.unknownTargetFeature) return { code: "unknown-setting" };
  const message = await manager.profileSwitchCeilingRefusal({
    agentId,
    callerAgentId: row.agentAsks ? agentId : callerAgentId,
    next: { modeId: row.profileMode ?? null, featureValues: row.profileFeatureValues ?? {} },
    serverId,
  });
  expect(message).toEqual(expect.any(String));
  return { code: "incompatible-target", message };
}

test.each(NAMED_SWITCH_ROWS)("named-profile switch: $name", async (row) => {
  const { workdir, storage, codex, second, manager, cleanup } = await fixture();
  try {
    const modes = [
      { id: "auto", label: "Auto" },
      { id: "full-access", label: "Full access" },
    ];
    second.catalog = { ...second.catalog, modes };
    if (row.preservesOmittedSettings) {
      second.catalog.models = [
        {
          provider: second.provider,
          id: "model",
          label: "Model",
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ];
      codex.features = [{ type: "toggle", id: "chrome", label: "Chrome", value: false }];
      second.features = [{ type: "toggle", id: "chrome", label: "Chrome", value: true }];
    }
    if (row.unknownTargetFeature)
      second.features = [{ type: "toggle", id: "made_up_feature", label: "Made up", value: true }];
    const supervisorMode = row.creatorMode ?? row.callerMode;
    const supervisor = supervisorMode
      ? await manager.createAgent(
          { provider: "codex", cwd: workdir, model: "model", modeId: supervisorMode },
          undefined,
          { workspaceId: undefined },
        )
      : null;
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        modeId: row.threadMode,
        ...(row.preservesOmittedSettings
          ? { thinkingOptionId: "high", featureValues: { chrome: false } }
          : {}),
      },
      undefined,
      { workspaceId: undefined, createdByAgentId: row.creatorMode ? supervisor?.id : undefined },
    );
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [
        {
          id: "planner",
          name: "Planner",
          provider: "codex-second",
          model: "model",
          featureValues: row.profileFeatureValues,
          ...(row.profileMode ? { modeId: row.profileMode } : {}),
        },
      ],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    const serverId = "server-under-test";
    const callerAgentId = row.callerMode ? supervisor?.id : undefined;
    const refusal = await expectedNamedSwitchRefusal({
      row,
      manager,
      agentId: agent.id,
      callerAgentId,
      serverId,
    });
    const switching = switchAgentProfileCommand(
      dependencies,
      {
        agentId: agent.id,
        provider: "codex-second",
        ...(row.profileId ? { profileId: row.profileId } : {}),
        ...(row.ordinary ? {} : { explanation: row.name }),
      },
      {
        serverId,
        ...(row.agentAsks ? { actor: { kind: "agent" as const, id: agent.id } } : {}),
        ...(row.ordinary ? { actor: { kind: "principal" as const, id: "owner" } } : {}),
        callerAgentId,
      },
    );
    if (refusal) {
      await expect(switching).rejects.toMatchObject(refusal);
      expect(second.created).toHaveLength(0);
    } else {
      await switching;
      expect(second.created[0]?.modeId).toBe(row.expected);
      if (row.preservesOmittedSettings) {
        expect(second.created[0]).toMatchObject({
          thinkingOptionId: "high",
          featureValues: { chrome: false },
        });
      }
    }
    await manager.closeAgent(agent.id).catch(() => undefined);
  } finally {
    cleanup();
  }
});

test("batch candidates use workspace membership and exact source account", () => {
  const agents = [
    { id: "selected", provider: "source", workspaceId: "one" },
    { id: "other-account", provider: "other", workspaceId: "one" },
    { id: "same-project", provider: "source", workspaceId: "two" },
    { id: "other-project", provider: "source", workspaceId: "three" },
    { id: "unassigned", provider: "source" },
  ];
  const workspaces = [
    { workspaceId: "one", projectId: "project" },
    { workspaceId: "two", projectId: "project" },
    { workspaceId: "three", projectId: "other" },
  ];
  expect(
    selectProfileSwitchCandidates({
      agents,
      workspaces,
      selection: { sourceProvider: "source", workspaceId: "one" },
    }),
  ).toEqual(["selected"]);
  expect(
    selectProfileSwitchCandidates({
      agents,
      workspaces,
      selection: { sourceProvider: "source", projectId: "project" },
    }),
  ).toEqual(["selected", "same-project"]);
  expect(() =>
    selectProfileSwitchCandidates({ agents, workspaces, selection: { sourceProvider: "source" } }),
  ).toThrow("exactly one");
});

test("an eligible switch preview leaves sessions, history, journal and timeline unchanged", async () => {
  const { workdir, storage, codex, second, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Review work" },
      undefined,
      {
        workspaceId: undefined,
      },
    );
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "Keep this work" });
    await manager.appendJournal(agent.id, { entryId: randomUUID(), text: "Approved scope" });
    await manager.flush();
    const before = await storage.get(agent.id);
    expect(before?.persistence).toMatchObject({ provider: "codex" });
    const timeline = await manager.getTimelineRows(agent.id);
    const journal = await manager.readJournal(agent.id);
    const filesBefore = readdirSync(workdir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        join(entry.parentPath, entry.name),
        readFileSync(join(entry.parentPath, entry.name), "utf8"),
      ]);
    let runtimeStarts = 0;
    second.beforeCatalog = async () => {
      runtimeStarts += 1;
      await second.createSession({ provider: "codex-second", cwd: workdir });
    };
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig() {
          return { modeId: undefined, featureValues: undefined };
        },
        async *readSessionHistory() {},
      },
    };
    const target = {
      agentId: agent.id,
      provider: "codex-second",
      explanation: "Move the approved work",
    };
    const options = {
      includeResult: true as const,
      actor: { kind: "agent" as const, id: agent.id },
    };
    const preview = await switchAgentProfileCommand(
      dependencies,
      { ...target, dryRun: true },
      options,
    );
    expect(runtimeStarts).toBe(0);
    // A dry run reports source eligibility only, with no settings that could pass for the target's.
    expect(preview).toEqual({
      agentId: agent.id,
      outcome: "refused",
      error: expect.any(String),
      preview: { sourceEligible: true, targetChecked: false },
    });
    expect(
      await switchAgentProfileCommand(
        dependencies,
        { ...target, dryRun: true },
        {
          ...options,
          validateScope: async () => {
            throw new Error("Outside the selection");
          },
        },
      ),
    ).toEqual({
      agentId: agent.id,
      outcome: "refused",
      error: "Outside the selection",
      refusalCode: "out-of-scope",
      preview: { sourceEligible: false, targetChecked: false },
    });
    expect(second.created).toEqual([]);
    const unloadedManager = new AgentManager({
      clients: { codex, "codex-second": second },
      registry: storage,
      logger: createTestLogger(),
    });
    expect(unloadedManager.getAgent(agent.id)).toBeNull();
    const unloadedPreview = await switchAgentProfileCommand(
      {
        ...dependencies,
        agentManager: unloadedManager,
        providerSnapshotManager: {
          ...dependencies.providerSnapshotManager,
          async *readSessionHistory() {
            runtimeStarts += 1;
            await codex.resumeSession({ provider: "codex", sessionId: agent.id });
            yield { type: "user_message" as const, text: "Saved history" };
          },
        },
      },
      { ...target, dryRun: true },
      options,
    );
    expect(unloadedPreview).toMatchObject({ preview: { sourceEligible: true } });
    expect(runtimeStarts).toBe(0);
    expect(codex.resumed).toEqual([]);
    const restrictedPreview = await switchAgentProfileCommand(
      {
        ...dependencies,
        getAgentProfiles: () => [
          {
            id: "restricted",
            name: "Restricted skills",
            provider: "codex",
            model: "model",
            skillPolicy: { mode: "inherit" as const, include: [], exclude: ["excluded-skill"] },
          },
        ],
      },
      { ...target, provider: "codex", profileId: "restricted", dryRun: true },
      options,
    );
    expect(codex.created).toHaveLength(1);
    expect(second.created).toEqual([]);
    expect(restrictedPreview).toMatchObject({
      preview: { sourceEligible: true, targetChecked: false },
    });
    await manager.flush();
    expect(codex.created).toHaveLength(1);
    expect(second.created).toEqual([]);
    expect(await storage.get(agent.id)).toEqual(before);
    expect(await manager.readJournal(agent.id)).toEqual(journal);
    expect(await manager.getTimelineRows(agent.id)).toEqual(timeline);
    const filesAfter = readdirSync(workdir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        join(entry.parentPath, entry.name),
        readFileSync(join(entry.parentPath, entry.name), "utf8"),
      ]);
    expect(filesAfter).toEqual(filesBefore);
    second.beforeCatalog = undefined;
    expect(
      await switchAgentProfileCommand(dependencies, { ...target, dryRun: false }, options),
    ).toMatchObject({ outcome: "switched" });
    const afterJournal = await manager.readJournal(agent.id);
    expect(afterJournal).toHaveLength(2);
    expect(JSON.parse(afterJournal[1]?.machineContext ?? "null")).toMatchObject({
      actor: options.actor,
      reason: target.explanation,
      from: "codex",
      to: "codex-second",
    });
    storage.journalError = new Error("Journal unavailable");
    expect(
      await switchAgentProfileCommand(
        dependencies,
        { ...target, provider: "codex", dryRun: false },
        options,
      ),
    ).toMatchObject({ outcome: "switched", provider: "codex", auditError: "Journal unavailable" });
    expect(manager.getAgent(agent.id)?.provider).toBe("codex");
    storage.journalError = null;
    expect(second.created).toHaveLength(1);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test("a restriction queued during history writing applies to the replacement session", async () => {
  const { workdir, storage, codex, second, manager, cleanup } = await fixture();
  const writing = Promise.withResolvers<void>();
  const finishWriting = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const finishClosing = Promise.withResolvers<void>();
  try {
    second.catalog = {
      models: second.catalog.models,
      modes: [{ id: "bypassPermissions", label: "Bypass" }],
    };
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "bypassPermissions" },
      undefined,
      { workspaceId: undefined },
    );
    const sourceSession = codex.sessions[0]!;
    sourceSession.beforeClose = async () => {
      closing.resolve();
      await finishClosing.promise;
    };
    storage.switchHistory.beforeWrite = async () => {
      writing.resolve();
      await finishWriting.promise;
    };
    const switched = switchAgentProfileCommand(
      {
        agentManager: manager,
        agentStorage: storage,
        logger: createTestLogger(),
        providerSnapshotManager: {
          async listModels() {
            return [];
          },
          async resolveCreateConfig() {
            return { modeId: "bypassPermissions", featureValues: undefined };
          },
          async *readSessionHistory() {},
        },
      },
      { agentId: agent.id, provider: "codex-second", explanation: "Continue elsewhere" },
    );
    await writing.promise;
    const restriction = manager.setAgentMode(agent.id, "default");
    finishWriting.resolve();
    await closing.promise;
    finishClosing.resolve();
    await switched;
    await restriction;
    expect(manager.getAgent(agent.id)?.currentModeId).toBe("default");
    expect(await second.sessions[0]?.getCurrentMode()).toBe("default");
    expect(await sourceSession.getCurrentMode()).toBe("bypassPermissions");
    await manager.closeAgent(agent.id);
  } finally {
    finishWriting.resolve();
    finishClosing.resolve();
    cleanup();
  }
});

test.each([false, true])(
  "a settings change during target resolution refuses the switch before replacement (structured: %s)",
  async (structured) => {
    const { workdir, storage, codex, manager, cleanup } = await fixture();
    try {
      codex.catalog = {
        models: codex.catalog.models,
        modes: [{ id: "default", label: "Default" }],
      };
      const agent = await manager.createAgent(
        { provider: "codex", cwd: workdir, modeId: "default" },
        undefined,
        { workspaceId: undefined },
      );
      const attempt = switchAgentProfileCommand(
        {
          agentManager: manager,
          agentStorage: storage,
          logger: createTestLogger(),
          providerSnapshotManager: {
            async listModels() {
              return [];
            },
            async resolveCreateConfig() {
              await manager.setAgentMode(agent.id, "bypassPermissions");
              return { modeId: "default", featureValues: undefined };
            },
            async *readSessionHistory() {},
          },
        },
        { agentId: agent.id, provider: "codex", explanation: "Continue elsewhere" },
        { includeResult: structured },
      );
      if (structured) {
        await expect(attempt).resolves.toMatchObject({
          outcome: "refused",
          modeId: "default",
          refusalCode: "source-changed",
        });
      } else {
        await expect(attempt).rejects.toMatchObject({ code: "source-changed" });
      }
      expect(codex.created).toHaveLength(1);
      expect(manager.getAgent(agent.id)?.config.modeId).toBe("bypassPermissions");
      expect((await storage.get(agent.id))?.profileSwitches ?? []).toEqual([]);
      await manager.closeAgent(agent.id);
    } finally {
      cleanup();
    }
  },
);

test("a thread brought in from a folder keeps its hold and asking mode across a switch", async () => {
  const { workdir, claude, manager, cleanup } = await fixture();
  try {
    const hold = { since: "2026-12-08T00:00:00.000Z", modeId: "default" };
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "default", importHold: hold },
      undefined,
      { workspaceId: undefined },
    );
    const switchTo = (modeId: string) =>
      manager.switchAgentProfile(agent.id, {
        config: { provider: "claude", cwd: workdir, modeId },
        reason: "quota",
        carriedContextChars: 0,
      });
    // Only the owner's own app may move it to another account, even one that can keep asking.
    claude.catalog = { models: [], modes: [{ id: "default", label: "Always Ask" }] };
    await expect(switchTo("default")).rejects.toThrow(/owner's own app/);
    expect(manager.getAgent(agent.id)?.provider).toBe("codex");
    // A target that cannot keep asking before it acts is refused, even for the owner.
    claude.catalog = { models: [], modes: [{ id: "bypassPermissions", label: "Bypass" }] };
    await expect(
      manager.runAsOwnerApp(agent.id, () => switchTo("bypassPermissions")),
    ).rejects.toThrow(/must keep asking/);
    // Otherwise the hold and its mode go with the thread, whatever the target profile says.
    claude.catalog = { models: [], modes: [{ id: "default", label: "Always Ask" }] };
    const switched = await manager.runAsOwnerApp(agent.id, () => switchTo("bypassPermissions"));
    expect(switched.config).toMatchObject({ importHold: hold, modeId: "default" });
    expect(claude.created.at(-1)).toMatchObject({ importHold: hold, modeId: "default" });
  } finally {
    await cleanup();
  }
});

test("a switch keeps the thread, carries recorded context and replays every segment", async () => {
  const { workdir, storage, codex, claude, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, quotaPausedAt: "2026-10-22T00:00:00.000Z" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "fix the parser" });
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "parser fixed on codex",
    });

    const switched = await manager.switchAgentProfile(agent.id, {
      config: { provider: "claude", cwd: workdir },
      reason: "quota",
      carriedContextChars: 0,
      carryContext: (context) => ({ instructions: "carried", record: context }),
    });

    expect(switched.id).toBe(agent.id);
    expect(switched.provider).toBe("claude");
    expect(switched.config.quotaPausedAt).toBeUndefined();
    // The session's instructions hold only the note; the record waits for its first message.
    expect(claude.created.at(-1)?.systemPrompt).toBe("carried");
    const carried = owedRecord(manager, agent.id);
    expect(carried.indexOf("fix the parser")).toBeGreaterThan(0);
    expect(carried.indexOf("parser fixed on codex")).toBeGreaterThan(
      carried.indexOf("fix the parser"),
    );
    const marker = (await manager.getTimelineRows(agent.id)).at(-1)?.item;
    expect(marker).toMatchObject({
      type: "profile_switch",
      reason: "quota",
      from: { provider: "codex" },
      to: { provider: "claude" },
      carriedContextChars: carried.length,
    });
    await manager.flush();
    const record = await storage.get(agent.id);
    expect(record?.provider).toBe("claude");
    expect(record?.persistence?.provider).toBe("claude");
    expect(record?.profileSwitches?.map((entry) => entry.marker)).toEqual([marker]);

    // A reload replays retained history first, then only the new account's session.
    claude.history = [
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "continued on claude" },
    ];
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect(claude.resumed.at(-1)?.provider).toBe("claude");
    expect(codex.resumed).toEqual([]);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      { type: "user_message", text: "fix the parser" },
      { type: "assistant_message", text: "parser fixed on codex" },
      marker,
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "continued on claude" },
    ]);

    // A second switch stores only what followed the first marker, chained to its segment.
    await manager.switchAgentProfile(agent.id, {
      config: { provider: "codex", cwd: workdir },
      reason: "manual",
      carriedContextChars: 0,
    });
    await manager.flush();
    const switches = (await storage.get(agent.id))?.profileSwitches ?? [];
    const second = switches.at(-1)?.marker;
    const historyDir = join(workdir, "agent-switch-history", agent.id);
    const segment = readFileSync(join(historyDir, `${second?.switchId}.segment.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(segment[0]).toMatchObject({
      previousSwitchId: marker?.type === "profile_switch" ? marker.switchId : "",
    });
    expect(segment.slice(1).map((event) => event.item)).toEqual([
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "continued on claude" },
      second,
    ]);
    codex.history = [{ type: "assistant_message", text: "back on codex" }];
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      { type: "user_message", text: "fix the parser" },
      { type: "assistant_message", text: "parser fixed on codex" },
      marker,
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "continued on claude" },
      second,
      { type: "assistant_message", text: "back on codex" },
    ]);
  } finally {
    await manager.flush();
    cleanup();
  }
});

type CarryOutcome =
  | "carried"
  | "same account"
  | "declined"
  | "resume failed"
  | "held by another thread"
  | "source turned off";
// Before recorded context carried a boundary token, both the introduction and the payload
// were stored as plain text. Keep this fixture in that format to exercise saved threads.
function legacySwitchInstructions(from: string, to: string, context: string): string {
  return (
    "This thread moved from " +
    from +
    " to " +
    to +
    ", and you are continuing it in a new session. " +
    "Attachments, tool results and provider-private state from the earlier session were not carried over. " +
    "The thread's goal, checklist, journal and open questions remain available through Vorteo tools. " +
    "Review the working tree before changing anything, and ask for missing context when necessary. " +
    "The recorded context below holds up to 30 recent messages from the earlier session." +
    "\n\n<recorded-context>\n" +
    context +
    "\n</recorded-context>"
  );
}
const EARLIER_SWITCH = legacySwitchInstructions("A", "B", "user_message:\nearlier");
const RECORDED = "recorded: user_message:\n  fix the parser\n\nassistant_message:\n  parser fixed";

/**
 * A thread with two messages on `codex`, switched to its sibling account `codex-second`, or
 * to another profile on `codex` itself.
 */
async function switchWithinFamily(
  outcome: CarryOutcome,
  /** Runs on the source account, after its recorded history and before the switch. */
  beforeSwitch?: (context: Awaited<ReturnType<typeof fixture>>, agentId: string) => Promise<void>,
  options?: {
    previousContext: string;
    targetConfig: Pick<AgentSessionConfig, "systemPrompt" | "profileLaunch" | "featureValues">;
  },
) {
  const context = await fixture();
  const { workdir, storage, codex, manager } = context;
  const second = outcome === "same account" ? codex : context.second;
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      systemPrompt: `Profile rules.\n\n${options?.previousContext ?? EARLIER_SWITCH}`,
    },
    undefined,
    { workspaceId: undefined },
  );
  const history: AgentTimelineItem[] = [
    { type: "user_message", text: "fix the parser" },
    { type: "assistant_message", text: "parser fixed" },
  ];
  for (const item of history) await manager.appendTimelineItem(agent.id, item);
  await beforeSwitch?.(context, agent.id);
  const sessionId = manager.getAgent(agent.id)?.persistence?.sessionId;
  if (!sessionId) throw new Error("Missing the source session");
  codex.locateNativeSession = async (handle) => ({
    handle,
    home: "/accounts/codex",
    backend: "codex",
  });
  const offered: string[] = [];
  second.carryNativeSession = async (source) => {
    offered.push(`${source.home}:${source.handle.sessionId}`);
    return outcome === "declined" ? null : { ...source.handle, provider: second.provider };
  };
  if (outcome === "resume failed") second.resumeError = new Error("cannot resume");
  if (outcome === "held by another thread") {
    // Two threads on one native session would overwrite each other's history.
    const other = await manager.createAgent({ provider: "codex-second", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.flush();
    const held = await storage.get(other.id);
    if (!held) throw new Error("Missing the other thread");
    await storage.upsert({ ...held, persistence: { provider: "codex-second", sessionId } });
  }
  if (outcome === "source turned off") {
    // The source client stays loaded, so only the turned-off account stops the carry.
    manager.updateProviderRegistry({
      providerDefinitions: {
        codex: { enabled: false },
        "codex-second": { enabled: true, derivedFromProviderId: "codex" },
      },
      clients: { codex, claude: context.claude, "codex-second": second },
    });
  }
  const createdBefore = second.created.length;
  const switched = await manager.switchAgentProfile(agent.id, {
    config: { provider: second.provider, cwd: workdir, ...options?.targetConfig },
    reason: "manual",
    carriedContextChars: 0,
    carryContext: (text) => ({ instructions: "recorded", record: `recorded: ${text}` }),
  });
  await manager.flush();
  const record = (await storage.get(agent.id))?.profileSwitches?.at(-1);
  if (!record) throw new Error("Missing the switch record");
  const historyDir = join(workdir, "agent-switch-history", agent.id);
  const created = second.created.slice(createdBefore);
  return {
    ...context,
    second,
    agent,
    history,
    sessionId,
    offered,
    switched,
    record,
    historyDir,
    created,
  };
}

test.each([
  { outcome: "carried", offers: 1, resumes: 1, creates: 0, segments: 1 },
  // Another profile on the same account keeps its session too.
  { outcome: "same account", offers: 1, resumes: 1, creates: 0, segments: 1 },
  { outcome: "declined", offers: 1, resumes: 0, creates: 1, segments: 1 },
  { outcome: "resume failed", offers: 1, resumes: 0, creates: 1, segments: 1 },
  { outcome: "held by another thread", offers: 0, resumes: 0, creates: 1, segments: 1 },
  // A turned-off account's session is never carried: the switch uses recorded context, as the
  // confirmation sheet says.
  { outcome: "source turned off", offers: 0, resumes: 0, creates: 1, segments: 1 },
] as const)(
  "a same-family switch resumes the carried native session or falls back ($outcome)",
  async ({ outcome, offers, resumes, creates, segments }) => {
    const scenario = await switchWithinFamily(outcome);
    const { manager, second, agent, sessionId, switched, record, cleanup } = scenario;
    try {
      expect(scenario.offered).toEqual(Array(offers).fill(`/accounts/codex:${sessionId}`));
      expect(second.resumed.map((handle) => handle.sessionId)).toEqual(
        Array(resumes).fill(sessionId),
      );
      expect(scenario.created).toHaveLength(creates);
      expect(switched.provider).toBe(second.provider);
      expect((await manager.getTimelineRows(agent.id)).at(-1)?.item).toEqual(record.marker);
      // A carried session holds its own history: its segment holds only its marker, for
      // older daemons. A new session retains the rows before it.
      expect(readdirSync(scenario.historyDir)).toHaveLength(segments);
      if (resumes) {
        // The native session moves whole and keeps the context an earlier switch recorded.
        expect(switched.config.systemPrompt).toBe(EARLIER_SWITCH);
        expect(record.marker).toMatchObject({ nativeSession: true, carriedContextChars: 0 });
        expect(record.marker).not.toHaveProperty("handoff");
        return;
      }
      expect(scenario.created.at(-1)?.systemPrompt).toBe("recorded");
      expect(record.pendingContext).toBe(RECORDED);
      expect(record.marker.carriedContextChars).toBe(RECORDED.length - "recorded: ".length);
      expect(record.marker).not.toHaveProperty("nativeSession");
    } finally {
      await manager.flush();
      cleanup();
    }
  },
);

test("a carry to a provider that applies instructions on resume takes an earlier record in a message", async () => {
  const scenario = await switchWithinFamily("carried", async ({ second }) => {
    second.resumeAppliesInstructions = true;
  });
  const { manager, switched, record, cleanup } = scenario;
  try {
    // The note stays in the instructions, and the record waits for the next message.
    expect(switched.config.systemPrompt).toContain("This thread moved from A to B");
    expect(switched.config.systemPrompt).not.toContain("user_message:\nearlier");
    expect(recordedContext(record.pendingContext ?? "")).toBe("user_message:\nearlier");
    expect(record.marker).toMatchObject({ nativeSession: true });
  } finally {
    await manager.flush();
    cleanup();
  }
});

test("a carried switch whose host may still be opening fails instead of opening again", async () => {
  const { workdir, manager, codex, second, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    codex.locateNativeSession = async (handle) => ({
      handle,
      home: "/accounts/codex",
      backend: "codex",
    });
    second.carryNativeSession = async (source) => ({ ...source.handle, provider: second.provider });
    // The reply to the carried open was lost: the host may still be starting that session.
    second.resumeError = new SessionHostOpeningError(agent.id);
    const createdBefore = second.created.length;
    await expect(
      manager.switchAgentProfile(agent.id, {
        config: { provider: second.provider, cwd: workdir },
        reason: "manual",
        carriedContextChars: 0,
        carryContext: (text) => ({ instructions: "recorded", record: `recorded: ${text}` }),
      }),
    ).rejects.toThrow(SessionHostOpeningError);
    expect(second.created).toHaveLength(createdBefore);
  } finally {
    await manager.flush();
    cleanup();
  }
});

test("a second native carry writes only its link segment", async () => {
  const { manager, storage, agent, workdir, second, codex, record, historyDir, cleanup } =
    await switchWithinFamily("carried");
  try {
    second.locateNativeSession = async (handle) => ({
      handle,
      home: "/accounts/second",
      backend: "codex",
    });
    codex.carryNativeSession = async ({ handle }) => ({ ...handle, provider: codex.provider });
    const sessionId = manager.getAgent(agent.id)?.persistence?.sessionId;
    let writes = 0;
    storage.switchHistory.beforeWrite = async () => {
      writes += 1;
    };

    await manager.switchAgentProfile(agent.id, {
      config: { provider: codex.provider, cwd: workdir },
      reason: "manual",
      carriedContextChars: 0,
    });
    await manager.flush();
    const latest = (await storage.get(agent.id))?.profileSwitches?.at(-1);
    expect(latest?.marker.nativeSession).toBe(true);
    expect(codex.resumed.at(-1)?.sessionId).toBe(sessionId);
    expect(writes).toBe(1);
    const file = `${latest?.marker.switchId}.segment.jsonl`;
    expect(readdirSync(historyDir)).toEqual([file]);
    const events = readFileSync(join(historyDir, file), "utf8")
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line).item);
    expect(events).toEqual([record.marker, latest?.marker]);
  } finally {
    await manager.flush();
    cleanup();
  }
});

test("a long thread's segment keeps every row and shortens only tool calls older than a reload's window", async () => {
  const directory = mkdtempSync(join(tmpdir(), "switch-trim-"));
  try {
    const store = new SwitchHistoryStore({
      directory: () => directory,
      logger: createTestLogger(),
    });
    const shell = (callId: string): AgentTimelineItem => ({
      type: "tool_call",
      callId,
      name: "Bash",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: `run ${callId}`,
        output: callId.repeat(8_000),
        exitCode: 0,
      },
    });
    const items: AgentTimelineItem[] = [
      { type: "user_message", text: "m".repeat(60_000) },
      shell("old"),
      { type: "assistant_message", text: "Done." },
      shell("new"),
    ];
    const rows = items.map((item, index) => ({
      seq: index + 1,
      timestamp: `2026-05-01T10:0${index}:00.000Z`,
      item,
    }));
    const marker: AgentTimelineItem & { type: "profile_switch" } = {
      type: "profile_switch",
      switchId: randomUUID(),
      reason: "manual",
      from: { provider: "codex" },
      to: { provider: "claude" },
      carriedContextChars: 0,
    };
    const record = { switchedAt: "2026-05-01T10:09:00.000Z", marker };
    const replayBytes = 40_000;
    await store.writeSegment("agent", {
      switchId: marker.switchId,
      previousSwitchId: null,
      events: selectSwitchSegmentEvents(rows, null, record, replayBytes),
    });
    const read = async (maxBytes?: number) => {
      const events = await store.read("agent", marker.switchId, { maxBytes });
      if (!events) throw new Error("Missing segment");
      const seen: AgentTimelineItem[] = [];
      for await (const event of events) seen.push(event.item);
      return seen;
    };

    // Everything is on disk: the message whole, the old tool call identifiable but short.
    const saved = await read();
    expect(saved).toHaveLength(5);
    expect(saved[0]).toEqual(items[0]);
    expect(saved[1]).toMatchObject({ callId: "old", detail: { command: "run old" } });
    expect(JSON.stringify(saved[1]).length).toBeLessThan(4 * 1024);
    expect(saved.slice(2)).toEqual([items[2], items[3], marker]);

    // A reload within the budget skips the oldest rows and still ends on the exact ones.
    const replayed = await read(replayBytes);
    expect(replayed).not.toContainEqual(items[0]);
    expect(replayed.slice(-3)).toEqual([items[2], items[3], marker]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["carried", "declined"] as const)(
  "reloads and later switches keep every row once after a %s session",
  async (outcome) => {
    const scenario = await switchWithinFamily(outcome);
    const { workdir, storage, claude, second, manager, agent, history, record, cleanup } = scenario;
    try {
      // A carried session replays everything and its marker falls at the switch; a new
      // session replays only what followed, after the retained rows.
      const carried = outcome === "carried";
      const switchedAt = Date.parse(record.switchedAt);
      const continued: AgentTimelineItem = { type: "assistant_message", text: "continued" };
      second.history = carried ? [...history, continued] : [continued];
      for (const item of history) second.times.set(item, new Date(switchedAt - 1).toISOString());
      second.times.set(continued, new Date(switchedAt + 1).toISOString());
      const reload = async () => {
        await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
        await manager.hydrateTimelineFromProvider(agent.id);
        return (await manager.getTimelineRows(agent.id)).map((row) => row.item);
      };
      const afterFirst = [...history, record.marker, continued];
      expect(await reload()).toEqual(afterFirst);

      // A later switch to another family starts a new session. It retains everything since
      // the last retaining switch, including a carried switch's marker.
      await manager.switchAgentProfile(agent.id, {
        config: { provider: "claude", cwd: workdir },
        reason: "manual",
        carriedContextChars: 0,
      });
      await manager.flush();
      const latest = (await storage.get(agent.id))?.profileSwitches?.at(-1);
      if (!latest) throw new Error("Missing the second switch record");
      const segment = readFileSync(
        join(scenario.historyDir, `${latest.marker.switchId}.segment.jsonl`),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(segment[0].previousSwitchId).toBe(carried ? null : record.marker.switchId);
      expect(segment.slice(1).map((event) => event.item)).toEqual([
        ...(carried ? afterFirst : [continued]),
        latest.marker,
      ]);
      claude.history = [{ type: "assistant_message", text: "on claude" }];
      expect(await reload()).toEqual([
        ...afterFirst,
        latest.marker,
        { type: "assistant_message", text: "on claude" },
      ]);
    } finally {
      await manager.flush();
      cleanup();
    }
  },
);

test("an older daemon still finds the history before a carried switch", async () => {
  const { workdir, storage, codex, second, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const onClaude: AgentTimelineItem = { type: "user_message", text: "on claude" };
    const onCodex: AgentTimelineItem = { type: "assistant_message", text: "on codex" };
    const switchTo = async (provider: AgentProvider) => {
      await manager.switchAgentProfile(agent.id, {
        config: { provider, cwd: workdir },
        reason: "manual",
        carriedContextChars: 0,
      });
      await manager.flush();
      const latest = (await storage.get(agent.id))?.profileSwitches?.at(-1);
      if (!latest) throw new Error("Missing the switch record");
      return latest;
    };
    // Another family starts a new session and retains what came before; a sibling account
    // then carries that session.
    await manager.appendTimelineItem(agent.id, onClaude);
    const retained = await switchTo("codex");
    await manager.appendTimelineItem(agent.id, onCodex);
    codex.locateNativeSession = async (handle) => ({
      handle,
      home: "/accounts/codex",
      backend: "",
    });
    second.carryNativeSession = async (source) => ({ ...source.handle, provider: second.provider });
    const carried = await switchTo("codex-second");
    expect(carried.marker.nativeSession).toBe(true);

    // This daemon replays the retained history, then the carried session with its marker.
    second.history = [onCodex];
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      onClaude,
      retained.marker,
      onCodex,
      carried.marker,
    ]);

    // An older daemon, or this one after an older daemon saved the record without
    // `nativeSession`, replays the chain ending at the latest switch's segment.
    const olderDaemonRetained = async (latest: typeof carried) => {
      const events = await storage.switchHistory.read(agent.id, latest.marker.switchId);
      if (!events) return [latest.marker];
      const items: AgentTimelineItem[] = [];
      for await (const event of events) items.push(event.item);
      return items;
    };
    expect(await olderDaemonRetained(carried)).toEqual([onClaude, retained.marker, carried.marker]);
  } finally {
    await manager.flush();
    cleanup();
  }
});

/** The thread's timeline in short: who wrote what, and how each switch opened its session. */
function summarize(items: AgentTimelineItem[]): string[] {
  return items.flatMap((item) => {
    if (item.type === "user_message") return [`user: ${item.text}`];
    if (item.type === "assistant_message") return [`assistant: ${item.text}`];
    if (item.type !== "profile_switch") return [];
    if (item.carryAbandoned) return ["switch: recorded context by choice"];
    return [item.nativeSession ? "switch: carried" : "switch: new"];
  });
}

async function readTimeline(manager: AgentManager, agentId: string): Promise<string[]> {
  return summarize((await manager.getTimelineRows(agentId)).map((row) => row.item));
}

/** The daemon's message queue, delivering the owner's messages to `manager` as the server does. */
async function ownerQueue(manager: AgentManager, storage: AgentStorage, workdir: string) {
  const root = join(workdir, "queue");
  const attachments = new QueueAttachmentStore(root);
  const queue = new MessageQueueService(new MessageQueueStore(root), attachments);
  manager.setMessageQueueControl(queue);
  await queue.startDelivery(
    createAgentQueueDelivery({
      attachments,
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
    }),
  );
  return {
    queue,
    /** Sends one message and waits until its turn has ended and the thread has settled. */
    async send(agentId: string, text: string): Promise<void> {
      const id = randomUUID();
      await queue.mutate(agentId, {
        kind: "enqueue",
        operationId: id,
        messageId: id,
        text,
        attachments: [],
      });
      await expect.poll(() => readTimeline(manager, agentId)).toContain(`user: ${text}`);
      await expect.poll(() => manager.hasInFlightRun(agentId)).toBe(false);
      await manager.flush();
    },
  };
}

/** The switch the thread's snapshot offers to replace with recorded context, as the app reads it. */
function offeredSwitch(manager: AgentManager, agentId: string): string | undefined {
  const agent = manager.getAgent(agentId);
  if (!agent) throw new Error("Missing the thread");
  return toAgentPayload(agent).failedCarrySwitchId;
}

const CHOOSE_RECORDED_CONTEXT = {
  reason: "manual",
  carriedContextChars: 0,
  carryContext: (text: string) => ({ instructions: "recorded", record: `recorded: ${text}` }),
  recordedContextOnly: true,
} as const;

test.each([
  { first: { fail: "invalid_encrypted_content" }, offers: true },
  // The daemon already explains these, and the session stays usable.
  { first: { fail: "You've hit your usage limit.", code: "quota_exhausted" }, offers: false },
  { first: { fail: "429 Too Many Requests" }, offers: false },
  { first: "hold", offers: false },
  // Model output shows the account accepts the conversation; a later failure is ordinary.
  { first: { reply: "parser checked" }, next: { fail: "internal error" }, offers: false },
  // A command the provider answers itself shows nothing about the account.
  {
    first: { local: "Unknown command" },
    next: { fail: "invalid_encrypted_content" },
    offers: true,
  },
] as const)(
  "a carried session offers recorded context only after a turn fails before any completes ($first)",
  async ({ first, next, offers }) => {
    const scenario = await switchWithinFamily("carried");
    const { workdir, storage, second, agent, manager, record, cleanup } = scenario;
    const owner = await ownerQueue(manager, storage, workdir);
    try {
      expect(record.unconfirmedCarry).toEqual({});
      expect(offeredSwitch(manager, agent.id)).toBeUndefined();
      const session = manager.getAgent(agent.id)?.persistence?.sessionId;
      second.script.outcomes.push(first, ...(next ? [next] : []));
      if (first === "hold") {
        second.script.stopError = "Request was aborted.";
        const sent = owner.send(agent.id, "add tests");
        await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(true);
        await manager.cancelAgentRun(agent.id, { reason: "manual" });
        await sent;
      } else {
        await owner.send(agent.id, "add tests");
        if (next) await owner.send(agent.id, "and document them");
      }
      const offered = offers ? record.marker.switchId : undefined;
      expect(offeredSwitch(manager, agent.id)).toBe(offered);
      // The offer is all that changes: the session, its history and the queue stay as they are.
      expect(second.created).toEqual([]);
      expect(manager.getAgent(agent.id)?.persistence?.sessionId).toBe(session);
      expect(await readTimeline(manager, agent.id)).not.toContain(
        "switch: recorded context by choice",
      );
      expect((await owner.queue.read(agent.id)).items).toEqual([]);
      // Without the offer the daemon refuses the choice, whoever asks.
      if (!offers) {
        await expect(
          manager.switchAgentProfile(agent.id, {
            config: { provider: second.provider, cwd: workdir },
            ...CHOOSE_RECORDED_CONTEXT,
          }),
        ).rejects.toMatchObject({ code: "carry-not-failed" });
        expect(second.created).toEqual([]);
      }
    } finally {
      owner.queue.close();
      await manager.flush();
      cleanup();
    }
  },
);

test("a profile change on one account has no carry to confirm and offers nothing", async () => {
  const scenario = await switchWithinFamily("same account");
  const { workdir, storage, codex, agent, manager, record, cleanup } = scenario;
  const owner = await ownerQueue(manager, storage, workdir);
  try {
    expect(record.marker.nativeSession).toBe(true);
    expect(record.unconfirmedCarry).toBeUndefined();
    codex.script.outcomes.push({ fail: "invalid_encrypted_content" });
    await owner.send(agent.id, "add tests");
    expect(offeredSwitch(manager, agent.id)).toBeUndefined();
  } finally {
    owner.queue.close();
    await manager.flush();
    cleanup();
  }
});

test("a same-account profile switch keeps the failed carry offer on the current switch", async () => {
  const { manager, storage, workdir, agent, second, record, cleanup } =
    await switchWithinFamily("carried");
  const owner = await ownerQueue(manager, storage, workdir);
  try {
    second.locateNativeSession = async (handle) => ({
      handle,
      home: "/accounts/codex-second",
      backend: "codex",
    });
    second.script.outcomes.push({ fail: "invalid_encrypted_content" });
    await owner.send(agent.id, "add tests");
    expect(offeredSwitch(manager, agent.id)).toBe(record.marker.switchId);

    const sessionId = manager.getAgent(agent.id)?.persistence?.sessionId;
    const config = { provider: second.provider, cwd: workdir, model: "another-model" };
    await manager.switchAgentProfile(agent.id, {
      config,
      reason: "manual",
      carriedContextChars: 0,
    });
    await manager.flush();

    const latest = (await storage.get(agent.id))?.profileSwitches?.at(-1);
    if (!latest) throw new Error("Missing the most recent switch");
    expect(latest.marker.switchId).not.toBe(record.marker.switchId);
    expect(latest.marker.nativeSession).toBe(true);
    expect(second.resumed.at(-1)?.sessionId).toBe(sessionId);
    expect(offeredSwitch(manager, agent.id)).toBe(latest.marker.switchId);
    await expect(
      manager.switchAgentProfile(agent.id, {
        config,
        ...CHOOSE_RECORDED_CONTEXT,
        expectedSwitchId: record.marker.switchId,
      }),
    ).rejects.toMatchObject({ code: "carry-not-failed" });
    await manager.switchAgentProfile(agent.id, {
      config,
      ...CHOOSE_RECORDED_CONTEXT,
      expectedSwitchId: latest.marker.switchId,
    });
    expect(second.created).toHaveLength(1);
  } finally {
    owner.queue.close();
    await manager.flush();
    cleanup();
  }
});

test("a switch goes through while a slow reader is still finishing the failed turn before it", async () => {
  const { manager, storage, agent, second, record, cleanup } = await switchWithinFamily("carried");
  try {
    second.script.outcomes.push({ fail: "invalid_encrypted_content" });
    const reader = manager.streamAgent(agent.id, "try the carried session");
    await reader.next();
    await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(false);
    await manager.setAgentModel(agent.id, "current-model");
    const dependencies = switchDependencies(manager, storage);
    const result = await switchAgentProfileCommand(
      {
        ...dependencies,
        providerSnapshotManager: {
          ...dependencies.providerSnapshotManager,
          // The reader reaches the end of the turn after the switch has read the thread's settings.
          async listModels() {
            for await (const event of reader) void event;
            return [];
          },
        },
      },
      {
        agentId: agent.id,
        provider: second.provider,
        recordedContext: true,
        expectedSwitchId: record.marker.switchId,
      },
      { includeResult: true },
    );
    expect(result).toMatchObject({ outcome: "switched", model: "current-model" });
  } finally {
    await manager.flush();
    cleanup();
  }
});

test.each([false, true])(
  "recorded-context recovery keeps the thread settings despite a stale request (restart first: %s)",
  async (restart) => {
    const standing = "This thread moved from the legacy test harness. Keep validation offline.";
    const previousContext = legacySwitchInstructions(
      "first account",
      "second\naccount",
      "older context fixture",
    );
    const profileLaunch = {
      profile: {
        id: "edited-profile",
        name: "Original profile",
        provider: "codex-second",
        model: "original-model",
      },
    };
    const {
      manager: original,
      storage,
      workdir,
      agent,
      second,
      record,
      switched,
      cleanup,
    } = await switchWithinFamily("carried", undefined, {
      previousContext,
      targetConfig: { systemPrompt: standing, profileLaunch, featureValues: { fast: true } },
    });
    let manager = original;
    const owner = await ownerQueue(manager, storage, workdir);
    try {
      expect(switched.config.systemPrompt).toContain(previousContext);
      second.script.outcomes.push({ fail: "invalid_encrypted_content" });
      await owner.send(agent.id, "try the carried session");
      await manager.setAgentMode(agent.id, "acceptEdits");
      await manager.setAgentModel(agent.id, "current-model");
      await manager.setAgentThinkingOption(agent.id, "high");
      if (restart) {
        await manager.closeAgent(agent.id);
        await manager.flush();
        const persisted = await storage.get(agent.id);
        if (!persisted) throw new Error("Missing saved thread");
        // The last observed feature value takes precedence over the launch configuration.
        await storage.upsert({
          ...persisted,
          features: [{ type: "toggle", id: "fast", label: "Fast", value: false }],
        });
        manager = new AgentManager({
          clients: { "codex-second": second },
          providerDefinitions: {
            "codex-second": { enabled: true, derivedFromProviderId: "codex" },
          },
          registry: storage,
          logger: createTestLogger(),
        });
      }
      const dependencies = switchDependencies(manager, storage);
      const result = await switchAgentProfileCommand(
        {
          ...dependencies,
          providerSnapshotManager: {
            ...dependencies.providerSnapshotManager,
            async listModels() {
              if (restart) throw new Error("Catalog has not loaded");
              return [];
            },
          },
          getAgentProfiles: () => [
            {
              id: "edited-profile",
              name: "Edited profile",
              provider: second.provider,
              modeId: "bypassPermissions",
              model: "old-model",
              thinkingOptionId: "low",
            },
          ],
        },
        {
          agentId: agent.id,
          provider: second.provider,
          profileId: "edited-profile",
          model: "old-model",
          thinkingOptionId: "low",
          recordedContext: true,
          expectedSwitchId: record.marker.switchId,
        },
        { includeResult: true },
      );
      expect(result.outcome).toBe("switched");
      expect(second.created.at(-1)).toMatchObject({
        provider: second.provider,
        modeId: "acceptEdits",
        model: "current-model",
        thinkingOptionId: "high",
        featureValues: { fast: !restart },
        profileLaunch,
      });
      const replacement = second.created.at(-1);
      expect(replacement?.systemPrompt).toContain(standing);
      expect(replacement?.systemPrompt).not.toContain("older context fixture");
    } finally {
      owner.queue.close();
      await manager.flush();
      cleanup();
    }
  },
);

test.each([false, true])(
  "choosing recorded context after a failed carried turn leaves what a declined carry leaves (daemon restart first: %s)",
  async (restart) => {
    // The source account ran one queued message, so its turn and the carried session's first
    // turn are both `foreground-turn-1`.
    let owner: Awaited<ReturnType<typeof ownerQueue>> | undefined;
    const scenario = await switchWithinFamily("carried", async (context, agentId) => {
      owner = await ownerQueue(context.manager, context.storage, context.workdir);
      context.codex.script.outcomes.push({ reply: "two files" });
      await owner.send(agentId, "list the files");
    });
    const { workdir, codex, claude, second, agent, record, cleanup } = scenario;
    let { manager, storage } = scenario;
    try {
      if (!owner) throw new Error("Missing the queue");
      second.script.outcomes.push({ fail: "invalid_encrypted_content" });
      await owner.send(agent.id, "add tests");
      expect(offeredSwitch(manager, agent.id)).toBe(record.marker.switchId);
      await expect(
        manager.switchAgentProfile(agent.id, {
          config: { provider: second.provider, cwd: workdir },
          ...CHOOSE_RECORDED_CONTEXT,
          expectedSwitchId: "an-older-switch",
        }),
      ).rejects.toMatchObject({ code: "carry-not-failed" });
      expect(offeredSwitch(manager, agent.id)).toBe(record.marker.switchId);
      const before = await manager.getTimelineRows(agent.id);
      const shown = [
        "user: fix the parser",
        "assistant: parser fixed",
        "user: list the files",
        "assistant: two files",
        "switch: carried",
        "user: add tests",
        "assistant: [System Error] invalid_encrypted_content",
      ];
      expect(summarize(before.map((row) => row.item))).toEqual(shown);

      let storedSource: { record: StoredAgentRecord; rows: typeof before } | undefined;
      if (restart) {
        // The offer is on the stored record, so a restarted daemon still makes it.
        await manager.closeAgent(agent.id);
        await manager.flush();
        storage = new TestStorage(join(workdir, "agents"), createTestLogger());
        await storage.initialize();
        manager = new AgentManager({
          clients: { codex, claude, "codex-second": second },
          providerDefinitions: {
            codex: { enabled: true },
            "codex-second": { enabled: true, derivedFromProviderId: "codex" },
          },
          registry: storage,
          logger: createTestLogger(),
        });
        const stored = await storage.get(agent.id);
        if (!stored) throw new Error("Missing the stored thread");
        expect(
          buildStoredAgentPayload(stored, ["codex", "claude", "codex-second"]).failedCarrySwitchId,
        ).toBe(record.marker.switchId);
        storedSource = { record: stored, rows: before };
      }

      const recorded = shown
        .filter((entry) => !entry.startsWith("switch"))
        .map((entry) => entry.replace(/^user: /, "user_message:\n  "))
        .map((entry) => entry.replace(/^assistant: /, "assistant_message:\n  "))
        .join("\n\n");
      if (storedSource) {
        await manager.switchAgentProfile(agent.id, {
          config: { provider: second.provider, cwd: workdir },
          ...CHOOSE_RECORDED_CONTEXT,
          expectedSwitchId: record.marker.switchId,
          storedSource,
        });
      } else {
        // As the app asks for it: the switch request, naming the account the thread is on.
        const result = await switchAgentProfileCommand(
          {
            agentManager: manager,
            agentStorage: storage,
            logger: createTestLogger(),
            providerSnapshotManager: {
              async resolveCreateConfig(
                input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
              ) {
                return { modeId: input.requestedMode, featureValues: input.featureValues };
              },
              async *readSessionHistory() {},
              async listModels() {
                return [];
              },
            },
          },
          {
            agentId: agent.id,
            provider: second.provider,
            recordedContext: true,
            expectedSwitchId: record.marker.switchId,
          },
          { includeResult: true },
        );
        expect(result).toMatchObject({ outcome: "switched", provider: second.provider });
      }
      await manager.flush();

      // One new session on the same account, started as a declined carry starts one: with the
      // recorded context and no message. Nothing is delivered or run again.
      expect(second.sessions).toHaveLength(1);
      const [replacement] = second.sessions;
      expect(manager.getAgent(agent.id)?.persistence?.sessionId).toBe(replacement?.id);
      expect(replacement?.history).toEqual([]);
      const handed = second.created.at(-1)?.systemPrompt ?? "";
      const owed = (await storage.get(agent.id))?.profileSwitches?.at(-1)?.pendingContext ?? "";
      if (storedSource) expect(owed).toBe(`recorded: ${recorded}`);
      else {
        // It names the account the conversation came from, not the one it stays on.
        expect(handed).toContain("moved from codex (model) to codex-second");
        expect(owed).toContain(recorded);
      }
      expect((await owner.queue.read(agent.id)).items).toEqual([]);
      const switches = (await storage.get(agent.id))?.profileSwitches ?? [];
      expect(switches.filter((entry) => entry.unconfirmedCarry)).toEqual([]);
      expect(offeredSwitch(manager, agent.id)).toBeUndefined();

      // Every row shows once, in order, then the marker of the choice; a reload shows the same.
      const after = [...shown, "switch: recorded context by choice"];
      expect(await readTimeline(manager, agent.id)).toEqual(after);
      second.history = [];
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      await manager.hydrateTimelineFromProvider(agent.id);
      expect(await readTimeline(manager, agent.id)).toEqual(after);

      // The new session carried nothing, so a failure on it offers nothing more.
      second.script.outcomes.push({ fail: "overloaded" });
      await manager.runAgent(agent.id, "add tests").catch(() => undefined);
      await expect.poll(() => manager.getAgent(agent.id)?.lastError).toBe("overloaded");
      expect(offeredSwitch(manager, agent.id)).toBeUndefined();
      expect(second.sessions).toHaveLength(1);
    } finally {
      owner?.queue.close();
      await manager.flush();
      cleanup();
    }
  },
);

const CODE_WORD = "marigold-417";

interface NonNativeSwitchFixtureOptions {
  targetCatalog?: AgentModelDefinition[];
  question?: string;
  useDefault?: boolean;
  fixtureParent?: string;
  /** The context window another thread on the target account last reported for the target model. */
  reportedWindowTokens?: number;
}

/**
 * A thread on `codex` switched to its sibling account `codex-second` when neither client has a
 * carry hook, as for Kimi, Cursor, Copilot and every other provider without native carry. The
 * new session gets only the recorded handoff, so this returns the system prompt it was handed
 * and the record its first message will carry.
 */
async function switchWithoutNativeCarry({
  targetCatalog = [],
  question = "What does notes.txt say?",
  useDefault = false,
  fixtureParent,
  reportedWindowTokens,
}: NonNativeSwitchFixtureOptions = {}) {
  const context = await fixture(fixtureParent);
  const { workdir, storage, codex, second, manager } = context;
  if (useDefault) second.catalog.models = targetCatalog;
  expect([codex.locateNativeSession, second.carryNativeSession]).toEqual([undefined, undefined]);
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  if (reportedWindowTokens !== undefined) {
    // Another thread on the target account that has finished a turn on the target model.
    await manager.flush();
    const stored = await storage.get(agent.id);
    await storage.upsert({
      ...stored!,
      id: randomUUID(),
      provider: "codex-second",
      config: { ...stored!.config, model: "model" },
      persistence: null,
      runtimeInfo: undefined,
      lastUsage: { contextWindowMaxTokens: reportedWindowTokens },
    });
  }
  await manager.appendTimelineItem(agent.id, {
    type: "user_message",
    text: question,
  });
  await manager.appendTimelineItem(agent.id, {
    type: "tool_call",
    callId: "call-read-notes",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "cat notes.txt",
      output: `The code word is ${CODE_WORD}.`,
      exitCode: 0,
    },
  });
  await manager.appendTimelineItem(agent.id, {
    type: "assistant_message",
    text: "notes.txt holds the code word you asked about.",
  });
  const result = await switchAgentProfileCommand(
    {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [{ id: "target", name: "Target", provider: "codex-second" }],
      providerSnapshotManager: {
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
        async listModels() {
          return targetCatalog;
        },
      },
    },
    {
      agentId: agent.id,
      provider: "codex-second",
      profileId: "target",
      ...(useDefault ? {} : { explanation: "Continue", model: "model" }),
    },
    { includeResult: true },
  );
  await manager.flush();
  expect(result.outcome).toBe("switched");
  expect(second.resumed).toEqual([]);
  expect(second.created).toHaveLength(1);
  return {
    ...context,
    agent,
    handed: second.created[0]?.systemPrompt ?? "",
    owed: owedRecord(manager, agent.id),
  };
}

/** The record the latest switch still owes its new session's first message. */
function owedRecord(manager: AgentManager, agentId: string): string {
  return manager.getAgent(agentId)?.profileSwitches?.at(-1)?.pendingContext ?? "";
}

const NO_ITEMS = {
  userMessages: 0,
  assistantMessages: 0,
  agentMessages: 0,
  toolCalls: 0,
  compactionSummaries: 0,
};

function recordedContext(owed: string): string {
  const match = /^<recorded-context-([0-9a-f]{32})>\n([\s\S]*)\n<\/recorded-context-\1>$/.exec(
    owed,
  );
  if (!match) throw new Error("Expected a bounded record for the new session's first message");
  return match[2];
}

test("a switch without native carry hands over messages and tool outcomes without inputs or outputs", () =>
  withProviderHome(async (env) => {
    const { manager, agent, handed, owed, cleanup } = await switchWithoutNativeCarry({
      fixtureParent: env.HOME,
    });
    try {
      const context = recordedContext(owed);
      const order = [
        "What does notes.txt say?",
        "tool_call shell (completed, exit 0)",
        "notes.txt holds the code word",
      ];
      const positions = order.map((text) => context.indexOf(text));
      expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      expect(positions[0]).toBeGreaterThanOrEqual(0);
      expect(handed + owed).not.toContain("cat notes.txt");
      expect(handed + owed).not.toContain(CODE_WORD);
      const marker = (await manager.getTimelineRows(agent.id)).at(-1)?.item;
      expect(marker).toMatchObject({
        type: "profile_switch",
        carriedContextChars: context.length,
        handoff: {
          usedChars: context.length,
          included: { ...NO_ITEMS, userMessages: 1, assistantMessages: 1, toolCalls: 1 },
          omitted: NO_ITEMS,
        },
      });
    } finally {
      await manager.closeAgent(agent.id);
      cleanup();
    }
  }));

test("a thread switched with recorded context reloads unchanged and keeps its instructions", async () => {
  const { manager, agent, second, handed, owed, cleanup } = await switchWithoutNativeCarry();
  try {
    const before = (await manager.getTimelineRows(agent.id)).map((row) => row.item);
    expect(before.at(-1)).toMatchObject({ type: "profile_switch", handoff: { shortened: 0 } });
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual(before);
    const instructions = readCarriedInstructions(manager.getAgent(agent.id)?.config.systemPrompt);
    expect(handed).toMatch(/<\/profile-switch-handoff-[0-9a-f]{32}>$/);
    expect(instructions).toBe(handed);

    // The record rides the session's first message, where the provider can compact it, and is
    // then owed no more. A command goes as typed and leaves it for the next message; a path
    // is a message, though it starts with a slash too.
    const sent = () =>
      second.history.flatMap((item) => (item.type === "user_message" ? [item.text] : []));
    const path = "  /Users/someone/project/file.ts is broken";
    // The same markers typed by hand, under a token no switch drew.
    const typed = "<recorded-context-a>\nexample\n</recorded-context-a>\n\n  kept";
    second.script.outcomes.push({ local: "" }, { reply: "Looking." }, { reply: "Noted." });
    await manager.runAgent(agent.id, "/status");
    expect(sent()).toEqual(["/status"]);
    expect(owedRecord(manager, agent.id)).toBe(owed);
    await manager.runAgent(agent.id, path);
    expect(sent()).toEqual(["/status", `${owed}\n\n${path}`]);
    expect(owedRecord(manager, agent.id)).toBe("");
    expect(handed).not.toContain(recordedContext(owed));
    await manager.runAgent(agent.id, typed);
    // Replayed from the session, the thread shows each message as it was typed: without the
    // switch's record, with its own indentation, and with markers the owner wrote.
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    const shown = (await manager.getTimelineRows(agent.id)).flatMap((row) =>
      row.item.type === "user_message" ? [row.item.text] : [],
    );
    expect(shown.slice(-3)).toEqual(["/status", path, typed]);
    // A thread no switch touched takes nothing off a message.
    const unswitched = { type: "user_message" as const, text: owed };
    expect(projectAgentMessages(unswitched)).toEqual([unswitched]);
  } finally {
    await manager.closeAgent(agent.id);
    cleanup();
  }
});

function catalogModel(model: Partial<AgentModelDefinition>): AgentModelDefinition {
  return { provider: "codex-second", id: "model", label: "Model", ...model };
}

// The switch resolves the target model `model` on codex-second: a tenth of its context at four
// characters a token, capped for large models, with a fallback only for unknown sizes.
test.each([
  {
    reports: "1,000,000 tokens",
    catalog: [catalogModel({ contextWindowMaxTokens: 1_000_000 })],
    budget: 200_000,
  },
  {
    reports: "200,000 tokens under an alias",
    catalog: [
      catalogModel({ id: "canonical", aliases: ["model"], contextWindowMaxTokens: 200_000 }),
    ],
    budget: 80_000,
  },
  {
    reports: "8,000 tokens",
    catalog: [catalogModel({ contextWindowMaxTokens: 8_000 })],
    budget: 3_200,
  },
  {
    reports: "no default flag on the first model",
    catalog: [catalogModel({ contextWindowMaxTokens: 8_000 })],
    useDefault: true,
    budget: 3_200,
  },
  {
    reports: "a legacy metadata size",
    catalog: [catalogModel({ metadata: { contextWindowMaxTokens: 8_000 } })],
    budget: 3_200,
  },
  {
    reports: "a size only for another model",
    catalog: [catalogModel({ id: "other", contextWindowMaxTokens: 1_000_000 }), catalogModel({})],
    budget: 50_000,
  },
  {
    // The account is served a smaller window than its catalog lists; only a session's usage says so.
    reports: "1,000,000 tokens where a thread on the account reported 200,000",
    catalog: [catalogModel({ contextWindowMaxTokens: 1_000_000 })],
    reportedWindowTokens: 200_000,
    budget: 80_000,
  },
])(
  "a switch whose target catalog reports $reports hands over $budget characters",
  async ({ catalog, budget, useDefault, reportedWindowTokens }) => {
    const { manager, agent, owed, cleanup } = await switchWithoutNativeCarry({
      targetCatalog: catalog,
      question: "x".repeat(40_000),
      useDefault,
      reportedWindowTokens,
    });
    try {
      const marker = (await manager.getTimelineRows(agent.id)).at(-1)?.item;
      const record = recordedContext(owed);
      expect(record.length).toBeLessThanOrEqual(budget);
      expect(marker).toMatchObject({
        type: "profile_switch",
        to: { model: "model" },
        handoff: { budgetChars: budget, usedChars: record.length },
      });
    } finally {
      await manager.closeAgent(agent.id);
      cleanup();
    }
  },
);

test("successive worker recoveries replace the record and preserve standing instructions", async () => {
  const { manager, storage, workdir, codex, second, cleanup } = await fixture();
  const sharedConfig = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: { "codex-second": { label: "Review account\nSecond line" } },
  });
  const rules =
    "Review only.\n\nThis thread moved from the demo, and you are continuing it in a new session. " +
    "This is quoted guidance. Do not publish.";
  const agent = await manager.createAgent(
    { provider: codex.provider, cwd: workdir, systemPrompt: `${rules}\n\n${EARLIER_SWITCH}` },
    undefined,
    { workspaceId: undefined },
  );
  try {
    const dependencies = switchDependencies(manager, storage);
    for (const client of [second, codex]) {
      await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: client.provider + "x".repeat(10_000),
      });
      await switchAgentProfileCommand(
        {
          ...dependencies,
          getSharedProviderConfig: () => sharedConfig,
          providerSnapshotManager: {
            ...dependencies.providerSnapshotManager,
            async listModels() {
              return [catalogModel({ provider: client.provider, contextWindowMaxTokens: 8_000 })];
            },
          },
        },
        { agentId: agent.id, provider: client.provider, explanation: "Recover worker" },
        { workerRecovery: true },
      );
      await manager.flush();
    }
    const prompt = codex.created.at(-1)?.systemPrompt ?? "";
    expect(prompt.startsWith(rules + "\n\n")).toBe(true);
    expect(prompt).not.toContain(EARLIER_SWITCH);
    expect(prompt).toContain("Review account\nSecond line");
    expect(prompt).not.toMatch(/^<recorded-context-/m);
    const record = recordedContext(owedRecord(manager, agent.id));
    expect(record).toContain("codex");
    expect(record.length).toBeLessThanOrEqual(3_200);
    expect((await manager.getTimelineRows(agent.id)).at(-1)?.item).toMatchObject({
      handoff: { budgetChars: 3_200, usedChars: record.length },
    });
    expect(manager.getAgent(agent.id)?.config.systemPrompt).toBe(prompt);
  } finally {
    await manager.closeAgent(agent.id);
    cleanup();
  }
});

test("recorded-context recoveries keep one handoff record, and a native carry keeps it", async () => {
  const { manager, storage, workdir, codex, second, cleanup } = await fixture();
  const standing = "Profile rules.";
  const agent = await manager.createAgent(
    { provider: codex.provider, cwd: workdir, systemPrompt: standing },
    undefined,
    { workspaceId: undefined },
  );
  const owner = await ownerQueue(manager, storage, workdir);
  const base = switchDependencies(manager, storage);
  const dependencies = {
    ...base,
    providerSnapshotManager: { ...base.providerSnapshotManager, async *readSessionHistory() {} },
  };
  const lastSwitchNative = async () =>
    (await storage.get(agent.id))?.profileSwitches?.at(-1)?.marker.nativeSession === true;
  const switchTo = async (client: FakeClient, recover?: string) => {
    const result = await switchAgentProfileCommand(
      dependencies,
      {
        agentId: agent.id,
        provider: client.provider,
        ...(recover ? { recordedContext: true, expectedSwitchId: recover } : {}),
      },
      { includeResult: true, standingInstructions: standing },
    );
    await manager.flush();
    expect(result.outcome).toBe("switched");
    return manager.getAgent(agent.id)?.config.systemPrompt ?? "";
  };
  const owed = () => owedRecord(manager, agent.id);
  const records = (prompt: string) => ({
    handoffs: prompt.match(/^<profile-switch-handoff-[0-9a-f]{32}>$/gm)?.length ?? 0,
    contexts: owed().match(/^<recorded-context(?:-[0-9a-f]{32})?>$/gm)?.length ?? 0,
    standing: prompt.split(standing).length - 1,
  });
  const one = { handoffs: 1, contexts: 1, standing: 1 };
  try {
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "fix the parser" });
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "parser fixed",
    });
    // A switch without native carry leaves a bounded handoff.
    const first = await switchTo(second);
    expect(await lastSwitchNative()).toBe(false);
    expect(records(first)).toEqual(one);
    expect(first).not.toContain("fix the parser");
    expect(recordedContext(owed())).toContain("fix the parser");

    for (const client of [codex, second]) {
      client.locateNativeSession = async (handle) => ({
        handle,
        home: `/accounts/${client.provider}`,
        backend: "codex",
      });
      client.carryNativeSession = async (source) => ({
        ...source.handle,
        provider: client.provider,
      });
    }

    // Twice: a native carry the target account refuses, then "continue with recorded context".
    let prompt = first;
    for (const [round, target] of [codex, second].entries()) {
      const carried = await switchTo(target);
      expect(await lastSwitchNative()).toBe(true);
      expect(readCarriedInstructions(carried)).toBe(readCarriedInstructions(prompt));
      target.script.outcomes.push({ fail: "invalid_encrypted_content" });
      await owner.send(agent.id, `round ${round + 1}`);
      const offer = offeredSwitch(manager, agent.id);
      if (!offer) throw new Error("Expected the recorded-context offer");
      prompt = await switchTo(target, offer);
      expect(records(prompt)).toEqual(one);
      expect(target.created.at(-1)?.systemPrompt).toBe(prompt);
      const record = recordedContext(owed());
      expect(record).toContain("fix the parser");
      expect(record).toContain(`round ${round + 1}`);
      expect(record).not.toContain("profile-switch-handoff");
    }

    // A native carry keeps the handoff in force, still one record.
    const final = await switchTo(codex);
    expect(await lastSwitchNative()).toBe(true);
    expect(records(final)).toEqual(one);
    expect(readCarriedInstructions(final)).toBe(readCarriedInstructions(prompt));
    // No message reached the session since its record was drawn, so the carry still owes it.
    expect(recordedContext(owed())).toContain("fix the parser");
  } finally {
    owner.queue.close();
    await manager.closeAgent(agent.id);
    cleanup();
  }
});

test("carried switch markers fall where their switches happened and drop no history", async () => {
  const at = (second: number | null, text: string): AgentStreamEvent => ({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text },
    ...(second === null ? {} : { timestamp: `2026-01-01T00:00:0${second}.000Z` }),
  });
  const carried = [2, 4].map((second) => ({
    switchedAt: `2026-01-01T00:00:0${second}.000Z`,
    marker: {
      type: "profile_switch" as const,
      switchId: `switch-${second}`,
      reason: "manual" as const,
      from: { provider: "codex" },
      to: { provider: "codex-second" },
      carriedContextChars: 0,
      nativeSession: true,
    },
  }));
  const replay = async (events: AgentStreamEvent[]) => {
    const seen: string[] = [];
    for await (const event of insertCarriedSwitchMarkers(events, "codex", carried)) {
      if (event.type !== "timeline") continue;
      seen.push(event.item.type === "profile_switch" ? event.item.switchId : "row");
    }
    return seen;
  };
  expect(await replay([at(1, "a"), at(null, "undated"), at(3, "b"), at(5, "c")])).toEqual([
    "row",
    "row",
    "switch-2",
    "row",
    "switch-4",
    "row",
  ]);
  // Nothing recorded after the switches, as after a rewind to an earlier message.
  expect(await replay([at(1, "a")])).toEqual(["row", "switch-2", "switch-4"]);
  expect(
    splitCarriedSwitches([
      { ...carried[0], marker: { ...carried[0].marker, nativeSession: undefined } },
      carried[1],
    ]),
  ).toMatchObject({
    retained: { marker: { switchId: "switch-2" } },
    carried: [{ marker: { switchId: "switch-4" } }],
  });
});

test.each(["permission", "running"])("a switch refuses while busy (%s)", async (busy) => {
  const { workdir, manager, codex, cleanup } = await fixture();
  let run: Promise<unknown> | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    if (busy === "running") {
      run = manager.runAgent(agent.id, "Keep running until the fixture completes the turn");
      await manager.waitForAgentRunStart(agent.id);
      expect(manager.hasInFlightRun(agent.id)).toBe(true);
    } else
      manager.getAgent(agent.id)?.pendingPermissions.set("permission", {
        id: "permission",
        provider: "codex",
        name: "Bash",
        kind: "tool",
      });
    await expect(
      manager.switchAgentProfile(agent.id, {
        config: { provider: "claude", cwd: workdir },
        reason: "manual",
        carriedContextChars: 0,
      }),
    ).rejects.toThrow("Wait for the current turn");
  } finally {
    for (const session of codex.sessions) session.completeTurn();
    await run;
    await manager.flush();
    cleanup();
  }
});

test("only an out-of-date app is told to reload when a busy thread refuses its switch", () => {
  const busy = { agentId: "a", outcome: "refused", error: "Wait", refusalCode: "busy" } as const;
  const outdated = { ownerApp: true, stopsTurn: false };
  expect(explainOutdatedAppRefusal(busy, outdated).error).toBe(OUTDATED_APP_SWITCH_ERROR);
  expect(explainOutdatedAppRefusal(busy, { ownerApp: true, stopsTurn: true })).toBe(busy);
  expect(explainOutdatedAppRefusal(busy, { ownerApp: false, stopsTurn: false })).toBe(busy);
  const other = { ...busy, refusalCode: "target-unavailable" };
  expect(explainOutdatedAppRefusal(other, outdated)).toBe(other);
});

test("a thread whose retained history is missing still loads with its switch marker", async () => {
  const { workdir, claude, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "earlier" });
    await manager.switchAgentProfile(agent.id, {
      config: { provider: "claude", cwd: workdir },
      reason: "manual",
      carriedContextChars: 0,
    });
    const marker = (await manager.getTimelineRows(agent.id)).at(-1)?.item;
    await manager.flush();
    rmSync(join(workdir, "agent-switch-history"), { recursive: true, force: true });

    claude.history = [{ type: "assistant_message", text: "later" }];
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      marker,
      { type: "assistant_message", text: "later" },
    ]);
  } finally {
    await manager.flush();
    cleanup();
  }
});

test("an unloaded thread switches without the previous provider and retains its history", async () => {
  const { workdir, storage, manager, claude, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "original-workspace",
      labels: { purpose: "recovery" },
    });
    await manager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    if (!record) throw new Error("Missing source record");
    const reader = new AgentManager({
      clients: { claude },
      registry: storage,
      logger: createTestLogger(),
    });
    const rows = [
      {
        seq: 1,
        timestamp: record.createdAt,
        item: { type: "user_message" as const, text: "Keep the existing plan" },
      },
    ];
    const switched = await reader.switchAgentProfile(agent.id, {
      config: { provider: "claude", cwd: workdir },
      reason: "manual",
      carriedContextChars: 22,
      storedSource: { record, rows },
    });
    expect(switched).toMatchObject({
      id: agent.id,
      provider: "claude",
      workspaceId: "original-workspace",
      labels: { purpose: "recovery" },
    });
    expect((await reader.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      rows[0].item,
      expect.objectContaining({
        type: "profile_switch",
        from: expect.objectContaining({ provider: "codex" }),
      }),
    ]);
    await reader.flush();
    await reader.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await reader.hydrateTimelineFromProvider(agent.id);
    expect((await reader.getTimelineRows(agent.id))[0]?.item).toEqual(rows[0].item);
    await reader.closeAgent(agent.id);
  } finally {
    await manager.flush();
    cleanup();
  }
});

test("a cold profile switch retains recovered owner commands and their provenance", async () => {
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    const command = "printf sample";
    const result = { command, cwd: workdir, outcome: "exited" as const, exitCode: 0 };
    let now = "2026-05-01T10:02:00.000Z";
    const original = new OwnerCommandLedger(workdir, () => new Date(now));
    await original.begin({ agentId: agent.id, id: "interrupted", command, cwd: workdir });
    now = "2026-05-01T10:03:00.000Z";
    await original.begin({ agentId: agent.id, id: "delivered", command, cwd: workdir });
    await original.finish(agent.id, "delivered", { ...result, output: "sample" });
    await original.settleDelivery(agent.id, "delivered", "delivered");
    now = "2026-05-01T10:06:00.000Z";
    const recovered = new OwnerCommandLedger(workdir, () => new Date(now));
    await recovered.load();
    manager.setOwnerCommandRecords(recovered);

    const dependencies = switchDependencies(manager, storage);
    dependencies.providerSnapshotManager.readSessionHistory = async function* () {
      yield {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-01T10:00:00.000Z",
        item: { type: "user_message", text: "Earlier" },
      };
      yield {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-01T10:03:00.000Z",
        item: {
          type: "user_message",
          text: formatAgentMessage({
            id: "delivered",
            source: { kind: "owner-command", ...result },
            text: formatOwnerCommandBody("sample"),
          }),
        },
      };
      yield {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-01T10:05:00.000Z",
        item: {
          type: "tool_call",
          callId: "paseo-owner-command:delivered",
          name: "owner_command",
          status: "completed",
          error: null,
          detail: { type: "shell", command, output: "provider supplied", exitCode: 0 },
        },
      };
    };
    await switchAgentProfileCommand(dependencies, { agentId: agent.id, provider: "claude" });
    const expected = [
      { type: "user_message", text: "Earlier" },
      { type: "tool_call", callId: "paseo-owner-command:interrupted", name: "owner_command" },
      {
        type: "tool_call",
        callId: "paseo-owner-command:delivered",
        name: "owner_command",
        detail: { output: "sample" },
      },
      {
        type: "tool_call",
        callId: "agent:paseo-owner-command:delivered",
        name: "agent_owner_command",
      },
      { type: "profile_switch" },
    ];
    expect(manager.getTimeline(agent.id)).toMatchObject(expected);

    const record = await storage.get(agent.id);
    const profileSwitch = record?.profileSwitches?.at(-1);
    if (!record || !profileSwitch) throw new Error("Missing switch record");
    const segment = await storage.switchHistory.read(agent.id, profileSwitch.marker.switchId);
    if (!segment) throw new Error("Missing retained segment");
    const retained = [];
    for await (const event of segment) retained.push(event);
    expect(retained.map(({ item }) => item)).toMatchObject(expected);
    expect(retained.filter(({ origin }) => origin === "owner-command")).toHaveLength(2);

    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id);
    expect(manager.getTimeline(agent.id)).toMatchObject(expected);

    const legacyId = randomUUID();
    await storage.switchHistory.writeSegment(agent.id, {
      switchId: legacyId,
      previousSwitchId: null,
      events: [
        {
          timestamp: "2026-05-01T10:03:00.000Z",
          item: {
            type: "tool_call",
            callId: "paseo-owner-command:delivered",
            name: "owner_command",
            status: "completed",
            error: null,
            detail: { type: "shell", command, output: "unverified segment output", exitCode: 0 },
            metadata: { ownerCommand: true },
          },
        },
      ],
    });
    const legacy = await manager.readStoredSwitchHistory(
      {
        ...record,
        profileSwitches: [
          { ...profileSwitch, marker: { ...profileSwitch.marker, switchId: legacyId } },
        ],
      },
      dependencies.providerSnapshotManager.readSessionHistory(),
    );
    // The synthetic provider still supplies the verified record. The old segment's claim
    // cannot create a second owner row or substitute its output.
    const restored = legacy.filter(
      ({ item }) => item.type === "tool_call" && item.callId === "paseo-owner-command:delivered",
    );
    expect(restored.map(({ item }) => item)).toMatchObject([
      { name: "owner_command", detail: { output: "sample" } },
    ]);
    expect(
      legacy.some(
        ({ item }) =>
          item.type === "tool_call" &&
          item.detail.type === "shell" &&
          item.detail.output === "unverified segment output",
      ),
    ).toBe(false);
    await manager.closeAgent(agent.id);
  } finally {
    await manager.flush();
    cleanup();
  }
});

test.each([false, true])(
  "recovery reads a disabled Claude account transcript (removed: %s)",
  async (removed) => {
    const { workdir, storage, codex, cleanup, manager } = await fixture();
    const configDir = join(workdir, "old-claude-account");
    const transcriptDir = claudeProjectDirSync(workdir, { configDir });
    mkdirSync(transcriptDir, { recursive: true });
    const sessionId = randomUUID();
    const userMessageId = randomUUID();
    writeFileSync(
      join(transcriptDir, `${sessionId}.jsonl`),
      [
        {
          type: "user",
          uuid: userMessageId,
          sessionId,
          cwd: workdir,
          message: { role: "user", content: "Preserve my approved plan" },
        },
        {
          type: "assistant",
          uuid: randomUUID(),
          sessionId,
          cwd: workdir,
          message: { role: "assistant", content: "The next step is validation" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const provider = "claude-retired";
    const snapshots = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        [provider]: {
          extends: "claude",
          label: "Retired account",
          enabled: false,
          removed,
          env: { CLAUDE_CONFIG_DIR: configDir },
        },
      },
      extraClients: { codex },
    });
    const reader = new AgentManager({
      clients: { codex },
      registry: storage,
      logger: createTestLogger(),
    });
    try {
      expect(snapshots.listRegisteredProviderIds({ enabledOnly: true })).not.toContain(provider);
      const id = randomUUID();
      const now = new Date().toISOString();
      await storage.upsert({
        id,
        provider,
        cwd: workdir,
        workspaceId: "retained-workspace",
        title: "Original task",
        labels: {},
        createdAt: now,
        updatedAt: now,
        lastStatus: "closed",
        config: null,
        persistence: { provider, sessionId, metadata: { cwd: workdir } },
        tasks: [
          { id: "task", text: "Validate", completed: false, source: "vorteo", status: "pending" },
        ],
        journal: [{ id: randomUUID(), sequence: 1, timestamp: now, text: "Approved scope" }],
      });
      const queueRoot = join(workdir, "queue");
      const queueStore = new MessageQueueStore(queueRoot);
      await queueStore.mutate(id, {
        kind: "enqueue",
        operationId: "enqueue",
        messageId: "pending",
        text: "Preserve my approved plan",
        attachments: [],
      });
      await queueStore.claim(id);
      await queueStore.recordProviderMessageId({
        agentId: id,
        messageId: "pending",
        providerMessageId: userMessageId,
      });
      const queue = new MessageQueueService(queueStore, new QueueAttachmentStore(queueRoot));
      // Cover both an uninitialized delivery and a recovered uncertain delivery.
      if (removed) await queue.read(id);
      let queueChanges = 0;
      queue.subscribe(id, () => queueChanges++);
      reader.setMessageQueueControl(queue);
      const queueBefore = await queueStore.read(id);
      const queueFilesBefore = readdirSync(queueRoot).map((file) =>
        readFileSync(join(queueRoot, file), "utf8"),
      );
      const before = await storage.get(id);
      if (!before?.persistence) throw new Error("Missing saved thread");
      const loadHistory = () =>
        reader.readStoredSwitchHistory(
          before,
          snapshots.readSessionHistory(before.persistence!, { provider, cwd: workdir }),
        );
      const tail = await reader.fetchSavedTimeline(id, { limit: 1 }, loadHistory);
      expect(tail.rows.map((row) => row.item)).toMatchObject([
        { type: "assistant_message", text: "The next step is validation" },
      ]);
      const older = await reader.fetchSavedTimeline(
        id,
        {
          direction: "before",
          cursor: { epoch: tail.epoch, seq: tail.startSeq! },
          limit: 1,
        },
        loadHistory,
      );
      expect(older.epoch).toBe(tail.epoch);
      expect(older.staleCursor).toBe(false);
      expect(older.rows.map((row) => row.item)).toMatchObject([
        { type: "user_message", text: "Preserve my approved plan" },
      ]);
      expect(reader.getAgent(id)).toBeNull();
      expect(await storage.get(id)).toEqual(before);
      expect(codex.created).toHaveLength(0);
      expect(codex.resumed).toHaveLength(0);
      expect(queueChanges).toBe(0);
      expect(await queueStore.read(id)).toEqual(queueBefore);
      expect(
        readdirSync(queueRoot).map((file) => readFileSync(join(queueRoot, file), "utf8")),
      ).toEqual(queueFilesBefore);
      appendFileSync(
        join(transcriptDir, `${sessionId}.jsonl`),
        "\n" +
          JSON.stringify({
            type: "assistant",
            uuid: randomUUID(),
            sessionId,
            cwd: workdir,
            message: { role: "assistant", content: "New saved result" },
          }),
      );
      const changed = await reader.fetchSavedTimeline(
        id,
        {
          direction: "before",
          cursor: { epoch: tail.epoch, seq: tail.startSeq! },
          limit: 1,
        },
        loadHistory,
      );
      expect(changed.epoch).not.toBe(tail.epoch);
      expect(changed.staleCursor).toBe(true);
      expect(changed.reset).toBe(true);
      expect(changed.rows.map((row) => row.item)).toMatchObject([
        { type: "assistant_message", text: "New saved result" },
      ]);
      expect(queueChanges).toBe(0);
      expect(await queueStore.read(id)).toEqual(queueBefore);
      // Positive control: these same rows really can reconcile the uncertain message.
      await queue.read(id);
      const reconciliation = await queueStore.reconcileHistory(
        id,
        (await loadHistory()).map((row) => ({
          type: "timeline",
          provider,
          item: row.item,
          timestamp: row.timestamp,
        })),
      );
      expect(reconciliation.changed).toBe(true);
      codex.createError = new Error("Replacement failed");
      await expect(
        switchAgentProfileCommand(
          {
            agentManager: reader,
            agentStorage: storage,
            providerSnapshotManager: snapshots,
            logger: createTestLogger(),
          },
          { agentId: id, provider: "codex" },
        ),
      ).rejects.toThrow("Replacement failed");
      expect(await storage.get(id)).toEqual(before);
      codex.createError = null;
      await switchAgentProfileCommand(
        {
          agentManager: reader,
          agentStorage: storage,
          providerSnapshotManager: snapshots,
          logger: createTestLogger(),
        },
        { agentId: id, provider: "codex" },
        { standingInstructions: "You are the Foreman." },
      );
      // Standing instructions, such as a Factory charter, lead the new session's prompt.
      expect(codex.created.at(-1)?.systemPrompt).toMatch(/^You are the Foreman\.\n\n/);
      const owed = reader.getAgent(id)?.profileSwitches?.at(-1)?.pendingContext;
      expect(owed).toContain("Preserve my approved plan");
      expect(owed).toContain("The next step is validation");
      expect(reader.getAgent(id)).toMatchObject({
        workspaceId: "retained-workspace",
        tasks: before?.tasks,
        journal: before?.journal,
      });
      expect(await storage.get(id)).toMatchObject({
        title: "Original task",
        provider: "codex",
        tasks: before?.tasks,
        journal: before?.journal,
      });
      expect(
        (await snapshots.listProviders()).find((entry) => entry.provider === provider)?.enabled,
      ).not.toBe(true);
      await reader.closeAgent(id);
    } finally {
      await snapshots.shutdown();
      await manager.flush();
      cleanup();
    }
  },
);

test("recovery refuses a stale source and unreadable transcript without changing the thread", async () => {
  const { workdir, storage, manager, claude, cleanup } = await fixture();
  const reader = new AgentManager({
    clients: { claude },
    registry: storage,
    logger: createTestLogger(),
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    if (!record) throw new Error("Missing record");
    await expect(reader.readStoredSwitchHistory(record, (async function* () {})())).rejects.toThrow(
      "transcript could not be read",
    );
    await storage.setTitle(agent.id, "Changed while selecting");
    await expect(
      reader.switchAgentProfile(agent.id, {
        config: { provider: "claude", cwd: workdir },
        reason: "manual",
        carriedContextChars: 0,
        storedSource: { record, rows: [] },
      }),
    ).rejects.toThrow("thread changed");
    expect(claude.created).toHaveLength(0);
    expect((await storage.get(agent.id))?.provider).toBe("codex");
  } finally {
    await manager.flush();
    cleanup();
  }
});

test.each(["opencode", "opencode-retired"])(
  "refuses unsafe native history for %s before creating a client",
  async (provider) => {
    const snapshots = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        "opencode-retired": {
          extends: "opencode",
          label: "Retired OpenCode",
          enabled: false,
          removed: true,
        },
      },
    });
    try {
      const history = snapshots.readSessionHistory(
        { provider, sessionId: "must-not-resume" },
        { provider, cwd: "/nonexistent-history-reader" },
      );
      await expect(history.next()).rejects.toThrow("Saved OpenCode history cannot be read safely");
    } finally {
      await snapshots.shutdown();
    }
  },
);

test("legacy switch snapshots migrate to verified segments without deleting any original", async () => {
  const { workdir, storage, cleanup } = await fixture();
  try {
    const marker = (switchId: string) => ({
      type: "profile_switch" as const,
      switchId,
      reason: "manual" as const,
      from: { provider: "codex" },
      to: { provider: "claude" },
      carriedContextChars: 0,
    });
    const at = "2026-11-01T00:00:00.000Z";
    const events = [
      { timestamp: at, item: { type: "user_message", text: "first ✓ {not a brace}" } },
      { timestamp: at, item: marker("one") },
      { timestamp: at, turnId: "t", item: { type: "assistant_message", text: 'quoted "]" text' } },
      { timestamp: at, item: marker("two") },
    ];
    const dir = join(workdir, "agent-switch-history", "legacy-agent");
    mkdirSync(dir, { recursive: true });
    const write = (name: string, value: unknown) =>
      writeFileSync(join(dir, name), JSON.stringify(value, null, 2));
    // "zero" holds history the newest snapshot lacks, as when a thread loaded marker-only.
    write("zero.json", {
      switchId: "zero",
      events: [
        { timestamp: at, item: { type: "user_message", text: "lost" } },
        { timestamp: at, item: marker("zero") },
      ],
    });
    write("one.json", { switchId: "one", events: events.slice(0, 2) });
    write("two.json", { switchId: "two", events });
    writeFileSync(join(dir, "stale.segment.jsonl.migrating"), "partial");

    // A truncated newest snapshot leaves every original snapshot and no segments, and is not
    // retried until the daemon restarts.
    const intact = readFileSync(join(dir, "two.json"), "utf8");
    writeFileSync(join(dir, "two.json"), intact.slice(0, intact.length / 2));
    expect(await storage.switchHistory.read("legacy-agent", "two")).toBeNull();
    // A stale staging file from an earlier crash is cleared before staging begins.
    expect(readdirSync(dir).sort()).toEqual(["one.json", "two.json", "zero.json"]);
    writeFileSync(join(dir, "two.json"), intact);
    expect(await storage.switchHistory.read("legacy-agent", "two")).toBeNull();

    const restarted = new AgentStorage(join(workdir, "agents"), createTestLogger());
    const read = async (switchId: string) => {
      const replayed = [];
      for await (const event of (await restarted.switchHistory.read("legacy-agent", switchId)) ??
        [])
        replayed.push(event);
      return replayed;
    };
    expect(await read("two")).toEqual(events);
    expect(readdirSync(dir).sort()).toEqual([
      "one.json",
      "one.segment.jsonl",
      "two.json",
      "two.segment.jsonl",
      "zero.json",
    ]);
    // The record lists "zero", which the chain lacks, so nothing may be pruned.
    const all = ["zero", "one", "two"];
    expect(await restarted.switchHistory.inspectChain("legacy-agent", all)).toEqual({
      switchIds: ["one", "two"],
      complete: false,
    });
    await restarted.switchHistory.pruneUnreferenced("legacy-agent", all);
    expect(readdirSync(dir)).toContain("zero.json");

    // After a rollback an older daemon wrote "three" with only the "two" marker before it.
    // Migration chains onto the existing "two" segment instead of overwriting it.
    const twoSegment = readFileSync(join(dir, "two.segment.jsonl"), "utf8");
    const later = [
      { timestamp: at, item: marker("two") },
      { timestamp: at, item: { type: "assistant_message", text: "after rollback" } },
      { timestamp: at, item: marker("three") },
    ];
    write("three.json", { switchId: "three", events: later });
    expect(await read("three")).toEqual([...events, ...later.slice(1)]);
    expect(readFileSync(join(dir, "two.segment.jsonl"), "utf8")).toBe(twoSegment);
  } finally {
    cleanup();
  }
});

const SOURCE_MODEL = "claude-opus-5-5";
const TARGET_DEFAULT = "claude-sonnet-5";

function modelCatalog(provider: string): ProviderCatalog {
  const thinkingOptions = buildThinkingOptions(
    ["low", "medium", "high", "xhigh", "max"],
    true,
    "high",
  );
  return {
    models: [
      {
        provider,
        id: SOURCE_MODEL,
        label: "Opus 5.5",
        isDefault: false,
        thinkingOptions: buildThinkingOptions(
          ["low", "medium", "high", "xhigh", "max"],
          false,
          "medium",
        ),
        defaultThinkingOptionId: "medium",
      },
      {
        provider,
        id: TARGET_DEFAULT,
        label: "Sonnet 5",
        isDefault: true,
        thinkingOptions,
        defaultThinkingOptionId: "high",
      },
    ],
    modes: [
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "bypassPermissions", label: "Bypass" },
    ],
  };
}

function switchDependencies(manager: AgentManager, storage: AgentStorage) {
  return {
    agentManager: manager,
    agentStorage: storage,
    logger: createTestLogger(),
    providerSnapshotManager: {
      async listModels() {
        return [];
      },
      async resolveCreateConfig(
        input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
      ) {
        return { modeId: input.requestedMode, featureValues: input.featureValues };
      },
      async *readSessionHistory(): AsyncGenerator<AgentStreamEvent> {
        yield {
          type: "timeline",
          provider: "codex",
          item: { type: "user_message", text: "Retained work" },
        };
      },
    },
  };
}

test("account-only model-dependent features preserve the created and stored source model", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.catalog = modelCatalog(codex.provider);
    second.catalog = modelCatalog(second.provider);
    codex.modelDependentFeatures = second.modelDependentFeatures = true;
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        featureValues: { fast_mode: false, chrome: false },
      },
      undefined,
      { workspaceId: undefined },
    );
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      {
        agentId: agent.id,
        provider: second.provider,
        explanation: "Continue execution",
      },
      { includeResult: true },
    );
    expect(result).toMatchObject({
      outcome: "switched",
      model: SOURCE_MODEL,
      modeId: "acceptEdits",
      features: { fast_mode: false, chrome: false },
    });
    expect(second.created[0]?.model).toBe(SOURCE_MODEL);
    await manager.flush();
    expect((await storage.get(agent.id))?.config?.model).toBe(SOURCE_MODEL);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  {
    scenario: "thinking supported only by source",
    sourceModel: SOURCE_MODEL,
    thinking: "xhigh",
    outcome: "switched",
  },
  {
    scenario: "thinking supported only by default",
    sourceModel: SOURCE_MODEL,
    thinking: "off",
    outcome: "refused",
  },
  {
    scenario: "missing carried model",
    sourceModel: SOURCE_MODEL,
    thinking: undefined,
    outcome: "refused",
  },
])("account-only $scenario", async ({ scenario, sourceModel, thinking, outcome }) => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.catalog = modelCatalog(codex.provider);
    second.catalog = modelCatalog(second.provider);
    // Sonnet 4.6 has standard effort, Opus 5.5 has xhigh but no disabled thinking.
    if (scenario === "thinking supported only by source") {
      second.catalog.models = second.catalog.models.map((model) => ({
        ...model,
        isDefault: model.id === "claude-sonnet-4-6",
      }));
    }
    if (scenario === "missing carried model")
      second.catalog.models = second.catalog.models.filter((model) => model.id !== sourceModel);
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: sourceModel,
        modeId: "acceptEdits",
        thinkingOptionId: thinking,
      },
      undefined,
      { workspaceId: undefined },
    );
    await manager.flush();
    const before = await storage.get(agent.id);
    const timeline = await manager.getTimelineRows(agent.id);
    const journal = await manager.readJournal(agent.id);
    const session = agent.session;
    let closes = 0;
    codex.sessions[0]!.beforeClose = async () => {
      closes += 1;
    };
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      {
        agentId: agent.id,
        provider: second.provider,
        explanation: "Continue execution",
      },
      { includeResult: true },
    );
    expect(result.outcome).toBe(outcome);
    if (outcome === "refused") {
      expect(result.refusalCode).toBe("incompatible-target");
      expect(closes).toBe(0);
      expect(second.created).toEqual([]);
      expect(manager.getAgent(agent.id)?.session).toBe(session);
      await manager.flush();
      expect(await storage.get(agent.id)).toEqual(before);
      expect(await manager.getTimelineRows(agent.id)).toEqual(timeline);
      expect(await manager.readJournal(agent.id)).toEqual(journal);
    } else {
      expect(second.created[0]).toMatchObject({ model: sourceModel, thinkingOptionId: thinking });
      await manager.flush();
      expect((await storage.get(agent.id))?.config?.model).toBe(sourceModel);
    }
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  {
    scenario: "stored beats runtime",
    stored: SOURCE_MODEL,
    runtime: TARGET_DEFAULT,
    unloaded: false,
  },
  { scenario: "unset uses runtime", stored: undefined, runtime: SOURCE_MODEL, unloaded: false },
  {
    scenario: "unloaded uses persisted runtime",
    stored: undefined,
    runtime: SOURCE_MODEL,
    unloaded: true,
  },
  {
    scenario: "unknown ignores frozen profile and defaults",
    stored: undefined,
    runtime: null,
    unloaded: false,
  },
  {
    scenario: "unloaded unknown ignores frozen profile and defaults",
    stored: undefined,
    runtime: null,
    unloaded: true,
  },
])("account-only source resolution: $scenario", async ({ stored, runtime, unloaded }) => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  let active = manager;
  try {
    codex.catalog = modelCatalog(codex.provider);
    codex.runtimeModel = runtime;
    second.catalog = modelCatalog(second.provider);
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        profileLaunch: {
          profile: { id: "frozen", name: "Frozen", provider: codex.provider, model: SOURCE_MODEL },
        },
      },
      undefined,
      { workspaceId: undefined },
    );
    const live = manager.getAgent(agent.id);
    if (!live) throw new Error("Missing live source");
    live.config.model = stored;
    expect(live.runtimeInfo?.model).toBe(runtime);
    if (unloaded) {
      await manager.closeAgent(agent.id);
      const record = await storage.get(agent.id);
      if (!record) throw new Error("Missing stored source");
      expect(record.runtimeInfo?.model).toBe(runtime);
      expect(record.config?.model).toBe(stored);
      active = new AgentManager({
        clients: { "codex-second": second },
        registry: storage,
        providerDefinitions: {
          codex: { enabled: true },
          "codex-second": { enabled: true, derivedFromProviderId: "codex" },
        },
        logger: createTestLogger(),
      });
    }
    await active.flush();
    const before = await storage.get(agent.id);
    const result = await switchAgentProfileCommand(
      switchDependencies(active, storage),
      {
        agentId: agent.id,
        provider: second.provider,
        explanation: "Continue execution",
      },
      { includeResult: true },
    );
    if (runtime === null) {
      expect(result).toMatchObject({ outcome: "refused", refusalCode: "incompatible-target" });
      expect(second.created).toEqual([]);
      await active.flush();
      expect(await storage.get(agent.id)).toEqual(before);
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "switched" });
      expect(second.created[0]?.model).toBe(SOURCE_MODEL);
      await active.flush();
      expect((await storage.get(agent.id))?.config?.model).toBe(SOURCE_MODEL);
    }
    await active.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  {
    scenario: "named profile beats an explicit model",
    explicit: SOURCE_MODEL,
    profile: TARGET_DEFAULT,
    expected: TARGET_DEFAULT,
  },
  {
    scenario: "profile beats source",
    explicit: undefined,
    profile: TARGET_DEFAULT,
    expected: TARGET_DEFAULT,
  },
  { scenario: "source fallback", explicit: undefined, profile: undefined, expected: SOURCE_MODEL },
])("coordinator model precedence: $scenario", async ({ explicit, profile, expected }) => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.catalog = modelCatalog(codex.provider);
    second.catalog = modelCatalog(second.provider);
    const agent = await manager.createAgent(
      { provider: codex.provider, cwd: workdir, model: SOURCE_MODEL, modeId: "acceptEdits" },
      undefined,
      { workspaceId: undefined },
    );
    const result = await switchAgentProfileCommand(
      {
        ...switchDependencies(manager, storage),
        getAgentProfiles: () => [
          { id: "target", name: "Target", provider: second.provider, model: profile },
        ],
      },
      {
        agentId: agent.id,
        provider: second.provider,
        model: explicit,
        profileId: profile ? "target" : undefined,
        explanation: "Continue execution",
      },
      { includeResult: true },
    );
    expect(result.outcome).toBe("switched");
    expect(second.created[0]?.model).toBe(expected);
    await manager.flush();
    expect((await storage.get(agent.id))?.config?.model).toBe(expected);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  {
    scenario: "same family without profile",
    cross: false,
    profile: false,
    explicit: false,
    unset: false,
  },
  {
    scenario: "same family with profile",
    cross: false,
    profile: true,
    explicit: true,
    unset: false,
  },
  {
    scenario: "cross family without model or thinking",
    cross: true,
    profile: false,
    explicit: false,
    unset: false,
  },
  {
    scenario: "cross family with model and thinking",
    cross: true,
    profile: false,
    explicit: true,
    unset: false,
  },
  {
    scenario: "same family source model unset",
    cross: false,
    profile: false,
    explicit: false,
    unset: true,
  },
])("app comparison: $scenario", async ({ cross, profile, explicit, unset }) => {
  const { workdir, storage, manager, codex, claude, second, cleanup } = await fixture();
  try {
    const target = cross ? claude : second;
    codex.catalog = modelCatalog(codex.provider);
    target.catalog = modelCatalog(target.provider);
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        thinkingOptionId: "high",
        featureValues: { fast_mode: false, chrome: false },
      },
      undefined,
      { workspaceId: undefined },
    );
    if (unset) {
      const live = manager.getAgent(agent.id);
      if (!live) throw new Error("Missing source");
      live.config.model = undefined;
      expect(live.runtimeInfo?.model).toBe(SOURCE_MODEL);
    }
    const result = await switchAgentProfileCommand(
      {
        ...switchDependencies(manager, storage),
        getAgentProfiles: () => [
          {
            id: "target",
            name: "Target",
            provider: target.provider,
            model: TARGET_DEFAULT,
            modeId: "bypassPermissions",
            thinkingOptionId: "low",
            featureValues: { chrome: true },
          },
        ],
      },
      {
        agentId: agent.id,
        provider: target.provider,
        profileId: profile ? "target" : undefined,
        model: explicit ? SOURCE_MODEL : undefined,
        thinkingOptionId: explicit ? "high" : undefined,
      },
      { includeResult: true },
    );
    const expectedModel = explicit && !profile ? SOURCE_MODEL : TARGET_DEFAULT;
    // The owner's plain move within a family keeps the thread's own mode and thinking level.
    const keepsOwn = !cross && !profile;
    let expectedThinking: string | null = null;
    if (explicit || keepsOwn) expectedThinking = "high";
    if (profile) expectedThinking = "low";
    let expectedMode: string | null = null;
    if (keepsOwn) expectedMode = "acceptEdits";
    if (profile) expectedMode = "bypassPermissions";
    const expectedFeatures = profile ? { chrome: true } : {};
    const observed = {
      outcome: result.outcome,
      provider: result.provider,
      model: result.model,
      mode: result.modeId,
      thinking: result.thinkingOptionId,
      features: result.features,
      refusalCode: result.refusalCode ?? null,
    };
    expect(observed).toEqual({
      outcome: "switched",
      provider: target.provider,
      model: expectedModel,
      mode: expectedMode,
      thinking: expectedThinking,
      features: expectedFeatures,
      refusalCode: null,
    });
    const created = target.created[0];
    expect(created).toMatchObject({ model: expectedModel });
    await manager.flush();
    const stored = (await storage.get(agent.id))?.config;
    assertAppConfig(created, expectedModel, expectedMode, expectedThinking, expectedFeatures);
    assertAppConfig(stored, expectedModel, expectedMode, expectedThinking, expectedFeatures);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test("realistic fake lifecycle carries the model in both directions including an unloaded source", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "claude-account-switch-"));
  const logger = createTestLogger();
  const storage = new TestStorage(join(workdir, "agents"), logger);
  await storage.initialize();
  const source = new FakeClient("claude");
  const target = new FakeClient("claude-second");
  for (const client of [source, target]) {
    client.catalog = modelCatalog(client.provider);
    client.modelDependentFeatures = true;
  }
  const managerOptions = {
    clients: { claude: source, "claude-second": target },
    registry: storage,
    logger,
    providerDefinitions: {
      claude: { enabled: true },
      "claude-second": { enabled: true, derivedFromProviderId: "claude" },
    },
  };
  let manager = new AgentManager(managerOptions);
  let agentId: string | undefined;
  let run: ReturnType<AgentManager["runAgent"]> | undefined;
  try {
    const dependencies = {
      ...switchDependencies(manager, storage),
      getAgentProfiles: () => [
        {
          id: "source",
          name: "Source",
          provider: source.provider,
          model: SOURCE_MODEL,
          modeId: "bypassPermissions",
          featureValues: { fast_mode: false, chrome: false },
        },
      ],
    };
    const { snapshot } = await createAgentCommand(dependencies, {
      kind: "session",
      config: { provider: source.provider, cwd: workdir, profileId: "source" },
      workspaceId: "fake-workspace",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    });
    agentId = snapshot.id;
    expect(source.created[0]).toMatchObject({ model: SOURCE_MODEL, modeId: "bypassPermissions" });
    expect(snapshot.config.thinkingOptionId).toBeUndefined();
    run = manager.runAgent(agentId, "Remember the first turn");
    await manager.waitForAgentRunStart(agentId);
    source.sessions[0]!.completeTurn("The first turn completed");
    await run;
    run = undefined;
    await manager.setAgentMode(agentId, "acceptEdits");
    expect(await source.sessions[0]!.getCurrentMode()).toBe("acceptEdits");
    await manager.closeAgent(agentId);
    manager = new AgentManager(managerOptions);
    expect(manager.getAgent(agentId)).toBeNull();
    let historyCalls = 0;
    const switchedDependencies = {
      ...switchDependencies(manager, storage),
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        ...dependencies.providerSnapshotManager,
        async *readSessionHistory(): AsyncGenerator<AgentStreamEvent> {
          historyCalls += 1;
          yield* source.sessions[0]!.streamHistory();
        },
      },
    };
    const beforeCalls = [
      source.providerCalls,
      target.providerCalls,
      source.created.length,
      target.created.length,
    ];
    const preview = await switchAgentProfileCommand(
      switchedDependencies,
      {
        agentId,
        provider: target.provider,
        explanation: "Continue approved work",
        dryRun: true,
      },
      { includeResult: true },
    );
    expect(preview.preview).toEqual({ sourceEligible: true, targetChecked: false });
    expect([
      source.providerCalls,
      target.providerCalls,
      source.created.length,
      target.created.length,
    ]).toEqual(beforeCalls);
    expect(historyCalls).toBe(0);
    expect(source.resumed).toEqual([]);
    const actor = { kind: "principal" as const, id: "owner" };
    for (const client of [target, source]) {
      const result = await switchAgentProfileCommand(
        switchedDependencies,
        {
          agentId,
          provider: client.provider,
          explanation: "Continue approved work",
        },
        { includeResult: true, actor },
      );
      expect(result).toMatchObject({
        outcome: "switched",
        provider: client.provider,
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        thinkingOptionId: null,
        features: { fast_mode: false, chrome: false },
      });
      expect(result.refusalCode).toBeUndefined();
      expect(client.created.at(-1)).toMatchObject({
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        featureValues: { fast_mode: false, chrome: false },
      });
      expect(client.created.at(-1)?.thinkingOptionId).toBeUndefined();
      expect(owedRecord(manager, agentId)).toContain("Remember the first turn");
      expect(await client.sessions.at(-1)?.getCurrentMode()).toBe("acceptEdits");
      await manager.flush();
      expect((await storage.get(agentId))?.config).toMatchObject({
        model: SOURCE_MODEL,
        modeId: "acceptEdits",
        featureValues: { fast_mode: false, chrome: false },
      });
      expect((await storage.get(agentId))?.config?.thinkingOptionId ?? null).toBeNull();
      const journal = await manager.readJournal(agentId);
      expect(JSON.parse(journal.at(-1)?.machineContext ?? "null")).toMatchObject({
        actor,
        reason: "Continue approved work",
        to: client.provider,
      });
      if (client === source) {
        expect(owedRecord(manager, agentId)).toContain("The second turn completed");
      }
      if (client === target) {
        run = manager.runAgent(agentId, "Continue the second turn");
        await manager.waitForAgentRunStart(agentId);
        target.sessions.at(-1)!.completeTurn("The second turn completed");
        await run;
        run = undefined;
      }
    }
    expect((await storage.get(agentId))?.profileSwitches).toHaveLength(2);
  } finally {
    for (const session of [...source.sessions, ...target.sessions]) session.completeTurn();
    await run;
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

function assertAppConfig(
  config:
    | Pick<AgentSessionConfig, "model" | "modeId" | "thinkingOptionId" | "featureValues">
    | undefined,
  model: string,
  mode: string | null,
  thinking: string | null,
  features: Record<string, boolean>,
) {
  expect(config?.model).toBe(model);
  expect(config?.modeId ?? null).toBe(mode);
  expect(config?.thinkingOptionId ?? null).toBe(thinking);
  expect(config?.featureValues ?? {}).toEqual(features);
}

// Issue 1172: only a feature that is on can be lost in a move, so only that one is ever reported.
// An off value the target does not offer is not stored on it: there is nothing to keep off.
test.each([
  { value: false, kept: {}, dropped: undefined },
  { value: null, kept: {}, dropped: undefined },
  { value: true, kept: {}, dropped: ["fast_mode"] },
])(
  "an account move never stops on feature value $value the target does not offer",
  async ({ value, kept, dropped }) => {
    const { workdir, storage, manager, codex, second, cleanup } = await fixture();
    try {
      const agent = await manager.createAgent(
        {
          provider: codex.provider,
          cwd: workdir,
          model: "model",
          featureValues: { fast_mode: value },
        },
        undefined,
        { workspaceId: undefined },
      );
      const result = await switchAgentProfileCommand(
        switchDependencies(manager, storage),
        { agentId: agent.id, provider: second.provider, explanation: "Continue execution" },
        { includeResult: true, actor: { kind: "principal", id: "owner" } },
      );
      expect(result).toMatchObject({ outcome: "switched", provider: second.provider });
      expect(result.droppedFeatures).toEqual(dropped);
      expect(manager.getAgent(agent.id)?.config.featureValues ?? {}).toEqual(kept);
      const journal = (await manager.readJournal(agent.id)).map((entry) => entry.text).join("\n");
      if (dropped) expect(journal).toContain("does not offer fast_mode");
      else expect(journal).not.toContain("does not offer");
      await manager.closeAgent(agent.id);
    } finally {
      cleanup();
    }
  },
);

test("strict preservation refuses a feature that is on, says what to do, and changes nothing", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: "model",
        featureValues: { fast_mode: true },
      },
      undefined,
      { workspaceId: undefined },
    );
    await manager.flush();
    const before = await storage.get(agent.id);
    const timeline = await manager.getTimelineRows(agent.id);
    const journal = await manager.readJournal(agent.id);
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      {
        agentId: agent.id,
        provider: second.provider,
        explanation: "Continue execution",
        strictFeatures: true,
      },
      { includeResult: true },
    );
    expect(result).toMatchObject({ outcome: "refused", refusalCode: "incompatible-target" });
    expect(result.error).toMatch(/fast_mode.*without strict preservation.*turn it off/);
    expect(second.created).toEqual([]);
    expect(manager.getAgent(agent.id)?.session).toBe(agent.session);
    await manager.flush();
    expect(await storage.get(agent.id)).toEqual(before);
    expect(await manager.getTimelineRows(agent.id)).toEqual(timeline);
    expect(await manager.readJournal(agent.id)).toEqual(journal);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

const planFeature: AgentFeature = { type: "toggle", id: "plan_mode", label: "Plan", value: false };
const chromeFeature: AgentFeature = { type: "toggle", id: "chrome", label: "Chrome", value: false };
const speedFeature: AgentFeature = {
  type: "select",
  id: "service_tier",
  label: "Speed",
  value: "default",
  options: [
    { id: "default", label: "Normal", isDefault: true },
    { id: "fast", label: "Fast" },
  ],
};

/**
 * Like the Codex client: it cannot list features, and each session reports the ones it runs with
 * the values it was started with.
 */
function listsFeaturesOnlyFromSession(client: FakeClient, offered: AgentFeature[]): void {
  const createSession = client.createSession.bind(client);
  const withoutList: { listFeatures?: AgentClient["listFeatures"] } = client;
  client.createSession = async (config) => {
    client.features = offered.map((feature) => {
      const started = config.featureValues?.[feature.id];
      return started === undefined ? feature : ({ ...feature, value: started } as AgentFeature);
    });
    withoutList.listFeatures = FakeClient.prototype.listFeatures;
    try {
      return await createSession(config);
    } finally {
      withoutList.listFeatures = undefined;
    }
  };
  withoutList.listFeatures = undefined;
}

test("a provider that lists features only from a session keeps what the new session runs", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    listsFeaturesOnlyFromSession(codex, [speedFeature, planFeature, chromeFeature]);
    // The second account has no browser access.
    listsFeaturesOnlyFromSession(second, [speedFeature, planFeature]);
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        featureValues: { plan_mode: true, chrome: true, service_tier: "default" },
      },
      undefined,
      { workspaceId: undefined },
    );
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      { agentId: agent.id, provider: "codex-second", model: "model", explanation: "Usage ran out" },
      {
        includeResult: true,
        actor: { kind: "daemon", id: "account-order" },
        accountOrderReturnAfter: null,
      },
    );
    expect(result).toMatchObject({ outcome: "switched", provider: "codex-second" });
    // Plan mode and the default speed go along; only browser access, which is on and which the
    // new session does not run, is reported.
    expect(result.droppedFeatures).toEqual(["chrome"]);
    expect(manager.getAgent(agent.id)?.config.featureValues).toEqual({
      plan_mode: true,
      service_tier: "default",
    });
    expect((await storage.get(agent.id))?.profileSwitches?.at(-1)?.marker.settingsNotKept).toEqual([
      { kind: "feature", id: "chrome", label: "Chrome" },
    ]);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test.each([
  { route: "an automatic move", listed: true, explained: true },
  { route: "the owner's own move", listed: true, explained: false },
  { route: "a move whose features show only in the session", listed: false, explained: true },
  { route: "the owner's move to another provider", listed: true, explained: false, to: "claude" },
])("Plan mode is never dropped: $route is refused", async ({ listed, explained, to }) => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.features = [{ ...planFeature, value: true }];
    if (listed) second.features = [chromeFeature];
    else listsFeaturesOnlyFromSession(second, [chromeFeature]);
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "model", featureValues: { plan_mode: true } },
      undefined,
      { workspaceId: undefined },
    );
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      {
        agentId: agent.id,
        provider: to ?? "codex-second",
        model: "model",
        ...(explained ? { explanation: "Usage ran out" } : {}),
      },
      {
        includeResult: true,
        ...(explained
          ? {
              actor: { kind: "daemon" as const, id: "account-order" },
              accountOrderReturnAfter: null,
            }
          : {}),
      },
    );
    expect(result).toMatchObject({ outcome: "refused", refusalCode: "incompatible-target" });
    await manager.flush();
    const stored = await storage.get(agent.id);
    expect(stored?.provider).toBe("codex");
    expect(stored?.profileSwitches ?? []).toEqual([]);
    if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test("a saved profile's own feature goes onto an account that lists none, and strict refuses a loss", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    const profile = { provider: "codex-second", model: "model" };
    const profiles: AgentProfile[] = [
      { ...profile, id: "fast", name: "Fast", featureValues: { service_tier: "fast" } },
      { ...profile, id: "plain", name: "Plain" },
    ];
    const dependencies = {
      ...switchDependencies(manager, storage),
      getAgentProfiles: () => profiles,
    };
    // A thread with Nodes carries the daemon's Computer Use toggle; the profile does not set it.
    const withNodes = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "model", featureValues: { computer_use: false } },
      undefined,
      { workspaceId: undefined },
    );
    const moved = await switchAgentProfileCommand(
      dependencies,
      { agentId: withNodes.id, provider: "codex-second", profileId: "fast", explanation: "Faster" },
      { includeResult: true },
    );
    expect(moved).toMatchObject({ outcome: "switched", provider: "codex-second" });
    expect(second.created.at(-1)?.featureValues).toEqual({
      service_tier: "fast",
      computer_use: false,
    });
    await manager.closeAgent(withNodes.id);

    codex.features = [{ ...chromeFeature, value: true }];
    second.features = [planFeature];
    const withBrowser = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "model", featureValues: { chrome: true } },
      undefined,
      { workspaceId: undefined },
    );
    const target = {
      agentId: withBrowser.id,
      provider: "codex-second",
      profileId: "plain",
      explanation: "Continue",
    };
    const strict = await switchAgentProfileCommand(
      dependencies,
      { ...target, strictFeatures: true },
      { includeResult: true },
    );
    expect(strict).toMatchObject({ outcome: "refused", refusalCode: "incompatible-target" });
    expect(manager.getAgent(withBrowser.id)?.provider).toBe("codex");
    const lenient = await switchAgentProfileCommand(dependencies, target, { includeResult: true });
    expect(lenient).toMatchObject({ outcome: "switched", droppedFeatures: ["chrome"] });
    await manager.closeAgent(withBrowser.id);
  } finally {
    cleanup();
  }
});

// The night of issue 1172: a workspace of threads with Nodes on an exhausted account, moved as
// the switch tool moves them (select by workspace and source account, then switch each).
test("a batch by workspace and source account moves every thread, whatever features it carries", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.features = [
      { type: "toggle", id: "chrome", label: "Chrome", value: true },
      { type: "toggle", id: "fast_mode", label: "Fast", value: false },
    ];
    second.features = structuredClone(codex.features);
    const create = (
      provider: string,
      workspaceId: string,
      featureValues: Record<string, unknown>,
    ) =>
      manager.createAgent({ provider, cwd: workdir, model: "model", featureValues }, undefined, {
        workspaceId,
      });
    const withNodes = await create("codex", "one", {
      chrome: true,
      fast_mode: false,
      computer_use: false,
    });
    const plain = await create("codex", "one", { chrome: true, fast_mode: false });
    const cleared = await create("codex", "one", {
      chrome: true,
      fast_mode: false,
      computer_use: false,
    });
    await manager.setAgentFeature(cleared.id, "computer_use", null);
    expect(manager.getAgent(cleared.id)?.config.featureValues).toEqual({
      chrome: true,
      fast_mode: false,
    });
    const elsewhere = await create("codex", "two", { chrome: true, fast_mode: false });
    await manager.flush();
    const candidates = selectProfileSwitchCandidates({
      agents: await storage.list(),
      workspaces: [
        { workspaceId: "one", projectId: "project" },
        { workspaceId: "two", projectId: "project" },
      ],
      selection: { sourceProvider: "codex", workspaceId: "one" },
    });
    expect(new Set(candidates)).toEqual(new Set([withNodes.id, plain.id, cleared.id]));
    for (const agentId of candidates) {
      const result = await switchAgentProfileCommand(
        switchDependencies(manager, storage),
        { agentId, provider: second.provider, explanation: "Account ran out" },
        { includeResult: true },
      );
      expect(result).toMatchObject({ outcome: "switched", provider: second.provider });
      expect(result.droppedFeatures).toBeUndefined();
    }
    expect(manager.getAgent(withNodes.id)?.config.featureValues).toEqual({
      chrome: true,
      fast_mode: false,
      computer_use: false,
    });
    expect(manager.getAgent(elsewhere.id)?.provider).toBe("codex");
    for (const agent of [withNodes, plain, cleared, elsewhere]) await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

// Issue 1172 item 3: Computer Use was missing from the access table, so dropping its "off" could
// not be judged a narrowing and a thread with the owner's browser got a reasonless refusal.
test("a saved profile switch keeps the thread's Computer Use value and is not refused for it", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    codex.features = [{ type: "toggle", id: "chrome", label: "Chrome", value: true }];
    second.features = structuredClone(codex.features);
    const caller = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "model" },
      undefined,
      { workspaceId: undefined },
    );
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        featureValues: { chrome: true, computer_use: false },
      },
      undefined,
      { workspaceId: undefined, createdByAgentId: caller.id },
    );
    const result = await switchAgentProfileCommand(
      {
        ...switchDependencies(manager, storage),
        getAgentProfiles: () => [
          { id: "opus", name: "Opus", provider: "codex-second", model: "model" },
        ],
      },
      {
        agentId: agent.id,
        provider: "codex-second",
        profileId: "opus",
        explanation: "Account ran out",
      },
      {
        includeResult: true,
        serverId: "server-under-test",
        actor: { kind: "agent", id: caller.id },
      },
    );
    expect(result).toMatchObject({ outcome: "switched", provider: "codex-second" });
    expect(manager.getAgent(agent.id)?.config.featureValues).toEqual({
      chrome: true,
      computer_use: false,
    });
    await manager.closeAgent(agent.id);
    await manager.closeAgent(caller.id);
  } finally {
    cleanup();
  }
});

// The daemon adds Computer Use to a thread with Nodes; no provider lists it, and a switch keeps it.
test("a thread carrying the daemon's Computer Use feature can switch account", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent(
      {
        provider: codex.provider,
        cwd: workdir,
        model: "model",
        featureValues: { computer_use: false },
      },
      undefined,
      { workspaceId: undefined },
    );
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      { agentId: agent.id, provider: second.provider, explanation: "Continue execution" },
      { includeResult: true },
    );
    expect(result).toMatchObject({ outcome: "switched" });
    expect(manager.getAgent(agent.id)?.config.featureValues).toMatchObject({
      computer_use: false,
    });
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

test("profile switch clears usageLimitHold and wakes waiting queued messages on the new account", async () => {
  const { workdir, storage, manager, codex, second, cleanup } = await fixture();
  const wakes: string[] = [];
  manager.setMessageQueueControl({
    queueRestartContinuation: async () => {},
    wake(id) {
      wakes.push(id);
    },
    pause: async () => {},
    acceptedHistory: async () => [],
    reconcileHistory: async () => {},
    recordProviderMessageId: async () => {},
    suppressHistoryRestoration: async () => {},
  });
  try {
    const agent = await manager.createAgent(
      { provider: codex.provider, cwd: workdir, model: "model" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.updateUsageLimitHold(agent.id, () => ({
      stoppedAt: "2026-11-30T09:00:00.000Z",
      resetsAt: "2026-12-01T00:00:00.000Z",
      attempts: 0,
    }));
    const result = await switchAgentProfileCommand(
      switchDependencies(manager, storage),
      {
        agentId: agent.id,
        provider: second.provider,
        reason: "quota",
        explanation: "Continue on an account with quota",
      },
      { includeResult: true },
    );
    expect(result).toMatchObject({ outcome: "switched" });
    expect(manager.getAgent(agent.id)?.config.usageLimitHold).toBeUndefined();
    expect((await storage.get(agent.id))?.config?.usageLimitHold).toBeUndefined();
    expect(wakes).toContain(agent.id);
    await manager.closeAgent(agent.id);
  } finally {
    cleanup();
  }
});

// History lookups after a switch. The owner's rules: one vendor may look up what it produced;
// another vendor only when the owner ticked the box in the switch confirmation; a move nobody
// confirmed counts as unticked; the owner can turn lookups off, and nothing turns them back on.

const VAULT_OUTPUT = "vault.txt: the door code is 7-4-1-9";
const OPENAI = { backend: "https://api.openai.com" };

/** A codex thread that ran one command before any switch. */
async function threadWithToolResult(secondBackend = OPENAI) {
  const context = await fixture();
  const { workdir, codex, second, manager } = context;
  codex.describeServiceBackend = async () => OPENAI;
  second.describeServiceBackend = async () => secondBackend;
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.appendTimelineItem(agent.id, {
    type: "tool_call",
    callId: "call-vault",
    name: "shell",
    status: "completed",
    error: null,
    detail: { type: "shell", command: "cat vault.txt", output: VAULT_OUTPUT, exitCode: 0 },
  });
  return { ...context, agent };
}

/** How a switch is asked for: the owner's app with or without its answer, an agent, the daemon. */
interface SwitchRequest {
  provider: string;
  /** Set only by the session handler, after the owner gate admits the answer. */
  ownerHistoryLookups?: boolean;
  /** The agent tool and the CLI always explain; their switches stay within a provider family. */
  byAgent?: boolean;
  /** An answer written into the request itself, as any client could. */
  forgedAnswer?: boolean;
}

async function requestSwitch(
  context: Awaited<ReturnType<typeof threadWithToolResult>>,
  request: SwitchRequest,
) {
  const target = {
    agentId: context.agent.id,
    provider: request.provider,
    ...(request.byAgent ? { explanation: "Continue on the other account" } : {}),
    ...(request.forgedAnswer ? { historyLookups: true } : {}),
  } as ProfileSwitchTarget;
  const result = await switchAgentProfileCommand(
    switchDependencies(context.manager, context.storage),
    target,
    {
      includeResult: true,
      ...(request.byAgent ? { actor: { kind: "agent" as const, id: "requesting-agent" } } : {}),
      ...(request.ownerHistoryLookups !== undefined
        ? { ownerHistoryLookups: request.ownerHistoryLookups }
        : {}),
    },
  );
  expect(result.outcome, JSON.stringify(result)).toBe("switched");
}

async function readHistory(
  manager: AgentManager,
  agentId: string,
  input: Record<string, unknown> = {},
): Promise<HistoryPage> {
  const [tool] = createThreadHistoryTools(manager, agentId);
  return (await tool!.handler(input, {})).structuredContent as HistoryPage;
}

function visibleText(page: HistoryPage): string {
  return page.refused ? "" : JSON.stringify(page.items);
}

test.each([
  {
    rule: "1: another account of the same vendor, moved by an agent",
    request: { provider: "codex-second", byAgent: true },
    earlier: true,
  },
  {
    rule: "2: another vendor, owner left the box ticked",
    request: { provider: "claude", ownerHistoryLookups: true },
    earlier: true,
  },
  {
    rule: "2: another vendor, owner unticked the box",
    request: { provider: "claude", ownerHistoryLookups: false },
    earlier: false,
    reason: "the owner did not allow history lookups",
  },
  {
    rule: "3: another vendor, moved by the daemon with no dialog",
    request: { provider: "claude" },
    earlier: false,
    reason: "without the owner's confirmation",
  },
  {
    rule: "3: another vendor, an answer forged into the request",
    request: { provider: "claude", forgedAnswer: true },
    earlier: false,
    reason: "without the owner's confirmation",
  },
] satisfies Array<{ rule: string; request: SwitchRequest; earlier: boolean; reason?: string }>)(
  "history lookups follow rule $rule",
  async ({ request, earlier, reason }) => {
    const context = await threadWithToolResult();
    const { manager, agent, cleanup } = context;
    try {
      await requestSwitch(context, request);
      // What the new session itself ran is its own vendor's, so it is always available.
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        callId: "call-after",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls", output: "after-switch listing", exitCode: 0 },
      });
      const page = await readHistory(manager, agent.id);
      expect(page.refused).toBeUndefined();
      expect(visibleText(page)).toContain("after-switch listing");
      expect(visibleText(page).includes(VAULT_OUTPUT)).toBe(earlier);
      if (reason) expect(page.refused ? "" : page.withheld?.reason).toContain(reason);
      else expect(page.refused ? undefined : page.withheld).toBeUndefined();
      // The marker's control reads the same decision the tool applies.
      const marker = (await manager.getTimelineRows(agent.id)).findLast(
        (row) => row.item.type === "profile_switch",
      )?.item;
      expect(toAgentPayload(manager.getAgent(agent.id)!).historyLookup).toMatchObject({
        switchId: marker?.type === "profile_switch" ? marker.switchId : null,
        scope: earlier ? "all" : "this-provider",
      });
    } finally {
      await manager.closeAgent(agent.id);
      cleanup();
    }
  },
);

test("an account of the same provider type on another company's service counts as another vendor", async () => {
  const context = await threadWithToolResult({ backend: "https://api.other-vendor.example" });
  const { manager, agent, cleanup } = context;
  try {
    await requestSwitch(context, { provider: "codex-second", byAgent: true });
    const page = await readHistory(manager, agent.id);
    expect(visibleText(page)).not.toContain(VAULT_OUTPUT);
    expect(page.refused ? "" : page.withheld?.reason).toContain("without the owner's confirmation");
  } finally {
    await manager.closeAgent(agent.id);
    cleanup();
  }
});

test("rule 4: turning lookups off holds through later switches and nothing turns them back on", async () => {
  const context = await threadWithToolResult();
  const { manager, storage, agent, cleanup } = context;
  try {
    await requestSwitch(context, { provider: "claude", ownerHistoryLookups: true });
    expect(visibleText(await readHistory(manager, agent.id))).toContain(VAULT_OUTPUT);

    await manager.disableHistoryLookups(agent.id);
    const refused = await readHistory(manager, agent.id);
    expect(refused).toEqual({
      refused: true,
      reason: expect.stringContaining("The owner turned off history lookups for this thread."),
    });
    expect(toAgentPayload(manager.getAgent(agent.id)!).historyLookup?.scope).toBe("off");

    // Neither the owner ticking the box on a later switch, nor an agent's move, nor a reload
    // turns them back on.
    await requestSwitch(context, { provider: "codex", ownerHistoryLookups: true });
    await requestSwitch(context, { provider: "codex-second", byAgent: true });
    expect((await readHistory(manager, agent.id)).refused).toBe(true);
    await manager.flush();
    const stored = await storage.get(agent.id);
    expect(
      buildStoredAgentPayload(stored!, ["codex", "codex-second", "claude"]).historyLookup?.scope,
    ).toBe("off");

    // The request can only turn lookups off: it has no field that could ask for on.
    expect(Object.keys(AgentHistoryLookupDisableRequestMessageSchema.shape).toSorted()).toEqual([
      "agentId",
      "requestId",
      "type",
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    cleanup();
  }
});

test("history pages stay within their limits, page without repeats and read only their own thread", async () => {
  const { workdir, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const other = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(other.id, {
      type: "assistant_message",
      text: "the other thread's secret",
    });
    // Below the timeline's own cap per tool call, so the whole result is stored.
    const huge = `BEGIN${"x".repeat(40_000)}END`;
    await manager.appendTimelineItem(agent.id, {
      type: "tool_call",
      callId: "call-huge",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "cat big.log", output: huge, exitCode: 0 },
    });
    for (let index = 0; index < 30; index += 1) {
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        callId: `call-${index}`,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: `step ${index}`, output: "y".repeat(3_000), exitCode: 0 },
      });
    }
    // What a call ran is cut too: a command can hold a whole file.
    for (let index = 0; index < 30; index += 1) {
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        callId: `call-heredoc-${index}`,
        name: "shell",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: `cat > dump.sql <<EOF\n${"z".repeat(50_000)}\nEOF && cat dump.sql`,
          output: "w".repeat(3_000),
        },
      });
    }

    // The tool's own earlier calls are left out: they only repeat what they returned.
    await manager.appendTimelineItem(agent.id, {
      type: "tool_call",
      callId: "call-lookup",
      name: "mcp__paseo__get_thread_history",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: { query: "step" }, output: "an earlier page" },
    });

    const first = await readHistory(manager, agent.id);
    if (first.refused) throw new Error("refused");
    expect(JSON.stringify(first.items)).not.toContain("an earlier page");
    // Every recorded string the page returns counts toward its total.
    const recordedChars = (page: Extract<HistoryPage, { items: unknown }>) =>
      page.items.reduce((sum, item) => {
        if (item.kind === "tool_call")
          return sum + item.result.length + item.ran.length + item.name.length + item.callId.length;
        return sum + item.text.length + (item.kind === "agent_message" ? item.from.length : 0);
      }, 0);
    expect(first.items.length).toBeLessThanOrEqual(20);
    expect(recordedChars(first)).toBeLessThanOrEqual(20_000);
    expect(JSON.stringify(first).length).toBeLessThan(30_000);
    expect(first.nextBefore).not.toBeNull();
    const second = await readHistory(manager, agent.id, {
      before: first.nextBefore,
      epoch: first.epoch,
    });
    if (second.refused) throw new Error("refused");
    const seen = [...first.items, ...second.items].map((item) => item.seq);
    expect(new Set(seen).size).toBe(seen.length);
    expect(second.items.every((item) => item.seq < first.nextBefore!)).toBe(true);

    const one = await readHistory(manager, agent.id, { toolCallId: "call-huge", maxChars: 16_000 });
    if (one.refused) throw new Error("refused");
    expect(one.items).toHaveLength(1);
    const [item] = one.items;
    if (item?.kind !== "tool_call") throw new Error("expected the tool call");
    expect(item.result.length).toBeLessThanOrEqual(16_000);
    expect(item).toMatchObject({ cut: true, resultChars: huge.length });
    expect(item.result.startsWith("BEGIN") && item.result.endsWith("END")).toBe(true);
    expect(item.result).toContain("characters cut");

    // Bound to the calling thread: it takes no thread id and never reads another thread.
    expect(JSON.stringify(first)).not.toContain("the other thread's secret");
    const [tool] = createThreadHistoryTools(manager, agent.id);
    await expect(tool!.handler({ agentId: other.id }, {})).rejects.toThrow();
    await manager.closeAgent(agent.id);
    await manager.closeAgent(other.id);
  } finally {
    cleanup();
  }
});

test.each([
  { change: "the same model", model: "model-a", earlier: true },
  { change: "another company's model", model: "model-b", earlier: false },
])(
  "on one account of a program that serves several companies, $change keeps or withholds history",
  async ({ model, earlier }) => {
    const { workdir, manager, cleanup } = await fixture();
    try {
      // The fixture's claude client names no service, as OpenCode, Copilot and ACP programs.
      const agent = await manager.createAgent(
        { provider: "claude", cwd: workdir, model: "model-a" },
        undefined,
        { workspaceId: undefined },
      );
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        callId: "call-vault",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "cat vault.txt", output: VAULT_OUTPUT, exitCode: 0 },
      });
      await manager.switchAgentProfile(agent.id, {
        config: { provider: "claude", cwd: workdir, model },
        reason: "manual",
        carriedContextChars: 0,
        carryContext: (context) => ({ instructions: "moved", record: context }),
      });
      expect(visibleText(await readHistory(manager, agent.id)).includes(VAULT_OUTPUT)).toBe(
        earlier,
      );
      await manager.closeAgent(agent.id);
    } finally {
      cleanup();
    }
  },
);

test("a writer holding an older copy of a stored thread cannot undo turning lookups off", async () => {
  const context = await threadWithToolResult();
  const { manager, storage, agent, cleanup } = context;
  try {
    await requestSwitch(context, { provider: "claude", ownerHistoryLookups: false });
    expect(toAgentPayload(manager.getAgent(agent.id)!).historyLookup?.declinedBefore).toBe(true);
    // A later tick still leaves the earlier decline on record, so the next question starts at no.
    await requestSwitch(context, { provider: "codex", ownerHistoryLookups: true });
    expect(toAgentPayload(manager.getAgent(agent.id)!).historyLookup).toMatchObject({
      scope: "all",
      declinedBefore: true,
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    const stale = await storage.get(agent.id);
    await manager.disableHistoryLookups(agent.id);
    await storage.upsert({ ...stale!, title: "Renamed meanwhile" });
    await storage.flush();
    const stored = await storage.get(agent.id);
    expect(stored?.title).toBe("Renamed meanwhile");
    expect(
      buildStoredAgentPayload(stored!, ["codex", "codex-second", "claude"]).historyLookup?.scope,
    ).toBe("off");
  } finally {
    cleanup();
  }
});

// A switch recorded before lookups existed carries no decision. Reported live: two accounts of one
// service, then a same-account model change that carried the session, showed history from "the
// other provider" withheld.
test.each([
  { earlier: "codex-second", judgedBy: "the next switch", visible: true },
  { earlier: "codex-second", judgedBy: "loading the thread", visible: true },
  { earlier: "claude", judgedBy: "loading the thread", visible: false },
] as const)(
  "an older switch to $earlier is judged by $judgedBy",
  async ({ earlier, judgedBy, visible }) => {
    const context = await threadWithToolResult();
    const { manager, storage, second, agent, cleanup } = context;
    try {
      await requestSwitch(context, {
        provider: earlier,
        ...(earlier === "claude" ? { ownerHistoryLookups: true } : { byAgent: true }),
      });
      // As an older daemon stored it: no decision.
      await manager.closeAgent(agent.id);
      await manager.flush();
      const stored = await storage.get(agent.id);
      const undecided = stored!.profileSwitches!.map(
        ({ historyLookup: _decision, ...record }) => record,
      );
      await storage.upsert({ ...stored!, profileSwitches: undecided });
      await storage.flush();
      expect(
        buildStoredAgentPayload((await storage.get(agent.id))!, ["codex", "codex-second", "claude"])
          .historyLookup?.scope,
      ).toBe("this-provider");
      if (judgedBy === "the next switch") {
        // The owner moves to another model on the same account, which carries the session.
        second.locateNativeSession = async (handle) => ({
          handle,
          home: "/accounts/second",
          backend: "openai",
        });
        second.carryNativeSession = async (source) => ({
          ...source.handle,
          provider: second.provider,
        });
        const result = await switchAgentProfileCommand(
          switchDependencies(manager, storage),
          { agentId: agent.id, provider: "codex-second", model: "another-model", reason: "quota" },
          { includeResult: true },
        );
        expect(result.outcome, JSON.stringify(result)).toBe("switched");
        const latest = manager.getAgent(agent.id)!.profileSwitches!.at(-1)!;
        expect(latest.marker.nativeSession).toBe(true);
        // Nothing crossed a vendor, so no marker has anything to say about another provider.
        expect(toAgentPayload(manager.getAgent(agent.id)!).historyLookup).toEqual({
          switchId: latest.marker.switchId,
          scope: "all",
        });
      } else {
        await manager.resumeAgentFromPersistence(stored!.persistence!, {}, agent.id);
      }
      const page = await readHistory(manager, agent.id);
      expect(visibleText(page).includes(VAULT_OUTPUT)).toBe(visible);
      const lookup = toAgentPayload(manager.getAgent(agent.id)!).historyLookup;
      if (visible) {
        expect(lookup).toMatchObject({ scope: "all" });
        expect(lookup?.crossedVendor).toBeUndefined();
      } else {
        expect(page.refused ? "" : page.withheld?.reason).toContain("before Vorteo recorded");
        expect(lookup).toMatchObject({
          scope: "this-provider",
          crossedVendor: true,
          withheldReason: "unrecorded",
        });
      }
    } finally {
      await manager.closeAgent(agent.id).catch(() => undefined);
      cleanup();
    }
  },
);

test("history before a switch the daemon cannot locate stays out", () => {
  const rows = [
    {
      seq: 1,
      timestamp: "2026-12-06T10:00:00.000Z",
      item: {
        type: "tool_call" as const,
        callId: "call-vault",
        name: "shell",
        status: "completed" as const,
        error: null,
        detail: { type: "shell" as const, command: "cat vault.txt", output: VAULT_OUTPUT },
      },
    },
  ];
  const boundary = { switchId: "missing", from: "codex", to: "claude", reason: "no-owner-answer" };
  for (const access of [
    { scope: "this-provider", boundary },
    { scope: "this-provider" },
  ] as const) {
    const page = pageThreadHistory({ rows, epoch: "epoch", access, query: {} });
    expect(visibleText(page)).not.toContain(VAULT_OUTPUT);
    expect(page.refused ? 0 : page.withheld?.items).toBe(1);
  }
});

/** Three connected Claude accounts in the order Home, Paid, Studio; Home has 1% left. */
interface OwnerSendFixtureOptions {
  /** Studio's newer sample arrives at the second usage read (the first scope check). */
  studioTurnsPaid?: boolean;
  /** It arrives while the final scope check waits on a quota check. */
  studioPaidDuringFinalCheck?: boolean;
  /** It arrives while the source is rechecked, just before the old session closes. */
  studioPaidBeforeClose?: boolean;
  /** It arrives as the old session closes, after the commit point. */
  studioPaidAfterClose?: boolean;
  /** The usage cache hands out a new copy of its sample on every read, as a test host does. */
  copyPerRead?: boolean;
  /** Studio's extra usage is on from the first reading. */
  studioPaidFromStart?: boolean;
  /** Adds Work, a Max account with extra usage off and room, after Studio in the order. */
  withWork?: boolean;
  /** Adds a second provider for Studio's own sign-in, outside the order. */
  withStudioAlias?: boolean;
}

async function ownerSendFixture(options: OwnerSendFixtureOptions = {}) {
  const workdir = mkdtempSync(join(tmpdir(), "account-order-owner-send-"));
  const logger = createTestLogger();
  const storage = new TestStorage(join(workdir, "agents"), logger);
  await storage.initialize();
  const home = new FakeClient("claude");
  const studio = new FakeClient("claude-studio");
  const paid = new FakeClient("claude-paid");
  const work = new FakeClient("claude-work");
  const alias = new FakeClient("claude-studio-alias");
  const accounts = options.withWork ? [home, paid, studio, work] : [home, paid, studio];
  const model = "claude-opus-4-6";
  for (const client of [...accounts, alias]) {
    client.catalog.models = [{ provider: client.provider, id: model, label: "Model" }];
  }
  const manager = new AgentManager({
    clients: {
      claude: home,
      "claude-paid": paid,
      "claude-studio": studio,
      "claude-work": work,
      "claude-studio-alias": alias,
    },
    providerDefinitions: {
      claude: { enabled: true },
      "claude-paid": { enabled: true, derivedFromProviderId: "claude" },
      "claude-studio": { enabled: true, derivedFromProviderId: "claude" },
      "claude-work": { enabled: true, derivedFromProviderId: "claude" },
      "claude-studio-alias": { enabled: true, derivedFromProviderId: "claude" },
    },
    registry: storage,
    logger,
  });
  const now = Date.parse("2026-12-09T18:00:00.000Z");
  const resetsAt = new Date(now + 90 * 60_000).toISOString();
  // Accounts as Settings connects them: web sign-ins with their own folders and no
  // installationAccountId, which connected accounts never carry.
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: {
      claude: {
        env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: join(workdir, "home") },
      },
      "claude-paid": {
        extends: "claude",
        env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: join(workdir, "paid") },
      },
      "claude-studio": {
        extends: "claude",
        env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: workdir },
      },
      "claude-work": {
        extends: "claude",
        env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: join(workdir, "work") },
      },
      ...(options.withStudioAlias
        ? {
            "claude-studio-alias": {
              extends: "claude",
              env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: workdir },
            },
          }
        : {}),
    },
  });
  // The order as the move rule reads it from Settings: Home, then Paid, then Studio.
  // The order's moves switch can be turned off and on; both reads see the same value.
  let movesOn = true;
  const readOrder = () => ({
    kind: "stored" as const,
    revision: movesOn ? 1 : 2,
    order: {
      version: 1 as const,
      enabled: movesOn,
      rows: accounts.map(({ provider }) => ({ account: provider })),
      afterLast: "wait" as const,
    },
  });
  const order = { read: async () => readOrder(), readNow: readOrder };
  // The usage cache hands out the same sample, stamped with its own time, until a refresh
  // replaces it. Studio's newer sample
  // may show extra usage on: from the second read (the final check), or while the final check
  // is waiting on a quota check after it read usage.
  let reads = 0;
  let studioPaid = options.studioPaidFromStart === true;
  const studioPaidAfterFirstRead = () => studioPaid;
  let current: ProviderUsageListResult | null = null;
  // The usage cache's sample can expire: then it hands out none.
  let expired = false;
  const readUsage = (): ProviderUsageListResult | null => {
    if (expired) return null;
    reads += 1;
    if (options.studioTurnsPaid === true && reads === 2 && !studioPaid) {
      studioPaid = true;
      current = null;
    }
    current ??= readUsageNow();
    return options.copyPerRead === true ? structuredClone(current) : current;
  };
  const refreshStudioPaid = () => {
    studioPaid = true;
    current = readUsageNow();
  };
  /** A newer sample with the same billing. */
  const refreshSample = () => {
    current = readUsageNow();
  };
  // Provider reads can fail, or show Studio as still loading its catalog.
  let providerReads: "ready" | "fail" | "studio-loading" = "ready";
  let samples = 0;
  const readUsageNow = (): ProviderUsageListResult => {
    samples += 1;
    const fetchedAt = new Date(now - 60_000 + samples * 1000).toISOString();
    return {
      fetchedAt,
      providers: accounts.map(({ provider }, index) => ({
        providerId: provider,
        displayName: provider,
        status: "available",
        planLabel: "Max 20x",
        fetchedAt,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: index === 0 ? 1 : 30, resetsAt }],
        details: [
          {
            id: "extra_usage",
            label: "Extra usage",
            value:
              provider === paid.provider ||
              (provider === studio.provider && studioPaidAfterFirstRead())
                ? "Enabled"
                : "Disabled",
          },
        ],
      })),
    };
  };

  const waits: Parameters<EndOfOrderListener["noteWaiting"]>[0][] = [];
  const turns: AccountOrderTurnOptions = {
    store: order,
    endOfOrder: {
      async noteWaiting(input) {
        waits.push(input);
      },
    },
    getSettings: () => settings,
    readUsage,
    readProviders: async () => {
      if (providerReads === "fail") throw new Error("provider snapshot unavailable");
      return accounts.map(({ provider, catalog }) => ({
        provider,
        enabled: true,
        status:
          providerReads === "studio-loading" && provider === studio.provider ? "loading" : "ready",
        models: catalog.models,
      }));
    },
    now: () => now,
    switchDependencies: {
      agentManager: manager,
      agentStorage: storage,
      logger,
      getSharedProviderConfig: () => settings,
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(input) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    },
  };
  manager.setAccountOrderReservationCheck(
    (agent) => accountOrderReservationHold(turns, liveView(agent)),
    (record) => accountOrderReservationHold(turns, storedView(record)),
  );
  manager.setAccountOrderTurnPreparer(createAccountOrderTurnPreparer(turns), {
    hasCandidate: (record, deferWait) => hasAccountOrderCandidate(turns, record, deferWait),
    load: async () => {},
  });
  if (options.studioPaidDuringFinalCheck) {
    // The switch checks its scope twice, and the last check commits. Each check reads usage,
    // then awaits Studio's quota check; the refresh lands during the last one, after the sample
    // it judges was taken (quota checks: the plan, the first scope check, the last one).
    const allowed = manager.isAccountQuotaAllowed.bind(manager);
    let checks = 0;
    vi.spyOn(manager, "isAccountQuotaAllowed").mockImplementation(async (...args) => {
      checks += 1;
      if (checks === 3) refreshStudioPaid();
      return allowed(...args);
    });
  }
  if (options.studioPaidBeforeClose === true || options.studioPaidAfterClose === true) {
    // Both land once the switch has written its history, during its last steps.
    const internals = manager as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
    const writeSegment = storage.switchHistory.writeSegment.bind(storage.switchHistory);
    let segmentWritten = false;
    vi.spyOn(storage.switchHistory, "writeSegment").mockImplementation(async (...args) => {
      await writeSegment(...args);
      segmentWritten = true;
    });
    const step = options.studioPaidBeforeClose
      ? "assertProfileSwitchSourceCurrent"
      : "closeReloadedSession";
    const original = internals[step]!.bind(manager);
    vi.spyOn(internals, step).mockImplementation(async (...args) => {
      if (segmentWritten && !studioPaid) refreshStudioPaid();
      return original(...args);
    });
  }
  const expireUsage = () => {
    expired = true;
  };
  return {
    workdir,
    logger,
    storage,
    home,
    studio,
    paid,
    work,
    model,
    manager,
    resetsAt,
    waits,
    turns,
    refreshStudioPaid,
    refreshSample,
    expireUsage,
    setMoves: (on: boolean) => {
      movesOn = on;
    },
    setProviderReads: (mode: typeof providerReads) => {
      providerReads = mode;
    },
  };
}

test("an idle owner send moves a connected account at 1% to the next with usage left, before dispatch", async () => {
  const { workdir, logger, storage, home, studio, paid, model, manager, resetsAt } =
    await ownerSendFixture();
  try {
    // A thread brought in from a folder stays on the account the owner chose for it until the
    // hold is lifted: the order moves it nowhere, so its text goes to no other service. Every
    // account offers Always Ask here, so the hold's own switch check would let a move through.
    for (const client of [home, paid, studio]) {
      client.catalog.modes = [{ id: "default", label: "Always Ask" }];
    }
    const held = await manager.createAgent(
      {
        provider: "claude",
        cwd: workdir,
        model,
        modeId: "default",
        importHold: { since: "2026-12-11T00:00:00.000Z", modeId: "default" },
      },
      undefined,
      {},
    );
    await manager.flush();
    await manager.prepareAccountOrderTurn(held.id);
    expect(manager.getAgent(held.id)?.provider).toBe("claude");
    expect(studio.sessions).toHaveLength(0);
    await manager.closeAgent(held.id);
    await manager.flush();
    for (const client of [home, paid, studio]) client.catalog.modes = [];

    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    expect(
      await startAgentRun(manager, agent.id, "/pause-fixture", logger, { applyAccountOrder: true }),
    ).toEqual({ disposition: "out_of_band" });
    expect(studio.sessions).toHaveLength(0);
    await startAgentRun(manager, agent.id, "A system prompt", logger);
    await waitForAgentRunStartWithTimeout(manager, agent.id);
    expect(manager.getAgent(agent.id)?.provider).toBe("claude");
    expect(studio.sessions).toHaveLength(0);

    expect(
      await startAgentRun(manager, agent.id, "Don’t replace the active turn", logger, {
        applyAccountOrder: true,
        activeTurnBehavior: "steer",
        deferWhenBusy: true,
      }),
    ).toEqual({ disposition: "deferred" });
    expect(studio.sessions).toHaveLength(0);
    home.sessions.at(-1)?.completeTurn("Original turn finished");
    await manager.waitForAgentEvent(agent.id);
    await manager.flush();

    let persistedBeforeDispatch: ReturnType<AgentStorage["get"]> | undefined;
    studio.beforeTurn = () => {
      persistedBeforeDispatch = storage.get(agent.id);
    };
    await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Continue",
      applyAccountOrder: true,
      logger,
    });
    await waitForAgentRunStartWithTimeout(manager, agent.id);
    expect(manager.getAgent(agent.id)?.provider).toBe("claude-studio");
    expect(paid.sessions).toHaveLength(0);
    expect(await persistedBeforeDispatch).toMatchObject({
      provider: "claude-studio",
      profileSwitches: [
        {
          accountOrderReturnAfter: resetsAt,
          marker: {
            reason: "auto",
            from: { provider: "claude" },
            to: { provider: "claude-studio", model },
          },
        },
      ],
    });
    expect(manager.getAgent(agent.id)?.journal?.at(-1)?.text).toContain("1% left");
    studio.sessions[0]?.completeTurn();
    await manager.waitForAgentEvent(agent.id);
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

// Claude Code drops older models from its list and still runs them. A thread on one keeps it, and
// its level, on another subscription; nothing else gets a model the account does not list.
const UNLISTED = "claude-opus-5-5";
const LISTED = {
  provider: "claude-studio",
  id: UNLISTED,
  label: "Opus 5.5",
  thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
};
test.each<{
  scenario: string;
  /** Moved by the account order at a usage limit, instead of by an agent. */
  automatic?: boolean;
  chosen?: string;
  profile?: boolean;
  studio?: Partial<ProviderOverride>;
  studioModels?: AgentModelDefinition[];
  homeLists?: boolean;
  /** Started from a shared profile: its launch is checked against the live catalog on a move. */
  savedLaunch?: boolean;
  fastOff?: boolean;
  /** The name it was started with, when Claude Code reports the model under another. */
  startedAs?: string;
  moves: boolean;
}>([
  { scenario: "the account order moves it", automatic: true, moves: true },
  {
    scenario: "the account order moves it and it was started by a dated name",
    automatic: true,
    startedAs: `${UNLISTED}-20260901`,
    moves: true,
  },
  {
    scenario: "it was started by a dated name and the other account lists the undated one",
    startedAs: `${UNLISTED}-20260901`,
    studioModels: [LISTED],
    moves: true,
  },
  {
    scenario: "it was started by a dated name and a gateway lists the undated one",
    startedAs: `${UNLISTED}-20260901`,
    studio: { gateway: {} },
    studioModels: [LISTED],
    moves: false,
  },
  {
    scenario: "it was started by a dated name and only the other account's plan lacks it",
    startedAs: `${UNLISTED}-20260901`,
    homeLists: true,
    moves: false,
  },
  {
    scenario: "the account order moves it and a shared profile started it",
    automatic: true,
    savedLaunch: true,
    moves: true,
  },
  {
    scenario: "its saved fast mode is off and no account offers the toggle for it",
    automatic: true,
    fastOff: true,
    moves: true,
  },
  { scenario: "an agent switches it", moves: true },
  { scenario: "an agent chooses another unlisted model", chosen: "claude-opus-4-9", moves: false },
  { scenario: "a saved profile names the model", profile: true, moves: false },
  {
    scenario: "the other account is a gateway",
    studio: { gateway: {} },
    moves: false,
  },
  {
    scenario: "the other account pays per use",
    studio: { env: { CLAUDE_CONFIG_DIR: "/tmp/fixture/key", ANTHROPIC_API_KEY: "fixture" } },
    moves: false,
  },
  { scenario: "the other account's catalog has not loaded", studioModels: [], moves: false },
  {
    scenario: "the order finds the other account's catalog not loaded",
    automatic: true,
    studioModels: [],
    moves: false,
  },
  { scenario: "only the other account's plan lacks it", homeLists: true, moves: false },
  {
    scenario: "the order finds that only the other account's plan lacks it",
    automatic: true,
    homeLists: true,
    moves: false,
  },
])("a thread on a model no account lists, when $scenario", async (row) => {
  const setup = await ownerSendFixture();
  const { workdir, home, studio, manager, turns } = setup;
  try {
    const settings = turns.getSettings();
    turns.switchDependencies.validateSharedConfiguration = async (input) =>
      validateAgentConfigurationAgainstProvider({
        input,
        provider: { provider: input.provider, enabled: true, status: "ready", ...studio.catalog },
      });
    Object.assign(settings.providers["claude-studio"], row.studio);
    if (row.studioModels) studio.catalog.models = row.studioModels;
    if (row.homeLists)
      home.catalog.models.push({ provider: "claude", id: UNLISTED, label: "Opus 5.5" });
    if (row.profile)
      settings.profileLibrary = {
        version: 2,
        profiles: [{ id: "saved", name: "Saved", provider: "claude", model: UNLISTED }],
        defaultProfileId: null,
        aliases: {},
      };
    if (row.startedAs) home.runtimeModel = UNLISTED;
    // The order asks for the name Claude Code reports; an agent's switch keeps the saved one.
    const keeps = row.automatic ? UNLISTED : (row.startedAs ?? UNLISTED);
    const agent = await manager.createAgent(
      {
        provider: "claude",
        cwd: workdir,
        model: row.startedAs ?? UNLISTED,
        thinkingOptionId: "xhigh",
        ...(row.fastOff ? { featureValues: { fast_mode: false } } : {}),
        ...(row.savedLaunch
          ? {
              profileLaunch: {
                profile: { id: "saved", name: "Saved", provider: "claude", model: UNLISTED },
                configurationRevision: 3,
              },
            }
          : {}),
      },
      undefined,
      {},
    );
    await manager.flush();
    if (row.automatic) await manager.prepareAccountOrderTurn(agent.id);
    else {
      const result = await switchAgentProfileCommand(
        turns.switchDependencies,
        {
          agentId: agent.id,
          provider: "claude-studio",
          explanation: "Account is out",
          ...(row.chosen ? { model: row.chosen } : {}),
          ...(row.profile ? { profileId: "saved" } : {}),
        },
        { includeResult: true },
      );
      expect(result).toMatchObject(
        row.moves
          ? { outcome: "switched", model: keeps }
          : { outcome: "refused", refusalCode: "incompatible-target" },
      );
      if (!row.moves) expect(result.error).toContain("the model is not advertised");
    }
    expect(manager.getAgent(agent.id)?.provider).toBe(row.moves ? "claude-studio" : "claude");
    expect(studio.created).toHaveLength(row.moves ? 1 : 0);
    if (row.moves)
      expect(studio.created[0]).toMatchObject({ model: keeps, thinkingOptionId: "xhigh" });
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("the account order passes over an account that lacks the thread's level", async () => {
  const { workdir, home, studio, work, model, manager } = await ownerSendFixture({
    withWork: true,
  });
  try {
    const levels = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
    for (const client of [home, work])
      client.catalog.models[0]!.thinkingOptions = levels("high", "max");
    studio.catalog.models[0]!.thinkingOptions = levels("high");
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model, thinkingOptionId: "max" },
      undefined,
      {},
    );
    await manager.flush();
    await manager.prepareAccountOrderTurn(agent.id);
    expect(manager.getAgent(agent.id)?.provider).toBe("claude-work");
    expect(work.created[0]).toMatchObject({ model, thinkingOptionId: "max" });
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { caller: "owner's app with the daemon password", answer: true },
  { caller: "the local credential file agents can read", credential: "local", answer: false },
  { caller: "a service principal", principalId: "service:ci", answer: false },
  { caller: "a plugin session", credential: "plugin", answer: false },
  { caller: "an open daemon", credential: "open", answer: false },
  { caller: "an internal call with no socket", credential: null, answer: false },
  { caller: "a session routed through another daemon", routed: true, answer: false },
  { caller: "the CLI run from an agent's shell", callerAgentId: "agent-1", answer: false },
] as const)("only the owner's own connection answers the history question: $caller", (row) => {
  expect(
    admitOwnerHistoryAnswer({
      principalId: "principalId" in row ? row.principalId : "owner",
      credential: "credential" in row ? row.credential : "password",
      routed: "routed" in row ? row.routed : false,
      callerAgentId: "callerAgentId" in row ? row.callerAgentId : undefined,
    }),
  ).toBe(row.answer);
});

test.each([
  ["before the final check starts", { studioTurnsPaid: true }],
  ["while the final check waits on a quota check", { studioPaidDuringFinalCheck: true }],
  ["just before the old session closes", { studioPaidBeforeClose: true }],
] as const)(
  "a destination whose newer reading shows extra usage on is refused, arriving %s",
  async (_when, variant) => {
    const { workdir, logger, storage, studio, model, manager } = await ownerSendFixture(variant);
    try {
      const agent = await manager.createAgent(
        { provider: "claude", cwd: workdir, model },
        undefined,
        {},
      );
      await manager.flush();
      heldOwnerQueue(manager);
      const result = await sendPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: agent.id,
        prompt: "Continue",
        applyAccountOrder: true,
        logger,
      });
      if (result.disposition === "turn_started")
        await waitForAgentRunStartWithTimeout(manager, agent.id);
      // Planned on Studio's first reading, refused on its newer one: the thread stays on Home.
      expect(manager.getAgent(agent.id)?.provider).toBe("claude");
      expect(studio.sessions).toHaveLength(0);
      await manager.closeAgent(agent.id);
      await manager.flush();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

/** A queue that records the owner messages the account order holds into it. */
function heldOwnerQueue(manager: AgentManager) {
  const held: Array<{ agentId: string; text: string }> = [];
  manager.setMessageQueueControl({
    pause: async () => {},
    wake: () => {},
    acceptedHistory: () => [],
    recordProviderMessageId: async () => {},
    reconcileHistory: async () => {},
    suppressHistoryRestoration: () => {},
    queueRestartContinuation: async () => "queued",
    read: async () => ({ items: [], paused: false }),
    queueOwnerMessage: async (agentId: string, _messageId: string, text: string) => {
      held.push({ agentId, text });
    },
  } as unknown as Parameters<AgentManager["setMessageQueueControl"]>[0]);
  return held;
}

const IMAGE_SEND: AgentPromptInput = [
  { type: "text", text: "Continue" },
  { type: "image", data: "aGk=", mimeType: "image/png" },
];

/**
 * After a move's commit point the switch stays, and the turn that triggered it is admitted on
 * the newest sample: an account the order chose takes it only while the move rule still accepts
 * it. Paid's extra usage is always on, so without Work no other account can take the turn.
 */
test.each(
  [
    ...([
      {
        name: "a newer reading arriving after the old session closes does not undo the move, and its turn waits in the queue",
        variant: { studioPaidAfterClose: true },
        prompt: "Continue" as AgentPromptInput,
        ends: "claude-studio",
        switches: 1,
        outcome: "queued",
      },
      {
        name: "with another eligible account after it, the turn moves on once more and runs there",
        variant: { studioPaidAfterClose: true, withWork: true },
        prompt: "Continue" as AgentPromptInput,
        ends: "claude-work",
        switches: 2,
        outcome: "turn_started",
      },
      {
        name: "a usage cache that hands out a new copy of the same sample on every read still moves",
        variant: { copyPerRead: true },
        prompt: "Continue" as AgentPromptInput,
        ends: "claude-studio",
        switches: 1,
        outcome: "turn_started",
      },
      {
        name: "a held send with an image is refused with a reason, and nothing is queued",
        variant: { studioPaidAfterClose: true },
        prompt: IMAGE_SEND,
        ends: "claude-studio",
        switches: 1,
        outcome: "refused",
      },
    ] as const),
  ].map((row) => [row.name, row] as const),
)("%s", async (_name, row) => {
  const { variant, prompt, ends, switches, outcome } = row;
  const { workdir, logger, storage, model, manager, waits } = await ownerSendFixture(variant);
  const started = vi.spyOn(FakeSession.prototype, "startTurn");
  try {
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    const held = heldOwnerQueue(manager);
    const send = sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt,
      applyAccountOrder: true,
      logger,
    });
    if (outcome === "refused") {
      await expect(send).rejects.toThrow(ACCOUNT_ORDER_HOLD_REFUSAL);
    } else {
      expect((await send).disposition).toBe(outcome);
      if (outcome === "turn_started") await waitForAgentRunStartWithTimeout(manager, agent.id);
    }
    // The completed switch stays.
    expect(manager.getAgent(agent.id)?.provider).toBe(ends);
    expect(manager.getAgent(agent.id)?.profileSwitches).toHaveLength(switches);
    const turnsOn = started.mock.contexts.map((session) => (session as FakeSession).provider);
    if (outcome === "turn_started") {
      expect(turnsOn).toEqual([ends]);
      expect(held).toEqual([]);
    } else {
      // No turn starts on the account that would bill; the owner's words wait or stay theirs.
      expect(turnsOn).toEqual([]);
      expect(held).toEqual(outcome === "queued" ? [{ agentId: agent.id, text: "Continue" }] : []);
      expect(waits.at(-1)?.billing).toEqual({ account: "claude-studio", cause: "extra-usage" });
      // The admission queued delivery and continuations use says the same.
      expect(await manager.prepareAccountOrderTurn(agent.id)).toBe("hold");
    }
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    started.mockRestore();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an owner send on an account the owner chose goes out there whatever its billing", async () => {
  const { workdir, logger, storage, model, manager } = await ownerSendFixture({
    studioPaidFromStart: true,
  });
  const started = vi.spyOn(FakeSession.prototype, "startTurn");
  try {
    const agent = await manager.createAgent(
      { provider: "claude-studio", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    const held = heldOwnerQueue(manager);
    const result = await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Continue",
      applyAccountOrder: true,
      logger,
    });
    expect(result.disposition).toBe("turn_started");
    await waitForAgentRunStartWithTimeout(manager, agent.id);
    expect(started.mock.contexts.map((session) => (session as FakeSession).provider)).toEqual([
      "claude-studio",
    ]);
    expect(held).toEqual([]);
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    started.mockRestore();
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** Moves a thread from Home to Studio with an owner send and finishes that turn there. */
async function threadMovedToStudio(setup: Awaited<ReturnType<typeof ownerSendFixture>>) {
  const { workdir, logger, storage, studio, model, manager } = setup;
  const agent = await manager.createAgent(
    { provider: "claude", cwd: workdir, model },
    undefined,
    {},
  );
  await manager.flush();
  await sendPromptToAgent({
    agentManager: manager,
    agentStorage: storage,
    agentId: agent.id,
    prompt: "Continue",
    applyAccountOrder: true,
    logger,
  });
  await waitForAgentRunStartWithTimeout(manager, agent.id);
  expect(manager.getAgent(agent.id)?.provider).toBe("claude-studio");
  studio.sessions.at(-1)!.completeTurn("Done");
  await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle"));
  return agent.id;
}

/**
 * A turn's commit point is the last step before it is handed to the provider. A newer reading
 * that arrives during the last await before dispatch, on the owner path or the queued path,
 * holds the turn when it shows the account the order chose would bill.
 */
test.each([["owner send, during the session reload"], ["queued message, while its prompt loads"]])(
  "the turn's last check is at dispatch: a reading arriving %s holds it",
  async (path) => {
    const setup = await ownerSendFixture();
    const { workdir, logger, storage, manager, refreshStudioPaid } = setup;
    try {
      const agentId = await threadMovedToStudio(setup);
      const held = heldOwnerQueue(manager);
      const started = vi.spyOn(FakeSession.prototype, "startTurn");
      if (path.startsWith("owner")) {
        const reload = manager.reloadStalePluginSession.bind(manager);
        vi.spyOn(manager, "reloadStalePluginSession").mockImplementation(async (id) => {
          refreshStudioPaid();
          return reload(id);
        });
        const result = await sendPromptToAgent({
          agentManager: manager,
          agentStorage: storage,
          agentId,
          prompt: "Continue",
          applyAccountOrder: true,
          logger,
        });
        expect(result.disposition).toBe("queued");
        expect(held).toEqual([{ agentId, text: "Continue" }]);
      } else {
        const port = createAgentQueueDelivery({
          attachments: {
            prompt: async () => {
              refreshStudioPaid();
              return "Continue";
            },
          } as unknown as QueueAttachmentStore,
          agentManager: manager,
          agentStorage: storage,
          logger,
        });
        const item = {
          id: "queued-1",
          revision: 0,
          createdAt: new Date().toISOString(),
          text: "Continue",
          attachments: [],
          delivery: { status: "dispatching", attemptId: "attempt-1", startedAt: "now" },
        } as QueueItem;
        const prompt = await port.load(item);
        // Null: no provider call happened, so delivery releases the claimed item to the queue.
        expect(await port.start(agentId, item, prompt, () => true)).toBeNull();
      }
      expect(started).not.toHaveBeenCalled();
      expect(manager.getAgent(agentId)?.provider).toBe("claude-studio");
      started.mockRestore();
      await manager.closeAgent(agentId);
      await manager.flush();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a would-bill reading on an account the order chose holds after the usage cache expires", async () => {
  const setup = await ownerSendFixture({ studioPaidAfterClose: true });
  const { workdir, logger, storage, model, manager, expireUsage } = setup;
  try {
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    heldOwnerQueue(manager);
    const result = await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Continue",
      applyAccountOrder: true,
      logger,
    });
    expect(result.disposition).toBe("queued");
    // No sample now, and none newer has said otherwise: the last known reading still holds.
    expireUsage();
    expect(await manager.prepareAccountOrderTurn(agent.id)).toBe("hold");
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a queue pause during the final check at dispatch starts nothing", async () => {
  const setup = await ownerSendFixture();
  const { workdir, logger, storage, manager } = setup;
  try {
    const agentId = await threadMovedToStudio(setup);
    const started = vi.spyOn(FakeSession.prototype, "startTurn");
    let paused = false;
    const admit = manager.prepareAccountOrderTurn.bind(manager);
    vi.spyOn(manager, "prepareAccountOrderTurn").mockImplementation(async (id) => {
      paused = true;
      return admit(id);
    });
    const port = createAgentQueueDelivery({
      attachments: { prompt: async () => "Continue" } as unknown as QueueAttachmentStore,
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    const item = {
      id: "queued-1",
      revision: 0,
      createdAt: new Date().toISOString(),
      text: "Continue",
      attachments: [],
      delivery: { status: "dispatching", attemptId: "attempt-1", startedAt: "now" },
    } as QueueItem;
    // Null: no provider call happened, so delivery releases the claim and the item stays queued.
    expect(await port.start(agentId, item, "Continue", () => !paused)).toBeNull();
    expect(started).not.toHaveBeenCalled();
    started.mockRestore();
    await manager.closeAgent(agentId);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("samples that keep changing through the final check hold a turn on an account known to bill", async () => {
  const setup = await ownerSendFixture();
  const { workdir, logger, storage, manager, refreshStudioPaid } = setup;
  try {
    const agentId = await threadMovedToStudio(setup);
    const held = heldOwnerQueue(manager);
    const started = vi.spyOn(FakeSession.prototype, "startTurn");
    // Studio's extra usage is on, and a newer copy of that reading lands during every judgement.
    refreshStudioPaid();
    const allowed = manager.isAccountQuotaAllowed.bind(manager);
    vi.spyOn(manager, "isAccountQuotaAllowed").mockImplementation(async (...args) => {
      refreshStudioPaid();
      return allowed(...args);
    });
    const result = await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId,
      prompt: "Continue",
      applyAccountOrder: true,
      logger,
    });
    expect(result.disposition).toBe("queued");
    expect(held).toEqual([{ agentId, text: "Continue" }]);
    expect(started).not.toHaveBeenCalled();
    started.mockRestore();
    await manager.closeAgent(agentId);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("another thread on the same sign-in keeps an account's remembered would-bill reading", async () => {
  const setup = await ownerSendFixture({ studioPaidAfterClose: true, withStudioAlias: true });
  const { workdir, logger, storage, model, manager, expireUsage } = setup;
  try {
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    heldOwnerQueue(manager);
    const result = await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Continue",
      applyAccountOrder: true,
      logger,
    });
    expect(result.disposition).toBe("queued");
    // A thread on Studio's own sign-in under another name reads the order with Studio left out.
    const other = await manager.createAgent(
      { provider: "claude-studio-alias", cwd: workdir, model },
      undefined,
      {},
    );
    await manager.flush();
    await manager.prepareAccountOrderTurn(other.id);
    expireUsage();
    expect(await manager.prepareAccountOrderTurn(agent.id)).toBe("hold");
    await manager.closeAgent(other.id);
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** An idle thread on Studio, which the order chose, with Studio's newest reading set to bill. */
async function heldOnStudio(options: OwnerSendFixtureOptions = {}) {
  const setup = await ownerSendFixture(options);
  const agentId = await threadMovedToStudio(setup);
  const held = heldOwnerQueue(setup.manager);
  const started = vi.spyOn(FakeSession.prototype, "startTurn");
  return { ...setup, agentId, held, started };
}

function ownerSend(setup: Awaited<ReturnType<typeof heldOnStudio>>, extra = {}) {
  return sendPromptToAgent({
    agentManager: setup.manager,
    agentStorage: setup.storage,
    agentId: setup.agentId,
    prompt: "Continue",
    applyAccountOrder: true,
    logger: setup.logger,
    ...extra,
  });
}

async function closeHeld(setup: Awaited<ReturnType<typeof heldOnStudio>>) {
  setup.started.mockRestore();
  if (setup.manager.getAgent(setup.agentId)) await setup.manager.closeAgent(setup.agentId);
  await setup.manager.flush();
  rmSync(setup.workdir, { recursive: true, force: true });
}

/**
 * Only the reservation's own synchronous check authorizes a turn on an account the order chose.
 * Each case reaches the reservation by a route or with an input the earlier admission missed.
 */
describe("a turn on an account the order chose is held at its reservation", () => {
  test("samples that keep changing until the newest one says it would bill", async () => {
    const setup = await heldOnStudio();
    try {
      const allowed = setup.manager.isAccountQuotaAllowed.bind(setup.manager);
      let checks = 0;
      vi.spyOn(setup.manager, "isAccountQuotaAllowed").mockImplementation(async (...args) => {
        checks += 1;
        if (checks < 3) setup.refreshSample();
        else if (checks === 3) setup.refreshStudioPaid();
        return allowed(...args);
      });
      expect((await ownerSend(setup)).disposition).toBe("queued");
      expect(setup.started).not.toHaveBeenCalled();
      expect(setup.held).toEqual([{ agentId: setup.agentId, text: "Continue" }]);
    } finally {
      await closeHeld(setup);
    }
  });

  test.each([["interrupt"], ["steer"]] as const)(
    "an owner send replacing a running turn (%s) cancels it and holds the new one",
    async (activeTurnBehavior) => {
      const setup = await heldOnStudio();
      try {
        setup.started.mockRestore();
        await ownerSend(setup);
        await waitForAgentRunStartWithTimeout(setup.manager, setup.agentId);
        const session = setup.studio.sessions.at(-1)!;
        session.interrupt = async () => session.completeTurn();
        setup.refreshStudioPaid();
        const started = vi.spyOn(FakeSession.prototype, "startTurn");
        setup.started = started;
        expect((await ownerSend(setup, { activeTurnBehavior })).disposition).toBe("queued");
        expect(started).not.toHaveBeenCalled();
        expect(setup.held).toEqual([{ agentId: setup.agentId, text: "Continue" }]);
        await vi.waitFor(() =>
          expect(setup.manager.getAgent(setup.agentId)?.lifecycle).toBe("idle"),
        );
      } finally {
        await closeHeld(setup);
      }
    },
  );

  test("an owner send whose runtime closes and reloads before the reservation", async () => {
    const setup = await heldOnStudio();
    try {
      const reload = setup.manager.reloadStalePluginSession.bind(setup.manager);
      vi.spyOn(setup.manager, "reloadStalePluginSession").mockImplementation(async (id) => {
        await setup.manager.closeAgent(id);
        setup.refreshStudioPaid();
        return reload(id);
      });
      await ownerSend(setup);
      await vi.waitFor(() =>
        expect(setup.held).toEqual([{ agentId: setup.agentId, text: "Continue" }]),
      );
      expect(setup.started).not.toHaveBeenCalled();
    } finally {
      await closeHeld(setup);
    }
  });

  test.each([["fail"], ["studio-loading"]] as const)(
    "an owner send while provider reads %s",
    async (mode) => {
      const setup = await heldOnStudio();
      try {
        setup.refreshStudioPaid();
        setup.setProviderReads(mode);
        expect((await ownerSend(setup)).disposition).toBe("queued");
        expect(setup.started).not.toHaveBeenCalled();
        expect(setup.held).toEqual([{ agentId: setup.agentId, text: "Continue" }]);
      } finally {
        await closeHeld(setup);
      }
    },
  );

  test("a queued message whose admission fails is released, not failed", async () => {
    const setup = await heldOnStudio();
    try {
      setup.refreshStudioPaid();
      setup.setProviderReads("fail");
      const port = createAgentQueueDelivery({
        attachments: { prompt: async () => "Continue" } as unknown as QueueAttachmentStore,
        agentManager: setup.manager,
        agentStorage: setup.storage,
        logger: setup.logger,
      });
      const item = {
        id: "queued-1",
        revision: 0,
        createdAt: new Date().toISOString(),
        text: "Continue",
        attachments: [],
        delivery: { status: "dispatching", attemptId: "attempt-1", startedAt: "now" },
      } as QueueItem;
      // Null, not a throw: delivery releases the claim and the item stays queued.
      await expect(port.start(setup.agentId, item, "Continue", () => true)).resolves.toBeNull();
      expect(setup.started).not.toHaveBeenCalled();
      // The owner's own send now overrides the hold.
      const sendNow = { ...item, id: "queued-2", sendNow: { expectedTurnId: null } } as QueueItem;
      const stream = await port.start(setup.agentId, sendNow, "Continue", () => true);
      expect(stream).not.toBeNull();
      await stream!.next();
      expect(setup.started.mock.contexts.map((s) => (s as FakeSession).provider)).toEqual([
        "claude-studio",
      ]);
    } finally {
      await closeHeld(setup);
    }
  });

  test("an owner send while moves are turned on during its admission", async () => {
    const setup = await heldOnStudio();
    try {
      setup.refreshStudioPaid();
      setup.setMoves(false);
      const admit = setup.manager.prepareAccountOrderTurn.bind(setup.manager);
      vi.spyOn(setup.manager, "prepareAccountOrderTurn").mockImplementation(async (id) => {
        const disposition = await admit(id);
        setup.setMoves(true);
        return disposition;
      });
      expect((await ownerSend(setup)).disposition).toBe("queued");
      expect(setup.started).not.toHaveBeenCalled();
    } finally {
      await closeHeld(setup);
    }
  });

  test("a queued message during runtime collection returns null without settling as uncertain, then wakes after collection", async () => {
    const setup = await heldOnStudio();
    let releaseClose: (() => void) | undefined;
    const closeSpy = vi.spyOn(FakeSession.prototype, "close");
    try {
      setup.refreshStudioPaid();
      setup.setProviderReads("fail");
      const wake = vi.fn();
      setup.manager.setMessageQueueControl({
        pause: async () => {},
        wake,
        acceptedHistory: () => [],
        recordProviderMessageId: async () => {},
        reconcileHistory: async () => {},
        suppressHistoryRestoration: () => {},
        queueRestartContinuation: async () => "queued",
        read: async () => ({ items: [], paused: false }),
      } as unknown as Parameters<AgentManager["setMessageQueueControl"]>[0]);
      const candidate = setup.manager
        .getRuntimeCleanupCandidates()
        .find((entry) => entry.agentId === setup.agentId);
      expect(candidate).toBeDefined();
      let enteredClose!: () => void;
      const inClose = new Promise<void>((resolve) => {
        enteredClose = resolve;
      });
      const allowClose = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      closeSpy.mockImplementationOnce(async () => {
        enteredClose();
        await allowClose;
      });
      const closing = candidate!.closeIfEligible(() => true);
      await inClose;
      const port = createAgentQueueDelivery({
        attachments: { prompt: async () => "Continue" } as unknown as QueueAttachmentStore,
        agentManager: setup.manager,
        agentStorage: setup.storage,
        logger: setup.logger,
      });
      const item = {
        id: "queued-collecting-1",
        revision: 0,
        createdAt: new Date().toISOString(),
        text: "Continue",
        attachments: [],
        delivery: { status: "dispatching", attemptId: "attempt-1", startedAt: "now" },
      } as QueueItem;
      // Returns null synchronously inside startQueuedMessage rather than returning
      // streamAfterRuntimeCollection (whose later AccountOrderHoldError would settle as uncertain).
      await expect(port.start(setup.agentId, item, "Continue", () => true)).resolves.toBeNull();
      expect(setup.started).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();

      releaseClose!();
      expect(await closing).toBe(true);
      expect(wake).toHaveBeenCalledWith(setup.agentId);
      expect(setup.manager.getAgent(setup.agentId)).toBeNull();
      expect(
        setup.manager.accountOrderWouldHold(setup.agentId, await setup.storage.get(setup.agentId)),
      ).toBe(true);
    } finally {
      releaseClose?.();
      closeSpy.mockRestore();
      await closeHeld(setup);
    }
  });

  test("a message from another thread is refused with a plain reason", async () => {
    const setup = await heldOnStudio();
    try {
      setup.refreshStudioPaid();
      await expect(
        sendPromptToAgent({
          agentManager: setup.manager,
          agentStorage: setup.storage,
          agentId: setup.agentId,
          prompt: "Status?",
          runOptions: { origin: "agent" },
          logger: setup.logger,
        }),
      ).rejects.toThrow(ACCOUNT_ORDER_HELD_MESSAGE);
      expect(setup.started).not.toHaveBeenCalled();
      expect(setup.held).toEqual([]);
    } finally {
      await closeHeld(setup);
    }
  });
});

/** A queue whose usage-limit continuation answers as told, recording what it saw. */
function continuationQueue(
  manager: AgentManager,
  answer: () => Promise<"queued" | "existing" | "paused">,
) {
  const calls: Array<{ key: string; providerAtCall: string | undefined }> = [];
  manager.setMessageQueueControl({
    pause: async () => {},
    wake: () => {},
    acceptedHistory: () => [],
    recordProviderMessageId: async () => {},
    reconcileHistory: async () => {},
    suppressHistoryRestoration: () => {},
    queueRestartContinuation: async () => "queued",
    read: async () => ({ items: [], paused: false }),
    queueUsageLimitContinuation: async (agentId: string, key: string) => {
      calls.push({ key, providerAtCall: manager.getAgent(agentId)?.provider });
      return answer();
    },
  } as unknown as Parameters<AgentManager["setMessageQueueControl"]>[0]);
  return calls;
}

test.each([
  ["queued", "claude-studio", 1],
  ["paused", "claude", 1],
] as const)(
  "a thread stopped at its limit with the continuation %s ends on %s, continuation queued first",
  async (answer, provider, queueCalls) => {
    const { workdir, model, manager } = await ownerSendFixture();
    try {
      const agent = await manager.createAgent(
        { provider: "claude", cwd: workdir, model },
        undefined,
        {},
      );
      const stoppedAt = new Date(Date.now() - 60_000).toISOString();
      await manager.updateUsageLimitHold(agent.id, () => ({ stoppedAt, attempts: 0 }));
      const calls = continuationQueue(manager, async () => answer);
      const moved = await manager.continueUsageLimitOnNextAccount(agent.id, "Continue.");
      expect(moved).toBe(answer === "queued");
      expect(manager.getAgent(agent.id)?.provider).toBe(provider);
      // Queued under the stop's own key, before any switch, so the reset path finds it.
      expect(calls).toEqual(
        Array.from({ length: queueCalls }, () => ({
          key: `${stoppedAt}-0`,
          providerAtCall: "claude",
        })),
      );
      await manager.closeAgent(agent.id);
      await manager.flush();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a turn that runs out while the thread's own switch waits continues on the chosen account", async () => {
  const { workdir, logger, home, model, manager, turns, setMoves } = await ownerSendFixture();
  const root = join(workdir, "queue");
  const queue = new MessageQueueService(
    new MessageQueueStore(root),
    new QueueAttachmentStore(root),
  );
  manager.setMessageQueueControl(queue);
  try {
    setMoves(false);
    await queue.startDelivery({
      prepare: async () => false,
      load: async (item) => item.text,
      start: () => null,
      failed: (error) => {
        throw error;
      },
    });
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    await startAgentRun(manager, agent.id, "Start the work", logger);
    await waitForAgentRunStartWithTimeout(manager, agent.id);
    let attempts = 0;
    await manager.queueProfileSwitch(agent.id, { provider: "claude-studio" }, async () => {
      attempts += 1;
      // The first try finds the settings changed while it prepared, which asks for another.
      if (attempts === 1) return { outcome: "refused", refusalCode: "source-changed" };
      return await switchAgentProfileCommand(
        turns.switchDependencies,
        { agentId: agent.id, provider: "claude-studio" },
        { includeResult: true },
      );
    });
    home.sessions[0]?.failTurn("Usage limit reached.", "quota_exhausted");
    await expect
      .poll(async () => (await queue.read(agent.id)).pendingProfileSwitch)
      .toBeUndefined();
    expect(manager.getAgent(agent.id)?.provider).toBe("claude-studio");
    expect(manager.getAgent(agent.id)?.config.usageLimitHold).toBeUndefined();
    const { items, paused } = await queue.read(agent.id);
    expect(paused).toBe(false);
    expect(items.map((item) => item.id)).toEqual([expect.stringMatching(/^usage-limit-/u)]);
    await manager.closeAgent(agent.id);
  } finally {
    queue.close();
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  // Paid has room on its plan, so the launch rule takes it, as a new launch would.
  { firstTurn: "refused before any work", endsOn: "claude-paid" },
  { firstTurn: "completed", endsOn: "claude" },
  { firstTurn: "refused with moves on", endsOn: "claude-paid" },
] as const)(
  "a new routed thread whose first turn was $firstTurn and then stops at its limit ends on $endsOn",
  async ({ firstTurn, endsOn }) => {
    const { createRefusedLaunchRecovery } = await import("../account-order/refused-launch.js");
    const { readProfileRouteFacts } = await import("../account-order/profile-facts.js");
    const { withProfileModels } = await import("@getpaseo/protocol/agent-profile");
    const { workdir, logger, home, model, manager, setMoves, turns, waits } =
      await ownerSendFixture({ studioPaidFromStart: true });
    try {
      setMoves(firstTurn === "refused with moves on");
      const planner = withProfileModels(
        { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
        [{ provider: "claude", model }],
      );
      const library = { version: 2, profiles: [planner], defaultProfileId: null, aliases: {} };
      const options = {
        ...turns,
        getSettings: () => ({ ...turns.getSettings(), profileLibrary: library }),
      } as AccountOrderTurnOptions;
      manager.setRefusedLaunchRecovery(
        createRefusedLaunchRecovery(options, (input) =>
          readProfileRouteFacts({ options, ...input }),
        ),
      );
      const agent = await manager.createAgent(
        { provider: "claude", cwd: workdir, model },
        undefined,
        {},
      );
      manager.markProfileRoutedLaunch(agent.id, { profileId: planner.id, provider: "claude" });
      await startAgentRun(manager, agent.id, "Start the work", logger);
      await waitForAgentRunStartWithTimeout(manager, agent.id);
      if (firstTurn === "completed") home.sessions[0]?.completeTurn("Work started");
      else
        home.sessions[0]?.failTurn("Usage limit reached.", "quota_exhausted", {
          unproductive: true,
        });
      await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(false);
      await manager.flush();
      // A later stop on a thread that already ran is an ordinary stop: it waits for its reset.
      if (firstTurn === "completed")
        await manager.updateUsageLimitHold(agent.id, () => ({
          stoppedAt: new Date().toISOString(),
          attempts: 0,
        }));
      const stoppedAt = manager.getAgent(agent.id)?.config.usageLimitHold?.stoppedAt;
      const calls = continuationQueue(manager, async () => "queued");
      const moved = await manager.continueUsageLimitOnNextAccount(agent.id, "Continue.");
      expect(moved).toBe(firstTurn !== "completed");
      expect(waits).toHaveLength(0);
      expect(manager.getAgent(agent.id)?.provider).toBe(endsOn);
      if (moved) {
        // Queued under the stop's own key before the switch, as for an account-order move.
        expect(calls).toEqual([{ key: `${stoppedAt}-0`, providerAtCall: "claude" }]);
        expect(manager.getAgent(agent.id)?.profileSwitches?.at(-1)?.marker).toMatchObject({
          reason: "auto",
          from: { provider: "claude" },
          to: { provider: "claude-paid", model },
        });
        expect(manager.getAgent(agent.id)?.config.usageLimitHold).toBeUndefined();
      }
      await manager.closeAgent(agent.id);
      await manager.flush();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a thread of any provider family stopped at its limit continues on the next account of that family", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "account-order-family-"));
  const logger = createTestLogger();
  const storage = new TestStorage(join(workdir, "agents"), logger);
  await storage.initialize();
  const home = new FakeClient("codex");
  const studio = new FakeClient("codex-studio");
  studio.features = [{ type: "toggle", id: "fast_mode", label: "Fast", value: true }];
  const model = "gpt-test";
  for (const client of [home, studio])
    client.catalog.models = [{ provider: client.provider, id: model, label: "Model" }];
  const manager = new AgentManager({
    clients: { codex: home, "codex-studio": studio },
    providerDefinitions: {
      codex: { enabled: true },
      "codex-studio": { enabled: true, derivedFromProviderId: "codex" },
    },
    registry: storage,
    logger,
  });
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: { codex: { label: "Home" }, "codex-studio": { extends: "codex", label: "Studio" } },
  });
  const fetchedAt = new Date(Date.now() - 30_000).toISOString();
  const resetsAt = new Date(Date.now() + 90 * 60_000).toISOString();
  const readOrder = () => ({
    kind: "stored" as const,
    revision: 1,
    order: {
      version: 1 as const,
      enabled: true,
      rows: [{ account: "codex" }, { account: "codex-studio" }],
      afterLast: "wait" as const,
    },
  });
  const turns: AccountOrderTurnOptions = {
    store: { read: async () => readOrder(), readNow: readOrder },
    getSettings: () => settings,
    // Home is out; Studio's fresh reading shows room.
    readUsage: () => ({
      fetchedAt,
      providers: [home, studio].map(({ provider }, index) => ({
        providerId: provider,
        displayName: provider,
        status: "available",
        fetchedAt,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: index === 0 ? 0 : 60, resetsAt }],
      })),
    }),
    readProviders: async () =>
      [home, studio].map(({ provider, catalog }) => ({
        provider,
        enabled: true,
        status: "ready",
        models: catalog.models,
      })),
    switchDependencies: {
      agentManager: manager,
      agentStorage: storage,
      logger,
      getSharedProviderConfig: () => settings,
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(input) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    },
  };
  manager.setAccountOrderTurnPreparer(createAccountOrderTurnPreparer(turns), {
    hasCandidate: (record, deferWait) => hasAccountOrderCandidate(turns, record, deferWait),
    load: async () => {},
  });
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model, featureValues: { fast_mode: true } },
      undefined,
      {},
    );
    const stoppedAt = new Date(Date.now() - 60_000).toISOString();
    await manager.updateUsageLimitHold(agent.id, () => ({ stoppedAt, attempts: 0 }));
    const calls = continuationQueue(manager, async () => "queued");
    expect(await manager.continueUsageLimitOnNextAccount(agent.id, "Continue.")).toBe(true);
    expect(manager.getAgent(agent.id)?.provider).toBe("codex-studio");
    expect(calls).toEqual([{ key: `${stoppedAt}-0`, providerAtCall: "codex" }]);
    expect(manager.getAgent(agent.id)?.profileSwitches?.at(-1)?.marker).toMatchObject({
      reason: "auto",
      from: { provider: "codex" },
      to: { provider: "codex-studio", model },
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a failed continuation write leaves the thread on its account with its stop kept", async () => {
  const { workdir, model, manager } = await ownerSendFixture();
  try {
    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, model },
      undefined,
      {},
    );
    const stoppedAt = new Date(Date.now() - 60_000).toISOString();
    await manager.updateUsageLimitHold(agent.id, () => ({ stoppedAt, attempts: 0 }));
    continuationQueue(manager, async () => {
      throw new Error("queue store unavailable");
    });
    await expect(manager.continueUsageLimitOnNextAccount(agent.id, "Continue.")).rejects.toThrow(
      "queue store unavailable",
    );
    // Nothing moved and the stop is still there for the next pass to retry.
    expect(manager.getAgent(agent.id)?.provider).toBe("claude");
    expect(manager.getAgent(agent.id)?.config.usageLimitHold).toMatchObject({ stoppedAt });
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a thread keeps the Nodes attached to it after it is unloaded and loaded again", async () => {
  const { ensureAgentLoaded } = await import("../agent-loading.js");
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "bypassPermissions" },
      undefined,
      { workspaceId: undefined },
    );
    // Attached after creation, as the profile menu does on a running thread.
    const binding = {
      attachedNodeIds: ["node-m5"],
      attachedNodeFingerprints: { "node-m5": "a".repeat(64) },
      primaryNodeId: "node-m5",
    };
    await manager.updateAgentMetadata(agent.id, binding);
    await manager.flush();
    // Released for being idle, or the Host restarted: the thread is loaded again from storage.
    await manager.closeAgent(agent.id);
    const loaded = await ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
    });
    expect(loaded.config).toMatchObject(binding);

    // A thread with no provider session to resume (as after a switch that carried recorded
    // context) starts a first session from its stored record, and keeps its Nodes the same way.
    await manager.closeAgent(agent.id);
    const record = (await storage.get(agent.id))!;
    await storage.upsert({ ...record, persistence: null });
    const restarted = await ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
    });
    expect(restarted.config).toMatchObject(binding);
  } finally {
    cleanup();
  }
});

test("an independent supervisor shares pinned Nodes only with its current and new managed workers", async () => {
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const create = (creator?: string, parent?: string) =>
      manager.createAgent(
        { provider: "codex", cwd: workdir, modeId: "bypassPermissions" },
        undefined,
        {
          workspaceId: undefined,
          createdByAgentId: creator,
          labels: parent ? { "paseo.parent-agent-id": parent } : {},
        },
      );
    const ancestor = await create();
    const lead = await create(ancestor.id);
    const worker = () => create(lead.id, lead.id);
    const current = await worker();
    const pinned = await worker();
    const previous = { "node-m5": "b".repeat(64) };
    await manager.updateAgentMetadata(pinned.id, {
      attachedNodeIds: ["node-m5"],
      attachedNodeFingerprints: previous,
      hostExcluded: true,
    });
    const closed = await worker();
    await manager.closeAgent(closed.id);
    const detached = await create(lead.id);
    const labelOnly = await create(undefined, lead.id);
    const binding = {
      attachedNodeIds: ["node-m5"],
      attachedNodeFingerprints: { "node-m5": "a".repeat(64) },
    };
    await manager.updateAgentMetadata(lead.id, {
      ...binding,
      nodePolicy: { independent: true, shareWithWorkers: true },
      hostExcluded: false,
    });
    expect(pinned.config.attachedNodeFingerprints).toEqual(previous);
    const future = await worker();
    await manager.flush();
    for (const id of [current.id, closed.id, future.id]) {
      const config = (await storage.get(id))?.config;
      expect(config).toMatchObject(binding);
      expect(config?.nodePolicy).toBeUndefined();
      expect(config?.hostExcluded).not.toBe(true);
    }
    for (const thread of [ancestor, detached, labelOnly])
      expect(thread.config.attachedNodeIds ?? []).toEqual([]);
    await manager.updateAgentMetadata(ancestor.id, { attachedNodeIds: [] });
    expect(current.config).toMatchObject(binding);
    const nested = await create(future.id, future.id);
    await manager.updateAgentMetadata(nested.id, { ...binding, primaryNodeId: "node-m5" });
    await manager.closeAgent(future.id);
    await manager.closeAgent(lead.id);
    await manager.updateAgentMetadata(lead.id, {
      attachedNodeIds: [],
      attachedNodeFingerprints: {},
      nodePolicy: { independent: true, shareWithWorkers: false },
    });
    expect(current.config.attachedNodeIds).toEqual([]);
    expect(nested.config.attachedNodeIds).toEqual([]);
    expect(nested.config.primaryNodeId).toBeUndefined();
    expect(nested.config.attachedNodeFingerprints).toBeUndefined();

    // Reattaching to the supervisor alone must not resurrect a stored worker's grant.
    await manager.updateAgentMetadata(lead.id, binding);
    const { ensureAgentLoaded } = await import("../agent-loading.js");
    const reopened = await ensureAgentLoaded(closed.id, {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
    });
    expect(reopened.config.attachedNodeIds ?? []).toEqual([]);
    expect(reopened.config.attachedNodeFingerprints).toBeUndefined();
    expect(pinned.config.hostExcluded).toBe(true);
  } finally {
    await cleanup();
  }
});

test("an attached Node with no certificate pin is pinned on first use, and held to that pin", async () => {
  const { registerExecutionNodeTools } = await import("../../nodes/agent-tools.js");
  const { PARENT_AGENT_ID_LABEL } = await import("@getpaseo/protocol/agent-labels");
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const original = "a".repeat(64);
    const certificates = new Map<string, string>([["node-m5", original]]);
    const execStart = vi.fn().mockResolvedValue({ jobId: "job_1", state: "running" });
    const registry = {
      getNode: async (nodeId: string) => {
        const fingerprint = certificates.get(nodeId);
        return fingerprint ? { nodeId, fingerprint } : null;
      },
      execStart,
    } as never;
    // The Node tools as a thread gets them: its binding read live, its pins taken by the manager.
    const runOn = (agentId: string) => {
      const handlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
      registerExecutionNodeTools(
        (name, _config, handler) => {
          handlers.set(name, handler as never);
        },
        registry,
        {
          hostId: "srv_host",
          callerAgentId: agentId,
          resolveScope: () => {
            const config = manager.getAgent(agentId)!.config;
            return {
              workspaceCwd: workdir,
              attachedNodeIds: config.attachedNodeIds,
              attachedNodeFingerprints: config.attachedNodeFingerprints,
            };
          },
          pinNodeOnFirstUse: (nodeId, readFingerprint) =>
            manager.pinAttachedNodeOnFirstUse(agentId, nodeId, readFingerprint),
        },
      );
      return (nodeId: string) =>
        handlers.get("node_exec")!({ nodeId, action: "start", command: "true" });
    };
    const create = (labels?: Record<string, string>) =>
      manager.createAgent(
        { provider: "codex", cwd: workdir, modeId: "bypassPermissions" },
        undefined,
        {
          workspaceId: undefined,
          labels,
        },
      );
    const pins = async (agentId: string) =>
      (await storage.get(agentId))?.config?.attachedNodeFingerprints;

    // A thread from before pinning: Nodes attached, none pinned.
    const thread = await create();
    await manager.updateAgentMetadata(thread.id, { attachedNodeIds: ["node-m5", "node-gone"] });
    await manager.flush();
    const run = runOn(thread.id);

    // A Node the Host does not know is refused, and no pin is written for it.
    await expect(run("node-gone")).rejects.toThrow(/not registered/);
    expect(await pins(thread.id)).toBeUndefined();

    const cyclic = await create();
    await manager.updateAgentMetadata(cyclic.id, {
      labels: { [PARENT_AGENT_ID_LABEL]: cyclic.id },
      attachedNodeIds: ["node-m5"],
    });
    await expect(runOn(cyclic.id)("node-m5")).rejects.toThrow(/own ancestor/);
    expect(await pins(cyclic.id)).toBeUndefined();

    // Two first calls at once take one pin, stored before either runs anything.
    await Promise.all([run("node-m5"), run("node-m5")]);
    expect(await pins(thread.id)).toEqual({ "node-m5": original });
    expect(execStart).toHaveBeenCalledTimes(2);

    // The certificate changes afterwards: the pin holds, and nothing more runs.
    certificates.set("node-m5", "b".repeat(64));
    await expect(run("node-m5")).rejects.toThrow(/fingerprint changed/);
    expect(await pins(thread.id)).toEqual({ "node-m5": original });
    expect(execStart).toHaveBeenCalledTimes(2);

    // A child takes its parent's pin, not whatever the registry holds now.
    const child = await create({ [PARENT_AGENT_ID_LABEL]: thread.id });
    await manager.updateAgentMetadata(child.id, { attachedNodeIds: ["node-m5", "node-other"] });
    await expect(runOn(child.id)("node-m5")).rejects.toThrow(/fingerprint changed/);
    expect(await pins(child.id)).toEqual({ "node-m5": original });

    // And it cannot pin a Node its parent does not have.
    certificates.set("node-other", "c".repeat(64));
    await expect(runOn(child.id)("node-other")).rejects.toThrow(/not attached to thread/);
    expect(await pins(child.id)).toEqual({ "node-m5": original });
    expect(execStart).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
  }
});

test("a resume handle's own metadata cannot attach Nodes to the thread it resumes", async () => {
  const { workdir, manager, cleanup } = await fixture();
  try {
    // What a client could send in a resume request: metadata is a free-form record.
    const resumed = await manager.resumeAgentFromPersistence({
      provider: "codex",
      sessionId: "session-from-a-client",
      metadata: {
        cwd: workdir,
        nodePolicy: { independent: true, shareWithWorkers: true },
        attachedNodeIds: ["node-m5"],
        primaryNodeId: "node-m5",
        hostExcluded: true,
      },
    });
    expect(resumed.config.nodePolicy).toBeUndefined();
    expect(resumed.config.attachedNodeIds).toBeUndefined();
    expect(resumed.config.primaryNodeId).toBeUndefined();
    expect(resumed.config.hostExcluded).toBeUndefined();
  } finally {
    cleanup();
  }
});

test("usage rollover queues once and switches through the saved profile to its next model", async () => {
  const { createRefusedLaunchRecovery } = await import("../account-order/refused-launch.js");
  const { readProfileRouteFacts } = await import("../account-order/profile-facts.js");
  const { withProfileModels } = await import("@getpaseo/protocol/agent-profile");
  const { workdir, model, manager, turns, studio, waits } = await ownerSendFixture({
    studioPaidFromStart: true,
  });
  try {
    const next = "claude-sonnet-4-6";
    studio.catalog.models = [{ provider: studio.provider, id: next, label: next }];
    const profile = withProfileModels(
      { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
      [
        { provider: "claude", model },
        { provider: "claude", model: next },
      ],
    );
    const getSettings = () => ({
      ...turns.getSettings(),
      usageRollover: { nextModel: true, gateways: "never" as const },
      profileLibrary: {
        version: 2 as const,
        profiles: [profile],
        defaultProfileId: null,
        aliases: {},
      },
    });
    const options = {
      ...turns,
      getSettings,
      switchDependencies: { ...turns.switchDependencies, getSharedProviderConfig: getSettings },
    };
    manager.setRefusedLaunchRecovery(
      createRefusedLaunchRecovery(options, (input) => readProfileRouteFacts({ options, ...input })),
    );
    const agent = await manager.createAgent(
      {
        provider: "claude",
        cwd: workdir,
        model,
        profileLaunch: { profile, providerType: "claude" },
      },
      undefined,
      {},
    );
    const stoppedAt = new Date().toISOString();
    await manager.updateUsageLimitHold(agent.id, () => ({ stoppedAt, attempts: 0 }));
    const calls = continuationQueue(manager, async () => "queued");
    expect(await manager.continueUsageLimitOnNextAccount(agent.id, "Continue.")).toBe(true);
    expect(calls).toEqual([{ key: stoppedAt + "-0", providerAtCall: "claude" }]);
    expect(manager.getAgent(agent.id)?.config).toMatchObject({
      provider: studio.provider,
      model: next,
      profileLaunch: { profile: { id: profile.id } },
    });
    expect(manager.getAgent(agent.id)?.config.usageLimitHold).toBeUndefined();
    expect(waits).toHaveLength(0);
    expect(await manager.readJournal(agent.id)).toHaveLength(1);
    await manager.closeAgent(agent.id);
    await manager.flush();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

describe("cross-family owner profile routing", () => {
  const worker: AgentProfile = {
    id: "worker",
    name: "Worker",
    provider: "codex",
    model: "model",
    instructions: "Review the resulting diff.",
  };
  const nodes = {
    attachedNodeIds: ["build-node"],
    attachedNodeFingerprints: { "build-node": "a".repeat(64) },
    primaryNodeId: "build-node",
    hostExcluded: true,
  };
  const instructions = "Review each proposed change before accepting it.";

  function routingFixture(
    { workdir, storage, manager }: Awaited<ReturnType<typeof fixture>>,
    row: { noPrimary?: boolean; excluded?: boolean; supervisor?: boolean },
  ) {
    const profile = withRoutedProfileModels(
      {
        id: "shared-profile/any/planner",
        name: "Planner",
        provider: "claude",
        ...(row.excluded ? { excludedEnvironments: ["host"] } : {}),
        ...(row.supervisor ? { instructions, workerProfileIds: [worker.id] } : {}),
        nodeAccess: { mode: "selected", nodeIds: ["another-node"] },
      },
      [
        { provider: "claude", model: "opus", modeId: "default" },
        { provider: "codex", model: "model", modeId: "full-access" },
      ],
    );
    const binding = {
      installationId: "11111111-1111-4111-8111-111111111111",
      serverId: "host",
      environment: "host" as const,
      revision: 1,
    };
    const preferences = {
      version: 1 as const,
      revision: 1,
      providers: {},
      legacyProfiles: {},
      installation: binding,
    };
    const settings = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      providers: {
        ...(row.noPrimary ? {} : { claude: { enabled: true } }),
        "codex-second": { extends: "codex", enabled: true },
      },
      sharedProviderPreferences: preferences,
    });
    const accounts: ProfileAccountFacts[] = [
      {
        ref: "codex-second",
        providerId: "codex-second",
        providerType: "codex",
        ready: true,
        payer: "plan",
        models: [{ model: "model", guaranteed: true, usage: null, stop: null }],
      },
    ];
    if (!row.noPrimary) {
      accounts.unshift({
        ref: "claude",
        providerId: "claude",
        providerType: "claude",
        ready: true,
        payer: "plan",
        models: [{ model: "opus", guaranteed: true, usage: null, stop: { resetsAt: null } }],
      });
    }
    const readProfileRouteFacts = vi.fn(async () => ({ order: null, nowMs: 0, accounts }));
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getSharedProviderConfig: () => settings,
      readProfileRouteFacts,
      installationProfileReader: {
        read: async () => ({
          ...preferences,
          profileLibrary: {
            version: 2 as const,
            profiles: [profile, worker],
            aliases: {},
            defaultProfileId: null,
          },
        }),
      },
      installationSettingsReader: {
        read: async () => ({
          ...binding,
          installationInstructions: "",
          settings: {
            ...readInstallationSettings(settings),
            providerDefinitions: readInstallationProviders(binding.serverId, settings.providers),
            skillLibrary: [],
          },
        }),
      },
      validateSharedConfiguration: async () => [],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    return { dependencies, profile, readProfileRouteFacts, cwd: workdir };
  }

  test.each([
    { name: "the first family is out", noPrimary: false, supervisor: false },
    { name: "the first family has no accounts", noPrimary: true, supervisor: false },
    { name: "the thread is a supervisor", noPrimary: false, supervisor: true },
  ])("uses the next model and keeps thread Nodes when $name", async (row) => {
    const world = await fixture();
    const { manager, second, cleanup } = world;
    const { dependencies, profile, cwd } = routingFixture(world, row);
    try {
      const thread = await manager.createAgent(
        {
          provider: "claude",
          cwd,
          model: "opus",
          modeId: "default",
          ...nodes,
          ...(row.supervisor ? { profileLaunch: { profile, workers: [worker] } } : {}),
        },
        undefined,
        { workspaceId: undefined },
      );
      if (row.noPrimary) {
        manager.updateProviderRegistry({
          providerDefinitions: {
            "codex-second": { enabled: true, derivedFromProviderId: "codex" },
          },
          clients: { "codex-second": second },
        });
      }
      await manager.flush();
      const result = await switchAgentProfileCommand(
        dependencies,
        { agentId: thread.id, provider: "claude", profileId: profile.id, routeProfile: true },
        { includeResult: true, actor: { kind: "principal", id: "owner" } },
      );
      expect(result.outcome, result.error ?? undefined).toBe("switched");
      const config = manager.getAgent(thread.id)?.config;
      expect(config).toMatchObject({
        provider: "codex-second",
        modeId: "full-access",
        model: "model",
        ...nodes,
        profileLaunch: { profile: { id: profile.id } },
      });
      if (row.supervisor) {
        expect(config?.profileLaunch?.workers).toEqual([worker]);
        expect(second.created.at(-1)?.systemPrompt).toContain(instructions);
      }
      await manager.flush();
      expect((await world.storage.get(thread.id))?.config).toMatchObject(nodes);
    } finally {
      cleanup();
    }
  });

  test("refuses a profile excluded from this environment before asking for routes", async () => {
    const world = await fixture();
    const { manager, cleanup } = world;
    const { dependencies, profile, readProfileRouteFacts, cwd } = routingFixture(world, {
      noPrimary: true,
      excluded: true,
    });
    try {
      const thread = await manager.createAgent({ provider: "claude", cwd }, undefined, {
        workspaceId: undefined,
      });
      await manager.flush();
      await expect(
        switchAgentProfileCommand(dependencies, {
          agentId: thread.id,
          provider: "claude",
          profileId: profile.id,
          routeProfile: true,
        }),
      ).rejects.toMatchObject({ profileId: profile.id, code: "profile-launch" });
      expect(readProfileRouteFacts).not.toHaveBeenCalled();
      expect(manager.getAgent(thread.id)?.provider).toBe("claude");
    } finally {
      cleanup();
    }
  });

  test.each(["creator", "requesting agent"] as const)(
    "enforces the %s ceiling on the routed line",
    async (judge) => {
      const world = await fixture();
      const { manager, second, cleanup } = world;
      const { dependencies, profile, cwd } = routingFixture(world, {});
      try {
        const parent = await manager.createAgent(
          { provider: "claude", cwd, modeId: "default" },
          undefined,
          { workspaceId: undefined },
        );
        const thread = await manager.createAgent(
          { provider: "claude", cwd, model: "opus", modeId: "default" },
          undefined,
          { workspaceId: undefined, createdByAgentId: judge === "creator" ? parent.id : undefined },
        );
        await manager.flush();
        const result = await switchAgentProfileCommand(
          dependencies,
          { agentId: thread.id, provider: "claude", profileId: profile.id, routeProfile: true },
          {
            includeResult: true,
            actor: { kind: "principal", id: "owner" },
            ...(judge === "requesting agent" ? { callerAgentId: parent.id } : {}),
          },
        );
        expect(result).toMatchObject({
          outcome: "refused",
          refusalCode: "incompatible-target",
          error: expect.stringContaining("permission:raised"),
        });
        expect(second.created).toEqual([]);
        expect(manager.getAgent(thread.id)?.provider).toBe("claude");
      } finally {
        cleanup();
      }
    },
  );
});

describe("owner manual changes to a profile thread", () => {
  const profile = {
    id: "planner",
    name: "Planner",
    provider: "codex",
    model: "model",
    modeId: "auto",
  };
  const member = { id: "reviewer", name: "Reviewer", provider: "codex", model: "model" };

  test.each(["mode", "model"] as const)(
    "clears the live and saved profile after an ordinary thread's %s edit",
    async (setting) => {
      const { workdir, storage, manager, cleanup } = await fixture();
      try {
        const agent = await manager.createAgent(
          {
            provider: "codex",
            cwd: workdir,
            model: profile.model,
            modeId: profile.modeId,
            profileId: profile.id,
            profileLaunch: { profile },
          },
          undefined,
          { workspaceId: undefined },
        );
        const config = new AgentConfigSession({
          host: { emit: () => {} },
          isOwner: () => true,
          logger: createTestLogger(),
          operations: {
            ensureLoaded: async () => {},
            setMode: manager.setAgentMode.bind(manager),
            setModel: manager.setAgentModel.bind(manager),
            setFeature: manager.setAgentFeature.bind(manager),
            setThinking: manager.setAgentThinkingOption.bind(manager),
          },
        });
        if (setting === "mode") {
          await config.handleSetAgentModeRequest({
            type: "set_agent_mode_request",
            agentId: agent.id,
            modeId: "full-access",
            requestId: "change-mode",
          });
          expect(manager.getAgent(agent.id)?.config.modeId).toBe("full-access");
        } else {
          await config.handleSetAgentModelRequest({
            type: "set_agent_model_request",
            agentId: agent.id,
            modelId: "other-model",
            requestId: "change-model",
          });
          expect(manager.getAgent(agent.id)?.config.model).toBe("other-model");
        }
        expect(manager.getAgent(agent.id)?.config.profileLaunch).toBeUndefined();
        expect(manager.getAgent(agent.id)?.config.profileId).toBeUndefined();
        await manager.flush();
        const stored = await storage.get(agent.id);
        expect(stored).toMatchObject({ id: agent.id });
        expect(stored?.config?.profileLaunch).toBeUndefined();
        expect(stored?.config?.profileId).toBeUndefined();
      } finally {
        cleanup();
      }
    },
  );

  test.each(["supervisor", "worker", "profile apply"] as const)(
    "keeps the profile binding and reports a changed model for a %s",
    async (kind) => {
      const { workdir, storage, manager, cleanup } = await fixture();
      try {
        const creator =
          kind === "worker"
            ? await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
                workspaceId: undefined,
              })
            : undefined;
        const launch = kind === "supervisor" ? { profile, workers: [member] } : { profile };
        const agent = await manager.createAgent(
          {
            provider: "codex",
            cwd: workdir,
            model: profile.model,
            profileId: profile.id,
            profileLaunch: launch,
          },
          undefined,
          { workspaceId: undefined, createdByAgentId: creator?.id },
        );
        const manual = kind === "profile apply" ? undefined : { ownerManualEdit: true as const };
        await manager.setAgentModel(agent.id, "other-model", manual);
        await manager.flush();
        expect(manager.getAgent(agent.id)?.config.profileLaunch).toEqual(launch);
        expect((await storage.get(agent.id))?.config?.profileLaunch).toEqual(launch);
        expect(manager.getAgent(agent.id)?.config.model).toBe("other-model");
      } finally {
        cleanup();
      }
    },
  );
});

test("a switch onto a chat-only profile turns tools off and clears the thread's and its helpers' Nodes (N15)", async () => {
  const { PARENT_AGENT_ID_LABEL } = await import("@getpaseo/protocol/agent-labels");
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const dependencies = {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
      getAgentProfiles: () => [
        {
          id: "chat",
          name: "Chat only",
          provider: "codex-second",
          model: "model",
          nodeAccess: { mode: "none" as const },
        },
      ],
      providerSnapshotManager: {
        async listModels() {
          return [];
        },
        async resolveCreateConfig(
          input: Parameters<ProviderSnapshotManager["resolveCreateConfig"]>[0],
        ) {
          return { modeId: input.requestedMode, featureValues: input.featureValues };
        },
        async *readSessionHistory() {},
      },
    };
    const lead = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node-m5"] },
      undefined,
      { workspaceId: undefined },
    );
    const helper = await manager.createAgent(
      { provider: "codex", cwd: workdir, attachedNodeIds: ["node-m5"] },
      undefined,
      {
        workspaceId: undefined,
        labels: { [PARENT_AGENT_ID_LABEL]: lead.id },
        createdByAgentId: lead.id,
      },
    );
    const result = await switchAgentProfileCommand(
      dependencies,
      { agentId: lead.id, provider: "codex-second", profileId: "chat", explanation: "Chat only" },
      { includeResult: true },
    );
    expect(result.outcome).toBe("switched");
    expect(manager.getAgent(lead.id)?.config.toolAccess).toBe("none");
    expect(manager.getAgent(lead.id)?.config.attachedNodeIds ?? []).toEqual([]);
    expect(manager.getAgent(helper.id)?.config.attachedNodeIds).toEqual([]);
    await manager.flush();
    expect((await storage.get(helper.id))?.config?.attachedNodeIds).toEqual([]);
  } finally {
    cleanup();
  }
});

test("a routed profile switch selects another account without applying the profile's Nodes", async () => {
  const { workdir, storage, manager, cleanup } = await fixture();
  try {
    const profile = {
      id: "planner",
      name: "Planner",
      provider: "codex",
      model: "model",
      nodeAccess: { mode: "selected" as const, nodeIds: ["other-node"] },
    };
    const settings = {
      ...MutableDaemonConfigSchema.parse({
        mcp: { injectIntoAgents: false },
        providers: {
          codex: { enabled: true },
          "codex-second": { extends: "codex", enabled: true },
        },
      }),
      profileLibrary: { version: 2, revision: 1, defaultProfileId: null, profiles: [profile] },
    };
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        model: "model",
        attachedNodeIds: ["shop-node"],
        primaryNodeId: "shop-node",
      },
      undefined,
      { workspaceId: undefined },
    );
    await manager.flush();
    const result = await switchAgentProfileCommand(
      {
        agentManager: manager,
        agentStorage: storage,
        logger: createTestLogger(),
        getAgentProfiles: () => [profile],
        getSharedProviderConfig: () => settings,
        readProfileRouteFacts: async () => ({
          order: null,
          nowMs: 0,
          accounts: [
            {
              ref: "another-family",
              providerId: "claude",
              providerType: "claude",
              ready: true,
              payer: "plan",
              models: [{ model: "model", guaranteed: true, usage: null, stop: null }],
            },
            {
              ref: "codex-second",
              providerId: "codex-second",
              providerType: "codex",
              ready: true,
              payer: "plan",
              models: [{ model: "model", guaranteed: true, usage: null, stop: null }],
            },
          ],
        }),
        providerSnapshotManager: {
          async listModels() {
            return [];
          },
          async resolveCreateConfig(input) {
            return { modeId: input.requestedMode, featureValues: input.featureValues };
          },
          async *readSessionHistory() {},
        },
      },
      { agentId: agent.id, provider: "codex", profileId: profile.id, routeProfile: true },
      { includeResult: true },
    );
    expect(result.outcome, result.error ?? undefined).toBe("switched");
    expect(manager.getAgent(agent.id)?.config).toMatchObject({
      provider: "codex-second",
      attachedNodeIds: ["shop-node"],
      primaryNodeId: "shop-node",
    });
  } finally {
    cleanup();
  }
});

describe("a routed switch spends pay-per-use only on the owner's pick (rows 15, 16)", () => {
  // Codex is the thread's subscription and is out of the profile's model; codex-second is a
  // pay-per-use gateway the profile does not name.
  async function routedSwitch(target: { provider: string; accountChosenByOwner?: boolean }) {
    const { workdir, storage, manager, cleanup } = await fixture();
    try {
      const profile = { id: "planner", name: "Planner", provider: "codex", model: "model" };
      const settings = {
        ...MutableDaemonConfigSchema.parse({
          mcp: { injectIntoAgents: false },
          providers: {
            codex: { enabled: true },
            "codex-second": { extends: "codex", enabled: true },
          },
        }),
        profileLibrary: { version: 2, revision: 1, defaultProfileId: null, profiles: [profile] },
      };
      const agent = await manager.createAgent(
        { provider: "codex", cwd: workdir, model: "model" },
        undefined,
        { workspaceId: undefined },
      );
      await manager.flush();
      const offer = (stop: { resetsAt: string } | null) => [
        { model: "model", guaranteed: true, usage: null, stop },
      ];
      const result = await switchAgentProfileCommand(
        {
          agentManager: manager,
          agentStorage: storage,
          logger: createTestLogger(),
          getAgentProfiles: () => [profile],
          getSharedProviderConfig: () => settings,
          readProfileRouteFacts: async () => ({
            order: null,
            nowMs: 0,
            accounts: [
              {
                ref: "codex",
                providerId: "codex",
                providerType: "codex",
                ready: true,
                payer: "plan",
                models: offer({ resetsAt: "2026-12-11T00:00:00.000Z" }),
              },
              {
                ref: "codex-second",
                providerId: "codex-second",
                providerType: "codex",
                ready: true,
                payer: "pay-per-use",
                models: offer(null),
              },
            ],
          }),
          providerSnapshotManager: {
            async listModels() {
              return [];
            },
            async resolveCreateConfig(input) {
              return { modeId: input.requestedMode, featureValues: input.featureValues };
            },
            async *readSessionHistory() {},
          },
        },
        { agentId: agent.id, profileId: profile.id, routeProfile: true, ...target },
        { includeResult: true },
      );
      return {
        outcome: result.outcome,
        error: result.error ?? null,
        provider: manager.getAgent(agent.id)?.provider,
      };
    } finally {
      cleanup();
    }
  }

  test("the subscription is out: the unnamed gateway is not used and the thread stays", async () => {
    expect(await routedSwitch({ provider: "codex" })).toMatchObject({
      outcome: "refused",
      error: expect.stringContaining("No account can run Planner right now."),
      provider: "codex",
    });
  });

  test("the owner picks the gateway: the thread moves there", async () => {
    expect(
      await routedSwitch({ provider: "codex-second", accountChosenByOwner: true }),
    ).toMatchObject({ outcome: "switched", provider: "codex-second" });
  });
});

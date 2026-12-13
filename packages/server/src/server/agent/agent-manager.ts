import { AsyncLocalStorage } from "node:async_hooks";
import { RestartHoldError } from "./restart-hold.js";
import { pendingCodexAsyncQuestions } from "./providers/codex/async-questions.js";
import type { HeldRestart } from "@getpaseo/protocol/messages";
import {
  type ChecklistWakeAvailability,
  blockedReviewDue,
  hasReviewableBlockedWork,
  reviewableTasks,
  BLOCKED_REVIEW_PROMPT,
} from "./task-checklist/blocked-review.js";
import { JournalError } from "./journal/model.js";
import {
  answerJournalEntryId,
  answerJournalText,
  answerMessage,
  answerMessageId,
  answeredQuestionId,
  QuestionError,
  snapshotQuestions,
} from "./questions/model.js";
import { editThreadGoal, type ThreadGoalEdit } from "./agent-goal.js";
import {
  LEAD_LAUNCH_EXPIRY_ACTOR,
  leadLaunchExpired,
  LEAD_LAUNCH_ID_LABEL,
  leadLaunchOutcomeText,
  chosenOptionId,
  type ConfirmedLeadLaunch,
  type LeadLaunchRecord,
} from "./lead-launch/model.js";
import {
  AGENT_LAUNCH_GUIDANCE,
  composeSystemPromptParts,
  ownerTimeZoneGuidance,
} from "./system-prompt.js";
import {
  mergeProviderChecklistEvent,
  mergeProviderChecklist,
  managedChecklist,
  type ChecklistMutationInput,
} from "./task-checklist/model.js";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { installationProviderReference } from "@getpaseo/protocol/installation-settings";
import type { AgentSnapshotPayload, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import {
  readInstallationSettingsForLaunch,
  InstallationSettingsAdmissionError,
  type InstallationSettingsReader,
} from "../execution-installation/settings/admission.js";
import { assertInstallationProviderLaunch } from "../execution-installation/settings/provider-admission.js";
import { mergeQueueHistory } from "../message-queue/history.js";
import {
  pauseGoalForQueue,
  projectQueueGoalState,
  resumeGoalAfterQueue,
  setGoalWithQueueOwnership,
  type QueueGoalHold,
  type QueueGoalPort,
} from "../message-queue/goal-hold.js";
import type { MessageQueueService } from "../message-queue/service.js";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import { mergeGoalHistory } from "./goal-history.js";
import type {
  AttachedAgentTool,
  PluginAgentToolsRuntime,
  SessionOpenWireRequest,
} from "../plugins/agent-tools.js";
import type { AgentToolResult } from "@getpaseo/plugin/server";
import type { RuntimeCleanupCandidate } from "./idle-runtime-cleanup/index.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { projectTimelineRows, type ProjectedTimelineRow } from "./timeline-projection.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import { describeHookAgent, publishAgentStream } from "../plugins/lifecycle/index.js";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hasManagedWorkers, managedWorkerLimit } from "./worker-limit.js";
import { countRunningWorkers } from "./worker-activity.js";
import { basename, resolve } from "node:path";
import { stat } from "node:fs/promises";
import { isPrivateAcceptanceWorkspace } from "./private-acceptance-workspace.js";
import { controllerSessionView } from "./controller-session.js";
import {
  AGENT_LIFECYCLE_STATUSES,
  type AgentLifecycleStatus,
} from "@getpaseo/protocol/agent-lifecycle";
import {
  getParentAgentIdFromLabels,
  hasOpenAgentTab,
  isDelegatedAgent,
  isOpenAgentTabLabel,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";
import {
  evaluateQuotaReserve,
  type QuotaReserveEvaluationInput,
} from "./quota-reserve/evaluate.js";
import {
  assertQuotaReserveAdmission,
  QuotaReserveAdmissionError,
  QuotaReserveControlError,
} from "./quota-reserve/admission.js";
import {
  advanceQuotaReserve,
  type QuotaReserveTransitionInput,
} from "./quota-reserve/transition.js";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { z } from "zod";
import type { TerminalManager } from "../../terminal/terminal-manager.js";

import {
  getAgentStreamEventTurnId,
  type AgentCapabilityFlags,
  type AgentClient,
  type CapturedQuotaExecutionClient,
  type AgentCreateSessionOptions,
  type AgentResumePurpose,
  type AgentResumeSessionOptions,
  type AgentFeature,
  type AgentLaunchContext,
  type AgentSlashCommand,
  type DraftSkillCatalog,
  type AgentMode,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentPermissionResult,
  type AgentPersistenceHandle,
  type NativeSessionLocation,
  type AgentProviderNotice,
  type AgentPromptInput,
  type AgentProvider,
  type AgentRunOptions,
  type AgentSteerOptions,
  type AgentRunResult,
  type AgentSession,
  type AgentSessionConfig,
  type AgentModelDefinition,
  type SteerResult,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type AgentUsage,
  type AgentRuntimeInfo,
  type ImportedTimelineEntry,
  type ImportableProviderSession,
  type ListImportableSessionsOptions,
  type UsageLimitReport,
  type ConversationSettings,
  type ConversationSettingsReading,
} from "./agent-sdk-types.js";
import type { AgentUsageLimitResumeAction, UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import {
  AccountQuotaGate,
  USAGE_LIMIT_UNKNOWN_RESET_MS,
  type AccountQuotaCheck,
} from "./usage-limit/account-quota-gate.js";
import { usageLimitContinuationText } from "./usage-limit/resume-service.js";
import { buildArchivedAgentRecord, type ArchivedStoredAgentRecord } from "./agent-archive.js";
import { advertisedConversationSettings } from "./imported-conversation-settings.js";
import {
  buildStoredAgentPayload,
  restoreStoredUsage,
  toStoredAgentRecord,
} from "./agent-projections.js";
import { boundBackgroundWork, loseRunningBackgroundWork } from "./background-work.js";
import type {
  StoredAgentRecord,
  AgentStorage,
  ChecklistWakeGeneration,
  WorkerGovernance,
} from "./agent-storage.js";
import type { AgentOwner } from "./agent-owner.js";
import {
  isTransientProviderLimit,
  providerStartFailureCode,
  providerLimitReviewAt,
} from "./quota-error.js";
import {
  InMemoryAgentTimelineStore,
  type SeedAgentTimelineOptions,
} from "./agent-timeline-store.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineStore,
} from "./agent-timeline-store-types.js";
import {
  AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
  AgentStreamCoalescer,
} from "./agent-stream-coalescer.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import {
  AgentRunState,
  type ForegroundTurnWaiter,
  type PendingForegroundRun,
} from "./agent-run-state.js";
import { invokeRewindCapability, type RewindMode } from "./rewind/rewind.js";
import {
  hasArmedFinishNotification,
  isSystemInjectedEnvelope,
  waitForAgentRunStartWithTimeout,
} from "./agent-prompt.js";
import {
  insertCarriedSwitchMarkers,
  prependSwitchHistory,
  splitCarriedSwitches,
  selectSwitchSegmentEvents,
  withoutUnconfirmedCarry,
  type ProfileSwitchRecord,
} from "./profile-switch/history.js";
import { SwitchHistoryTooLargeError } from "./profile-switch/history-store.js";
import {
  buildHandoff,
  handoffBudgetChars,
  readCarriedInstructions,
} from "./profile-switch/context.js";
import type {
  AgentToolAccessSetting,
  ProfileSwitchEndpoint,
  ProfileSwitchTimelineItem,
} from "@getpaseo/protocol/agent-types";
import { parseAgentMessage, projectAgentMessages } from "./agent-messages/index.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import { isSessionHostFrameTooLargeError } from "../session-host/client.js";
import {
  PASEO_MCP_SERVER_NAME,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
} from "./runtime-mcp-config.js";
import { resolveCreateAgentTitles } from "./create-agent-title.js";
import type { PaseoToolCatalogFactory } from "./tools/types.js";
import { isPaseoToolPolicyEnabled } from "./paseo-tool-policy.js";
import {
  ProviderSubagentStore,
  type ProviderSubagentDescriptor,
  type ProviderSubagentStoreEvent,
} from "./provider-subagents/store.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import { extractAttention } from "../persistence-hooks.js";

const RELOAD_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const INTERRUPT_SESSION_TIMEOUT_MS = 2_000;
const IMPORTABLE_SESSION_LIST_TIMEOUT_MS = 90_000;
const STORED_AGENT_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

type TimeoutResult = "completed" | "timed_out";

/**
 * Machine-readable reasons a thread cannot switch accounts. The wire carries these as plain
 * strings so clients tolerate codes added later.
 */
export type ProfileSwitchRefusalCode =
  | "not-found"
  | "archived"
  | "managed"
  | "not-loaded"
  | "busy"
  | "source-changed"
  | "out-of-scope"
  | "unknown-setting"
  | "incompatible-target"
  | "invalid-selection"
  | "carry-not-failed"
  | "refused";

export class ProfileSwitchError extends Error {
  readonly code: ProfileSwitchRefusalCode;

  constructor(message: string, code: ProfileSwitchRefusalCode = "refused") {
    super(message);
    this.code = code;
  }
}

/** A managed-worker launch refused by policy. The code is safe to log; the message is not. */
export class WorkerLaunchRefusal extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "WorkerLaunchRefusal";
  }
}

export type ProviderSubagentHistoryEvent = Extract<AgentStreamEvent, { type: "provider_subagent" }>;

/** Runs at most `limit` tasks at once, in arrival order. */
class ConcurrencyLimit {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    // A finishing task hands its slot straight to the next waiter.
    if (this.active >= this.limit) await new Promise<void>((wake) => this.waiting.push(wake));
    else this.active += 1;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

/**
 * Retained switch history replayed into a thread's in-memory timeline, in JSON bytes. Older
 * events stay on disk. Parsed timeline objects cost a multiple of their JSON size, so this
 * keeps one thread well inside the daemon's heap.
 */
const SWITCH_HISTORY_REPLAY_MAX_BYTES = 48 * 1024 * 1024;
/** One switch's new history, in JSON bytes. A larger switch is refused before anything changes. */
const SWITCH_SEGMENT_MAX_BYTES = 256 * 1024 * 1024;
/** Saved transcripts read at once; each read holds one thread's history transiently. */
const SAVED_TIMELINE_CONCURRENT_READS = 2;

/** One way to open the target session of a switch: its configuration and the record it commits. */
interface ProfileSwitchPlan {
  storedConfig: AgentSessionConfig;
  providerLaunchConfig: AgentSessionConfig;
  record: ProfileSwitchRecord;
}

export interface AgentProfileSwitchInput {
  /** Fully resolved launch configuration for the target account and profile. */
  config: AgentSessionConfig;
  reason: ProfileSwitchTimelineItem["reason"];
  carriedContextChars: number;
  /** Effective source settings captured before profile resolution. */
  preservedSettings?: Pick<AgentSessionConfig, "modeId" | "thinkingOptionId" | "featureValues">;
  /** Live settings captured by the command before any asynchronous target resolution. */
  expectedSource?: {
    config: AgentSessionConfig;
    runtimeInfo?: AgentRuntimeInfo;
    workspaceId?: string;
    currentModeId?: string | null;
    features?: AgentFeature[];
  };
  validateScope?: (source: {
    provider: string;
    cwd: string;
    workspaceId?: string;
  }) => Promise<void>;
  carryContext?: (context: string) => string;
  /**
   * The owner's choice after a turn failed on a carried session, before any turn completed on
   * it: start a new session with recorded context, as a switch that cannot carry does.
   */
  recordedContextOnly?: boolean;
  expectedSwitchId?: string;
  /** Cached catalog from switch admission. The launch model is resolved during preparation. */
  targetModels?: readonly AgentModelDefinition[];
  /** Captured without resuming the unavailable source account. Rechecked under the lifecycle lock. */
  storedSource?: { record: StoredAgentRecord; rows: AgentTimelineRow[] };
}

interface AgentProfileSwitchPreviewInput extends Pick<
  AgentProfileSwitchInput,
  "expectedSource" | "validateScope"
> {
  storedSource?: Pick<NonNullable<AgentProfileSwitchInput["storedSource"]>, "record">;
}

function describeProfileEndpoint(
  config: AgentSessionConfig,
  model: string | null | undefined,
): ProfileSwitchEndpoint {
  const profile = config.profileLaunch?.profile;
  return {
    provider: config.provider,
    model: model ?? null,
    ...(profile ? { profileId: profile.id, profileName: profile.name } : {}),
  };
}

function submittedPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt
    .flatMap((block) => (block.type === "text" && !("mimeType" in block) ? [block.text] : []))
    .join("\n")
    .trim();
}

export class AgentManagerShuttingDownError extends Error {
  constructor() {
    super("Agent manager is shutting down");
    this.name = "AgentManagerShuttingDownError";
  }
}

export { isRestartHoldError, RestartHoldError } from "./restart-hold.js";

export interface RestartCheckpointDeadline {
  requestId: string;
  terminateAt: number;
}

export class RestartCheckpointError extends Error {
  constructor(
    readonly requestId: string,
    readonly code: "deadline_exceeded" | "hold_released" | "invalid_deadline",
  ) {
    super(`Restart checkpoint is incomplete: ${code}`);
    this.name = "RestartCheckpointError";
  }
}

export class RestartInterruptionError extends Error {
  constructor(
    readonly requestId: string,
    readonly code:
      | "deadline_exceeded"
      | "hold_released"
      | "different_worker"
      | "different_attempt"
      | "invalid_deadline",
  ) {
    super(`Restart interruption is incomplete: ${code}`);
    this.name = "RestartInterruptionError";
  }
}

/** The steer was refused before the provider could hold the message. */
export class SteerNotAdmittedError extends Error {
  constructor() {
    super("Active turn changed before steering could be delivered");
    this.name = "SteerNotAdmittedError";
  }
}

export class AgentRunCancellationError extends Error {
  constructor(agentId: string, action: "reload" | "replace" | "rewind" | "stop") {
    super(
      `Cannot ${action} agent ${agentId} because its active run cancellation was not acknowledged`,
    );
    this.name = "AgentRunCancellationError";
  }
}

export type AgentRunCancellationResult =
  | { status: "not_running" }
  | { status: "settled" }
  | { status: "refused" };

/** A session that will run in a directory needs that directory to be there. */
async function assertUsableWorkingDirectory(cwd: string): Promise<void> {
  try {
    const stats = await stat(cwd);
    if (!stats.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${cwd}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      throw new Error(`Working directory does not exist: ${cwd}`, { cause: error });
    }
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Failed to access working directory: ${cwd}`, { cause: error });
  }
}

interface PreparedSessionConfig {
  storedConfig: AgentSessionConfig;
  launchConfig: AgentSessionConfig;
  paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
}

interface NormalizeConfigOptions {
  resolveDefaultModel?: boolean;
  env?: Record<string, string>;
  /** Defaults to interactive. A history load reads persisted state and runs nothing. */
  purpose?: AgentResumePurpose;
}

interface TimeoutOptions {
  operation: Promise<void>;
  timeoutMs: number;
  onLateError?: (error: unknown) => void;
}

function formatProviderList(providers: readonly string[]): string {
  return providers.length > 0 ? providers.join(", ") : "none";
}

function buildStoredAgentConfig(record: StoredAgentRecord): AgentSessionConfig {
  const config: AgentSessionConfig = {
    provider: record.provider,
    cwd: record.cwd,
  };
  // lastModeId is the last live mode — it also covers provider-side switches
  // that never reach record.config.modeId.
  const modeId = record.lastModeId ?? record.config?.modeId;
  if (modeId != null) config.modeId = modeId;
  if (!record.config) {
    return config;
  }
  if (record.config.model != null) config.model = record.config.model;
  if (record.config.thinkingOptionId != null) {
    config.thinkingOptionId = record.config.thinkingOptionId;
  }
  if (record.config.featureValues != null) {
    config.featureValues = record.config.featureValues;
  }
  if (record.config.providerOptions != null) {
    config.providerOptions = record.config.providerOptions;
  }
  if (record.config.toolPolicy != null) config.toolPolicy = record.config.toolPolicy;
  if (record.config.systemPrompt != null) {
    config.systemPrompt = record.config.systemPrompt;
  }
  if (record.config.profileLaunch) config.profileLaunch = record.config.profileLaunch;
  if (record.config.skillSnapshot) config.skillSnapshot = record.config.skillSnapshot;
  if (record.config.controllerExecutionId)
    config.controllerExecutionId = record.config.controllerExecutionId;
  if (record.config.quotaPausedAt) config.quotaPausedAt = record.config.quotaPausedAt;
  if (record.config.quotaResetAt) config.quotaResetAt = record.config.quotaResetAt;
  if (record.config.usageLimitHold) config.usageLimitHold = record.config.usageLimitHold;
  if (record.config.quotaReserve) config.quotaReserve = record.config.quotaReserve;
  if (record.config.mcpServers != null) config.mcpServers = record.config.mcpServers;
  if (record.config.toolAccess === "none") config.toolAccess = "none";
  config.factoryCodexBoundary = record.config.factoryCodexBoundary;
  config.factoryReviewHead = record.config.factoryReviewHead;
  config.defaultModelId = record.config.defaultModelId;
  return stripInternalPaseoMcpServer(config);
}

/** A history loader may have read the record before re-import refreshed its settings. */
function reconcileArchivedImportResume(input: {
  config: AgentSessionConfig;
  record: StoredAgentRecord | null;
  requestedPurpose: AgentResumePurpose | undefined;
}): void {
  const { config, record, requestedPurpose } = input;
  if (requestedPurpose !== "history" || !config.defaultModelId) return;
  if (record?.provider !== config.provider || record.archivedAt || !record.config) return;
  config.model = record.config.model ?? undefined;
  config.thinkingOptionId = record.config.thinkingOptionId ?? undefined;
  config.defaultModelId = record.config.defaultModelId ?? undefined;
}

function factoryOpeningToolAccess(config: AgentSessionConfig): AgentToolAccessSetting | undefined {
  return config.factoryReviewHead || config.factoryCodexBoundary ? "none" : config.toolAccess;
}

/** Effective tool access reported to the authorization layer. */
class FactoryDeliveryAttachmentUnavailable extends Error {}

export type AgentToolAccess = "none" | "default";

interface FactoryHostRunnerBinding {
  role: string;
  privateAcceptance?: true;
  account: string | null;
  head?: string;
  deliveryClosing?: boolean;
}

type FactoryHostRunnerLookup = (
  agentId: string,
  workspaceId: string,
  projectId: string,
) => Promise<FactoryHostRunnerBinding | null>;

/** Only the Claude provider disables every built-in tool, so tool-less agents run only there. */
const TOOL_LESS_PROVIDER_FAMILY = "claude";

/** Refusal to create, launch or reconfigure an agent against its tool access setting. */
export class ToolAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolAccessError";
  }
}

/** A tool-less config keeps no MCP servers or tool preapprovals to launch with. */
function withoutToolGrants(config: AgentSessionConfig): AgentSessionConfig {
  const next: AgentSessionConfig = { ...config, toolAccess: "none" };
  delete next.mcpServers;
  delete next.toolPolicy;
  return next;
}

/** Fails closed if anything attached tools to a tool-less launch. */
function resolveToolLessLaunchConfig(
  launchConfig: AgentSessionConfig,
  launchContext: AgentLaunchContext,
): AgentSessionConfig {
  if (launchContext.paseoTools || Object.keys(launchContext.mcpServers ?? {}).length > 0) {
    throw new ToolAccessError("A thread without tools cannot launch with tools attached.");
  }
  return withoutToolGrants(launchConfig);
}

export { AGENT_LIFECYCLE_STATUSES, type AgentLifecycleStatus };
export type {
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineWindow,
} from "./agent-timeline-store-types.js";

export type AgentManagerEvent =
  | { type: "agent_state"; agent: ManagedAgent }
  | { type: "agent_removed"; agentId: string; workspaceId?: string; internal: boolean }
  | { type: "provider_subagent"; event: ProviderSubagentStoreEvent }
  | { type: "timeline_replacement"; agentId: string; epoch: string }
  | {
      type: "agent_stream";
      agentId: string;
      event: AgentStreamEvent;
      seq?: number;
      epoch?: string;
      timestamp?: string;
    };

export type AgentSubscriber = (event: AgentManagerEvent) => void;

export interface SubscribeOptions {
  agentId?: string;
  replayState?: boolean;
  /** Receive events for internal agents too. Off by default for global subscribers. */
  includeInternal?: boolean;
}

interface HydrateTimelineOptions {
  force?: boolean;
  broadcast?: boolean | (() => boolean);
  broadcastTimeline?: boolean;
}

export type ImportablePersistedAgentQueryOptions = ListImportableSessionsOptions & {
  /**
   * When set, only providers in this set are scanned, in addition to the
   * built-in importable allowlist + enabled + non-derived rules.
   */
  providerFilter?: Set<string>;
};

export interface ManagedImportableProviderSession extends ImportableProviderSession {
  provider: AgentProvider;
}

export interface ImportableSessionProviderError {
  provider: AgentProvider;
  message: string;
}

export interface ManagedImportableSessionsResult {
  sessions: ManagedImportableProviderSession[];
  providerErrors: ImportableSessionProviderError[];
}

export type AgentAttentionCallback = (params: {
  agentId: string;
  provider: AgentProvider;
  reason: "finished" | "error" | "permission";
}) => void;

export type AgentArchivedCallback = (agentId: string) => Promise<void> | void;

export interface ProviderAvailability {
  provider: AgentProvider;
  available: boolean;
  error: string | null;
}

interface AgentManagerRescueTimeouts {
  reloadSessionCloseMs?: number;
  interruptSessionMs?: number;
}

interface ProviderEnabledFlag {
  configuredEnv?: Record<string, string>;
  enabled: boolean;
  derivedFromProviderId?: string | null;
  applyToolPolicy?: (
    config: AgentSessionConfig,
    toolPolicy: ToolPolicy | undefined,
  ) => AgentSessionConfig;
}
type ProviderEnabledMap = Partial<Record<AgentProvider, ProviderEnabledFlag>>;
type ProviderClientMap = Partial<Record<AgentProvider, AgentClient>>;

export interface CreateAgentOptions {
  workerGovernance?: WorkerGovernance;
  labels?: Record<string, string>;
  initialPrompt?: string;
  env?: Record<string, string>;
  persistSession?: boolean;
  initialTitle?: string | null;
  // undefined is an explicit decision: the agent never appears in the sidebar.
  workspaceId: string | undefined;
  owner?: AgentOwner;
  createdByAgentId?: string | null;
}

/** How long an approval waits on a supervising thread before the owner sees it too (#659). */
export const PERMISSION_OWNER_ESCALATION_MS = 3 * 60_000;

/** The context this daemon records on a permission request (#659), carried across refreshes. */
const PERMISSION_CONTEXT_KEYS = ["askedAt", "askedSeq", "askedEpoch", "ownerEscalated"] as const;

function pickPermissionContext(
  recorded: Record<string, unknown>,
  current: AgentPermissionRequest["metadata"],
): NonNullable<AgentPermissionRequest["metadata"]> {
  const context: Record<string, unknown> = { ...current };
  for (const key of PERMISSION_CONTEXT_KEYS) {
    if (recorded[key] !== undefined) context[key] = recorded[key];
  }
  return context as NonNullable<AgentPermissionRequest["metadata"]>;
}

export interface AgentManagerOptions {
  /** Overrides PERMISSION_OWNER_ESCALATION_MS; for tests. */
  permissionOwnerEscalationMs?: number;
  getSharedProviderConfig?: () => MutableDaemonConfig;
  installationSettingsReader?: InstallationSettingsReader;
  assertWorkspaceArchiveAllowed?: (workspaceId: string) => Promise<void>;
  /** Archive admission for one thread; falls back to the workspace check when absent. */
  assertThreadArchiveAllowed?: (input: {
    workspaceId: string;
    agentId: string;
    running: boolean;
  }) => Promise<void>;
  pluginLifecycle?: PluginLifecycle;
  /** An internal workspace makes every agent created inside it internal. */
  clients?: ProviderClientMap;
  providerDefinitions?: ProviderEnabledMap;
  idFactory?: () => string;
  now?: () => number;
  registry?: AgentStorage;
  onAgentAttention?: AgentAttentionCallback;
  onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  timelineStore?: InMemoryAgentTimelineStore;
  durableTimelineStore?: AgentTimelineStore;
  terminalManager?: TerminalManager | null;
  mcpBaseUrl?: string;
  mcpAuthToken?: string;
  pluginAgentTools?: PluginAgentToolsRuntime;
  paseoToolsEnabled?: boolean;
  paseoToolCatalogFactory?: PaseoToolCatalogFactory;
  resolvePaseoToolPolicy?: (provider: AgentProvider) => ProviderPaseoToolsPolicy | undefined;
  appendSystemPrompt?: string;
  /** The owner's effective IANA time zone; launches name it in the prompt. */
  ownerTimeZone?: string | null;
  agentStreamCoalesceWindowMs?: number;
  rescueTimeouts?: AgentManagerRescueTimeouts;
  beforeSteerUnavailableFallback?: (input: {
    agentId: string;
    expectedTurnId: string;
  }) => Promise<void>;
  /**
   * A pending wait while the installation coordinator refreshes this provider's Codex sign-in,
   * or undefined. The daemon ends every hold within its lease bound.
   */
  holdProviderStart?: (provider: AgentProvider) => Promise<void> | undefined;
  logger: Logger;
}

export type ActiveTurnSteerDispatchResult =
  | { status: "inactive" | "steered" }
  // Only with fallback "defer": the turn is running and could not take the message.
  | { status: "busy" }
  | { status: "replaced"; iterator: AsyncGenerator<AgentStreamEvent> };

function stripSteerOptions(options?: AgentSteerOptions): AgentRunOptions | undefined {
  if (!options) return undefined;
  const { clearPendingPermissions: _, ...runOptions } = options;
  return runOptions;
}

export interface WaitForAgentOptions {
  signal?: AbortSignal;
  waitForActive?: boolean;
}

export interface WaitForAgentResult {
  status: AgentLifecycleStatus;
  permission: AgentPermissionRequest | null;
  lastMessage: string | null;
}

export interface WaitForAgentStartOptions {
  signal?: AbortSignal;
}

export type AttentionState =
  | { requiresAttention: false }
  | {
      requiresAttention: true;
      attentionReason: "finished" | "error" | "permission";
      attentionTimestamp: Date;
    };

/** What an idle-release pass observed; the release is refused if the agent changed since. */
export interface IdleSessionObservation {
  updatedAt: number;
  session: unknown;
}

function matchesIdleObservation(
  agent: { updatedAt: Date; session: unknown },
  expected: IdleSessionObservation,
): boolean {
  return agent.updatedAt.getTime() === expected.updatedAt && agent.session === expected.session;
}

/** A thread held by a quota latch refused a prompt. */
export class QuotaLatchError extends Error {}

/** The recipient refused a prompt at admission because of a quota latch or reserve. */
export function isQuotaAdmissionRefusal(error: unknown): boolean {
  return error instanceof QuotaLatchError || error instanceof QuotaReserveAdmissionError;
}

/**
 * The team a quota latch covers: a worker-profile supervisor and its workers. A thread whose
 * parent is not such a supervisor is its own root. Shared by the stop and the startup release.
 */
function quotaTeamRoot(
  thread: { id: string },
  parentId: string | undefined,
  parentConfig: Pick<AgentSessionConfig, "profileLaunch"> | null | undefined,
): string {
  return parentId && hasManagedWorkers(parentConfig?.profileLaunch) ? parentId : thread.id;
}

/**
 * The quota latch a child inherits from its parent. A parent's latch means its account is
 * limited, so it holds only a child on that same account; see pauseQuotaTeam.
 */
function inheritedQuotaPause(
  parent:
    | { provider: AgentProvider; config?: { quotaPausedAt?: string | null } | null }
    | null
    | undefined,
  provider: AgentProvider,
): string | undefined {
  return parent?.provider === provider ? (parent.config?.quotaPausedAt ?? undefined) : undefined;
}

/** Quota, usage-limit and controller custody each expect the agent's current session to stay. */
function hasQuotaOrControllerHold(config: AgentSessionConfig): boolean {
  const usageLimitHeld = Boolean(config.usageLimitHold && !config.usageLimitHold.releasedAt);
  return Boolean(config.quotaPausedAt || config.controllerExecutionId) || usageLimitHeld;
}

/** An active goal continues by itself inside the provider; a usage-limited one resumes there. */
function hasLiveGoal(session: Pick<AgentSession, "goals">): boolean {
  const state = session.goals?.state;
  if (!state) return false;
  if (state.status !== "ready") return true;
  return state.goal?.status === "active" || state.goal?.status === "usageLimited";
}

function resolveInitialAttention(input: AttentionState | undefined): AttentionState {
  if (input == null || !input.requiresAttention) {
    return { requiresAttention: false };
  }
  return {
    requiresAttention: true,
    attentionReason: input.attentionReason,
    attentionTimestamp: new Date(input.attentionTimestamp),
  };
}

interface StreamEventFlags {
  shouldDispatchEvent: boolean;
  shouldNotifyWaiters: boolean;
}

type ActiveTurnTerminalDisposition = "closed_current" | "stale" | "untracked";

interface HandleStreamEventOptions {
  fromHistory?: boolean;
}

interface RegistrationMetadata {
  title: string | null;
  authority: Pick<ManagedAgentBase, "workerGovernance" | "createdByAgentId">;
}

interface ManagedAgentBase {
  journal?: import("@getpaseo/protocol/agent-journal").AgentJournalEntry[];
  questions?: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
  tasks?: import("./agent-sdk-types.js").AgentTaskItem[];
  /** Runtime data, never persisted. Advance updatedAt when changing live rows so late full
   * responses cannot replace a newer report. */
  backgroundWork?: import("./agent-sdk-types.js").AgentBackgroundWorkItem[];
  queueGoalHold?: import("../message-queue/goal-hold.js").QueueGoalHold;
  goalSubmissions?: import("./agent-storage.js").GoalSubmission[];
  profileSwitches?: import("./profile-switch/history.js").ProfileSwitchRecord[];
  goalState?: import("@getpaseo/protocol/agent-goals").AgentGoalState;
  blockedGoalReviewNeeded?: boolean;
  id: string;
  provider: AgentProvider;
  cwd: string;
  /**
   * Workspace this agent belongs to, stamped at creation. Independent of cwd:
   * cwd answers "where does it run", workspaceId answers "which workspace owns it".
   * Null/undefined for legacy agents created before ownership stamping.
   */
  workspaceId?: string;
  owner?: AgentOwner;
  createdByAgentId?: string | null;
  /** Daemon-authored team authority, restored from the internal thread record. */
  workerGovernance?: WorkerGovernance;
  /** The creator holds a live finish subscription for this thread (#659); refreshed on emit. */
  permissionWatchedByCreator?: boolean;
  capabilities: AgentCapabilityFlags;
  config: AgentSessionConfig;
  /** Explicit launch overrides, before per-opening hooks and daemon-owned variables. */
  launchEnv?: Record<string, string>;
  runtimeInfo?: AgentRuntimeInfo;
  createdAt: Date;
  updatedAt: Date;
  availableModes: AgentMode[];
  features?: AgentFeature[];
  currentModeId: string | null;
  pendingPermissions: Map<string, AgentPermissionRequest>;
  bufferedPermissionResolutions: Map<
    string,
    Extract<AgentStreamEvent, { type: "permission_resolved" }>
  >;
  inFlightPermissionResponses: Set<string>;
  pendingReplacement: boolean;
  persistence: AgentPersistenceHandle | null;
  historyPrimed: boolean;
  lastUserMessageAt: Date | null;
  activeTurnId: string | null;
  activeTurnStartedAt: Date | null;
  lastUsage?: AgentUsage;
  lastError?: string;
  attention: AttentionState;
  foregroundTurnWaiters: Set<ForegroundTurnWaiter>;
  finalizedForegroundTurnIds: Set<string>;
  unsubscribeSession: (() => void) | null;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   */
  internal?: boolean;
  /**
   * User-defined labels for categorizing agents (e.g., { surface: "workspace" }).
   */
  labels: Record<string, string>;
}

type ManagedAgentWithSession = ManagedAgentBase & {
  session: AgentSession;
};

type ManagedAgentInitializing = ManagedAgentWithSession & {
  lifecycle: "initializing";
  activeForegroundTurnId: null;
};

type ManagedAgentIdle = ManagedAgentWithSession & {
  lifecycle: "idle";
  activeForegroundTurnId: null;
};

type ManagedAgentRunning = ManagedAgentWithSession & {
  lifecycle: "running";
  activeForegroundTurnId: string | null;
};

type ManagedAgentError = ManagedAgentWithSession & {
  lifecycle: "error";
  activeForegroundTurnId: null;
  lastError: string;
};

type ManagedAgentClosed = ManagedAgentBase & {
  lifecycle: "closed";
  session: null;
  activeForegroundTurnId: null;
};

export type ManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError
  | ManagedAgentClosed;

export interface AgentMetricsSnapshot {
  total: number;
  subscriptionCount: number;
  byLifecycle: Record<string, number>;
  withActiveForegroundTurn: number;
  timelineStats: {
    totalItems: number;
    maxItemsPerAgent: number;
  };
}

type ActiveManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError;

type LiveManagedAgent = ActiveManagedAgent;
type AgentLabelPatch = Record<string, string | null>;

function attachManagedTurnIdentity(
  agent: ActiveManagedAgent,
  event: AgentStreamEvent,
  fromHistory: boolean,
): { event: AgentStreamEvent; turnId: string | undefined } {
  const existingTurnId = getAgentStreamEventTurnId(event);
  if (fromHistory || existingTurnId !== undefined) {
    return { event, turnId: existingTurnId };
  }
  switch (event.type) {
    case "turn_started": {
      const turnId =
        agent.activeForegroundTurnId ?? agent.activeTurnId ?? `autonomous-${randomUUID()}`;
      return { event: { ...event, turnId }, turnId };
    }
    case "turn_completed":
    case "turn_failed":
    case "turn_canceled": {
      const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId ?? undefined;
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    case "timeline": {
      // Live provider items belong to the foreground turn that owns their dispatch.
      // Provider history deliberately keeps absent IDs because it has no daemon turn identity.
      const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId ?? undefined;
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    default:
      return { event, turnId: undefined };
  }
}

function limitAgentStreamEventContent(event: AgentStreamEvent): AgentStreamEvent {
  return event.type === "timeline"
    ? { ...event, item: limitAgentTimelineItemContent(event.item) }
    : event;
}

interface WriteLabelsResult {
  record: StoredAgentRecord | null;
  live: boolean;
}

interface AgentMetadataPatch {
  title?: string;
  labels?: AgentLabelPatch;
}

const SYSTEM_ERROR_PREFIX = "[System Error]";

function normalizePersistenceForConfig(
  handle: AgentPersistenceHandle | null,
  config: AgentSessionConfig,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const { mcpServers: _launchMcpServers, ...metadata } = handle.metadata ?? {};
  return {
    ...handle,
    metadata: {
      ...metadata,
      cwd: config.cwd,
      ...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
    },
  };
}

interface SubscriptionRecord {
  callback: AgentSubscriber;
  agentId: string | null;
  includeInternal: boolean;
}

interface SteerEventBarrier {
  events: AgentStreamEvent[];
}

const BUSY_STATUSES: Set<AgentLifecycleStatus> = new Set(["initializing", "running"]);
const AgentIdSchema = z.guid();

function isAgentBusy(status: AgentLifecycleStatus): boolean {
  return BUSY_STATUSES.has(status);
}

function isTurnTerminalEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "turn_completed" ||
    event.type === "turn_failed" ||
    event.type === "turn_canceled"
  );
}

function abortMessage(reason: unknown, fallbackMessage: string): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message;
  return fallbackMessage;
}

function createAbortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  const message = abortMessage(signal?.reason, fallbackMessage);
  return Object.assign(new Error(message), { name: "AbortError" });
}

function validateAgentId(agentId: string, source: string): string {
  const result = AgentIdSchema.safeParse(agentId);
  if (!result.success) {
    throw new Error(`${source}: agentId must be a UUID`);
  }
  return result.data;
}

function applyLabelPatch(
  labels: Record<string, string>,
  patch: AgentLabelPatch,
): Record<string, string> {
  const nextLabels = { ...labels };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete nextLabels[key];
    } else {
      nextLabels[key] = value;
    }
  }
  return nextLabels;
}

function buildExplicitTimelineSeedForRegister(
  now: Date,
  options:
    | {
        timeline?: AgentTimelineItem[];
        timelineRows?: AgentTimelineRow[];
        timelineNextSeq?: number;
        createdAt?: Date;
        updatedAt?: Date;
      }
    | undefined,
): SeedAgentTimelineOptions | null {
  const hasTimeline = Boolean(options?.timeline?.length);
  const hasTimelineRows = Boolean(options?.timelineRows?.length);
  const hasTimelineNextSeq = options?.timelineNextSeq !== undefined;
  if (!hasTimeline && !hasTimelineRows && !hasTimelineNextSeq) {
    return null;
  }
  return {
    items: options?.timeline,
    rows: options?.timelineRows,
    nextSeq: options?.timelineNextSeq,
    timestamp: (options?.updatedAt ?? options?.createdAt ?? now).toISOString(),
  };
}

function buildImportedTimelineRows(entries: readonly ImportedTimelineEntry[]): AgentTimelineRow[] {
  const rows: AgentTimelineRow[] = [];
  for (const entry of entries) {
    for (const item of projectAgentMessages(entry.item)) {
      rows.push({
        seq: rows.length + 1,
        timestamp: entry.timestamp ?? new Date().toISOString(),
        item: limitAgentTimelineItemContent(item),
      });
    }
  }
  return rows;
}

function resolveImportedAgentTitle(
  config: AgentSessionConfig,
  timelineRows: readonly AgentTimelineRow[],
): string | null {
  const initialPrompt = getFirstUserMessageTextFromRows(timelineRows);
  if (!initialPrompt) {
    return null;
  }
  const { explicitTitle, provisionalTitle } = resolveCreateAgentTitles({
    configTitle: config.title,
    initialPrompt,
  });
  return explicitTitle ?? provisionalTitle ?? null;
}

function getFirstUserMessageTextFromRows(rows: readonly AgentTimelineRow[]): string | null {
  for (const row of rows) {
    const item = row.item;
    if (item.type !== "user_message") {
      continue;
    }
    const text = item.text.trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function shouldDetachFromArchivedParent(
  parent: Pick<StoredAgentRecord, "workspaceId">,
  child: StoredAgentRecord,
): boolean {
  const isCrossWorkspace =
    parent.workspaceId !== undefined &&
    child.workspaceId !== undefined &&
    parent.workspaceId !== child.workspaceId;
  return isCrossWorkspace || hasOpenAgentTab(child.labels);
}

function detachedAgentLabelPatch(labels: Record<string, string>): AgentLabelPatch {
  const patch: AgentLabelPatch = { [PARENT_AGENT_ID_LABEL]: null };
  for (const label of Object.keys(labels)) {
    if (isOpenAgentTabLabel(label)) {
      patch[label] = null;
    }
  }
  return patch;
}

/**
 * How long an archived internal agent stays readable by id. Storage plays this
 * role for public agents; internal agents never reach it, and a one-shot helper
 * can finish and auto-archive before its creator's `waitForFinish` arrives.
 */
const RETIRED_INTERNAL_AGENT_TTL_MS = 10 * 60 * 1000;
const RETIRED_INTERNAL_AGENT_LIMIT = 500;

export interface RetiredInternalAgent {
  record: ArchivedStoredAgentRecord;
  lastMessage: string | null;
}

export class AgentManager {
  private creatorWatchProbe?: (creatorAgentId: string, childAgentId: string) => boolean;
  private readonly permissionOwnerEscalationMs: number;
  private readonly escalationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingWorkerCreations = new Map<string, number>();
  private readonly pendingReserveWrites = new Map<string, number>();
  private readonly failedReserveWrites = new Set<string>();
  // Deliberately not persisted: a saved ready state is not evidence of current capacity.
  private readonly reserveObservations = new Map<
    string,
    { observedAtMs: number; maxAgeMs: number }
  >();
  private readonly manualQuotaOverrideAgents = new Set<string>();
  private accountQuotaGate: AccountQuotaGate | null = null;
  private readonly now: () => number;
  private quotaReserveObservationReader:
    | ((
        provider: AgentProvider,
      ) => Promise<Omit<QuotaReserveEvaluationInput, "policy" | "recovering">>)
    | null = null;

  setQuotaReserveObservationReader(
    reader: NonNullable<AgentManager["quotaReserveObservationReader"]>,
  ): void {
    this.quotaReserveObservationReader = reader;
  }

  private autoResumeEnabledLookup: ((provider: AgentProvider) => boolean) | null = null;

  setAccountQuotaGate(
    gate: AccountQuotaGate,
    autoResumeEnabled?: (provider: AgentProvider) => boolean,
  ): void {
    this.accountQuotaGate = gate;
    this.autoResumeEnabledLookup = autoResumeEnabled ?? null;
  }

  resolveProviderType(provider: AgentProvider): string {
    return this.resolveProviderFamily(provider) ?? provider;
  }

  wakeMessageQueue(agentId: string): void {
    this.messageQueueControl?.wake(agentId);
  }

  async hasPendingQueuedMessages(agentId: string): Promise<boolean> {
    return (await this.messageQueueControl?.hasPendingItems?.(agentId)) ?? false;
  }

  private usageLimitObserver:
    | ((
        provider: AgentProvider,
        stop: Extract<AgentStreamEvent, { type: "turn_failed" }>,
        model?: string,
      ) => void)
    | null = null;

  /** Receives each live usage-limit stop, including internal and structured-generation runs. */
  setUsageLimitObserver(observer: NonNullable<AgentManager["usageLimitObserver"]>): void {
    this.usageLimitObserver = observer;
  }

  private async readQuotaReserveObservation(provider: AgentProvider) {
    if (!this.quotaReserveObservationReader)
      throw new QuotaReserveAdmissionError("usage_unavailable");
    try {
      return await this.quotaReserveObservationReader(provider);
    } catch (error) {
      this.logger.warn({ err: error, provider }, "Quota reserve admission observation failed");
      throw new QuotaReserveAdmissionError("usage_unavailable");
    }
  }

  async checkQuotaReserveLaunch(config: AgentSessionConfig): Promise<void> {
    this.assertAcceptingAgentRegistrations();
    if (config.quotaReserve?.policy.kind !== "protected") return;
    const observation = await this.readQuotaReserveObservation(config.provider);
    const result = evaluateQuotaReserve({
      ...observation,
      policy: config.quotaReserve.policy,
      recovering: true,
    });
    if (result.kind === "ready") return;
    if (result.kind === "redline" || result.kind === "cruise")
      throw new QuotaReserveAdmissionError(result.kind);
    throw new QuotaReserveAdmissionError("usage_unavailable");
  }

  async prepareQuotaReserveAdmission(agentId: string): Promise<void> {
    this.assertAcceptingAgentRegistrations();
    const agent = this.requireAgent(agentId);
    if (agent.config.quotaReserve?.policy.kind === "protected") {
      const observation = await this.readQuotaReserveObservation(agent.provider);
      this.assertAcceptingAgentRegistrations();
      await this.updateQuotaReserveState(agentId, { trigger: "observation", observation });
    }
    this.assertQuotaNotPaused(agentId);
  }

  async resumeQuotaReserve(agentId: string, expectedRevision: number) {
    this.assertAcceptingAgentRegistrations();
    await this.requireRegistry().get(agentId);
    const record = this.validateQuotaReserveResume(agentId);
    const config = record.config?.quotaReserve;
    if (!config)
      throw new QuotaReserveControlError("no_policy", "This task has no reserve policy.");
    const observation =
      config.policy.kind === "protected"
        ? await this.readQuotaReserveObservation(record.provider)
        : {
            windows: [],
            requiredWindowIds: [],
            observedAtMs: null,
            nowMs: this.now(),
            maxAgeMs: 0,
          };
    const resumed = await this.updateQuotaReserveState(agentId, {
      trigger: "resume",
      expectedRevision,
      observation,
    });
    if (!resumed)
      throw new QuotaReserveControlError("archived", "This task can no longer be resumed.");
    return resumed;
  }

  private validateQuotaReserveResume(agentId: string): StoredAgentRecord {
    this.assertAcceptingAgentRegistrations();
    const record = this.requireRegistry().getLoadedRecord(agentId);
    if (!record) throw new QuotaReserveControlError("missing", "Task not found.");
    if (record.archivedAt)
      throw new QuotaReserveControlError("archived", "Archived tasks cannot resume.");
    if (record.config?.quotaPausedAt)
      throw new QuotaReserveControlError(
        "exhausted",
        "Quota exhausted. Start a reviewed successor task.",
      );
    const parentId = record.labels[PARENT_AGENT_ID_LABEL];
    if (parentId) this.assertQuotaNotPaused(parentId);
    const active = this.listAgents().some(
      (agent) =>
        (agent.id === agentId || agent.labels[PARENT_AGENT_ID_LABEL] === agentId) &&
        this.hasInFlightRun(agent.id),
    );
    if (active)
      throw new QuotaReserveControlError(
        "active",
        "Wait for the task and its workers to stop before resuming.",
      );
    return record;
  }

  async updateQuotaReserveState(
    agentId: string,
    input: Omit<QuotaReserveTransitionInput, "config">,
  ) {
    this.requireRegistry();
    this.pendingReserveWrites.set(agentId, (this.pendingReserveWrites.get(agentId) ?? 0) + 1);
    try {
      return await this.runForegroundMutation(agentId, async () => {
        let next;
        try {
          next = await this.persistQuotaReserveTransition(agentId, input);
        } catch (error) {
          if (
            !(error instanceof QuotaReserveControlError) &&
            !(error instanceof QuotaReserveAdmissionError)
          ) {
            this.failedReserveWrites.add(agentId);
          }
          throw error;
        }
        if (!next) return null;
        const agent = this.agents.get(agentId);
        if (agent) agent.config.quotaReserve = next;
        this.failedReserveWrites.delete(agentId);
        this.reserveObservations.delete(agentId);
        if (next.state.kind === "ready" && input.observation.observedAtMs !== null) {
          this.reserveObservations.set(agentId, {
            observedAtMs: input.observation.observedAtMs,
            maxAgeMs: input.observation.maxAgeMs,
          });
        }
        if (agent) this.emitState(agent, { persist: false });
        if (next.state.kind === "stopped") {
          await this.interruptReserveTeam(agentId);
        }
        return next;
      });
    } finally {
      const remaining = (this.pendingReserveWrites.get(agentId) ?? 1) - 1;
      if (remaining === 0) this.pendingReserveWrites.delete(agentId);
      else this.pendingReserveWrites.set(agentId, remaining);
    }
  }

  private async persistQuotaReserveTransition(
    agentId: string,
    input: Omit<QuotaReserveTransitionInput, "config">,
  ) {
    const registry = this.requireRegistry();
    if (input.trigger === "resume") {
      return registry.updateQuotaReserve(agentId, (config) => {
        this.validateQuotaReserveResume(agentId);
        const observation = { ...input.observation, nowMs: this.now() };
        const next = advanceQuotaReserve({ ...input, config, observation, requireRecovery: true });
        if (next.state.kind !== "ready") {
          const result = evaluateQuotaReserve({
            ...observation,
            policy: config.policy,
            recovering: true,
          });
          const reason =
            result.kind === "redline" || result.kind === "cruise"
              ? result.kind
              : "usage_unavailable";
          throw new QuotaReserveAdmissionError(reason);
        }
        return next;
      });
    }
    const agent = this.agents.get(agentId);
    const advance = (config: NonNullable<AgentSessionConfig["quotaReserve"]>) =>
      advanceQuotaReserve({
        ...input,
        config,
        requireRecovery: !this.hasFreshReserveObservation(agentId),
      });
    if (!agent) return registry.updateQuotaReserve(agentId, advance);
    this.restoreLatestQuotaReserve(agentId, agent.config);
    const previous = agent.config.quotaReserve;
    if (!previous) throw new Error("This task has no quota reserve policy.");
    agent.config.quotaReserve = advance(previous);
    try {
      await this.persistSnapshot(agent);
      return agent.config.quotaReserve;
    } catch (error) {
      agent.config.quotaReserve = previous;
      throw error;
    }
  }

  private restoreLatestQuotaReserve(agentId: string, config: AgentSessionConfig): void {
    const saved = this.registry?.getLoadedRecord(agentId)?.config?.quotaReserve;
    if (saved && saved.state.revision >= (config.quotaReserve?.state.revision ?? -1)) {
      config.quotaReserve = saved;
    }
  }

  async listQuotaReserveTargets(): Promise<Array<{ id: string; provider: AgentProvider }>> {
    const records = await this.requireRegistry().list();
    const byId = new Map(records.map((record) => [record.id, record]));
    const targets = new Map<string, { id: string; provider: AgentProvider }>();
    for (const agent of [...records, ...this.listAgents()]) {
      if (byId.get(agent.id)?.archivedAt) continue;
      if (agent.config?.quotaReserve?.policy.kind !== "protected" || agent.config.quotaPausedAt) {
        targets.delete(agent.id);
        continue;
      }
      targets.set(agent.id, { id: agent.id, provider: agent.provider });
    }
    return [...targets.values()];
  }

  private async interruptReserveTeam(rootId: string): Promise<void> {
    const team = this.listAgents().filter((agent) => {
      const belongsToTeam = agent.id === rootId || agent.labels[PARENT_AGENT_ID_LABEL] === rootId;
      const hasActiveRun = agent.lifecycle === "running" || this.runs.hasRun(agent.id);
      return belongsToTeam && hasActiveRun;
    });
    const results = await Promise.allSettled(
      team.map(async (agent) => {
        // The root already owns its foreground mutation slot. Queue workers
        // independently so every interruption is attempted even if one fails.
        const result = await (agent.id === rootId
          ? this.cancelAgentRunNow(agent.id)
          : this.cancelAgentRun(agent.id));
        if (result.status === "refused") {
          throw new Error(`Quota reserve interruption was refused for task ${agent.id}.`);
        }
      }),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Quota reserve stop is saved, but some tasks could not be interrupted.",
      );
    }
  }

  async recoverQuotaAfterReset(providerId: string, resetAt: string): Promise<void> {
    const registry = this.requireRegistry();
    for (const record of await registry.list()) {
      if (
        record.provider !== providerId ||
        record.archivedAt ||
        !record.config?.quotaPausedAt ||
        record.config.quotaPausedAt > resetAt
      )
        continue;
      await this.clearQuotaPause(record.id, resetAt);
    }
    // A spent reset credit ends the wait for every thread held on this account.
    for (const record of await registry.list()) {
      if (record.provider !== providerId || record.archivedAt) continue;
      await this.updateUsageLimitHold(record.id, (hold) =>
        hold && !hold.releasedAt && hold.stoppedAt <= resetAt
          ? { ...hold, resetsAt: resetAt }
          : undefined,
      );
    }
    this.accountQuotaGate?.clearLiveStop(providerId);
    void this.accountQuotaGate?.recheckWaitingAgents(providerId);
  }

  private async clearQuotaPause(agentId: string, resetAt: string): Promise<void> {
    const registry = this.requireRegistry();
    await this.runForegroundMutation(agentId, async () => {
      const current = await registry.get(agentId);
      const agent = this.agents.get(agentId);
      const pausedAt = agent?.config.quotaPausedAt ?? current?.config?.quotaPausedAt;
      if (!current || current.archivedAt || !pausedAt || pausedAt > resetAt) return;
      const config = { ...current.config, quotaResetAt: resetAt };
      delete config.quotaPausedAt;
      await registry.upsert({ ...current, config, lastError: null });
      if (agent && agent.config.quotaPausedAt === pausedAt) {
        delete agent.config.quotaPausedAt;
        agent.config.quotaResetAt = resetAt;
        agent.lastError = undefined;
        this.emitState(agent, { persist: false });
      }
    });
  }

  /** Records a provider-reported usage stop so the thread can continue after the reset. */
  private holdForUsageLimit(
    agent: ManagedAgent,
    report: Pick<UsageLimitReport, "resetsAt" | "window"> | undefined,
  ): void {
    const previous = agent.config.usageLimitHold;
    agent.config.usageLimitHold = {
      stoppedAt: new Date(this.now()).toISOString(),
      ...(report?.resetsAt ? { resetsAt: report.resetsAt } : {}),
      ...(report?.window ? { window: report.window } : {}),
      // A stop right after an automatic continuation counts against the retry limit.
      attempts: previous?.releasedAt ? previous.attempts : 0,
      ...(previous?.optOut ? { optOut: true } : {}),
    };
    this.emitState(agent);
  }

  /** An owner message or other non-agent prompt takes over from the automatic continuation. */
  private takeOverUsageLimitHold(agent: ManagedAgent, options: AgentRunOptions | undefined): void {
    const hold = agent.config.usageLimitHold;
    if (
      !hold ||
      hold.releasedAt ||
      options?.origin === "agent" ||
      (options?.queuedMessage && !options.queuedMessage.sendNow)
    )
      return;
    agent.config.usageLimitHold = { ...hold, releasedAt: new Date(this.now()).toISOString() };
    this.emitState(agent);
  }

  /**
   * Applies a change to a thread's usage-limit hold in memory and storage. The update returns
   * the next hold, null to clear it, or undefined to leave it unchanged.
   */
  async updateUsageLimitHold(
    agentId: string,
    update: (hold: UsageLimitHold | undefined) => UsageLimitHold | null | undefined,
  ): Promise<UsageLimitHold | null> {
    const registry = this.requireRegistry();
    return this.runForegroundMutation(agentId, async () => {
      const record = await registry.get(agentId);
      if (!record || record.archivedAt) return null;
      const agent = this.agents.get(agentId);
      const current = agent ? agent.config.usageLimitHold : record.config?.usageLimitHold;
      const next = update(current);
      if (next === undefined) return current ?? null;
      const config = { ...record.config };
      if (next) config.usageLimitHold = next;
      else delete config.usageLimitHold;
      await registry.upsert({ ...record, config });
      if (agent) {
        if (next) agent.config.usageLimitHold = next;
        else delete agent.config.usageLimitHold;
        this.emitState(agent, { persist: false });
      }
      return next;
    });
  }

  /**
   * Queues one continuation for a thread held at a usage limit and marks the hold released.
   * Returns false without changes when the owner paused the thread's message queue.
   */
  async resumeAfterUsageLimit(
    agentId: string,
    options: { manual: boolean; text: string },
  ): Promise<UsageLimitHold | false | null> {
    const record = await this.requireRegistry().get(agentId);
    const liveAgent = this.agents.get(agentId);
    const hold = liveAgent ? liveAgent.config.usageLimitHold : record?.config?.usageLimitHold;
    if (!record || record.archivedAt || !hold) return null;
    if (hold.releasedAt) return hold;
    const queue = this.messageQueueControl?.queueUsageLimitContinuation;
    if (!queue) throw new Error("This daemon cannot queue a usage-limit continuation.");
    const snapshot = await this.messageQueueControl?.read?.(agentId);
    if (snapshot?.paused) return false;
    await this.prepareUsageLimitRelease(agentId, record, options.manual);
    const releasedAt = new Date(this.now()).toISOString();
    // Stamp releasedAt and recover error lifecycle before waking queued work so queue admission
    // immediately sees the released hold and idle runtime.
    const updatedHold = await this.stampReleasedUsageLimitHold(agentId, releasedAt, options.manual);
    const previousError = this.clearHeldAgentErrorLifecycle(agentId);
    // The stable operation keeps a retried release from queueing twice.
    let outcome: "queued" | "existing" | "paused";
    try {
      outcome = await queue.call(
        this.messageQueueControl,
        agentId,
        `${hold.stoppedAt}-${hold.attempts}`,
        options.text,
      );
    } catch (error) {
      await this.rollbackUsageLimitRelease(agentId, releasedAt, hold.attempts, previousError);
      throw error;
    }
    if (outcome === "paused") {
      await this.rollbackUsageLimitRelease(agentId, releasedAt, hold.attempts, previousError);
      return false;
    }
    return updatedHold;
  }

  private async prepareUsageLimitRelease(
    agentId: string,
    record: StoredAgentRecord,
    manual: boolean,
  ): Promise<void> {
    if (record.config?.quotaPausedAt || this.agents.get(agentId)?.config.quotaPausedAt) {
      await this.releaseQuotaTeam(agentId);
    }
    if (manual) {
      this.manualQuotaOverrideAgents.add(agentId);
      this.accountQuotaGate?.clearLiveStop(record.provider, record.config?.model);
    }
    this.accountQuotaGate?.clearWaitingAgent(agentId);
  }

  private stampReleasedUsageLimitHold(
    agentId: string,
    releasedAt: string,
    manual: boolean,
  ): Promise<UsageLimitHold | null> {
    return this.updateUsageLimitHold(agentId, (current) => {
      if (!current || current.releasedAt) return undefined;
      return {
        ...current,
        attempts: current.attempts + (manual ? 0 : 1),
        releasedAt,
      };
    });
  }

  private clearHeldAgentErrorLifecycle(agentId: string): string | null {
    const liveAgent = this.agents.get(agentId);
    if (
      !liveAgent ||
      liveAgent.lifecycle !== "error" ||
      this.hasInFlightRun(agentId) ||
      liveAgent.activeTurnId !== null
    ) {
      return null;
    }
    const previousError = liveAgent.lastError;
    const target = liveAgent as unknown as ManagedAgentIdle;
    target.lifecycle = "idle";
    delete target.lastError;
    this.emitState(target);
    return previousError;
  }

  private async rollbackUsageLimitRelease(
    agentId: string,
    releasedAt: string,
    priorAttempts: number,
    previousError: string | null,
  ): Promise<void> {
    this.manualQuotaOverrideAgents.delete(agentId);
    await this.updateUsageLimitHold(agentId, (current) => {
      if (!current || current.releasedAt !== releasedAt) return undefined;
      const rolledBack: UsageLimitHold = { ...current, attempts: priorAttempts };
      delete rolledBack.releasedAt;
      return rolledBack;
    });
    if (previousError === null) return;
    const current = this.agents.get(agentId);
    if (current && current.lifecycle === "idle" && !this.hasInFlightRun(agentId)) {
      const target = current as unknown as ManagedAgentError;
      target.lifecycle = "error";
      target.lastError = previousError;
      this.emitState(target);
    }
  }

  /** The owner's Resume now or Don't resume choice for a thread held at a usage limit. */
  async setUsageLimitResume(
    agentId: string,
    action: AgentUsageLimitResumeAction,
  ): Promise<UsageLimitHold | null> {
    if (action === "dont_resume")
      return this.updateUsageLimitHold(agentId, (hold) =>
        hold && !hold.releasedAt ? { ...hold, optOut: true } : undefined,
      );
    const record = await this.requireRegistry().get(agentId);
    const liveAgent = this.agents.get(agentId);
    const hold = liveAgent ? liveAgent.config.usageLimitHold : record?.config?.usageLimitHold;
    if (!hold) return null;
    const result = await this.resumeAfterUsageLimit(agentId, {
      manual: true,
      text: usageLimitContinuationText(hold, { manual: true, now: this.now() }),
    });
    if (result === false)
      throw new Error("This thread's message queue is paused. Resume the queue to continue.");
    return result;
  }

  async readHeldThreadsForProvider(
    provider: AgentProvider,
  ): Promise<Array<{ model?: string; hold: UsageLimitHold }>> {
    const records = (await this.registry?.list()) ?? [];
    const result: Array<{ model?: string; hold: UsageLimitHold }> = [];
    const seen = new Set<string>();
    for (const record of records) {
      if (record.provider !== provider || record.archivedAt) continue;
      seen.add(record.id);
      const live = this.agents.get(record.id);
      const hold = live ? live.config.usageLimitHold : record.config?.usageLimitHold;
      if (!hold || hold.releasedAt) continue;
      result.push({
        model: (live ? live.config.model : record.config?.model) ?? undefined,
        hold,
      });
    }
    for (const live of this.agents.values()) {
      if (live.provider !== provider || seen.has(live.id)) continue;
      const hold = live.config.usageLimitHold;
      if (!hold || hold.releasedAt) continue;
      result.push({ model: live.config.model ?? undefined, hold });
    }
    return result;
  }

  /**
   * Answers whether the account (and Antigravity model bucket when narrowable) has headroom to
   * start new or automatic work, combining live stops, held threads, and cached usage telemetry.
   */
  async isAccountQuotaAllowed(
    provider: AgentProvider,
    model?: string | null,
  ): Promise<AccountQuotaCheck> {
    if (this.accountQuotaGate) {
      return this.accountQuotaGate.check(provider, model);
    }
    const until = await this.usageLimitedUntil(provider);
    return until ? { allowed: false, source: "usage_hold", resetsAt: until } : { allowed: true };
  }

  /**
   * Checks whether an automatic queued message can start on this thread without hitting a known
   * quota wall. Registers held threads with `AccountQuotaGate` so recovery wakes their queue.
   */
  async admitQueuedMessageQuota(agentId: string): Promise<boolean> {
    const meta = await this.resolveQueuedAgentQuotaMeta(agentId);
    if (!meta) return false;
    if (this.manualQuotaOverrideAgents.has(agentId)) return true;

    if (this.isAwaitingAutoResumeHold(meta.provider, meta.hold)) {
      // Auto-resumable threads wait for UsageLimitResumeService to send their continuation first.
      this.accountQuotaGate?.registerWaitingAgent(
        agentId,
        meta.provider,
        meta.model,
        meta.hold?.resetsAt,
      );
      return false;
    }

    const verdict = await this.isAccountQuotaAllowed(meta.provider, meta.model);
    if (!verdict.allowed) {
      this.accountQuotaGate?.registerWaitingAgent(
        agentId,
        meta.provider,
        meta.model,
        verdict.resetsAt,
      );
      return false;
    }
    this.accountQuotaGate?.clearWaitingAgent(agentId);
    await this.recoverQuotaHeldErrorLifecycle(agentId);
    return true;
  }

  private async resolveQueuedAgentQuotaMeta(agentId: string): Promise<{
    provider: AgentProvider;
    model: string | null | undefined;
    hold: UsageLimitHold | undefined;
  } | null> {
    const live = this.agents.get(agentId);
    const stored =
      this.registry?.getLoadedRecord(agentId) ??
      (live ? undefined : await this.registry?.get(agentId));
    if (stored?.archivedAt) return null;
    const provider = live?.provider ?? stored?.provider;
    if (!provider) return null;
    return {
      provider,
      model: live ? live.config.model : stored?.config?.model,
      hold: live ? live.config.usageLimitHold : stored?.config?.usageLimitHold,
    };
  }

  private isAwaitingAutoResumeHold(
    provider: AgentProvider,
    hold: UsageLimitHold | undefined,
  ): boolean {
    if (!hold || hold.releasedAt || hold.optOut || hold.gaveUp) return false;
    return this.autoResumeEnabledLookup ? this.autoResumeEnabledLookup(provider) : true;
  }

  private async recoverQuotaHeldErrorLifecycle(agentId: string): Promise<void> {
    const live = this.agents.get(agentId);
    const hold = live?.config.usageLimitHold;
    if (!live || live.lifecycle !== "error" || !hold) return;
    if (this.hasInFlightRun(agentId) || live.activeTurnId !== null) return;
    if (!hold.releasedAt) {
      await this.stampReleasedUsageLimitHold(agentId, new Date(this.now()).toISOString(), true);
    }
    this.clearHeldAgentErrorLifecycle(agentId);
  }

  /**
   * The latest reset among this account's unreleased usage stops, or null when the account
   * is not known to be limited. A stop without a reset time counts for an hour.
   */
  async usageLimitedUntil(provider: AgentProvider): Promise<string | null> {
    return (await this.usageLimitsByProvider(provider)).get(provider) ?? null;
  }

  /** Read the registry once when a placement decision compares multiple accounts. */
  async usageLimitsByProvider(onlyProvider?: AgentProvider): Promise<ReadonlyMap<string, string>> {
    const now = this.now();
    const limits = new Map<string, string>();
    const records = (await this.registry?.list()) ?? [];
    const seen = new Set<string>();
    for (const record of records) {
      if ((onlyProvider !== undefined && record.provider !== onlyProvider) || record.archivedAt)
        continue;
      seen.add(record.id);
      const live = this.agents.get(record.id);
      const hold = live ? live.config.usageLimitHold : record.config?.usageLimitHold;
      recordProviderHoldEnd(limits, record.provider, hold, now);
    }
    for (const live of this.agents.values()) {
      if ((onlyProvider !== undefined && live.provider !== onlyProvider) || seen.has(live.id))
        continue;
      recordProviderHoldEnd(limits, live.provider, live.config.usageLimitHold, now);
    }
    return limits;
  }

  /**
   * Refuses a thread held by a quota latch. Unknown threads pass; the full admission check
   * reports them. Agent message delivery calls this at enqueue so a sender learns of the pause
   * from its receipt instead of after the queued dispatch fails.
   */
  assertNoQuotaLatch(agentId: string): void {
    const agent = this.agents.get(agentId) ?? this.registry?.getLoadedRecord(agentId);
    if (!agent) return;
    const parentId = agent.labels[PARENT_AGENT_ID_LABEL];
    const parent = parentId
      ? (this.agents.get(parentId) ?? this.registry?.getLoadedRecord(parentId))
      : undefined;
    // A parent's pause says its account is limited. It holds a child only on that same account
    // (a child resumed or created around the latch); a child on another account has its own quota.
    const parentPaused = parent?.config?.quotaPausedAt && parent.provider === agent.provider;
    if (agent.config?.quotaPausedAt || parentPaused) {
      throw new QuotaLatchError(
        "Quota exhausted. This task is paused until the usage limit resets, then continues automatically unless resume is off. To continue sooner, select a preset and start a successor task.",
      );
    }
  }

  assertQuotaNotPaused(agentId: string): void {
    const agent = this.agents.get(agentId) ?? this.registry?.getLoadedRecord(agentId);
    if (!agent) throw new Error(`Agent ${agentId} not found.`);
    const parentId = agent.labels[PARENT_AGENT_ID_LABEL];
    const parent = parentId
      ? (this.agents.get(parentId) ?? this.registry?.getLoadedRecord(parentId))
      : undefined;
    const scopes = parentId ? [agentId, parentId] : [agentId];
    if (
      scopes.some((id) => this.pendingReserveWrites.has(id) || this.failedReserveWrites.has(id))
    ) {
      throw new QuotaReserveAdmissionError("usage_unavailable");
    }
    this.assertNoQuotaLatch(agentId);
    assertQuotaReserveAdmission(agent.config?.quotaReserve);
    assertQuotaReserveAdmission(parent?.config?.quotaReserve);
    this.assertFreshReserveObservation(agent);
    this.assertFreshReserveObservation(parent);
  }

  private assertFreshReserveObservation(
    scope: ManagedAgent | StoredAgentRecord | null | undefined,
  ): void {
    if (scope?.config?.quotaReserve?.policy.kind !== "protected") return;
    if (!this.hasFreshReserveObservation(scope.id)) {
      throw new QuotaReserveAdmissionError("usage_unavailable");
    }
  }

  private hasFreshReserveObservation(agentId: string): boolean {
    const observation = this.reserveObservations.get(agentId);
    const age = observation ? this.now() - observation.observedAtMs : Number.NaN;
    return Number.isFinite(age) && age >= 0 && age <= (observation?.maxAgeMs ?? -1);
  }

  /**
   * The team latch covers only the exhausted account, so a supervisor with quota keeps running.
   * It must not start a new worker into that account's wall instead.
   */
  private async assertWorkerAccountAvailable(
    parent: ManagedAgent | StoredAgentRecord | null | undefined,
    provider: AgentProvider,
  ): Promise<void> {
    if (!hasManagedWorkers(parent?.config?.profileLaunch) || !this.registry) return;
    const limitedUntil = await this.usageLimitedUntil(provider);
    if (limitedUntil)
      throw new WorkerLaunchRefusal(
        `Quota exhausted on this account until ${limitedUntil}. Start the worker on another account.`,
        "quota-exhausted",
      );
  }

  private async quotaRootId(failed: ManagedAgent): Promise<string> {
    const parentId = failed.labels[PARENT_AGENT_ID_LABEL];
    if (!parentId) return failed.id;
    const config =
      this.agents.get(parentId)?.config ?? (await this.registry?.get(parentId))?.config;
    return quotaTeamRoot(failed, parentId, config);
  }

  /**
   * Latches the members of a worker team that share the exhausted account when one member stops
   * at a usage limit. Teammates on other accounts, the supervisor included, keep running: their
   * quota is not spent. A supervisor still cannot start work into the same wall, because
   * createAgent refuses a new worker on an account usageLimitedUntil reports as limited.
   * A thread without teammates only records its hold.
   */
  private async pauseQuotaTeam(failed: ManagedAgent): Promise<void> {
    const pausedAt = new Date().toISOString();
    const rootId = await this.quotaRootId(failed);
    const isTeammate = (labels: Record<string, string>, id: string, provider: AgentProvider) =>
      (id === rootId || labels[PARENT_AGENT_ID_LABEL] === rootId) && provider === failed.provider;
    // Only worker-profile teams latch: a worker's supervisor, or a supervisor itself.
    if (rootId === failed.id && !hasManagedWorkers(failed.config.profileLaunch)) return;
    const records = (await this.registry?.list()) ?? [];
    const loadedTeam = this.listAgents().filter((agent) =>
      isTeammate(agent.labels, agent.id, agent.provider),
    );
    const storedTeam = records.filter((record) =>
      isTeammate(record.labels, record.id, record.provider),
    );
    failed.config.quotaPausedAt = pausedAt;
    const team = loadedTeam;
    // Latch the entire team before persistence or cancellation can wake a parent.
    for (const agent of team) {
      agent.config.quotaPausedAt = pausedAt;
      agent.lastError =
        "Quota exhausted. Team paused; choose another preset to continue in a new task.";
      this.emitState(agent);
    }
    // Idle children may have been unloaded. Persist their latch too so restart
    // or a finish notification cannot revive part of a paused team.
    const loadedIds = new Set(team.map((agent) => agent.id));
    for (const record of storedTeam) {
      if (loadedIds.has(record.id)) continue;
      await this.registry?.upsert({
        ...record,
        config: { ...record.config, quotaPausedAt: pausedAt },
        lastError: "Quota exhausted. Team paused; choose another preset to continue in a new task.",
      });
    }
    for (const agent of team) {
      await this.registry?.applySnapshot(agent, { internal: agent.internal });
      if (agent.id !== failed.id && (isAgentBusy(agent.lifecycle) || this.runs.hasRun(agent.id))) {
        // Interrupted mid-work, so it continues with the rest of the team after the reset.
        this.holdForUsageLimit(agent, failed.config.usageLimitHold);
        void this.cancelAgentRun(agent.id).catch((error) => {
          this.logger.error(
            { err: error, agentId: agent.id },
            "Unable to interrupt quota-paused worker",
          );
          agent.lastError =
            "Quota exhausted. Worker stop failed; inspect and stop this worker before handing off.";
          this.emitState(agent);
        });
      }
    }
  }
  /**
   * Clears the team latch around one thread, for a resume after its usage limit reset. Only
   * teammates on the thread's own account clear: another account's latch waits for its own reset.
   */
  async releaseQuotaTeam(agentId: string): Promise<void> {
    const registry = this.requireRegistry();
    const records = await registry.list();
    const subject = this.agents.get(agentId) ?? records.find((record) => record.id === agentId);
    if (!subject) return;
    const parentId = subject.labels[PARENT_AGENT_ID_LABEL];
    const parent = parentId
      ? (this.agents.get(parentId) ?? records.find((record) => record.id === parentId))
      : undefined;
    const rootId = parent && hasManagedWorkers(parent.config?.profileLaunch) ? parent.id : agentId;
    const resetAt = new Date(this.now()).toISOString();
    for (const record of records) {
      if (record.id !== rootId && record.labels[PARENT_AGENT_ID_LABEL] !== rootId) continue;
      if (record.provider !== subject.provider) continue;
      await this.clearQuotaPause(record.id, resetAt);
    }
  }

  /**
   * Clears quota latches the account-scoped rule would not have set. Before latches were scoped,
   * one stop also latched teammates on other accounts, and nothing would ever release them. A
   * latch stays while a teammate on its own account holds an unreleased usage-limit hold, with
   * or without a reset time; that hold's release or reset path clears it. A hold set to Don't
   * resume is never released automatically, so once its known reset time passes it no longer
   * keeps teammates latched. Runs once at daemon start.
   */
  async releaseStaleQuotaPauses(): Promise<number> {
    const registry = this.requireRegistry();
    const now = this.now();
    const resetAt = new Date(now).toISOString();
    const records = (await registry.list()).filter((record) => !record.archivedAt);
    const byId = new Map(records.map((record) => [record.id, record]));
    // Same team root as quotaRootId: a worker-profile supervisor and its workers.
    const rootOf = (record: StoredAgentRecord) => {
      const parentId = record.labels[PARENT_AGENT_ID_LABEL];
      return quotaTeamRoot(record, parentId, parentId ? byId.get(parentId)?.config : undefined);
    };
    const heldAccounts = new Set<string>();
    for (const record of records) {
      const live = this.agents.get(record.id);
      const hold = live ? live.config.usageLimitHold : record.config?.usageLimitHold;
      if (!hold || hold.releasedAt) continue;
      if (hold.optOut && hold.resetsAt && Date.parse(hold.resetsAt) <= now) continue;
      heldAccounts.add(JSON.stringify([rootOf(record), record.provider]));
    }
    let released = 0;
    for (const record of records) {
      if (!record.config?.quotaPausedAt) continue;
      if (heldAccounts.has(JSON.stringify([rootOf(record), record.provider]))) continue;
      await this.clearQuotaPause(record.id, resetAt);
      released += 1;
    }
    return released;
  }

  private readonly pluginLifecycle: PluginLifecycle | undefined;
  private readonly retiredInternalAgents = new Map<
    string,
    RetiredInternalAgent & { expiresAt: number }
  >();
  private readonly clients = new Map<AgentProvider, AgentClient>();
  private readonly governedClientGenerations = new Map<AgentProvider, number>();
  private readonly controllerSessions = new Map<
    string,
    {
      stop(): Promise<void>;
      assertSettled(): Promise<void>;
    }
  >();
  private readonly providerEnabled = new Map<AgentProvider, boolean>();
  private readonly providerDefinitions = new Map<AgentProvider, ProviderEnabledFlag>();
  private readonly agents = new Map<string, LiveManagedAgent>();
  // Keep the bounded closing list for subsequent saved reads in this worker only.
  private readonly closedBackgroundWork = new Map<
    string,
    NonNullable<ManagedAgent["backgroundWork"]>
  >();
  private readonly timelineStore: InMemoryAgentTimelineStore;
  private readonly providerSubagents = new ProviderSubagentStore();
  // Replay can retain a running descriptor indefinitely. Only the attached runtime
  // can report current child work, and its observations expire with that attachment.
  private readonly liveProviderChildren = new WeakMap<
    ActiveManagedAgent,
    Map<string, { title: string; status: ProviderSubagentDescriptor["status"] }>
  >();
  private readonly agentsAwaitingInitialSnapshotPersist = new Set<string>();
  private readonly sessionEventTails = new Map<string, Promise<void>>();
  private readonly steerEventBarriers = new Map<string, SteerEventBarrier>();
  private readonly foregroundMutationTails = new Map<string, Promise<void>>();
  private readonly runs = new AgentRunState();
  private readonly subscribers = new Set<SubscriptionRecord>();
  private readonly idFactory: () => string;
  private readonly registry?: AgentStorage;
  private readonly durableTimelineStore?: AgentTimelineStore;
  private readonly savedTimelineReads = new ConcurrencyLimit(SAVED_TIMELINE_CONCURRENT_READS);
  private readonly previousStatuses = new Map<string, AgentLifecycleStatus>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly agentRegistrationTasks = new Set<Promise<void>>();
  private readonly inFlightAgentCloses = new Map<string, Promise<void>>();
  /** Agents whose idle session is being released; no run may start until the close settles. */
  private readonly automaticCloses = new Set<string>();
  /** Agents whose closed state is being emitted by an automatic release, not an explicit close. */
  private readonly releasingRuntimes = new Set<string>();
  /**
   * Closed agents whose retained in-memory timeline held their full history at close. Saved reads
   * serve it, so a closed thread keeps the epoch its clients already follow and the one it resumes
   * with in this process, instead of a transcript-hash epoch that resets every client.
   */
  private readonly completeRetainedTimelines = new Set<string>();
  private readonly reloadedSessionCloses = new WeakMap<AgentSession, Promise<void>>();
  private readonly runtimeCleanupIdentities = new WeakMap<AgentSession, object>();
  private readonly collectingRuntimes = new Set<string>();
  private readonly lifecycleMutationTails = new Map<string, Promise<void>>();
  private readonly pendingCancellations = new Map<string, Promise<unknown>>();
  /** Threads whose running turn has produced model output on a session still unconfirmed. */
  private readonly carriedTurnOutput = new Set<string>();
  private readonly agentStreamCoalescer: AgentStreamCoalescer;
  private mcpBaseUrl: string | null;
  private readonly mcpAuthToken: string | null;
  private sessionOpenGeneration = 0;
  private readonly sessionOpenGenerations = new Map<string, number>();
  private readonly attachedPluginTools = new Map<string, AttachedAgentTool[]>();
  private readonly pluginAgentTools: PluginAgentToolsRuntime | undefined;
  private paseoToolsEnabled = true;
  private paseoToolCatalogFactory: PaseoToolCatalogFactory | null = null;
  private readonly paseoToolPolicies = new Map<string, ProviderPaseoToolsPolicy | undefined>();
  private readonly resolvePaseoToolPolicy: (
    provider: AgentProvider,
  ) => ProviderPaseoToolsPolicy | undefined;
  private appendSystemPrompt: string;
  private ownerTimeZone: string | null;
  private onAgentAttention?: AgentAttentionCallback;
  private onAgentArchived?: AgentArchivedCallback;
  private onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  private messageQueueControl:
    | (Pick<
        MessageQueueService,
        | "pause"
        | "wake"
        | "acceptedHistory"
        | "recordProviderMessageId"
        | "reconcileHistory"
        | "suppressHistoryRestoration"
        | "queueRestartContinuation"
      > &
        Partial<
          Pick<
            MessageQueueService,
            | "withIdleQueue"
            | "queueQuestionAnswer"
            | "queueOwnerMessage"
            | "steerQueuedMessage"
            | "onMessageAccepted"
            | "captureRestartContinuation"
            | "releaseRestartContinuation"
            | "wakeRestartContinuation"
            | "restartContinuationHeld"
            | "restartContinuationReleased"
            | "abandonRestartContinuation"
            | "queueHostedSessionContinuation"
            | "queueUsageLimitContinuation"
            | "read"
            | "hasPendingItems"
          >
        >)
    | null = null;
  private messageQueueAcceptedSubscription: (() => void) | null = null;
  /**
   * The Previews gallery service. It lives here only so agent tools and client sessions,
   * which already hold the manager, reach it without another constructor parameter.
   */
  previews: import("../previews/service.js").PreviewsService | null = null;
  private readonly queueGoalMutationTails = new Map<string, Promise<void>>();
  private logger: Logger;
  private readonly rescueTimeouts: Required<AgentManagerRescueTimeouts>;
  private readonly beforeSteerUnavailableFallback?: AgentManagerOptions["beforeSteerUnavailableFallback"];
  private readonly holdProviderStart?: AgentManagerOptions["holdProviderStart"];
  private acceptingAgentRegistrations = true;
  private readonly stoppedRestartContinuations = new Set<string>();
  private readonly releasedRestartContinuations = new Set<string>();
  private readonly ownedRestartContinuations = new Set<string>();
  private readonly restartContinuationCaptures = new Map<string, Promise<void>>();
  private readonly capturedRestartContinuations = new Set<string>();
  private readonly restartContinuationReleases = new Map<string, Promise<boolean>>();
  private restartDrainId: string | null = null;
  private readonly restartWorkerInstanceId = randomUUID();
  private committedRestartDrainId: string | null = null;
  private restartInterruption: { held: HeldRestart; result: Promise<void> } | null = null;
  private readonly cancelledRestartDrains = new Set<string>();
  private readonly restartDrainTasks = new Map<string, Promise<void>>();
  private readonly restartDrainPrepared = new Set<string>();
  private readonly restartDrainWarnings = new Set<string>();
  /** Running turns whose initial restart steer returned unavailable (e.g. Antigravity mid-wire-prompt) and should be retried as soon as they become steerable. */
  private readonly restartDrainPendingSteer = new Map<
    string,
    { requestId: string; turnId: string; warning: string; lastAttemptAt: number; inFlight: boolean }
  >();
  private restartDrainRetryTimer: ReturnType<typeof setInterval> | null = null;
  /** Agents told to stop and save work in the current drain keep their continuation nudge. */
  private readonly restartSteeredAgents = new Set<string>();
  private readonly restartDrainErrors = new Map<string, string>();
  private readonly getSharedProviderConfig?: () => MutableDaemonConfig;
  private readonly installationSettingsReader?: InstallationSettingsReader;

  readonly assertWorkspaceArchiveAllowed?: AgentManagerOptions["assertWorkspaceArchiveAllowed"];
  private readonly assertThreadArchiveAllowed?: AgentManagerOptions["assertThreadArchiveAllowed"];

  constructor(options: AgentManagerOptions) {
    this.permissionOwnerEscalationMs =
      options.permissionOwnerEscalationMs ?? PERMISSION_OWNER_ESCALATION_MS;
    this.getSharedProviderConfig = options.getSharedProviderConfig;
    this.installationSettingsReader = options.installationSettingsReader;
    this.assertWorkspaceArchiveAllowed = options.assertWorkspaceArchiveAllowed;
    this.assertThreadArchiveAllowed = options.assertThreadArchiveAllowed;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options.registry;
    this.pluginLifecycle = options.pluginLifecycle;
    this.pluginAgentTools = options.pluginAgentTools;
    this.timelineStore = options.timelineStore ?? new InMemoryAgentTimelineStore();
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options?.registry;
    this.durableTimelineStore = options?.durableTimelineStore;
    this.onAgentAttention = options?.onAgentAttention;
    this.onWorkspaceStateMayHaveChanged = options?.onWorkspaceStateMayHaveChanged;
    this.mcpBaseUrl = options?.mcpBaseUrl ?? null;
    this.mcpAuthToken = options?.mcpAuthToken ?? null;
    this.configurePaseoTools(options);
    this.resolvePaseoToolPolicy = options.resolvePaseoToolPolicy ?? (() => undefined);
    this.appendSystemPrompt = options.appendSystemPrompt ?? "";
    this.ownerTimeZone = options.ownerTimeZone ?? null;
    this.logger = options.logger.child({ module: "agent", component: "agent-manager" });
    this.rescueTimeouts = this.resolveRescueTimeouts(options);
    this.beforeSteerUnavailableFallback = options.beforeSteerUnavailableFallback;
    this.holdProviderStart = options.holdProviderStart;
    this.agentStreamCoalescer = new AgentStreamCoalescer({
      windowMs: options.agentStreamCoalesceWindowMs ?? AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
      timers: { setTimeout, clearTimeout },
      onFlush: ({ agentId, item, provider, turnId }) => {
        const event = this.recordAndDispatchTimelineItem(agentId, item, provider, turnId);
        this.notifyForegroundTurnWaiters(agentId, event);
      },
    });
    this.updateProviderRegistry({
      providerDefinitions: options.providerDefinitions ?? {},
      clients: options.clients ?? {},
    });
  }

  private resolveRescueTimeouts(
    options: AgentManagerOptions,
  ): Required<AgentManagerRescueTimeouts> {
    return {
      reloadSessionCloseMs:
        options.rescueTimeouts?.reloadSessionCloseMs ?? RELOAD_SESSION_CLOSE_TIMEOUT_MS,
      interruptSessionMs:
        options.rescueTimeouts?.interruptSessionMs ?? INTERRUPT_SESSION_TIMEOUT_MS,
    };
  }

  private configurePaseoTools(options: AgentManagerOptions): void {
    this.paseoToolsEnabled = options.paseoToolsEnabled ?? true;
    this.paseoToolCatalogFactory = options.paseoToolCatalogFactory ?? null;
  }

  registerClient(provider: AgentProvider, client: AgentClient): void {
    this.governedClientGenerations.set(
      provider,
      (this.governedClientGenerations.get(provider) ?? 0) + 1,
    );
    this.clients.set(provider, client);
  }

  updateProviderRegistry(input: {
    providerDefinitions: ProviderEnabledMap;
    clients: ProviderClientMap;
    retiredProviders?: readonly AgentProvider[];
  }): void {
    const providers = new Set([...this.clients.keys(), ...Object.keys(input.clients)]);
    for (const provider of providers) {
      if (
        this.clients.get(provider) !== input.clients[provider] ||
        this.providerEnabled.get(provider) !== input.providerDefinitions[provider]?.enabled
      ) {
        this.governedClientGenerations.set(
          provider,
          (this.governedClientGenerations.get(provider) ?? 0) + 1,
        );
      }
    }
    this.providerEnabled.clear();
    this.providerDefinitions.clear();
    for (const [provider, definition] of Object.entries(input.providerDefinitions)) {
      if (definition) {
        this.providerEnabled.set(provider, definition.enabled);
        this.providerDefinitions.set(provider, definition);
      }
    }

    this.clients.clear();
    for (const [provider, client] of Object.entries(input.clients)) {
      if (client) {
        this.clients.set(provider, client);
      }
    }

    for (const provider of input.retiredProviders ?? []) {
      for (const agent of this.agents.values()) {
        if (agent.provider !== provider) continue;
        void this.closeAgent(agent.id).catch((error) => {
          this.logger.warn(
            { err: error, agentId: agent.id, provider },
            "Failed to close agent after provider retirement",
          );
        });
      }
    }
  }

  getRegisteredProviderIds(): AgentProvider[] {
    return Array.from(this.clients.keys());
  }

  getQuotaObservationClient(
    provider: AgentProvider,
  ): Pick<AgentClient, "openQuotaObservationSession"> | null {
    if (this.providerEnabled.get(provider) === false) return null;
    return this.clients.get(provider) ?? null;
  }

  captureGovernedExecutionClient(
    provider: AgentProvider,
    validatePlacement?: (
      input: Parameters<CapturedQuotaExecutionClient["openSession"]>[0],
    ) => Promise<void>,
  ): CapturedQuotaExecutionClient {
    const client = this.clients.get(provider);
    const open = client?.openQuotaGovernedSession;
    if (
      !this.acceptingAgentRegistrations ||
      this.isRestartDraining() ||
      this.providerEnabled.get(provider) === false ||
      !client ||
      !open
    ) {
      throw new Error("Governed provider execution is unavailable.");
    }
    const generation = this.governedClientGenerations.get(provider);
    const assertCurrent = () => {
      if (
        !this.acceptingAgentRegistrations ||
        this.isRestartDraining() ||
        this.providerEnabled.get(provider) === false ||
        this.clients.get(provider) !== client ||
        this.governedClientGenerations.get(provider) !== generation
      ) {
        throw new Error("Captured governed provider changed; reconciliation is required.");
      }
    };
    return {
      assertCurrent,
      openSession: (input) => {
        assertCurrent();
        // Governed sessions skip prepareSessionConfig, which is what enforces tool access.
        if (input.config.toolAccess === "none")
          throw new ToolAccessError("Controller-managed execution cannot run without tools.");
        return (async () => {
          // Capture scalar placement before awaiting registry reads. Provider startup
          // must not race a controller mutating the caller's placement object.
          input = {
            ...input,
            config: { ...input.config },
            placement: input.placement && { ...input.placement },
          };
          const checkPlacement = async () => {
            if (input.placement) {
              if (!input.inspection || !validatePlacement)
                throw new Error(
                  "Governed workspace placement requires host validation and inspection.",
                );
              await validatePlacement(input);
            }
            assertCurrent();
          };
          await checkPlacement();
          if (!input.inspection) return open.call(client, input);
          const inspection = input.inspection;
          const id = validateAgentId(inspection.executionId, "governed execution inspection");
          if (this.agents.has(id) || this.controllerSessions.has(id))
            throw new Error("Governed execution inspection identity already exists.");
          return open.call(client, input).then(async (session) => {
            try {
              await checkPlacement();
              this.controllerSessions.set(id, inspection);
              await this.registerSession(
                controllerSessionView(session, inspection),
                {
                  ...input.config,
                  controllerExecutionId: id,
                  title: inspection.title,
                },
                id,
                { initialTitle: inspection.title, workspaceId: input.placement?.workspaceId },
              );
              await checkPlacement();
              const close = session.close.bind(session);
              session.close = async () => {
                await close();
                await inspection.assertSettled();
                await this.closeAgent(id);
              };
              return session;
            } catch (error) {
              await session.close();
              await inspection.assertSettled();
              if (this.agents.has(id)) await this.closeAgent(id);
              else this.controllerSessions.delete(id);
              throw error;
            }
          });
        })();
      },
    };
  }

  private leadLauncher:
    | ((launch: ConfirmedLeadLaunch, record: LeadLaunchRecord) => Promise<{ agentId: string }>)
    | null = null;
  /** Launches this process is running now; recovery must not mark them interrupted. */
  private readonly leadLaunchesInFlight = new Set<string>();

  /** The daemon's create path for owner-confirmed lead launches, set once at startup. */
  setLeadLauncher(
    launcher: (
      launch: ConfirmedLeadLaunch,
      record: LeadLaunchRecord,
    ) => Promise<{ agentId: string }>,
  ): void {
    this.leadLauncher = launcher;
  }

  async readLeadLaunch(agentId: string, launchId: string): Promise<LeadLaunchRecord | null> {
    return this.requireRegistry().readLeadLaunch(agentId, launchId);
  }

  /** Stores the launch record and asks the owner on the caller's thread. Starts nothing. */
  async requestLeadLaunch(
    agentId: string,
    record: LeadLaunchRecord,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (!this.leadLauncher)
      throw new QuestionError("unavailable", "This daemon cannot start confirmed lead launches.");
    agent.questions = await this.requireRegistry().requestLeadLaunch(agentId, record, question);
    this.emitState(agent, { persist: false });
  }

  /**
   * Runs a launch the owner just confirmed. The claim is a single serialized write, so a repeated
   * or concurrent answer finds the record no longer pending and starts nothing.
   */
  private async runConfirmedLeadLaunch(
    agentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): Promise<"done" | "already-claimed"> {
    const registry = this.requireRegistry();
    const optionId = question.answerOptionIds?.[0];
    if (!optionId || !question.answeredBy) return "done";
    let claimed: LeadLaunchRecord;
    try {
      claimed = await registry.updateLeadLaunch(agentId, question.id, {
        kind: "claim",
        optionId,
        approvedBy: question.answeredBy,
      });
    } catch {
      // A launch another request is still starting delivers its own outcome; a settled one is
      // delivered again here, which the stable answer message ID makes idempotent.
      const current = await registry.readLeadLaunch(agentId, question.id);
      return current?.status === "starting" ? "already-claimed" : "done";
    }
    if (claimed.status !== "starting") return "done";
    const option = claimed.options.find((candidate) => candidate.optionId === optionId)!;
    try {
      if (!this.leadLauncher) throw new Error("lead launcher unavailable");
      const { agentId: launchedAgentId } = await this.leadLauncher(
        { launchId: claimed.id, callerAgentId: agentId, option },
        claimed,
      );
      await registry.updateLeadLaunch(agentId, claimed.id, {
        kind: "finish",
        status: "launched",
        agentId: launchedAgentId,
      });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "error";
      this.logger.warn({ agentId, launchId: claimed.id, code }, "Confirmed lead launch failed");
      await registry
        .updateLeadLaunch(agentId, claimed.id, {
          kind: "finish",
          status: "failed",
          failureCode: code,
        })
        .catch(() => undefined);
    }
    return "done";
  }

  /**
   * After a restart, a confirmed launch left pending or starting never resumes on its own. One
   * that registered its thread before the stop is recorded as launched; any other is interrupted.
   */
  private async settleInterruptedLeadLaunch(agentId: string, launchId: string): Promise<void> {
    if (this.leadLaunchesInFlight.has(launchId)) return;
    const registry = this.requireRegistry();
    const record = await registry.readLeadLaunch(agentId, launchId);
    if (!record || (record.status !== "pending" && record.status !== "starting")) return;
    const launched =
      record.status === "starting"
        ? (await registry.list()).find((item) => item.labels[LEAD_LAUNCH_ID_LABEL] === launchId)
        : undefined;
    await registry
      .updateLeadLaunch(agentId, launchId, {
        kind: "finish",
        ...(launched
          ? { status: "launched" as const, agentId: launched.id }
          : { status: "interrupted" as const }),
      })
      .catch(() => undefined);
  }

  setMessageQueueControl(
    control: Pick<
      MessageQueueService,
      | "pause"
      | "wake"
      | "acceptedHistory"
      | "recordProviderMessageId"
      | "reconcileHistory"
      | "suppressHistoryRestoration"
      | "queueRestartContinuation"
    > &
      Partial<
        Pick<
          MessageQueueService,
          | "withIdleQueue"
          | "queueQuestionAnswer"
          | "queueOwnerMessage"
          | "steerQueuedMessage"
          | "onMessageAccepted"
          | "captureRestartContinuation"
          | "releaseRestartContinuation"
          | "wakeRestartContinuation"
          | "restartContinuationHeld"
          | "restartContinuationReleased"
          | "abandonRestartContinuation"
          | "queueHostedSessionContinuation"
          | "queueUsageLimitContinuation"
          | "read"
          | "hasPendingItems"
        >
      >,
  ): void {
    this.messageQueueAcceptedSubscription?.();
    this.messageQueueControl = control;
    this.messageQueueAcceptedSubscription =
      control.onMessageAccepted?.((agentId, item) => {
        const questionId = answeredQuestionId(item.id);
        if (!questionId) return;
        void this.recordAnswerReceived(agentId, questionId).catch((error: unknown) => {
          this.logger.warn(
            { err: error, agentId },
            "Received open question answer was not recorded",
          );
        });
      }) ?? null;
  }

  /**
   * Advisory, for the stall review: whether a loaded runtime reports work that will wake the
   * thread by itself, such as a background watcher or subagent. Asked outside every lock, with a
   * bound, so a slow provider cannot hold the thread or the scan. The provider's stop check also
   * says no while a process is starting, so that case, a provider without the check and a failed
   * check are all "unknown" rather than live work.
   */
  async backgroundWork(agentId: string): Promise<"live" | "none" | "unknown"> {
    const session = this.agents.get(agentId)?.session;
    if (!session?.canStopRuntime || session.isProviderSettling?.()) return "unknown";
    try {
      const idle = await withTimeout(
        session.canStopRuntime(),
        10_000,
        `Runtime safety probe timed out for ${agentId}`,
      );
      return idle === true ? "none" : "live";
    } catch {
      return "unknown";
    }
  }

  /** Review one existing idle thread; never steer, replace, or resume a goal implicitly. */
  async startBlockedTaskReview(
    agentId: string,
    canContinue: () => boolean,
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    return this.startBlockedWork(agentId, canContinue, { kind: "review" });
  }

  /** The monitor supplies satisfied observations, never a direct provider start. */
  startChecklistConditionWake(
    agentId: string,
    observed: readonly ChecklistWakeGeneration[],
    canContinue: () => boolean,
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    return this.startBlockedWork(agentId, canContinue, {
      kind: "condition",
      observed: structuredClone(observed),
    });
  }

  /** Refuse known holds before a condition scan restores a provider runtime. */
  async canPrepareChecklistConditionWake(
    agentId: string,
    observed: readonly ChecklistWakeGeneration[],
    canContinue: () => boolean,
  ): Promise<boolean> {
    const eligible = () => {
      const record = this.registry?.getLoadedRecord(agentId);
      return (
        !!record &&
        this.supportsChecklistWakeConditions() &&
        canContinue() &&
        this.blockedWorkRecordEligible(record) &&
        !!this.registry?.currentChecklistWakeGenerations(agentId, observed).length
      );
    };
    if (!eligible()) return false;
    const record = this.registry!.getLoadedRecord(agentId)!;
    if (!(await this.isAccountQuotaAllowed(record.provider, record.config?.model)).allowed)
      return false;
    return eligible();
  }

  private blockedWorkRecordEligible(record: StoredAgentRecord): boolean {
    return !(
      record.archivedAt ||
      record.internal ||
      record.owner ||
      record.config?.controllerExecutionId ||
      record.queueGoalHold ||
      record.config?.quotaPausedAt ||
      (record.config?.usageLimitHold && !record.config.usageLimitHold.releasedAt) ||
      !record.persistence?.sessionId
    );
  }

  private blockedWorkRuntimeEligible(agent: ActiveManagedAgent): boolean {
    const agentId = agent.id;
    if (
      this.agents.get(agentId) !== agent ||
      agent.lifecycle !== "idle" ||
      agent.queueGoalHold ||
      agent.activeTurnId ||
      agent.pendingPermissions.size ||
      this.runs.hasRun(agentId) ||
      this.collectingRuntimes.has(agentId) ||
      this.automaticCloses.has(agentId) ||
      agent.config.quotaPausedAt ||
      agent.owner ||
      this.controllerSessions.has(agentId) ||
      agent.config.controllerExecutionId ||
      (agent.config.usageLimitHold && !agent.config.usageLimitHold.releasedAt)
    )
      return false;
    try {
      this.assertQuotaNotPaused(agentId);
      this.assertManagedWorkerStartAllowed(agent, agentId);
    } catch {
      return false;
    }
    return true;
  }

  private async startBlockedWork(
    agentId: string,
    canContinue: () => boolean,
    trigger:
      | { kind: "review" }
      | { kind: "condition"; observed: readonly ChecklistWakeGeneration[] },
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    const registry = this.registry;
    const queue = this.messageQueueControl;
    if (!registry || !queue?.withIdleQueue) return null;
    return this.runForegroundMutation(agentId, (foregroundAllowsStart) =>
      this.withQueueGoalMutation(agentId, async (goalAllowsStart) => {
        const agent = this.agents.get(agentId);
        if (!agent || !agent.session || agent.lifecycle !== "idle") return null;
        const threadEligible = () => {
          const record = registry.getLoadedRecord(agentId);
          if (!record) return false;
          if (
            trigger.kind === "review" &&
            !hasReviewableBlockedWork(record, this.checklistWakeMonitorAvailable)
          )
            return false;
          if (trigger.kind === "condition" && !this.supportsChecklistWakeConditions()) return false;
          if (!this.blockedWorkRecordEligible(record) || !this.blockedWorkRuntimeEligible(agent))
            return false;
          if (!foregroundAllowsStart() || !goalAllowsStart()) return false;
          if (!canContinue() || !this.acceptingAgentRegistrations || this.isRestartDraining())
            return false;
          return true;
        };
        const eligible = () => {
          if (!threadEligible()) return false;
          const state = agent.session.goals?.state;
          if (!state) {
            const record = registry.getLoadedRecord(agentId);
            return (
              trigger.kind === "condition" ||
              (record !== null &&
                record !== undefined &&
                reviewableTasks(record, this.checklistWakeMonitorAvailable).length > 0)
            );
          }
          if (
            state.status !== "ready" ||
            state.queueContinuationHeld ||
            state.restartContinuationHeld
          )
            return false;
          const goal = state.goal;
          if (!goal) {
            const record = registry.getLoadedRecord(agentId);
            return (
              trigger.kind === "condition" ||
              (record !== null &&
                record !== undefined &&
                reviewableTasks(record, this.checklistWakeMonitorAvailable).length > 0)
            );
          }
          if (goal.status !== "blocked") return false;
          return goal.tokenBudget === null || goal.tokensUsed < goal.tokenBudget;
        };
        const triggerEligible = () => {
          const record = registry.getLoadedRecord(agentId);
          return trigger.kind === "review"
            ? !!record && blockedReviewDue(record, this.now(), this.checklistWakeMonitorAvailable)
            : registry.currentChecklistWakeGenerations(agentId, trigger.observed).length > 0;
        };
        if (!threadEligible() || !triggerEligible()) return null;
        if (agent.session.goals) {
          try {
            await this.readAgentGoal(agentId);
          } catch (error) {
            if (trigger.kind === "review") throw error;
            return null;
          }
        }
        if (!eligible() || !triggerEligible()) return null;
        if (!(await this.isAccountQuotaAllowed(agent.provider, agent.config.model)).allowed)
          return null;
        if (!eligible() || !triggerEligible()) return null;
        return queue.withIdleQueue!(agentId, async (queueAllowsStart) => {
          const admissionAllowsStart = () => eligible() && queueAllowsStart();
          if (!admissionAllowsStart() || !triggerEligible()) return null;
          if (!(await this.isAccountQuotaAllowed(agent.provider, agent.config.model)).allowed)
            return null;
          if (!admissionAllowsStart() || !triggerEligible()) return null;
          if (trigger.kind === "review") {
            if (!(await registry.claimBlockedReview(agentId, this.now()))) return null;
            if (!admissionAllowsStart()) return null;
            // No await between the last admission check and synchronous run reservation.
            return this.streamAgent(agentId, BLOCKED_REVIEW_PROMPT, { origin: "agent" });
          }
          const claims = await registry.claimChecklistWakeGenerations(
            agentId,
            trigger.observed,
            this.now(),
            admissionAllowsStart,
          );
          if (claims.length === 0) return null;
          let reserved = false;
          try {
            const claimsAllowStart = () =>
              admissionAllowsStart() &&
              registry.currentChecklistWakeClaims(agentId, claims).length === claims.length;
            if (!claimsAllowStart()) return null;
            // Persistence yielded: refresh native goal authority before reserving the run.
            if (agent.session.goals) {
              try {
                await this.readAgentGoal(agentId);
              } catch {
                return null;
              }
            }
            if (!claimsAllowStart()) return null;
            if (!(await this.isAccountQuotaAllowed(agent.provider, agent.config.model)).allowed)
              return null;
            if (!claimsAllowStart()) return null;
            const taskIds: string[] = [];
            for (const claim of claims) taskIds.push(claim.taskId);
            const prompt =
              "A monitored prerequisite is satisfied for checklist item(s): " +
              taskIds.join(", ") +
              ". Recheck current evidence and continue only within existing authorization. " +
              "This notification does not complete work, change goals, or override any pause or budget.";
            // Account usage was checked above; streamAgent checks quota and reserves synchronously.
            const stream = this.streamAgent(agentId, prompt, { origin: "agent" });
            reserved = true;
            return stream;
          } finally {
            if (!reserved) await registry.releaseChecklistWakeClaims(agentId, claims);
          }
        });
      }),
    );
  }

  startQueuedMessage(
    agentId: string,
    prompt: AgentPromptInput,
    item: QueueItem,
    clientMessageId?: string,
  ): AsyncGenerator<AgentStreamEvent> | null {
    if (this.isRestartDraining() || this.automaticCloses.has(agentId)) return null;
    const agent = this.getAgent(agentId);
    const stored = this.registry?.getLoadedRecord(agentId);
    if (!agent || stored?.archivedAt || agent.lifecycle !== "idle") return null;
    const busy =
      agent.activeTurnId !== null || agent.pendingPermissions.size > 0 || this.runs.hasRun(agentId);
    if (busy) return null;
    if (agent.session.goals) {
      const state = agent.session.goals.state;
      if (state.status !== "ready" || state.goal?.status === "active") return null;
    }
    // streamAgent checks reserve state and reserves the run synchronously.
    // Never route automatic delivery through replacement or steering.
    try {
      return this.streamAgent(agentId, prompt, {
        clientMessageId: clientMessageId ?? item.id,
        queuedMessage: item,
      });
    } catch (error) {
      this.manualQuotaOverrideAgents.delete(agentId);
      throw error;
    }
  }

  setAgentAttentionCallback(callback: AgentAttentionCallback): void {
    this.onAgentAttention = callback;
  }

  private assertQueuedSendNowTurn(
    agent: ManagedAgent,
    item: QueueItem,
    strictTurnMatch: boolean,
  ): void {
    if (!item.sendNow || (strictTurnMatch && agent.activeTurnId !== item.sendNow.expectedTurnId))
      throw new Error("The active turn changed. Review the task before sending now.");
  }

  startQueuedMessageNow(
    agentId: string,
    prompt: AgentPromptInput,
    item: QueueItem,
    canStart: () => boolean,
    clientMessageId?: string,
    options?: { strictTurnMatch?: boolean },
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    return this.runForegroundMutation(agentId, async () => {
      if (this.isRestartDraining() || !canStart()) return null;
      const agent = this.requireAgent(agentId);
      const strictTurnMatch = options?.strictTurnMatch ?? true;
      this.assertQueuedSendNowTurn(agent, item, strictTurnMatch);
      // An undeliverable message must not stop the turn it would replace.
      this.agents.get(agentId)?.session?.assertPromptFits?.(prompt, {
        clientMessageId: clientMessageId ?? item.id,
        queuedMessage: item,
      });
      if (this.hasInFlightRun(agentId)) {
        if (strictTurnMatch && item.sendNow?.expectedTurnId === null)
          throw new Error("A turn is starting. Wait for its state before sending now.");
        const cancelled = await this.cancelAgentRunNow(agentId);
        if (cancelled.status === "refused")
          throw new Error("The provider did not stop the active turn.");
      }
      if (
        agent.lifecycle === "error" &&
        !this.hasInFlightRun(agentId) &&
        agent.activeTurnId === null
      ) {
        const target = agent as unknown as ManagedAgentIdle;
        target.lifecycle = "idle";
        delete target.lastError;
        this.emitState(target);
      }
      if (!canStart()) return null;
      const stream = this.startQueuedMessage(agentId, prompt, item, clientMessageId);
      if (!stream) throw new Error("The task changed before the queued message could start.");
      return stream;
    });
  }

  setAgentArchivedCallback(callback: AgentArchivedCallback): void {
    this.onAgentArchived = callback;
  }

  setMcpBaseUrl(url: string | null): void {
    this.mcpBaseUrl = url;
  }

  isRestartDraining(): boolean {
    return this.restartDrainId !== null;
  }

  supportsRestartContinuation(): boolean {
    return !!(
      this.messageQueueControl?.captureRestartContinuation &&
      this.messageQueueControl.releaseRestartContinuation &&
      this.messageQueueControl.restartContinuationHeld &&
      this.messageQueueControl.restartContinuationReleased &&
      this.messageQueueControl.abandonRestartContinuation
    );
  }

  captureRestartContinuation(requestId: string): Promise<void> {
    const retained = this.restartContinuationCaptures.get(requestId);
    if (retained) return retained;
    if (!this.supportsRestartContinuation())
      return Promise.reject(new Error("Durable restart continuation is unavailable"));
    if (this.cancelledRestartDrains.has(requestId))
      return Promise.reject(new Error("This restart was cancelled"));
    if (this.releasedRestartContinuations.has(requestId))
      return Promise.reject(new Error("This restart continuation was already released"));
    if (this.restartDrainId && this.restartDrainId !== requestId)
      return Promise.reject(new Error("Another restart owns task admission"));
    const previousDrainId = this.restartDrainId;
    const previouslyOwned = this.ownedRestartContinuations.has(requestId);
    this.restartDrainId = requestId;
    this.ownedRestartContinuations.add(requestId);
    const queue = this.messageQueueControl;
    const running = new Set(
      [...this.agents.values()]
        .filter((agent) => this.hasInFlightRun(agent.id))
        .map((agent) => agent.id),
    );
    const capture = (async () => {
      if (await queue?.restartContinuationReleased?.(requestId)) {
        this.releasedRestartContinuations.add(requestId);
        if (!previouslyOwned) this.ownedRestartContinuations.delete(requestId);
        throw new Error("This restart continuation was already released");
      }
      await Promise.all(this.agentRegistrationTasks);
      for (const agent of this.agents.values()) {
        const archived = this.registry?.getLoadedRecord(agent.id)?.archivedAt;
        if (archived || agent.lifecycle === "initializing") continue;
        // A durably hosted turn keeps running through the restart: no continuation is needed.
        if (this.isDurablyHosted(agent)) continue;
        const wasRunning = running.has(agent.id) || this.hasInFlightRun(agent.id);
        if (!wasRunning && agent.session?.goals?.state.goal?.status !== "active") continue;
        await this.retainRestartContinuation(agent.id, requestId, wasRunning);
      }
      this.capturedRestartContinuations.add(requestId);
    })().catch((error: unknown) => {
      // A failed capture must not keep admission closed or poison retries. Any
      // queue it already held stays owned here, so a retry or cancellation settles it.
      this.restartContinuationCaptures.delete(requestId);
      if (previousDrainId === null && this.restartDrainId === requestId) {
        this.clearRestartDrain();
        for (const agent of this.agents.values()) queue?.wake(agent.id);
      }
      throw error;
    });
    this.restartContinuationCaptures.set(requestId, capture);
    return capture;
  }

  async releaseRestartContinuation(
    requestId: string,
    outcome: "ready" | "cancelled",
  ): Promise<boolean> {
    if (outcome === "cancelled" && this.committedRestartDrainId === requestId) return false;
    const key = `${requestId}:${outcome}`;
    const pending = this.restartContinuationReleases.get(key);
    if (pending) return pending;
    const queue = this.messageQueueControl;
    if (!queue?.releaseRestartContinuation) return false;
    const releaseControl = queue.releaseRestartContinuation;
    const release = (async () => {
      // A rejected pause still has to settle before cancellation can release admission.
      await this.restartContinuationCaptures.get(requestId)?.catch((error: unknown) => {
        if (outcome === "ready") throw error;
      });
      // A replacement lifetime may cancel a cause it never owned. Its earlier owner is
      // gone, so releasing lets held tasks continue instead of freezing them forever.
      await Promise.all(this.restartDrainTasks.values());
      const steered =
        this.restartDrainId === requestId ? new Set(this.restartSteeredAgents) : new Set<string>();
      const released = await releaseControl.call(queue, requestId, outcome, steered);
      if (!released) return false;
      this.releasedRestartContinuations.add(requestId);
      if (outcome === "cancelled") this.cancelledRestartDrains.add(requestId);
      if (this.restartDrainId === requestId) {
        this.clearRestartDrain();
        this.restartDrainPrepared.clear();
        this.restartDrainWarnings.clear();
        this.restartDrainPendingSteer.clear();
        this.restartSteeredAgents.clear();
        this.restartDrainErrors.clear();
      }
      for (const agent of this.agents.values()) queue.wake(agent.id);
      await queue.wakeRestartContinuation?.(requestId);
      return true;
    })();
    this.restartContinuationReleases.set(key, release);
    try {
      return await release;
    } finally {
      // Failed durability is observable again; a successful release remains idempotent.
      this.restartContinuationReleases.delete(key);
    }
  }

  private async retainRestartContinuation(
    agentId: string,
    requestId: string,
    wasRunning: boolean,
  ): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    await this.messageQueueControl?.captureRestartContinuation?.(agentId, requestId);
    if (
      this.messageQueueControl?.restartContinuationHeld &&
      !(await this.messageQueueControl.restartContinuationHeld(agentId))
    )
      return;
    if (agent.session.goals)
      await this.pauseGoalForQueuedMessages(
        agentId,
        () => this.restartDrainId === requestId,
        "restart",
        requestId,
      );
    if (
      wasRunning &&
      !this.stoppedRestartContinuations.has(agentId) &&
      this.agents.get(agentId) === agent &&
      !this.registry?.getLoadedRecord(agentId)?.archivedAt &&
      !agent.session.goals?.state.goal
    )
      await this.messageQueueControl?.queueRestartContinuation(agentId, requestId);
  }

  beginRestartDrain(requestId: string): boolean {
    if (
      this.cancelledRestartDrains.has(requestId) ||
      this.releasedRestartContinuations.has(requestId)
    )
      return false;
    if (this.restartDrainId && this.restartDrainId !== requestId) return false;
    if (this.supportsRestartContinuation() && !this.capturedRestartContinuations.has(requestId)) {
      if (!this.restartContinuationCaptures.has(requestId)) {
        // Capture fences admission synchronously. Legacy callers must wait for
        // validation and durable capture before this method can acknowledge.
        void this.captureRestartContinuation(requestId)
          .then(() => this.restartDrainId === requestId && this.beginRestartDrain(requestId))
          .catch((error: unknown) => {
            this.logger.warn({ err: error }, "Restart drain capture was not confirmed");
          });
      }
      return false;
    }
    this.restartDrainId = requestId;
    this.ownedRestartContinuations.add(requestId);
    for (const agent of this.agents.values()) {
      if (!this.needsRestartPreparation(agent)) continue;
      if (this.restartDrainPendingSteer.has(agent.id)) {
        void this.retryPendingRestartSteer(agent.id, requestId, { force: true });
      }
      if (
        agent.lifecycle === "initializing" ||
        this.restartDrainTasks.has(agent.id) ||
        (this.restartDrainPrepared.has(agent.id) &&
          agent.session.goals?.state.goal?.status !== "active")
      )
        continue;
      this.restartDrainPrepared.add(agent.id);
      const task = this.prepareAgentForRestart(agent.id, requestId)
        .catch((error: unknown) => {
          this.restartDrainErrors.set(
            agent.id,
            error instanceof Error ? error.message : "Could not prepare task for restart",
          );
        })
        .finally(() => this.restartDrainTasks.delete(agent.id));
      this.restartDrainTasks.set(agent.id, task);
    }
    return true;
  }

  /** Archived history and durably hosted turns need no preparation before a restart. */
  private needsRestartPreparation(agent: ManagedAgent): boolean {
    const archivedHistory = this.registry?.getLoadedRecord(agent.id)?.archivedAt;
    if (archivedHistory && agent.lifecycle !== "initializing" && !this.hasInFlightRun(agent.id))
      return false;
    // Never ask a durably hosted turn to wrap up; it survives the restart.
    return !this.isDurablyHosted(agent);
  }

  private async prepareAgentForRestart(agentId: string, requestId: string): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    const turnKey = `${agentId}:${turnId}`;
    const notify = this.hasInFlightRun(agentId) && !this.restartDrainWarnings.has(turnKey);
    const warning =
      "The owner approved a restart after current turns finish. Finish your current small step, stop any long-running background commands that would keep this turn open, save your work and a brief continuation note, then end this turn. Do not start new work.";
    await this.retainRestartContinuation(agentId, requestId, this.hasInFlightRun(agentId));
    if (notify) {
      this.restartDrainWarnings.add(turnKey);
      this.restartSteeredAgents.add(agentId);
      await this.appendTimelineItem(agentId, {
        type: "notification",
        level: "warning",
        message: warning,
      });
    }
    if (agent.session.goals)
      await this.pauseGoalForQueuedMessages(
        agentId,
        () => this.restartDrainId === requestId,
        "restart",
      );
    if (!notify || this.restartDrainId !== requestId || !this.hasInFlightRun(agentId)) return;
    if ((agent.activeForegroundTurnId ?? agent.activeTurnId) !== turnId) return;
    // Steering never replaces or interrupts an actively working turn. Unsupported or busy
    // providers finish normally, and the timeline records when the warning could not be delivered.
    const steerStatus = await this.sendInitialRestartSteer(agent, requestId, turnId, warning);
    const sameTurn = (agent.activeForegroundTurnId ?? agent.activeTurnId) === turnId;
    if (
      steerStatus !== "accepted" &&
      this.restartDrainId === requestId &&
      this.hasInFlightRun(agentId) &&
      sameTurn
    ) {
      if (steerStatus === "unavailable" && turnId && agent.session.steerActiveTurn) {
        this.restartDrainPendingSteer.set(agentId, {
          requestId,
          turnId,
          warning,
          lastAttemptAt: Date.now(),
          inFlight: false,
        });
        this.ensureRestartSteerRetryTimer();
      }
      await this.appendTimelineItem(agentId, {
        type: "notification",
        level: "warning",
        message:
          "The provider could not receive the restart warning. Its current turn will finish normally before restart.",
      });
    }
    // Steering may change provider goal state. Confirm the hold again before declaring readiness.
    if (agent.session.goals)
      await this.pauseGoalForQueuedMessages(
        agentId,
        () => this.restartDrainId === requestId,
        "restart",
      );
  }

  private async sendInitialRestartSteer(
    agent: ActiveManagedAgent,
    requestId: string,
    turnId: string | null,
    warning: string,
  ): Promise<"accepted" | "unavailable" | "error"> {
    const steerMessageId = `restart-warning-${requestId}-${agent.id}-${turnId ?? "active"}`;
    try {
      const steerResult = await this.steerAgentRun(agent.id, warning, {
        clientMessageId: steerMessageId,
      });
      if (steerResult.status === "accepted") return "accepted";
      this.logger.warn(
        { agentId: agent.id, provider: agent.provider, status: steerResult.status },
        "Restart warning was not accepted by the provider; waiting for its current turn",
      );
      return "unavailable";
    } catch (error) {
      // Do not schedule retries on thrown errors: the provider may have already accepted the
      // steer before local timeline/queue recording failed.
      this.logger.warn(
        { err: error, agentId: agent.id },
        "Restart warning could not reach the provider; waiting for its current turn",
      );
      return "error";
    }
  }

  private clearPendingRestartSteer(
    agentId: string,
    expected?: {
      requestId: string;
      turnId: string;
      warning: string;
      lastAttemptAt: number;
      inFlight: boolean;
    },
  ): void {
    if (expected && this.restartDrainPendingSteer.get(agentId) !== expected) return;
    this.restartDrainPendingSteer.delete(agentId);
    if (this.restartDrainPendingSteer.size === 0) this.stopRestartSteerRetryTimer();
  }

  private async recordRestartSteerRetryDelivered(
    agent: ActiveManagedAgent,
    requestId: string,
    turnId: string,
  ): Promise<void> {
    this.logger.info(
      { agentId: agent.id, provider: agent.provider },
      "Restart warning delivered to provider on retry",
    );
    const sameTurn = (agent.activeForegroundTurnId ?? agent.activeTurnId) === turnId;
    if (this.restartDrainId === requestId && this.hasInFlightRun(agent.id) && sameTurn) {
      await this.appendTimelineItem(agent.id, {
        type: "notification",
        level: "warning",
        message:
          "Restart warning delivered to the provider. Waiting for its current turn to wrap up.",
      });
    }
    if (agent.session.goals) {
      await this.pauseGoalForQueuedMessages(
        agent.id,
        () => this.restartDrainId === requestId,
        "restart",
      );
    }
  }

  private async retryPendingRestartSteer(
    agentId: string,
    requestId: string,
    options?: { force?: boolean },
  ): Promise<void> {
    const pending = this.restartDrainPendingSteer.get(agentId);
    if (!pending || pending.inFlight || pending.requestId !== requestId) return;
    const agent = this.agents.get(agentId);
    const currentTurnId = agent ? (agent.activeForegroundTurnId ?? agent.activeTurnId) : null;
    if (
      this.restartDrainId !== requestId ||
      !agent?.session ||
      !this.hasInFlightRun(agentId) ||
      currentTurnId !== pending.turnId
    ) {
      this.clearPendingRestartSteer(agentId, pending);
      return;
    }
    const now = Date.now();
    if (!options?.force && now - pending.lastAttemptAt < 1_500) return;
    pending.inFlight = true;
    pending.lastAttemptAt = now;
    try {
      // Preserve one stable delivery ID per request, agent, and turn across initial and retry attempts.
      const steerResult = await this.steerAgentRun(agentId, pending.warning, {
        clientMessageId: `restart-warning-${requestId}-${agentId}-${pending.turnId}`,
      });
      if (steerResult.status !== "accepted") return;
      if (this.restartDrainPendingSteer.get(agentId) !== pending) return;
      this.clearPendingRestartSteer(agentId, pending);
      await this.recordRestartSteerRetryDelivered(agent, requestId, pending.turnId);
    } catch (error) {
      // Stop retrying on an ambiguous thrown failure so an accepted provider steer is never replayed.
      this.clearPendingRestartSteer(agentId, pending);
      this.logger.debug(
        { err: error, agentId },
        "Retry of restart warning failed ambiguously; stopping retries for this turn",
      );
    } finally {
      pending.inFlight = false;
    }
  }

  cancelRestartDrain(requestId: string): boolean {
    if (this.committedRestartDrainId === requestId) return false;
    if (this.supportsRestartContinuation() && !this.ownedRestartContinuations.has(requestId)) {
      // A drain from an earlier lifetime acknowledges only after its durable release.
      if (this.releasedRestartContinuations.has(requestId)) return true;
      void this.releaseRestartContinuation(requestId, "cancelled").catch((error: unknown) => {
        this.logger.warn({ err: error }, "Restart continuation release remains unresolved");
      });
      return false;
    }
    this.cancelledRestartDrains.add(requestId);
    if (this.restartDrainId !== requestId) return true;
    // Let outstanding goal pauses settle before releasing the barrier so cancellation
    // cannot strand a late pause or resume a goal during another hold.
    if (this.restartDrainTasks.size) return false;
    if (this.supportsRestartContinuation()) {
      // The compatibility API can only acknowledge once the durable release settles.
      void this.releaseRestartContinuation(requestId, "cancelled").catch((error: unknown) => {
        this.logger.warn({ err: error }, "Restart continuation release remains unresolved");
      });
      return false;
    }
    this.clearRestartDrain();
    this.restartDrainPrepared.clear();
    this.restartDrainWarnings.clear();
    this.restartDrainPendingSteer.clear();
    this.restartSteeredAgents.clear();
    this.restartDrainErrors.clear();
    for (const agent of this.agents.values()) this.messageQueueControl?.wake(agent.id);
    return true;
  }

  getRestartImpact() {
    // Durably hosted sessions keep running through a worker restart, so they do not hold it.
    const managed = Array.from(this.agents.values()).filter(
      (agent) => !this.isDurablyHosted(agent),
    );
    const agents = managed
      .filter((agent) => agent.lifecycle === "initializing" || this.hasInFlightRun(agent.id))
      .map((agent) => {
        const blocker: { id: string; title: string; status: string; turnStartedAt?: string } = {
          id: agent.id,
          title: agent.config.title || agent.id,
          status: String(agent.lifecycle),
        };
        if (agent.activeTurnStartedAt)
          blocker.turnStartedAt = agent.activeTurnStartedAt.toISOString();
        return blocker;
      });
    for (const parent of managed) {
      for (const [id, child] of this.liveProviderChildren.get(parent) ?? []) {
        if (child.status === "running") {
          agents.push({ id: `${parent.id}/${id}`, title: child.title, status: "running" });
        }
      }
    }
    for (const [id, error] of this.restartDrainErrors) {
      const existing = agents.find((agent) => agent.id === id);
      if (existing) existing.status = error;
      else agents.push({ id, title: this.agents.get(id)?.config.title || id, status: error });
    }
    return {
      agents,
      pendingStarts:
        this.agentRegistrationTasks.size +
        this.restartDrainTasks.size +
        (this.restartDrainId &&
        this.restartContinuationCaptures.has(this.restartDrainId) &&
        !this.capturedRestartContinuations.has(this.restartDrainId)
          ? 1
          : 0),
      restartDrainId: this.restartDrainId,
      workerInstanceId: this.restartWorkerInstanceId,
      workerPid: process.pid,
    };
  }

  async checkpointRestartDrain(input?: RestartCheckpointDeadline): Promise<void> {
    const deadline = input ? { ...input } : undefined;
    const assertCurrent = () => {
      if (!deadline) return;
      if (
        this.restartDrainId !== deadline.requestId ||
        this.cancelledRestartDrains.has(deadline.requestId)
      )
        throw new RestartCheckpointError(deadline.requestId, "hold_released");
      if (Date.now() >= deadline.terminateAt)
        throw new RestartCheckpointError(deadline.requestId, "deadline_exceeded");
    };
    const checkpoint = async () => {
      assertCurrent();
      await this.flushForShutdown();
      assertCurrent();
      for (const agent of this.agents.values()) {
        await this.persistSnapshot(agent);
        assertCurrent();
      }
    };
    if (!deadline) return checkpoint();
    const remaining = deadline.terminateAt - Date.now();
    if (!Number.isSafeInteger(deadline.terminateAt) || remaining > 300_000)
      throw new RestartCheckpointError(deadline.requestId, "invalid_deadline");
    assertCurrent();
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new RestartCheckpointError(deadline.requestId, "deadline_exceeded")),
        Math.max(0, deadline.terminateAt - Date.now()),
      );
    });
    try {
      // Persistence already in flight may finish after expiry. It cannot advance
      // this attempt or start the next snapshot after its hold/deadline changes.
      await Promise.race([checkpoint(), expired]);
    } finally {
      clearTimeout(timer!);
    }
  }

  /** Cooperative preparation only. Actual turn settlement is not native process
   * cleanup proof and cannot authorize a restart or extend its retained budget. */
  async interruptRestartDrain(input: HeldRestart): Promise<void> {
    const held = { ...input };
    const assertCurrent = () => {
      if (held.workerPid !== process.pid || held.workerInstanceId !== this.restartWorkerInstanceId)
        throw new RestartInterruptionError(held.requestId, "different_worker");
      if (
        this.restartDrainId !== held.requestId ||
        this.cancelledRestartDrains.has(held.requestId) ||
        this.committedRestartDrainId !== null
      )
        throw new RestartInterruptionError(held.requestId, "hold_released");
      const remaining = held.terminateAt - Date.now();
      if (!Number.isSafeInteger(held.terminateAt) || remaining > 300_000)
        throw new RestartInterruptionError(held.requestId, "invalid_deadline");
      if (remaining <= 0) throw new RestartInterruptionError(held.requestId, "deadline_exceeded");
    };
    assertCurrent();
    if (this.restartInterruption) {
      if (!isDeepStrictEqual(this.restartInterruption.held, held))
        throw new RestartInterruptionError(held.requestId, "different_attempt");
      return this.restartInterruption.result;
    }
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new RestartInterruptionError(held.requestId, "deadline_exceeded")),
        held.terminateAt - Date.now(),
      );
    });
    const operation = async () => {
      await Promise.all(this.restartDrainTasks.values());
      assertCurrent();
      for (const agent of this.agents.values()) {
        if (!this.hasInFlightRun(agent.id) || this.isDurablyHosted(agent)) continue;
        await this.runForegroundMutation(agent.id, async () => {
          assertCurrent();
          const run = this.runs.getRun(agent.id) ?? this.runs.trackAutonomousRun(agent.id, null);
          await this.interruptSession(agent.session, agent.id);
          assertCurrent();
          // An interrupt acknowledgement does not settle a turn. In particular,
          // never synthesize turn_canceled or revoke the restart goal hold here.
          await run.settledPromise;
          assertCurrent();
        });
      }
      assertCurrent();
    };
    const result = Promise.race([operation(), expired]).finally(() => clearTimeout(timer!));
    // Retain even rejected attempts: lost or late completion cannot send another
    // provider interrupt under a different generation in this worker lifetime.
    this.restartInterruption = { held, result };
    return result;
  }

  prepareIdleRestart(): boolean {
    const impact = this.getRestartImpact();
    if (impact.agents.length || impact.pendingStarts) return false;
    // This check and admission barrier must stay synchronous: no new turn can
    // enter between observing idleness and dispatching the lifecycle intent.
    this.prepareForShutdown();
    return true;
  }

  prepareHeldIdleRestart(
    input: Pick<HeldRestart, "requestId" | "workerPid" | "workerInstanceId" | "terminateAt">,
  ): boolean {
    if (
      input.workerPid !== process.pid ||
      input.workerInstanceId !== this.restartWorkerInstanceId ||
      input.requestId !== this.restartDrainId ||
      this.cancelledRestartDrains.has(input.requestId) ||
      this.committedRestartDrainId !== null ||
      !Number.isSafeInteger(input.terminateAt) ||
      input.terminateAt <= Date.now() ||
      input.terminateAt > Date.now() + 300_000
    )
      return false;
    if (!this.prepareIdleRestart()) return false;
    // The coordinator must reserve this exact attempt durably before the RPC.
    // Releases after this synchronous barrier are observation-only for this worker.
    this.committedRestartDrainId = input.requestId;
    return true;
  }

  prepareForShutdown(): void {
    this.acceptingAgentRegistrations = false;
    if (this.leadLaunchExpiryTimer) clearInterval(this.leadLaunchExpiryTimer);
    this.leadLaunchExpiryTimer = null;
  }

  private leadLaunchExpiryTimer: ReturnType<typeof setInterval> | null = null;

  /** Closes expired lead launch requests now and then hourly (#360, decision D4). */
  startLeadLaunchExpiry(intervalMs = 60 * 60_000): void {
    const sweep = () =>
      void this.expireLeadLaunches().catch((error: unknown) =>
        this.logger.warn({ err: error }, "Lead launch expiry sweep failed"),
      );
    sweep();
    this.leadLaunchExpiryTimer ??= setInterval(sweep, intervalMs);
    this.leadLaunchExpiryTimer.unref?.();
  }

  /** Closes every pending lead launch request past its time limit. */
  async expireLeadLaunches(now = Date.now()): Promise<void> {
    for (const { agentId, launchId } of await this.requireRegistry().listExpiredLeadLaunches(now))
      await this.closeExpiredLeadLaunch(agentId, launchId, now);
  }

  /**
   * Closes one expired request: the card shows a plain outcome line and the coordinator is told
   * to ask again. A thread that is not loaded receives the message when it next loads.
   */
  private async closeExpiredLeadLaunch(agentId: string, launchId: string, now: number) {
    const registry = this.requireRegistry();
    const closed = await registry.expireLeadLaunch(agentId, launchId, now);
    if (!closed) return;
    this.logger.info({ agentId, launchId }, "Lead launch request expired");
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.questions = (await registry.get(agentId))?.questions;
    this.emitState(agent, { persist: false });
    if (!this.messageQueueControl?.queueQuestionAnswer) return;
    await this.deliverAnswer(agentId, closed).catch((error: unknown) =>
      this.logger.warn({ err: error, agentId }, "Expired lead launch notice was not delivered"),
    );
  }

  setPaseoToolsEnabled(enabled: boolean): void {
    this.paseoToolsEnabled = enabled;
  }

  setPaseoToolCatalogFactory(factory: PaseoToolCatalogFactory | null): void {
    this.paseoToolCatalogFactory = factory;
  }

  invalidatePluginSessions(): void {
    this.sessionOpenGeneration++;
  }

  async reloadStalePluginSession(agentId: string): Promise<void> {
    if (!this.needsPluginSessionReload(agentId)) return;
    await this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, async () => {
        if (!this.needsPluginSessionReload(agentId)) return;
        await this.reloadAgentSessionInternal(agentId);
      }),
    );
  }

  private needsPluginSessionReload(agentId: string): boolean {
    const agent = this.getAgent(agentId);
    return (
      agent !== null &&
      agent.lifecycle !== "closed" &&
      this.sessionOpenGenerations.get(agentId) !== this.sessionOpenGeneration &&
      !this.hasInFlightRun(agentId)
    );
  }

  getPluginTools(agentId: string): readonly AttachedAgentTool[] {
    return (this.attachedPluginTools.get(agentId) ?? []).filter((tool) =>
      this.pluginAgentTools?.isToolPluginAvailable(tool.pluginId, tool.pluginInstanceId),
    );
  }

  async executePluginTool(
    tool: AttachedAgentTool,
    agentId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed") throw new Error(`Agent is not live: ${agentId}`);
    if (!this.pluginAgentTools) throw new Error("Plugin tools are unavailable");
    const record = await this.registry?.get(agentId);
    if (record?.factoryRunnerProjectId || this.needsFactoryConfig(agentId, agent.config))
      throw new ToolAccessError("Daemon tools are unavailable for this agent.");
    return this.pluginAgentTools.callTool(
      tool.pluginId,
      tool.pluginInstanceId,
      describeHookAgent({ ...agent, title: record?.title ?? agent.config.title }),
      tool.name,
      input,
      signal,
    );
  }

  setFactoryHostRunnerLookup(lookup: FactoryHostRunnerLookup): void {
    this.factoryHostRunnerLookup = lookup;
  }

  async hasFactoryOperationalRole(agentId: string): Promise<boolean> {
    if (!this.factoryProjects.get(agentId)) return false;
    try {
      return (await this.factoryHostRunner(agentId)).role === "foreman-op";
    } catch (error) {
      if (error instanceof ToolAccessError) return false;
      throw error;
    }
  }

  private readonly factoryWorkspaces = new Set<string>();

  reserveFactoryWorkspace(workspaceId: string): void {
    this.factoryWorkspaces.add(workspaceId);
  }

  private checkFactoryWorkspace(agentId: string, workspaceId?: string): void {
    if (
      workspaceId &&
      this.factoryWorkspaces.has(workspaceId) &&
      !this.factoryProjects.get(agentId)
    )
      throw new ToolAccessError("Factory runner recovery requires a verified project reservation.");
  }

  private readonly factoryProjects = new Map<string, string | null>();
  private readonly privateAcceptanceAgents = new Set<string>();
  private readonly privateAcceptanceOutput = new Map<
    string,
    { parts: string[]; length: number; adjacent: boolean }
  >();

  // Only the daemon's sealed launch ledger can supply a project. Null parks an
  // ambiguous legacy session until the installation can verify its reservation.
  trackFactoryHostRunner(
    agentId: string,
    projectId: string | null,
    privateAcceptance?: true,
  ): void {
    const previous = this.factoryProjects.get(agentId);
    if (previous && projectId && previous !== projectId)
      throw new ToolAccessError("The Factory runner belongs to another project.");
    this.factoryProjects.set(agentId, previous ?? projectId);
    if (privateAcceptance) this.privateAcceptanceAgents.add(agentId);
  }

  isPrivateFactoryAcceptance(agentId: string): boolean {
    return this.privateAcceptanceAgents.has(agentId);
  }

  async readFactoryAcceptanceReply(agentId: string): Promise<string | null> {
    return (await this.readFactoryAcceptanceReplyReceipt(agentId))?.text ?? null;
  }

  async readFactoryAcceptanceReplyReceipt(
    agentId: string,
  ): Promise<{ text: string; id: string } | null> {
    const binding = await this.factoryHostRunner(agentId);
    const record = await this.requireRegistry().get(agentId);
    if (
      !binding.privateAcceptance ||
      !this.isPrivateFactoryAcceptance(agentId) ||
      !record?.factoryPrivateAcceptance ||
      record.archivedAt ||
      !record.factoryAcceptanceReply
    )
      return null;
    return {
      text: record.factoryAcceptanceReply,
      id: `acceptance:${record.factoryAcceptanceReplySeq ?? 0}`,
    };
  }

  async assertPublicNativeHistory(handle: AgentPersistenceHandle, cwd: string | undefined) {
    const client = this.requireClient(handle.provider);
    if (!client.assertPublicHistory) return;
    const directory = cwd ?? handle.metadata?.cwd;
    const identities = new Set([handle.sessionId, handle.nativeHandle].filter(Boolean));
    for (const id of identities) {
      await client.assertPublicHistory({
        ...(typeof directory === "string" && { cwd: directory }),
        providerHandleId: id!,
      });
    }
  }

  private readonly deliveryCreate = new AsyncLocalStorage<{
    agentId: string;
    authorize(): Promise<boolean>;
    restoreUnstarted?: "claude" | "hosted";
  }>();

  // Only the Delivery adapter holds callbacks to its fenced executor transaction.
  async withFactoryDeliveryCreate<T>(
    agentId: string,
    authorize: () => Promise<boolean>,
    create: () => Promise<T>,
    restoreUnstarted?: "claude" | "hosted",
  ): Promise<T> {
    return this.deliveryCreate.run({ agentId, authorize, restoreUnstarted }, create);
  }

  private readonly deliveryTurn = new AsyncLocalStorage<{
    agentId: string;
    prompt: string;
    authorize(): Promise<boolean>;
  }>();

  async startFactoryDeliveryPrompt(
    agentId: string,
    prompt: string,
    authorizeRestore: () => Promise<boolean>,
    authorizeTurn: () => Promise<boolean>,
  ): Promise<boolean> {
    const record = await this.requireRegistry().get(agentId);
    if (!record?.workspaceId || record.archivedAt) return false;
    const runner = await this.factoryHostRunner(agentId, record.workspaceId);
    if (runner.role !== "delivery" || runner.account !== record.provider) return false;
    if (!this.getAgent(agentId)?.session) {
      if (!(await authorizeRestore())) return false;
      const load = () =>
        ensureAgentLoaded(agentId, {
          agentManager: this,
          agentStorage: this.requireRegistry(),
          logger: this.logger,
        });
      if (record.persistence?.sessionId) {
        await load();
      } else if (this.resolveProviderFamily(record.provider) === TOOL_LESS_PROVIDER_FAMILY) {
        // Tool-less Claude is local and its pre-turn create only makes a wrapper. With a
        // saved registration and no admitted first turn, there is no native Claude query.
        await this.withFactoryDeliveryCreate(agentId, authorizeRestore, load, "claude");
      } else {
        try {
          await this.withFactoryDeliveryCreate(agentId, authorizeRestore, load, "hosted");
        } catch (error) {
          if (error instanceof FactoryDeliveryAttachmentUnavailable) return false;
          throw error;
        }
      }
    }
    if (this.hasInFlightRun(agentId)) return false;
    return this.deliveryTurn.run({ agentId, prompt, authorize: authorizeTurn }, async () => {
      const started = this.runAgent(agentId, prompt, { origin: "agent", clientMessageId: agentId });
      // A Delivery turn has no steering or automatic re-send path.
      void started.catch((err: unknown) =>
        this.logger.warn({ err, agentId }, "Delivery runner turn did not complete"),
      );
      await waitForAgentRunStartWithTimeout(this, agentId).catch(async (error: unknown) => {
        if (this.hasInFlightRun(agentId)) throw error;
        // A short turn may have settled before the start waiter was installed.
        await started;
      });
      return true;
    });
  }

  private factoryHostRunnerLookup?: FactoryHostRunnerLookup;

  private async factoryHostRunner(agentId: string, workspaceId?: string) {
    const projectId = this.factoryProjects.get(agentId);
    if (!projectId || !this.factoryHostRunnerLookup)
      throw new ToolAccessError("Factory runner recovery requires a verified project reservation.");
    const workspace =
      workspaceId ??
      this.agents.get(agentId)?.workspaceId ??
      (await this.registry?.get(agentId))?.workspaceId;
    const binding =
      workspace && (await this.factoryHostRunnerLookup(agentId, workspace, projectId));
    if (!binding) throw new ToolAccessError("The Factory runner reservation is unavailable.");
    return binding;
  }

  private assertFactoryHostRunner(
    runner: FactoryHostRunnerBinding,
    config: AgentSessionConfig,
    mode?: string | null,
  ): void {
    if (config.factoryCodexBoundary) {
      if (this.factoryCodexPermitted(runner, config, mode)) return;
      throw new ToolAccessError("The Factory Codex runner has no verified tool boundary.");
    }
    const pinned =
      runner.role === "reviewer" &&
      runner.head !== undefined &&
      config.factoryReviewHead === runner.head &&
      config.toolAccess !== "none" &&
      config.modeId === "plan";
    const toolLess =
      (runner.role === "foreman-op" || runner.role === "delivery") &&
      config.toolAccess === "none" &&
      config.modeId === "default";
    if (
      (!pinned && !toolLess) ||
      config.provider !== runner.account ||
      this.resolveProviderFamily(config.provider) !== "claude" ||
      (mode !== undefined && mode !== config.modeId)
    )
      throw new ToolAccessError("The Factory Host runner has no verified tool boundary.");
  }

  private factoryCodexPermitted(
    runner: FactoryHostRunnerBinding,
    config: AgentSessionConfig,
    mode: string | null | undefined,
  ): boolean {
    if (
      process.platform !== "darwin" ||
      this.resolveProviderFamily(config.provider) !== "codex" ||
      config.provider !== runner.account ||
      config.modeId !== "auto" ||
      (mode !== undefined && mode !== "auto")
    )
      return false;
    if (runner.role === "lead") return config.factoryCodexBoundary === "checkout-write";
    if (config.factoryCodexBoundary !== "no-tool-effects") return false;
    if (runner.role === "foreman-op" || runner.role === "delivery") return true;
    return (
      runner.role === "reviewer" &&
      runner.head !== undefined &&
      config.factoryReviewHead === runner.head
    );
  }

  private assertNotControllerManaged(agentId: string, record?: StoredAgentRecord | null): void {
    if (
      this.controllerSessions.has(agentId) ||
      this.agents.get(agentId)?.config.controllerExecutionId ||
      record?.config?.controllerExecutionId
    )
      throw new Error("Controller-managed execution must be created through its controller.");
  }

  private needsFactoryConfig(agentId: string, config: AgentSessionConfig): boolean {
    return (
      this.factoryProjects.has(agentId) ||
      Boolean(config.factoryReviewHead || config.factoryCodexBoundary)
    );
  }

  private async bindFactoryCreateConfig(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    workspaceId: string | undefined,
  ): Promise<AgentSessionConfig> {
    const factoryRunner = this.factoryProjects.has(resolvedAgentId)
      ? await this.factoryHostRunner(resolvedAgentId, workspaceId)
      : null;
    if (factoryRunner) {
      if (
        factoryRunner.privateAcceptance !== true &&
        this.isPrivateFactoryAcceptance(resolvedAgentId)
      )
        throw new ToolAccessError("The private Acceptance reservation cannot be verified.");
      const saved = (await this.registry?.get(resolvedAgentId))?.config;
      if (saved?.factoryReviewHead)
        config = { ...config, factoryReviewHead: saved.factoryReviewHead };
      if (saved?.factoryCodexBoundary)
        config = { ...config, factoryCodexBoundary: saved.factoryCodexBoundary };
      if (config.factoryCodexBoundary) config = { ...config, modeId: "auto" };
      if (
        !config.factoryCodexBoundary &&
        factoryRunner.role === "reviewer" &&
        config.factoryReviewHead === factoryRunner.head
      )
        config = { ...config, modeId: "plan" };
      if (
        (factoryRunner.role === "foreman-op" || factoryRunner.role === "delivery") &&
        config.toolAccess === "none"
      )
        config = { ...config, modeId: "default" };
      this.assertFactoryHostRunner(factoryRunner, config);
    } else if (config.factoryReviewHead || config.factoryCodexBoundary) {
      throw new ToolAccessError("The Factory Reviewer has no authenticated runner record.");
    }
    return config;
  }

  private detachPluginTools(agentId: string): void {
    this.attachedPluginTools.delete(agentId);
    this.sessionOpenGenerations.delete(agentId);
    this.pluginAgentTools?.detachTools(agentId);
  }

  getPaseoToolPolicy(agentId: string): ProviderPaseoToolsPolicy | undefined {
    return this.paseoToolPolicies.get(agentId);
  }

  /**
   * Capability token the daemon's own MCP clients must present to the Agent MCP
   * endpoint when a daemon password is configured. Read by the per-client
   * session to authenticate its own MCP connection. Stays in the daemon — never
   * sent to remote clients.
   */
  getMcpAuthToken(): string | null {
    return this.mcpAuthToken;
  }

  setAppendSystemPrompt(prompt: string | null | undefined): void {
    this.appendSystemPrompt = prompt ?? "";
  }

  /** The owner's effective IANA time zone, named in each later launch's prompt. */
  setOwnerTimeZone(zone: string | null | undefined): void {
    this.ownerTimeZone = zone ?? null;
  }

  public getMetricsSnapshot(): AgentMetricsSnapshot {
    const byLifecycle: Record<string, number> = {};
    let withActiveForegroundTurn = 0;
    let totalItems = 0;
    let maxItemsPerAgent = 0;

    for (const agent of this.agents.values()) {
      byLifecycle[agent.lifecycle] = (byLifecycle[agent.lifecycle] ?? 0) + 1;

      if (agent.activeForegroundTurnId !== null) {
        withActiveForegroundTurn++;
      }

      if (!this.timelineStore.has(agent.id)) {
        continue;
      }

      const len = this.timelineStore.getItems(agent.id).length;
      totalItems += len;
      if (len > maxItemsPerAgent) {
        maxItemsPerAgent = len;
      }
    }

    return {
      total: this.agents.size,
      subscriptionCount: this.subscribers.size,
      byLifecycle,
      withActiveForegroundTurn,
      timelineStats: {
        totalItems,
        maxItemsPerAgent,
      },
    };
  }

  private nextAgentUpdatedAt(previous: Date): Date {
    return new Date(Math.max(Date.now(), previous.getTime() + 1));
  }

  private touchUpdatedAt(agent: ManagedAgent): Date {
    agent.updatedAt = this.nextAgentUpdatedAt(agent.updatedAt);
    return agent.updatedAt;
  }

  private replacementUpdatedAt(agent: ManagedAgentClosed): Date {
    // Reload and profile switch clear the retired rows when they register a new runtime.
    return agent.backgroundWork?.length
      ? this.nextAgentUpdatedAt(agent.updatedAt)
      : agent.updatedAt;
  }

  private nextStoredUpdatedAt(record: StoredAgentRecord): string {
    const previousMs = Date.parse(record.updatedAt);
    const nowMs = Date.now();
    const nextMs = nowMs > previousMs ? nowMs : previousMs + 1;
    return new Date(nextMs).toISOString();
  }

  /** The provider runs in the durable session host and outlives this worker. */
  private isDurablyHosted(agent: ManagedAgent): boolean {
    return agent.session?.isDurablyHosted?.() === true;
  }

  /**
   * Worker shutdown: release durably hosted sessions without stopping their providers, so the
   * next worker takes them over mid-turn. Closing them afterwards does nothing.
   */
  async detachDurableSessions(): Promise<number> {
    const hosted = [...this.agents.values()].filter((agent) => this.isDurablyHosted(agent));
    await Promise.all(
      hosted.map((agent) =>
        agent.session?.detach?.().catch((error: unknown) => {
          this.logger.warn({ err: error, agentId: agent.id }, "Detaching a hosted session failed");
        }),
      ),
    );
    return hosted.length;
  }

  /**
   * The session host no longer runs this agent's session, as after a host crash or restart. An
   * interrupted turn, or background work that died with the host, continues from a queued message
   * on a fresh session, hosted again when possible. An idle session with nothing in progress is
   * released like an idle agent and reopens on demand, so a host restart neither starts a provider
   * for every loaded thread nor prompts threads that had no work.
   */
  async continueAfterHostedSessionLoss(
    agentId: string,
    loss: "turn" | "background" | "idle" = "turn",
    reason?: string,
  ): Promise<void> {
    // Factory owns recovery of its private Acceptance runners.
    if (this.isPrivateFactoryAcceptance(agentId)) return;
    if (loss === "idle") {
      await this.releaseAfterHostedSessionLoss(agentId, reason);
      return;
    }
    this.logger.info(
      { agentId, loss, reason },
      "Hosted session ended with its host; the agent continues its work",
    );
    if (this.agents.has(agentId)) {
      await this.drainSessionEvents(agentId).catch(() => {});
      // During a restart drain no session may open. The next worker loads the agent afresh and
      // delivers the continuation, so only the continuation is queued here.
      if (!this.isRestartDraining()) {
        try {
          await this.reloadAgentSession(agentId);
        } catch (error) {
          this.logger.warn(
            { err: error, agentId },
            "Could not reopen an agent after its host ended",
          );
        }
      }
    }
    await this.messageQueueControl?.queueHostedSessionContinuation?.(
      agentId,
      String(Date.now()),
      loss,
    );
    this.messageQueueControl?.wake(agentId);
  }

  /**
   * Leaves an idle agent whose host ended closed and resumable. A release the idle checks refuse,
   * such as for an agent with a live goal, keeps the agent loaded on its lost session, which the
   * next prompt replaces. Neither path starts a provider; queued work still runs.
   */
  private async releaseAfterHostedSessionLoss(agentId: string, reason?: string): Promise<void> {
    if (this.agents.has(agentId)) {
      await this.drainSessionEvents(agentId).catch(() => {});
      if (!this.isRestartDraining()) {
        const released = await this.releaseIdleSession(agentId).catch((error: unknown) => {
          this.logger.warn(
            { err: error, agentId },
            "Could not release an idle agent after its host ended",
          );
          return false;
        });
        this.logger.info(
          { agentId, released, loss: "idle", reason },
          "Idle agent's hosted session ended with its host; it reopens on demand",
        );
      }
    }
    this.messageQueueControl?.wake(agentId);
  }

  hasInFlightRun(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return false;
    }

    return (
      agent.lifecycle === "running" ||
      Boolean(agent.activeForegroundTurnId) ||
      this.runs.hasRun(agentId)
    );
  }

  subscribe(callback: AgentSubscriber, options?: SubscribeOptions): () => void {
    const targetAgentId =
      options?.agentId == null ? null : validateAgentId(options.agentId, "subscribe");
    const record: SubscriptionRecord = {
      callback,
      agentId: targetAgentId,
      includeInternal: options?.includeInternal === true,
    };
    this.subscribers.add(record);

    if (options?.replayState !== false) {
      if (record.agentId) {
        const agent = this.agents.get(record.agentId);
        if (agent) {
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      } else {
        // Global subscribers skip internal agents unless they opted in.
        for (const agent of this.agents.values()) {
          if (agent.internal && !record.includeInternal) {
            continue;
          }
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      }
    }

    return () => {
      this.subscribers.delete(record);
    };
  }

  subscriptionCount(): number {
    return this.subscribers.size;
  }

  listRunningWorkerCounts(): Record<string, number> {
    return countRunningWorkers(
      this.listAgents().map((agent) => ({
        provider: agent.provider,
        lifecycle: agent.lifecycle,
        parentId: agent.labels[PARENT_AGENT_ID_LABEL],
        hasRun: this.runs.hasRun(agent.id),
      })),
    );
  }

  listAgents(options?: { includeInternal?: boolean }): ManagedAgent[] {
    return Array.from(this.agents.values())
      .filter((agent) => options?.includeInternal === true || !agent.internal)
      .map((agent) => Object.assign({}, agent));
  }

  /**
   * For the coordinator's Codex refresh lease: `busy` while any session is being started, resumed,
   * reloaded or switched, or a turn runs on this provider; `loaded` when a session on it is loaded
   * but idle. Registrations do not yet name their final provider, so any one counts as busy.
   */
  providerSessionActivity(provider: AgentProvider): "busy" | "loaded" | "none" {
    if (this.agentRegistrationTasks.size > 0) return "busy";
    const sessions = Array.from(this.agents.values()).filter(
      (agent) => agent.provider === provider,
    );
    if (sessions.some((agent) => isAgentBusy(agent.lifecycle) || this.runs.hasRun(agent.id)))
      return "busy";
    return sessions.length > 0 ? "loaded" : "none";
  }

  /** Titles of the sessions on this provider that start or run a turn; empty when untitled. */
  providerBusyTitles(provider: AgentProvider): string[] {
    return Array.from(this.agents.values())
      .filter((agent) => agent.provider === provider)
      .filter((agent) => isAgentBusy(agent.lifecycle) || this.runs.hasRun(agent.id))
      .map((agent) => this.registry?.getLoadedRecord(agent.id)?.title ?? agent.config.title ?? "");
  }

  isProviderInUse(provider: AgentProvider): boolean {
    // A registering session can already own credentials before entering agents.
    // Its final provider is not indexed yet, so defer deletion until registration settles.
    if (this.agentRegistrationTasks.size > 0) return true;
    return Array.from(this.agents.values()).some((agent) => agent.provider === provider);
  }

  /** Archived internal agents still readable by id; see getRetiredInternalAgent. */
  listRetiredInternalAgents(): RetiredInternalAgent[] {
    const now = Date.now();
    const retired: RetiredInternalAgent[] = [];
    for (const [agentId, entry] of this.retiredInternalAgents) {
      if (entry.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
        continue;
      }
      retired.push({ record: entry.record, lastMessage: entry.lastMessage });
    }
    return retired;
  }

  async listImportableSessions(
    options?: ImportablePersistedAgentQueryOptions,
  ): Promise<ManagedImportableSessionsResult> {
    const providerEntries = Array.from(this.clients.entries()).filter(
      ([provider, client]) =>
        client.capabilities.supportsSessionListing &&
        !!client.listImportableSessions &&
        this.isProviderImportable(provider, options?.providerFilter),
    );
    const providerResults = await Promise.all(
      providerEntries.map(async ([provider, client]) => {
        try {
          const sessions = await withTimeout(
            client.listImportableSessions!({
              limit: options?.limit,
              query: options?.query,
              scanLimit: options?.scanLimit,
              cwd: options?.cwd,
            }),
            IMPORTABLE_SESSION_LIST_TIMEOUT_MS,
            `Timed out listing importable sessions for provider '${provider}' after ${IMPORTABLE_SESSION_LIST_TIMEOUT_MS}ms`,
          );
          return {
            sessions: sessions
              .filter((session) => !isPrivateAcceptanceWorkspace(session.cwd))
              .filter((session) => matchesImportableSessionQuery(session, options?.query))
              .map((session) => Object.assign(session, { provider })),
            error: null,
          };
        } catch (error) {
          this.logger.warn(
            { err: error, provider },
            "Failed to list importable sessions for provider",
          );
          return {
            sessions: [],
            error: {
              provider,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }),
    );
    const sessions = providerResults.flatMap((result) => result.sessions);

    const limit = options?.limit ?? 20;
    return {
      sessions: sessions
        .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
        .slice(0, limit),
      providerErrors: providerResults.flatMap((result) => (result.error ? [result.error] : [])),
    };
  }

  private isProviderImportable(
    provider: AgentProvider,
    providerFilter: Set<string> | undefined,
  ): boolean {
    if (this.providerEnabled.get(provider) === false) {
      return false;
    }
    if (providerFilter && !providerFilter.has(provider)) {
      return false;
    }
    return true;
  }

  async listProviderAvailability(): Promise<ProviderAvailability[]> {
    return Promise.all(
      Array.from(this.clients.keys()).map((provider) => this.getProviderAvailability(provider)),
    );
  }

  async getProviderAvailability(provider: AgentProvider): Promise<ProviderAvailability> {
    const client = this.clients.get(provider);
    if (!client) {
      return {
        provider,
        available: false,
        error: `No client registered for provider '${provider}'`,
      };
    }

    try {
      const available = await client.isAvailable();
      return {
        provider,
        available,
        error: null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: error, provider }, "Failed to check provider availability");
      return {
        provider,
        available: false,
        error: message,
      };
    }
  }

  async listDraftCommands(config: AgentSessionConfig): Promise<AgentSlashCommand[]> {
    return (await this.readDraftCommands(config, { builtinSkills: false })).commands;
  }

  /**
   * Default skill catalog for a restricted launch, read from one draft session: names the
   * provider lists as skills, plus skills the provider itself labels as built in.
   */
  async listDraftSkillCatalog(config: AgentSessionConfig): Promise<DraftSkillCatalog> {
    const { commands, builtinSkills } = await this.readDraftCommands(config, {
      builtinSkills: true,
    });
    return {
      skills: commands.filter((command) => command.kind === "skill").map((command) => command.name),
      builtinSkills,
    };
  }

  private async readDraftCommands(
    config: AgentSessionConfig,
    options: { builtinSkills: boolean },
  ): Promise<{ commands: AgentSlashCommand[]; builtinSkills: string[] }> {
    const normalizedConfig = await this.normalizeConfig(config, { resolveDefaultModel: false });
    const client = this.requireClient(normalizedConfig.provider);
    if (!normalizedConfig.model) {
      return { commands: [], builtinSkills: [] };
    }
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${normalizedConfig.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }

    if (client.listCommands) {
      return { commands: await client.listCommands(normalizedConfig), builtinSkills: [] };
    }

    const session = await client.createSession(normalizedConfig);
    try {
      if (!session.listCommands) {
        throw new Error(
          `Provider '${normalizedConfig.provider}' does not support listing commands`,
        );
      }
      const commands = await session.listCommands();
      const builtinSkills =
        options.builtinSkills && session.listBuiltinSkills ? await session.listBuiltinSkills() : [];
      return { commands, builtinSkills };
    } finally {
      try {
        await session.close();
      } catch (error) {
        this.logger.warn(
          { err: error, provider: normalizedConfig.provider },
          "Failed to close draft command listing session",
        );
      }
    }
  }

  async listDraftFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
    const normalizedConfig = await this.normalizeConfig(config, { resolveDefaultModel: false });
    const client = this.requireClient(normalizedConfig.provider);
    if (!normalizedConfig.model && !client.listFeatures) {
      return [];
    }
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${normalizedConfig.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }

    if (client.listFeatures) {
      return await client.listFeatures(normalizedConfig);
    }

    const session = await client.createSession(normalizedConfig);
    try {
      return session.features ?? [];
    } finally {
      try {
        await session.close();
      } catch (error) {
        this.logger.warn(
          { err: error, provider: normalizedConfig.provider },
          "Failed to close draft feature listing session",
        );
      }
    }
  }

  usageSession(id: string) {
    const agent = this.agents.get(id);
    return agent?.session?.usageSession?.() ?? null;
  }

  projectStoredAgent(
    record: StoredAgentRecord,
    validProviders: Iterable<AgentProvider>,
  ): AgentSnapshotPayload {
    const payload = buildStoredAgentPayload(record, validProviders);
    const backgroundWork = this.readClosedBackgroundWork(record);
    return backgroundWork ? { ...payload, backgroundWork } : payload;
  }

  private readClosedBackgroundWork(record: StoredAgentRecord) {
    if (record.archivedAt || record.internal || this.agents.has(record.id)) return undefined;
    return this.closedBackgroundWork.get(record.id);
  }

  getAgent(id: string): ManagedAgent | null {
    const agent = this.agents.get(id);
    return agent ? { ...agent } : null;
  }

  /**
   * True when a registered, idle agent's provider history never loaded. A run in flight
   * may hold rows the provider has not written yet, so the retry waits for it to finish.
   */
  needsTimelineHydration(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || agent.historyPrimed || agent.session === null) return false;
    if (agent.config.controllerExecutionId || this.hasInFlightRun(agentId)) return false;
    return this.timelineStore.has(agentId);
  }

  /**
   * Retries a history load that failed after the agent was registered. Turns recorded
   * since the failure are also in the provider's transcript, so when any exist the replay
   * replaces the timeline under a new epoch; clients then reset instead of keeping only
   * the recent rows.
   */
  async retryTimelineHydration(
    agentId: string,
    options: { broadcast: () => boolean },
  ): Promise<void> {
    const replace = this.timelineStore.getLastItem(agentId) !== null;
    await this.hydrateTimelineFromProvider(agentId, {
      broadcast: options.broadcast,
      ...(replace ? { force: true } : {}),
    });
  }

  async waitForAgentClose(agentId: string): Promise<void> {
    // Loading during reload must wait for the replacement, not resume another writer.
    await this.lifecycleMutationTails.get(agentId);
    await this.inFlightAgentCloses?.get(agentId)?.catch(() => undefined);
  }

  async getFirstWorkspacePrompt(
    workspaceId: string,
  ): Promise<{ sourceId: string; prompt: string } | null> {
    const stored = (await this.registry?.listByWorkspace(workspaceId)) ?? [];
    const agents = new Map(
      stored.map((record) => [
        record.id,
        { id: record.id, createdAt: Date.parse(record.createdAt) },
      ]),
    );
    for (const agent of this.listAgents()) {
      if (agent.workspaceId === workspaceId)
        agents.set(agent.id, { id: agent.id, createdAt: agent.createdAt.getTime() });
    }
    const ordered = [...agents.values()].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    for (const agent of ordered) {
      // Read durable history directly so closed/archived sessions need not be resumed.
      const rows = this.durableTimelineStore
        ? await this.durableTimelineStore.getCommittedRows(agent.id)
        : this.timelineStore.getRows(agent.id);
      const first = rows.find((row) => row.item.type === "user_message" && row.item.text.trim());
      if (first?.item.type === "user_message") {
        return { sourceId: agent.id + ":" + first.seq, prompt: first.item.text.trim() };
      }
    }
    return null;
  }

  getTimeline(id: string): AgentTimelineItem[] {
    this.requireAgent(id);
    if (this.isPrivateFactoryAcceptance(id)) return [];
    return this.timelineStore.getItems(id);
  }

  async getTimelineRows(id: string): Promise<AgentTimelineRow[]> {
    this.requireAgent(id);
    if (this.isPrivateFactoryAcceptance(id)) return [];
    if (this.durableTimelineStore) {
      return projectTimelineRows({
        rows: await this.durableTimelineStore.getCommittedRows(id),
        mode: "projected",
      }).map((entry) => Object.assign({ seq: entry.seqEnd }, entry));
    }
    return this.timelineStore.getRows(id);
  }

  fetchTimeline(id: string, options?: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    this.requireAgent(id);
    if (this.isPrivateFactoryAcceptance(id))
      throw new Error("The private Factory Acceptance transcript is unavailable.");
    return this.timelineStore.fetch(id, options);
  }

  /** True when a closed agent's retained timeline held its full history when it closed. */
  hasCompleteRetainedTimeline(id: string): boolean {
    return (
      !this.agents.has(id) && this.completeRetainedTimelines.has(id) && this.timelineStore.has(id)
    );
  }

  /** Bulk scans replay native history once, only when there is no complete store to page. */
  async readUnpagedHistory(
    id: string,
    loadLegacyRows: () => Promise<AgentTimelineRow[]>,
  ): Promise<AgentTimelineRow[] | null> {
    if (
      this.durableTimelineStore ||
      this.hasCompleteRetainedTimeline(id) ||
      (this.agents.has(id) && !this.needsTimelineHydration(id))
    )
      return null;
    return this.savedTimelineReads.run(loadLegacyRows);
  }

  async fetchSavedTimeline(
    id: string,
    options?: AgentTimelineFetchOptions,
    loadLegacyRows?: () => Promise<AgentTimelineRow[]>,
    savedSource?: { useRetainedTimeline: boolean },
  ): Promise<AgentTimelineFetchResult> {
    const record = await this.registry?.get(id);
    if (
      this.isPrivateFactoryAcceptance(id) ||
      record?.factoryPrivateAcceptance ||
      (record && isPrivateAcceptanceWorkspace(record.cwd))
    )
      throw new Error("The private Factory Acceptance transcript is unavailable.");
    // Reading committed history must not require starting its original provider.
    if (this.durableTimelineStore) return this.durableTimelineStore.fetchCommitted(id, options);
    // A closed runtime can still have rows recorded before it obtained a native handle, and a
    // runtime closed in this process keeps its complete timeline, which it also resumes with.
    if (savedSource?.useRetainedTimeline && this.timelineStore.has(id))
      return this.timelineStore.fetch(id, options);
    if (!loadLegacyRows) throw new Error("Saved timeline storage is unavailable");
    const rows = await this.savedTimelineReads.run(loadLegacyRows);
    // Native transcripts predate durable timelines. Keep pagination stable across reads,
    // and reset cursors if the transcript changes, without registering a live session.
    // Hash row by row: one string for a whole long transcript can exceed the heap.
    const hash = createHash("sha256");
    for (const row of rows) hash.update(`${JSON.stringify(row)}\n`);
    const saved = new InMemoryAgentTimelineStore();
    saved.initialize(id, { rows, epoch: hash.digest("hex") });
    return saved.fetch(id, options);
  }

  listProviderSubagents(
    parentAgentId: string,
    savedParent?: StoredAgentRecord | null,
  ): ProviderSubagentDescriptor[] {
    // An unloaded public parent can already have descriptors restored from saved history.
    if (
      this.agents.has(parentAgentId) ||
      savedParent?.id !== parentAgentId ||
      savedParent.internal ||
      savedParent.archivedAt
    ) {
      this.requirePublicAgent(parentAgentId);
    }
    return this.providerSubagents.list(parentAgentId);
  }

  /**
   * Lists an unloaded thread's provider children from its saved history without loading it.
   * Only descriptors are kept; child transcripts load with the thread, which replaces these.
   */
  restoreSavedProviderSubagents(
    parentAgentId: string,
    events: readonly ProviderSubagentHistoryEvent[],
  ): void {
    if (this.agents.has(parentAgentId)) return;
    const before = JSON.stringify(this.providerSubagents.list(parentAgentId));
    const removed = this.providerSubagents.deleteParent(parentAgentId);
    const updates: ProviderSubagentStoreEvent[] = [];
    for (const { provider, event } of events) {
      if (event.type === "timeline") continue;
      updates.push(this.providerSubagents.apply(parentAgentId, provider, event));
    }
    // Paging rereads the same history; announce only an actual change.
    if (JSON.stringify(this.providerSubagents.list(parentAgentId)) === before) return;
    for (const event of [...removed, ...updates])
      this.dispatch({ type: "provider_subagent", event });
  }

  listProviderSubagentActivity(): ProviderSubagentDescriptor[] {
    const publicParentIds = new Set(
      Array.from(this.agents.values())
        .filter((agent) => !agent.internal)
        .map((agent) => agent.id),
    );
    return this.providerSubagents
      .listAll()
      .filter((subagent) => publicParentIds.has(subagent.parentAgentId));
  }

  getProviderSubagent(
    parentAgentId: string,
    subagentId: string,
  ): ProviderSubagentDescriptor | null {
    this.requirePublicAgent(parentAgentId);
    return this.providerSubagents.get(parentAgentId, subagentId);
  }

  fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): AgentTimelineFetchResult {
    this.requirePublicAgent(parentAgentId);
    return this.providerSubagents.fetchTimeline(parentAgentId, subagentId, options);
  }

  async createAgent(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions,
  ): Promise<ManagedAgent> {
    const parentId = options.labels?.[PARENT_AGENT_ID_LABEL];
    const parent = parentId
      ? (this.agents.get(parentId) ?? (await this.registry?.get(parentId)))
      : undefined;
    if (parent) this.assertQuotaNotPaused(parent.id);
    // Only team workers wait on the check; other creation must not yield here.
    const launch = parent?.config?.profileLaunch;
    if (parent && hasManagedWorkers(launch)) {
      await this.assertWorkerAccountAvailable(parent, config.provider);
      const pending = this.pendingWorkerCreations.get(parent.id) ?? 0;
      const running = this.listAgents().filter(
        (agent) =>
          agent.labels[PARENT_AGENT_ID_LABEL] === parent.id &&
          (isAgentBusy(agent.lifecycle) || this.runs.hasRun(agent.id)),
      ).length;
      const limit = managedWorkerLimit(launch.profile);
      if (limit !== null && pending + running >= limit) {
        throw new WorkerLaunchRefusal(
          "Worker limit reached. Wait for a worker to finish before creating another.",
          "worker-limit",
        );
      }
      this.pendingWorkerCreations.set(parent.id, pending + 1);
      try {
        return await this.trackAgentRegistrationOperation(
          this.createAgentInternal(config, agentId, options),
        );
      } finally {
        const remaining = (this.pendingWorkerCreations.get(parent.id) ?? 1) - 1;
        if (remaining) this.pendingWorkerCreations.set(parent.id, remaining);
        else this.pendingWorkerCreations.delete(parent.id);
      }
    }
    return this.trackAgentRegistrationOperation(this.createAgentInternal(config, agentId, options));
  }

  private async applyCreatePluginDefaults(
    config: AgentSessionConfig,
    options: CreateAgentOptions,
  ): Promise<{ config: AgentSessionConfig; options: CreateAgentOptions }> {
    if (this.pluginLifecycle && !config.internal) {
      const request = await this.pluginLifecycle.before("agent.create.before", {
        config: structuredClone(config),
        env: { ...options.env },
      });
      // Hooks may rewrite the launch, as upstream intends, but not the fields Vorteo admitted:
      // the provider, tool access, the profile and its account, skills and the quota reserve.
      // A profile launch also keeps its model, reasoning, features and instructions.
      config = {
        ...config,
        ...request.config,
        internal: config.internal,
        provider: config.provider,
        toolAccess: config.toolAccess,
        profileId: config.profileId,
        profileLaunch: config.profileLaunch,
        skillSnapshot: config.skillSnapshot,
        quotaReservePolicy: config.quotaReservePolicy,
        quotaReserve: config.quotaReserve,
        quotaPausedAt: config.quotaPausedAt,
        quotaResetAt: config.quotaResetAt,
        ...(config.profileLaunch
          ? {
              model: config.model,
              thinkingOptionId: config.thinkingOptionId,
              featureValues: config.featureValues,
              systemPrompt: config.systemPrompt,
            }
          : {}),
      };
      options = {
        ...options,
        env: {
          ...request.env,
          ...options.env,
          ...this.providerDefinitions.get(config.provider)?.configuredEnv,
        },
      };
    }
    return { config, options };
  }

  private async admitInternalAgent(config: AgentSessionConfig): Promise<() => void> {
    // Metadata tasks bypass createAgentCommand, but share its installation provider policy.
    const settings = config.internal ? this.getSharedProviderConfig?.() : undefined;
    if (!settings) return () => {};
    const authority = await readInstallationSettingsForLaunch(
      settings,
      this.installationSettingsReader,
    );
    if (!authority) return () => {};
    assertInstallationProviderLaunch(settings, config.provider, authority);
    const metadataExclusions =
      authority.settings.resourceExclusions[authority.serverId]?.metadataProviderIds ?? [];
    const reference = installationProviderReference(config.provider, settings.providers);
    if (metadataExclusions.includes(reference)) {
      throw new InstallationSettingsAdmissionError(
        "The shared provider is excluded from metadata generation in this environment.",
      );
    }
    return () => {
      if (this.getSharedProviderConfig?.() !== settings) {
        throw new InstallationSettingsAdmissionError(
          "Local account or settings bindings changed during launch. Retry with the current configuration.",
        );
      }
    };
  }

  private async deliveryCreationAdmission(
    agentId: string,
    config: AgentSessionConfig,
    workspaceId?: string,
  ) {
    if (!this.factoryProjects.has(agentId)) return undefined;
    if ((await this.factoryHostRunner(agentId, workspaceId)).role !== "delivery") return undefined;
    const admission = this.deliveryCreate.getStore();
    if (admission?.agentId !== agentId)
      throw new ToolAccessError("Delivery creation requires its current run fence.");
    const saved = await this.registry?.get(agentId);
    if (this.agents.has(agentId))
      throw new ToolAccessError("The assigned Delivery session is already live.");
    if (
      admission.restoreUnstarted
        ? !saved ||
          saved.archivedAt ||
          saved.persistence ||
          saved.provider !== config.provider ||
          saved.workspaceId !== workspaceId ||
          saved.factoryRunnerProjectId !== this.factoryProjects.get(agentId) ||
          this.resolveProviderFamily(config.provider) !==
            (admission.restoreUnstarted === "claude" ? TOOL_LESS_PROVIDER_FAMILY : "codex")
        : saved
    )
      throw new ToolAccessError("Delivery creation does not match its saved registration.");
    return admission;
  }

  private async admitDeliveryProviderCall(agentId: string, authorize: () => Promise<boolean>) {
    try {
      if (!(await authorize()))
        throw new ToolAccessError("The Delivery provider call lost its run fence.");
      this.assertAcceptingAgentRegistrations();
    } catch (error) {
      this.paseoToolPolicies.delete(agentId);
      this.detachPluginTools(agentId);
      throw error;
    }
  }

  private async attachFactoryDelivery(
    agentId: string,
    client: AgentClient,
    config: AgentSessionConfig,
    context: AgentLaunchContext,
  ): Promise<AgentSession> {
    try {
      const session = await client.attachFactoryDeliverySession?.(config, context);
      if (!session) throw new FactoryDeliveryAttachmentUnavailable();
      return session;
    } catch (error) {
      this.paseoToolPolicies.delete(agentId);
      this.detachPluginTools(agentId);
      throw error;
    }
  }

  private async createAgentInternal(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    const assertInternalBindings = await this.admitInternalAgent(config);
    const resolvedAgentId = validateAgentId(agentId ?? this.idFactory(), "createAgent");
    ({ config, options } = await this.applyCreatePluginDefaults(config, options));
    this.assertNotControllerManaged(resolvedAgentId, await this.registry?.get(resolvedAgentId));
    this.checkFactoryWorkspace(resolvedAgentId, options.workspaceId);
    if (this.needsFactoryConfig(resolvedAgentId, config))
      config = await this.bindFactoryCreateConfig(config, resolvedAgentId, options.workspaceId);
    const delivery = await this.deliveryCreationAdmission(
      resolvedAgentId,
      config,
      options.workspaceId,
    );
    if ((await this.readStoredToolAccess(resolvedAgentId)) === "none")
      config = { ...config, toolAccess: "none" };
    if (!delivery?.restoreUnstarted) await this.deleteAgentState(resolvedAgentId);
    this.assertAcceptingAgentRegistrations();
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      config,
      resolvedAgentId,
      { env: options?.env, workspaceId: options.workspaceId },
    );
    this.assertAcceptingAgentRegistrations();
    this.requireEnabledProvider(storedConfig.provider);
    const client = await this.requireAvailableClient({
      provider: storedConfig.provider,
    });
    this.assertAcceptingAgentRegistrations();
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    function buildCreateOpening() {
      return {
        reason: "create" as const,
        purpose: "interactive" as const,
        workspaceId: options.workspaceId ?? null,
        title: options.initialTitle ?? storedConfig.title ?? null,
        labels: options.labels ?? {},
      };
    }
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      options?.env,
      { ...buildCreateOpening(), toolAccess: factoryOpeningToolAccess(storedConfig) },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const createOptions = this.buildCreateSessionOptions(options);
    assertInternalBindings();
    // Setup may yield while shutdown closes ingress. No session owns this context yet.
    try {
      this.assertAcceptingAgentRegistrations();
    } catch (error) {
      this.paseoToolPolicies.delete(resolvedAgentId);
      this.detachPluginTools(resolvedAgentId);
      throw error;
    }
    await this.awaitProviderStart(storedConfig.provider);
    if (delivery) await this.admitDeliveryProviderCall(resolvedAgentId, delivery.authorize);
    const session =
      delivery?.restoreUnstarted === "hosted"
        ? await this.attachFactoryDelivery(
            resolvedAgentId,
            client,
            providerLaunchConfig,
            launchContext,
          )
        : await client.createSession(providerLaunchConfig, launchContext, createOptions);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const parentId = options.labels?.[PARENT_AGENT_ID_LABEL];
    // A latch that landed while this worker was starting.
    const pausedAt = inheritedQuotaPause(
      parentId ? this.agents.get(parentId) : undefined,
      storedConfig.provider,
    );
    if (pausedAt) storedConfig.quotaPausedAt = pausedAt;
    const agent = await this.registerSession(session, storedConfig, resolvedAgentId, {
      labels: options.labels,
      initialTitle: options.initialTitle,
      workspaceId: options.workspaceId,
      owner: options.owner,
      workerGovernance: options.workerGovernance,
      // The authenticated creating agent, passed by create_agent; never read from labels (#659).
      createdByAgentId: options.createdByAgentId ?? undefined,
      launchEnv: options.env ? { ...options.env } : undefined,
      historyPrimed: true,
    });
    if (!agent.internal) {
      this.pluginLifecycle?.emit("agent.create.after", {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
      });
    }
    return agent;
  }

  private buildCreateSessionOptions(options?: {
    persistSession?: boolean;
  }): AgentCreateSessionOptions | undefined {
    return options?.persistSession === undefined
      ? undefined
      : { persistSession: options.persistSession };
  }

  // Reconstruct an agent from provider persistence. Callers should explicitly
  // hydrate timeline history after resume.
  resumeAgentFromPersistence(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      workspaceId?: string;
      owner?: AgentOwner;
      createdByAgentId?: string | null;
      attention?: AttentionState;
      lastUsage?: AgentUsage;
    },
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.resumeAgentFromPersistenceInternal(
          handle,
          overrides,
          resolvedAgentId,
          options,
          resumeOptions,
        ),
      ),
    );
  }

  private async assertOrdinaryResume(
    handle: AgentPersistenceHandle,
    agentId: string,
    configs: Array<Partial<AgentSessionConfig> | undefined>,
  ): Promise<void> {
    const stored = await this.registry?.get(agentId);
    const identities = new Set([handle.sessionId, handle.nativeHandle].filter(Boolean));
    const siblings = (
      await Promise.all(
        [...identities].map((id) => this.registry?.listByProviderSession(handle.provider, id!)),
      )
    ).flat();
    const liveMatch = [...this.agents.values()].some((agent) => {
      if (!agent.config.controllerExecutionId || agent.provider !== handle.provider) return false;
      const persistence = agent.session?.describePersistence() ?? agent.persistence;
      return (
        agent.id === agentId ||
        identities.has(persistence?.sessionId) ||
        identities.has(persistence?.nativeHandle)
      );
    });
    if (
      configs.some((config) => config?.controllerExecutionId) ||
      stored?.config?.controllerExecutionId ||
      liveMatch ||
      siblings.some((record) => record?.config?.controllerExecutionId)
    )
      throw new Error("Controller-managed execution must resume through its controller.");
  }

  private async resumeAgentFromPersistenceInternal(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      workspaceId?: string;
      owner?: AgentOwner;
      createdByAgentId?: string | null;
      attention?: AttentionState;
      lastUsage?: AgentUsage;
    },
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
    await this.assertOrdinaryResume(handle, resolvedAgentId, [metadata, overrides]);
    const mergedConfig = {
      ...metadata,
      ...overrides,
      provider: handle.provider,
    } as AgentSessionConfig;
    const parentId = options?.labels?.[PARENT_AGENT_ID_LABEL];
    if (parentId) {
      const parent = this.agents.get(parentId) ?? (await this.registry?.get(parentId));
      const pausedAt = inheritedQuotaPause(parent, handle.provider);
      if (pausedAt) mergedConfig.quotaPausedAt = pausedAt;
    }
    // Decide residency from durable state inside the lifecycle lane. A loader may
    // have read the record before a queued archive or restore completed. Residency is
    // settled before the config is prepared, because a history load reads an archived
    // agent whose working directory may be gone.
    const record = this.registry ? await this.registry.get(resolvedAgentId) : null;
    const currentResumeOptions = record
      ? { purpose: record.archivedAt ? ("history" as const) : ("interactive" as const) }
      : resumeOptions;
    const purpose = currentResumeOptions?.purpose ?? "interactive";
    reconcileArchivedImportResume({
      config: mergedConfig,
      record,
      requestedPurpose: resumeOptions?.purpose,
    });

    const launchEnv = record?.launchEnv;
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      mergedConfig,
      resolvedAgentId,
      { purpose, env: launchEnv },
    );
    const client = this.requireClient(handle.provider);
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${handle.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    function buildResumeOpening(): Pick<
      PluginSessionOpenRequest,
      "reason" | "purpose" | "workspaceId" | "title" | "labels"
    > {
      return {
        reason: "resume",
        purpose,
        workspaceId: options?.workspaceId ?? null,
        title: record?.title ?? mergedConfig.title ?? null,
        labels: record?.labels ?? options?.labels ?? {},
      };
    }
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      launchEnv,
      { ...buildResumeOpening(), toolAccess: factoryOpeningToolAccess(storedConfig) },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    await this.awaitProviderStart(storedConfig.provider);
    const session = await client.resumeSession(
      handle,
      providerLaunchConfig,
      launchContext,
      currentResumeOptions,
    );
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    return this.registerSession(session, storedConfig, resolvedAgentId, {
      ...options,
      launchEnv,
      persistence: handle,
      restoring: true,
    });
  }

  importProviderSession(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
  }): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(this.importProviderSessionInternal(input));
  }

  private async importProviderSessionInternal(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
  }): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    if (isPrivateAcceptanceWorkspace(input.cwd))
      throw new Error("Private Factory Acceptance sessions cannot be imported.");
    const records = await this.registry?.listByProviderSession(
      input.provider,
      input.providerHandleId,
    );
    if (
      records?.some(
        (record) => record.factoryPrivateAcceptance || isPrivateAcceptanceWorkspace(record.cwd),
      )
    )
      throw new Error("Private Factory Acceptance sessions cannot be imported.");
    if (records?.some((record) => record.config?.controllerExecutionId))
      throw new Error("Controller-managed execution cannot be imported as an ordinary agent.");
    const resolvedAgentId = validateAgentId(this.idFactory(), "importProviderSession");
    this.requireEnabledProvider(input.provider);

    const client = await this.requireAvailableClient({ provider: input.provider });
    if (!client.importSession) {
      throw new Error(`Provider '${input.provider}' does not support importing sessions`);
    }

    const models = await this.readWorkspaceModelCatalog(client, input.cwd);
    const fallbackModelId = (models.find((model) => model.isDefault) ?? models[0])?.id;
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      {
        provider: input.provider,
        cwd: input.cwd,
        model: fallbackModelId,
      },
      resolvedAgentId,
      { resolveDefaultModel: false },
    );
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      undefined,
      {
        reason: "import",
        purpose: "interactive",
        workspaceId: input.workspaceId,
        labels: input.labels ?? {},
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const imported = await client.importSession(
      {
        providerHandleId: input.providerHandleId,
        cwd: input.cwd,
      },
      {
        config: providerLaunchConfig,
        storedConfig,
        launchContext,
        // The provider reads the conversation's own model and level after its private-session
        // check; only what the catalog advertises is applied.
        resolveConversationSettings: (reading) =>
          this.resolveImportedConversationSettings(client, input.cwd, reading, models),
      },
    );
    await this.requireExternalMcpSupport(imported.session, providerLaunchConfig, launchContext);
    let handedToRegistration = false;
    try {
      const importedConfig = await this.normalizeConfig(
        stripInternalPaseoMcpServer(imported.config),
        { resolveDefaultModel: imported.conversationSettings === undefined },
      );
      const timelineRows = buildImportedTimelineRows(imported.timeline);
      const initialTitle = resolveImportedAgentTitle(importedConfig, timelineRows);

      handedToRegistration = true;
      const agent = await this.registerSession(imported.session, importedConfig, resolvedAgentId, {
        labels: input.labels,
        workspaceId: input.workspaceId,
        timelineRows,
        timelineNextSeq: timelineRows.length + 1,
        persistence: imported.persistence,
        historyPrimed: true,
        initialTitle,
        publishWhenReady: true,
      });
      for (const event of imported.providerSubagentEvents ?? []) {
        const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
        this.dispatch({ type: "provider_subagent", event: update });
      }
      return agent;
    } finally {
      if (!handedToRegistration) {
        await this.closeUnregisteredSession(imported.session);
      }
    }
  }

  // Hot-reload an active agent session with config overrides. By default the
  // in-memory timeline is preserved (used for voice-mode toggles and similar
  // config swaps). When `rehydrateFromDisk` is set, the timeline is wiped so a
  // new epoch is minted and provider history is re-streamed — this is what the
  // user-facing "Reload agent" action wants when the on-disk session was
  // mutated outside Paseo.
  reloadAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean },
  ): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, () =>
        this.reloadAgentSessionInternal(agentId, overrides, options),
      ),
    );
  }

  private async assertFactoryReloadHasHandle(agent: ActiveManagedAgent): Promise<void> {
    if (
      !agent.persistence &&
      this.factoryProjects.has(agent.id) &&
      (await this.factoryHostRunner(agent.id, agent.workspaceId)).role === "delivery"
    )
      throw new ToolAccessError("Delivery has no saved provider session to reload.");
  }

  private async reloadAgentSessionInternal(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean },
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    let existing = this.requireSessionAgent(agentId);
    await this.assertFactoryReloadHasHandle(existing);
    if (this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "reload");
      existing = this.requireSessionAgent(agentId);
    }
    const rehydrateFromDisk = options?.rehydrateFromDisk ?? false;
    const preservedHistoryPrimed = existing.historyPrimed;
    const preservedLastUsage = existing.lastUsage;
    const preservedLastError = existing.lastError;
    const preservedAttention = existing.attention;
    const handle = existing.persistence;
    const provider = handle?.provider ?? existing.provider;
    const client = this.requireClient(provider);
    const refreshConfig = {
      ...existing.config,
      ...overrides,
      provider,
    } as AgentSessionConfig;
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      refreshConfig,
      agentId,
      { env: existing.launchEnv },
    );
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const launchContext = await this.buildLaunchContext(
      agentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      existing.launchEnv,
      {
        reason: "refresh",
        purpose: "interactive",
        workspaceId: existing.workspaceId,
        title: (await this.readRegistrationMetadata(agentId, existing.config, null)).title,
        labels: existing.labels,
        toolAccess: factoryOpeningToolAccess(storedConfig),
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    if (
      Object.keys(stripInternalPaseoMcpServer(providerLaunchConfig).mcpServers ?? {}).length > 0 &&
      existing.session.capabilities.supportsMcpServers !== true
    ) {
      throw this.unsupportedMcpError(providerLaunchConfig, launchContext);
    }

    let session: AgentSession | undefined;
    let closedExisting: ManagedAgentClosed | undefined;
    let handedToRegistration = false;
    try {
      // A persisted thread can have only one writer, even when its turn is idle.
      await this.closeReloadedSession(existing.session, agentId);
      await this.drainSessionEvents(agentId);
      this.cancelRunningProviderSubagents(agentId);
      closedExisting = this.prepareAgentForClosure(existing, "agent reloaded");
      await this.persistSnapshot(closedExisting);
      this.assertAcceptingAgentRegistrations();

      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      await this.awaitProviderStart(storedConfig.provider);
      session = handle
        ? await client.resumeSession(handle, providerLaunchConfig, launchContext)
        : await client.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
      this.assertAcceptingAgentRegistrations();

      if (rehydrateFromDisk) {
        // Wipe the in-memory timeline so registerSession mints a new epoch and
        // hydrateTimelineFromProvider re-streams the freshly read provider history.
        this.completeRetainedTimelines.delete(agentId);
        this.timelineStore.delete(agentId);
        for (const event of this.providerSubagents.deleteParent(agentId)) {
          this.dispatch({ type: "provider_subagent", event });
        }
      }

      // Preserve existing labels and timeline during reload.
      handedToRegistration = true;
      return this.registerSession(session, storedConfig, agentId, {
        labels: existing.labels,
        workspaceId: existing.workspaceId,
        owner: existing.owner,
        createdByAgentId: existing.createdByAgentId,
        launchEnv: existing.launchEnv,
        createdAt: existing.createdAt,
        updatedAt: this.replacementUpdatedAt(closedExisting),
        lastUserMessageAt: existing.lastUserMessageAt,
        historyPrimed: rehydrateFromDisk ? false : preservedHistoryPrimed,
        lastUsage: preservedLastUsage,
        lastError: preservedLastError,
        attention: preservedAttention,
        restoring: true,
      });
    } catch (error) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
      } else if (this.agents.get(agentId) === existing) {
        existing.lifecycle = "error";
        existing.lastError = error instanceof Error ? error.message : String(error);
        this.emitState(existing);
      }
      throw error;
    } finally {
      if (!handedToRegistration) {
        this.detachPluginTools(agentId);
        if (hadPreviousPaseoToolPolicy) {
          this.paseoToolPolicies.set(agentId, previousPaseoToolPolicy);
        } else {
          this.paseoToolPolicies.delete(agentId);
        }
        if (session) {
          await this.closeUnregisteredSession(session);
        }
      }
    }
  }

  async readStoredSwitchHistory(
    record: StoredAgentRecord,
    history: AsyncIterable<AgentStreamEvent>,
    onProviderSubagent?: (event: ProviderSubagentHistoryEvent) => void,
  ): Promise<AgentTimelineRow[]> {
    if (record.factoryPrivateAcceptance || this.isPrivateFactoryAcceptance(record.id))
      throw new Error("The private Factory Acceptance transcript is unavailable.");
    const events: AgentStreamEvent[] = [];
    for await (const event of history) events.push(event);
    if (record.persistence && !events.some((event) => event.type === "timeline"))
      throw new ProfileSwitchError(
        "The original transcript could not be read. Restore access to the original account and retry; this thread has not changed.",
      );
    const rows: AgentTimelineRow[] = [];
    for await (const rawEvent of this.streamHistoryWithSubmissions(record, events, {
      passive: true,
    })) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (event.type === "provider_subagent") onProviderSubagent?.(event);
      if (event.type !== "timeline") continue;
      if (event.item.type === "user_message" && isSystemInjectedEnvelope(event.item.text)) continue;
      rows.push({
        seq: rows.length + 1,
        timestamp: event.timestamp ?? record.createdAt,
        item: event.item,
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
    }
    return rows;
  }

  /**
   * Moves an idle thread to another account or profile. Native sessions cannot
   * cross accounts, so the current one closes and the target starts a new one.
   * The thread keeps its id, timeline, goal, checklist, journal and questions.
   */
  switchAgentProfile(agentId: string, input: AgentProfileSwitchInput): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, () => this.switchAgentProfileInternal(agentId, input)),
    );
  }

  /**
   * Checks source eligibility and scope under the lifecycle lock. Resolves when the source could
   * switch; never contacts the target account, because provider discovery can start sessions.
   */
  previewAgentProfile(agentId: string, input: AgentProfileSwitchPreviewInput): Promise<void> {
    return this.runLifecycleMutation(agentId, async () => {
      this.assertAcceptingAgentRegistrations();
      const { existing, source } = await this.resolveProfileSwitchSource(
        agentId,
        input.storedSource,
      );
      const expectedSource =
        input.expectedSource ??
        structuredClone({
          config: source.config,
          runtimeInfo: source.runtimeInfo,
          workspaceId: source.workspaceId,
          currentModeId: existing?.currentModeId,
          features: existing?.features,
        });
      await this.checkProfileSwitchScope(input, expectedSource);
      await this.assertProfileSwitchSourceCurrent(agentId, input, expectedSource, existing);
    });
  }

  private async checkProfileSwitchScope(
    input: AgentProfileSwitchPreviewInput,
    expectedSource: NonNullable<AgentProfileSwitchInput["expectedSource"]>,
  ): Promise<void> {
    if (!input.validateScope) return;
    try {
      await input.validateScope({
        provider: expectedSource.config.provider,
        cwd: expectedSource.config.cwd,
        workspaceId: expectedSource.workspaceId,
      });
    } catch (error) {
      if (error instanceof ProfileSwitchError) throw error;
      throw new ProfileSwitchError(
        error instanceof Error ? error.message : String(error),
        "out-of-scope",
      );
    }
  }

  /** Coordinator requests and source preconditions recheck the source; app switches do not. */
  private async recheckProfileSwitchSource(
    agentId: string,
    input: AgentProfileSwitchPreviewInput,
    expectedSource: NonNullable<AgentProfileSwitchInput["expectedSource"]>,
    existing: ManagedAgent | undefined,
  ): Promise<void> {
    if (input.expectedSource === undefined && input.validateScope === undefined) return;
    await this.assertProfileSwitchSourceCurrent(agentId, input, expectedSource, existing);
  }

  private async prepareProfileSwitch(agentId: string, input: AgentProfileSwitchInput) {
    this.assertAcceptingAgentRegistrations();
    const { existing, source } = await this.resolveProfileSwitchSource(agentId, input.storedSource);
    const expectedSource =
      input.expectedSource ??
      structuredClone({
        config: source.config,
        runtimeInfo: source.runtimeInfo,
        workspaceId: source.workspaceId,
        currentModeId: existing?.currentModeId,
        features: existing?.features,
      });
    this.requireEnabledProvider(input.config.provider);
    const client = await this.requireAvailableClient({ provider: input.config.provider });
    const targetConfig = { ...input.config };
    if (targetConfig.provider !== source.config.provider) delete targetConfig.defaultModelId;
    const prepared = await this.prepareSessionConfig(targetConfig, agentId);
    if (input.preservedSettings) {
      await this.validateProfileSwitchSettings(
        expectedSource.config.provider,
        input.preservedSettings,
        prepared.storedConfig,
        client,
      );
    }
    await this.checkProfileSwitchScope(input, expectedSource);
    await this.recheckProfileSwitchSource(agentId, input, expectedSource, existing);
    return { existing, source, client, expectedSource, ...prepared };
  }

  private async assertProfileSwitchSourceCurrent(
    agentId: string,
    input: AgentProfileSwitchPreviewInput,
    expectedSource: NonNullable<AgentProfileSwitchInput["expectedSource"]>,
    existing: ManagedAgent | undefined,
  ): Promise<void> {
    const current = await this.resolveProfileSwitchSource(agentId, input.storedSource);
    if (
      input.validateScope &&
      !isDeepStrictEqual(
        {
          provider: current.stored?.provider,
          cwd: current.stored?.cwd,
          workspaceId: current.stored?.workspaceId,
        },
        {
          provider: expectedSource.config.provider,
          cwd: expectedSource.config.cwd,
          workspaceId: expectedSource.workspaceId,
        },
      )
    ) {
      throw new ProfileSwitchError(
        "The thread's scope changed. Retry the account switch.",
        "source-changed",
      );
    }
    if (
      current.existing !== existing ||
      current.source.workspaceId !== expectedSource.workspaceId ||
      !isDeepStrictEqual(current.source.config, expectedSource.config) ||
      !isDeepStrictEqual(current.source.runtimeInfo, expectedSource.runtimeInfo) ||
      current.existing?.currentModeId !== expectedSource.currentModeId ||
      !isDeepStrictEqual(current.existing?.features, expectedSource.features)
    ) {
      throw new ProfileSwitchError(
        "The thread's settings changed. Retry the account switch.",
        "source-changed",
      );
    }
  }

  async validateProfileSwitchSettings(
    sourceProvider: AgentProvider,
    preserved: NonNullable<AgentProfileSwitchInput["preservedSettings"]>,
    target: AgentSessionConfig,
    client?: AgentClient,
  ): Promise<void> {
    const sourceFamily = this.resolveProviderFamily(sourceProvider);
    if (
      sourceProvider !== target.provider &&
      (!sourceFamily || sourceFamily !== this.resolveProviderFamily(target.provider))
    ) {
      throw new ProfileSwitchError(
        "Incompatible target: permission and feature preservation across providers cannot be established.",
        "incompatible-target",
      );
    }
    const resolved = {
      modeId: target.modeId,
      thinkingOptionId: target.thinkingOptionId,
      featureValues: target.featureValues ?? {},
    };
    const expected = {
      modeId: preserved.modeId,
      thinkingOptionId: preserved.thinkingOptionId,
      featureValues: preserved.featureValues ?? {},
    };
    if (!isDeepStrictEqual(resolved, expected)) {
      throw new ProfileSwitchError(
        "Incompatible target: profile resolution changed preserved mode, thinking or feature values.",
        "incompatible-target",
      );
    }
    // Resolve the client only after family compatibility, before provider-specific admission.
    client ??= await this.requireAvailableClient({ provider: target.provider });
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: target.cwd,
      force: false,
      providerOptions: target.providerOptions,
    });
    if (
      target.modeId
        ? !catalog.modes.some((mode) => mode.id === target.modeId)
        : catalog.modes.length > 0
    ) {
      throw new ProfileSwitchError(
        "Incompatible target: the preserved permission mode is unsupported or unknown.",
        "incompatible-target",
      );
    }
    const model = target.model
      ? catalog.models.find(
          (candidate) =>
            candidate.id === target.model || candidate.aliases?.includes(target.model!),
        )
      : catalog.models.find((candidate) => candidate.isDefault);
    if (target.model && !model)
      throw new ProfileSwitchError(
        "Incompatible target: the model is not advertised.",
        "incompatible-target",
      );
    if (
      target.thinkingOptionId &&
      !model?.thinkingOptions?.some((option) => option.id === target.thinkingOptionId)
    ) {
      throw new ProfileSwitchError(
        "Incompatible target: the preserved thinking option is not advertised for this model.",
        "incompatible-target",
      );
    }
    await this.validateProfileSwitchFeatures(target, client);
  }

  private async validateProfileSwitchFeatures(
    target: AgentSessionConfig,
    client: AgentClient,
  ): Promise<void> {
    const entries = Object.entries(target.featureValues ?? {});
    const features = (await client.listFeatures?.(target)) ?? [];
    if (features.some((feature) => !Object.hasOwn(target.featureValues ?? {}, feature.id))) {
      throw new ProfileSwitchError(
        "Incompatible target: effective source feature values are unknown.",
        "unknown-setting",
      );
    }
    for (const [id, value] of entries) {
      const feature = features.find((candidate) => candidate.id === id);
      const supported =
        feature?.type === "toggle"
          ? typeof value === "boolean"
          : feature?.type === "select" &&
            typeof value === "string" &&
            feature.options.some((option) => option.id === value);
      if (!supported)
        throw new ProfileSwitchError(
          `Incompatible target: preserved feature '${id}' is unsupported.`,
          "incompatible-target",
        );
    }
  }

  private async switchAgentProfileInternal(
    agentId: string,
    input: AgentProfileSwitchInput,
  ): Promise<ManagedAgent> {
    const {
      existing,
      source,
      client,
      storedConfig,
      launchConfig,
      paseoToolPolicy,
      expectedSource,
    } = await this.prepareProfileSwitch(agentId, input);
    if (existing) await this.hydrateTimelineFromLegacyProviderHistory(existing);
    const sourceRows = input.storedSource
      ? input.storedSource.rows
      : this.timelineStore.getRows(agentId);
    const latest = source.profileSwitches?.at(-1);
    const offered =
      latest?.unconfirmedCarry?.failed && latest.marker.switchId === input.expectedSwitchId;
    if (input.recordedContextOnly && !offered)
      throw new ProfileSwitchError(
        "This offer to continue with recorded context is no longer available.",
        "carry-not-failed",
      );
    const nativeSource = input.recordedContextOnly
      ? null
      : await this.locateNativeSwitchSession({
          agentId,
          sourceProvider: source.config.provider,
          target: client,
          persistence: existing
            ? (existing.session.describePersistence() ?? existing.persistence)
            : input.storedSource?.record.persistence,
          launchEnv: existing?.launchEnv,
        });
    const launchContext = await this.buildLaunchContext(
      agentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      undefined,
      {
        reason: "create",
        purpose: "interactive",
        workspaceId: source.workspaceId,
        toolAccess: factoryOpeningToolAccess(storedConfig),
      },
    );
    const switchedAt = new Date().toISOString();
    // A carried native session keeps its own history, so it needs no recorded context; it keeps
    // the context an earlier switch recorded, which its native history does not hold.
    const planSwitch = (nativeSession: boolean): ProfileSwitchPlan => {
      // Projection merges each tool call's states, so a call is handed over once.
      const handoff =
        nativeSession || !input.carryContext
          ? null
          : buildHandoff(
              projectTimelineRows({ rows: sourceRows, mode: "projected" }).map(
                (entry) => entry.item,
              ),
              handoffBudgetChars(input.targetModels ?? [], launchConfig.model),
            );
      let instructions: string | undefined;
      if (nativeSession) instructions = readCarriedInstructions(source.config.systemPrompt);
      else if (handoff !== null) instructions = input.carryContext?.(handoff.text);
      const withInstructions = (config: AgentSessionConfig): AgentSessionConfig =>
        instructions && !config.systemPrompt?.includes(instructions)
          ? {
              ...config,
              systemPrompt: [config.systemPrompt, instructions].filter(Boolean).join("\n\n"),
            }
          : config;
      const planned = withInstructions(storedConfig);
      // Another account must confirm the carry. A profile change on the same account
      // resumes the same session, so its carry status follows the new switch.
      const unconfirmedCarry =
        planned.provider === source.config.provider ? latest?.unconfirmedCarry : {};
      return {
        storedConfig: planned,
        providerLaunchConfig: this.resolveProviderLaunchConfig(
          withInstructions(launchConfig),
          launchContext,
        ),
        record: {
          switchedAt,
          marker: {
            type: "profile_switch",
            switchId: randomUUID(),
            reason: input.reason,
            from: describeProfileEndpoint(
              source.config,
              source.runtimeInfo?.model ?? source.config.model,
            ),
            to: describeProfileEndpoint(planned, planned.model),
            carriedContextChars: handoff === null ? input.carriedContextChars : handoff.text.length,
            ...(nativeSession ? { nativeSession: true } : {}),
            ...(input.recordedContextOnly ? { carryAbandoned: true } : {}),
            ...(handoff ? { handoff: handoff.report } : {}),
          },
          ...(nativeSession && unconfirmedCarry ? { unconfirmedCarry } : {}),
        },
      };
    };
    const prepareFallback = async () => {
      const plan = planSwitch(false);
      const previousSwitchId =
        splitCarriedSwitches(source.profileSwitches).retained?.marker.switchId ?? null;
      await this.writeProfileSwitchSegment(agentId, sourceRows, previousSwitchId, plan.record);
      return plan;
    };
    // When a new session is the only plan, validate its history before closing the source.
    const plan = nativeSource ? null : await prepareFallback();

    // History and launch preparation yield. Recheck before closing the source; settings
    // setters share this lifecycle lane and resolve their session only after acquiring it.
    await this.checkProfileSwitchScope(input, expectedSource);
    await this.recheckProfileSwitchSource(agentId, input, expectedSource, existing);

    const { record } = await this.openSwitchedProfileSession({
      agentId,
      existing,
      source,
      sourceRows,
      plan,
      prepareFallback,
      native: nativeSource && { source: nativeSource, plan: planSwitch(true) },
      client,
      launchContext,
      paseoToolPolicy,
      includeStoredRows: Boolean(input.storedSource),
    });
    await this.finalizeProfileSwitch(agentId, record, source.profileSwitches);
    return this.requireAgent(agentId);
  }

  /**
   * The source's native session, when the target can carry it: the same account under another
   * profile, or another account of the same provider family, where both clients support the
   * carry. Null starts a new session, as does a session id another thread already holds on the
   * target account.
   */
  private async locateNativeSwitchSession(input: {
    agentId: string;
    sourceProvider: AgentProvider;
    target: AgentClient;
    persistence: AgentPersistenceHandle | null | undefined;
    launchEnv: Record<string, string> | undefined;
  }): Promise<NativeSessionLocation | null> {
    const { agentId, sourceProvider, target, persistence } = input;
    if (!persistence || !target.carryNativeSession || this.isPrivateFactoryAcceptance(agentId))
      return null;
    const family = this.resolveProviderFamily(sourceProvider);
    if (sourceProvider !== target.provider) {
      if (!family || family !== this.resolveProviderFamily(target.provider)) return null;
    }
    try {
      // Two threads on one native session would overwrite each other's history.
      const sessionIds = new Set([persistence.sessionId, persistence.nativeHandle]);
      for (const sessionId of sessionIds) {
        if (!sessionId) continue;
        const holders = await this.registry?.listByProviderSession(target.provider, sessionId);
        if (holders?.some((record) => record.id !== agentId)) return null;
      }
      const source = this.clients.get(sourceProvider);
      return (await source?.locateNativeSession?.(persistence, input.launchEnv)) ?? null;
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not locate the native session to carry");
      return null;
    }
  }

  /** Carries the source account's native session to the target and resumes it; null falls back. */
  private async resumeCarriedSession(input: {
    agentId: string;
    client: AgentClient;
    source: NativeSessionLocation;
    providerLaunchConfig: AgentSessionConfig;
    launchContext: AgentLaunchContext;
  }): Promise<AgentSession | null> {
    const { client, launchContext } = input;
    try {
      const handle = await client.carryNativeSession?.(input.source, launchContext.env);
      if (!handle) return null;
      return await client.resumeSession(handle, input.providerLaunchConfig, launchContext);
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: input.agentId },
        "Could not carry the native session; switching with recorded context",
      );
      return null;
    }
  }

  private async writeProfileSwitchSegment(
    agentId: string,
    sourceRows: AgentTimelineRow[],
    previousSwitchId: string | null,
    record: ProfileSwitchRecord,
  ): Promise<void> {
    try {
      await this.requireRegistry().switchHistory.writeSegment(agentId, {
        switchId: record.marker.switchId,
        previousSwitchId,
        events: selectSwitchSegmentEvents(sourceRows, previousSwitchId, record),
        maxBytes: SWITCH_SEGMENT_MAX_BYTES,
      });
    } catch (error) {
      if (!(error instanceof SwitchHistoryTooLargeError)) throw error;
      throw new ProfileSwitchError(
        "This thread's history since its last switch is too large to switch accounts safely. Start a new task instead; this thread has not changed.",
      );
    }
  }

  private async openSwitchedProfileSession(params: {
    agentId: string;
    existing: LiveManagedAgent | undefined;
    source: Awaited<ReturnType<AgentManager["resolveProfileSwitchSource"]>>["source"];
    sourceRows: AgentTimelineRow[];
    plan: ProfileSwitchPlan | null;
    prepareFallback(): Promise<ProfileSwitchPlan>;
    /** A native carry retains the history itself; only a declined carry needs the fallback. */
    native: { source: NativeSessionLocation; plan: ProfileSwitchPlan } | null;
    client: AgentClient;
    launchContext: AgentLaunchContext;
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    includeStoredRows: boolean;
  }): Promise<ProfileSwitchPlan> {
    const {
      agentId,
      existing,
      source,
      sourceRows,
      native,
      client,
      launchContext,
      paseoToolPolicy,
      includeStoredRows,
    } = params;
    let plan = params.plan;
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    let session: AgentSession | undefined;
    let closedExisting: ManagedAgentClosed | undefined;
    let handedToRegistration = false;
    try {
      if (existing) {
        await this.closeReloadedSession(existing.session, agentId);
        await this.drainSessionEvents(agentId);
        this.cancelRunningProviderSubagents(agentId);
        closedExisting = this.prepareAgentForClosure(existing, "agent switched profile");
        await this.persistSnapshot(closedExisting);
      }
      this.assertAcceptingAgentRegistrations();

      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      await this.awaitProviderStart(client.provider);
      if (native) {
        // The source session is closed, so its native history is complete when it is carried.
        const resumed = await this.resumeCarriedSession({
          agentId,
          client,
          source: native.source,
          providerLaunchConfig: native.plan.providerLaunchConfig,
          launchContext,
        });
        if (resumed) {
          session = resumed;
          plan = native.plan;
        }
      }
      plan ??= await params.prepareFallback();
      session ??= await client.createSession(plan.providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(session, plan.providerLaunchConfig, launchContext);
      this.assertAcceptingAgentRegistrations();

      const { storedConfig, record } = plan;
      handedToRegistration = true;
      delete storedConfig.usageLimitHold;
      await this.registerSession(session, storedConfig, agentId, {
        labels: source.labels,
        workspaceId: source.workspaceId,
        owner: source.owner,
        createdByAgentId: source.createdByAgentId,
        createdAt: source.createdAt,
        updatedAt: closedExisting ? this.replacementUpdatedAt(closedExisting) : source.updatedAt,
        lastUserMessageAt: source.lastUserMessageAt,
        historyPrimed: true,
        ...(includeStoredRows ? { timelineRows: sourceRows } : {}),
        attention: source.attention,
        restoring: true,
        profileSwitches: [...(source.profileSwitches ?? []).map(withoutUnconfirmedCarry), record],
      });
      return plan;
    } catch (error) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
      }
      throw error;
    } finally {
      if (!handedToRegistration) {
        if (hadPreviousPaseoToolPolicy) {
          this.paseoToolPolicies.set(agentId, previousPaseoToolPolicy);
        } else {
          this.paseoToolPolicies.delete(agentId);
        }
        if (session) {
          await this.closeUnregisteredSession(session);
        }
      }
    }
  }

  private async finalizeProfileSwitch(
    agentId: string,
    record: ProfileSwitchRecord,
    previousSwitches: ProfileSwitchRecord[] | undefined,
  ): Promise<void> {
    await this.appendTimelineItem(agentId, record.marker);
    const switches = [...(previousSwitches ?? []), record];
    const { switchHistory } = this.requireRegistry();
    // Only switches that started a new native session retain history.
    const kept = switches
      .filter((entry) => !entry.marker.nativeSession)
      .map((entry) => entry.marker.switchId);
    if (record.marker.nativeSession) {
      // An older daemon replays only the chain ending at the latest switch's segment. This one
      // holds just the carried markers and links to the retained chain, so earlier history
      // still shows there; this daemon reads the retained chain directly.
      const { retained, carried } = splitCarriedSwitches(switches);
      await switchHistory
        .writeSegment(agentId, {
          switchId: record.marker.switchId,
          previousSwitchId: retained?.marker.switchId ?? null,
          events: carried.map((entry) => ({ timestamp: entry.switchedAt, item: entry.marker })),
        })
        .then(
          () => kept.push(record.marker.switchId),
          (error: unknown) => {
            this.logger.warn({ err: error, agentId }, "Failed to link a carried switch's history");
          },
        );
    }
    await switchHistory.pruneUnreferenced(agentId, kept).catch((error: unknown) => {
      this.logger.warn({ err: error, agentId }, "Failed to prune superseded switch history");
    });
    this.accountQuotaGate?.clearWaitingAgent(agentId);
    this.messageQueueControl?.wake(agentId);
    this.logger.info(
      { agentId, from: record.marker.from.provider, to: record.marker.to.provider },
      "agent.profile.switched",
    );
  }

  /** Model output on a session whose carry is unconfirmed, noted until its turn ends. */
  private noteCarriedTurnOutput(agent: ActiveManagedAgent, item: AgentTimelineItem): void {
    if (!agent.profileSwitches?.at(-1)?.unconfirmedCarry) return;
    const fromModel =
      item.type === "assistant_message" ||
      item.type === "reasoning" ||
      (item.type === "tool_call" && !item.agentMessage);
    if (fromModel) this.carriedTurnOutput.add(agent.id);
  }

  /**
   * A completed turn with model output shows that the target account accepts the session a
   * switch carried. A command the provider answers locally reports no output tokens and shows
   * nothing; without a token count, a message, reasoning or tool call from the turn counts.
   */
  private confirmCarriedSession(agent: ActiveManagedAgent, usage: AgentUsage | undefined): void {
    const produced = this.carriedTurnOutput.delete(agent.id);
    const switches = agent.profileSwitches ?? [];
    const latest = switches.at(-1);
    if (!latest?.unconfirmedCarry) return;
    const outputTokens = usage?.outputTokens;
    if (outputTokens === undefined ? !produced : outputTokens <= 0) return;
    agent.profileSwitches = [...switches.slice(0, -1), withoutUnconfirmedCarry(latest)];
    this.enqueueBackgroundPersist(agent);
    this.emitState(agent, { persist: false });
  }

  /**
   * Records that a turn failed on a carried session before any turn completed there. The
   * session, the queue and the history stay as they are: the failure may be the account refusing
   * the conversation or anything else, so the owner decides whether to continue with recorded
   * context. A usage stop, a provider outage and the owner's stop already explain themselves.
   */
  private noteCarriedTurnFailure(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
  ): void {
    this.carriedTurnOutput.delete(agent.id);
    const switches = agent.profileSwitches ?? [];
    const latest = switches.at(-1);
    if (
      !latest?.unconfirmedCarry ||
      latest.unconfirmedCarry.failed ||
      event.code === "quota_exhausted" ||
      event.code === "provider_unavailable" ||
      this.pendingCancellations.has(agent.id)
    )
      return;
    agent.profileSwitches = [
      ...switches.slice(0, -1),
      { ...latest, unconfirmedCarry: { failed: true } },
    ];
    this.enqueueBackgroundPersist(agent);
    this.emitState(agent, { persist: false });
  }

  private async resolveProfileSwitchSource(
    agentId: string,
    storedSource: AgentProfileSwitchPreviewInput["storedSource"],
  ) {
    const existing = this.agents.get(agentId);
    const stored = await this.requireRegistry().get(agentId);
    if (stored?.archivedAt)
      throw new ProfileSwitchError("Restore this thread before switching accounts.", "archived");
    if (!existing && !storedSource)
      throw new ProfileSwitchError("Reload this thread before switching accounts.", "not-loaded");
    if (storedSource && !isDeepStrictEqual(stored, storedSource.record))
      throw new ProfileSwitchError(
        "The thread changed during recovery. Retry to read its latest state.",
        "source-changed",
      );
    const source = existing ?? this.profileSwitchSource(storedSource?.record);
    const isBusy = this.hasInFlightRun(agentId) || (existing?.pendingPermissions.size ?? 0) > 0;
    if (isBusy)
      throw new ProfileSwitchError(
        "Wait for the current turn and any permission requests to finish before switching.",
        "busy",
      );
    if (source.internal || source.config.controllerExecutionId)
      throw new ProfileSwitchError(
        "This thread is managed by Vorteo and cannot switch accounts.",
        "managed",
      );
    return { existing, source, stored };
  }

  private profileSwitchSource(record: StoredAgentRecord | undefined) {
    if (!record)
      throw new ProfileSwitchError("The source thread is missing. Reload and retry.", "not-found");
    return {
      config: { ...buildStoredAgentConfig(record), title: record.title ?? undefined },
      runtimeInfo: undefined,
      internal: record.internal,
      workspaceId: record.workspaceId,
      owner: record.owner,
      createdByAgentId: record.createdByAgentId,
      labels: record.labels,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
      lastUserMessageAt: record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null,
      attention: extractAttention(record),
      profileSwitches: record.profileSwitches,
    };
  }

  private async closeReloadedSession(session: AgentSession, agentId: string): Promise<void> {
    let operation = this.reloadedSessionCloses.get(session);
    if (!operation) {
      operation = session.close();
      this.reloadedSessionCloses.set(session, operation);
      // Keep pending closes across request timeouts; a retry must await the same release.
      void operation.catch(() => this.reloadedSessionCloses.delete(session));
    }
    const result = await this.waitWithTimeout({
      operation,
      timeoutMs: this.rescueTimeouts.reloadSessionCloseMs,
      onLateError: (error) => {
        this.logger.warn(
          { err: error, agentId },
          "Previous session close failed after refresh timeout",
        );
      },
    });
    if (result === "timed_out") {
      throw new Error("Timed out closing previous session during refresh");
    }
  }

  private async waitWithTimeout(options: TimeoutOptions): Promise<TimeoutResult> {
    let didTimeOut = false;
    let timer: NodeJS.Timeout | null = null;
    const operation = options.operation
      .then((): TimeoutResult => "completed")
      .catch((error) => {
        if (didTimeOut) {
          options.onLateError?.(error);
          return "timed_out" as const;
        }
        throw error;
      });

    try {
      return await Promise.race([
        operation,
        new Promise<TimeoutResult>((resolvePromise) => {
          timer = setTimeout(() => {
            didTimeOut = true;
            resolvePromise("timed_out");
          }, options.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * The archived snapshot of an internal agent, for a while after archive.
   * Null once it has expired or was never an internal agent.
   */
  getRetiredInternalAgent(agentId: string): RetiredInternalAgent | null {
    const entry = this.retiredInternalAgents.get(agentId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.retiredInternalAgents.delete(agentId);
      return null;
    }
    return { record: entry.record, lastMessage: entry.lastMessage };
  }

  private retireInternalAgent(entry: RetiredInternalAgent): void {
    const now = Date.now();
    for (const [agentId, retired] of this.retiredInternalAgents) {
      if (retired.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
      }
    }
    while (this.retiredInternalAgents.size >= RETIRED_INTERNAL_AGENT_LIMIT) {
      const oldest = this.retiredInternalAgents.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.retiredInternalAgents.delete(oldest);
    }
    this.retiredInternalAgents.set(entry.record.id, {
      ...entry,
      expiresAt: now + RETIRED_INTERNAL_AGENT_TTL_MS,
    });
  }

  /** Capture runtime capabilities without handing lifecycle ownership to the collector. */
  getRuntimeCleanupCandidates(): RuntimeCleanupCandidate[] {
    if (!this.registry) return [];
    const candidates: RuntimeCleanupCandidate[] = [];
    for (const agent of this.agents.values()) {
      const updatedAt = agent.updatedAt;
      let identity = this.runtimeCleanupIdentities.get(agent.session);
      if (!identity) {
        identity = Object.freeze({});
        this.runtimeCleanupIdentities.set(agent.session, identity);
      }
      const isEligible = () =>
        this.agents.get(agent.id) === agent &&
        agent.updatedAt === updatedAt &&
        this.runtimeHasNoPendingWork(agent);
      candidates.push({
        identity,
        agentId: agent.id,
        parentAgentId: getParentAgentIdFromLabels(agent.labels) ?? undefined,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? null,
        lastActivityAt: updatedAt.getTime(),
        isEligible,
        canStopRuntime: agent.session.canStopRuntime?.bind(agent.session),
        closeIfEligible: async (revalidate) => {
          if (!agent.persistence?.sessionId) return false;
          // The collector cannot infer delivery or restart custody from provider idleness.
          const queue = await this.messageQueueControl?.read?.(agent.id);
          if (
            !queue ||
            queue.paused ||
            queue.items.length > 0 ||
            queue.deliveryError ||
            (await this.messageQueueControl?.restartContinuationHeld?.(agent.id))
          )
            return false;
          // Block prompt admission before entering the close lane. A skipped close also
          // releases this barrier, so the waiting prompt keeps the existing runtime.
          this.collectingRuntimes.add(agent.id);
          try {
            return await this.runLifecycleMutation(agent.id, () =>
              this.closeAgentRuntime(agent.id, () => isEligible() && revalidate()),
            );
          } finally {
            this.collectingRuntimes.delete(agent.id);
          }
        },
      });
    }
    return candidates;
  }

  private runtimeHasNoPendingWork(agent: LiveManagedAgent): boolean {
    return (
      agent.lifecycle === "idle" &&
      !this.isRestartDraining() &&
      !hasQuotaOrControllerHold(agent.config) &&
      !hasLiveGoal(agent.session) &&
      !this.controllerSessions.has(agent.id) &&
      !agent.owner &&
      !agent.queueGoalHold &&
      !hasArmedFinishNotification(this, agent.id) &&
      !agent.internal &&
      agent.activeForegroundTurnId === null &&
      !this.runs.hasRun(agent.id) &&
      !agent.pendingReplacement &&
      agent.pendingPermissions.size === 0 &&
      agent.inFlightPermissionResponses.size === 0 &&
      (this.collectingRuntimes.has(agent.id) || !this.lifecycleMutationTails.has(agent.id)) &&
      !this.foregroundMutationTails.has(agent.id) &&
      !this.sessionEventTails.has(agent.id) &&
      !this.providerSubagents.list(agent.id).some((child) => child.status === "running")
    );
  }

  closeAgent(agentId: string, options?: { onlyIfIdle: boolean }): Promise<void> {
    const existing = this.inFlightAgentCloses.get(agentId);
    if (existing) {
      if (options?.onlyIfIdle)
        return Promise.reject(new Error("An explicit close is already in progress."));
      return existing;
    }

    const close = this.runLifecycleMutation(agentId, async () => {
      // A preceding reload or archive may already have closed the durable agent.
      if (this.agents.has(agentId)) await this.closeAgentRuntime(agentId, options?.onlyIfIdle);
    });
    // Automatic refusals must not become the result of an ordinary explicit close.
    if (options?.onlyIfIdle) return close;
    this.inFlightAgentCloses.set(agentId, close);
    const clearClose = () => {
      if (this.inFlightAgentCloses.get(agentId) === close) {
        this.inFlightAgentCloses.delete(agentId);
      }
    };
    void close.then(clearClose, clearClose);
    return close;
  }

  async closeFactoryDeliveryAgent(
    agentId: string,
    binding: { projectId: string; workspaceId: string; account: string },
    settle: (detach?: () => Promise<void>) => Promise<boolean>,
  ): Promise<boolean> {
    if (this.automaticCloses.has(agentId)) return false;
    this.automaticCloses.add(agentId);
    try {
      return await this.runLifecycleMutation(agentId, async () => {
        const agent = this.agents.get(agentId);
        if (
          !agent?.session.isDurablyHosted ||
          this.factoryProjects.get(agentId) !== binding.projectId ||
          agent.workspaceId !== binding.workspaceId ||
          agent.provider !== binding.account ||
          agent.config.factoryCodexBoundary !== "no-tool-effects"
        )
          return false;
        return this.closeAgentRuntime(agentId, undefined, async () => {
          if (!agent.session.isDurablyHosted?.()) return settle();
          if (!agent.session.detach || !(await agent.session.canStopRuntime?.())) return false;
          if (this.hasInFlightRun(agentId) || agent.activeTurnId || agent.pendingPermissions.size)
            return false;
          return settle(() => agent.session.detach!());
        });
      });
    } finally {
      this.automaticCloses.delete(agentId);
    }
  }

  /**
   * Closes an idle agent's provider session so its process exits; the agent reopens on demand
   * the way an unloaded agent does after a restart. Leaves the agent loaded, returning false,
   * whenever something still relies on the live session or the agent changed since the caller
   * observed it idle.
   */
  async releaseIdleSession(agentId: string, expected?: IdleSessionObservation): Promise<boolean> {
    const queue = this.messageQueueControl;
    if (this.automaticCloses.has(agentId)) return false;
    if (!queue?.read || !this.isIdleReleasable(agentId, expected)) return false;
    const snapshot = await queue.read(agentId);
    const queueBusy =
      snapshot.paused || snapshot.items.length > 0 || Boolean(snapshot.deliveryError);
    if (queueBusy || (await queue.restartContinuationHeld?.(agentId))) return false;
    // Final check, then reserve the agent in the same synchronous step. Run admission
    // (streamAgent, queued delivery) refuses an agent with a reserved run, so no turn can start
    // on a session while it closes; a refused queue item is delivered after the agent reopens.
    if (!this.isIdleReleasable(agentId, expected)) return false;
    // The marker, unlike the reservation, cannot be settled by a Stop or a replacement's
    // cancellation timeout, so admission stays closed until the close itself settles.
    this.automaticCloses.add(agentId);
    const reservation = this.runs.createPendingRun(agentId);
    const hosted = Boolean(this.agents.get(agentId)?.session?.isDurablyHosted?.());
    try {
      // The host additionally refuses atomically if its session is no longer idle.
      await this.closeAgent(agentId, hosted ? { onlyIfIdle: true } : undefined);
      return true;
    } catch (error) {
      if (!hosted) throw error;
      return false;
    } finally {
      // A completed close clears the agent's runs; otherwise drop only our own reservation.
      if (this.runs.getRun(agentId) === reservation) this.runs.clearAgentRun(agentId);
      this.automaticCloses.delete(agentId);
    }
  }

  /**
   * True while an automatic release (idle release, hosted upgrade release, runtime collector)
   * emits this agent's closed state. Subscribers run synchronously inside that emit.
   */
  isReleasingRuntime(agentId: string): boolean {
    return this.releasingRuntimes.has(agentId);
  }

  private isIdleReleasable(agentId: string, expected?: IdleSessionObservation): boolean {
    const agent = this.agents.get(agentId);
    if (!agent?.session || agent.lifecycle !== "idle" || agent.internal) return false;
    // A newer update or a reopened session restarts the idle period the caller measured.
    if (expected && !matchesIdleObservation(agent, expected)) return false;
    if (this.isRestartDraining() || this.inFlightAgentCloses.has(agentId)) return false;
    if (this.lifecycleMutationTails.has(agentId) || this.hasInFlightRun(agentId)) return false;
    const awaitingPermission =
      agent.pendingPermissions.size > 0 || agent.inFlightPermissionResponses.size > 0;
    if (agent.activeTurnId || awaitingPermission || agent.pendingReplacement) return false;
    if (this.controllerSessions.has(agentId) || agent.owner || agent.queueGoalHold) return false;
    // Closing a watched child would send its caller a "was closed" notification.
    if (hasArmedFinishNotification(this, agentId)) return false;
    return !hasQuotaOrControllerHold(agent.config) && !hasLiveGoal(agent.session);
  }

  private async stopAgentSession(
    agent: LiveManagedAgent,
    onlyIfIdle: boolean,
    settleFactoryClose?: () => Promise<boolean>,
  ) {
    if (settleFactoryClose) return settleFactoryClose();
    if (onlyIfIdle) {
      if (!agent.session.isDurablyHosted?.() || !agent.session.closeIfIdle)
        throw new Error("Hosted conditional idle close is unavailable.");
      await agent.session.closeIfIdle();
    } else {
      await agent.session.close();
    }
    return true;
  }

  private async closeAgentRuntime(
    agentId: string,
    condition?: boolean | (() => boolean),
    settleFactoryClose?: () => Promise<boolean>,
  ): Promise<boolean> {
    const onlyIfIdle = condition === true;
    const canClose = typeof condition === "function" ? condition : undefined;
    const agent = this.requireAgent(agentId);
    await this.assertControllerSettled(agent);
    this.logger.trace(
      {
        agentId,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
      },
      "agent.manager.close.start",
    );
    await this.drainSessionEvents(agentId);
    if (canClose && !canClose()) return false;
    // Retain ownership until shutdown succeeds. A failed close may still own a
    // native writer, so publishing a resumable closed snapshot would orphan it.
    if (!(await this.stopAgentSession(agent, onlyIfIdle, settleFactoryClose))) return false;
    this.cancelRunningProviderSubagents(agentId);
    const closedAgent = this.prepareAgentForClosure(agent, "agent closed");
    // Kept, a native thread's partial timeline (its history read failed or never ran) would
    // register as primed on the next resume, skip hydration and then pass as complete to saved
    // reads. Its rows are in the transcript, so dropping it makes that resume hydrate. Threads
    // without a native session keep theirs: it is their only copy (6531c0a6d).
    if (!agent.historyPrimed && agent.persistence?.sessionId) this.timelineStore.delete(agentId);

    let persistError: unknown;
    try {
      await this.persistSnapshot(closedAgent);
    } catch (error) {
      persistError = error;
    }
    this.detachPluginTools(agentId);
    // Idle release, the hosted upgrade release and the runtime collector close a runtime that
    // reopens on demand. Watchers must not take that close as the agent's end.
    const automatic = condition !== undefined || this.automaticCloses.has(agentId);
    if (automatic) this.releasingRuntimes.add(agentId);
    try {
      this.emitClosedAgent(closedAgent, { persist: false });
    } finally {
      this.releasingRuntimes.delete(agentId);
    }
    this.logger.trace(
      {
        agentId,
        provider: closedAgent.provider,
        sessionId: closedAgent.persistence?.sessionId ?? undefined,
      },
      "agent.manager.close.complete",
    );

    if (persistError !== undefined) {
      throw persistError;
    }
    this.controllerSessions.delete(agentId);
    return true;
  }

  private cancelRunningProviderSubagents(parentAgentId: string): void {
    for (const subagent of this.providerSubagents.list(parentAgentId)) {
      if (subagent.status !== "running") {
        continue;
      }
      const event = this.providerSubagents.apply(parentAgentId, subagent.provider, {
        type: "upsert",
        id: subagent.id,
        status: "canceled",
      });
      this.dispatch({ type: "provider_subagent", event });
    }
  }

  async assertAgentArchiveAllowed(agentId: string): Promise<void> {
    const live = this.getAgent(agentId);
    const agent = live ?? (await this.registry?.get(agentId));
    // Running is judged only here, before archive cancels the run, so a refusal
    // never follows a cancellation. Later checks repeat the workspace rules.
    const running = live ? live.lifecycle === "running" || this.runs.hasRun(agentId) : false;
    if (agent?.workspaceId) await this.assertThreadArchive(agent.workspaceId, agentId, running);
  }

  private async assertThreadArchive(
    workspaceId: string,
    agentId: string,
    running = false,
  ): Promise<void> {
    if (this.assertThreadArchiveAllowed)
      return this.assertThreadArchiveAllowed({ workspaceId, agentId, running });
    await this.assertWorkspaceArchiveAllowed?.(workspaceId);
  }

  async archiveAgent(agentId: string): Promise<{ archivedAt: string }> {
    const agent = this.requireAgent(agentId);
    if (agent.workspaceId) await this.assertThreadArchive(agent.workspaceId, agentId);
    await this.messageQueueControl?.pause(agentId);
    return this.runLifecycleMutation(agentId, () => this.archiveAgentUnlocked(agentId));
  }

  private async archiveAgentUnlocked(
    agentId: string,
    requestedArchivedAt?: string,
  ): Promise<{ archivedAt: string }> {
    const agent = this.requireAgent(agentId);
    if (agent.workspaceId) await this.assertThreadArchive(agent.workspaceId, agentId);
    await this.assertControllerSettled(agent);
    if (agent.internal) {
      // Nothing about an internal agent is on disk, and archiving must not put
      // it there. Its final snapshot is kept in memory for a while (see
      // getRetiredInternalAgent); the runtime is closed and the committed
      // timeline dropped, so `getAgent` returns null from here on.
      const archivedAt = requestedArchivedAt ?? new Date().toISOString();
      const lastMessage = await this.getLastAssistantMessage(agentId);
      const record = buildArchivedAgentRecord(
        toStoredAgentRecord(agent, { title: agent.config.title ?? null, internal: true }),
        { archivedAt, updatedAt: archivedAt },
      );
      await this.closeAgentRuntime(agentId);
      await this.deleteAgentState(agentId);
      this.retireInternalAgent({ record, lastMessage });
      await this.cascadeArchiveChildren(record);
      return { archivedAt };
    }
    if (!this.registry) {
      throw new Error("Agent storage is not configured");
    }

    await this.registry.applySnapshot(agent, {
      internal: agent.internal,
    });
    const stored = await this.registry.get(agentId);
    if (!stored) {
      throw new Error(`Agent ${agentId} not found in storage after snapshot`);
    }

    const { archivedAt } = await this.markRecordArchived(stored, requestedArchivedAt);
    agent.updatedAt = new Date(archivedAt);
    await this.closeAgentRuntime(agentId);
    await this.syncNativeArchiveState(stored.provider, stored.persistence, "archive");
    this.discardRetainedAgentState(agentId);

    await this.cascadeArchiveChildren(stored);

    return { archivedAt };
  }

  // Children created via the MCP `create_agent` tool carry the parent-agent-id
  // label pointing back at the caller. Archiving the parent cascades to those
  // children so subagent fleets don't outlive their orchestrator. Detached
  // handoff agents omit this label, so they stand outside the cascade.
  private async cascadeArchiveChildren(
    parent: Pick<StoredAgentRecord, "id" | "workspaceId">,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) {
      return;
    }
    const parentAgentId = parent.id;
    const records = await registry.list();
    for (const record of records) {
      if (record.archivedAt) {
        continue;
      }
      if (record.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      const child = await registry.get(record.id);
      if (!child || child.archivedAt || child.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const currentChild = await registry.get(child.id);
        if (
          !currentChild ||
          currentChild.archivedAt ||
          currentChild.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId
        ) {
          return;
        }
        if (shouldDetachFromArchivedParent(parent, currentChild)) {
          await this.detachAgentUnlocked(currentChild.id);
        } else if (this.agents.has(currentChild.id)) {
          await this.archiveAgentUnlocked(currentChild.id);
        } else {
          await this.archiveSnapshotUnlocked(currentChild.id, new Date().toISOString());
        }
      });
    }
    // Internal children never reach storage, so the scan above cannot see them.
    // They have no tab to keep open and no listing to detach into, so they
    // always archive with the parent.
    for (const child of Array.from(this.agents.values())) {
      if (!child.internal || getParentAgentIdFromLabels(child.labels) !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const current = this.agents.get(child.id);
        if (!current || getParentAgentIdFromLabels(current.labels) !== parentAgentId) {
          return;
        }
        await this.archiveAgentUnlocked(current.id);
      });
    }
  }

  private async markRecordArchived(
    record: StoredAgentRecord,
    archivedAt = new Date().toISOString(),
  ): Promise<ArchivedStoredAgentRecord> {
    const archivedRecord = await this.persistArchivedRecord(record, {
      archivedAt,
      updatedAt: archivedAt,
    });

    if (this.agents.has(record.id)) {
      this.notifyAgentState(record.id);
    } else if (!archivedRecord.internal) {
      this.dispatchStoredAgentState(archivedRecord);
    }

    await this.fireAgentArchived(record.id);

    return archivedRecord;
  }

  private async persistArchivedRecord(
    record: StoredAgentRecord,
    options: { archivedAt: string; updatedAt?: string },
  ): Promise<ArchivedStoredAgentRecord> {
    const archivedRecord = buildArchivedAgentRecord(record, options);
    await this.requireRegistry().upsert(archivedRecord);
    if (!record.archivedAt && !record.internal) {
      this.pluginLifecycle?.emit("agent.archive.after", {
        agent: describeHookAgent(archivedRecord),
        archivedAt: archivedRecord.archivedAt,
      });
    }
    return archivedRecord;
  }

  private async fireAgentArchived(agentId: string): Promise<void> {
    const callback = this.onAgentArchived;
    if (!callback) {
      return;
    }
    try {
      await callback(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "onAgentArchived callback failed");
    }
  }

  private dispatchStoredAgentState(record: StoredAgentRecord): void {
    const updatedAt = new Date(record.updatedAt);
    const attention = extractAttention(record);
    this.dispatch({
      type: "agent_state",
      agent: {
        id: record.id,
        provider: record.provider,
        cwd: record.cwd,
        workspaceId: record.workspaceId,
        owner: record.owner,
        createdByAgentId: record.createdByAgentId,
        session: null,
        capabilities: STORED_AGENT_CAPABILITIES,
        config: buildStoredAgentConfig(record),
        runtimeInfo: undefined,
        lifecycle: "closed",
        backgroundWork: this.readClosedBackgroundWork(record),
        createdAt: new Date(record.createdAt),
        updatedAt,
        availableModes: [],
        features: record.features,
        currentModeId: record.lastModeId ?? null,
        pendingPermissions: new Map(
          pendingCodexAsyncQuestions(record.persistence).map((request) => [request.id, request]),
        ),
        bufferedPermissionResolutions: new Map(),
        inFlightPermissionResponses: new Set(),
        pendingReplacement: false,
        activeForegroundTurnId: null,
        activeTurnId: null,
        activeTurnStartedAt: null,
        foregroundTurnWaiters: new Set(),
        finalizedForegroundTurnIds: new Set(),
        unsubscribeSession: null,
        persistence: record.persistence ?? null,
        historyPrimed: true,
        lastUserMessageAt: record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null,
        lastUsage: restoreStoredUsage(record),
        lastError: record.lastError ?? undefined,
        attention,
        internal: record.internal,
        labels: record.labels,
      },
    });
  }

  /** Inside the agent's lane: transparently reopens a retired plugin session before applying config. */
  private async withLiveInteractiveSessionUnlocked<T>(
    agentId: string,
    operation: (agent: ActiveManagedAgent) => Promise<T>,
  ): Promise<T> {
    const pendingCancellation = this.pendingCancellations.get(agentId);
    if (pendingCancellation) {
      await this.waitWithTimeout({
        operation: pendingCancellation.then(
          () => undefined,
          () => undefined,
        ),
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
      });
    }
    const agent = this.requireSessionAgent(agentId);
    try {
      return await operation(agent);
    } catch (error) {
      if (!isStaleProviderSessionError(error)) throw error;
      await this.runs.getPendingRun(agentId)?.settledPromise.catch(() => undefined);
      if (this.hasInFlightRun(agentId)) throw error;
      await this.trackAgentRegistrationOperation(this.reloadAgentSessionInternal(agentId));
      return await operation(this.requireSessionAgent(agentId));
    }
  }

  async setAgentMode(agentId: string, modeId: string): Promise<AgentProviderNotice | null> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        const factoryRunner = this.factoryProjects.has(agentId)
          ? await this.factoryHostRunner(agentId, agent.workspaceId)
          : null;
        if (factoryRunner) this.assertFactoryHostRunner(factoryRunner, agent.config, modeId);
        const notice = (await agent.session.setMode(modeId)) ?? null;
        await this.drainSessionEvents(agentId);
        const currentMode = (await agent.session.getCurrentMode()) ?? modeId;
        agent.config.modeId = currentMode ?? undefined;
        agent.currentModeId = currentMode;
        // Update runtimeInfo to reflect the new mode
        if (agent.runtimeInfo) {
          agent.runtimeInfo = { ...agent.runtimeInfo, modeId: currentMode };
        }
        this.touchUpdatedAt(agent);
        this.emitState(agent);
        return notice;
      }),
    );
  }

  /** Null when the agent's provider does not report a context breakdown. */
  async readContextBreakdown(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-context").AgentContextBreakdown | null> {
    const agent = this.requireSessionAgent(agentId);
    return (await agent.session.getContextBreakdown?.()) ?? null;
  }

  /**
   * Automatic recovery never opens an unloaded provider: resumeSession may execute
   * native goal work before the manager can read its authority. Manual loading is unchanged.
   */
  async startRestartRecovery(
    agentId: string,
    prompt: string,
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    const registry = this.registry;
    const queue = this.messageQueueControl;
    if (!registry || !queue?.withIdleQueue) return null;
    // Warm durable state before taking lanes. Never use this detached read as a permit.
    await registry.get(agentId);
    return this.runForegroundMutation(agentId, (foregroundAllowsStart) =>
      this.withQueueGoalMutation(agentId, async (goalAllowsStart) => {
        const agent = this.agents.get(agentId);
        if (!agent?.session || agent.session.supportsAutomaticRecoveryDispatch !== true)
          return null;
        const session = agent.session;
        const config = agent.config;
        const configSnapshot = structuredClone(config);
        const storedConfigSnapshot = structuredClone(registry.getLoadedRecord(agentId)?.config);
        const sharedConfig = this.getSharedProviderConfig?.();
        let reservedRun: PendingForegroundRun | null = null;
        const durableStateAllowsRecovery = () => {
          const record = registry.getLoadedRecord(agentId);
          if (
            !record ||
            record.archivedAt ||
            record.internal ||
            record.owner ||
            record.queueGoalHold
          )
            return false;
          if (
            !isDeepStrictEqual(record.config, storedConfigSnapshot) ||
            !isDeepStrictEqual(agent.config, configSnapshot) ||
            this.getSharedProviderConfig?.() !== sharedConfig
          )
            return false;
          if (
            record.config?.quotaPausedAt ||
            record.config?.quotaReserve ||
            (record.config?.usageLimitHold && !record.config.usageLimitHold.releasedAt)
          )
            return false;
          return true;
        };
        const lanesAllowRecovery = () => {
          if (
            !foregroundAllowsStart() ||
            !goalAllowsStart() ||
            !this.acceptingAgentRegistrations ||
            this.isRestartDraining() ||
            this.collectingRuntimes.has(agentId) ||
            this.automaticCloses.has(agentId) ||
            this.stoppedRestartContinuations.has(agentId)
          )
            return false;
          return true;
        };
        const runtimeAllowsRecovery = () => {
          if (
            this.agents.get(agentId) !== agent ||
            agent.session !== session ||
            agent.config !== config ||
            agent.lifecycle !== "idle" ||
            agent.activeTurnId ||
            agent.queueGoalHold ||
            agent.owner ||
            agent.pendingPermissions.size ||
            agent.inFlightPermissionResponses.size ||
            hasQuotaOrControllerHold(config) ||
            config.quotaReserve ||
            this.controllerSessions.has(agentId) ||
            session.supportsAutomaticRecoveryDispatch !== true
          )
            return false;
          const run = this.runs.getPendingRun(agentId);
          if (reservedRun ? run !== reservedRun || reservedRun.settled : this.runs.hasRun(agentId))
            return false;
          return true;
        };
        const goalAllowsRecovery = () => {
          const state = session.goals?.state;
          if (
            state &&
            (state.status !== "ready" ||
              state.queueContinuationHeld ||
              state.restartContinuationHeld ||
              (state.goal &&
                (state.goal.status !== "active" ||
                  (state.goal.tokenBudget !== null &&
                    state.goal.tokensUsed >= state.goal.tokenBudget))))
          )
            return false;
          return true;
        };
        const eligible = () =>
          durableStateAllowsRecovery() &&
          lanesAllowRecovery() &&
          runtimeAllowsRecovery() &&
          goalAllowsRecovery();
        if (!eligible()) return null;
        if (session.goals) await this.readAgentGoal(agentId);
        if (!eligible()) return null;
        const dispatchWhenQueueIdle = async (queueAllowsStart: () => boolean) => {
          const permit = {
            assertValidForDispatch: () => {
              if (!eligible() || !queueAllowsStart())
                throw new Error("Automatic recovery admission changed before native dispatch.");
              this.assertQuotaNotPaused(agentId);
            },
          };
          if (!eligible() || !queueAllowsStart()) return null;
          // No await between the final check and synchronous run reservation. Keep
          // all lanes until startTurn acknowledges; later mutations invalidate this permit.
          const stream = this.streamAgent(agentId, prompt, {
            origin: "agent",
            automaticRecoveryPermit: permit,
          });
          reservedRun = this.runs.getPendingRun(agentId) ?? null;
          const first = await stream.next();
          return (async function* () {
            if (!first.done) yield first.value;
            yield* stream;
          })();
        };
        return queue.withIdleQueue!(agentId, dispatchWhenQueueIdle);
      }),
    );
  }

  async readAgentGoal(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    const agent = this.requireSessionAgent(agentId);
    if (!agent.session.goals) throw new Error("This provider does not support goals");
    const state = await agent.session.goals.read();
    await this.drainSessionEvents(agentId);
    this.observeGoalState(agent, agent.session.goals.state);
    return projectQueueGoalState(state, agent.queueGoalHold);
  }

  async setAgentGoal(
    agentId: string,
    input: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput,
    options?: { clientMessageId?: string; recordSubmission?: boolean },
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    const activates =
      input.status === "active" || (input.objective !== undefined && input.status === undefined);
    if (this.isRestartDraining() && activates)
      throw new Error("Goal continuation is held until the installation restart finishes.");
    return this.withQueueGoalMutation(agentId, () =>
      setGoalWithQueueOwnership(
        input,
        this.queueGoalPort(agentId, async () => false),
        (next) => this.setAgentGoalUnlocked(agentId, next, options),
      ),
    );
  }

  private async setAgentGoalUnlocked(
    agentId: string,
    input: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput,
    options?: { clientMessageId?: string; recordSubmission?: boolean },
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    if (
      input.status === "active" ||
      (input.objective !== undefined && input.status === undefined)
    ) {
      if (this.isRestartDraining())
        throw new Error("Goal continuation is held until the installation restart finishes.");
      await this.prepareQuotaReserveAdmission(agentId);
    }
    const agent = this.requireSessionAgent(agentId);
    if (!agent.session.goals) throw new Error("This provider does not support goals");
    const previousObjective = agent.session.goals.state.goal?.objective;
    const state = await agent.session.goals.set(input);
    this.onStreamThreadStarted(agent);
    if (
      options?.recordSubmission !== false &&
      input.objective !== undefined &&
      state.goal?.objective === input.objective &&
      input.objective !== previousObjective
    ) {
      this.recordSubmittedPrompt(agent, input.objective, options?.clientMessageId ?? randomUUID(), {
        intent: "goal",
      });
    }
    await this.drainSessionEvents(agentId);
    return state;
  }

  async editOwnGoal(
    agentId: string,
    edit: ThreadGoalEdit,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    if (this.isRestartDraining())
      throw new Error("Goal editing is held until the installation restart finishes");
    return this.withQueueGoalMutation(agentId, () =>
      editThreadGoal({
        edit,
        read: () => this.readAgentGoal(agentId),
        set: (change) => {
          if (this.isRestartDraining())
            throw new Error("Goal editing is held until the installation restart finishes");
          return this.setAgentGoalUnlocked(agentId, change);
        },
      }),
    );
  }

  async clearAgentGoal(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    return this.withQueueGoalMutation(agentId, async () => {
      await this.persistQueueGoalHold(agentId, undefined);
      const agent = this.requireSessionAgent(agentId);
      if (!agent.session.goals) throw new Error("This provider does not support goals");
      const state = await agent.session.goals.clear();
      await this.drainSessionEvents(agentId);
      return state;
    });
  }

  private async withQueueGoalMutation<T>(
    agentId: string,
    operation: (isLatest: () => boolean) => Promise<T>,
  ): Promise<T> {
    const previous = this.queueGoalMutationTails.get(agentId) ?? Promise.resolve();
    const run: Promise<T> = previous
      .catch(() => undefined)
      .then(() => operation(() => this.queueGoalMutationTails.get(agentId) === tail));
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.queueGoalMutationTails.set(agentId, tail);
    try {
      return await run;
    } finally {
      if (this.queueGoalMutationTails.get(agentId) === tail)
        this.queueGoalMutationTails.delete(agentId);
    }
  }

  private async persistQueueGoalHold(
    agentId: string,
    hold: QueueGoalHold | undefined,
  ): Promise<void> {
    const agent = this.agents.get(agentId);
    const previous = agent?.queueGoalHold;
    if (agent) agent.queueGoalHold = hold ? structuredClone(hold) : undefined;
    try {
      await this.registry?.updateQueueGoalHold(agentId, hold);
      if (agent) this.emitState(agent, { persist: false });
    } catch (error) {
      if (agent) agent.queueGoalHold = previous;
      throw error;
    }
  }

  async releaseQueueGoalHold(agentId: string): Promise<void> {
    // Do not wait for an in-flight resume: its final eligibility check must see
    // the stop and pause native continuation before releasing its goal lock.
    await this.persistQueueGoalHold(agentId, undefined);
  }

  private queueGoalPort(
    agentId: string,
    mayResume: () => Promise<boolean>,
    canPause = () => false,
    mayRemainActive = mayResume,
  ): QueueGoalPort {
    return {
      hold: () => this.requireAgent(agentId).queueGoalHold,
      persist: (hold) => this.persistQueueGoalHold(agentId, hold),
      read: () => this.readAgentGoal(agentId),
      set: (status) => this.setAgentGoalUnlocked(agentId, { status }, { recordSubmission: false }),
      mayResume,
      prepareResume: () => this.prepareQuotaReserveAdmission(agentId),
      mayRemainActive,
      canPause,
    };
  }

  async pauseGoalForQueuedMessages(
    agentId: string,
    canPause: () => boolean,
    reason?: "restart",
    restartRequestId?: string,
  ): Promise<void> {
    await this.withQueueGoalMutation(agentId, () =>
      pauseGoalForQueue(
        this.queueGoalPort(agentId, async () => false, canPause),
        reason,
        restartRequestId,
      ),
    );
  }

  async resumeGoalAfterQueuedMessages(
    agentId: string,
    queueIsEmpty: () => Promise<boolean>,
    canContinueGoal: () => boolean = () => true,
  ): Promise<void> {
    if (this.isRestartDraining()) return;
    await this.withQueueGoalMutation(agentId, () =>
      resumeGoalAfterQueue(
        this.queueGoalPort(
          agentId,
          async () => {
            const agent = this.requireAgent(agentId);
            return (
              !this.isRestartDraining() &&
              canContinueGoal() &&
              agent.lifecycle === "idle" &&
              !this.hasInFlightRun(agentId) &&
              agent.pendingPermissions.size === 0 &&
              !(await this.messageQueueControl?.restartContinuationHeld?.(agentId)) &&
              (await queueIsEmpty())
            );
          },
          () => !this.isRestartDraining() && canContinueGoal(),
          async () =>
            !this.isRestartDraining() &&
            canContinueGoal() &&
            !(await this.messageQueueControl?.restartContinuationHeld?.(agentId)) &&
            (await queueIsEmpty()),
        ),
      ),
    );
  }

  async setAgentModel(agentId: string, modelId: string | null): Promise<void> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        const normalizedModelId =
          typeof modelId === "string" && modelId.trim().length > 0 ? modelId : null;

        if (agent.session.setModel) {
          await agent.session.setModel(normalizedModelId);
        }
        await this.drainSessionEvents(agentId);

        agent.config.model = normalizedModelId ?? undefined;
        delete agent.config.defaultModelId;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = { ...agent.runtimeInfo, model: normalizedModelId };
        }
        this.refreshSessionPersistence(agent);
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      }),
    );
  }

  async setAgentThinkingOption(
    agentId: string,
    thinkingOptionId: string | null,
  ): Promise<AgentProviderNotice | null> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        const normalizedThinkingOptionId =
          typeof thinkingOptionId === "string" && thinkingOptionId.trim().length > 0
            ? thinkingOptionId
            : null;

        let notice: AgentProviderNotice | null = null;
        if (agent.session.setThinkingOption) {
          notice = (await agent.session.setThinkingOption(normalizedThinkingOptionId)) ?? null;
        }
        await this.drainSessionEvents(agentId);

        let effectiveThinkingOptionId = normalizedThinkingOptionId;
        const runtimeInfo = await agent.session.getRuntimeInfo();
        if (runtimeInfo.thinkingOptionId !== undefined) {
          effectiveThinkingOptionId = runtimeInfo.thinkingOptionId;
        }

        agent.config.thinkingOptionId = effectiveThinkingOptionId ?? undefined;
        delete agent.config.defaultModelId;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = {
            ...agent.runtimeInfo,
            thinkingOptionId: effectiveThinkingOptionId,
          };
        }
        this.touchUpdatedAt(agent);
        this.emitState(agent);
        return notice;
      }),
    );
  }

  async setAgentFeature(agentId: string, featureId: string, value: unknown): Promise<void> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        if (!agent.session.setFeature) {
          throw new Error("Agent session does not support setting features");
        }

        await agent.session.setFeature(featureId, value);
        await this.drainSessionEvents(agentId);
        agent.config.featureValues = { ...agent.config.featureValues, [featureId]: value };
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      }),
    );
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    const normalizedTitle = title.trim();
    if (!normalizedTitle) {
      return;
    }
    if (
      this.agentsAwaitingInitialSnapshotPersist.has(agent.id) &&
      this.registry &&
      (await this.registry.get(agent.id)) === null
    ) {
      return;
    }
    this.touchUpdatedAt(agent);
    await this.persistSnapshot(agent, { title: normalizedTitle });
    this.emitState(agent, { persist: false });
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireAgent(agentId);
      await this.writeLabels(agent.id, labels);
    });
  }

  private async writeLabels(agentId: string, patch: AgentLabelPatch): Promise<WriteLabelsResult> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      await this.assertControllerSettled(liveAgent);
      liveAgent.labels = applyLabelPatch(liveAgent.labels, patch);
      this.touchUpdatedAt(liveAgent);
      await this.persistSnapshot(liveAgent);
      this.emitState(liveAgent, { persist: false });
      const record = this.registry ? await this.registry.get(agentId) : null;
      return { record, live: true };
    }

    const nextRecord = await this.writeStoredMetadata(agentId, { labels: patch });
    return { record: nextRecord, live: false };
  }

  private async writeStoredMetadata(
    agentId: string,
    patch: AgentMetadataPatch,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    const nextRecord = {
      ...record,
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.labels ? { labels: applyLabelPatch(record.labels, patch.labels) } : {}),
      updatedAt: this.nextStoredUpdatedAt(record),
    };
    await registry.upsert(nextRecord);
    return nextRecord;
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    return this.runLifecycleMutation(agentId, () => this.detachAgentUnlocked(agentId));
  }

  private async detachAgentUnlocked(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    const registry = this.requireRegistry();
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const previousParentAgentId = getParentAgentIdFromLabels(liveAgent.labels);
      if (!previousParentAgentId) {
        await this.persistSnapshot(liveAgent);
        const record = await registry.get(agentId);
        if (!record) {
          throw new Error(`Agent not found in storage after detach: ${agentId}`);
        }
        return { record, live: true, previousParentAgentId: null };
      }

      const { record } = await this.writeLabels(agentId, detachedAgentLabelPatch(liveAgent.labels));
      if (!record) {
        throw new Error(`Agent not found in storage after detach: ${agentId}`);
      }
      return { record, live: true, previousParentAgentId };
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(record.labels);
    if (!previousParentAgentId) {
      return { record, live: false, previousParentAgentId: null };
    }

    const result = await this.writeLabels(agentId, detachedAgentLabelPatch(record.labels));
    if (!result.record) {
      throw new Error(`Agent not found in storage after detach: ${agentId}`);
    }
    return { record: result.record, live: false, previousParentAgentId };
  }

  notifyAgentState(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.internal) {
      return;
    }
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  async clearAgentAttention(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      // Viewing a thread must not start its provider, so an unloaded agent's record is updated.
      // Resume runs in the same lane, so its writes cannot interleave with this read and write,
      // and a thread it loaded meanwhile takes the loaded path.
      await this.runLifecycleMutation(agentId, async () => {
        if (this.agents.has(agentId)) return this.clearAgentAttention(agentId);
        const registry = this.requireRegistry();
        const record = await registry.get(agentId);
        if (!record) throw new Error(`Agent not found: ${agentId}`);
        if (record.archivedAt || !record.requiresAttention) return;
        const nextRecord: StoredAgentRecord = {
          ...record,
          updatedAt: this.nextStoredUpdatedAt(record),
          requiresAttention: false,
          attentionReason: null,
          attentionTimestamp: null,
        };
        await registry.upsert(nextRecord);
        this.dispatchStoredAgentState(nextRecord);
      });
      return;
    }
    if (agent.attention.requiresAttention) {
      agent.attention = { requiresAttention: false };
      await this.persistSnapshot(agent);
      this.emitState(agent, { persist: false });
    }
  }

  async markAgentUnread(agentId: string): Promise<void> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const isFinished = liveAgent.lifecycle === "idle";
      const hasPendingPermissions = liveAgent.pendingPermissions.size > 0;
      const canMarkUnread =
        isFinished && !liveAgent.attention.requiresAttention && !hasPendingPermissions;
      if (!canMarkUnread) {
        throw new Error(`Agent is no longer finished and read: ${agentId}`);
      }
      liveAgent.attention = {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: new Date(),
      };
      await this.persistSnapshot(liveAgent);
      this.emitState(liveAgent, { persist: false });
      return;
    }

    // Same lane as resume, as for clearing attention.
    return this.runLifecycleMutation(agentId, async () => {
      if (this.agents.has(agentId)) return this.markAgentUnread(agentId);
      const registry = this.requireRegistry();
      const record = await registry.get(agentId);
      const hasFinishedStatus = record?.lastStatus === "idle" || record?.lastStatus === "closed";
      const canMarkUnread =
        record && !record.internal && !record.archivedAt && !record.requiresAttention;
      if (!canMarkUnread || !hasFinishedStatus) {
        throw new Error(`Agent is no longer finished and read: ${agentId}`);
      }
      const updatedAt = this.nextStoredUpdatedAt(record);
      const nextRecord: StoredAgentRecord = {
        ...record,
        updatedAt,
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: updatedAt,
      };
      await registry.upsert(nextRecord);
      this.dispatchStoredAgentState(nextRecord);
    });
  }

  async archiveSnapshot(agentId: string, archivedAt: string): Promise<StoredAgentRecord> {
    const record = await this.requireRegistry().get(agentId);
    if (record?.workspaceId) await this.assertThreadArchive(record.workspaceId, agentId);
    await this.messageQueueControl?.pause(agentId);
    return this.runLifecycleMutation(agentId, () =>
      this.archiveSnapshotUnlocked(agentId, archivedAt),
    );
  }

  private async archiveSnapshotUnlocked(
    agentId: string,
    archivedAt: string,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    // A stored-only archive can have waited behind a persisted resume. Reuse the
    // live archive transition so its newly acquired runtime is closed as well.
    if (this.agents.has(agentId)) {
      await this.archiveAgentUnlocked(agentId, archivedAt);
      const archivedRecord = await registry.get(agentId);
      if (!archivedRecord) throw new Error(`Agent not found: ${agentId}`);
      return archivedRecord;
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    if (record.workspaceId) await this.assertThreadArchive(record.workspaceId, agentId);
    const nextRecord = await this.persistArchivedRecord(record, { archivedAt });

    await this.syncNativeArchiveState(record.provider, record.persistence, "archive");

    this.discardRetainedAgentState(agentId);
    if (!nextRecord.internal) this.dispatchStoredAgentState(nextRecord);

    await this.fireAgentArchived(agentId);
    await this.cascadeArchiveChildren(record);

    return nextRecord;
  }

  /**
   * Retained-owner recovery only. The caller fences native parent, custody and
   * release admission; archive state alone cannot establish those permissions.
   */
  async unarchiveRetainedSnapshot(input: {
    expected: StoredAgentRecord;
    assertCurrent(): void;
  }): Promise<StoredAgentRecord> {
    const expected = structuredClone(input.expected);
    const assertCurrent = input.assertCurrent;
    return this.runLifecycleMutation(expected.id, async () => {
      const registry = this.requireRegistry();
      const assertRetained = () => {
        assertCurrent();
        if (this.agents.has(expected.id))
          throw new Error("Retained recovery refuses a loaded agent runtime.");
      };
      assertRetained();
      const current = await registry.get(expected.id);
      assertRetained();
      if (
        !current?.archivedAt ||
        !isDeepStrictEqual(current, expected) ||
        current.lastStatus === "running" ||
        current.lastStatus === "initializing" ||
        current.owner?.kind === "daemon" ||
        current.config?.controllerExecutionId ||
        !current.persistence ||
        !current.persistence.sessionId ||
        current.persistence.provider !== current.provider ||
        !this.clients.has(current.provider)
      )
        throw new Error("Retained agent identity or recovery action changed.");
      const client = this.clients.get(current.provider);
      const restoreNative = client?.unarchiveNativeSession;
      if (!client || typeof restoreNative !== "function")
        throw new Error("Retained agent provider does not support native archive restoration.");
      const assertNative = () => {
        assertRetained();
        if (
          this.clients.get(current.provider) !== client ||
          client.unarchiveNativeSession !== restoreNative
        )
          throw new Error("Retained agent native restoration provider changed.");
      };
      // This changes native archive state only, without acquiring a session writer.
      // Failure after this point can leave the native archive restored. Do not retry.
      assertNative();
      await restoreNative.call(client, current.persistence);
      assertNative();
      const restored = await registry.clearRetainedArchive(expected, assertNative);
      assertNative();
      return restored;
    });
  }

  async unarchiveSnapshot(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch; refreshImportedSettings?: boolean },
  ): Promise<boolean> {
    return this.runLifecycleMutation(agentId, () =>
      this.unarchiveSnapshotUnlocked(agentId, updates),
    );
  }

  private async unarchiveSnapshotUnlocked(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch; refreshImportedSettings?: boolean },
  ): Promise<boolean> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || !record.archivedAt) {
      return false;
    }

    // Close and native restore share the lifecycle lane with persisted resume.
    // No new history or interactive runtime can acquire the writer between them.
    if (this.agents.has(agentId)) await this.closeAgentRuntime(agentId);
    const config = updates?.refreshImportedSettings
      ? await this.refreshArchivedImportSettings(record)
      : record.config;
    await this.syncNativeArchiveState(record.provider, record.persistence, "restore");

    await registry.upsert({
      ...record,
      config,
      ...(updates?.workspaceId ? { workspaceId: updates.workspaceId } : {}),
      ...(updates?.labels ? { labels: applyLabelPatch(record.labels, updates.labels) } : {}),
      archivedAt: null,
      updatedAt: new Date().toISOString(),
    });

    if (this.getAgent(agentId)) {
      this.notifyAgentState(agentId);
    }
    return true;
  }

  private async refreshArchivedImportSettings(record: StoredAgentRecord) {
    const { config, persistence } = record;
    const client = this.clients.get(record.provider);
    if (!config?.defaultModelId || config.model !== config.defaultModelId || !persistence)
      return config;
    if (!client?.readConversationSettings || persistence.provider !== record.provider)
      return config;
    const reading = await client.readConversationSettings(
      { providerHandleId: persistence.nativeHandle ?? persistence.sessionId, cwd: record.cwd },
      record.launchEnv,
    );
    if (!reading?.modelIds?.length) return config;
    const models = await this.readWorkspaceModelCatalog(client, record.cwd);
    const settings = await this.resolveImportedConversationSettings(
      client,
      record.cwd,
      reading,
      models,
    );
    if (!settings.model || settings.defaultModelId || settings.model === config.model)
      return config;
    return {
      ...config,
      model: settings.model,
      thinkingOptionId: settings.thinkingOptionId,
      defaultModelId: undefined,
    };
  }

  async unarchiveSnapshotByHandle(handle: AgentPersistenceHandle): Promise<void> {
    const registry = this.requireRegistry();
    const records = await registry.list();
    const matched = records.find(
      (record) =>
        record.persistence?.provider === handle.provider &&
        record.persistence?.sessionId === handle.sessionId,
    );
    if (!matched) {
      return;
    }

    await this.unarchiveSnapshot(matched.id);
  }

  async updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    await this.runLifecycleMutation(agentId, () =>
      this.updateAgentMetadataUnlocked(agentId, updates),
    );
  }

  /**
   * Replaces the system prompt an agent's next session starts with. A running session keeps
   * its current prompt, since providers take it only at launch; resume and recreate use this.
   */
  async setStoredSystemPrompt(agentId: string, systemPrompt: string): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const liveAgent = this.agents.get(agentId);
      if (liveAgent) {
        liveAgent.config.systemPrompt = systemPrompt;
        await this.persistSnapshot(liveAgent);
        return;
      }
      const registry = this.requireRegistry();
      const record = await registry.get(agentId);
      if (!record) throw new Error(`Agent not found: ${agentId}`);
      await registry.upsert({
        ...record,
        config: { ...record.config, systemPrompt },
        updatedAt: this.nextStoredUpdatedAt(record),
      });
    });
  }

  private async updateAgentMetadataUnlocked(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    const liveAgent = this.getAgent(agentId);
    if (liveAgent) {
      if (updates.title) {
        await this.setTitle(agentId, updates.title);
      }
      if (updates.labels) {
        await this.writeLabels(agentId, updates.labels);
      }
      return;
    }

    await this.writeStoredMetadata(agentId, updates);
  }

  private async runLifecycleMutation<T>(agentId: string, mutation: () => Promise<T>): Promise<T> {
    // Parent cascade classifies a child inside the same lane used by open-tab
    // label writes, so a received ownership update cannot be overtaken.
    const previous = this.lifecycleMutationTails.get(agentId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(mutation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleMutationTails.set(agentId, tail);
    void tail.finally(() => {
      if (this.lifecycleMutationTails.get(agentId) === tail) {
        this.lifecycleMutationTails.delete(agentId);
      }
    });
    return result;
  }

  async runAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const events = this.streamAgent(agentId, prompt, options);
    const timeline: AgentTimelineItem[] = [];
    let finalText = "";
    let usage: AgentUsage | undefined;
    let canceled = false;

    for await (const event of events) {
      if (event.type === "timeline") {
        timeline.push(event.item);
      } else if (event.type === "turn_completed") {
        usage = event.usage;
      } else if (event.type === "turn_failed") {
        throw new Error(this.formatTurnFailedMessage(event));
      } else if (event.type === "turn_canceled") {
        canceled = true;
      }
    }

    finalText = this.getLastAssistantMessageFromTimeline(timeline) ?? "";

    const agent = this.requireAgent(agentId);
    const sessionId = agent.persistence?.sessionId;
    if (!sessionId) {
      throw new Error(`Agent ${agentId} has no persistence.sessionId after run completed`);
    }
    return {
      sessionId,
      finalText,
      usage,
      timeline,
      canceled,
    };
  }

  /**
   * Try to run a prompt out-of-band — i.e. without allocating a foreground turn
   * and without canceling any active turn. Returns true when the session
   * accepted the prompt as a side-effect command (e.g. /goal pause). Events
   * emitted by the handler flow through dispatchStream so they persist and
   * broadcast like normal timeline events.
   */
  async tryRunOutOfBand(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<boolean> {
    if (this.collectingRuntimes.has(agentId) || !this.agents.has(agentId)) {
      await this.waitForAgentClose(agentId);
      await ensureAgentLoaded(agentId, {
        agentManager: this,
        agentStorage: this.requireRegistry(),
        logger: this.logger,
      });
    }
    // During a restart hold, an ordinary message falls through to steering, which may still join
    // a running turn; an out-of-band command stays held.
    const holding = this.restartDrainId !== null;
    if (!holding) this.assertAcceptingAgentRegistrations();
    else if (!this.acceptingAgentRegistrations) throw new AgentManagerShuttingDownError();
    this.assertQuotaNotPaused(agentId);
    const agent = this.requireSessionAgent(agentId);
    // Providers parse slash commands from the raw text, so a command another agent sent
    // must reach them without its sender envelope.
    const agentMessage = typeof prompt === "string" ? parseAgentMessage(prompt) : null;
    if (this.factoryProjects.has(agentId)) return false;
    const handler = agent.session.tryHandleOutOfBand?.(
      agentMessage?.source ? agentMessage.text : prompt,
    );
    if (!handler) {
      return false;
    }
    if (holding) throw new RestartHoldError();
    this.touchUpdatedAt(agent);
    if (options?.clientMessageId) {
      this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {
        intent: handler.intent,
        origin: options.origin,
      });
      this.emitState(agent);
    }
    const dispatch = (event: AgentStreamEvent): void => {
      // Persist timeline items so they show up in fetchAgentTimeline; broadcast
      // for live subscribers. Other event types are broadcast only.
      if (event.type === "timeline") {
        this.touchUpdatedAt(agent);
        const row = this.recordTimeline(agent.id, event.item);
        this.dispatchStream(agent.id, event, {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        });
        return;
      }
      this.dispatchStream(agent.id, event, { timestamp: new Date().toISOString() });
    };
    void this.runForegroundMutation(agentId, async () => {
      try {
        await handler.run({ emit: dispatch });
      } catch (error) {
        const text = error instanceof Error ? error.message : "Out-of-band command failed";
        dispatch({
          type: "timeline",
          provider: agent.provider,
          item: { type: "assistant_message", text: `[Error] ${text}` },
        });
      }
    });
    return true;
  }

  async appendTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
  ): Promise<{ seq: number; epoch: string }> {
    const agent = this.requireAgent(agentId);
    item = limitAgentTimelineItemContent(item);
    this.touchUpdatedAt(agent);
    const row = this.recordTimeline(agentId, item);
    this.dispatchStream(
      agentId,
      {
        type: "timeline",
        item,
        provider: agent.provider,
      },
      {
        seq: row.seq,
        epoch: this.timelineStore.getEpoch(agentId),
        timestamp: row.timestamp,
      },
    );
    await this.persistSnapshot(agent);
    if (item.type === "todo") this.emitState(agent, { persist: false });
    return { seq: row.seq, epoch: this.timelineStore.getEpoch(agentId) };
  }

  /** Queue an owner message for a thread; it is delivered now or when the active turn ends. */
  async queueOwnerMessage(agentId: string, messageId: string, text: string): Promise<void> {
    this.requireAgent(agentId);
    const queue = this.messageQueueControl;
    if (!queue?.queueOwnerMessage)
      throw new Error("This daemon cannot deliver messages to the thread.");
    await queue.queueOwnerMessage(agentId, messageId, text);
  }

  async readJournal(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-journal").AgentJournalEntry[]> {
    const record = await this.requireRegistry().get(agentId);
    if (!record) throw new JournalError("not_found", "Thread not found.");
    return structuredClone(record.journal ?? []);
  }

  async appendJournal(
    agentId: string,
    input: import("@getpaseo/protocol/agent-journal").AppendJournalInput,
  ) {
    const agent = this.requireAgent(agentId);
    const entry = await this.requireRegistry().appendJournal(agentId, input);
    agent.journal = await this.readJournal(agentId);
    this.emitState(agent, { persist: false });
    return entry;
  }

  async readQuestions(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const record = await this.requireRegistry().get(agentId);
    if (!record) throw new QuestionError("not_found", "Thread not found.");
    return structuredClone(record.questions ?? []);
  }

  async mutateQuestions(
    agentId: string,
    mutation: import("@getpaseo/protocol/agent-questions").QuestionMutation,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const agent = this.requireAgent(agentId);
    const priorQuestion =
      mutation.operation === "update" || mutation.operation === "withdraw"
        ? (await this.readQuestions(agentId)).find((item) => item.id === mutation.id)
        : undefined;
    const newlyFrozenIds: string[] = [];
    let questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
    try {
      const prepared = await this.prepareQuestionMedia(agentId, mutation, newlyFrozenIds);
      // Where the question was asked, so the owner's client can open the conversation there.
      // A sequence number means something only within its epoch, so both are recorded.
      const hasTimeline = this.timelineStore.has(agentId);
      const askedSeq = hasTimeline
        ? (this.timelineStore.getLatestSeq(agentId) ?? undefined)
        : undefined;
      const askedEpoch = hasTimeline ? this.timelineStore.getEpoch(agentId) : undefined;
      questions = await this.requireRegistry().mutateQuestions(agentId, prepared, {
        askedSeq,
        askedEpoch,
      });
    } catch (error) {
      await Promise.all(
        newlyFrozenIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
      );
      throw error;
    }
    if (priorQuestion && mutation.operation === "update") {
      const nextQuestion = questions.find((item) => item.id === mutation.id);
      const keptIds = new Set(collectQuestionMediaIds(nextQuestion));
      const retiredIds = collectQuestionMediaIds(priorQuestion).filter((id) => !keptIds.has(id));
      await Promise.all(
        retiredIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
      );
    } else if (priorQuestion && mutation.operation === "withdraw") {
      const removedIds = collectQuestionMediaIds(priorQuestion);
      await Promise.all(
        removedIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
      );
    }
    agent.questions = questions;
    this.emitState(agent, { persist: false });
    return structuredClone(questions);
  }

  /** Removes an open question without answering it or sending any message to the thread. */
  async dismissQuestion(
    agentId: string,
    questionId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const questions = await this.mutateQuestions(agentId, {
      operation: "withdraw",
      id: questionId,
    });
    return structuredClone(snapshotQuestions(questions) ?? []);
  }

  private async reuseIfByteIdentical(
    saved: { id: string; mimeType: string; sha256: string },
    caption: string | undefined,
    priorItem: import("@getpaseo/protocol/agent-questions").QuestionMediaItem | undefined,
    newlyFrozenIds: string[],
  ): Promise<import("@getpaseo/protocol/agent-questions").QuestionMediaItem> {
    if (priorItem?.id && (priorItem.caption ?? "") === (caption ?? "")) {
      const resolvedPrior = await this.previews?.resolveQuestionMedia(priorItem.id);
      if (resolvedPrior && resolvedPrior.sha256 === saved.sha256) {
        await this.previews?.removeQuestionMedia(saved.id).catch(() => undefined);
        const pos = newlyFrozenIds.indexOf(saved.id);
        if (pos !== -1) newlyFrozenIds.splice(pos, 1);
        return priorItem;
      }
    }
    return {
      id: saved.id,
      ...(caption ? { caption } : {}),
      mimeType: saved.mimeType,
    };
  }

  private async freezeOptionMediaItem(
    item: import("@getpaseo/protocol/agent-questions").QuestionMediaItem,
    priorItem: import("@getpaseo/protocol/agent-questions").QuestionMediaItem | undefined,
    ownedMediaIds: ReadonlySet<string>,
    newlyFrozenIds: string[],
  ): Promise<import("@getpaseo/protocol/agent-questions").QuestionMediaItem> {
    if (item.path) {
      if (!this.previews)
        throw new QuestionError(
          "unavailable",
          "Question media storage is unavailable on this daemon.",
        );
      const saved = await this.previews.freezeQuestionMedia(item.path);
      newlyFrozenIds.push(saved.id);
      return this.reuseIfByteIdentical(saved, item.caption, priorItem, newlyFrozenIds);
    }
    if (item.id) {
      // Keep media IDs already owned by this question directly; clone foreign IDs into an
      // independent asset so retiring or updating another question can never break this one.
      if (ownedMediaIds.has(item.id)) {
        return {
          id: item.id,
          ...(item.caption ? { caption: item.caption } : {}),
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        };
      }
      if (!this.previews)
        throw new QuestionError(
          "unavailable",
          "Question media storage is unavailable on this daemon.",
        );
      const cloned = await this.previews.cloneQuestionMedia(item.id);
      if (!cloned)
        throw new QuestionError("invalid", `Referenced question media ${item.id} was not found.`);
      newlyFrozenIds.push(cloned.id);
      return this.reuseIfByteIdentical(cloned, item.caption, priorItem, newlyFrozenIds);
    }
    throw new QuestionError(
      "invalid",
      "Each option media item must provide either a local image path or an existing media id.",
    );
  }

  /**
   * Freeze any local image paths (and clone any foreign media IDs) attached to question options
   * into independent per-question directories before persisting, stripping local paths from
   * snapshots. Freezes run sequentially so an early failure never races with an in-flight sibling
   * and every newly created directory is rolled back cleanly.
   */
  private async prepareQuestionMedia(
    agentId: string,
    mutation: import("@getpaseo/protocol/agent-questions").QuestionMutation,
    newlyFrozenIds: string[],
  ): Promise<import("@getpaseo/protocol/agent-questions").QuestionMutation> {
    if (mutation.operation === "withdraw" || !mutation.input) return mutation;
    if (mutation.input.kind !== "choice" && mutation.input.kind !== "multi") return mutation;
    const hasMedia = mutation.input.options.some((option) => (option.media?.length ?? 0) > 0);
    if (!hasMedia) return mutation;
    const existing = (await this.readQuestions(agentId)).find((item) => item.id === mutation.id);
    const ownedMediaIds = new Set(collectQuestionMediaIds(existing));
    const existingOptions =
      mutation.operation === "ask" &&
      existing?.input &&
      (existing.input.kind === "choice" || existing.input.kind === "multi")
        ? new Map(existing.input.options.map((opt) => [opt.id, opt.media]))
        : null;
    const options: typeof mutation.input.options = [];
    for (const option of mutation.input.options) {
      if (!option.media?.length) {
        options.push(option);
        continue;
      }
      const prior = existingOptions?.get(option.id);
      const frozen: import("@getpaseo/protocol/agent-questions").QuestionMediaItem[] = [];
      for (let idx = 0; idx < option.media.length; idx += 1) {
        frozen.push(
          await this.freezeOptionMediaItem(
            option.media[idx]!,
            prior?.[idx],
            ownedMediaIds,
            newlyFrozenIds,
          ),
        );
      }
      options.push({ ...option, media: frozen });
    }
    return { ...mutation, input: { ...mutation.input, options } };
  }

  /** The owner's answer is saved, then delivered once through the durable queue. */
  async answerQuestion(
    agentId: string,
    input: import("./questions/model.js").OwnerAnswerInput,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const agent = this.requireAgent(agentId);
    if (!this.messageQueueControl?.queueQuestionAnswer)
      throw new QuestionError("unavailable", "This daemon cannot deliver answers to the thread.");
    const launch = await this.requireRegistry().readLeadLaunch(agentId, input.questionId);
    if (launch && leadLaunchExpired(launch, Date.now())) {
      await this.closeExpiredLeadLaunch(agentId, launch.id, Date.now());
      throw new QuestionError(
        "conflict",
        "This launch request expired after 24 hours, so nothing was started. The agent can ask again.",
      );
    }
    if (launch) {
      // A launch answer must name exactly one stored option; free text is never interpreted.
      const question = (await this.readQuestions(agentId)).find(
        (item) => item.id === input.questionId,
      );
      if (question?.status === "open") {
        try {
          input = { ...input, optionIds: [chosenOptionId(question, input)], source: "option" };
        } catch (error) {
          throw new QuestionError("invalid", (error as Error).message);
        }
      }
    }
    // Recovery must not settle this launch between the answer's write and its claim.
    const guarded = launch && !this.leadLaunchesInFlight.has(launch.id) ? launch.id : null;
    if (guarded) this.leadLaunchesInFlight.add(guarded);
    try {
      const { questions, answered } = await this.requireRegistry().answerQuestion(agentId, input);
      agent.questions = questions;
      this.emitState(agent, { persist: false });
      if (answered.answerDeliveredAt) return structuredClone(questions);
      if (launch && (await this.runConfirmedLeadLaunch(agentId, answered)) === "already-claimed")
        // Another answer request owns this launch and delivers its outcome.
        return structuredClone(questions);
      return this.deliverAnswer(agentId, answered);
    } finally {
      if (guarded) this.leadLaunchesInFlight.delete(guarded);
    }
  }

  /**
   * The answer is enqueued under a stable ID first, so retries and reloads deliver it once.
   * It then steers into an active turn like a peer message; a provider that cannot steer,
   * or whose steer acknowledgement is ambiguous, leaves it queued until the turn ends. Only the queue's acceptance marks it delivered.
   */
  private async deliverAnswer(
    agentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const queue = this.messageQueueControl;
    if (!queue?.queueQuestionAnswer)
      throw new QuestionError("unavailable", "This daemon cannot deliver answers to the thread.");
    const messageId = answerMessageId(question.id);
    // An acceptance committed before a crash cut off its record needs only the record.
    if ((await queue.acceptedHistory(agentId)).some((entry) => entry.item.id === messageId))
      return this.recordAnswerReceived(agentId, question.id);
    const launch = await this.requireRegistry().readLeadLaunch(agentId, question.id);
    const outcome = leadLaunchOutcomeText(launch ?? undefined);
    // An expired request was closed by the daemon, not answered by the owner.
    const expired = question.answeredBy === LEAD_LAUNCH_EXPIRY_ACTOR;
    let message = answerMessage(question);
    if (outcome) message = expired ? outcome : `${message}\n\n${outcome}`;
    await queue.queueQuestionAnswer(agentId, question.id, message);
    const steered = await queue.steerQueuedMessage?.(agentId, messageId, async (item) => {
      const agent = this.agents.get(agentId);
      const turnId = agent?.activeForegroundTurnId ?? agent?.activeTurnId;
      // An ambiguous acknowledgement cannot prove delivery, so those answers wait in the queue.
      if (
        !turnId ||
        !agent?.session?.steerActiveTurn ||
        agent.session.ambiguousSteerAcknowledgement
      )
        return null;
      try {
        this.assertQuotaNotPaused(agentId);
      } catch {
        return null;
      }
      // Null only for a certain refusal before submission. Any other failure may have
      // reached the provider, so it is left to provider history.
      try {
        const result = await this.steerAgentRun(agentId, item.text, { clientMessageId: item.id });
        return result.status === "accepted" ? { turnId } : null;
      } catch (error) {
        if (error instanceof SteerNotAdmittedError) return null;
        throw error;
      }
    });
    if (steered === "accepted") return this.recordAnswerReceived(agentId, question.id);
    return structuredClone(this.requireAgent(agentId).questions ?? []);
  }

  /** Mark the answer delivered and journal it once the agent has actually received it. */
  private async recordAnswerReceived(
    agentId: string,
    questionId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const registry = this.requireRegistry();
    const questions = await registry.markAnswerDelivered(agentId, questionId);
    const question = questions.find((candidate) => candidate.id === questionId);
    const agent = this.agents.get(agentId);
    if (agent) {
      agent.questions = questions;
      this.emitState(agent, { persist: false });
    }
    if (!question) return structuredClone(questions);
    try {
      await registry.appendJournal(agentId, {
        entryId: answerJournalEntryId(question.id),
        text:
          question.answeredBy === LEAD_LAUNCH_EXPIRY_ACTOR
            ? "A lead launch request expired after 24 hours without the owner's choice, so nothing was started."
            : answerJournalText(question),
        machineContext: `questionId=${question.id}\nansweredBy=${question.answeredBy}`,
      });
      const loaded = this.agents.get(agentId);
      if (loaded) {
        loaded.journal = await this.readJournal(agentId);
        this.emitState(loaded, { persist: false });
      }
    } catch (error) {
      // The delivered message already carries the answer; the journal is a record of it.
      this.logger.warn({ err: error, agentId }, "Delivered open question answer was not journaled");
    }
    return structuredClone(questions);
  }

  /** Recover answers saved before a crash or failure prevented their delivery. */
  private async deliverPendingAnswers(agentId: string): Promise<void> {
    const pending = (this.agents.get(agentId)?.questions ?? []).filter(
      (question) => question.status === "answered" && !question.answerDeliveredAt,
    );
    for (const question of pending) {
      await this.settleInterruptedLeadLaunch(agentId, question.id);
      await this.deliverAnswer(agentId, question);
    }
  }

  private checklistWakeMonitorAvailable: ChecklistWakeAvailability = () => false;

  setChecklistWakeMonitorAvailability(reader: ChecklistWakeAvailability): void {
    this.checklistWakeMonitorAvailable = reader;
  }

  private checklistWakeConditionsReady: (() => boolean) | null = null;

  /** Bootstrap supplies live readiness only when all condition monitors are installed together. */
  setChecklistWakeConditionsReadiness(reader: () => boolean): void {
    this.checklistWakeConditionsReady = reader;
  }

  supportsChecklistWakeConditions(): boolean {
    return (
      this.acceptingAgentRegistrations &&
      !this.isRestartDraining() &&
      this.checklistWakeConditionsReady?.() === true
    );
  }

  readChecklist(agentId: string): AgentTaskItem[] {
    return structuredClone(this.requireAgent(agentId).tasks ?? []);
  }

  /**
   * Apply one mutation, or a batch that commits as one write. Either way clients receive a single
   * checklist update.
   */
  async mutateChecklist(
    agentId: string,
    mutation: ChecklistMutationInput,
  ): Promise<AgentTaskItem[]> {
    const agent = this.requireAgent(agentId);
    const committed = await this.requireRegistry().mutateChecklist(agentId, mutation, () =>
      this.supportsChecklistWakeConditions(),
    );
    const items = mergeProviderChecklist(agent.tasks ?? [], committed);
    this.touchUpdatedAt(agent);
    this.recordAndDispatchTimelineItem(agentId, { type: "todo", items }, agent.provider);
    this.emitState(agent, { persist: false });
    return this.readChecklist(agentId);
  }

  async emitLiveTimelineItem(agentId: string, item: AgentTimelineItem): Promise<void> {
    const agent = this.requireAgent(agentId);
    this.touchUpdatedAt(agent);
    this.dispatchStream(agentId, {
      type: "timeline",
      item,
      provider: agent.provider,
    });
  }

  private async admitDeliveryFirstTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ) {
    const delivery = this.deliveryTurn.getStore();
    if (
      options?.origin !== "agent" ||
      options.clientMessageId !== agentId ||
      delivery?.agentId !== agentId ||
      delivery.prompt !== prompt ||
      !(await delivery.authorize())
    )
      throw new ToolAccessError("Only Factory can start the assigned Delivery turn.");
  }

  private async startPendingForegroundTurn(params: {
    agent: ActiveManagedAgent;
    agentId: string;
    pendingRun: PendingForegroundRun;
    prompt: AgentPromptInput;
    options?: AgentRunOptions;
  }): Promise<string> {
    const { agent, agentId, pendingRun, prompt, options } = params;
    try {
      const factoryRunner = this.factoryProjects.has(agentId)
        ? await this.factoryHostRunner(agentId, agent.workspaceId)
        : null;
      if (factoryRunner)
        this.assertFactoryHostRunner(factoryRunner, agent.config, agent.currentModeId);
      if (factoryRunner?.role === "delivery")
        await this.admitDeliveryFirstTurn(agentId, prompt, options);
      if (this.isPrivateFactoryAcceptance(agentId)) {
        if (!factoryRunner?.privateAcceptance)
          throw new ToolAccessError("The private Acceptance reservation cannot be verified.");
        this.privateAcceptanceOutput.delete(agentId);
        await this.requireRegistry().recordFactoryAcceptanceReply(agentId, undefined);
      }
      const result = await agent.session.startTurn(prompt, options);
      if (pendingRun.settled) {
        throw new Error(`Agent ${agentId} run was canceled before its turn started`);
      }
      return result.turnId;
    } catch (error) {
      const visibleError = this.acceptanceStartError(agentId, error);
      if (pendingRun.settled) {
        throw visibleError;
      }
      if (isStaleProviderSessionError(error)) {
        this.runs.settleForegroundStart(pendingRun, {
          status: "failed",
          error: visibleError instanceof Error ? visibleError.message : "Failed to start turn",
        });
        agent.pendingReplacement = false;
        if (!agent.activeForegroundTurnId) agent.lifecycle = "idle";
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        throw visibleError;
      }
      agent.pendingReplacement = false;
      if (isSessionHostFrameTooLargeError(error)) {
        // Refused before anything was sent, so no turn exists to fail and the attempt stays in
        // the composer or queue that submitted it. The caller shows the reason there, once.
        this.runs.settleForegroundStart(pendingRun, { status: "failed", error: error.message });
        try {
          this.finalizeForegroundTurn(agent);
        } finally {
          this.runs.settleForegroundRun(agentId, pendingRun.token);
        }
        throw error;
      }
      const errorMsg =
        visibleError instanceof Error ? visibleError.message : "Failed to start turn";
      this.runs.settleForegroundStart(pendingRun, { status: "failed", error: errorMsg });
      try {
        // A terminal rejection belongs after the submitted prompt even though no provider turn exists.
        if (options?.clientMessageId) {
          this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "rejected", {
            messageId: options.clientMessageId,
          });
        }
        await this.handleStreamEvent(agent, {
          type: "turn_failed",
          provider: agent.provider,
          error: errorMsg,
          code: providerStartFailureCode(error, errorMsg),
        });
        this.finalizeForegroundTurn(agent);
      } finally {
        // A steer waiting on this start is released only once the run is cleared.
        this.runs.settleForegroundRun(agentId, pendingRun.token);
      }
      throw visibleError;
    }
  }

  private acceptanceStartError(agentId: string, error: unknown): unknown {
    return this.isPrivateFactoryAcceptance(agentId)
      ? new Error("Private Acceptance could not start.")
      : error;
  }

  private async *streamAfterRuntimeCollection(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.waitForAgentClose(agentId);
    await ensureAgentLoaded(agentId, {
      agentManager: this,
      agentStorage: this.requireRegistry(),
      logger: this.logger,
    });
    yield* this.streamAgent(agentId, prompt, options);
  }

  private assertManagedWorkerStartAllowed(
    existingAgent: ActiveManagedAgent,
    agentId: string,
  ): void {
    const parentId = existingAgent.labels[PARENT_AGENT_ID_LABEL];
    const parent = parentId ? this.agents.get(parentId) : undefined;
    const launch = parent?.config.profileLaunch;
    if (parent && hasManagedWorkers(launch)) {
      const running = this.listAgents().filter(
        (agent) =>
          agent.id !== agentId &&
          agent.labels[PARENT_AGENT_ID_LABEL] === parent.id &&
          (isAgentBusy(agent.lifecycle) || this.runs.hasRun(agent.id)),
      ).length;
      const limit = managedWorkerLimit(launch.profile);
      if (limit !== null && running >= limit) {
        throw new Error(
          "Worker limit reached. Wait for a worker to finish before starting another.",
        );
      }
    }
  }

  streamAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    this.assertAcceptingAgentRegistrations();
    if (this.collectingRuntimes.has(agentId) || (!this.agents.has(agentId) && this.registry))
      return this.streamAfterRuntimeCollection(agentId, prompt, options);
    const existingAgent = this.requireSessionAgent(agentId);
    this.assertNotAutomaticallyClosing(agentId);
    this.assertQuotaNotPaused(agentId);
    existingAgent.session.assertPromptFits?.(prompt, options);
    options?.automaticRecoveryPermit?.assertValidForDispatch();
    this.takeOverUsageLimitHold(existingAgent, options);
    this.assertManagedWorkerStartAllowed(existingAgent, agentId);
    this.logger.trace(
      {
        agentId,
        provider: existingAgent.provider,
        sessionId: existingAgent.persistence?.sessionId ?? undefined,
        turnId: existingAgent.activeForegroundTurnId ?? undefined,
        lifecycle: existingAgent.lifecycle,
        activeForegroundTurnId: existingAgent.activeForegroundTurnId,
        hasTrackedRun: this.runs.hasRun(agentId),
        promptType: typeof prompt === "string" ? "string" : "structured",
        hasRunOptions: Boolean(options),
      },
      "agent.manager.stream.request",
    );
    if (existingAgent.activeForegroundTurnId || this.runs.hasRun(agentId)) {
      this.logger.trace(
        {
          agentId,
          provider: existingAgent.provider,
          sessionId: existingAgent.persistence?.sessionId ?? undefined,
          turnId: existingAgent.activeForegroundTurnId ?? undefined,
          lifecycle: existingAgent.lifecycle,
          hasTrackedRun: this.runs.hasRun(agentId),
        },
        "agent.manager.stream.reject",
      );
      throw new Error(`Agent ${agentId} already has an active run`);
    }

    const agent = existingAgent;
    const isReplacement = agent.pendingReplacement;
    agent.lastError = undefined;

    if (!options?.automaticRecoveryPermit) this.stoppedRestartContinuations.delete(agentId);
    const pendingRun = this.runs.createPendingRun(agentId);

    const streamForwarder = async function* streamForwarder(this: AgentManager) {
      let turnId: string;
      let turnStream: ReturnType<AgentRunState["createTurnStream"]> | null = null;
      turnId = await this.startPendingForegroundTurn({
        agent,
        agentId,
        pendingRun,
        prompt,
        options,
      });

      if (isReplacement) {
        agent.pendingReplacement = false;
      }
      const turnStartedAt = new Date();
      this.runs.settleForegroundStart(pendingRun, { status: "started", turnId });
      agent.activeForegroundTurnId = turnId;
      this.openActiveTurn(agent, turnId, turnStartedAt);
      agent.attention = { requiresAttention: false };
      agent.lifecycle = "running";
      this.touchUpdatedAt(agent);
      // AgentManager owns the accepted-turn boundary. Publish liveness before the canonical
      // prompt so clients can retire optimistic activity without painting an idle frame.
      // The provider's duplicate start for this turn is suppressed at the ingestion boundary.
      this.dispatchStream(
        agent.id,
        { type: "turn_started", provider: agent.provider, turnId },
        { timestamp: turnStartedAt.toISOString() },
      );
      const stagedSubmittedPromptEcho = options?.clientMessageId
        ? pendingRun.stagedEvents.find(
            (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
              event.type === "timeline" &&
              event.item.type === "user_message" &&
              event.item.clientMessageId === options.clientMessageId,
          )
        : undefined;
      if (options?.clientMessageId) {
        this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {
          messageId: options.clientMessageId,
          intent: options.intent,
          origin: options.origin,
          queuedMessage: options.queuedMessage,
          turnId,
          providerMessageId:
            stagedSubmittedPromptEcho?.item.type === "user_message"
              ? stagedSubmittedPromptEcho.item.messageId
              : undefined,
        });
      }
      for (const stagedEvent of pendingRun.stagedEvents.splice(0)) {
        const isAcceptedTurnStart =
          stagedEvent.type === "turn_started" && getAgentStreamEventTurnId(stagedEvent) === turnId;
        if (isAcceptedTurnStart || stagedEvent === stagedSubmittedPromptEcho) {
          continue;
        }
        this.enqueueSessionEvent(agent.id, stagedEvent);
      }
      this.emitState(agent);
      this.logger.trace(
        {
          agentId,
          provider: agent.provider,
          sessionId: agent.persistence?.sessionId ?? undefined,
          turnId,
          lifecycle: agent.lifecycle,
          activeForegroundTurnId: agent.activeForegroundTurnId,
        },
        "agent.manager.stream.start",
      );

      turnStream = this.runs.createTurnStream(turnId);
      this.runs.addWaiter(agent, turnStream.waiter);

      try {
        const acceptedTurnStartedEvent: AgentStreamEvent = {
          type: "turn_started",
          provider: agent.provider,
          turnId,
        };
        yield acceptedTurnStartedEvent;
        for await (const event of turnStream.events(isTurnTerminalEvent)) {
          yield event;
        }
      } finally {
        if (turnStream) {
          this.runs.deleteWaiter(agent, turnStream.waiter);
        }
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        if (!agent.activeForegroundTurnId) {
          await this.refreshRuntimeInfo(agent);
        }
      }
    }.call(this);

    return streamForwarder;
  }

  private finalizeForegroundTurn(agent: ActiveManagedAgent, turnId?: string): void {
    const mutableAgent = agent;
    this.restartDrainPendingSteer.delete(mutableAgent.id);
    if (turnId) {
      this.runs.rememberFinalizedTurn(mutableAgent, turnId);
    }
    mutableAgent.activeForegroundTurnId = null;
    this.applyActiveTurnTerminal(mutableAgent, turnId);
    const terminalError = mutableAgent.lastError;
    const shouldHoldBusyForReplacement = mutableAgent.pendingReplacement && !terminalError;
    let nextLifecycle: "running" | "error" | "idle";
    if (shouldHoldBusyForReplacement) {
      nextLifecycle = "running";
    } else if (terminalError) {
      nextLifecycle = "error";
    } else {
      nextLifecycle = "idle";
    }
    mutableAgent.lifecycle = nextLifecycle;
    const persistenceHandle =
      mutableAgent.session.describePersistence() ??
      (mutableAgent.runtimeInfo?.sessionId
        ? { provider: mutableAgent.provider, sessionId: mutableAgent.runtimeInfo.sessionId }
        : null);
    if (persistenceHandle) {
      mutableAgent.persistence = normalizePersistenceForConfig(
        persistenceHandle,
        mutableAgent.config,
      );
    }
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: mutableAgent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: mutableAgent.lifecycle,
        terminalError,
        pendingReplacement: mutableAgent.pendingReplacement,
      },
      "agent.manager.finalize",
    );
    if (!shouldHoldBusyForReplacement) {
      this.touchUpdatedAt(mutableAgent);
      this.emitState(mutableAgent);
    }
  }

  private openActiveTurn(agent: ActiveManagedAgent, turnId: string, startedAt: Date): void {
    agent.activeTurnId = turnId;
    agent.activeTurnStartedAt = startedAt;
  }

  private applyActiveTurnTerminal(
    agent: ActiveManagedAgent,
    turnId?: string,
    fromHistory = false,
  ): ActiveTurnTerminalDisposition {
    if (fromHistory) return "stale";
    if (!agent.activeTurnId) return "untracked";
    if (turnId && agent.activeTurnId !== turnId) return "stale";
    agent.activeTurnId = null;
    agent.activeTurnStartedAt = null;
    return "closed_current";
  }

  async replaceAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.assertAcceptingAgentRegistrations();
    const snapshot = this.requireAgent(agentId);
    // Refuse before cancelling: cancelling the release's reservation must not reopen admission.
    this.assertNotAutomaticallyClosing(agentId);
    this.assertQuotaNotPaused(agentId);
    if (
      snapshot.lifecycle !== "running" &&
      !snapshot.activeForegroundTurnId &&
      !this.runs.hasRun(agentId)
    ) {
      return this.streamAgent(agentId, prompt, options);
    }

    const agent = this.requireSessionAgent(agentId);
    // An undeliverable prompt must not cancel the turn it would replace.
    agent.session.assertPromptFits?.(prompt, options);
    agent.pendingReplacement = true;
    agent.lifecycle = "running";
    this.touchUpdatedAt(agent);
    this.emitState(agent);

    try {
      await this.cancelAgentRunBefore(agentId, "replace");
      return this.streamAgent(agentId, prompt, options);
    } catch (error) {
      const latest = this.agents.get(agentId);
      if (latest) {
        latest.pendingReplacement = false;
      }
      throw error;
    }
  }

  async steerAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentSteerOptions,
  ): Promise<SteerResult> {
    const agent = this.requireSessionAgent(agentId);
    this.assertQuotaNotPaused(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId || !agent.session.steerActiveTurn) {
      return { status: "unavailable" };
    }
    const result = await this.runSteerAdmission(agent, expectedTurnId, async () => {
      const admission = await agent.session.steerActiveTurn!(prompt, {
        ...options,
        expectedTurnId,
      });
      if (admission.status === "accepted") {
        await this.recordAcceptedSteer(
          agent,
          prompt,
          options?.clientMessageId,
          expectedTurnId,
          admission.providerMessageId,
          options?.intent,
          options?.origin,
        );
      }
      return admission;
    });
    // An unavailable answer is only safe to fall back from while this admission
    // still owns the active turn. Never let an A admission replace a later B.
    if (result.status === "unavailable" && agent.activeTurnId !== expectedTurnId) {
      throw new SteerNotAdmittedError();
    }
    return result;
  }

  /**
   * fallback "defer" never cancels the running turn: a refused steer reports busy so the caller
   * can deliver at the next turn boundary. Agent messages use it, because providers such as
   * ACP Antigravity only accept a steer while the turn waits on background tools, and replacing
   * a coordinator's turn for every child notification discards the work it was doing.
   */
  async steerOrReplaceActiveTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentSteerOptions,
    fallback: "replace" | "defer" = "replace",
  ): Promise<ActiveTurnSteerDispatchResult> {
    // During a restart hold a message may still join a turn that is already running: that adds
    // no new work, and it lets a coordinator waiting on a child's reply finish its turn. Starting
    // or replacing a turn stays held.
    const holding = this.restartDrainId !== null;
    if (!holding) this.assertAcceptingAgentRegistrations();
    else if (!this.acceptingAgentRegistrations) throw new AgentManagerShuttingDownError();
    // A turn that is still starting has no id to steer yet. Replacing it would drop its
    // prompt, so wait until it is accepted (or fails) and steer the turn it became.
    await this.runs.waitForForegroundStart(agentId);
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId) {
      this.assertAcceptingAgentRegistrations();
      return { status: "inactive" };
    }
    // A refused steer would otherwise fall back to replacing the running turn.
    agent.session.assertPromptFits?.(prompt);

    const result = agent.session.steerActiveTurn
      ? await this.runSteerAdmission(agent, expectedTurnId, async () => {
          const admission = await agent.session.steerActiveTurn!(prompt, {
            ...options,
            expectedTurnId,
          });
          if (admission.status === "accepted") {
            await this.recordAcceptedSteer(
              agent,
              prompt,
              options?.clientMessageId,
              expectedTurnId,
              admission.providerMessageId,
              options?.intent,
              options?.origin,
            );
          }
          return admission;
        })
      : { status: "unavailable" as const };
    if (result.status === "accepted") {
      return { status: "steered" };
    }
    if (result.status === "busy") {
      if (fallback === "defer") return { status: "busy" };
      throw new Error(result.message);
    }
    if (fallback === "defer") {
      return agent.activeForegroundTurnId === null && agent.activeTurnId === expectedTurnId
        ? { status: "inactive" }
        : { status: "busy" };
    }
    this.assertAcceptingAgentRegistrations();

    // Providers without autonomous steering keep their existing dispatch behavior. The shared
    // admission may recognize the turn, but only an accepted steer can own it without replacement.
    if (agent.activeForegroundTurnId === null && agent.activeTurnId === expectedTurnId) {
      return { status: "inactive" };
    }

    await this.beforeSteerUnavailableFallback?.({ agentId, expectedTurnId });
    // The provider and fallback hook can both yield while a restart hold begins.
    this.assertAcceptingAgentRegistrations();
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    return {
      status: "replaced",
      iterator: await this.replaceAdmittedForegroundTurn(
        agent,
        expectedTurnId,
        prompt,
        stripSteerOptions(options),
      ),
    };
  }

  private assertSteerAdmissionOwnsTurn(agent: ActiveManagedAgent, expectedTurnId: string): void {
    if (agent.activeTurnId !== expectedTurnId) {
      throw new SteerNotAdmittedError();
    }
  }

  private async runSteerAdmission<T>(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runForegroundMutation(agent.id, async () => {
      await this.drainSessionEvents(agent.id);
      this.agentStreamCoalescer.flushFor(agent.id);
      const runner = this.factoryProjects.has(agent.id)
        ? await this.factoryHostRunner(agent.id, agent.workspaceId)
        : null;
      if (runner) this.assertFactoryHostRunner(runner, agent.config, agent.currentModeId);
      if (runner?.role === "delivery")
        throw new ToolAccessError("Factory Delivery turns cannot be steered.");
      this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
      const barrier: SteerEventBarrier = { events: [] };
      this.steerEventBarriers.set(agent.id, barrier);
      try {
        return await operation();
      } finally {
        if (this.steerEventBarriers.get(agent.id) === barrier) {
          this.steerEventBarriers.delete(agent.id);
        }
        for (const event of barrier.events) {
          this.enqueueSessionEvent(agent.id, event);
        }
        await this.drainSessionEvents(agent.id);
      }
    });
  }

  private async runForegroundMutation<T>(
    agentId: string,
    operation: (isLatest: () => boolean) => Promise<T>,
  ): Promise<T> {
    const previous = this.foregroundMutationTails.get(agentId) ?? Promise.resolve();
    const run: Promise<T> = previous
      .catch(() => undefined)
      .then(() => operation(() => this.foregroundMutationTails.get(agentId) === tail));
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.foregroundMutationTails.set(agentId, tail);
    try {
      return await run;
    } finally {
      if (this.foregroundMutationTails.get(agentId) === tail) {
        this.foregroundMutationTails.delete(agentId);
      }
    }
  }

  private async replaceAdmittedForegroundTurn(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    agent.pendingReplacement = true;
    agent.lifecycle = "running";
    this.touchUpdatedAt(agent);
    this.emitState(agent);

    try {
      await this.cancelAgentRunBefore(agent.id, "replace");
      return this.streamAgent(agent.id, prompt, options);
    } catch (error) {
      const latest = this.agents.get(agent.id);
      if (latest) {
        latest.pendingReplacement = false;
      }
      throw error;
    }
  }

  private async recordAcceptedSteer(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string | undefined,
    expectedTurnId: string,
    providerMessageId: string | undefined,
    intent?: "goal",
    origin?: "agent",
  ): Promise<void> {
    if (!clientMessageId) {
      return;
    }
    this.recordSubmittedPrompt(agent, prompt, clientMessageId, "accepted", {
      messageId: clientMessageId,
      turnId: expectedTurnId,
      intent,
      origin,
      ...(providerMessageId ? { providerMessageId } : {}),
    });
    this.emitState(agent);
  }

  async waitForAgentRunStart(agentId: string, options?: WaitForAgentStartOptions): Promise<void> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const pendingRun = this.runs.getPendingRun(agentId);
    if (
      (snapshot.lifecycle === "running" || pendingRun?.start.status === "started") &&
      !snapshot.pendingReplacement
    ) {
      return;
    }

    if (!snapshot.activeForegroundTurnId && !pendingRun && !snapshot.pendingReplacement) {
      throw new Error(`Agent ${agentId} has no pending run`);
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent_start aborted");
    }

    await new Promise<void>((resolvePromise, reject) => {
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent_start aborted"));
        return;
      }

      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finishOk = () => {
        cleanup();
        resolvePromise();
      };

      const finishErr = (error: unknown) => {
        cleanup();
        reject(error);
      };

      if (options?.signal) {
        abortHandler = () =>
          finishErr(createAbortError(options.signal, "wait_for_agent_start aborted"));
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      const checkCurrentState = () => {
        const current = this.getAgent(agentId);
        if (!current) {
          finishErr(new Error(`Agent ${agentId} not found`));
          return true;
        }

        const currentPendingRun = this.runs.getPendingRun(agentId);
        if (
          (current.lifecycle === "running" || currentPendingRun?.start.status === "started") &&
          !current.pendingReplacement
        ) {
          finishOk();
          return true;
        }

        if (currentPendingRun?.start.status === "failed") {
          finishErr(new Error(currentPendingRun.start.error));
          return true;
        }

        if (current.lifecycle === "error" && !currentPendingRun) {
          finishErr(new Error(current.lastError ?? `Agent ${agentId} failed to start`));
          return true;
        }

        if (!currentPendingRun && !current.activeForegroundTurnId && !current.pendingReplacement) {
          finishErr(new Error(`Agent ${agentId} run finished before starting`));
          return true;
        }

        return false;
      };

      unsubscribe = this.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.id !== agentId) {
            return;
          }
          checkCurrentState();
        },
        { agentId, replayState: false },
      );

      checkCurrentState();
    });
  }

  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void> {
    const agent = this.requireAgent(agentId);
    if (response.behavior === "allow" && this.factoryProjects.has(agentId))
      throw new ToolAccessError("Factory Host runners cannot receive tool approval overrides.");
    if (agent.inFlightPermissionResponses.has(requestId)) {
      throw new Error("A response to this permission request is already being submitted");
    }
    agent.inFlightPermissionResponses.add(requestId);

    try {
      const result = await agent.session.respondToPermission(requestId, response);
      agent.pendingPermissions.delete(requestId);

      try {
        await this.refreshSessionState(agent);
      } catch {
        // Ignore refresh errors - state sync after permission approval is best effort.
      }

      this.touchUpdatedAt(agent);
      await this.persistSnapshot(agent);
      this.emitState(agent);

      const bufferedResolution = agent.bufferedPermissionResolutions.get(requestId);
      if (bufferedResolution) {
        agent.bufferedPermissionResolutions.delete(requestId);
        this.dispatchStream(agent.id, bufferedResolution, { timestamp: new Date().toISOString() });
      }

      return result;
    } finally {
      agent.inFlightPermissionResponses.delete(requestId);
      agent.bufferedPermissionResolutions.delete(requestId);
    }
  }

  async cancelAgentRun(
    agentId: string,
    options?: { reason: "manual" },
  ): Promise<AgentRunCancellationResult> {
    const controlled = this.agents.get(agentId);
    if (controlled?.config.controllerExecutionId) {
      const controls = this.controllerSessions.get(agentId);
      if (!controls) throw new Error("Controller execution requires recovery before stopping.");
      await controls.stop();
      await controls.assertSettled();
      return { status: "settled" };
    }
    if (options?.reason === "manual") {
      this.stoppedRestartContinuations.add(agentId);
      try {
        await this.messageQueueControl?.abandonRestartContinuation?.(agentId);
        // Revoke automatic goal resumption without changing queue delivery.
        await this.releaseQueueGoalHold(agentId);
        await this.pauseGoalForManualStop(agentId);
      } catch (error) {
        // Goal confirmation failures must not prevent the user's stop from
        // reaching the current provider turn.
        if (this.hasInFlightRun(agentId)) {
          await this.runForegroundMutation(agentId, () => this.cancelAgentRunNow(agentId));
        }
        throw error;
      }
      const hadRun = this.hasInFlightRun(agentId);
      if (await this.stopQuotaReserveManually(agentId)) {
        return { status: hadRun ? "settled" : "not_running" };
      }
      if (!hadRun) return { status: "not_running" };
    }
    const cancellation = this.runForegroundMutation(agentId, () => this.cancelAgentRunNow(agentId));
    this.pendingCancellations.set(agentId, cancellation);
    try {
      return await cancellation;
    } finally {
      if (this.pendingCancellations.get(agentId) === cancellation) {
        this.pendingCancellations.delete(agentId);
      }
    }
  }

  private async pauseGoalForManualStop(agentId: string): Promise<void> {
    if (!this.requireSessionAgent(agentId).session.goals) return;
    await this.withQueueGoalMutation(agentId, async () => {
      const current = await this.readAgentGoal(agentId);
      if (current.status !== "ready")
        throw new Error("The goal state could not be confirmed while stopping the task.");
      if (current.goal?.status !== "active" && current.goal?.status !== "blocked") return;
      const paused = await this.setAgentGoalUnlocked(
        agentId,
        { status: "paused" },
        { recordSubmission: false },
      );
      if (paused.status !== "ready" || paused.goal?.status !== "paused")
        throw new Error("The goal pause could not be confirmed while stopping the task.");
    });
  }

  private async stopQuotaReserveManually(agentId: string): Promise<boolean> {
    const agent = this.requireAgent(agentId);
    const parentId = agent.labels[PARENT_AGENT_ID_LABEL];
    const parent = parentId
      ? (this.agents.get(parentId) ?? this.registry?.getLoadedRecord(parentId))
      : undefined;
    if (!agent.config.quotaReserve && parent?.config?.quotaReserve?.policy.kind !== "protected") {
      return false;
    }
    const nowMs = this.now();
    // A worker without its own quota scope still needs a durable manual stop.
    // Off avoids inventing subscription windows for a local provider.
    agent.config.quotaReserve ??= {
      policy: { kind: "off" },
      state: { kind: "ready", revision: 0, changedAt: new Date(nowMs).toISOString() },
    };
    await this.updateQuotaReserveState(agentId, {
      trigger: "manual_stop",
      observation: { windows: [], requiredWindowIds: [], observedAtMs: null, nowMs, maxAgeMs: 0 },
    });
    return true;
  }

  private async cancelAgentRunNow(agentId: string): Promise<AgentRunCancellationResult> {
    const agent = this.requireSessionAgent(agentId);
    const run =
      this.runs.getRun(agentId) ??
      (agent.lifecycle === "running" ? this.runs.trackAutonomousRun(agentId, null) : null);
    if (!run) {
      return { status: "not_running" };
    }

    const interruptAcknowledged = await this.interruptSession(agent.session, agentId);
    const settlement = await this.waitWithTimeout({
      operation: run.settledPromise,
      timeoutMs: interruptAcknowledged
        ? INTERRUPT_SESSION_TIMEOUT_MS
        : this.rescueTimeouts.interruptSessionMs,
    });

    if (!interruptAcknowledged) {
      return { status: settlement === "completed" ? "settled" : "refused" };
    }

    const runTurnId = this.runs.getTurnId(agentId);
    if (settlement === "timed_out" && runTurnId) {
      this.logger.warn(
        { agentId, turnId: runTurnId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
        turnId: runTurnId,
      });
      await run.settledPromise;
    } else if (settlement === "timed_out" && run.kind === "foreground") {
      this.logger.warn(
        { agentId, kind: run.kind },
        "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
      );
      this.runs.settleForegroundRun(agentId, run.token);
      if (!agent.pendingReplacement) {
        agent.lifecycle = "idle";
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      }
    } else if (settlement === "timed_out" && run.kind === "autonomous") {
      this.logger.warn(
        { agentId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
      });
    }

    if (agent.pendingPermissions.size > 0) {
      this.resolvePendingPermissionsForAgent(agent, agent.provider, undefined, "Interrupted");
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    }
    return { status: "settled" };
  }

  private async cancelAgentRunBefore(
    agentId: string,
    action: "reload" | "replace" | "rewind",
  ): Promise<void> {
    const result = await this.cancelAgentRun(agentId);
    if (result.status === "refused") {
      throw new AgentRunCancellationError(agentId, action);
    }
  }

  private async interruptSession(session: AgentSession, agentId: string): Promise<boolean> {
    try {
      const result = await this.waitWithTimeout({
        operation: session.interrupt(),
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
        onLateError: (error) => {
          this.logger.warn(
            { err: error, agentId },
            "Session interrupt failed after timeout during cancel",
          );
        },
      });

      if (result === "timed_out") {
        this.logger.warn(
          { agentId, timeoutMs: this.rescueTimeouts.interruptSessionMs },
          "Timed out interrupting session during cancel",
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error({ err: error, agentId }, "Failed to interrupt session");
      return false;
    }
  }

  getPendingPermissions(agentId: string): AgentPermissionRequest[] {
    const agent = this.requireSessionAgent(agentId);
    return Array.from(agent.pendingPermissions.values());
  }

  private peekPendingPermission(agent: ManagedAgent): AgentPermissionRequest | null {
    const iterator = agent.pendingPermissions.values().next();
    return iterator.done ? null : iterator.value;
  }

  /**
   * Hydrates the runtime timeline from provider history. No-ops if already hydrated.
   */
  async hydrateTimelineFromProvider(
    agentId: string,
    options?: HydrateTimelineOptions,
  ): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    try {
      await this.hydrateTimelineFromLegacyProviderHistory(agent, options);
      // Quiet history hydration still needs to restore descriptors cleared by an unloaded list.
      // Publish the final snapshot without replaying the parent's timeline or child history.
      for (const subagent of this.providerSubagents.list(agentId)) {
        this.dispatch({ type: "provider_subagent", event: { type: "upsert", subagent } });
      }
    } finally {
      // Rows from history are committed (or were already); held live events may follow them now.
      agent.session.historyApplied?.();
    }
  }

  async rewind(agentId: string, messageId: string, mode: RewindMode): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    // Rewind cancels any reservation, so it must not run while an idle release is closing.
    this.assertNotAutomaticallyClosing(agentId);
    const submittedRow = this.timelineStore
      .getRows(agentId)
      .find(
        (row) =>
          row.item.type === "user_message" &&
          row.item.messageId === messageId &&
          row.item.clientMessageId === messageId,
      );
    if (submittedRow && !submittedRow.providerMessageId) {
      throw new Error("Cannot rewind before the provider acknowledges the submitted prompt");
    }
    const providerMessageId = submittedRow?.providerMessageId ?? messageId;

    // Reserve an idle agent before queue persistence yields to new prompts.
    let lock = this.hasInFlightRun(agentId) ? undefined : this.runs.createPendingRun(agentId);
    try {
      if (mode !== "files") await this.messageQueueControl?.pause(agentId);
      if (!lock) {
        await this.cancelAgentRunBefore(agentId, "rewind");
        lock = this.runs.createPendingRun(agentId);
      }
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.start",
      );
      if (mode !== "files" && this.messageQueueControl) {
        const rows = this.timelineStore.getRows(agentId);
        const target = rows.findIndex(
          (row) =>
            row.item.type === "user_message" &&
            (row.item.messageId === messageId ||
              row.item.clientMessageId === messageId ||
              row.providerMessageId === providerMessageId),
        );
        if (target < 0 && (await this.messageQueueControl.acceptedHistory(agentId)).length) {
          throw new Error("Reload the conversation before rewinding queued message history.");
        }
        const removedIds = rows.slice(Math.max(0, target)).flatMap((row) => {
          if (row.item.type !== "user_message") return [];
          return [row.item.messageId, row.item.clientMessageId, row.providerMessageId].filter(
            (id): id is string => typeof id === "string",
          );
        });
        await this.messageQueueControl.suppressHistoryRestoration(agentId, removedIds);
      }
      await invokeRewindCapability(agent.session, { messageId: providerMessageId, mode });
      if (mode !== "files") {
        await this.hydrateTimelineFromProvider(agentId, {
          force: true,
          broadcast: true,
          broadcastTimeline: false,
        });
        this.dispatch({
          type: "timeline_replacement",
          agentId,
          epoch: this.timelineStore.getEpoch(agentId),
        });
      }
      // Rewind stages provider events under the run lock; publish its final state directly.
      this.refreshSessionPersistence(agent);
      await this.refreshSessionState(agent, { emit: false });
      await this.persistSnapshot(agent);
      this.emitState(agent, { persist: false });
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.complete",
      );
    } catch (error) {
      // Native rewind can commit a fork before history refresh fails. Recovery
      // must resume that latest handle rather than the abandoned conversation.
      this.refreshSessionPersistence(agent);
      await this.persistSnapshot(agent);
      this.logger.warn(
        { err: error, agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.failed",
      );
      throw error;
    } finally {
      if (lock) this.runs.settleForegroundRun(agentId, lock.token);
    }
  }

  async deleteAgentState(agentId: string): Promise<void> {
    this.discardRetainedAgentState(agentId);
    await this.deleteCommittedTimeline(agentId);
  }

  notifyAgentRemoved(agent: Pick<StoredAgentRecord, "id" | "workspaceId" | "internal">): void {
    this.dispatch({
      type: "agent_removed",
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      internal: agent.internal === true,
    });
  }

  async deleteCommittedTimeline(agentId: string): Promise<void> {
    await this.durableTimelineStore?.deleteAgent(agentId);
  }

  async getLastAssistantMessage(agentId: string): Promise<string | null> {
    if (this.isPrivateFactoryAcceptance(agentId)) return null;
    if (!this.timelineStore.has(agentId)) {
      return (await this.durableTimelineStore?.getLastAssistantMessage(agentId)) ?? null;
    }
    return await this.getLastAssistantMessageFromStores(agentId);
  }

  async getLastAssistantMessageReceipt(
    agentId: string,
  ): Promise<{ text: string; id: string } | null> {
    if (this.isPrivateFactoryAcceptance(agentId)) return null;
    if (!this.timelineStore.has(agentId)) {
      const durableRows = await this.durableTimelineStore?.getCommittedRows(agentId);
      const durable = durableRows ? this.getLastAssistantReceiptFromRows(durableRows) : null;
      return durable ? { text: durable.text, id: durable.id } : null;
    }
    const liveRows = this.timelineStore.getRows(agentId);
    const liveSegment = this.getLastAssistantReceiptFromRows(liveRows);
    if (!this.durableTimelineStore) {
      return liveSegment ? { text: liveSegment.text, id: liveSegment.id } : null;
    }
    if (!liveSegment) {
      const durableRows = await this.durableTimelineStore.getCommittedRows(agentId);
      const durable = this.getLastAssistantReceiptFromRows(durableRows);
      return durable ? { text: durable.text, id: durable.id } : null;
    }
    if (!liveSegment.startsAtBeginning) {
      return { text: liveSegment.text, id: liveSegment.id };
    }
    const durableRows = await this.durableTimelineStore.getCommittedRows(agentId);
    const prefix = this.getContiguousPrecedingAssistantPrefix(
      durableRows,
      liveSegment.startSeq,
      liveSegment.turnId,
    );
    return {
      text: prefix ? `${prefix}${liveSegment.text}` : liveSegment.text,
      id: liveSegment.id,
    };
  }

  private getContiguousPrecedingAssistantPrefix(
    durableRows: readonly AgentTimelineRow[],
    liveStartSeq: number,
    turnId: string,
  ): string {
    const chunks: string[] = [];
    let expectedSeq = liveStartSeq - 1;
    for (let i = durableRows.length - 1; i >= 0; i--) {
      const row = durableRows[i];
      if (row.seq > expectedSeq) continue;
      if (row.seq < expectedSeq) break;
      if (row.item.type !== "assistant_message" || (row.turnId ?? "") !== turnId) break;
      chunks.push(row.item.text);
      expectedSeq -= 1;
    }
    return chunks.toReversed().join("");
  }

  private getLastAssistantReceiptFromRows(
    rows: readonly (AgentTimelineRow | ProjectedTimelineRow)[],
  ): {
    text: string;
    id: string;
    startSeq: number;
    endSeq: number;
    turnId: string;
    startsAtBeginning: boolean;
  } | null {
    const chunks: string[] = [];
    let endSeq = -1;
    let startSeq = -1;
    let turnId = "";
    let startsAtBeginning = false;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.item.type !== "assistant_message") {
        if (chunks.length) break;
        continue;
      }
      const rowStartSeq =
        "seqStart" in row && typeof row.seqStart === "number" ? row.seqStart : row.seq;
      const rowEndSeq = "seqEnd" in row && typeof row.seqEnd === "number" ? row.seqEnd : row.seq;
      const rowTurnId = row.turnId ?? "";
      if (endSeq < 0) {
        endSeq = rowEndSeq;
        turnId = rowTurnId;
      } else if (rowTurnId !== turnId || rowEndSeq !== startSeq - 1) {
        break;
      }
      startSeq = rowStartSeq;
      chunks.push(row.item.text);
      startsAtBeginning = i === 0;
    }
    if (!chunks.length) return null;
    return {
      text: chunks.toReversed().join(""),
      id: `timeline:${endSeq}:${turnId}`,
      startSeq,
      endSeq,
      turnId,
      startsAtBeginning,
    };
  }

  private getLastAssistantMessageFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): string | null {
    return this.getLastAssistantMessageSegmentFromTimeline(timeline)?.text ?? null;
  }

  private getLastAssistantMessageSegmentFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): { text: string; startsAtBeginning: boolean } | null {
    // Collect the last contiguous assistant messages (Claude streams chunks)
    const chunks: string[] = [];
    let startsAtBeginning = false;
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type !== "assistant_message") {
        if (chunks.length) {
          break;
        }
        continue;
      }
      chunks.push(item.text);
      startsAtBeginning = i === 0;
    }

    if (!chunks.length) {
      return null;
    }

    return {
      text: chunks.toReversed().join(""),
      startsAtBeginning,
    };
  }

  private async getLastAssistantMessageFromStores(agentId: string): Promise<string | null> {
    const liveTimeline = this.timelineStore.getItems(agentId);
    const liveSegment = this.getLastAssistantMessageSegmentFromTimeline(liveTimeline);
    if (!this.durableTimelineStore) {
      return liveSegment?.text ?? null;
    }
    if (!liveSegment) {
      return await this.durableTimelineStore.getLastAssistantMessage(agentId);
    }
    if (!liveSegment.startsAtBeginning) {
      return liveSegment.text;
    }
    const lastDurableItem = await this.durableTimelineStore.getLastItem(agentId);
    if (lastDurableItem?.type !== "assistant_message") {
      return liveSegment.text;
    }
    const durableMessage = await this.durableTimelineStore.getLastAssistantMessage(agentId);
    return durableMessage ? `${durableMessage}${liveSegment.text}` : liveSegment.text;
  }

  private async getLastItemFromStores(agentId: string): Promise<AgentTimelineItem | null> {
    const lastLiveItem = this.timelineStore.getLastItem(agentId);
    return lastLiveItem ?? (await this.durableTimelineStore?.getLastItem(agentId)) ?? null;
  }

  async waitForAgentEvent(
    agentId: string,
    options?: WaitForAgentOptions,
  ): Promise<WaitForAgentResult> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const pendingForegroundRun = this.runs.getPendingRun(agentId);
    const hasForegroundTurn =
      Boolean(snapshot.activeForegroundTurnId) || Boolean(pendingForegroundRun);

    const immediatePermission = this.peekPendingPermission(snapshot);
    if (immediatePermission) {
      return {
        status: snapshot.lifecycle,
        permission: immediatePermission,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    const initialStatus = snapshot.lifecycle;
    const initialBusy = isAgentBusy(initialStatus) || hasForegroundTurn;
    const waitForActive = options?.waitForActive ?? false;
    if (!waitForActive && !initialBusy) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }
    if (waitForActive && !initialBusy && !hasForegroundTurn) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent aborted");
    }

    return await new Promise<WaitForAgentResult>((resolvePromise, reject) => {
      // Bug #1 Fix: Check abort signal AGAIN inside Promise constructor
      // to avoid race condition between pre-Promise check and abort listener registration
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent aborted"));
        return;
      }

      let currentStatus: AgentLifecycleStatus = initialStatus;
      let hasStarted =
        isAgentBusy(initialStatus) ||
        Boolean(snapshot.activeForegroundTurnId) ||
        pendingForegroundRun?.start.status === "started";
      let terminalStatusOverride: AgentLifecycleStatus | null = null;
      let finished = false;

      // Bug #3 Fix: Declare unsubscribe and abortHandler upfront so cleanup can reference them
      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        // Clean up subscription
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }

        // Clean up abort listener
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finish = (permission: AgentPermissionRequest | null) => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        void this.getLastAssistantMessage(agentId)
          .then((lastMessage) => {
            resolvePromise({
              status: currentStatus,
              permission,
              lastMessage,
            });
            return;
          })
          .catch(reject);
      };

      // Bug #3 Fix: Set up abort handler BEFORE subscription
      // to ensure cleanup handlers exist before callback can fire
      if (options?.signal) {
        abortHandler = () => {
          cleanup();
          reject(createAbortError(options.signal, "wait_for_agent aborted"));
        };
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      // Bug #3 Fix: Now subscribe with cleanup handlers already in place
      // This prevents race condition if callback fires synchronously with replayState: true
      unsubscribe = this.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            currentStatus = event.agent.lifecycle;
            const pending = this.peekPendingPermission(event.agent);
            if (pending) {
              finish(pending);
              return;
            }
            if (isAgentBusy(event.agent.lifecycle)) {
              hasStarted = true;
              return;
            }
            if (!waitForActive || hasStarted) {
              if (terminalStatusOverride) {
                currentStatus = terminalStatusOverride;
              }
              finish(null);
            }
            return;
          }

          if (event.type === "agent_stream") {
            if (event.event.type === "permission_requested") {
              finish(event.event.request);
              return;
            }
            if (event.event.type === "turn_failed") {
              hasStarted = true;
              terminalStatusOverride = "error";
              return;
            }
            if (event.event.type === "turn_completed") {
              hasStarted = true;
            }
            if (event.event.type === "turn_canceled") {
              hasStarted = true;
            }
          }
        },
        { agentId, replayState: true },
      );
    });
  }

  private async restoreGoalPersistence(
    managed: ActiveManagedAgent,
    /** A registration that commits a profile switch replaces the stored list. */
    registration?: { profileSwitches?: ProfileSwitchRecord[] },
  ): Promise<void> {
    const record = await this.registry?.get(managed.id);
    managed.tasks = record?.tasks;
    managed.journal = record?.journal;
    managed.questions = record?.questions;
    const managedTasks = managed.tasks?.filter((task) => task.source === "vorteo") ?? [];
    for (const item of this.timelineStore.getItems(managed.id)) {
      if (item.type === "todo") {
        managed.tasks = [...item.items.filter((task) => task.source !== "vorteo"), ...managedTasks];
      }
    }
    managed.goalSubmissions = record?.goalSubmissions;
    managed.profileSwitches = registration?.profileSwitches ?? record?.profileSwitches;
    managed.blockedGoalReviewNeeded = record?.blockedGoalReviewNeeded;
    managed.queueGoalHold = record?.queueGoalHold;
  }

  private async registerSession(
    session: AgentSession,
    config: AgentSessionConfig,
    agentId: string,
    options?: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      timeline?: AgentTimelineItem[];
      timelineRows?: AgentTimelineRow[];
      timelineNextSeq?: number;
      persistence?: AgentPersistenceHandle;
      historyPrimed?: boolean;
      lastUsage?: AgentUsage;
      lastError?: string;
      attention?: AttentionState;
      /**
       * Bringing a known agent back, rather than starting a new one. Its timestamps and
       * attention come from what was already recorded, and installing the session is not
       * activity in it.
       */
      restoring?: boolean;
      /** Replaces the stored switch list when this registration commits a profile switch. */
      profileSwitches?: ProfileSwitchRecord[];
      initialTitle?: string | null;
      publishWhenReady?: boolean;
      workspaceId?: string;
      owner?: AgentOwner;
      createdByAgentId?: string | null;
      launchEnv?: Record<string, string>;
      workerGovernance?: WorkerGovernance;
    },
  ): Promise<ManagedAgent> {
    let registered = false;
    try {
      this.assertRegistrationCanFinish();
      const resolvedAgentId = validateAgentId(agentId, "registerSession");
      if (this.agents.has(resolvedAgentId)) {
        throw new Error(`Agent with id ${resolvedAgentId} already exists`);
      }
      const { title: initialPersistedTitle, authority } = await this.readRegistrationMetadata(
        resolvedAgentId,
        config,
        options?.initialTitle ?? null,
      );

      const now = new Date();
      const { durableTimelineHasRows } = await this.initializeAgentTimelineForRegister({
        agentId: resolvedAgentId,
        now,
        options,
      });

      const managed = this.buildManagedAgentForRegister({
        resolvedAgentId,
        session,
        config,
        now,
        durableTimelineHasRows,
        options,
      });

      Object.assign(managed, authority);
      await this.restoreGoalPersistence(managed, options);
      // Read history before publishing the agent: a provider failure must leave the
      // session unregistered so the registration catch closes it.
      const startupHistory = await this.readRegistrationHistory(managed);

      this.assertRegistrationCanFinish();
      this.restoreLatestQuotaReserve(resolvedAgentId, managed.config);
      const authorityWrite = this.persistRegistrationAuthority(
        managed,
        initialPersistedTitle,
        options,
      );
      if (authorityWrite) {
        await authorityWrite;
        this.assertRegistrationCanFinish();
      }
      this.agents.set(resolvedAgentId, managed);
      registered = true;
      void this.deliverPendingAnswers(resolvedAgentId).catch((error: unknown) => {
        this.logger.warn(
          { err: error, agentId: resolvedAgentId },
          "Open question answer delivery is pending",
        );
      });
      // Initialize previousStatus to track transitions
      this.previousStatuses.set(resolvedAgentId, managed.lifecycle);
      await this.applyRegistrationHistory(managed, startupHistory);
      await this.refreshRuntimeInfo(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      await this.persistSnapshot(managed, {
        title: initialPersistedTitle,
      });
      this.assertAgentRegistrationActive(managed);
      if (!options?.publishWhenReady) {
        this.emitState(managed, { persist: false });
      }

      await this.refreshSessionState(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      managed.lifecycle = "idle";
      // Stamping now over a restored timestamp rewrote the workspace's "last used" in the
      // sidebar every time a chat was reopened, because workspace `statusEnteredAt` is
      // re-derived from persisted agent `updatedAt` on every daemon start.
      if (!options?.restoring) {
        this.touchUpdatedAt(managed);
      }
      await this.persistSnapshot(managed);
      this.assertAgentRegistrationActive(managed);
      this.emitState(managed, { persist: false });
      this.subscribeToSession(managed);
      await this.drainSessionEvents(managed.id);
      this.assertAgentRegistrationActive(managed);
      this.closedBackgroundWork.delete(resolvedAgentId);
      return { ...managed };
    } catch (error) {
      if (!registered) {
        await this.closeUnregisteredSession(session);
      }
      throw error;
    }
  }

  private async readRegistrationHistory(agent: ActiveManagedAgent): Promise<AgentStreamEvent[]> {
    const history: AgentStreamEvent[] = [];
    if (
      this.isPrivateFactoryAcceptance(agent.id) ||
      agent.historyPrimed ||
      !agent.session.initialTimeline?.length
    )
      return history;
    for await (const event of agent.session.streamHistory()) {
      history.push(limitAgentStreamEventContent(event));
    }
    return history;
  }

  private async applyRegistrationHistory(agent: ActiveManagedAgent, history: AgentStreamEvent[]) {
    if (this.isPrivateFactoryAcceptance(agent.id)) {
      agent.historyPrimed = true;
      return;
    }
    const initial = agent.session.initialTimeline;
    if (!initial?.length) return;
    if (!agent.historyPrimed) {
      // Legacy/imported chats need their existing history before startup rows.
      await this.primeTimelineFromLegacyProviderHistory(agent, false, history);
    } else {
      for (const entry of buildImportedTimelineRows(initial)) {
        this.recordTimeline(agent.id, entry.item, { timestamp: entry.timestamp });
      }
    }
    this.refreshSessionPersistence(agent);
  }

  private restartHoldWaiters = new Set<() => void>();

  private clearRestartDrain(): void {
    this.restartDrainId = null;
    this.restartDrainPendingSteer.clear();
    this.stopRestartSteerRetryTimer();
    // Each waiter removes itself; deleting the current entry during iteration is safe for a Set.
    for (const release of this.restartHoldWaiters) release();
  }

  private ensureRestartSteerRetryTimer(): void {
    if (this.restartDrainRetryTimer || this.restartDrainPendingSteer.size === 0) return;
    this.restartDrainRetryTimer = setInterval(() => {
      const requestId = this.restartDrainId;
      if (!requestId || this.restartDrainPendingSteer.size === 0) {
        this.stopRestartSteerRetryTimer();
        return;
      }
      for (const agentId of Array.from(this.restartDrainPendingSteer.keys())) {
        void this.retryPendingRestartSteer(agentId, requestId);
      }
    }, 2_000);
    this.restartDrainRetryTimer.unref?.();
  }

  private stopRestartSteerRetryTimer(): void {
    if (!this.restartDrainRetryTimer) return;
    clearInterval(this.restartDrainRetryTimer);
    this.restartDrainRetryTimer = null;
  }

  /** Resolves once no restart hold is active, or when the signal aborts. */
  waitForRestartHoldRelease(signal?: AbortSignal): Promise<void> {
    if (!this.restartDrainId || signal?.aborted) return Promise.resolve();
    return new Promise((settle) => {
      const done = () => {
        this.restartHoldWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        settle();
      };
      this.restartHoldWaiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** A restart drains registrations already in progress. Shutdown rejects them. */
  private assertRegistrationCanFinish(): void {
    if (!this.acceptingAgentRegistrations) throw new AgentManagerShuttingDownError();
  }

  private assertAcceptingAgentRegistrations(): void {
    if (this.restartDrainId) throw new RestartHoldError();
    if (!this.acceptingAgentRegistrations) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private assertAgentRegistrationActive(agent: ActiveManagedAgent): void {
    if (!this.acceptingAgentRegistrations || this.agents.get(agent.id) !== agent) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private async closeUnregisteredSession(session: AgentSession): Promise<void> {
    try {
      await session.close();
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to close unregistered agent session");
    }
  }

  private async requireExternalMcpSupport(
    session: AgentSession,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
  ): Promise<void> {
    if (
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}).length === 0 ||
      session.capabilities.supportsMcpServers === true
    ) {
      return;
    }
    await this.closeUnregisteredSession(session);
    throw this.unsupportedMcpError(launchConfig, launchContext);
  }

  private unsupportedMcpError(config: AgentSessionConfig, context: AgentLaunchContext): Error {
    const owners = [...new Set(Object.values(context.mcpServerOwners ?? {}))];
    const source = owners.length ? ` (plugin ${owners.join(", ")})` : "";
    return new Error(`Provider '${config.provider}' does not support MCP servers${source}`);
  }

  private async initializeAgentTimelineForRegister(params: {
    agentId: string;
    now: Date;
    options:
      | {
          timeline?: AgentTimelineItem[];
          timelineRows?: AgentTimelineRow[];
          timelineNextSeq?: number;
          persistence?: AgentPersistenceHandle;
          createdAt?: Date;
          updatedAt?: Date;
        }
      | undefined;
  }): Promise<{ durableTimelineHasRows: boolean }> {
    const { agentId, now, options } = params;
    const timelineAlreadyPrimed = this.timelineStore.has(agentId);
    const explicitTimelineSeed = buildExplicitTimelineSeedForRegister(now, options);
    const shouldSeedFromDurable =
      !explicitTimelineSeed && !this.timelineStore.has(agentId) && this.durableTimelineStore;
    const durableTimelineSeed = shouldSeedFromDurable
      ? await this.loadCommittedTimelineSeed(agentId, now)
      : null;
    const durableTimelineHasRows =
      timelineAlreadyPrimed ||
      (durableTimelineSeed != null && (durableTimelineSeed.nextSeq ?? 1) > 1);
    const timelineSeed = explicitTimelineSeed ?? durableTimelineSeed;
    if (timelineSeed || !this.timelineStore.has(agentId)) {
      this.timelineStore.initialize(agentId, timelineSeed ?? { timestamp: now.toISOString() });
    }
    if (options?.timelineRows?.length) {
      this.enqueueDurableTimelineBulkInsert(agentId, options.timelineRows);
    }
    return { durableTimelineHasRows };
  }

  private buildManagedAgentForRegister(params: {
    resolvedAgentId: string;
    session: AgentSession;
    config: AgentSessionConfig;
    now: Date;
    durableTimelineHasRows: boolean;
    options:
      | {
          createdAt?: Date;
          updatedAt?: Date;
          lastUserMessageAt?: Date | null;
          labels?: Record<string, string>;
          historyPrimed?: boolean;
          lastUsage?: AgentUsage;
          lastError?: string;
          attention?: AttentionState;
          persistence?: AgentPersistenceHandle;
          workspaceId?: string;
          owner?: AgentOwner;
          createdByAgentId?: string | null;
          launchEnv?: Record<string, string>;
        }
      | undefined;
  }): ActiveManagedAgent {
    const { resolvedAgentId, session, config, now, durableTimelineHasRows, options } = params;
    function registrationTimestamps() {
      return {
        createdAt: options?.createdAt ?? now,
        updatedAt: options?.updatedAt ?? now,
      };
    }
    return {
      id: resolvedAgentId,
      provider: config.provider,
      cwd: config.cwd,
      workspaceId: options?.workspaceId,
      owner: options?.owner,
      createdByAgentId: options?.createdByAgentId,
      launchEnv: options?.launchEnv,
      session,
      capabilities: session.capabilities,
      goalState: session.goals?.state,
      config,
      runtimeInfo: undefined,
      lifecycle: "initializing",
      ...registrationTimestamps(),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map<string, AgentPermissionRequest>(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingReplacement: false,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      foregroundTurnWaiters: new Set<ForegroundTurnWaiter>(),
      finalizedForegroundTurnIds: new Set<string>(),
      unsubscribeSession: null,
      persistence: normalizePersistenceForConfig(
        options?.persistence ?? session.describePersistence(),
        config,
      ),
      historyPrimed: options?.historyPrimed ?? durableTimelineHasRows,
      lastUserMessageAt: options?.lastUserMessageAt ?? null,
      lastUsage: options?.lastUsage,
      lastError: options?.lastError,
      attention: resolveInitialAttention(options?.attention),
      internal: config.internal ?? false,
      labels: options?.labels ?? {},
    } as ActiveManagedAgent;
  }

  private async loadCommittedTimelineSeed(
    agentId: string,
    now: Date,
  ): Promise<SeedAgentTimelineOptions> {
    if (!this.durableTimelineStore) {
      return { timestamp: now.toISOString() };
    }
    return {
      nextSeq: (await this.durableTimelineStore.getLatestCommittedSeq(agentId)) + 1,
      timestamp: now.toISOString(),
    };
  }

  private prepareAgentForClosure(
    agent: LiveManagedAgent,
    cancelReason: string,
  ): ManagedAgentClosed {
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    // A timeline whose history read failed or never ran is partial; saved reads use the transcript.
    if (agent.historyPrimed && this.timelineStore.has(agent.id)) {
      this.completeRetainedTimelines.add(agent.id);
    } else {
      this.completeRetainedTimelines.delete(agent.id);
    }
    this.agents.delete(agent.id);
    this.previousStatuses.delete(agent.id);
    if (agent.unsubscribeSession) {
      agent.unsubscribeSession();
      agent.unsubscribeSession = null;
    }
    this.runs.cancelWaiters(agent, (turnId) => ({
      type: "turn_canceled",
      provider: agent.provider,
      reason: cancelReason,
      turnId,
    }));
    this.runs.clearAgentRun(agent.id);
    const running = agent.backgroundWork?.some((item) => item.status === "running");
    // Idle release and plain reopen preserve the activity time when no rows are running.
    if (running) this.touchUpdatedAt(agent);
    const backgroundWork =
      agent.backgroundWork && loseRunningBackgroundWork(agent.backgroundWork, new Date());
    if (backgroundWork?.length && !agent.internal)
      this.closedBackgroundWork.set(agent.id, backgroundWork);
    return {
      ...agent,
      backgroundWork,
      lifecycle: "closed",
      session: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      pendingPermissions: new Map(
        pendingCodexAsyncQuestions(agent.persistence).map((request) => [request.id, request]),
      ),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingReplacement: false,
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Set(),
      unsubscribeSession: null,
    };
  }

  private discardRetainedAgentState(agentId: string): void {
    this.closedBackgroundWork.delete(agentId);
    this.privateAcceptanceOutput.delete(agentId);
    this.completeRetainedTimelines.delete(agentId);
    this.timelineStore.delete(agentId);
    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    for (const event of this.providerSubagents.deleteParent(agentId)) {
      this.dispatch({ type: "provider_subagent", event });
    }
  }

  private emitClosedAgent(agent: ManagedAgentClosed, options?: { persist?: boolean }): void {
    this.emitState(agent, options);
    if (!agent.internal) {
      this.pluginLifecycle?.emit("agent.close.after", {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
      });
    }
  }
  private subscribeToSession(agent: ActiveManagedAgent): void {
    if (agent.unsubscribeSession) {
      return;
    }
    const agentId = agent.id;
    const unsubscribe = agent.session.subscribe((event: AgentStreamEvent) => {
      // Observe lifecycle before queued event delivery so the synchronous restart
      // admission check sees children reported by this runtime immediately.
      if (event.type === "provider_subagent") {
        this.observeLiveProviderChild(agent, event.event);
      }
      this.enqueueSessionEvent(agentId, event);
    });
    agent.unsubscribeSession = unsubscribe;
  }

  private observeLiveProviderChild(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "provider_subagent" }>["event"],
  ): void {
    if (event.type === "timeline") return;
    let children = this.liveProviderChildren.get(agent);
    if (event.type === "remove") {
      children?.delete(event.id);
      return;
    }
    if (event.status === undefined) return;
    if (!children) {
      children = new Map();
      this.liveProviderChildren.set(agent, children);
    }
    children.set(event.id, {
      title: event.title || event.description || children.get(event.id)?.title || event.id,
      status: event.status,
    });
  }

  private applyProviderChildHistory(
    agent: ActiveManagedAgent,
    { provider, event }: Extract<AgentStreamEvent, { type: "provider_subagent" }>,
  ): ProviderSubagentStoreEvent {
    if (event.type === "upsert") {
      // Replay can finish after a native notification. Keep its history and metadata
      // while preserving the latest lifecycle status reported by the attached runtime.
      const observed = this.liveProviderChildren.get(agent)?.get(event.id);
      if (observed) {
        return this.providerSubagents.apply(agent.id, provider, {
          ...event,
          status: observed.status,
        });
      }
    }
    return this.providerSubagents.apply(agent.id, provider, event);
  }

  private enqueueSessionEvent(agentId: string, event: AgentStreamEvent): void {
    const privateAcceptance = this.isPrivateFactoryAcceptance(agentId);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: this.agents.get(agentId)?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        event: privateAcceptance ? event.type : event,
      },
      "agent.manager.enqueue",
    );
    const steerBarrier = this.steerEventBarriers.get(agentId);
    if (steerBarrier) {
      steerBarrier.events.push(event);
      return;
    }
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "pending") {
      pendingRun.stagedEvents.push(event);
      return;
    }
    const previous = this.sessionEventTails.get(agentId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const current = this.agents.get(agentId);
        if (!current) {
          return;
        }
        if (current.session == null) {
          return;
        }
        if (privateAcceptance) {
          const projected = await this.ingestPrivateAcceptanceEvent(current, event);
          if (projected) await this.dispatchSessionEvent(current, projected);
          return;
        }
        this.logger.trace(
          {
            agentId,
            provider: event.provider,
            sessionId: current.persistence?.sessionId ?? undefined,
            turnId: getAgentStreamEventTurnId(event),
            event,
          },
          "agent.manager.dequeue",
        );
        await this.dispatchSessionEvent(current, event);
        if (this.restartDrainId && this.restartDrainPendingSteer.has(agentId)) {
          void this.retryPendingRestartSteer(agentId, this.restartDrainId);
        }
        return;
      })
      .catch((err) => {
        this.logger.error(
          { err, agentId, eventType: event.type },
          "Failed to process session event",
        );
      });

    this.sessionEventTails.set(agentId, next);
    this.trackBackgroundTask(next);
    void next.finally(() => {
      if (this.sessionEventTails.get(agentId) === next) {
        this.sessionEventTails.delete(agentId);
      }
    });
  }

  private async ingestPrivateAcceptanceEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
  ): Promise<AgentStreamEvent | null> {
    const agentId = agent.id;
    if (event.type === "thread_started") {
      this.refreshSessionPersistence(agent);
      if (agent.persistence) await this.persistSnapshot(agent);
      return event;
    }
    if (event.type === "timeline" || isTurnTerminalEvent(event)) {
      const receivedTurn = getAgentStreamEventTurnId(event);
      if (!receivedTurn || receivedTurn !== agent.activeForegroundTurnId) return null;
    }
    if (event.type === "timeline") {
      this.recordPrivateAcceptanceChunk(agentId, event.item);
      return null;
    }
    if (event.type === "turn_completed") {
      const output = this.privateAcceptanceOutput.get(agentId);
      this.privateAcceptanceOutput.delete(agentId);
      if (output && output.length <= 65536) {
        try {
          await this.requireRegistry().recordFactoryAcceptanceReply(agentId, output.parts.join(""));
        } catch {
          return {
            type: "turn_failed",
            provider: event.provider,
            turnId: event.turnId,
            error: "Could not retain the private Acceptance reply.",
          };
        }
      }
      return event;
    }
    if (event.type === "turn_failed" || event.type === "turn_canceled") {
      this.privateAcceptanceOutput.delete(agentId);
      if (event.type === "turn_canceled")
        return { ...event, reason: "Private Acceptance was canceled." };
      const { provider, turnId, code, usageLimit } = event;
      return {
        type: "turn_failed",
        provider,
        turnId,
        code,
        usageLimit,
        error: "Private Acceptance failed.",
      };
    }
    if (
      event.type === "turn_started" ||
      event.type === "usage_updated" ||
      event.type === "mode_changed" ||
      event.type === "thinking_option_changed"
    )
      return event;
    return null;
  }

  private recordPrivateAcceptanceChunk(agentId: string, item: AgentTimelineItem): void {
    const prior = this.privateAcceptanceOutput.get(agentId);
    if (item.type !== "assistant_message") {
      if (prior) prior.adjacent = false;
      return;
    }
    const output = prior?.adjacent ? prior : { parts: [], length: 0, adjacent: true };
    output.length += item.text.length;
    if (output.length <= 65536) output.parts.push(item.text);
    this.privateAcceptanceOutput.set(agentId, output);
  }

  /**
   * Provider mutations may synchronously emit config events that are processed through the
   * asynchronous session queue. Apply those events before committing the mutation's explicit
   * manager state so call order remains authoritative.
   */
  private async drainSessionEvents(agentId: string): Promise<void> {
    while (true) {
      const tail = this.sessionEventTails.get(agentId);
      if (!tail) {
        return;
      }
      await tail;
      if (this.sessionEventTails.get(agentId) === tail) {
        return;
      }
    }
  }

  private observeGoalState(
    agent: ManagedAgent,
    state: import("@getpaseo/protocol/agent-goals").AgentGoalState,
  ): void {
    agent.goalState = state;
    const needed =
      state.status === "ready" ? state.goal?.status === "blocked" : agent.blockedGoalReviewNeeded;
    const changed = needed !== agent.blockedGoalReviewNeeded;
    agent.blockedGoalReviewNeeded = needed;
    // Persist status transitions, not every usage notification. Loading and
    // errors retain discovery without authorizing a review or native resume.
    if (changed && needed !== undefined && this.registry) {
      const write = this.registry.updateBlockedGoalReview(agent.id, needed).catch((err) => {
        this.logger.error(
          { err, agentId: agent.id },
          "Could not retain blocked goal review discovery",
        );
      });
      this.trackBackgroundTask(write);
    }
    this.emitState(agent, { persist: false });
  }

  private observeBackgroundWork(
    agent: ManagedAgent,
    event: Extract<AgentStreamEvent, { type: "background_work" }>,
  ): void {
    const backgroundWork = boundBackgroundWork(event.items);
    if (isDeepStrictEqual(agent.backgroundWork ?? [], backgroundWork)) return;
    const restoring = event.fromHostSnapshot === true && agent.backgroundWork === undefined;
    // The first host read preserves last-used order. Clients keep a directory list
    // observed during a timeline request when the reply has the same activity time.
    if (!restoring) this.touchUpdatedAt(agent);
    agent.backgroundWork = backgroundWork;
    this.emitState(agent, { persist: false });
  }

  private async dispatchSessionEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
  ): Promise<void> {
    if (event.type === "turn_failed" && isTransientProviderLimit(event.code, event.error)) {
      event = { ...event, code: "provider_unavailable" };
    }
    if (event.type === "goal_changed") {
      this.observeGoalState(agent, event.state);
      return;
    }
    if (event.type === "background_work") {
      this.observeBackgroundWork(agent, event);
      return;
    }
    if (event.type === "provider_subagent") {
      const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
      this.dispatch({ type: "provider_subagent", event: update });
      return;
    }
    if (
      event.type === "turn_started" &&
      this.registry?.getLoadedRecord(agent.id)?.providerLimitReviewAt
    ) {
      await this.registry.setProviderLimitReviewAt(agent.id, undefined);
    }
    if (event.type === "timeline") this.noteCarriedTurnOutput(agent, event.item);
    const turnId = getAgentStreamEventTurnId(event);
    const matchingWaiters = this.runs.getMatchingWaiters(agent, turnId);
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        matchingWaiterCount: matchingWaiters.length,
        event,
      },
      "agent.manager.dispatch_session_event",
    );

    const shouldNotifyWaiters = await this.handleStreamEvent(agent, event);

    if (!shouldNotifyWaiters) {
      return;
    }

    this.runs.notifyWaiters(matchingWaiters, event, {
      terminal: isTurnTerminalEvent(event),
    });
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        notifiedWaiterCount: matchingWaiters.length,
        terminal: isTurnTerminalEvent(event),
        event,
      },
      "agent.manager.notify_waiters",
    );
  }

  private async readRegistrationMetadata(
    agentId: string,
    config: AgentSessionConfig,
    fallbackTitle: string | null,
  ): Promise<RegistrationMetadata> {
    const existing = await this.registry?.get(agentId);
    if (existing) {
      return {
        title: existing.title ?? null,
        authority: {
          workerGovernance: structuredClone(existing.workerGovernance),
          ...(existing.createdByAgentId !== undefined
            ? { createdByAgentId: existing.createdByAgentId }
            : {}),
        },
      };
    }
    const title = config.title?.trim() || fallbackTitle;
    return { title, authority: {} };
  }

  private persistRegistrationAuthority(
    agent: ManagedAgent,
    title: string | null,
    options?: Pick<CreateAgentOptions, "workerGovernance">,
  ): Promise<void> | undefined {
    const project = this.factoryProjects.get(agent.id);
    const saveProject = () =>
      this.requireRegistry().recordFactoryRunnerProject(
        agent.id,
        project!,
        { agent, title },
        this.isPrivateFactoryAcceptance(agent.id) ? true : undefined,
      );
    if (options?.workerGovernance) {
      const worker = this.persistWorkerGovernance(agent, title, options);
      return project ? worker.then(saveProject) : worker;
    }
    return project ? saveProject() : undefined;
  }

  private async persistWorkerGovernance(
    agent: ManagedAgent,
    title: string | null,
    options?: Pick<CreateAgentOptions, "workerGovernance">,
  ): Promise<void> {
    const governance = options?.workerGovernance;
    if (!governance) return;
    const registry = this.requireRegistry();
    if (agent.internal) {
      throw new WorkerLaunchRefusal(
        "A managed team worker requires a durable thread.",
        "worker-governance-unavailable",
      );
    }
    if (!(await registry.recordWorkerGovernance(agent.id, governance, { agent, title }))) {
      throw new WorkerLaunchRefusal(
        "Could not save the worker's team authority.",
        "worker-governance-unavailable",
      );
    }
    agent.workerGovernance = structuredClone(governance);
  }

  private async persistSnapshot(
    agent: ManagedAgent,
    options?: { title?: string | null; internal?: boolean },
  ): Promise<void> {
    if (!this.registry) {
      return;
    }
    // Don't persist internal agents - they're ephemeral system tasks
    if (agent.internal) {
      return;
    }
    await this.registry.applySnapshot(agent, options);
  }

  private requireRegistry(): AgentStorage {
    if (!this.registry) {
      throw new Error("Agent storage unavailable");
    }
    return this.registry;
  }

  /**
   * Provider-side mode switches (ACP current_mode_update, in-session
   * commands, permission-driven transitions) must land in config.modeId too —
   * reloadAgentSession and the persisted record derive the resumed session's
   * mode from it, so leaving it stale silently downgrades the mode on resume.
   */
  private applyObservedMode(agent: ActiveManagedAgent, modeId: string | null): void {
    agent.currentModeId = modeId;
    if (modeId != null) {
      agent.config.modeId = modeId;
    }
  }

  private async refreshSessionState(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    try {
      const modes = await agent.session.getAvailableModes();
      agent.availableModes = modes;
    } catch {
      agent.availableModes = [];
    }

    try {
      this.applyObservedMode(agent, await agent.session.getCurrentMode());
    } catch {
      agent.currentModeId = null;
    }

    try {
      this.adoptPendingPermissions(agent, agent.session.getPendingPermissions());
    } catch {
      agent.pendingPermissions.clear();
    }

    this.syncFeaturesFromSession(agent);
    await this.refreshRuntimeInfo(agent, options);
  }

  private async refreshRuntimeInfo(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    try {
      const newInfo = await agent.session.getRuntimeInfo();
      const changed =
        newInfo.model !== agent.runtimeInfo?.model ||
        newInfo.thinkingOptionId !== agent.runtimeInfo?.thinkingOptionId ||
        newInfo.sessionId !== agent.runtimeInfo?.sessionId ||
        newInfo.modeId !== agent.runtimeInfo?.modeId;
      agent.runtimeInfo = newInfo;
      if (!agent.persistence && newInfo.sessionId) {
        agent.persistence = normalizePersistenceForConfig(
          { provider: agent.provider, sessionId: newInfo.sessionId },
          agent.config,
        );
      }
      // Emit state if runtimeInfo changed so clients get the updated model
      if (changed && options?.emit !== false) {
        this.emitState(agent);
      }
    } catch {
      // Keep existing runtimeInfo if refresh fails.
    }
  }

  private async *streamHistoryWithSubmissions(
    agent: Pick<ActiveManagedAgent, "id" | "provider" | "profileSwitches" | "goalSubmissions">,
    history: AsyncIterable<AgentStreamEvent> | Iterable<AgentStreamEvent>,
    options?: { passive: boolean },
  ): AsyncGenerator<AgentStreamEvent> {
    // The current native session replays everything since it began, across every switch that
    // carried it; retained segments supply only what is older than that session.
    const { retained, carried } = splitCarriedSwitches(agent.profileSwitches);
    history = prependSwitchHistory(
      await this.readSwitchHistory(agent.id, retained),
      agent.provider,
      carried.length > 0 ? insertCarriedSwitchMarkers(history, agent.provider, carried) : history,
    );
    if (!agent.goalSubmissions?.length && !this.messageQueueControl) {
      yield* history;
      return;
    }
    const events: AgentStreamEvent[] = [];
    for await (const event of history) events.push(event);
    if (!options?.passive) await this.messageQueueControl?.reconcileHistory(agent.id, events);
    const queued = (await this.messageQueueControl?.acceptedHistory(agent.id, options)) ?? [];
    const withGoals = mergeGoalHistory(events, agent.goalSubmissions ?? [], agent.provider);
    yield* mergeQueueHistory(withGoals, queued, agent.provider);
  }

  private async readSwitchHistory(agentId: string, latest: ProfileSwitchRecord | undefined) {
    if (!latest || !this.registry) return null;
    const retained = await this.registry.switchHistory.read(agentId, latest.marker.switchId, {
      maxBytes: SWITCH_HISTORY_REPLAY_MAX_BYTES,
    });
    if (retained) return retained;
    // Keep the thread loadable and the switch visible when its retained history is unavailable.
    this.logger.warn({ agentId }, "Retained history before a profile switch is missing");
    return [{ timestamp: latest.switchedAt, item: latest.marker }];
  }

  private async hydrateTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    options?: HydrateTimelineOptions,
  ): Promise<void> {
    if (this.isPrivateFactoryAcceptance(agent.id)) {
      agent.historyPrimed = true;
      return;
    }
    if (agent.historyPrimed && !options?.force) {
      return;
    }

    const broadcast = options?.broadcast ?? false;
    const broadcastTimeline = options?.broadcastTimeline ?? broadcast;

    if (options?.force) {
      await this.forceHydrateTimelineFromLegacyProviderHistory(
        agent,
        typeof broadcast === "function" ? broadcast() : broadcast,
        typeof broadcastTimeline === "function" ? broadcastTimeline() : broadcastTimeline,
      );
      return;
    }

    await this.primeTimelineFromLegacyProviderHistory(agent, broadcast);
  }

  private async forceHydrateTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    broadcast: boolean,
    broadcastTimeline: boolean,
  ): Promise<void> {
    const historyEvents: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
    const providerSubagentEvents: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
    for await (const rawEvent of this.streamHistoryWithSubmissions(
      agent,
      agent.session.streamHistory(),
    )) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (event.type === "timeline") {
        for (const item of projectAgentMessages(event.item)) {
          historyEvents.push({ ...event, item });
        }
      } else if (event.type === "provider_subagent") {
        providerSubagentEvents.push(event);
      }
    }

    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    await this.deleteCommittedTimeline(agent.id);
    this.timelineStore.delete(agent.id);
    this.timelineStore.initialize(agent.id, { timestamp: new Date().toISOString() });
    agent.historyPrimed = true;

    for (const event of this.providerSubagents.deleteParent(agent.id)) {
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event });
      }
    }
    for (const event of providerSubagentEvents) {
      const update = this.applyProviderChildHistory(agent, event);
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event: update });
      }
    }
    agent.tasks = managedChecklist(agent.tasks);
    for (const event of historyEvents) {
      event.item = mergeProviderChecklistEvent(event.item, agent.tasks);
      const row = this.recordTimeline(
        agent.id,
        event.item,
        event.timestamp ? { timestamp: event.timestamp } : undefined,
      );
      if (broadcastTimeline) {
        this.dispatchStream(
          agent.id,
          { ...event, item: row.item },
          {
            seq: row.seq,
            epoch: this.timelineStore.getEpoch(agent.id),
            timestamp: row.timestamp,
          },
        );
      }
    }
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  private async primeTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    broadcast: boolean | (() => boolean),
    history:
      | AsyncIterable<AgentStreamEvent>
      | Iterable<AgentStreamEvent> = agent.session.streamHistory(),
  ): Promise<void> {
    const deferredBroadcast = typeof broadcast === "function";
    const historyEvents: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
    const historySubagentEvents: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
    agent.historyPrimed = false;
    try {
      // Collect the whole replay before touching either store. A stream that fails
      // halfway then leaves the committed timeline as it was, instead of a partial
      // copy the next attempt would append to.
      for await (const rawEvent of this.streamHistoryWithSubmissions(agent, history)) {
        const event = limitAgentStreamEventContent(rawEvent);
        if (event.type === "provider_subagent") {
          historySubagentEvents.push(event);
          continue;
        }
        if (event.type !== "timeline") {
          continue;
        }
        for (const item of projectAgentMessages(event.item)) {
          historyEvents.push({ ...event, item });
        }
      }
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id }, "Failed to hydrate provider history");
      throw error;
    }

    // The replay is the timeline, so drop the rows a previous hydration committed.
    // Keeping them would leave getTimelineRows reading one copy per hydration.
    await this.deleteCommittedTimeline(agent.id);

    const timelineEvents: Array<{
      event: Extract<AgentStreamEvent, { type: "timeline" }>;
      row: AgentTimelineRow;
    }> = [];
    const providerSubagentEvents: AgentManagerEvent[] = [];
    for (const event of historySubagentEvents) {
      const update = this.applyProviderChildHistory(agent, event);
      const managerEvent: AgentManagerEvent = { type: "provider_subagent", event: update };
      if (deferredBroadcast) {
        providerSubagentEvents.push(managerEvent);
      } else if (broadcast) {
        this.dispatch(managerEvent);
      }
    }
    agent.tasks = managedChecklist(agent.tasks);
    for (const event of historyEvents) {
      event.item = mergeProviderChecklistEvent(event.item, agent.tasks);
      const row = this.recordTimeline(
        agent.id,
        event.item,
        event.timestamp ? { timestamp: event.timestamp } : undefined,
      );
      if (deferredBroadcast) {
        timelineEvents.push({ event, row });
      } else if (broadcast) {
        this.dispatchStream(agent.id, event, {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        });
      }
    }
    agent.historyPrimed = true;
    if (agent.lifecycle !== "initializing") this.emitState(agent);

    if (typeof broadcast !== "function" || !broadcast()) {
      return;
    }
    for (const event of providerSubagentEvents) {
      this.dispatch(event);
    }
    for (const { event, row } of timelineEvents) {
      this.dispatchStream(
        agent.id,
        { ...event, item: row.item },
        {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        },
      );
    }
  }

  private notifyForegroundTurnWaiters(agentId: string, event: AgentStreamEvent): void {
    const turnId = getAgentStreamEventTurnId(event);
    if (turnId == null) {
      return;
    }

    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    this.runs.notifyAgentWaiters(agent, event);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.notify_waiters.coalesced",
    );
  }

  private async handleStreamEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    options?: HandleStreamEventOptions,
  ): Promise<boolean> {
    event = limitAgentStreamEventContent(event);
    const identified = attachManagedTurnIdentity(agent, event, options?.fromHistory === true);
    event = identified.event;
    const eventTurnId = identified.turnId;
    const isForegroundEvent = agent.activeForegroundTurnId === eventTurnId;
    this.traceHandleStreamEventStart(agent, event, eventTurnId, isForegroundEvent);
    if (
      eventTurnId &&
      (isTurnTerminalEvent(event) || event.type === "turn_started") &&
      this.runs.hasFinalizedTurn(agent, eventTurnId)
    ) {
      return false;
    }

    // Only update timestamp for live events, not history replay
    if (!options?.fromHistory) {
      this.touchUpdatedAt(agent);
      if (this.agentStreamCoalescer.handle(agent.id, event)) {
        this.traceCoalescerBuffered(agent, event, eventTurnId);
        return false;
      }
      this.agentStreamCoalescer.flushFor(agent.id);
    }

    let terminalDisposition: ActiveTurnTerminalDisposition = "untracked";
    if (isTurnTerminalEvent(event)) {
      terminalDisposition = this.applyActiveTurnTerminal(
        agent,
        eventTurnId,
        options?.fromHistory === true,
      );
    }

    const flags: StreamEventFlags = { shouldDispatchEvent: true, shouldNotifyWaiters: true };

    const dispatchPromise = this.dispatchStreamEventByType({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
    });
    if (dispatchPromise) {
      await dispatchPromise;
    }

    if (!options?.fromHistory) {
      if (isTurnTerminalEvent(event)) {
        this.runs.settleTerminalRun(agent.id, eventTurnId);
        if (isForegroundEvent) {
          this.finalizeForegroundTurn(agent, eventTurnId);
        }
      }

      if (flags.shouldDispatchEvent) {
        this.dispatchStream(agent.id, event, { timestamp: new Date().toISOString() });
      }
    }

    this.traceHandleStreamEventEnd(agent, event, eventTurnId, flags);

    return flags.shouldNotifyWaiters;
  }

  private traceHandleStreamEventStart(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    isForegroundEvent: boolean,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        isForegroundEvent,
        event,
      },
      "agent.manager.handle_stream_event.start",
    );
  }

  private traceCoalescerBuffered(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.coalescer.buffer",
    );
  }

  private traceHandleStreamEventEnd(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    flags: StreamEventFlags,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        shouldDispatchEvent: flags.shouldDispatchEvent,
        shouldNotifyWaiters: flags.shouldNotifyWaiters,
        event,
      },
      "agent.manager.handle_stream_event.end",
    );
  }

  private dispatchStreamEventByType(params: {
    agent: ActiveManagedAgent;
    event: AgentStreamEvent;
    options: HandleStreamEventOptions | undefined;
    isForegroundEvent: boolean;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
    flags: StreamEventFlags;
  }): Promise<void> | undefined {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition, flags } =
      params;
    switch (event.type) {
      case "thread_started":
        this.onStreamThreadStarted(agent);
        return undefined;
      case "goal_changed":
        this.observeGoalState(agent, event.state);
        flags.shouldDispatchEvent = false;
        return undefined;
      case "usage_updated":
        agent.lastUsage = withReportedCost(event.usage, agent.lastUsage);
        this.emitState(agent);
        return undefined;
      case "mode_changed":
        this.applyObservedMode(agent, event.currentModeId);
        agent.availableModes = event.availableModes;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = { ...agent.runtimeInfo, modeId: event.currentModeId };
        }
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "model_changed":
        agent.runtimeInfo = event.runtimeInfo;
        if (!agent.persistence && event.runtimeInfo.sessionId) {
          agent.persistence = normalizePersistenceForConfig(
            { provider: agent.provider, sessionId: event.runtimeInfo.sessionId },
            agent.config,
          );
        }
        this.applyObservedMode(agent, event.runtimeInfo.modeId ?? agent.currentModeId);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "thinking_option_changed":
        agent.config.thinkingOptionId = event.thinkingOptionId ?? undefined;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = {
            ...agent.runtimeInfo,
            thinkingOptionId: event.thinkingOptionId,
          };
        }
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "timeline":
        return this.onStreamTimelineEvent({ agent, event, options, flags });
      case "turn_completed":
        this.onStreamTurnCompleted({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
        return undefined;
      case "turn_failed":
        return this.onStreamTurnFailed({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
      case "turn_canceled":
        this.onStreamTurnCanceled({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
        return undefined;
      case "turn_started":
        this.onStreamTurnStarted({ agent, eventTurnId, isForegroundEvent, flags });
        return undefined;
      case "permission_requested":
        this.onStreamPermissionRequested(agent, event, options);
        return undefined;
      case "permission_resolved":
        this.onStreamPermissionResolved({ agent, event, options, flags });
        return undefined;
      default:
        return undefined;
    }
  }

  private onStreamThreadStarted(agent: ActiveManagedAgent): void {
    const previousSessionId = agent.persistence?.sessionId ?? null;
    this.refreshSessionPersistence(agent);
    if (agent.persistence?.sessionId !== previousSessionId) {
      this.emitState(agent);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private refreshSessionPersistence(agent: ActiveManagedAgent): void {
    const handle = agent.session.describePersistence();
    if (handle) {
      agent.persistence = normalizePersistenceForConfig(handle, agent.config);
    }
  }

  private async onStreamTimelineEvent(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "timeline" }>;
    options: { fromHistory?: boolean } | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, options, flags } = params;

    event.item = mergeProviderChecklistEvent(event.item, agent.tasks);
    flags.shouldDispatchEvent = false;
    flags.shouldNotifyWaiters = false;
    for (const item of projectAgentMessages(event.item)) {
      if (
        item.type === "user_message" &&
        item.clientMessageId &&
        this.reconcileSubmittedPromptEcho(agent, item, event.turnId)
      )
        continue;

      if (options?.fromHistory) {
        this.recordTimeline(
          agent.id,
          item,
          event.timestamp ? { timestamp: event.timestamp } : undefined,
        );
        continue;
      }

      this.recordAndDispatchTimelineItem(agent.id, item, event.provider, event.turnId);
      if (item.type === "todo") this.emitState(agent);
      if (item.type === "user_message") {
        agent.lastUserMessageAt = new Date();
        this.emitState(agent);
      }
      flags.shouldNotifyWaiters = true;
    }
  }

  private onStreamTurnCompleted(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_completed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options: { fromHistory?: boolean } | undefined;
  }): void {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.completed",
    );
    if (terminalDisposition === "stale") return;
    if (event.usage) {
      agent.lastUsage = { ...agent.lastUsage, ...event.usage };
    }
    // If no usage on turn_completed, keep lastUsage as-is so context window
    // data accumulated during streaming isn't lost when the provider omits
    // it from the completion event.
    agent.lastError = undefined;
    // A completed turn proves the account has room again, so the usage-limit stop is over.
    if (!params.options?.fromHistory) {
      this.manualQuotaOverrideAgents.delete(agent.id);
      this.accountQuotaGate?.clearLiveStop(agent.provider, agent.config.model, {
        recordCompletion: true,
      });
      if (agent.config.usageLimitHold) {
        delete agent.config.usageLimitHold;
        this.emitState(agent);
      }
      void this.accountQuotaGate?.recheckWaitingAgents(agent.provider);
      this.confirmCarriedSession(agent, event.usage);
    }
    if (
      !isForegroundEvent &&
      !agent.activeForegroundTurnId &&
      agent.lifecycle !== "idle" &&
      !agent.pendingReplacement
    ) {
      (agent as ActiveManagedAgent).lifecycle = "idle";
      this.emitState(agent);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private async onStreamTurnFailed(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options: { fromHistory?: boolean } | undefined;
  }): Promise<void> {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition, options } = params;
    this.logger.warn(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
        error: event.error,
        code: event.code,
        diagnostic: event.diagnostic,
      },
      "handleStreamEvent: turn_failed",
    );
    if (terminalDisposition === "stale") return;
    if (!options?.fromHistory) {
      this.manualQuotaOverrideAgents.delete(agent.id);
    }
    if (event.code === "quota_exhausted" && !options?.fromHistory) {
      this.usageLimitObserver?.(agent.provider, event, agent.config.model);
      this.holdForUsageLimit(agent, event.usageLimit);
      await this.pauseQuotaTeam(agent);
    }
    // A capacity refusal ends this turn, but the session can accept its next prompt.
    // Leave it eligible for ordinary idle-thread review on the next eligible tick.
    const unavailable = event.code === "provider_unavailable";
    await this.recordProviderLimitReview(agent, event, isForegroundEvent, options);
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      agent.lifecycle = unavailable ? "idle" : "error";
    }
    agent.lastError = unavailable ? undefined : event.error;
    await this.appendSystemErrorTimelineMessage(
      agent,
      event.provider,
      this.formatTurnFailedMessage(event),
      options,
    );
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Turn failed");
    if (!options?.fromHistory) this.noteCarriedTurnFailure(agent, event);
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      this.emitState(agent);
    }
  }

  private async recordProviderLimitReview(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
    foreground: boolean,
    options?: HandleStreamEventOptions,
  ): Promise<void> {
    if (
      options?.fromHistory ||
      (!foreground && agent.activeForegroundTurnId) ||
      event.code !== "provider_unavailable"
    )
      return;
    await this.registry?.setProviderLimitReviewAt(
      agent.id,
      providerLimitReviewAt(event.error, event.usageLimit?.resetsAt, this.now()),
    );
  }

  private onStreamTurnCanceled(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_canceled" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options:
      | {
          fromHistory?: boolean;
        }
      | undefined;
  }): void {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition, options } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
      },
      "agent.manager.turn.canceled",
    );
    if (terminalDisposition === "stale") return;
    if (!options?.fromHistory) {
      this.manualQuotaOverrideAgents.delete(agent.id);
      this.carriedTurnOutput.delete(agent.id);
    }
    if (!isForegroundEvent && !agent.activeForegroundTurnId && !agent.pendingReplacement) {
      agent.lifecycle = "idle";
    }
    agent.lastError = undefined;
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Interrupted");
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      this.emitState(agent);
    }
  }

  private onStreamTurnStarted(params: {
    agent: ActiveManagedAgent;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    flags: StreamEventFlags;
  }): void {
    const { agent, eventTurnId, isForegroundEvent, flags } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.started",
    );
    if (isForegroundEvent) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    if (agent.activeForegroundTurnId) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    this.runs.trackAutonomousRun(agent.id, eventTurnId ?? null);
    if (eventTurnId) {
      this.openActiveTurn(agent, eventTurnId, new Date());
    }
    agent.lastError = undefined;
    agent.attention = { requiresAttention: false };
    agent.lifecycle = "running";
    this.emitState(agent);
  }

  private onStreamPermissionRequested(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "permission_requested" }>,
    options: { fromHistory?: boolean } | undefined,
  ): void {
    const hadPendingPermissions = agent.pendingPermissions.size > 0;
    const request = this.recordPermissionContext(
      options?.fromHistory ? null : agent,
      event.request,
      agent.pendingPermissions.get(event.request.id),
    );
    agent.pendingPermissions.set(request.id, request);
    this.armPermissionEscalation(agent, request);
    this.refreshSessionPersistence(agent);
    if (!hadPendingPermissions && !agent.internal) {
      this.broadcastAgentAttention(agent, "permission");
    }
    this.emitState(agent);
  }

  private onStreamPermissionResolved(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "permission_resolved" }>;
    options: { fromHistory?: boolean } | undefined;
    flags: StreamEventFlags;
  }): void {
    const { agent, event, options, flags } = params;
    agent.pendingPermissions.delete(event.requestId);
    this.refreshSessionPersistence(agent);
    if (!options?.fromHistory && agent.inFlightPermissionResponses.has(event.requestId)) {
      agent.bufferedPermissionResolutions.set(event.requestId, event);
      flags.shouldDispatchEvent = false;
      return;
    }
    this.emitState(agent);
  }

  private resolvePendingPermissionsForAgent(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    options: { fromHistory?: boolean } | undefined,
    message: string,
  ): void {
    for (const [requestId] of agent.pendingPermissions) {
      agent.pendingPermissions.delete(requestId);
      if (!options?.fromHistory) {
        this.dispatchStream(agent.id, {
          type: "permission_resolved",
          provider,
          requestId,
          resolution: { behavior: "deny", message },
        });
      }
    }
  }

  private recordAndDispatchTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    provider: AgentProvider,
    turnId?: string,
    options?: { providerMessageId?: string },
  ): AgentStreamEvent {
    const row = this.recordTimeline(agentId, item, { ...options, turnId });
    const event: AgentStreamEvent = {
      type: "timeline",
      item,
      provider,
      ...(turnId !== undefined ? { turnId } : {}),
    };
    this.dispatchStream(agentId, event, {
      seq: row.seq,
      epoch: this.timelineStore.getEpoch(agentId),
      timestamp: row.timestamp,
    });

    if (
      item.type === "tool_call" &&
      item.status === "completed" &&
      item.detail?.type === "shell" &&
      commandMayHaveChangedExternalState(item.detail.command)
    ) {
      const agent = this.agents.get(agentId);
      if (agent) {
        this.onWorkspaceStateMayHaveChanged?.({ cwd: agent.cwd });
      }
    }

    return event;
  }

  private persistQueuedPromptIdentity(
    agentId: string,
    messageId: string,
    providerMessageId: string,
  ): void {
    const control = this.messageQueueControl;
    if (!control) return;
    const task = control
      .recordProviderMessageId({ agentId, messageId, providerMessageId })
      .catch((error: unknown) => {
        this.logger.error({ err: error, agentId }, "Failed to persist queued prompt identity");
      });
    this.trackBackgroundTask(task);
  }

  private recordSubmittedPrompt(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string,
    outcomeOrOptions:
      | "accepted"
      | "rejected"
      | {
          messageId?: string;
          providerMessageId?: string;
          turnId?: string;
          intent?: "goal";
          origin?: "agent";
          queuedMessage?: QueueItem;
        } = "accepted",
    suppliedOptions?: {
      messageId?: string;
      providerMessageId?: string;
      turnId?: string;
      intent?: "goal";
      origin?: "agent";
      queuedMessage?: QueueItem;
    },
  ): void {
    if (this.isPrivateFactoryAcceptance(agent.id)) return;
    const outcome = typeof outcomeOrOptions === "string" ? outcomeOrOptions : "accepted";
    const options =
      (typeof outcomeOrOptions === "string" ? suppliedOptions : outcomeOrOptions) ?? {};
    const items = projectAgentMessages({
      type: "user_message",
      text: options.queuedMessage ? options.queuedMessage.text : submittedPromptText(prompt),
      ...(options.queuedMessage
        ? {
            queue: {
              attachments: options.queuedMessage.attachments,
              context: options.queuedMessage.context,
            },
          }
        : {}),
      ...(options.intent ? { intent: options.intent } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      clientMessageId,
      ...(options?.messageId ? { messageId: options.messageId } : {}),
    });
    if (
      (options.queuedMessage || answeredQuestionId(clientMessageId)) &&
      options.providerMessageId
    ) {
      this.persistQueuedPromptIdentity(agent.id, clientMessageId, options.providerMessageId);
    }
    if (options.intent === "goal") {
      this.recordGoalSubmission(agent, prompt, clientMessageId, options);
    }
    for (const item of items) {
      // Human attempts stay in history on rejection; delivery notifications require acceptance.
      if (outcome === "rejected" && item.type !== "user_message") continue;
      this.recordSubmittedPromptItem(agent, item, options);
    }
  }

  private recordGoalSubmission(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string,
    options: { queuedMessage?: QueueItem; providerMessageId?: string; messageId?: string },
  ): void {
    agent.goalSubmissions = [
      ...(agent.goalSubmissions ?? []),
      {
        text: options.queuedMessage ? options.queuedMessage.text : submittedPromptText(prompt),
        clientMessageId,
        ...((options.providerMessageId ?? options.messageId)
          ? { messageId: options.providerMessageId ?? options.messageId }
          : {}),
        timestamp: new Date().toISOString(),
      },
    ];
    this.enqueueBackgroundPersist(agent);
  }

  private recordSubmittedPromptItem(
    agent: ActiveManagedAgent,
    item: AgentTimelineItem,
    options?: { providerMessageId?: string; turnId?: string },
  ): void {
    if (
      item.type === "user_message" &&
      item.clientMessageId &&
      this.timelineStore.getSubmittedUserMessage(agent.id, item.clientMessageId)
    )
      return;
    this.touchUpdatedAt(agent);
    if (item.type === "user_message") agent.lastUserMessageAt = new Date();
    this.recordAndDispatchTimelineItem(agent.id, item, agent.provider, options?.turnId, options);
  }

  private reconcileSubmittedPromptEcho(
    agent: ActiveManagedAgent,
    item: Extract<AgentTimelineItem, { type: "user_message" }>,
    turnId?: string,
  ): AgentTimelineRow | null {
    const { clientMessageId, messageId } = item;
    if (!clientMessageId) return null;
    let existing = this.timelineStore.getSubmittedUserMessage(agent.id, clientMessageId);
    if (!existing) {
      this.recordSubmittedPromptItem(
        agent,
        { ...item, messageId: clientMessageId },
        {
          ...(messageId ? { providerMessageId: messageId } : {}),
          ...(turnId ? { turnId } : {}),
        },
      );
      existing = this.timelineStore.getSubmittedUserMessage(agent.id, clientMessageId);
    }
    if (!existing || existing.item.type !== "user_message") return null;
    if (messageId) {
      // Steered answers are queue items too. Their native ID is how provider history proves
      // an ambiguous steer arrived, since history may not carry the client ID.
      if (existing.item.queue || answeredQuestionId(clientMessageId))
        this.persistQueuedPromptIdentity(agent.id, clientMessageId, messageId);
      const goal = agent.goalSubmissions?.find(
        (entry) => entry.clientMessageId === clientMessageId,
      );
      if (goal && goal.messageId !== messageId) {
        goal.messageId = messageId;
        this.enqueueBackgroundPersist(agent);
      }
      const enriched = this.timelineStore.enrichSubmittedUserMessage(
        agent.id,
        clientMessageId,
        messageId,
      );
      if (enriched) this.enqueueDurableTimelineUpdate(agent.id, enriched);
    }
    return existing;
  }

  private async appendSystemErrorTimelineMessage(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    message: string,
    options?: { fromHistory?: boolean },
  ): Promise<void> {
    if (options?.fromHistory) {
      return;
    }

    const normalized = message.trim();
    if (!normalized) {
      return;
    }

    const text = `${SYSTEM_ERROR_PREFIX} ${normalized}`;
    const lastItem = await this.getLastItemFromStores(agent.id);
    if (lastItem?.type === "assistant_message" && lastItem.text === text) {
      return;
    }

    const item: AgentTimelineItem = { type: "assistant_message", text };
    const row = this.recordTimeline(agent.id, item);
    this.dispatchStream(
      agent.id,
      {
        type: "timeline",
        item,
        provider,
      },
      {
        seq: row.seq,
        epoch: this.timelineStore.getEpoch(agent.id),
        timestamp: row.timestamp,
      },
    );
  }

  private formatTurnFailedMessage(
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
  ): string {
    const base = event.error.trim();
    const parts = [base.length > 0 ? base : "Provider run failed"];
    const code = event.code?.trim();
    if (code) {
      parts.push(`code: ${code}`);
    }
    const diagnostic = event.diagnostic?.trim();
    if (diagnostic && diagnostic !== base) {
      parts.push(diagnostic);
    }
    return parts.join("\n\n");
  }

  private recordTimeline(
    agentId: string,
    item: AgentTimelineItem,
    options?: {
      timestamp?: string;
      providerMessageId?: string;
      turnId?: string;
    },
  ): AgentTimelineRow {
    if (item.type === "user_message" && item.queue && item.clientMessageId) {
      const providerMessageId =
        item.messageId !== item.clientMessageId ? item.messageId : options?.providerMessageId;
      if (providerMessageId) options = { ...options, providerMessageId };
      item = { ...item, messageId: item.clientMessageId };
    }
    item = limitAgentTimelineItemContent(item);
    const row = this.timelineStore.append(agentId, item, options);
    if (item.type === "todo") {
      const agent = this.agents.get(agentId);
      if (agent) agent.tasks = item.items;
    }
    this.enqueueDurableTimelineAppend(agentId, row);
    return row;
  }

  /**
   * When and where a permission was requested (#659): the daemon's time, so a client never relies
   * on its own clock, and the timeline position, so "Open thread" outside the thread lands on it.
   * A position means something only within its timeline epoch, so both are recorded.
   */
  private recordPermissionContext(
    liveAgent: ManagedAgent | null,
    request: AgentPermissionRequest,
    known?: AgentPermissionRequest,
  ): AgentPermissionRequest {
    const metadata = pickPermissionContext(
      { ...request.metadata, ...known?.metadata },
      request.metadata,
    );
    if (typeof metadata.askedAt !== "string") metadata.askedAt = new Date().toISOString();
    // Restored requests may predate the newest timeline row. Only a live event can
    // establish a missing position. Keep the provider's original timestamp either way.
    if (
      liveAgent &&
      (typeof metadata.askedSeq !== "number" || typeof metadata.askedEpoch !== "string") &&
      this.timelineStore.has(liveAgent.id)
    ) {
      const askedSeq = this.timelineStore.getLatestSeq(liveAgent.id);
      if (askedSeq !== null) {
        metadata.askedSeq = askedSeq;
        metadata.askedEpoch = this.timelineStore.getEpoch(liveAgent.id);
      }
    }
    return { ...request, metadata };
  }

  /**
   * Replaces the pending approvals with the session's own list, keeping what this daemon recorded
   * for each one by id (#659): when it was asked and where. Every approval, however it arrived,
   * gets its escalation timer.
   */
  private adoptPendingPermissions(
    agent: ManagedAgent,
    requests: readonly AgentPermissionRequest[],
  ): void {
    const previous = agent.pendingPermissions;
    // Questions have their own card and no escalation; they pass through as the session has them.
    agent.pendingPermissions = new Map(
      requests.map((request) => [
        request.id,
        request.kind === "question"
          ? request
          : this.recordPermissionContext(null, request, previous.get(request.id)),
      ]),
    );
    for (const request of agent.pendingPermissions.values()) {
      if (request.kind !== "question") this.armPermissionEscalation(agent, request);
    }
  }

  /**
   * An approval still unanswered PERMISSION_OWNER_ESCALATION_MS after its recorded askedAt reaches
   * the owner, whoever created the thread (#659): a supervising thread that was told may still
   * never answer. The flag is derived from askedAt on every emit; this timer only re-sends the
   * thread's state when the bound passes. One timer per approval id.
   */
  private armPermissionEscalation(agent: ManagedAgent, request: AgentPermissionRequest): void {
    const key = `${agent.id}:${request.id}`;
    if (this.escalationTimers.has(key)) return;
    const askedAt = Date.parse(String(request.metadata?.askedAt ?? ""));
    if (Number.isNaN(askedAt)) return;
    const remaining = askedAt + this.permissionOwnerEscalationMs - Date.now();
    const timer = setTimeout(
      () => {
        this.escalationTimers.delete(key);
        // The live agent: the one this timer was armed with may have been replaced since.
        const live = this.agents.get(agent.id);
        const current = live?.pendingPermissions.get(request.id);
        if (!live || !current) return;
        // The timer runs on the monotonic clock and the bound is checked against the wall clock.
        // A wall clock even a millisecond behind (load, NTP slew) would make the emit below skip
        // the approval, and with this timer spent it would never reach the owner (#646). Until
        // the wall clock agrees, wait out the difference instead.
        if (Date.now() - askedAt < this.permissionOwnerEscalationMs) {
          this.armPermissionEscalation(live, current);
          return;
        }
        this.emitState(live);
      },
      Math.max(0, remaining),
    );
    timer.unref?.();
    this.escalationTimers.set(key, timer);
  }

  /** Marks approvals pending past the bound, from their recorded askedAt (#659). */
  private markEscalatedPermissions(agent: ManagedAgent): void {
    const now = Date.now();
    for (const [id, request] of agent.pendingPermissions) {
      if (request.metadata?.ownerEscalated === true) continue;
      const askedAt = Date.parse(String(request.metadata?.askedAt ?? ""));
      if (Number.isNaN(askedAt) || now - askedAt < this.permissionOwnerEscalationMs) continue;
      agent.pendingPermissions.set(id, {
        ...request,
        metadata: { ...request.metadata, ownerEscalated: true },
      });
    }
  }

  /**
   * Supplies whether a thread's creator still holds a live finish subscription for it, so it will
   * be told of the thread's approvals (#659). Without a probe, no creator counts as watching.
   */
  setCreatorWatchProbe(probe: (creatorAgentId: string, childAgentId: string) => boolean): void {
    this.creatorWatchProbe = probe;
  }

  /** Re-sends a thread's state after its creator started or stopped watching it. */
  refreshCreatorWatch(childAgentId: string): void {
    const agent = this.agents.get(childAgentId);
    if (!agent || agent.internal || !agent.createdByAgentId) return;
    const watched = this.isWatchedByCreator(agent);
    if (watched === agent.permissionWatchedByCreator) return;
    this.emitState(agent, { persist: false });
  }

  private isWatchedByCreator(agent: ManagedAgent): boolean {
    const creator = agent.createdByAgentId;
    return Boolean(creator && this.creatorWatchProbe?.(creator, agent.id));
  }

  private emitState(agent: ManagedAgent, options?: { persist?: boolean }): void {
    if (agent.createdByAgentId) agent.permissionWatchedByCreator = this.isWatchedByCreator(agent);
    this.markEscalatedPermissions(agent);
    // Keep attention as an edge-triggered unread signal, not a level signal.
    this.checkAndSetAttention(agent);
    if (options?.persist !== false) {
      this.enqueueBackgroundPersist(agent);
    }

    this.syncFeaturesFromSession(agent);

    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
        persist: options?.persist !== false,
      },
      "agent.manager.emit_state",
    );

    this.dispatch({
      type: "agent_state",
      agent: { ...agent },
    });
  }

  private syncFeaturesFromSession(agent: ManagedAgent): void {
    if ("session" in agent && agent.session?.features) {
      agent.features = agent.session.features;
    }
  }

  private checkAndSetAttention(agent: ManagedAgent): void {
    const previousStatus = this.previousStatuses.get(agent.id);
    const currentStatus = agent.lifecycle;

    // Track the new status
    this.previousStatuses.set(agent.id, currentStatus);

    // Skip attention tracking for internal agents
    if (agent.internal) {
      return;
    }

    // Skip if already requires attention
    if (agent.attention.requiresAttention) {
      return;
    }

    // Check if agent transitioned from running to idle (finished)
    if (previousStatus === "running" && currentStatus === "idle") {
      agent.attention = {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: new Date(),
      };
      this.broadcastAgentAttention(agent, "finished");
      return;
    }

    // Check if agent entered error state
    if (previousStatus !== "error" && currentStatus === "error") {
      agent.attention = {
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: new Date(),
      };
      this.broadcastAgentAttention(agent, "error");
      return;
    }
  }

  private enqueueBackgroundPersist(agent: ManagedAgent): void {
    const task = this.persistSnapshot(agent).catch((err) => {
      this.logger.error({ err, agentId: agent.id }, "Failed to persist agent snapshot");
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineAppend(agentId: string, row: AgentTimelineRow): void {
    if (!this.durableTimelineStore) {
      return;
    }
    const task = this.durableTimelineStore.bulkInsert(agentId, [row]).catch((err) => {
      this.logger.error(
        { err, agentId, seq: row.seq, itemType: row.item.type },
        "Failed to append timeline row to durable store",
      );
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineBulkInsert(
    agentId: string,
    rows: readonly AgentTimelineRow[],
  ): void {
    if (!this.durableTimelineStore || rows.length === 0) {
      return;
    }
    const task = this.durableTimelineStore.bulkInsert(agentId, rows).catch((err) => {
      this.logger.error(
        { err, agentId, rowCount: rows.length },
        "Failed to seed durable timeline store",
      );
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineUpdate(agentId: string, row: AgentTimelineRow): void {
    if (!this.durableTimelineStore) return;
    const task = this.durableTimelineStore.updateCommittedRow(agentId, row).catch((err) => {
      this.logger.error(
        { err, agentId, seq: row.seq, itemType: row.item.type },
        "Failed to enrich durable timeline row",
      );
    });
    this.trackBackgroundTask(task);
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  private trackAgentRegistrationOperation<T>(result: Promise<T>): Promise<T> {
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.agentRegistrationTasks.add(settled);
    void settled.then(() => {
      this.agentRegistrationTasks.delete(settled);
      return undefined;
    });
    return result;
  }

  /**
   * Flush any background persistence work (best-effort).
   */
  async flush(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: false });
  }

  /**
   * Flush persistence and agent registrations that crossed the synchronous
   * shutdown barrier. Those registrations own provider sessions until they
   * either install them or close them.
   */
  async flushForShutdown(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: true });
  }

  private async flushTasks(options: { includeAgentRegistrations: boolean }): Promise<void> {
    this.agentStreamCoalescer.flushAll();
    // Drain tasks, including tasks spawned while awaiting.
    while (
      this.backgroundTasks.size > 0 ||
      (options.includeAgentRegistrations && this.agentRegistrationTasks.size > 0)
    ) {
      const pending = options.includeAgentRegistrations
        ? [...this.backgroundTasks, ...this.agentRegistrationTasks]
        : [...this.backgroundTasks];
      await Promise.allSettled(pending);
    }
  }

  private broadcastAgentAttention(
    agent: ManagedAgent,
    reason: "finished" | "error" | "permission",
  ): void {
    if (isDelegatedAgent(agent)) {
      return;
    }

    this.onAgentAttention?.({
      agentId: agent.id,
      provider: agent.provider,
      reason,
    });
  }

  private dispatchStream(
    agentId: string,
    event: AgentStreamEvent,
    metadata?: {
      seq?: number;
      epoch?: string;
      timestamp?: string;
    },
  ): void {
    if (event.type === "timeline") {
      event = {
        ...event,
        item: limitAgentTimelineItemContent(event.item),
      };
    }
    const agent = this.agents.get(agentId);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        metadata,
        event,
      },
      "agent.manager.dispatch_stream",
    );
    this.dispatch({ type: "agent_stream", agentId, event, ...metadata });
    if (this.pluginLifecycle && agent && !agent.internal && event.type !== "timeline") {
      publishAgentStream(
        this.pluginLifecycle,
        describeHookAgent({ ...agent, title: agent.config.title }),
        event,
      );
    }
  }

  private dispatch(event: AgentManagerEvent): void {
    for (const subscriber of this.subscribers) {
      if (
        subscriber.agentId &&
        (event.type === "agent_stream" || event.type === "agent_removed") &&
        subscriber.agentId !== event.agentId
      ) {
        continue;
      }
      if (
        subscriber.agentId &&
        event.type === "agent_state" &&
        subscriber.agentId !== event.agent.id
      ) {
        continue;
      }
      if (
        subscriber.agentId &&
        event.type === "provider_subagent" &&
        subscriber.agentId !==
          (event.event.type === "upsert"
            ? event.event.subagent.parentAgentId
            : event.event.parentAgentId)
      ) {
        continue;
      }
      // Global subscribers (no agentId) skip internal agents unless they opted in.
      if (
        !subscriber.agentId &&
        !subscriber.includeInternal &&
        this.eventBelongsToInternalAgent(event)
      ) {
        continue;
      }
      subscriber.callback(event);
    }
  }

  private eventBelongsToInternalAgent(event: AgentManagerEvent): boolean {
    if (event.type === "agent_state") return event.agent.internal === true;
    if (event.type === "agent_removed") return event.internal;
    if (event.type === "agent_stream") return this.agents.get(event.agentId)?.internal === true;
    if (event.type !== "provider_subagent") return false;
    const parentAgentId =
      event.event.type === "upsert"
        ? event.event.subagent.parentAgentId
        : event.event.parentAgentId;
    return this.agents.get(parentAgentId)?.internal === true;
  }

  private async normalizeConfig(
    config: AgentSessionConfig,
    options: NormalizeConfigOptions = {},
  ): Promise<AgentSessionConfig> {
    const normalized: AgentSessionConfig = { ...config };

    // Always resolve cwd to absolute path for consistent history file lookup
    if (normalized.cwd) {
      normalized.cwd = resolve(normalized.cwd);
      // Only a session that will run in the directory needs it to still be there. Reading
      // an archived agent's history runs nothing, and must survive the worktree it ran in
      // being removed when its workspace was archived.
      if (options.purpose !== "history") {
        await assertUsableWorkingDirectory(normalized.cwd);
      }
    }

    if (typeof normalized.model === "string") {
      const trimmed = normalized.model.trim();
      normalized.model = trimmed.length > 0 && trimmed !== "default" ? trimmed : undefined;
    }

    const shouldResolveDefaultModel = options.resolveDefaultModel ?? true;
    if (shouldResolveDefaultModel && !normalized.model) {
      const defaultModelId = await this.resolveDefaultModelId(normalized);
      if (defaultModelId) {
        normalized.model = defaultModelId;
      }
    }

    return this.applyProviderConfiguration(normalized);
  }

  private applyProviderConfiguration(config: AgentSessionConfig): AgentSessionConfig {
    const definition = this.providerDefinitions.get(config.provider);
    this.validateToolPolicyServers(config);
    if (config.toolPolicy && !definition?.applyToolPolicy) {
      throw new Error(
        `Provider '${config.provider}' cannot preapprove exact MCP tools for unattended execution`,
      );
    }
    return definition?.applyToolPolicy
      ? definition.applyToolPolicy(config, config.toolPolicy)
      : config;
  }

  private validateToolPolicyServers(config: AgentSessionConfig): void {
    if (!config.toolPolicy) return;
    const serverNames = new Set(Object.keys(config.mcpServers ?? {}));
    for (const grant of config.toolPolicy.preapproved) {
      if (!serverNames.has(grant.server)) {
        throw new Error(
          `toolPolicy preapproval '${grant.server}.${grant.tool}' requires MCP server '${grant.server}' in the same agent request`,
        );
      }
    }
  }

  private async resolveImportedConversationSettings(
    client: AgentClient,
    cwd: string,
    reading: ConversationSettingsReading | null,
    initialModels: AgentModelDefinition[],
  ): Promise<ConversationSettings> {
    const settingsFor = (models: AgentModelDefinition[]) =>
      advertisedConversationSettings({
        reading,
        models,
        fallbackModelId: (models.find((model) => model.isDefault) ?? models[0])?.id,
      });
    const initial = settingsFor(initialModels);
    const recordedModelMissing = reading?.modelIds?.length && initial.defaultModelId;
    if (initialModels.length > 0 && !recordedModelMissing) return initial;
    const refreshed = await this.readWorkspaceModelCatalog(client, cwd, { force: true });
    return refreshed.length > 0 ? settingsFor(refreshed) : initial;
  }

  private async readWorkspaceModelCatalog(
    client: AgentClient,
    cwd: string,
    options?: { force: boolean },
  ): Promise<AgentModelDefinition[]> {
    try {
      const catalog = await client.fetchCatalog({
        scope: "workspace",
        cwd,
        force: options?.force ?? false,
      });
      return catalog.models;
    } catch {
      // Leave model selection to the provider when its catalog cannot be loaded.
      return [];
    }
  }

  private async resolveDefaultModelId(config: AgentSessionConfig): Promise<string | undefined> {
    const client = this.clients.get(config.provider);
    if (!client) {
      return undefined;
    }
    const models = await this.readWorkspaceModelCatalog(client, config.cwd);
    return (models.find((model) => model.isDefault) ?? models[0])?.id;
  }

  private assertFactoryProviderOpen(
    runner: FactoryHostRunnerBinding,
    purpose?: AgentResumePurpose,
  ) {
    if (runner.deliveryClosing && purpose !== "history")
      throw new ToolAccessError("The Delivery session is waiting for verified close retirement.");
  }

  private async prepareFactoryConfig(
    config: AgentSessionConfig,
    agentId: string,
    options: NormalizeConfigOptions & { workspaceId?: string },
  ): Promise<PreparedSessionConfig | null> {
    const live = this.agents.get(agentId)?.config;
    const saved = (await this.registry?.get(agentId))?.config;
    const runner = this.factoryProjects.has(agentId)
      ? await this.factoryHostRunner(agentId, options.workspaceId)
      : null;
    const head = live?.factoryReviewHead ?? saved?.factoryReviewHead ?? config.factoryReviewHead;
    const codex =
      live?.factoryCodexBoundary ?? saved?.factoryCodexBoundary ?? config.factoryCodexBoundary;
    if (!runner && (head || codex))
      throw new ToolAccessError("The Factory Reviewer has no authenticated runner record.");
    if (!runner) return null;
    this.assertFactoryProviderOpen(runner, options.purpose);
    if (codex) return this.prepareFactoryCodexConfig(config, runner, codex, head, options);
    if (head) return this.prepareFactoryReviewConfig(config, runner, head, agentId, options);
    if (options.purpose !== "history") this.assertFactoryHostRunner(runner, config);
    return null;
  }

  private async prepareFactoryCodexConfig(
    config: AgentSessionConfig,
    runner: FactoryHostRunnerBinding,
    codex: NonNullable<AgentSessionConfig["factoryCodexBoundary"]>,
    head: string | undefined,
    options: NormalizeConfigOptions,
  ): Promise<PreparedSessionConfig> {
    if (config.factoryCodexBoundary && config.factoryCodexBoundary !== codex)
      throw new ToolAccessError("The Factory Codex launch does not match its runner record.");
    const source = withoutToolGrants({
      ...config,
      factoryCodexBoundary: codex,
      factoryReviewHead: head,
      modeId: "auto",
      featureValues: {},
      providerOptions: {},
    });
    delete source.toolAccess;
    delete source.skillSnapshot;
    return this.finishFactoryConfig(source, runner, options);
  }

  private async prepareFactoryReviewConfig(
    config: AgentSessionConfig,
    runner: FactoryHostRunnerBinding,
    head: string,
    agentId: string,
    options: NormalizeConfigOptions,
  ): Promise<PreparedSessionConfig> {
    if (config.factoryReviewHead && config.factoryReviewHead !== head)
      throw new ToolAccessError("The Factory Reviewer commit cannot change.");
    if (config.toolAccess === "none" || (await this.readStoredToolAccess(agentId)) === "none")
      throw new ToolAccessError("A tool-less session cannot become an ordinary Factory Reviewer.");
    const source = withoutToolGrants({ ...config, factoryReviewHead: head, modeId: "plan" });
    delete source.toolAccess;
    return this.finishFactoryConfig(source, runner, options);
  }

  private async finishFactoryConfig(
    config: AgentSessionConfig,
    runner: FactoryHostRunnerBinding,
    options: NormalizeConfigOptions,
  ): Promise<PreparedSessionConfig> {
    const storedConfig = await this.normalizeConfig(config, options);
    this.assertFactoryHostRunner(runner, storedConfig);
    return {
      storedConfig,
      launchConfig: this.applyDaemonAppendSystemPrompt(storedConfig),
      paseoToolPolicy: { enabled: false },
    };
  }

  private async prepareSessionConfig(
    config: AgentSessionConfig,
    agentId: string,
    options: {
      env?: Record<string, string>;
      purpose?: AgentResumePurpose;
      workspaceId?: string;
      resolveDefaultModel?: boolean;
    } = {},
  ): Promise<PreparedSessionConfig> {
    if (config.controllerExecutionId)
      throw new Error("Controller-managed execution requires trusted registration.");
    this.checkFactoryWorkspace(agentId, options.workspaceId);
    if (this.needsFactoryConfig(agentId, config)) {
      const factoryConfig = await this.prepareFactoryConfig(config, agentId, options);
      if (factoryConfig) return factoryConfig;
    }
    // Tool access only narrows. Once an agent is tool-less, no override, profile switch or
    // reload config can restore its tools.
    const toolLess =
      config.toolAccess === "none" || (await this.readStoredToolAccess(agentId)) === "none";
    const source = toolLess ? withoutToolGrants(config) : config;
    const storedConfig = await this.normalizeConfig(stripInternalPaseoMcpServer(source), {
      env: options.env,
      purpose: options.purpose,
      resolveDefaultModel: options.resolveDefaultModel,
    });
    if (toolLess) {
      if (options.purpose !== "history") this.assertToolLessProvider(storedConfig.provider);
      const launchConfig = this.applyDaemonAppendSystemPrompt(storedConfig);
      return { storedConfig, launchConfig, paseoToolPolicy: { enabled: false } };
    }
    const paseoToolPolicy = this.paseoToolsEnabled
      ? this.resolvePaseoToolPolicy(storedConfig.provider)
      : { enabled: false };
    if (
      hasManagedWorkers(storedConfig.profileLaunch) &&
      (!isPaseoToolPolicyEnabled(paseoToolPolicy) ||
        paseoToolPolicy?.disabledTools?.includes("create_agent"))
    ) {
      throw new Error(
        "This team preset requires Vorteo agent tools. Enable daemon.mcp.injectIntoAgents and the provider's create_agent tool before launching.",
      );
    }
    const launchConfig = this.applyDaemonAppendSystemPrompt(
      withRuntimePaseoMcpServer({
        config: storedConfig,
        agentId,
        mcpBaseUrl:
          this.paseoToolsEnabled && isPaseoToolPolicyEnabled(paseoToolPolicy)
            ? this.mcpBaseUrl
            : null,
        mcpAuthToken: this.mcpAuthToken,
      }),
    );
    return { storedConfig, launchConfig, paseoToolPolicy };
  }

  /** The tool access recorded for an agent, live or persisted, before any new config applies. */
  private async readStoredToolAccess(agentId: string): Promise<AgentToolAccessSetting | undefined> {
    if (this.agents.get(agentId)?.config.toolAccess === "none") return "none";
    const record = await this.registry?.get(agentId);
    return record?.config?.toolAccess === "none" ? "none" : undefined;
  }

  /** See `resolveProviderFamily`. Exposed for callers that dispatch on a provider's family. */
  providerFamily(provider: AgentProvider): AgentProvider | null {
    return this.resolveProviderFamily(provider);
  }

  /**
   * The account environment a provider's sessions launch with, which is where an account's own
   * home lives. A caller looking for a session's provider files needs the same one the launch
   * used; the daemon's own environment points at a different account's files.
   */
  providerConfiguredEnv(provider: AgentProvider): Record<string, string> {
    return this.providerDefinitions.get(provider)?.configuredEnv ?? {};
  }

  /**
   * Root provider of a provider's `extends` chain in the registry, such as "claude" for a
   * `claude-account-*` account. Null when the chain is unregistered or cyclic.
   */
  private resolveProviderFamily(provider: AgentProvider): AgentProvider | null {
    const seen = new Set<AgentProvider>();
    let current = provider;
    while (!seen.has(current)) {
      seen.add(current);
      const definition = this.providerDefinitions.get(current);
      if (!definition) return null;
      if (!definition.derivedFromProviderId) return current;
      current = definition.derivedFromProviderId;
    }
    return null;
  }

  private assertToolLessProvider(provider: AgentProvider): void {
    if (this.resolveProviderFamily(provider) !== TOOL_LESS_PROVIDER_FAMILY) {
      throw new ToolAccessError(
        `A thread without tools can only run on a Claude account. '${provider}' is not one.`,
      );
    }
  }

  /**
   * Effective tool access for an agent, for authorization decisions. Returns "none" only when
   * the agent's live or stored config records `toolAccess: "none"` and its provider resolves
   * to the Claude family through the provider registry, the only provider that enforces it.
   * Every other agent, including an unknown one, reports "default".
   */
  async getToolAccess(agentId: string): Promise<AgentToolAccess> {
    const live = this.agents.get(agentId);
    const saved = live ? undefined : await this.registry?.get(agentId);
    const config = live?.config ?? saved?.config;
    if (
      config?.factoryReviewHead ||
      config?.factoryCodexBoundary ||
      this.factoryProjects.has(agentId)
    )
      return "none";
    if (config?.toolAccess !== "none") return "default";
    const provider = live?.provider ?? saved?.provider;
    if (!provider) return "default";
    return this.resolveProviderFamily(provider) === TOOL_LESS_PROVIDER_FAMILY ? "none" : "default";
  }

  private applyDaemonAppendSystemPrompt(config: AgentSessionConfig): AgentSessionConfig {
    const daemonAppendSystemPrompt = composeSystemPromptParts(
      config.internal ? undefined : AGENT_LAUNCH_GUIDANCE,
      config.internal ? undefined : ownerTimeZoneGuidance(this.ownerTimeZone),
      this.appendSystemPrompt,
    );
    const next = { ...config };
    delete next.daemonAppendSystemPrompt;

    return daemonAppendSystemPrompt
      ? {
          ...next,
          daemonAppendSystemPrompt,
        }
      : next;
  }

  private privateAcceptanceRequirement(
    agentId: string,
    cwd: string,
    client: AgentClient,
  ): true | undefined {
    const privateAcceptance =
      this.isPrivateFactoryAcceptance(agentId) || isPrivateAcceptanceWorkspace(cwd);
    if (privateAcceptance && client.supportsHostedPrivateAcceptance !== true)
      throw new Error("Private Factory Acceptance requires a compatible Session Host.");
    return privateAcceptance ? true : undefined;
  }

  private async buildLaunchContext(
    agentId: string,
    client: AgentClient,
    cwd: string,
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
    env?: Record<string, string>,
    opening?: {
      reason: PluginSessionOpenRequest["reason"];
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      title?: string | null;
      labels?: Record<string, string>;
      /** A tool-less launch attaches no plugin tools, MCP servers or native tool catalog. */
      toolAccess?: AgentToolAccessSetting;
    },
  ): Promise<AgentLaunchContext> {
    const requirePrivateAcceptance = this.privateAcceptanceRequirement(agentId, cwd, client);
    // A plugin changing during this open must still make the resulting session stale.
    const generation = this.sessionOpenGeneration;
    this.detachPluginTools(agentId);
    let mcpServers: AgentSessionConfig["mcpServers"];
    let mcpServerOwners: Record<string, string> | undefined;
    if (this.pluginLifecycle) {
      function buildOpenRequest(): SessionOpenWireRequest {
        return {
          agentId,
          provider: client.provider,
          cwd,
          workspaceId: opening?.workspaceId ?? null,
          reason: opening?.reason ?? "resume",
          purpose: opening?.purpose ?? "interactive",
          env: { ...env },
          title: opening?.title ?? null,
          labels: opening?.labels ?? {},
          tools: [],
          mcpServers: {},
        };
      }
      const request = buildOpenRequest();
      const transformed = await this.pluginLifecycle.before("agent.open.before", request);
      env = { ...transformed.env, ...env };
      if (request.purpose === "interactive" && opening?.toolAccess !== "none") {
        this.attachedPluginTools.set(agentId, transformed.tools as AttachedAgentTool[]);
        mcpServers = transformed.mcpServers;
        mcpServerOwners = transformed.mcpServerOwners;
      }
    }
    const context: AgentLaunchContext = {
      agentId,
      requirePrivateAcceptance,
      mcpServers,
      mcpServerOwners,
      env: {
        ...env,
        // Configured account credentials and homes remain authoritative on create and resume.
        ...this.providerDefinitions.get(client.provider)?.configuredEnv,
        PASEO_AGENT_ID: agentId,
        PASEO_AGENT_CWD: cwd,
      },
    };
    const useNativeTools =
      opening?.toolAccess !== "none" &&
      this.paseoToolsEnabled &&
      isPaseoToolPolicyEnabled(paseoToolPolicy) &&
      client.capabilities.supportsNativePaseoTools;
    if (
      opening?.toolAccess !== "none" &&
      this.paseoToolCatalogFactory &&
      (useNativeTools || this.getPluginTools(agentId).length > 0)
    ) {
      try {
        const catalog = await this.paseoToolCatalogFactory({
          callerAgentId: agentId,
          paseoToolPolicy,
        });
        if (useNativeTools) context.paseoTools = catalog;
      } catch (error) {
        this.detachPluginTools(agentId);
        throw error;
      }
    }
    this.sessionOpenGenerations.set(agentId, generation);
    return context;
  }

  private resolveProviderLaunchConfig(
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
  ): AgentSessionConfig {
    if (launchConfig.factoryReviewHead || launchConfig.factoryCodexBoundary) {
      const confined = resolveToolLessLaunchConfig(launchConfig, launchContext);
      delete confined.toolAccess;
      return confined;
    }
    if (launchConfig.toolAccess === "none")
      return resolveToolLessLaunchConfig(launchConfig, launchContext);
    const savedServerNames = new Set(
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}),
    );
    for (const name of Object.keys(launchContext.mcpServers ?? {})) {
      const owner = launchContext.mcpServerOwners?.[name];
      if (name === PASEO_MCP_SERVER_NAME || savedServerNames.has(name)) {
        const existingOwner = savedServerNames.has(name)
          ? "agent saved configuration"
          : "Paseo internal MCP server";
        throw new Error(`MCP server '${name}' from plugin ${owner} collides with ${existingOwner}`);
      }
    }
    const merged =
      Object.keys(launchContext.mcpServers ?? {}).length > 0
        ? {
            ...launchConfig,
            mcpServers: { ...launchConfig.mcpServers, ...launchContext.mcpServers },
          }
        : launchConfig;
    return launchContext.paseoTools ? stripInternalPaseoMcpServer(merged) : merged;
  }

  private async requireAvailableClient(options: { provider: AgentProvider }): Promise<AgentClient> {
    const client = this.clients.get(options.provider);
    if (!client) {
      const configuredProviders = this.getConfiguredProviderIds();
      throw new Error(
        `Unknown provider '${options.provider}'. Configured providers: ${formatProviderList(
          configuredProviders,
        )}.`,
      );
    }

    let unavailableReason: string | null = null;
    try {
      const available = await client.isAvailable();
      if (available) {
        return client;
      }
    } catch (error) {
      unavailableReason = error instanceof Error ? error.message : String(error);
    }

    const availableProviders = (await this.listProviderAvailability())
      .filter((entry) => entry.available)
      .map((entry) => entry.provider);
    const providerList = formatProviderList(availableProviders);
    const reason = unavailableReason ? ` Reason: ${unavailableReason}.` : "";
    throw new Error(
      `Provider '${options.provider}' is not available.${reason} Available providers: ${providerList}. Use one of those providers, or install/configure '${options.provider}'.`,
    );
  }

  private requireEnabledProvider(provider: AgentProvider): void {
    if (this.providerEnabled.get(provider) === false) {
      throw new Error(`Provider '${provider}' is disabled`);
    }
  }

  private getConfiguredProviderIds(): AgentProvider[] {
    return Array.from(new Set([...this.providerEnabled.keys(), ...this.clients.keys()]));
  }

  /** Waits only while the installation coordinator holds a Codex refresh lease on it. */
  private async awaitProviderStart(provider: AgentProvider): Promise<void> {
    await this.holdProviderStart?.(provider);
  }

  private requireClient(provider: AgentProvider): AgentClient {
    const client = this.clients.get(provider);
    if (!client) {
      throw new Error(`No client registered for provider '${provider}'`);
    }
    return client;
  }

  private async syncNativeArchiveState(
    provider: AgentProvider,
    persistence: AgentPersistenceHandle | null | undefined,
    state: "archive" | "restore",
  ): Promise<void> {
    if (!persistence) return;
    const client = this.clients.get(provider);
    const sync =
      state === "archive" ? client?.archiveNativeSession : client?.unarchiveNativeSession;
    if (!sync) return;
    if (state === "restore") {
      await sync.call(client, persistence);
      return;
    }
    try {
      await sync.call(client, persistence);
    } catch (error) {
      this.logger.warn(
        { error, provider, sessionId: persistence.sessionId },
        "Failed to archive native session (best-effort)",
      );
    }
  }

  private requireAgent(id: string): LiveManagedAgent {
    const normalizedId = validateAgentId(id, "requireAgent");
    const agent = this.agents.get(normalizedId);
    if (!agent) {
      throw new Error(`Unknown agent '${normalizedId}'`);
    }
    return agent;
  }

  private assertNotAutomaticallyClosing(agentId: string): void {
    if (this.automaticCloses.has(agentId))
      throw new Error(`Agent ${agentId} is closing its idle session; send again in a moment`);
  }

  private requireSessionAgent(id: string): ActiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.config.controllerExecutionId)
      throw new Error("Controller-managed execution must be controlled through its controller.");
    if (agent.session === null) {
      throw new Error(`Agent '${agent.id}' has no managed session`);
    }
    return agent;
  }

  private async assertControllerSettled(agent: LiveManagedAgent): Promise<void> {
    if (!agent.config.controllerExecutionId || agent.session === null) return;
    const controls = this.controllerSessions.get(agent.id);
    if (!controls) throw new Error("Controller execution requires custody reconciliation.");
    await controls.assertSettled();
  }

  private requirePublicAgent(id: string): LiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.internal) {
      throw new Error(`Unknown agent '${agent.id}'`);
    }
    return agent;
  }
}

function matchesImportableSessionQuery(
  session: ImportableProviderSession,
  rawQuery: string | undefined,
): boolean {
  const query = rawQuery?.trim().toLowerCase();
  if (!query) return true;
  const cwdBasename = basename(session.cwd.replaceAll("\\", "/"));
  return [session.title, session.firstPromptPreview, session.lastPromptPreview, cwdBasename].some(
    (value) => value?.toLowerCase().includes(query),
  );
}

export function commandMayHaveChangedExternalState(command: string): boolean {
  const normalized = command.toLowerCase();
  // Commands that operate on remote state and do NOT trigger local file
  // watchers. Local git mutations (commit, checkout, merge, rebase, reset,
  // pull) are already caught by watchers on .git/HEAD and refs/heads/.
  return (
    // GitHub PR operations (merge, close, create, edit, comment, review)
    /\bgh\s+pr\s+(merge|close|create|edit|comment|review)\b/.test(normalized) ||
    // Pushes to remote — local refs unchanged, but remote state (PR checks,
    // mergeable status) may shift immediately after.
    /\bgit\s+push\b/.test(normalized) ||
    // Fetches update refs/remotes/ which our watchers do not watch, so
    // ahead/behind counts can drift stale until the next refresh.
    /\bgit\s+fetch\b/.test(normalized)
  );
}

/**
 * A streamed usage update replaces the last one, so a field it omits is cleared, as compaction
 * clears the used context. The provider's reported cost is the exception: Claude reports it only
 * when a turn completes, so it carries over until the next report. An estimate does not carry
 * over, since a provider that estimates sends one with every update it can price.
 */
function withReportedCost(usage: AgentUsage, previous: AgentUsage | undefined): AgentUsage {
  if (usage.totalCostUsd !== undefined || previous?.totalCostUsd === undefined) return usage;
  return { ...usage, totalCostUsd: previous.totalCostUsd };
}

function recordProviderHoldEnd(
  limits: Map<string, string>,
  provider: string,
  hold: UsageLimitHold | undefined,
  now: number,
): void {
  if (!hold || hold.releasedAt) return;
  const end =
    hold.resetsAt ??
    new Date(Date.parse(hold.stoppedAt) + USAGE_LIMIT_UNKNOWN_RESET_MS).toISOString();
  const until = limits.get(provider);
  if (Date.parse(end) > now && (!until || end > until)) {
    limits.set(provider, end);
  }
}

function collectQuestionMediaIds(
  question: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
): string[] {
  if (!question?.input || (question.input.kind !== "choice" && question.input.kind !== "multi"))
    return [];
  const ids: string[] = [];
  for (const option of question.input.options) {
    for (const item of option.media ?? []) {
      if (item.id) ids.push(item.id);
    }
  }
  return ids;
}

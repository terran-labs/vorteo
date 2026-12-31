import { nodeParent, isManagedWorker, sharedWorkerBinding } from "./node-sharing.js";
import { AgentAttachRefusal } from "./agent-attach-refusal.js";
import { AccountOrderHoldError, isAccountOrderHoldError } from "./account-order/hold-error.js";
import type { AccountOrderHold, AccountOrderTurnStarter } from "./account-order/owner-send.js";
import { isSameModel, keepsRunningModel } from "./account-order/running-model.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { isRestartHoldError, RestartHoldError } from "./restart-hold.js";
import {
  hasRecordedWait,
  workerHold,
  type WorkerArchiveMode,
  type WorkerFinishFacts,
} from "@getpaseo/protocol/worker-finish";
import { pendingCodexAsyncQuestions } from "./providers/codex/async-questions.js";
import type {
  AgentProfileSwitchResult,
  AgentProfileThreadUpdateItem,
  HeldRestart,
  ProviderUsage,
} from "@getpaseo/protocol/messages";
import type { AdmittedProfileConfig } from "../execution-installation/profiles/admission.js";
import type { InstallationSkillScope } from "../orchestration-skills/internal/policy.js";
import {
  applyEvaluatedProfileUpdateToConfig,
  describeThreadProfileUpdateNotice,
  evaluateThreadProfileUpdate,
  resolveSavedProfileForUpdate,
  threadMatchesProfileId,
} from "./profile-updates/apply.js";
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
  AUTO_EXTRACT_ASKED_BY,
  awaitsDefaultNotice,
  DAEMON_ASKED_BY_PREFIX,
  OpenQuestionArchiveBlockedError,
  pendingQuestionBlockReason,
  QuestionError,
  questionHasOptionMedia,
  sameAnswerAttachments,
  snapshotQuestions,
  type DefaultNotice,
  type DefaultNoticeMark,
  type InitialQuestionRouting,
} from "./questions/model.js";
import {
  freezeUploadedAnswerMedia,
  resolveAnswerAttachmentKinds,
} from "./questions/answer-media.js";
import {
  CrossProviderRescueError,
  evaluateCrossProviderRescueEligibility,
  resolveCrossProviderFeatures,
  resolveCrossProviderMode,
  resolveStoredProviderFamily as resolveStoredFamily,
  type CrossProviderRescueContext,
} from "./profile-switch/cross-provider.js";
import {
  carriedFeaturesNotKept,
  featureRefusalMessage,
  fitFeatureValues,
  offersFeatureValue,
  type SettingNotKept,
  type SwitchTargetOffer,
} from "./profile-switch/supported-settings.js";
import { snapshotRecord, type CeilingAgentRecord } from "./access-ceiling/admit.js";
import { profileUpdateCeilingRefusal } from "./profile-updates/ceiling.js";
import { FEATURE_TABLE } from "./access-ceiling/levels.js";
import {
  formatSupervisorQuestionPrompt,
  isEligibleQuestionSupervisor,
  mergeUpgradedArtifactIntoWhy,
  questionEscalationDeadline,
  questionReviewMessageId,
  resolveQuestionEscalationConfig,
  type ChildQuestionEntry,
  type QuestionEscalationConfig,
  type QuestionEscalationNotifier,
} from "./questions/escalation.js";
import {
  extractCompletedTurnForProseCheck,
  hasNewTurnTriggerAfterSeq,
  type ProseQuestionExtractor,
} from "./questions/prose-extractor.js";
import type { PreviewVersion, PublishPreviewInput } from "@getpaseo/protocol/previews";
import type { ArchiveAgentOptions } from "./lifecycle-command.js";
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
import { captureWorkspaceRootIdentity, type WorkspaceRootIdentity } from "../nodes/client.js";
import { COMPUTER_USE_FEATURE_ID, withComputerUseFeature } from "../computer-use/feature.js";
import {
  AGENT_LAUNCH_GUIDANCE,
  composeSystemPromptParts,
  executionNodesGuidance,
  labRuntimeGuidance,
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
import type { InstallationType } from "@getpaseo/protocol/installation-type";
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
import { isAutomaticQueueItem } from "../message-queue/automatic-items.js";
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
import { ensureAgentLoaded, isAgentInitializationPending } from "./agent-loading.js";
import { nativeCopyRefusal } from "./native-session-busy.js";
import { projectTimelineRows, type ProjectedTimelineRow } from "./timeline-projection.js";
import { SYSTEM_ERROR_ROW_ID_PREFIX, SYSTEM_ERROR_ROW_PREFIX } from "./system-error-row.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import { describeHookAgent, publishAgentStream } from "../plugins/lifecycle/index.js";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hasManagedWorkers, launchDelegationOff, managedWorkerLimit } from "./worker-limit.js";
import { withoutStaleDelegationOff } from "./create-agent/profile.js";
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
  getParentAddressFromLabels,
  getParentAgentIdFromLabels,
  hasOpenAgentTab,
  isDelegatedAgent,
  isMigratedFromDevAgent,
  isFinishedHelperTabLabel,
  isOpenAgentTabLabel,
  MIGRATED_DEV_CONTINUE_NOTICED_LABEL,
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { strictestApprovalModeForProvider } from "../migrations/dev-import-sanitizers.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import {
  WorkspaceArchivedError,
  type WorkspaceLifecycleLock,
} from "../workspace-lifecycle/lock.js";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import type { ArchiveWorkerRefusal } from "@getpaseo/protocol/archive-worker-refusal";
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
  findAgentModel,
  getAgentStreamEventTurnId,
  withoutReleaseDate,
  type AgentCapabilityFlags,
  type AgentClient,
  type ImportHold,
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
  type ImportHoldLifted,
  type ImportHoldRefusal,
  type ListImportableSessionsOptions,
  type ConversationSettings,
  type ConversationSettingsReading,
  type ResetClears,
} from "./agent-sdk-types.js";
import {
  hasActiveUsageLimitHold,
  type AgentUsageLimitResumeAction,
  type ClaudeModelFamily,
  type UsageLimitHold,
} from "@getpaseo/protocol/usage-limit";
import { describesEarlierStop, QuietTurns, summarizeResult } from "./thread-list-facts.js";
import {
  AccountQuotaGate,
  USAGE_LIMIT_UNKNOWN_RESET_MS,
  resetSinceStop,
  type AccountQuotaCheck,
} from "./usage-limit/account-quota-gate.js";
import { stopEndedEarly } from "./usage-limit/early-reset.js";
import { SIGN_IN_REQUIRED_CODE, type SignedOutAccounts } from "./sign-in/signed-out-accounts.js";
import {
  isAccountHoldError,
  isSignedOutHoldError,
  SignedOutHoldError,
} from "./sign-in/hold-error.js";
import {
  claudeHoldFamily,
  claudeModelFamily,
  quotaModelForThread,
  isGoogleThirdPartyWindow,
  launchLimitedUntil,
  type LaunchUsageLimits,
} from "./account-pool/model-windows.js";
import {
  USAGE_LIMIT_ORDER_CONTINUATION_TEXT,
  usageLimitContinuationText,
} from "./usage-limit/resume-service.js";
import { buildArchivedAgentRecord, type ArchivedStoredAgentRecord } from "./agent-archive.js";
import { advertisedConversationSettings } from "./imported-conversation-settings.js";
import {
  routedLaunchAfterEvent,
  type RefusedLaunchRecovery,
  type RoutedLaunch,
} from "./account-order/refused-launch.js";
import {
  buildStoredAgentPayload,
  restoreStoredUsage,
  toStoredAgentRecord,
} from "./agent-projections.js";
import {
  activeDeleteCheckOff,
  carryDeleteCheckOff,
  DELETE_CHECK_BACK_ON,
  DELETE_CHECK_MODE,
  DeleteCheckError,
  endStoredDeleteCheckOff,
  losesDeleteCheckOff,
} from "./delete-check.js";
import {
  assertImportHoldMode,
  carryImportHold,
  heldPermissionAnswer,
  ImportHoldError,
  importedFromFolder,
  withHeldRefusal,
} from "./import-hold.js";
import { boundBackgroundWork, loseRunningBackgroundWork } from "./background-work.js";
import {
  replaceSessionSkillSnapshot,
  sessionSkillSnapshot,
} from "../orchestration-skills/internal/policy.js";
import {
  describeSkillChanges,
  type SkillRefresher,
} from "../orchestration-skills/internal/refresh.js";
import {
  IDLE_RUNTIME_PROBE_TIMEOUT_MS,
  IdleRuntimeProbe,
  type IdleKeepReason,
} from "./idle-runtime-probe.js";
import { countRuntimeUses } from "./provider-runtime-uses.js";
import type {
  StoredAgentRecord,
  AgentStorage,
  ChecklistWakeGeneration,
  StopFactsPatch,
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
  type TrackedAgentRun,
} from "./agent-run-state.js";
import { resolveRewindCapability, type RewindMode } from "./rewind/rewind.js";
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
  withoutPendingContext,
  withoutUnconfirmedCarry,
  type ProfileSwitchRecord,
} from "./profile-switch/history.js";
import { restoreSwitchedGoal } from "./profile-switch/goal.js";
import {
  needsVendorJudgement,
  resolveHistoryLookupAccess,
  turnOffHistoryLookups,
} from "./history/access.js";
import { pageThreadHistory, type HistoryPage, type HistoryQuery } from "./history/page.js";
import {
  buildHandoff,
  handoffBudgetChars,
  handoffToken,
  readCarriedInstructions,
  splitEmbeddedRecord,
  smallestReportedContextWindow,
  type ReportedContextWindow,
  type SwitchInstructions,
} from "./profile-switch/context.js";
import type {
  AgentToolAccessSetting,
  ProfileSwitchEndpoint,
  ProfileSwitchTimelineItem,
} from "@getpaseo/protocol/agent-types";
import {
  isOwnerCommandCallId,
  ownerCommandTimelineId,
  parseAgentMessage,
  projectAgentMessages,
  quoteUnissuedOwnerCommandRecords,
  startsWithCommand,
  withRecordedContext,
  withoutRecordedContext,
  type IssuedOwnerCommandRecord,
  type OwnerCommandRecords,
} from "./agent-messages/index.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import { isSessionHostFrameTooLargeError } from "../session-host/client.js";
import {
  SessionHostOpeningError,
  SessionHostUnresponsiveError,
} from "../session-host/hosted-agent-client.js";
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
import { MOVED_AT_LABEL, MOVED_BY_LABEL, MOVED_FROM_WORKSPACE_LABEL } from "./move/history.js";
import { AgentMoveRefusal } from "./move/refusal.js";
import { allSettledOrThrow, untilAborted } from "../../utils/cancellable-work.js";
import { areEquivalentPaths } from "../../utils/path.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import { extractAttention } from "../persistence-hooks.js";

const RELOAD_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const INTERRUPT_SESSION_TIMEOUT_MS = 2_000;
/** A turn is never stopped for an installation sooner than this after it was told. */
export const RESTART_STOP_NOTICE_FLOOR_MS = 60_000;
const IMPORTABLE_SESSION_LIST_TIMEOUT_MS = 90_000;
/** The longest objective a goal may be set to, as the goal set request allows. */
const GOAL_OBJECTIVE_MAX_CHARS = 4_000;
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
/** Saved transcripts read at once; each read holds one thread's history transiently. */
const SAVED_TIMELINE_CONCURRENT_READS = 2;
/**
 * Closed passive-history threads retained in memory for instant reopen without changing the
 * client timeline epoch. Sized from live M2 transcripts (~3.3 KB/row, 3 to 9s reopen for
 * 0.5 to 1.7 GB JSONL logs) so recently closed large threads stay warm (~330 MB cap) while
 * multi-day closed-thread accumulation remains bounded.
 */
const DEFAULT_MAX_CLOSED_RETAINED_TIMELINE_AGENTS = 32;
const DEFAULT_MAX_CLOSED_RETAINED_TIMELINE_ROWS = 100_000;
/** Provider families whose saved transcripts can be read passively without starting a process. */
const PASSIVE_HISTORY_PROVIDER_FAMILIES = new Set<AgentProvider>(["claude", "codex"]);

function resolveClosedRetainedTimelineLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

/** How the account order reaches threads that are not loaded. */
export interface AccountOrderClosedThreads {
  /** Whether the saved record would move now; reads no provider. */
  hasCandidate(
    record: StoredAgentRecord,
    deferWait?: (note: () => Promise<void>) => void,
  ): Promise<boolean>;
  /** Whether the order would let the saved thread's next turn go out (or move it) now. */
  admits?(record: StoredAgentRecord): Promise<boolean>;
  load(agentId: string): Promise<void>;
}

/** One way to open the target session of a switch: its configuration and the record it commits. */
interface ProfileSwitchPlan {
  storedConfig: AgentSessionConfig;
  providerLaunchConfig: AgentSessionConfig;
  record: ProfileSwitchRecord;
}

interface ProfileSwitchSettings extends Pick<
  AgentSessionConfig,
  "modeId" | "thinkingOptionId" | "featureValues"
> {
  /** The switch resolved a named profile in the same provider family. */
  fromNamedProfile?: true;
}

/** One try at a switch an agent asked for. A refusal is returned, never thrown. */
type QueuedProfileSwitchAttempt = () => Promise<
  Pick<AgentProfileSwitchResult, "outcome" | "refusalCode" | "error">
>;

/** The marker's field for settings a switch could not keep; absent when it kept them all. */
function notKeptField(
  settingsNotKept: ProfileSwitchTimelineItem["settingsNotKept"],
): Pick<ProfileSwitchTimelineItem, "settingsNotKept"> {
  return settingsNotKept?.length ? { settingsNotKept } : {};
}

export interface AgentProfileSwitchInput {
  /** Fully resolved launch configuration for the target account and profile. */
  config: AgentSessionConfig;
  reason: ProfileSwitchTimelineItem["reason"];
  /** Server-local cooldown for automatic moves. */
  accountOrderReturnAfter?: string | null;
  carriedContextChars: number;
  /** Effective settings the target must retain through session preparation. */
  preservedSettings?: ProfileSwitchSettings;
  /** Settings the thread had that the target account does not offer; recorded on the marker. */
  settingsNotKept?: SettingNotKept[];
  /**
   * The source account's feature definitions, and whether an unkept feature refuses the move.
   * A provider that lists features only from a session has its carried values judged against
   * the session the switch starts.
   */
  carriedFeatures?: { sourceFeatures: readonly AgentFeature[]; strict: boolean };
  /** Throws when the settings a plain move read have changed; called under the lifecycle lock. */
  assertSourceSettings?: () => void;
  /** Stored source metadata used to admit fail-closed cross-provider quota/unavailable rescues. */
  crossProviderRescue?: CrossProviderRescueContext;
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
  carryContext?: (context: string) => SwitchInstructions;
  /**
   * The owner's choice after a turn failed on a carried session, before any turn completed on
   * it: start a new session with recorded context, as a switch that cannot carry does.
   */
  recordedContextOnly?: boolean;
  expectedSwitchId?: string;
  /** Cached catalog from switch admission. The launch model is resolved during preparation. */
  targetModels?: readonly AgentModelDefinition[];
  /**
   * The owner's answer, in the app's switch confirmation, to whether the new session may look up
   * the thread's earlier history from another vendor. Set only from the owner's own connection;
   * absent when an agent, a tool or the daemon makes the move, which counts as not allowed.
   */
  ownerHistoryLookups?: boolean;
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

/** How a question a graph run asked through its starting thread names its asker. */
export const RUN_ASKED_BY_PREFIX = `${DAEMON_ASKED_BY_PREFIX}run:`;

export function isRunQuestion(question: { askedBy: string } | undefined): boolean {
  return question?.askedBy.startsWith(RUN_ASKED_BY_PREFIX) === true;
}

/**
 * Whoever asked for the turn may have called it off while its session was loaded or reopened. Every
 * way through that comes back to the reservation, which asks here before it changes anything.
 */
function assertStartStillWanted(options: AgentRunOptions | undefined): void {
  options?.startSignal?.throwIfAborted();
  options?.automaticRecoveryPermit?.assertValidForDispatch();
}

/** What a provider may see: the signal that can call the turn off is for the reservation only. */
function withoutStartSignal<Options extends AgentRunOptions>(
  options: Options | undefined,
): Options | undefined {
  if (!options?.startSignal) return options;
  const { startSignal: _startSignal, ...rest } = options;
  return rest as Options;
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
export { ImportHoldError } from "./import-hold.js";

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

export type SteerSettledListener = (
  agentId: string,
  clientMessageId: string,
  outcome: "started" | "withdrawn",
) => void;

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

/** Off, empty or missing: a feature value that asks nothing of the account it moves to. */
function isInactiveFeatureValue(value: unknown): boolean {
  return value === false || value === undefined || value === null;
}

/** The target cannot run a value that is on; the cross-provider and recheck paths refuse it. */
function unsupportedFeatureError(id: string, value: unknown): ProfileSwitchError {
  const refused = typeof value === "boolean" || typeof value === "string" ? value : true;
  return new ProfileSwitchError(
    featureRefusalMessage({ id, label: id, value: refused, why: "strict" }),
    "incompatible-target",
  );
}

/**
 * The features an account offers for a configuration. Null when its provider can list them only
 * from a running session, as Codex does: that is unknown, never "offers none".
 */
async function listOfferedFeatures(
  client: AgentClient,
  target: AgentSessionConfig,
): Promise<AgentFeature[] | null> {
  return client.listFeatures ? client.listFeatures(target) : null;
}

/**
 * For a provider that lists features only from a session: judges the values the switch carried
 * against the session it started. One the session does not run is named on the marker and leaves
 * the stored settings; one that may not be dropped refuses the switch, and the thread stays on
 * its account.
 */
function settleCarriedFeatures(
  client: AgentClient,
  session: AgentSession,
  plan: ProfileSwitchPlan,
  carried: AgentProfileSwitchInput["carriedFeatures"],
): void {
  if (client.listFeatures || !carried) return;
  const outcome = carriedFeaturesNotKept({
    carried: plan.storedConfig.featureValues,
    sourceFeatures: carried.sourceFeatures,
    session: session.features ?? [],
    strict: carried.strict,
  });
  if (outcome.refusal)
    throw new ProfileSwitchError(featureRefusalMessage(outcome.refusal), "incompatible-target");
  if (outcome.notKept.length === 0) return;
  const { marker } = plan.record;
  marker.settingsNotKept = [...(marker.settingsNotKept ?? []), ...outcome.notKept];
  const dropped = new Set(outcome.notKept.map((setting) => setting.id));
  const kept = Object.entries(plan.storedConfig.featureValues ?? {}).filter(
    ([id]) => !dropped.has(id),
  );
  plan.storedConfig.featureValues = Object.fromEntries(kept);
}

/** The value a running feature returns to when cleared; undefined when it is already there. */
function restingFeatureValue(feature: AgentFeature | undefined): boolean | string | undefined {
  if (feature?.type === "toggle") return feature.value === true ? false : undefined;
  const standard = feature?.options.find((option) => option.isDefault === true)?.id;
  return standard !== undefined && feature?.value !== standard ? standard : undefined;
}

function knownFeatureValues(
  values: AgentSessionConfig["featureValues"],
): Record<string, boolean | string> {
  const known = Object.entries(values ?? {}).filter(
    (entry): entry is [string, boolean | string] =>
      typeof entry[1] === "boolean" || typeof entry[1] === "string",
  );
  return Object.fromEntries(known);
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
  restoreNodeBinding(config, record.config);
  config.importHold = record.config.importHold;
  config.importHoldLifted = record.config.importHoldLifted;
  config.deleteCheckOff = record.config.deleteCheckOff;
  return stripInternalPaseoMcpServer(config);
}

function restoreNodeBinding(
  config: AgentSessionConfig,
  stored: NonNullable<StoredAgentRecord["config"]>,
): void {
  if (stored.nodePolicy) config.nodePolicy = { ...stored.nodePolicy };
  // A thread without tools has nothing to run on a Node, so it never restores Node fields.
  if (stored.toolAccess === "none" || config.toolAccess === "none") return;
  if (stored.nodeSelectionAtCreate) config.nodeSelectionAtCreate = true;
  if (stored.attachedNodeIds !== undefined) {
    config.attachedNodeIds = [...stored.attachedNodeIds];
  }
  if (stored.attachedNodeFingerprints && Object.keys(stored.attachedNodeFingerprints).length > 0) {
    config.attachedNodeFingerprints = { ...stored.attachedNodeFingerprints };
  }
  if (stored.primaryNodeId) {
    config.primaryNodeId = stored.primaryNodeId;
  }
  if (stored.hostExcluded) {
    config.hostExcluded = true;
  }
}

/**
 * S-e: Narrows a child agent's attached nodes to the intersection of its parent's current
 * attached set so unloaded/stored descendants cannot regain detached nodes on resume.
 */
export function intersectChildNodeBindingWithParent(
  config: Pick<
    AgentSessionConfig,
    "attachedNodeIds" | "attachedNodeFingerprints" | "primaryNodeId"
  >,
  parentAllowedNodeIds: readonly string[],
): boolean {
  if (!config.attachedNodeIds || config.attachedNodeIds.length === 0) {
    return false;
  }
  const allowed = new Set(parentAllowedNodeIds);
  const narrowed = config.attachedNodeIds.filter((id) => allowed.has(id));
  if (narrowed.length === config.attachedNodeIds.length) {
    return false;
  }
  config.attachedNodeIds = narrowed;
  if (config.attachedNodeFingerprints) {
    const nextFps: Record<string, string> = {};
    for (const id of narrowed) {
      const fp = config.attachedNodeFingerprints[id];
      if (fp) nextFps[id] = fp;
    }
    if (Object.keys(nextFps).length > 0) {
      config.attachedNodeFingerprints = nextFps;
    } else {
      delete config.attachedNodeFingerprints;
    }
  }
  if (config.primaryNodeId && !allowed.has(config.primaryNodeId)) {
    delete config.primaryNodeId;
  }
  return true;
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

/** Local Claude Factory runner family. */
const CLAUDE_PROVIDER_FAMILY = "claude";

/** Provider families that disable every built-in, shell and MCP tool for `toolAccess: "none"`. */
const TOOL_LESS_PROVIDER_FAMILIES = new Set<AgentProvider>(["claude", "codex"]);

/** Refusal to create, launch or reconfigure an agent against its tool access setting. */
export class ToolAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolAccessError";
  }
}

/** A tool-less config keeps no MCP servers, tool preapprovals, skill snapshot or Nodes. */
function withoutToolGrants(config: AgentSessionConfig): AgentSessionConfig {
  const next: AgentSessionConfig = { ...config, toolAccess: "none" };
  delete next.mcpServers;
  delete next.toolPolicy;
  delete next.skillSnapshot;
  delete next.nodeSelectionAtCreate;
  delete next.attachedNodeIds;
  delete next.attachedNodeFingerprints;
  delete next.primaryNodeId;
  delete next.hostExcluded;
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
  | {
      type: "agent_state";
      agent: ManagedAgent;
      /**
       * A re-send after something other than the thread's lifecycle changed. Whoever waits for
       * the thread to finish must not read it as the end: a stored thread always reads as closed.
       */
      factsOnly?: boolean;
    }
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

/**
 * A thread changed workspace. `stored` is its record when it is not loaded, since no state
 * event describes it then; both workspaces' lists and counts are stale until refreshed.
 */
export interface AgentMovedEvent {
  agentId: string;
  fromWorkspaceId: string | undefined;
  toWorkspaceId: string;
  stored: StoredAgentRecord | null;
}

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
  /**
   * Asks each provider for up to this many sessions and keeps all of them, instead of
   * cutting the merged list at `limit`. A batch import lists every account in full.
   */
  limitPerProvider?: number;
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

/** A question the owner has not seen before: a new ask, never an edit of one. */
export type QuestionAskedCallback = (params: {
  agentId: string;
  threadTitle: string | null;
  question: import("@getpaseo/protocol/agent-questions").AgentQuestion;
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
  /**
   * The agent whose Nodes bounded this thread's at launch. Registration narrows the thread
   * against it again when it is not the thread's Node parent (a detached or lead launch).
   */
  launchCallerAgentId?: string;
}

export interface AgentConfigEditOptions {
  /** An authenticated owner made a single-setting edit from the client. */
  ownerManualEdit?: true;
}

export interface RestoreAgentFromRecordOptions {
  createdAt?: Date;
  updatedAt?: Date;
  lastUserMessageAt?: Date | null;
  labels?: Record<string, string>;
  workspaceId: string | undefined;
  owner?: AgentOwner;
  createdByAgentId?: string | null;
  env?: Record<string, string>;
  attention?: AttentionState;
  lastUsage?: AgentUsage;
}

export interface SavedTimelineRows {
  epoch: string;
  rows: AgentTimelineRow[];
}

interface CachedProviderCommandsEntry {
  commands: AgentSlashCommand[];
  cachedAt: number;
}

const PASSIVE_COMMAND_CACHE_TTL_MS = 5 * 60_000;

type PassiveCommandCacheConfig = Pick<
  AgentSessionConfig,
  | "provider"
  | "cwd"
  | "model"
  | "skillSnapshot"
  | "profileLaunch"
  | "toolAccess"
  | "factoryReviewHead"
  | "factoryCodexBoundary"
  | "featureValues"
>;

function isCacheableCommandConfig(config: PassiveCommandCacheConfig): boolean {
  if (config.skillSnapshot || config.profileLaunch?.skillSnapshot) return false;
  if (config.toolAccess === "none") return false;
  if (config.factoryReviewHead) return false;
  if (config.factoryCodexBoundary) return false;
  if (config.featureValues && Object.keys(config.featureValues).length > 0) return false;
  return true;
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

/** Waits before each retry of queueing a saved answer whose first queueing failed. */
const ANSWER_DELIVERY_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

export interface AgentManagerOptions {
  /**
   * Providers nothing may read or use beyond the registry's own switch: on an installation, a
   * provider's own sign-in nobody chose that is not ready. Governed quota reads refuse them.
   */
  isProviderOutOfUse?: (provider: AgentProvider) => boolean;
  /** Overrides PERMISSION_OWNER_ESCALATION_MS; for tests. */
  permissionOwnerEscalationMs?: number;
  questionEscalationTimeoutMs?: number;
  questionEscalationTotalCapMs?: number;
  /** Bounded backoff delays (ms) for transient question escalation failures; overridable in tests. */
  questionEscalationRetryDelaysMs?: readonly number[];
  questionEscalationFallbackRetryMs?: number;
  getSharedProviderConfig?: () => MutableDaemonConfig;
  installationSettingsReader?: InstallationSettingsReader;
  assertWorkspaceArchiveAllowed?: (workspaceId: string) => Promise<void>;
  /** Looks up a persisted workspace record to enforce active-workspace invariants. */
  workspaceLookup?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  /** Serializes workspace-level lifecycle transitions (archive, restore, create, unarchive). */
  workspaceLock?: WorkspaceLifecycleLock;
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
  /** Max closed passive-history threads kept in memory for instant reopen; overridable in tests. */
  maxClosedRetainedTimelineAgents?: number;
  /** Max total timeline rows retained across closed passive-history threads; overridable in tests. */
  maxClosedRetainedTimelineRows?: number;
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
  /** What the running release was built as; a Lab tells its threads to use the quick checks. */
  installationType?: InstallationType;
  agentStreamCoalesceWindowMs?: number;
  /** Waits (ms) before each retry of queueing a saved answer; overridable in tests. */
  answerDeliveryRetryDelaysMs?: readonly number[];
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
  proseQuestionExtractor?: ProseQuestionExtractor;
  logger: Logger;
}

export type ThreadQueue = Pick<
  MessageQueueService,
  "read" | "mutate" | "messageState" | "subscribe"
>;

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
  /** `unknown`: the record did not say whether the result was read. A turn or a reader ends that. */
  | { requiresAttention: false; unknown?: true }
  | {
      requiresAttention: true;
      attentionReason: "finished" | "error" | "permission";
      attentionTimestamp: Date;
      /** Somebody marked it unread, rather than a turn that ended. */
      markedUnread?: true;
    };

/** Session reads idle release makes itself; none can start or replace a provider process. */
const IDLE_CHECK_READS: ReadonlySet<PropertyKey> = new Set([
  "canStopRuntime",
  "isProviderSettling",
  "isDurablyHosted",
]);

/**
 * Calls that give a provider process work. Until one is made, or the session reports a turn of
 * its own, the process cannot have started background work, and providers answer their stop check
 * with no (Claude before its CLI reports init, Codex without a thread). The session host applies
 * the same rule in agent-session-port.ts.
 */
const WORK_STARTING_CALLS: ReadonlySet<string> = new Set([
  "run",
  "startTurn",
  "steerActiveTurn",
  "tryHandleOutOfBand",
]);

/** What an idle-release pass observed; the release is refused if the agent changed since. */
export interface IdleSessionObservation {
  updatedAt: number;
  session: unknown;
  /** Optional, local to a single release attempt. Never retain the session in diagnostics. */
  diagnostics?: { refusedBy?: string };
}

function refuseIdleRelease(expected: IdleSessionObservation | undefined, reason: string): false {
  if (expected?.diagnostics) expected.diagnostics.refusedBy = reason;
  return false;
}

export interface IdleSessionSnapshot extends IdleSessionObservation {
  id: string;
  rows: number;
  internal: boolean;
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
  return (
    error instanceof QuotaLatchError ||
    error instanceof QuotaReserveAdmissionError ||
    isAccountOrderHoldError(error) ||
    isSignedOutHoldError(error)
  );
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
    return { requiresAttention: false, ...(input?.unknown ? { unknown: true } : {}) };
  }
  return {
    requiresAttention: true,
    attentionReason: input.attentionReason,
    attentionTimestamp: new Date(input.attentionTimestamp),
    ...(input.markedUnread ? { markedUnread: true } : {}),
  };
}

interface StreamEventFlags {
  shouldDispatchEvent: boolean;
  shouldNotifyWaiters: boolean;
}

type ActiveTurnTerminalDisposition = "closed_current" | "stale" | "untracked";

interface HandleStreamEventOptions {
  failedStart?: PendingForegroundRun;
  fromHistory?: boolean;
}

interface RegistrationMetadata {
  title: string | null;
  authority: Pick<ManagedAgentBase, "workerGovernance" | "createdByAgentId">;
}

export class RewindStoppedError extends Error {
  constructor() {
    super("Rewind stopped");
  }
}

class RewindControl {
  published = false;
  stop?: Promise<AgentRunCancellationResult>;
  recovery?: Promise<void>;
  retire!: () => void;
  readonly retired = new Promise<void>((fulfill) => {
    this.retire = fulfill;
  });
}

interface ManagedAgentBase {
  rewind?: AgentSnapshotPayload["rewind"];
  rewindNotice?: AgentSnapshotPayload["rewindNotice"];
  journal?: import("@getpaseo/protocol/agent-journal").AgentJournalEntry[];
  questions?: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
  tasks?: import("./agent-sdk-types.js").AgentTaskItem[];
  /** Runtime data, never persisted. Advance updatedAt when changing live rows so late full
   * responses cannot replace a newer report. */
  backgroundWork?: import("./agent-sdk-types.js").AgentBackgroundWorkItem[];
  queueGoalHold?: import("../message-queue/goal-hold.js").QueueGoalHold;
  goalSubmissions?: import("./agent-storage.js").GoalSubmission[];
  /** Set by an answer in this session. The record keeps an earlier one. */
  ownerAnsweredPermissionAt?: string;
  profileSwitches?: import("./profile-switch/history.js").ProfileSwitchRecord[];
  goalState?: import("@getpaseo/protocol/agent-goals").AgentGoalState;
  blockedGoalReviewNeeded?: boolean;
  id: string;
  provider: AgentProvider;
  cwd: string;
  /** Trusted (dev, ino, canonicalPath) captured at session registration for Host transfer confinement. */
  workspaceRootIdentity?: WorkspaceRootIdentity;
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
  /**
   * Runtime only: when the provider last sent anything, set while the open turn has been silent
   * with nothing recorded that explains it. See `sweepQuietTurns`.
   */
  quietSince?: string;
  /** Runtime only: stops left since loading, so a late write about an earlier one can tell. */
  stopsLeft?: number;
  /** Runtime only: turns canceled since loading. See `noteStopNoticeTaken`. */
  turnsCanceled?: number;
  /** Runtime only: whether the active turn observed a live tool call. */
  activeTurnHadToolCall?: boolean;
  /** Runtime only: `stopsLeft` in the turn last asked to stop. See `settleStopsToldTo`. */
  turnAskedToStop?: number;
  /** Runtime only: the last time given by `nextStopFactTime`, in milliseconds. */
  lastStopFactAt?: number;
  /**
   * Runtime only: messages a running turn accepted and the model has not taken yet, by client
   * message ID, with what to call when it does. See `watchSteer`.
   */
  steersNotTaken?: Map<string, () => void>;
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
  /** Runtime only: the skill change generation this thread last took up. */
  skillGeneration?: number;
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
    idleItems?: number;
    maxItemsPerAgent: number;
    closedRetainedAgents?: number;
    closedRetainedItems?: number;
  };
}

type ActiveManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError;

type LiveManagedAgent = ActiveManagedAgent;

class ReplacementHold {
  readonly id = Symbol("replacement");
  run: PendingForegroundRun | null = null;
  private resolveReservation!: (run: PendingForegroundRun | null) => void;
  readonly reservation = new Promise<PendingForegroundRun | null>((fulfill) => {
    this.resolveReservation = fulfill;
  });

  bind(run: PendingForegroundRun): void {
    this.run = run;
    this.resolveReservation(run);
  }

  end(): void {
    this.resolveReservation(null);
  }
}

class StartCanceledError extends Error {
  constructor(agentId: string) {
    super(`Agent ${agentId} run was canceled before its turn started`);
  }
}

type AgentLabelPatch = Record<string, string | null>;

function moveResult(
  source: Pick<StoredAgentRecord, "id" | "workspaceId" | "cwd">,
  move: AgentMove,
): AgentMoveResult {
  return {
    agentId: source.id,
    from: { workspaceId: source.workspaceId, cwd: source.cwd },
    to: move.to,
  };
}

function movedEvent(moved: AgentMoveResult, stored: StoredAgentRecord | null): AgentMovedEvent {
  return {
    agentId: moved.agentId,
    fromWorkspaceId: moved.from.workspaceId,
    toWorkspaceId: moved.to.workspaceId,
    stored,
  };
}

function moveHistory(move: AgentMove): AgentLabelPatch {
  return {
    [MOVED_FROM_WORKSPACE_LABEL]: move.from ?? null,
    [MOVED_AT_LABEL]: move.at,
    [MOVED_BY_LABEL]: move.by,
  };
}

export interface AgentPlacement {
  workspaceId: string;
  cwd: string;
}

export interface AgentMove {
  /** The workspace the caller found the thread in. A thread no longer there is not moved. */
  from: string | undefined;
  to: AgentPlacement;
  /** The ISO instant recorded as the time of the move. */
  at: string;
  /** The thread that asked for the move, or null when the owner did. */
  by: string | null;
}

export interface AgentMoveResult {
  agentId: string;
  from: { workspaceId: string | undefined; cwd: string };
  to: AgentPlacement;
}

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

/** The finish watches a parent holds on the threads it created (finish-subscriptions). */
export interface ParentWatches {
  /** Ends the parent-owned watches on a detached child. True when one was removed. */
  remove(childAgentId: string): Promise<boolean>;
  /** Registers the parent-owned watch again for a thread put back under its creator. */
  restore(parentAgentId: string, childAgentId: string): Promise<void>;
}

export interface AgentAttachResult {
  record: StoredAgentRecord;
  live: boolean;
  /** False when the thread was already under this parent, so nothing was written. */
  attached: boolean;
}

interface WriteLabelsResult {
  record: StoredAgentRecord | null;
  live: boolean;
  /** The live agent already had the labels, so nothing was saved or broadcast. */
  skipped?: true;
}

/** One change to a thread's title, labels or Nodes, as saved. */
export interface AgentMetadataUpdate {
  title?: string;
  labels?: Record<string, string>;
  nodePolicy?: AgentSessionConfig["nodePolicy"];
  attachedNodeIds?: string[];
  attachedNodeFingerprints?: Record<string, string>;
  primaryNodeId?: string | null;
  hostExcluded?: boolean;
  repinnedNodeIds?: string[];
}

interface AgentMetadataPatch extends Omit<AgentMetadataUpdate, "labels" | "repinnedNodeIds"> {
  labels?: AgentLabelPatch;
}

function applyStoredNodeBindingPatch(
  existing: StoredAgentRecord["config"],
  patch: AgentMetadataPatch,
): NonNullable<StoredAgentRecord["config"]> {
  const next: NonNullable<StoredAgentRecord["config"]> = existing ? { ...existing } : {};
  if (patch.nodePolicy) next.nodePolicy = { ...patch.nodePolicy };
  if (patch.attachedNodeIds !== undefined) {
    next.attachedNodeIds = [...patch.attachedNodeIds];
    if (next.primaryNodeId && !next.attachedNodeIds.includes(next.primaryNodeId)) {
      delete next.primaryNodeId;
    }
  }
  if (patch.attachedNodeFingerprints !== undefined) {
    if (Object.keys(patch.attachedNodeFingerprints).length > 0) {
      next.attachedNodeFingerprints = { ...patch.attachedNodeFingerprints };
    } else {
      delete next.attachedNodeFingerprints;
    }
  }
  if (patch.primaryNodeId !== undefined) {
    if (patch.primaryNodeId) {
      next.primaryNodeId = patch.primaryNodeId;
    } else {
      delete next.primaryNodeId;
    }
  }
  if (patch.hostExcluded !== undefined) {
    if (patch.hostExcluded) {
      next.hostExcluded = true;
    } else {
      delete next.hostExcluded;
    }
  }
  return next;
}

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

/** True when applying the patch would leave the labels as they are. */
function isLabelPatchApplied(labels: Record<string, string>, patch: AgentLabelPatch): boolean {
  return Object.entries(patch).every(([key, value]) =>
    value === null ? !Object.hasOwn(labels, key) : labels[key] === value,
  );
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

const ATTACH_CHANGED_MESSAGE = "This thread changed while the request ran. Nothing was changed.";

function detachedAgentLabelPatch(labels: Record<string, string>): AgentLabelPatch {
  const patch: AgentLabelPatch = {
    [PARENT_AGENT_ID_LABEL]: null,
    [PARENT_SERVER_ID_LABEL]: null,
  };
  for (const label of Object.keys(labels)) {
    if (isOpenAgentTabLabel(label) || isFinishedHelperTabLabel(label)) {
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

interface OwnerCommandHandOff<Options> {
  prompt: AgentPromptInput;
  /** The caller's options without the delivery permit. */
  options: Options | undefined;
  /** The owner command records that went through as the daemon's own delivery. */
  delivered: ReadonlySet<string>;
  accepted(): void;
  /** The provider did not take the prompt, so the delivery may try again. */
  declined(): void;
}

/** Clear finished's archive answer: archived (or already archived), or why it was left alone. */
export type GuardedWorkerArchiveResult = { archivedAt: string } | { refused: ArchiveWorkerRefusal };
/**
 * A saved profile's update reaches a thread without a turn, from whoever applies the profile, so
 * it may not move a held thread off the asking mode its hold keeps. Refused before anything is
 * applied, so a preview shows it too.
 */
function assertProfileUpdateKeepsHold(
  config: Pick<AgentSessionConfig, "importHold">,
  evaluated: Awaited<ReturnType<typeof evaluateThreadProfileUpdate>>,
): void {
  const next = evaluated.nextEffortAndPermissions;
  // A profile that clears the mode would leave the thread on the provider's default, so it is
  // refused like any other mode the hold does not keep.
  if (next?.modeChanged) assertImportHoldMode(config, next.modeId ?? "");
}

/** The owner's own app's permission for one held turn, for the request that admitted it. */
interface OwnerAppPermit {
  agentId: string;
  turnUsed: boolean;
}

/**
 * Files are never rewound in a thread brought in from a folder, held or lifted, whatever provider
 * it runs on now. Checked before a Rewind cancels or queues anything.
 */
function assertRewindModeAllowed(config: AgentSessionConfig, mode: RewindMode): void {
  if (mode !== "conversation" && importedFromFolder(config)) {
    throw new ImportHoldError(
      "This thread was brought in from outside Vorteo, so its files are never rewound. Rewind the conversation only.",
    );
  }
}

/** The kind of caller a turn came from, for the log line of a refused held turn. Never text. */
function turnOriginOf(options: AgentRunOptions | undefined): string {
  if (options?.queuedMessage) return "queued_message";
  if (options?.automaticRecoveryPermit) return "automatic_recovery";
  if (options?.ownerCommandDelivery) return "owner_command_delivery";
  if (options?.intent === "goal") return "goal";
  if (options?.origin === "agent") return "agent";
  return "daemon";
}

/** One press of Stop, finished once it has cancelled what was running. Compared by identity. */
interface ManualStop {
  finished: boolean;
}

export interface StopNoticeToken {
  readonly starterAgentId: string;
  turnId?: string;
  outcome: "open" | "completed" | "canceled";
  completedAt: string | null;
  /** Set when a turn fails productively/ordinarily and retires from active tracking. */
  retiredAtSeq?: number;
}

interface StopOutcomeEvent {
  seq: number;
  kind: "completed" | "canceled";
  completedAt: string | null;
}

const MAX_TRACKED_STOP_TURNS = 64;

export class AgentManager {
  private creatorWatchProbe?: (creatorAgentId: string, childAgentId: string) => boolean;
  private parentWatches?: ParentWatches;
  private readonly permissionOwnerEscalationMs: number;
  private readonly escalationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly questionEscalationConfig: QuestionEscalationConfig;
  private readonly questionEscalationTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; expectedReviewerId: string }
  >();
  private readonly dispatchedSupervisorQuestions = new Map<
    string,
    { originatorAgentId: string; questionId: string; reviewerId: string }
  >();
  private questionEscalationNotifier?: QuestionEscalationNotifier;
  private readonly quietTurns = new QuietTurns();
  private quietTurnTimer: ReturnType<typeof setInterval> | null = null;
  /** Threads a guarded archive is taking: new asks on them are refused until it ends. */
  private readonly questionArchiveFences = new Map<string, number>();
  private readonly pendingWorkerCreations = new Map<string, number>();
  private readonly pendingReserveWrites = new Map<string, number>();
  private readonly failedReserveWrites = new Set<string>();
  // Deliberately not persisted: a saved ready state is not evidence of current capacity.
  private readonly reserveObservations = new Map<
    string,
    { observedAtMs: number; maxAgeMs: number }
  >();
  private readonly manualQuotaOverrideAgents = new Set<string>();
  // KNOWN-LIMITATION(paid-usage-owner-pick-in-memory): the owner's own pick of a thread's account
  // (accountChosenByOwner at launch) is kept in memory only, so after a daemon restart the
  // thread's later queued turns and wakes are judged as Vorteo's own pick ("When a plan runs out"
  // then decides whether it may go past its plan); accepted because the flag is a per-launch
  // request field that is never stored on the thread, and the failure is a wait, never a spend;
  // to close: store the pick on the thread's record, with an older-build-safe field.
  private readonly ownerPickedAccounts = new Map<string, string>();
  /** New threads the profile route placed, until their first turn ends (refused-launch.ts). */
  private readonly routedLaunches = new Map<string, RoutedLaunch>();
  private refusedLaunchRecovery?: RefusedLaunchRecovery;
  private accountQuotaGate: AccountQuotaGate | null = null;
  private signedOutAccounts: SignedOutAccounts | null = null;
  private accountOrderTurnPreparer?: (agentId: string) => Promise<"ready" | "hold" | "floor-wait">;
  private accountOrderClosedThreads?: AccountOrderClosedThreads;
  /** One load per stop or hold episode keeps closed-thread checks from loading every pass. */
  private readonly accountOrderLoadAttempts = new Set<string>();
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

  /** Turn outcomes report here, so a dead sign-in is held once and a working one is released. */
  setSignedOutAccounts(accounts: SignedOutAccounts): void {
    this.signedOutAccounts = accounts;
  }

  /** Whether this account's sign-in has died and its automatic work is held. */
  isAccountSignedOut(provider: string): boolean {
    return this.signedOutAccounts?.isSignedOut(provider) ?? false;
  }

  /** Whether a thread, loaded or stored, sits on a signed-out account. Unknown threads do not. */
  isAgentAccountSignedOut(agentId: string): boolean {
    const agent = this.agents.get(agentId) ?? this.registry?.getLoadedRecord(agentId);
    return agent ? this.isAccountSignedOut(agent.provider) : false;
  }

  /**
   * Refuses a message from another agent to a thread on a signed-out account. Agent message
   * delivery calls this at enqueue, so the sender learns from its receipt that nothing was sent.
   */
  assertAgentAccountSignedIn(agentId: string): void {
    const agent = this.agents.get(agentId) ?? this.registry?.getLoadedRecord(agentId);
    if (agent && this.isAccountSignedOut(agent.provider))
      throw new SignedOutHoldError(agent.provider);
  }

  /**
   * Refuses a turn the daemon or another agent starts on a signed-out account: reviews, restart
   * recovery, worker prompts and Factory runs all carry the agent origin. The owner's own sends
   * pass, since one completing is how the account proves it works again, and so do queued
   * messages, which the quota gate already holds until then unless the owner chose Send now.
   */
  private assertSignedInForAutomaticTurn(agent: ManagedAgent, options?: AgentRunOptions): void {
    if (options?.origin === "agent" && this.isAccountSignedOut(agent.provider))
      throw new SignedOutHoldError(agent.provider);
  }

  /** Writes a question the daemon owns on a thread, whether or not the thread is loaded. */
  async askDaemonQuestion(
    agentId: string,
    mutation: import("@getpaseo/protocol/agent-questions").QuestionMutation,
  ): Promise<void> {
    const questions = await this.requireRegistry().mutateQuestions(agentId, mutation);
    this.refreshLiveQuestions(agentId, questions);
  }

  /** Records a daemon note in a thread's journal, whether or not the thread is loaded. */
  async appendDaemonJournal(agentId: string, text: string): Promise<void> {
    await this.requireRegistry().appendJournal(agentId, { entryId: randomUUID(), text });
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.journal = await this.readJournal(agentId);
    this.emitState(agent, { persist: false });
  }

  private refreshLiveQuestions(
    agentId: string,
    questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[],
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.questions = questions;
    this.emitState(agent, { persist: false });
  }

  setAccountOrderTurnPreparer(
    prepare: (agentId: string) => Promise<"ready" | "hold" | "floor-wait">,
    closedThreads?: AccountOrderClosedThreads,
  ): void {
    this.accountOrderTurnPreparer = prepare;
    this.accountOrderClosedThreads = closedThreads;
  }

  /**
   * The owner's account order admits the turn about to start, moving the thread first when it
   * should. "hold" means the turn must not go out now: the account the order chose would bill per
   * use and no other account in the order can take it. "floor-wait" means the thread's account
   * is at the owner's floor with nowhere to move: a turn Vorteo starts by itself waits, and the
   * owner's own message goes out.
   */
  async prepareAccountOrderTurn(agentId: string): Promise<"ready" | "hold" | "floor-wait"> {
    return (await this.accountOrderTurnPreparer?.(agentId)) ?? "ready";
  }

  /**
   * Applies a switch an agent asked for once the thread's turn ends. A thread that switches itself
   * is always in a turn, so this is its only way to move. It uses the queue's scheduled switch: the
   * wait is on the queue card, the owner can cancel it, and a switch already waiting stays.
   */
  async queueProfileSwitch(
    agentId: string,
    target: { provider: string; profileId?: string },
    attempt: QueuedProfileSwitchAttempt,
  ): Promise<void> {
    const control = this.messageQueueControl;
    if (!control?.scheduleProfileSwitch)
      throw new ProfileSwitchError("This daemon cannot hold a switch for a busy thread.", "busy");
    await control.scheduleProfileSwitch(
      agentId,
      { ...target, askedByAgent: true },
      this.waitUntilSwitchable(agentId),
      (waitAgain) => this.applyQueuedProfileSwitch(agentId, attempt, waitAgain),
      (err) => this.logger.error({ err, agentId }, "A queued account switch could not finish"),
    );
  }

  /**
   * A refusal leaves the thread working where it was, with a journal line. Throwing would pause its
   * queue, and an unattended thread has nobody to resume it.
   */
  private async applyQueuedProfileSwitch(
    agentId: string,
    attempt: QueuedProfileSwitchAttempt,
    waitAgain: (settled: Promise<void>) => Promise<boolean>,
  ): Promise<void> {
    // Closing the thread ends the wait too. Switching would open it again on the new account.
    const isOpen = async () => {
      await this.waitForAgentClose(agentId);
      if (this.agents.has(agentId)) return true;
      await this.noteWaitingSwitch(
        agentId,
        "The account switch was dropped because this thread closed while it waited.",
      );
      return false;
    };
    if (!(await isOpen())) return;
    // A turn that ran out of usage continues after the switch. Its continuation is queued first,
    // under the stop's own key, as an account-order move does.
    const hold = this.agents.get(agentId)?.config.usageLimitHold;
    if (hold && !hold.releasedAt && !hold.optOut && !hold.gaveUp)
      await this.messageQueueControl?.queueUsageLimitContinuation?.(
        agentId,
        `${hold.stoppedAt}-${hold.attempts}`,
        USAGE_LIMIT_ORDER_CONTINUATION_TEXT,
      );
    let result = await attempt();
    // Work the provider starts by itself, such as a finished background task, can begin a turn
    // first, and settings can change while the switch prepares. Nobody is here to try again.
    const passing = (code: typeof result.refusalCode) =>
      code === "busy" || code === "source-changed";
    for (let tries = 1; tries < 5 && passing(result.refusalCode); tries += 1) {
      // The owner cancelled it, or the daemon is closing.
      if (!(await waitAgain(this.waitUntilSwitchable(agentId))) || !(await isOpen())) return;
      result = await attempt();
    }
    if (result.outcome === "switched") return;
    await this.noteWaitingSwitch(
      agentId,
      `The account switch waiting for this thread's turn to end was refused. ${result.error ?? ""}`.trim(),
    );
  }

  /** Tells a thread what became of the switch it was told is waiting. A lost note stops nothing. */
  async noteWaitingSwitch(agentId: string, text: string): Promise<void> {
    try {
      await this.appendDaemonJournal(agentId, text);
    } catch (err) {
      this.logger.warn({ err, agentId }, "Could not note a waiting account switch in the journal");
    }
  }

  private waitUntilSwitchable(agentId: string): Promise<void> {
    if (!this.isBusyForProfileSwitch(agentId)) return Promise.resolve();
    return new Promise((done) => {
      const check = () => {
        if (this.isBusyForProfileSwitch(agentId)) return;
        unsubscribe();
        done();
      };
      const unsubscribe = this.subscribe(check, { agentId, replayState: false });
      // The queue waits on this, so do not depend on a state event following the turn's end.
      void this.runs.getRun(agentId)?.settledPromise.then(check);
    });
  }

  private isBusyForProfileSwitch(agentId: string): boolean {
    return (
      this.hasInFlightRun(agentId) || (this.agents.get(agentId)?.pendingPermissions.size ?? 0) > 0
    );
  }

  private accountOrderReservationCheck?: (
    agent: ManagedAgent,
    starter?: AccountOrderTurnStarter,
  ) => AccountOrderHold | null;

  private accountOrderStoredReservationCheck?: (
    record: StoredAgentRecord,
  ) => AccountOrderHold | null;

  /**
   * The one check that authorizes a turn on an account the owner's order chose. It runs inside
   * every reservation, whoever starts the turn; asynchronous admission only moves or holds early.
   * The optional stored-record check lets callers such as schedules hold unloaded threads too.
   */
  setAccountOrderReservationCheck(
    check: (agent: ManagedAgent, starter?: AccountOrderTurnStarter) => AccountOrderHold | null,
    checkStored?: (record: StoredAgentRecord) => AccountOrderHold | null,
  ): void {
    this.accountOrderReservationCheck = check;
    this.accountOrderStoredReservationCheck = checkStored;
  }

  /** Whether the account order would hold a new turn on this thread now (loaded or stored). */
  accountOrderWouldHold(agentId: string, record?: StoredAgentRecord | null): boolean {
    const agent = this.agents.get(agentId);
    const stored = agent ? null : (record ?? this.registry?.getLoadedRecord(agentId));
    const hold = agent
      ? this.accountOrderReservationCheck?.(agent)
      : stored && this.accountOrderStoredReservationCheck?.(stored);
    if (hold?.cause === "floor") this.moveOnFromFloor(agentId);
    return Boolean(hold);
  }

  /**
   * A turn Vorteo started was held at a connection's floor. The order moves the thread on when
   * another account can take it, so the caller's next try finds it there; with nowhere to go,
   * the thread's line says why it waits. A closed thread is loaded for this only when its saved
   * record shows a real move, and at most once an hour.
   */
  private moveOnFromFloor(agentId: string): void {
    const hour = new Date(this.now()).toISOString().slice(0, 13);
    void this.loadForAccountOrder(agentId, `floor-${hour}`)
      .then((loaded) => (loaded ? this.prepareAccountOrderTurn(agentId) : undefined))
      .catch((error: unknown) => {
        this.logger.warn(
          { agentId, errorName: error instanceof Error ? error.name : "unknown" },
          "Could not move a thread on from its account's floor",
        );
      });
  }

  /** Whether a manual Stop of this thread still holds. */
  isManuallyStopped(record: StoredAgentRecord): boolean {
    return Boolean(this.manualStopMarks.get(record.id) ?? record.manuallyStoppedAt);
  }

  /**
   * An automatic start the account order or a dead sign-in holds takes its caller's existing
   * "not now" exit and comes back on that caller's next pass.
   */
  private streamUnlessHeld(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> | null {
    try {
      return this.streamAgent(agentId, prompt, options);
    } catch (error) {
      if (isAccountHoldError(error)) return null;
      throw error;
    }
  }

  private assertAccountOrderAdmits(
    agent: ManagedAgent,
    options?: AgentRunOptions,
    only?: "floor",
  ): void {
    if (options?.accountOrderOverride) return;
    // The owner's own words are never held at a floor. A queued turn was judged by the order's
    // admission a moment ago. Every other start meets the floor here, whoever makes it.
    const queued = options?.queuedMessage && !options.queuedMessage.sendNow;
    const owner = options?.ownerTurn || options?.ownerCommandDelivery;
    // A new thread's first turn runs on the account its launch chose: a launch that followed a
    // profile's order was kept off a connection at its floor there, and an account named for
    // the thread is its creator's pick.
    const first = agent.lastUserMessageAt === null;
    let starter: AccountOrderTurnStarter = queued ? "judged" : "automatic";
    if (owner || first) starter = "owner";
    const hold = this.accountOrderReservationCheck?.(agent, starter);
    if (!hold || (only && hold.cause !== only)) return;
    if (hold.cause === "floor") this.moveOnFromFloor(agent.id);
    throw new AccountOrderHoldError(hold.account, hold.cause);
  }

  /** Holds a thread's queue until the account order would let its next turn go out. */
  holdForAccountOrder(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    this.accountQuotaGate?.registerWaitingAgent(
      agentId,
      agent.provider,
      agent.runtimeInfo?.model ?? agent.config.model,
      undefined,
      { accountOrder: true },
    );
  }

  /** Whether the owner's account order would let this thread's next turn go out now. */
  async accountOrderAdmits(agentId: string): Promise<boolean> {
    const record = await this.registry?.get(agentId);
    const closed = this.accountOrderClosedThreads;
    if (!record || !closed?.admits) return true;
    return closed.admits(record);
  }

  /** Whether the owner's account order would move this thread now, from its saved record. */
  async hasAccountOrderMove(
    agentId: string,
    deferWait?: (note: () => Promise<void>) => void,
  ): Promise<boolean> {
    const closed = this.accountOrderClosedThreads;
    const record = await this.registry?.get(agentId);
    return Boolean(closed && record && (await closed.hasCandidate(record, deferWait)));
  }

  /**
   * Loads a closed thread only when its saved record shows a real account-order move now, and at
   * most once per attempt key (a stop). Returns true when the thread is live.
   */
  async loadForAccountOrder(agentId: string, attemptKey: string): Promise<boolean> {
    if (this.agents.has(agentId)) return true;
    const closed = this.accountOrderClosedThreads;
    const key = `${agentId}:${attemptKey}`;
    if (!closed || this.accountOrderLoadAttempts.has(key)) return false;
    if (!(await this.hasAccountOrderMove(agentId))) return false;
    if (this.accountOrderLoadAttempts.size >= 1_000) this.accountOrderLoadAttempts.clear();
    this.accountOrderLoadAttempts.add(key);
    await closed.load(agentId);
    return this.agents.has(agentId);
  }

  resolveProviderType(provider: AgentProvider): string {
    return this.resolveProviderFamily(provider) ?? provider;
  }

  /**
   * The enabled accounts of one provider family, each with its own home for native sessions as
   * an account switch names it. Nothing is opened, resumed or changed.
   */
  async listProviderHomes(
    family: string,
  ): Promise<Array<{ provider: AgentProvider; home: string }>> {
    const homes: Array<{ provider: AgentProvider; home: string }> = [];
    for (const provider of this.getConfiguredProviderIds()) {
      if (this.providerEnabled.get(provider) === false) continue;
      if (this.resolveProviderType(provider) !== family) continue;
      const client = this.clients.get(provider);
      if (!client?.locateNativeSession) continue;
      const location = await client
        .locateNativeSession({ provider, sessionId: "home", nativeHandle: "home" })
        .catch(() => null);
      if (location?.home) homes.push({ provider, home: location.home });
    }
    return homes;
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

  /**
   * Ends the stops from before a reset. A credit that names its limits ends only the stops whose
   * limits the account now shows with room; the first accepted usage check ends the others
   * (`recoverFromEarlyResets`). Any other reset ends them all.
   */
  async recoverQuotaAfterReset(
    providerId: string,
    resetAt: string,
    clears: ResetClears | null = null,
  ): Promise<{ waiting: number; continuing: number }> {
    const partial = clears?.scope === "windows";
    const usage = partial ? await this.accountQuotaGate?.cachedUsage() : null;
    const reading = usage?.providers.find((entry) => entry.providerId === providerId);
    const providerType = this.resolveProviderType(providerId);
    const ended = (hold: UsageLimitHold) =>
      !partial ||
      (reading !== undefined && stopEndedEarly(reading, providerType, hold, Date.parse(resetAt)));
    // Queues that waited on the account's usage continue by themselves once it has room.
    const continuing = new Set(this.accountQuotaGate?.waitingAgentIds(providerId) ?? []);
    const waiting = new Set([
      ...continuing,
      ...(await this.clearQuotaPausesBefore(providerId, resetAt)),
    ]);
    const autoResumes = this.autoResumeEnabledLookup?.(providerId) ?? true;
    for (const record of await this.requireRegistry().list()) {
      if (record.provider !== providerId || record.archivedAt) continue;
      await this.updateUsageLimitHold(record.id, (hold) => {
        if (!hold || hold.releasedAt || hold.stoppedAt > resetAt) return undefined;
        waiting.add(record.id);
        if (!ended(hold)) return undefined;
        if (autoResumes && !hold.optOut && !hold.gaveUp) continuing.add(record.id);
        return { ...hold, resetsAt: resetAt };
      });
    }
    if (!partial) this.accountQuotaGate?.clearLiveStop(providerId);
    else if (reading) this.accountQuotaGate?.clearStopsEndedEarly(reading);
    void this.accountQuotaGate?.recheckWaitingAgents(providerId);
    return { waiting: waiting.size, continuing: continuing.size };
  }

  /**
   * An account can get its allowance back before the reset its refused turn announced, when the
   * owner resets it with the provider. Vorteo hears of it only from the next usage reading. Such
   * a reading ends the stops it contradicts, so waiting threads continue and other threads may
   * move to the account again.
   */
  async recoverFromEarlyResets(readings: readonly ProviderUsage[]): Promise<void> {
    const byProvider = new Map(readings.map((reading) => [reading.providerId, reading]));
    const recovered = new Set<string>();
    for (const record of await this.requireRegistry().list()) {
      const reading = byProvider.get(record.provider);
      if (!reading?.fetchedAt || record.archivedAt) continue;
      const resetAt = reading.fetchedAt;
      const providerType = this.resolveProviderType(record.provider);
      const knownResetAt = this.accountQuotaGate?.knownResetAt(record.provider) ?? null;
      const endedEarly = (hold: UsageLimitHold | undefined): hold is UsageLimitHold =>
        hold !== undefined &&
        !hold.releasedAt &&
        // One early try per hold: a reading that stays wrong while the account keeps refusing
        // must not use up the thread's attempts before its announced reset. A known reset since
        // the stop is new evidence, and allows one more.
        (hold.attempts === 0 || resetSinceStop(hold, knownResetAt)) &&
        (hold.resetsAt === undefined || hold.resetsAt > resetAt) &&
        stopEndedEarly(reading, providerType, hold, knownResetAt);
      const live = this.agents.get(record.id);
      if (!endedEarly(live ? live.config.usageLimitHold : record.config?.usageLimitHold)) continue;
      await this.updateUsageLimitHold(record.id, (hold) =>
        endedEarly(hold) ? { ...hold, resetsAt: resetAt } : undefined,
      );
      recovered.add(record.provider);
    }
    for (const reading of readings) {
      const cleared = this.accountQuotaGate?.clearStopsEndedEarly(reading) === true;
      if (!cleared && !recovered.has(reading.providerId)) continue;
      this.logger.info({ provider: reading.providerId }, "Account usage was reset early");
      await this.accountQuotaGate?.recheckWaitingAgents(reading.providerId);
    }
  }

  private async clearQuotaPausesBefore(providerId: string, resetAt: string): Promise<string[]> {
    const cleared: string[] = [];
    for (const record of await this.requireRegistry().list()) {
      if (
        record.provider !== providerId ||
        record.archivedAt ||
        !record.config?.quotaPausedAt ||
        record.config.quotaPausedAt > resetAt
      )
        continue;
      await this.clearQuotaPause(record.id, resetAt);
      cleared.push(record.id);
    }
    return cleared;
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

  private usageLimitModel(
    agent: Pick<ManagedAgent | StoredAgentRecord, "provider" | "config" | "runtimeInfo">,
  ): string | undefined {
    return quotaModelForThread(agent, this.resolveProviderType(agent.provider));
  }

  /** Records a provider-reported usage stop so the thread can continue after the reset. */
  private holdForUsageLimit(
    agent: ManagedAgent,
    report:
      | Partial<Pick<UsageLimitHold, "stoppedAt" | "resetsAt" | "window" | "claudeModelFamily">>
      | undefined,
  ): void {
    const previous = agent.config.usageLimitHold;
    agent.config.usageLimitHold = {
      stoppedAt: report?.stoppedAt ?? new Date(this.now()).toISOString(),
      ...(report?.resetsAt ? { resetsAt: report.resetsAt } : {}),
      ...(report?.window ? { window: report.window } : {}),
      ...(report?.claudeModelFamily ? { claudeModelFamily: report.claudeModelFamily } : {}),
      // A stop right after an automatic continuation counts against the retry limit.
      attempts: previous?.releasedAt ? previous.attempts : 0,
      ...(previous?.optOut ? { optOut: true } : {}),
    };
    this.emitState(agent);
    void this.safeHandleSupervisorUnavailable(
      agent.id,
      "Supervisor hit a usage limit; auto-promoted.",
    );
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
      if (next && !next.releasedAt) {
        void this.safeHandleSupervisorUnavailable(
          agentId,
          "Supervisor hit a usage limit; auto-promoted.",
        );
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
    if (!updatedHold) return null;
    // Resume now overrides admission for this thread without clearing another thread's stop.
    if (options.manual && this.resolveProviderType(record.provider) === "claude") {
      this.manualQuotaOverrideAgents.add(agentId);
    }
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

  /** A closed thread with a saved stop loads once for that stop, and only for a real move. */
  private async loadStoppedThreadForAccountOrder(agentId: string): Promise<boolean> {
    if (this.agents.has(agentId)) return true;
    const stored = (await this.registry?.get(agentId))?.config?.usageLimitHold;
    return stored ? this.loadForAccountOrder(agentId, `stop:${stored.stoppedAt}`) : false;
  }

  /**
   * Moves a thread held at a usage limit along the owner's account order, with its one
   * continuation. The continuation is queued first, under the stop's own key, so a move never
   * leaves the thread without it: if the switch is then refused or the daemon stops, the hold
   * stays, and the reset path's queue call with the same key finds it and adds nothing. A paused
   * queue means no move.
   */
  async continueUsageLimitOnNextAccount(agentId: string, text: string): Promise<boolean> {
    if (!(await this.loadStoppedThreadForAccountOrder(agentId))) return false;
    const agent = this.agents.get(agentId);
    const hold = agent?.config.usageLimitHold;
    const queue = this.messageQueueControl?.queueUsageLimitContinuation;
    if (!agent || !hold || hold.releasedAt || hold.optOut || hold.gaveUp) return false;
    if (!this.accountOrderTurnPreparer || !queue || this.hasInFlightRun(agentId)) return false;
    // A new thread refused before any work follows its profile's route when the order has no move.
    let noteWait: (() => Promise<void>) | undefined;
    const orderMove = await this.hasAccountOrderMove(agentId, (note) => {
      noteWait = note;
    });
    const profileMove = orderMove ? null : await this.usageLimitProfileMove(agentId);
    if (!orderMove && !profileMove) {
      await noteWait?.();
      return false;
    }
    const queued = await queue.call(
      this.messageQueueControl,
      agentId,
      `${hold.stoppedAt}-${hold.attempts}`,
      text,
    );
    if (queued === "paused") return false;
    // A different model may run on the very same account.
    if (profileMove) return profileMove();
    const from = agent.provider;
    await this.prepareAccountOrderTurn(agentId);
    const moved = this.agents.get(agentId);
    return Boolean(moved && moved.provider !== from);
  }

  private async prepareUsageLimitRelease(
    agentId: string,
    record: StoredAgentRecord,
    manual: boolean,
  ): Promise<void> {
    if (record.config?.quotaPausedAt || this.agents.get(agentId)?.config.quotaPausedAt) {
      await this.releaseQuotaTeam(agentId);
    }
    if (manual && this.resolveProviderType(record.provider) !== "claude") {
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
      void this.safeHandleSupervisorUnavailable(agentId, "Supervisor hit an error; auto-promoted.");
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
        model: this.usageLimitModel(live ?? record),
        hold,
      });
    }
    for (const live of this.agents.values()) {
      if (live.provider !== provider || seen.has(live.id)) continue;
      const hold = live.config.usageLimitHold;
      if (!hold || hold.releasedAt) continue;
      result.push({ model: this.usageLimitModel(live), hold });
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
    const until = await this.usageLimitedUntil(provider, model);
    return until ? { allowed: false, source: "usage_hold", resetsAt: until } : { allowed: true };
  }

  /** The owner picked this account for the thread himself, at launch (accountChosenByOwner). */
  markAccountChosenByOwner(agentId: string, provider: string): void {
    this.ownerPickedAccounts.set(agentId, provider);
  }

  setRefusedLaunchRecovery(recovery: RefusedLaunchRecovery): void {
    this.refusedLaunchRecovery = recovery;
  }

  /** The profile route placed this new thread; the owner pressed no account for it. */
  markProfileRoutedLaunch(agentId: string, launch: { profileId: string; provider: string }): void {
    this.routedLaunches.set(agentId, { ...launch, refused: false });
  }

  /** A routed launch lasts until its first turn ends; only a refusal before any work keeps it. */
  private settleRoutedLaunch(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    terminalDisposition: ActiveTurnTerminalDisposition,
    options?: HandleStreamEventOptions,
  ): void {
    if (terminalDisposition === "stale" || options?.fromHistory) return;
    const agentId = agent.id;
    const launch = this.routedLaunches.get(agentId);
    if (!launch) return;
    const next = routedLaunchAfterEvent(launch, event);
    if (next) this.routedLaunches.set(agentId, next);
    else this.routedLaunches.delete(agentId);
  }

  /** The move for a new thread its account refused before any work, when its route has one. */
  private async usageLimitProfileMove(agentId: string): Promise<(() => Promise<boolean>) | null> {
    const recovery = this.refusedLaunchRecovery;
    if (!recovery) return null;
    const launch = this.routedLaunches.get(agentId);
    if (launch?.refused) {
      const sameModel = await recovery.plan(agentId, launch);
      if (sameModel) return () => recovery.move(agentId, launch, sameModel);
    }
    const target = await recovery.planNextModel(agentId);
    return target ? () => recovery.moveNextModel(agentId, target) : null;
  }

  /** True while the thread still runs on the account the owner picked for it. */
  private ownerPickedAccount(agentId: string, provider: string): boolean {
    return this.ownerPickedAccounts.get(agentId) === provider;
  }

  /** The quota gate for one thread's own next turn, counting the owner's own pick of it. */
  private async isThreadQuotaAllowed(
    agentId: string,
    provider: string,
    model: string | null | undefined,
  ): Promise<AccountQuotaCheck> {
    if (!this.accountQuotaGate) return this.isAccountQuotaAllowed(provider, model);
    return this.accountQuotaGate.check(provider, model, {
      ownerPicked: this.ownerPickedAccount(agentId, provider),
    });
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
        { ownerPicked: this.ownerPickedAccount(agentId, meta.provider) },
      );
      return false;
    }

    const verdict = await this.isThreadQuotaAllowed(agentId, meta.provider, meta.model);
    if (!verdict.allowed) {
      this.accountQuotaGate?.registerWaitingAgent(
        agentId,
        meta.provider,
        meta.model,
        verdict.resetsAt,
        { ownerPicked: this.ownerPickedAccount(agentId, meta.provider) },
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
    const thread = live ?? stored;
    if (!thread) return null;
    return {
      provider: thread.provider,
      model: this.usageLimitModel(thread),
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
   * The latest reset that applies to this launch. An unknown model checks every allowance.
   * A stop without a reset time counts for an hour.
   */
  async usageLimitedUntil(provider: AgentProvider, model?: string | null): Promise<string | null> {
    const limits = (await this.usageLimitsByProvider(provider)).get(provider);
    return launchLimitedUntil(limits, this.resolveProviderType(provider), model);
  }

  /** Read the registry once when a placement decision compares multiple accounts. */
  async usageLimitsByProvider(
    onlyProvider?: AgentProvider,
  ): Promise<ReadonlyMap<string, LaunchUsageLimits>> {
    const now = this.now();
    const holds: Array<{ provider: AgentProvider; hold: UsageLimitHold }> = [];
    const collect = (provider: AgentProvider, hold?: UsageLimitHold) => {
      if (hold && !hold.releasedAt) holds.push({ provider, hold });
    };
    const records = (await this.registry?.list()) ?? [];
    const seen = new Set<string>();
    for (const record of records) {
      if ((onlyProvider !== undefined && record.provider !== onlyProvider) || record.archivedAt)
        continue;
      seen.add(record.id);
      const live = this.agents.get(record.id);
      collect(record.provider, live ? live.config.usageLimitHold : record.config?.usageLimitHold);
    }
    for (const live of this.agents.values()) {
      if ((onlyProvider !== undefined && live.provider !== onlyProvider) || seen.has(live.id))
        continue;
      collect(live.provider, live.config.usageLimitHold);
    }
    // Only a Claude hold saved without a model family needs a usage reading to scope it.
    const isClaude = (provider: AgentProvider) => this.resolveProviderType(provider) === "claude";
    const unscoped = holds.some(
      ({ provider, hold }) => !hold.claudeModelFamily && isClaude(provider),
    );
    const usage = unscoped ? ((await this.accountQuotaGate?.cachedUsage()) ?? null) : null;
    const limits = new Map<string, LaunchUsageLimits>();
    for (const { provider, hold } of holds) {
      const family = isClaude(provider) ? claudeHoldFamily(hold, usage, provider) : null;
      recordProviderHoldEnd(limits, provider, this.resolveProviderType(provider), hold, {
        now,
        family,
      });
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
    model?: string | null,
  ): Promise<void> {
    if (!hasManagedWorkers(parent?.config?.profileLaunch) || !this.registry) return;
    const limitedUntil = await this.usageLimitedUntil(provider, model);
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
    // The live agents, not listAgents() copies: a pause message set only on a saved copy is erased
    // from storage and every window by the live agent's next save.
    const loadedTeam = [...this.agents.values()].filter(
      (agent) => !agent.internal && isTeammate(agent.labels, agent.id, agent.provider),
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
    const pausedIds = new Set<string>([
      failed.id,
      ...team.map((agent) => agent.id),
      ...storedTeam.map((record) => record.id),
    ]);
    for (const pausedId of pausedIds) {
      void this.safeHandleSupervisorUnavailable(
        pausedId,
        "Supervisor paused for quota; auto-promoted.",
      );
    }
    for (const agent of team) {
      if (this.registry)
        await this.saveSnapshot(this.registry, agent, { internal: agent.internal });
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
  private readonly idleRuntimeProbe = new IdleRuntimeProbe();
  private idleRuntimeProbeTimeoutMs = IDLE_RUNTIME_PROBE_TIMEOUT_MS;
  private readonly idleKeepReasons = new WeakMap<AgentSession, Set<IdleKeepReason>>();
  /**
   * Uses of each local provider session: every call on it (see registerLocalSession), every close
   * attempt and every archive. Started counts them, pending those not yet settled. A stop answer
   * belongs to the process that gave it, so an idle release refuses if either moved.
   */
  private readonly runtimeUses = new WeakMap<AgentSession, { started: number; pending: number }>();
  /**
   * Local sessions whose provider process was given a turn or an out-of-band command on this
   * load, or reported a turn of its own. Only these are asked whether they may stop.
   */
  private readonly workedSessions = new WeakSet<AgentSession>();
  /** The provider's own session behind each counting view registerLocalSession made. */
  private readonly rawSessions = new WeakMap<AgentSession, AgentSession>();
  private readonly agentsAwaitingInitialSnapshotPersist = new Set<string>();
  private readonly sessionEventTails = new Map<string, Promise<void>>();
  private readonly steerEventBarriers = new Map<string, SteerEventBarrier>();
  private readonly foregroundMutationTails = new Map<string, Promise<void>>();
  private readonly replacementHolds = new WeakMap<ActiveManagedAgent, ReplacementHold>();
  private readonly runs = new AgentRunState((id, run) => this.onRunCleared(id, run));
  private readonly subscribers = new Set<SubscriptionRecord>();
  private readonly idFactory: () => string;
  private readonly registry?: AgentStorage;
  private readonly answerDeliveryRetryDelaysMs?: readonly number[];
  private readonly durableTimelineStore?: AgentTimelineStore;
  private readonly savedTimelineReads = new ConcurrencyLimit(SAVED_TIMELINE_CONCURRENT_READS);
  private readonly previousStatuses = new Map<string, AgentLifecycleStatus>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly agentRegistrationTasks = new Set<Promise<void>>();
  private readonly inFlightAgentCloses = new Map<string, Promise<void>>();
  /** Agents whose idle session is being released; no run may start until the close settles. */
  private readonly automaticCloses = new Map<string, "release" | "archive">();
  /** Agents whose closed state is being emitted by an automatic release, not an explicit close. */
  private readonly releasingRuntimes = new Set<string>();
  /**
   * Closed agents whose retained in-memory timeline held their full history at close. Saved reads
   * serve it, so a closed thread keeps the epoch its clients already follow and the one it resumes
   * with in this process, instead of a transcript-hash epoch that resets every client.
   */
  private readonly completeRetainedTimelines = new Set<string>();
  /**
   * Oldest-to-newest order of genuinely closed passive-history native threads eligible for
   * memory eviction once total retained closed agents or rows exceed configured bounds.
   */
  private readonly closedRetainedNativeOrder = new Set<string>();
  /** Refcounted pins protecting a thread's retained timeline across reload, switch, or resume awaits. */
  private readonly pinnedRetainedTimelines = new Map<string, number>();
  private readonly maxClosedRetainedTimelineAgents: number;
  private readonly maxClosedRetainedTimelineRows: number;
  private readonly cachedProviderCommands = new Map<string, CachedProviderCommandsEntry>();
  private readonly reloadedSessionCloses = new WeakMap<AgentSession, Promise<void>>();
  private readonly lateCloseReleases = new WeakSet<AgentSession>();
  private readonly runtimeCleanupIdentities = new WeakMap<AgentSession, object>();
  private readonly collectingRuntimes = new Set<string>();
  private readonly lifecycleMutationTails = new Map<string, Promise<void>>();
  /** Live agents whose save failed after their state changed, until their state is broadcast. */
  private readonly stateNotBroadcast = new Set<string>();
  /** The updatedAt of each live agent's last broadcast state. */
  private readonly broadcastUpdatedAt = new Map<string, Date>();
  private readonly rewindNotices = new Map<
    string,
    NonNullable<AgentSnapshotPayload["rewindNotice"]>
  >();
  private readonly rewindControls = new WeakMap<PendingForegroundRun, RewindControl>();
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
  private readonly installationType: InstallationType | undefined;
  private onAgentAttention?: AgentAttentionCallback;
  private onQuestionAsked?: QuestionAskedCallback;
  private onQuestionChanged?: (agentId: string, questionId: string) => void;
  private ownerCommandRecords: OwnerCommandRecords | null = null;
  private onAgentArchived?: AgentArchivedCallback;
  private onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  private readonly steerSettledListeners = new Set<SteerSettledListener>();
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
            | "onMessageAccepted"
            | "onMessageQuotaRequeued"
            | "reviewQueue"
            | "pickup"
            | "onAnswerRemoved"
            | "removedAnswer"
            | "clearRemovedAnswer"
            | "captureRestartContinuation"
            | "releaseRestartContinuation"
            | "wakeRestartContinuation"
            | "restartContinuationHeld"
            | "restartContinuationReleased"
            | "abandonRestartContinuation"
            | "queueStoppedRestartContinuation"
            | "queueHostedSessionContinuation"
            | "queueUsageLimitContinuation"
            | "scheduleProfileSwitch"
            | "read"
            | "hasPendingItems"
            | "steerSettled"
            | "joinWaitingAnswer"
            | "mutate"
            | "messageState"
            | "subscribe"
          >
        >)
    | null = null;
  private messageQueueAcceptedSubscription: (() => void) | null = null;
  private messageQueueQuotaRequeuedSubscription: (() => void) | null = null;
  private messageQueueRemovedSubscription: (() => void) | null = null;
  private readonly manualStopListeners = new Set<(agentId: string) => void>();
  /** Per-starter serialization lane for stop-fact writes and clearing sweeps. */
  private readonly stopFactLanes = new Map<string, Promise<void>>();
  private readonly openStopNoticeTokens = new Map<string, Set<StopNoticeToken>>();
  private readonly turnStopNoticeTokens = new Map<string, Map<string, StopNoticeToken>>();
  private readonly canceledStopNoticeTurns = new Map<string, Set<string>>();
  private readonly childSeenTurnIds = new Map<string, string>();
  private readonly stopOutcomeSeqs = new Map<string, number>();
  private readonly stopOutcomeEvictedSeqs = new Map<string, number>();
  private readonly stopOutcomeLogs = new Map<string, StopOutcomeEvent[]>();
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
  /**
   * The stored Stop mark as last requested, because saving it takes a moment. Each Stop has its own
   * object, so whatever ends one can tell that a newer Stop arrived meanwhile.
   */
  private readonly manualStopMarks = new Map<string, ManualStop | false>();
  /** Interruptions under way by thread, whoever asked: Stop, Send now, a quota or a restart. */
  private readonly interrupting = new Map<string, number>();
  private readonly releasedRestartContinuations = new Set<string>();
  private readonly ownedRestartContinuations = new Set<string>();
  private readonly restartContinuationCaptures = new Map<
    string,
    { saved: Promise<void>; stop: AbortController }
  >();
  private readonly capturedRestartContinuations = new Set<string>();
  private readonly restartContinuationReleases = new Map<string, Promise<boolean>>();
  private restartDrainId: string | null = null;
  /**
   * When turns under a hold will be stopped, as the coordinator announced with that hold, and
   * when each running turn was told. `told` is keyed by agent and turn.
   */
  private restartDrainStop: { requestId: string; at: number; told: Map<string, number> } | null =
    null;
  /** The hold that has begun: captured and acknowledged, not merely fenced for a capture. */
  private restartDrainBegun: string | null = null;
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
  /**
   * Agents whose provider accepted the hold's notice, by the request that sent it. A provider
   * may deliver a steer as a new turn of its own once the turn it was sent to ends. That turn
   * already carries the notice, so it counts as told: telling it again would start another
   * turn, and the hold would wait on its own notices until the stop time.
   */
  private readonly restartNoticeCarried = new Map<string, string>();
  private readonly restartDrainErrors = new Map<string, string>();
  private readonly getSharedProviderConfig?: () => MutableDaemonConfig;
  private readonly installationSettingsReader?: InstallationSettingsReader;

  readonly assertWorkspaceArchiveAllowed?: AgentManagerOptions["assertWorkspaceArchiveAllowed"];
  private readonly assertThreadArchiveAllowed?: AgentManagerOptions["assertThreadArchiveAllowed"];
  private readonly workspaceLookup?: (
    workspaceId: string,
  ) => Promise<PersistedWorkspaceRecord | null>;
  private readonly workspaceLock?: WorkspaceLifecycleLock;

  private readonly isProviderOutOfUseOption?: (provider: AgentProvider) => boolean;
  private proseQuestionExtractor: ProseQuestionExtractor | null = null;
  constructor(options: AgentManagerOptions) {
    this.permissionOwnerEscalationMs =
      options.permissionOwnerEscalationMs ?? PERMISSION_OWNER_ESCALATION_MS;
    this.questionEscalationConfig = resolveQuestionEscalationConfig(options);
    this.getSharedProviderConfig = options.getSharedProviderConfig;
    this.isProviderOutOfUseOption = options.isProviderOutOfUse;
    this.installationSettingsReader = options.installationSettingsReader;
    this.assertWorkspaceArchiveAllowed = options.assertWorkspaceArchiveAllowed;
    this.assertThreadArchiveAllowed = options.assertThreadArchiveAllowed;
    this.workspaceLookup = options.workspaceLookup;
    this.workspaceLock = options.workspaceLock;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options.registry;
    this.pluginLifecycle = options.pluginLifecycle;
    this.pluginAgentTools = options.pluginAgentTools;
    this.timelineStore = options.timelineStore ?? new InMemoryAgentTimelineStore();
    this.maxClosedRetainedTimelineAgents = resolveClosedRetainedTimelineLimit(
      options.maxClosedRetainedTimelineAgents,
      DEFAULT_MAX_CLOSED_RETAINED_TIMELINE_AGENTS,
    );
    this.maxClosedRetainedTimelineRows = resolveClosedRetainedTimelineLimit(
      options.maxClosedRetainedTimelineRows,
      DEFAULT_MAX_CLOSED_RETAINED_TIMELINE_ROWS,
    );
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
    this.installationType = options.installationType;
    this.logger = options.logger.child({ module: "agent", component: "agent-manager" });
    this.answerDeliveryRetryDelaysMs = options.answerDeliveryRetryDelaysMs;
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
    this.proseQuestionExtractor = options.proseQuestionExtractor ?? null;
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

  /** On an installation, a found sign-in nobody chose that is not ready; see the option. */
  private isProviderOutOfUse(provider: AgentProvider): boolean {
    return this.isProviderOutOfUseOption?.(provider) === true;
  }

  getQuotaObservationClient(
    provider: AgentProvider,
  ): Pick<AgentClient, "openQuotaObservationSession"> | null {
    if (this.providerEnabled.get(provider) === false || this.isProviderOutOfUse(provider))
      return null;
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
      this.isProviderOutOfUse(provider) ||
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
        this.isProviderOutOfUse(provider) ||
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

  private skillRefresher: SkillRefresher | null = null;

  /** How running threads take up built-in release skill changes, set once at startup. */
  setSkillRefresher(refresher: SkillRefresher): void {
    this.skillRefresher = refresher;
  }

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
    this.announceQuestion(
      agentId,
      agent.questions.find((item) => item.id === question.id),
    );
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
          | "onMessageAccepted"
          | "onMessageQuotaRequeued"
          | "reviewQueue"
          | "pickup"
          | "onAnswerRemoved"
          | "removedAnswer"
          | "clearRemovedAnswer"
          | "captureRestartContinuation"
          | "releaseRestartContinuation"
          | "wakeRestartContinuation"
          | "restartContinuationHeld"
          | "restartContinuationReleased"
          | "abandonRestartContinuation"
          | "queueHostedSessionContinuation"
          | "queueUsageLimitContinuation"
          | "scheduleProfileSwitch"
          | "read"
          | "hasPendingItems"
          | "steerSettled"
          | "joinWaitingAnswer"
          | "mutate"
          | "messageState"
          | "subscribe"
        >
      >,
  ): void {
    this.messageQueueAcceptedSubscription?.();
    this.messageQueueQuotaRequeuedSubscription?.();
    this.messageQueueControl = control;
    this.messageQueueRemovedSubscription?.();
    this.messageQueueRemovedSubscription =
      control.onAnswerRemoved?.((agentId, questionId) => {
        void this.reopenRemovedAnswer(agentId, questionId).catch((error: unknown) => {
          this.logger.warn(
            { err: error, agentId, questionId },
            "Question was not reopened after its queued answer was deleted",
          );
        });
      }) ?? null;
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
    this.messageQueueQuotaRequeuedSubscription =
      control.onMessageQuotaRequeued?.((agentId, _item, turnId) => {
        this.noteQuotaRequeuedTurn(agentId, turnId ?? undefined);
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
    if (
      !(await this.isThreadQuotaAllowed(agentId, record.provider, this.usageLimitModel(record)))
        .allowed
    )
      return false;
    return eligible();
  }

  private blockedWorkRecordEligible(record: StoredAgentRecord): boolean {
    return !(
      record.archivedAt ||
      // A Stop holds until the thread's next message or until its goal is resumed.
      (this.manualStopMarks.get(record.id) ?? record.manuallyStoppedAt) ||
      // A held thread is never woken by the daemon; only the owner's own app starts its turns.
      record.config?.importHold ||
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
      agent.config.importHold ||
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

  /**
   * Whether the daemon may start a turn here on its own account: the thread is idle, and no Stop,
   * error, hold, pause, spent budget, usage stop, account order or signed-out account stands in
   * the way. A closed thread is judged by its record, which does not show its goal.
   */
  private daemonNoticeAllowed(agentId: string): boolean {
    const record = this.registry?.getLoadedRecord(agentId);
    if (!record || !this.blockedWorkRecordEligible(record)) return false;
    if (!this.acceptingAgentRegistrations || this.isRestartDraining()) return false;
    if (this.isAccountSignedOut(record.provider)) return false;
    if (this.accountOrderWouldHold(agentId, record)) return false;
    const agent = this.agents.get(agentId);
    if (!agent) return record.lastStatus === "idle" || record.lastStatus === "closed";
    return (
      agent.session !== null &&
      this.blockedWorkRuntimeEligible(agent) &&
      this.goalAllowsDaemonNotice(agent)
    );
  }

  /** An active goal continues by itself. An owner's pause and a spent budget stop daemon turns. */
  private goalAllowsDaemonNotice(agent: ActiveManagedAgent): boolean {
    const state = agent.session.goals?.state;
    if (!state) return true;
    if (state.status === "ready" && (state.queueContinuationHeld || state.restartContinuationHeld))
      return false;
    const { goal } = state;
    if (!goal) return true;
    if (goal.status !== "blocked" && goal.status !== "complete") return false;
    return goal.tokenBudget === null || goal.tokensUsed < goal.tokenBudget;
  }

  /** Asked before a closed thread is opened, which loads its provider, only to be refused. */
  async canOpenForDaemonNotice(agentId: string): Promise<boolean> {
    if (!this.daemonNoticeAllowed(agentId)) return false;
    // Null while the queue is paused, holds work or could not deliver.
    if (!(await this.messageQueueControl?.withIdleQueue?.(agentId, async () => true))) return false;
    const record = this.registry?.getLoadedRecord(agentId);
    if (!record) return false;
    return (await this.isThreadQuotaAllowed(agentId, record.provider, this.usageLimitModel(record)))
      .allowed;
  }

  /**
   * Starts the one turn that tells a loaded, idle thread its question's default time passed. It is
   * admitted like a checklist wake and never waits in the queue, so a Stop, a pause or an answer
   * that comes first wins. Null when the thread may not start now; the notice is then still due.
   */
  async startQuestionDefaultNotice(
    agentId: string,
    notice: DefaultNotice,
    text: string,
    canContinue: () => boolean,
  ): Promise<AsyncGenerator<AgentStreamEvent> | null> {
    const queue = this.messageQueueControl;
    if (!queue?.withIdleQueue || !this.daemonNoticeAllowed(agentId)) return null;
    return this.runForegroundMutation(agentId, (foregroundAllowsStart) =>
      this.withQueueGoalMutation(agentId, (goalAllowsStart) =>
        queue.withIdleQueue!(agentId, async (queueAllowsStart) => {
          const mayStart = () =>
            foregroundAllowsStart() &&
            goalAllowsStart() &&
            queueAllowsStart() &&
            canContinue() &&
            this.daemonNoticeAllowed(agentId) &&
            awaitsDefaultNotice(this.registry?.getLoadedRecord(agentId)?.questions, notice);
          if (!mayStart() || !(await this.refreshDaemonNoticeAuthority(agentId)) || !mayStart())
            return null;
          // Recorded before the start: a crash in between loses the message instead of repeating it.
          const now = new Date(this.now()).toISOString();
          if (!(await this.recordQuestionDefault(agentId, notice, "defaultNoticeDeliveredAt", now)))
            return null;
          // A recorded line without a started or taken-back line after it is a lost message.
          this.logger.info({ agentId, ...notice }, "Question default time notice recorded");
          let stream: AsyncGenerator<AgentStreamEvent> | null = null;
          try {
            // Saving yielded, so ask again. Nothing may wait between the last check and the start.
            if ((await this.refreshDaemonNoticeAuthority(agentId)) && mayStart())
              stream = this.streamUnlessHeld(agentId, text, { origin: "agent" });
            return stream;
          } finally {
            if (!stream) await this.takeBackQuestionDefaultNotice(agentId, notice);
          }
        }),
      ),
    );
  }

  /** The thread did nothing with the notice, so it is due again. */
  async takeBackQuestionDefaultNotice(agentId: string, notice: DefaultNotice): Promise<void> {
    await this.recordQuestionDefault(agentId, notice, "defaultNoticeDeliveredAt", null);
    this.logger.info({ agentId, ...notice }, "Question default time notice taken back");
  }

  /** Rereads the goal and the usage limits, which can change without the daemon being told. */
  private async refreshDaemonNoticeAuthority(agentId: string): Promise<boolean> {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    if (agent.session?.goals && (await this.readAgentGoal(agentId)).status !== "ready")
      return false;
    return (await this.isThreadQuotaAllowed(agentId, agent.provider, this.usageLimitModel(agent)))
      .allowed;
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
        if (
          !(await this.isThreadQuotaAllowed(agentId, agent.provider, this.usageLimitModel(agent)))
            .allowed
        )
          return null;
        if (!eligible() || !triggerEligible()) return null;
        return queue.withIdleQueue!(agentId, async (queueAllowsStart) => {
          const admissionAllowsStart = () => eligible() && queueAllowsStart();
          if (!admissionAllowsStart() || !triggerEligible()) return null;
          if (
            !(await this.isThreadQuotaAllowed(agentId, agent.provider, this.usageLimitModel(agent)))
              .allowed
          )
            return null;
          if (!admissionAllowsStart() || !triggerEligible()) return null;
          if (trigger.kind === "review") {
            // Asked before the claim: a review held afterwards would be used up without running.
            if (this.accountOrderWouldHold(agentId)) return null;
            if (!(await registry.claimBlockedReview(agentId, this.now()))) return null;
            if (!admissionAllowsStart()) return null;
            // No await between the last admission check and synchronous run reservation.
            return this.streamUnlessHeld(agentId, BLOCKED_REVIEW_PROMPT, { origin: "agent" });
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
            if (
              !(
                await this.isThreadQuotaAllowed(
                  agentId,
                  agent.provider,
                  this.usageLimitModel(agent),
                )
              ).allowed
            )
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
            const stream = this.streamUnlessHeld(agentId, prompt, { origin: "agent" });
            reserved = stream !== null;
            return stream;
          } finally {
            if (!reserved) await registry.releaseChecklistWakeClaims(agentId, claims);
          }
        });
      }),
    );
  }

  private canStartQueuedMessage(agentId: string): boolean {
    if (
      this.isRestartDraining() ||
      this.collectingRuntimes.has(agentId) ||
      this.automaticCloses.has(agentId)
    )
      return false;
    const agent = this.getAgent(agentId);
    const stored = this.registry?.getLoadedRecord(agentId);
    if (!agent || stored?.archivedAt || agent.lifecycle !== "idle") return false;
    const busy =
      agent.activeTurnId !== null || agent.pendingPermissions.size > 0 || this.runs.hasRun(agentId);
    if (busy) return false;
    if (agent.session.goals) {
      const state = agent.session.goals.state;
      if (state.status !== "ready" || state.goal?.status === "active") return false;
    }
    return true;
  }

  startQueuedMessage(
    agentId: string,
    prompt: AgentPromptInput,
    item: QueueItem,
    clientMessageId?: string,
    accountOrderOverride = false,
  ): AsyncGenerator<AgentStreamEvent> | null {
    if (!this.canStartQueuedMessage(agentId)) return null;
    const agent = this.getAgent(agentId);
    if (!agent) return null;
    // streamAgent checks reserve state and reserves the run synchronously.
    // Never route automatic delivery through replacement or steering.
    try {
      const stream = this.streamAgent(agentId, prompt, {
        clientMessageId: clientMessageId ?? item.id,
        queuedMessage: item,
        ...(accountOrderOverride ? { accountOrderOverride } : {}),
      });
      if (this.resolveProviderType(agent.provider) === "claude") {
        this.manualQuotaOverrideAgents.delete(agentId);
      }
      return stream;
    } catch (error) {
      this.manualQuotaOverrideAgents.delete(agentId);
      // Held by the account order: nothing started, so delivery releases the item to the queue
      // and the gate wakes it once the order admits it.
      if (isAccountOrderHoldError(error)) {
        this.holdForAccountOrder(agentId);
        return null;
      }
      throw error;
    }
  }

  /** The daemon's record of owner commands it ran; without one, no text earns the owner mark. */
  setOwnerCommandRecords(records: OwnerCommandRecords): void {
    this.ownerCommandRecords = records;
  }

  private issuedOwnerCommand(agentId: string): IssuedOwnerCommandRecord {
    return (messageId, record) =>
      this.ownerCommandRecords?.isIssuedRecord(agentId, messageId, record) === true;
  }

  /** A thread rebuilt from history shows each command once, at its first appearance. */
  private issuedOwnerCommandOnce(agentId: string): IssuedOwnerCommandRecord {
    const seen = new Set<string>();
    const issued = this.issuedOwnerCommand(agentId);
    return (messageId, record) => {
      if (seen.has(messageId) || !issued(messageId, record)) return false;
      seen.add(messageId);
      return true;
    };
  }

  /**
   * Every prompt passes here on its way to a provider, whichever way its text arrived. An
   * owner command record goes through as written only when this hand-off is the daemon's own
   * delivery of it, once. The delivery permit is spent here and never reaches the provider, and
   * neither does the signal that could call the turn off until it was reserved.
   */
  private handOff<Options extends AgentRunOptions>(
    agentId: string,
    prompt: AgentPromptInput,
    options: Options | undefined,
  ): OwnerCommandHandOff<Options> {
    this.assertHeldTurnAllowed(agentId, options);
    const { ownerCommandDelivery: permit, ...rest } =
      withoutStartSignal(options) ?? ({} as Options);
    const delivered = new Set<string>();
    const checked = quoteUnissuedOwnerCommandRecords(
      prompt,
      (messageId, record) => {
        const own =
          this.ownerCommandRecords?.takeDelivery(permit, agentId, messageId, record) === true;
        if (own) delivered.add(messageId);
        return own;
      },
      options?.clientMessageId,
    );
    return {
      prompt: checked,
      options: options ? (rest as Options) : undefined,
      delivered,
      accepted: () => permit?.confirm(delivered),
      declined: () => permit?.giveBack(delivered),
    };
  }

  setAgentAttentionCallback(callback: AgentAttentionCallback): void {
    this.onAgentAttention = callback;
  }

  setQuestionAskedCallback(callback: QuestionAskedCallback): void {
    this.onQuestionAsked = callback;
  }

  /** Told once an answer or a withdrawal is saved, whether or not the thread has heard of it. */
  setQuestionChangedCallback(
    callback: ((agentId: string, questionId: string) => void) | undefined,
  ): void {
    this.onQuestionChanged = callback;
  }

  /** Never fails the ask: the question is saved whether or not anyone is told. */
  private announceQuestion(
    agentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
  ): void {
    const notify = this.onQuestionAsked;
    // Clients never list internal agents, so the owner could not open their question.
    const isInternal = this.agents.get(agentId)?.internal === true;
    // A question under supervisor review is not the owner's yet; it is announced when promoted.
    if (!notify || isInternal || question?.status !== "open" || question.audience === "supervisor")
      return;
    void this.requireRegistry()
      .get(agentId)
      .then((record) => {
        if (!record?.archivedAt)
          notify({ agentId, threadTitle: record?.title?.trim() || null, question });
        return;
      })
      .catch((err) => this.logger.warn({ err, agentId }, "Failed to announce question"));
  }

  /** A question leaving supervisor review reaches the owner now, so it is announced now. */
  private announcePromotedQuestion(
    agentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): void {
    if (question.audience === "owner") this.announceQuestion(agentId, question);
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
      // Send now is the owner's explicit override of the account order's hold.
      const stream = this.startQueuedMessage(agentId, prompt, item, clientMessageId, true);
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
    if (retained) return retained.saved;
    if (!this.supportsRestartContinuation())
      return Promise.reject(new Error("Durable restart continuation is unavailable"));
    // A pending cancellation counts: a capture it stopped must not start again behind it.
    if (
      this.cancelledRestartDrains.has(requestId) ||
      this.restartContinuationReleases.has(`${requestId}:cancelled`)
    )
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
    const stop = new AbortController();
    const running = new Set(
      [...this.agents.values()]
        .filter((agent) => this.hasInFlightRun(agent.id))
        .map((agent) => agent.id),
    );
    const saved = (async () => {
      const released = queue?.restartContinuationReleased?.(requestId);
      if (await untilAborted(released, stop.signal, "This restart was cancelled")) {
        this.releasedRestartContinuations.add(requestId);
        if (!previouslyOwned) this.ownedRestartContinuations.delete(requestId);
        throw new Error("This restart continuation was already released");
      }
      // Starting a thread can take long, and nothing is saved yet: a cancellation ends the wait.
      await untilAborted(
        Promise.all(this.agentRegistrationTasks),
        stop.signal,
        "This restart was cancelled",
      );
      const saves: Promise<void>[] = [];
      for (const agent of this.agents.values()) {
        const archived = this.registry?.getLoadedRecord(agent.id)?.archivedAt;
        if (archived || agent.lifecycle === "initializing") continue;
        // A durably hosted turn keeps running through the restart: no continuation is needed.
        if (this.isDurablyHosted(agent)) continue;
        const wasRunning = running.has(agent.id) || this.hasInFlightRun(agent.id);
        if (
          !wasRunning &&
          !this.hasRunningBackgroundWork(agent) &&
          agent.session?.goals?.state.goal?.status !== "active"
        )
          continue;
        saves.push(this.retainRestartContinuation(agent.id, requestId, wasRunning, stop.signal));
      }
      // Every save settles before this reports, so a cancellation finds all that was held.
      await allSettledOrThrow(saves);
      if (stop.signal.aborted) throw new Error("This restart was cancelled");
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
    this.restartContinuationCaptures.set(requestId, { saved, stop });
    return saved;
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
      // Cancelling ends a capture still in progress instead of waiting for it to finish.
      // A rejected pause still has to settle before cancellation can release admission.
      const capture = this.restartContinuationCaptures.get(requestId);
      if (outcome === "cancelled") capture?.stop.abort();
      await capture?.saved.catch((error: unknown) => {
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
        this.restartNoticeCarried.clear();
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
    stop?: AbortSignal,
  ): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    await this.messageQueueControl?.captureRestartContinuation?.(agentId, requestId);
    if (stop?.aborted) return;
    if (
      this.messageQueueControl?.restartContinuationHeld &&
      !(await this.messageQueueControl.restartContinuationHeld(agentId))
    )
      return;
    if (agent.session.goals)
      await this.pauseGoalForQueuedMessages(
        agentId,
        () => this.restartDrainId === requestId && !stop?.aborted,
        "restart",
        requestId,
      );
    if (stop?.aborted) return;
    await this.queueInterruptedContinuation(agent, requestId, wasRunning);
  }

  private async queueInterruptedContinuation(
    agent: ActiveManagedAgent,
    requestId: string,
    wasRunning: boolean,
  ): Promise<void> {
    const agentId = agent.id;
    // An idle thread waiting on a background shell, monitor or subagent loses it with the
    // provider process and gets no other wakeup, so it is told to check after the restart.
    const losesBackgroundWork =
      this.hasRunningBackgroundWork(agent) && !this.isDurablyHosted(agent);
    if (
      (wasRunning || losesBackgroundWork) &&
      !this.stoppedRestartContinuations.has(agentId) &&
      this.agents.get(agentId) === agent &&
      !this.registry?.getLoadedRecord(agentId)?.archivedAt &&
      !agent.session.goals?.state.goal
    )
      await this.messageQueueControl?.queueRestartContinuation(
        agentId,
        requestId,
        wasRunning ? "turn" : "background",
      );
  }

  /**
   * Rows the provider last reported as running; they end with its process. Internal agents and
   * controller-managed executions are never prompted through the queue.
   */
  private hasRunningBackgroundWork(agent: ManagedAgent): boolean {
    if (agent.internal || agent.config.controllerExecutionId) return false;
    return agent.backgroundWork?.some((item) => item.status === "running") === true;
  }

  beginRestartDrain(requestId: string, stopAt?: number): boolean {
    if (
      this.cancelledRestartDrains.has(requestId) ||
      this.releasedRestartContinuations.has(requestId)
    )
      return false;
    if (this.restartDrainId && this.restartDrainId !== requestId) return false;
    // A hold not yet acknowledged may be announced again with a later time. Once any agent was
    // told a time, that time stands.
    const stop = this.restartDrainStop;
    if (stopAt !== undefined && (stop?.requestId !== requestId || stop.told.size === 0))
      this.restartDrainStop = { requestId, at: stopAt, told: new Map() };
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
    this.restartDrainBegun = requestId;
    this.ownedRestartContinuations.add(requestId);
    for (const agent of this.agents.values()) this.scheduleRestartPreparation(agent, requestId);
    return true;
  }

  /** One key per agent and turn, for what was prepared, warned and told under a hold. */
  private restartTurnKey(
    agent: Pick<ManagedAgent, "id" | "activeForegroundTurnId" | "activeTurnId">,
  ) {
    return `${agent.id}:${agent.activeForegroundTurnId ?? agent.activeTurnId ?? ""}`;
  }

  /**
   * Whether this turn is warned now: once per turn, and under an installation's hold once more
   * for a turn warned before its stop time was known.
   */
  private restartTurnNeedsNotice(agent: ManagedAgent, requestId: string): boolean {
    if (this.restartDrainStop?.requestId === requestId)
      return this.restartTurnUntold(agent, requestId);
    return (
      this.hasInFlightRun(agent.id) && !this.restartDrainWarnings.has(this.restartTurnKey(agent))
    );
  }

  /** A running turn that an installation's hold has not yet told its stop time. */
  private restartTurnUntold(agent: ManagedAgent, requestId: string): boolean {
    const stop = this.restartDrainStop;
    return (
      stop?.requestId === requestId &&
      this.hasInFlightRun(agent.id) &&
      !stop.told.has(this.restartTurnKey(agent))
    );
  }

  /**
   * Prepares one agent for the restart hold. Preparation is keyed by the agent's turn, not the
   * agent: a turn a provider begins on its own after the hold started is told and gets its
   * continuation like any turn that was running when the hold began.
   */
  private scheduleRestartPreparation(agent: ManagedAgent, requestId: string): void {
    if (!this.needsRestartPreparation(agent)) return;
    this.carryRestartNoticeToNextTurn(agent, requestId);
    if (this.restartDrainPendingSteer.has(agent.id)) {
      void this.retryPendingRestartSteer(agent.id, requestId, { force: true });
    }
    const prepared = this.restartTurnKey(agent);
    // Prepared once per turn, and again for a turn that was prepared before the hold carried a
    // stop time, so every running turn is told its time and can be stopped at it.
    if (
      agent.lifecycle === "initializing" ||
      this.restartDrainTasks.has(agent.id) ||
      (this.restartDrainPrepared.has(prepared) &&
        agent.session?.goals?.state.goal?.status !== "active" &&
        !this.restartTurnUntold(agent, requestId))
    )
      return;
    this.restartDrainPrepared.add(prepared);
    const task = this.prepareAgentForRestart(agent.id, requestId)
      .then(() => void this.restartDrainErrors.delete(agent.id))
      .catch((error: unknown) => {
        // Tried again on the next poll; the error holds the restart only while it lasts.
        this.restartDrainPrepared.delete(prepared);
        this.restartDrainErrors.set(
          agent.id,
          error instanceof Error ? error.message : "Could not prepare task for restart",
        );
      })
      .finally(() => this.restartDrainTasks.delete(agent.id));
    this.restartDrainTasks.set(agent.id, task);
  }

  /**
   * The first new turn after an accepted notice is the notice's own delivery, or begins with it
   * in the conversation: mark it told without sending another. Later turns are told as usual.
   */
  private carryRestartNoticeToNextTurn(agent: ManagedAgent, requestId: string): void {
    if (this.restartNoticeCarried.get(agent.id) !== requestId) return;
    const turnKey = this.restartTurnKey(agent);
    if (!this.hasInFlightRun(agent.id) || this.restartDrainWarnings.has(turnKey)) return;
    this.restartNoticeCarried.delete(agent.id);
    this.markRestartTurnTold(requestId, turnKey);
  }

  /** Archived history and durably hosted turns need no preparation before a restart. */
  private needsRestartPreparation(agent: ManagedAgent): boolean {
    const archivedHistory = this.registry?.getLoadedRecord(agent.id)?.archivedAt;
    if (archivedHistory && agent.lifecycle !== "initializing" && !this.hasInFlightRun(agent.id))
      return false;
    // Never ask a durably hosted turn to wrap up; it survives the restart.
    return !this.isDurablyHosted(agent);
  }

  /**
   * When this turn is stopped under an installation's hold, or null when the hold has no stop
   * time: the announced time, but never sooner than the notice floor after the turn was told.
   */
  private restartTurnStopAt(requestId: string, turnKey: string): number | null {
    const stop = this.restartDrainStop;
    if (stop?.requestId !== requestId) return null;
    const told = stop.told.get(turnKey);
    return Math.max(stop.at, (told ?? this.now()) + RESTART_STOP_NOTICE_FLOOR_MS);
  }

  /** The timeline line for a warning the provider did not take, true for the hold in force. */
  private restartSteerUndelivered(requestId: string, turnKey: string): string {
    const stopAt = this.restartTurnStopAt(requestId, turnKey);
    return stopAt === null
      ? "The provider could not receive the restart warning. Its current turn will finish normally before restart."
      : `The provider could not receive the installation notice. Its current turn is stopped at ${new Date(stopAt).toISOString()} if it is still running.`;
  }

  /**
   * One delivery id per request, agent and turn across the first attempt and its retries. The
   * notice that states a stop time has its own, so it is not taken for a repeat of a plain
   * warning the same turn got before the stop time was known.
   */
  private restartSteerId(requestId: string, agentId: string, turnId: string | null): string {
    const timed = this.restartDrainStop?.requestId === requestId ? "-timed" : "";
    return `restart-warning-${requestId}-${agentId}-${turnId ?? "active"}${timed}`;
  }

  private markRestartTurnTold(requestId: string, turnKey: string): void {
    this.restartDrainWarnings.add(turnKey);
    if (this.restartDrainStop?.requestId === requestId)
      this.restartDrainStop.told.set(turnKey, this.now());
  }

  /** What a running agent is told under a restart hold, with its stop time when one applies. */
  private restartWarning(requestId: string, turnKey: string): string {
    const stopAt = this.restartTurnStopAt(requestId, turnKey);
    if (stopAt === null)
      return "The owner approved a restart after current turns finish. Finish your current small step, stop any long-running background commands that would keep this turn open, save your work and a brief continuation note, then end this turn. Do not start new work.";
    const minutes = Math.round((stopAt - this.now()) / 60_000);
    const left = minutes <= 1 ? "about a minute" : `about ${minutes} minutes`;
    return `An installation is waiting for current turns to finish. Finish as soon as possible: stop any long-running background commands that would keep this turn open, leave your work in a resumable state with a brief continuation note, then end this turn. Do not start new work. If this turn is still running at ${new Date(stopAt).toISOString()}, ${left} from now, it will be stopped.`;
  }

  private async prepareAgentForRestart(agentId: string, requestId: string): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    const turnKey = this.restartTurnKey(agent);
    const notify = this.restartTurnNeedsNotice(agent, requestId);
    const warning = this.restartWarning(requestId, turnKey);
    await this.retainRestartContinuation(agentId, requestId, this.hasInFlightRun(agentId));
    if (notify) {
      this.markRestartTurnTold(requestId, turnKey);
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
    if (steerStatus === "accepted") this.restartNoticeCarried.set(agentId, requestId);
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
        message: this.restartSteerUndelivered(requestId, turnKey),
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
    const steerMessageId = this.restartSteerId(requestId, agent.id, turnId);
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
    // As for a first delivery: the provider may open a turn of its own to deliver this notice.
    if (this.restartDrainId === requestId) this.restartNoticeCarried.set(agent.id, requestId);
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
      // Worded again at each attempt, so the time left it states is current.
      const steerResult = await this.steerAgentRun(
        agentId,
        this.restartWarning(requestId, `${agentId}:${pending.turnId}`),
        { clientMessageId: this.restartSteerId(requestId, agentId, pending.turnId) },
      );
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
    this.restartNoticeCarried.clear();
    this.restartDrainErrors.clear();
    for (const agent of this.agents.values()) this.messageQueueControl?.wake(agent.id);
    return true;
  }

  /**
   * Stops the turns still running under a restart hold whose stop time has passed. Accepted
   * only for the hold this daemon keeps, and only when that hold was announced with a stop time.
   * A turn is stopped only once it was told and its own stop time, at least the notice floor
   * after that, has passed; one not yet told is told now and left running. So this ends a
   * wind-down and is never a general interrupt, whatever stop time a caller announces.
   *
   * Agents are stopped in parallel, each on its own: one that fails, or whose provider never
   * ends the turn, does not keep the others running. Each uses the owner's Stop path, which
   * waits a bounded time for the turn to settle and then cancels it by force. The hold stays in
   * place. True once nothing holds the restart any more.
   */
  async stopRestartDrainTurns(requestId: string, settleMs = 60_000): Promise<boolean> {
    const stop = this.restartDrainStop;
    if (
      this.restartDrainId !== requestId ||
      stop?.requestId !== requestId ||
      this.now() < stop.at ||
      this.cancelledRestartDrains.has(requestId) ||
      this.committedRestartDrainId !== null
    )
      return false;
    const stops = [...this.agents.values()].map((agent) =>
      this.stopRestartDrainTurn(agent, requestId).catch((error: unknown) => {
        this.logger.warn(
          { err: error, agentId: agent.id },
          "Could not stop a turn for the install",
        );
      }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((settle) => {
      timer = setTimeout(settle, settleMs);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.all(stops), expired]);
    } finally {
      clearTimeout(timer);
    }
    return this.restartDrainId === requestId && this.getRestartImpact().agents.length === 0;
  }

  private async stopRestartDrainTurn(agent: ManagedAgent, requestId: string): Promise<void> {
    if (!agent.session || !this.hasInFlightRun(agent.id) || this.isDurablyHosted(agent)) return;
    const turnKey = this.restartTurnKey(agent);
    if (this.restartTurnUntold(agent, requestId)) {
      // Not told yet, such as a turn that began since the last poll: tell it first; a later
      // request stops it.
      this.scheduleRestartPreparation(agent, requestId);
      return;
    }
    const stopAt = this.restartTurnStopAt(requestId, turnKey);
    if (stopAt === null || this.now() < stopAt) return;
    await this.runForegroundMutation(agent.id, async () => {
      if (this.restartDrainId !== requestId || this.restartTurnKey(agent) !== turnKey) return;
      if (!this.hasInFlightRun(agent.id)) return;
      // Said only for a turn that did stop: a provider that refuses the interrupt keeps running.
      if ((await this.cancelAgentRunNow(agent.id)).status !== "settled") return;
      const resumes = await this.queueStoppedContinuation(agent.id, requestId);
      await this.appendTimelineItem(agent.id, {
        type: "notification",
        level: "warning",
        message: `This turn was stopped for an installation after its wind-down time ended. ${resumes}`,
      }).catch(() => undefined);
    });
  }

  /** Best effort: the stop itself never depends on the queue. Returns what the agent is told. */
  private async queueStoppedContinuation(agentId: string, requestId: string): Promise<string> {
    try {
      const queued = await this.messageQueueControl?.queueStoppedRestartContinuation?.(
        agentId,
        requestId,
      );
      if (queued === "queued") return "Work continues when the installation ends.";
      if (queued === "paused") return "Its queue is paused, so work continues when you resume it.";
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Stopped turn continuation was not queued");
    }
    return "Send a message to continue the work.";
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
    this.clearAllQuestionEscalationTimers();
    if (this.leadLaunchExpiryTimer) clearInterval(this.leadLaunchExpiryTimer);
    this.leadLaunchExpiryTimer = null;
    if (this.quietTurnTimer) clearInterval(this.quietTurnTimer);
    this.quietTurnTimer = null;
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

  /**
   * The thread a request from the owner's own app is about, for as long as that request runs. A
   * held thread starts or steers a turn only inside this context for itself, or for a queued
   * message the owner's app put there.
   */
  // Only `runAsOwnerApp` enters this store, and only the session calls it, after its own owner
  // check, around the one request it admitted. A call that starts outside that request never sees
  // the store. Work the owner's request spawns (the queue pump, timers, the turn's stream loop)
  // inherits it, so the store is a permit for one turn: the first held turn uses it up, and every
  // later turn or account move in the same async context is refused.
  private readonly ownerAppTurn = new AsyncLocalStorage<OwnerAppPermit>();
  private readonly ownerQueuedMessages = new Map<string, Set<string>>();

  /** Runs work the session admitted as the owner's own app acting on one thread. */
  runAsOwnerApp<T>(agentId: string, work: () => T): T {
    return this.ownerAppTurn.run({ agentId, turnUsed: false }, work);
  }

  /** The owner's permit for this thread in the current request, if it is still unused. */
  private unusedOwnerPermit(agentId: string): OwnerAppPermit | null {
    const permit = this.ownerAppTurn.getStore();
    return permit?.agentId === agentId && !permit.turnUsed ? permit : null;
  }

  /** The owner's own app queued this message for a thread; a held thread may deliver it. */
  noteOwnerQueuedMessage(agentId: string, messageId: string): void {
    const stored = this.registry?.getLoadedRecord(agentId);
    const config = this.agents.get(agentId)?.config ?? stored?.config;
    if (stored?.archivedAt || !config?.importHold) return;
    const messages = this.ownerQueuedMessages.get(agentId) ?? new Set<string>();
    messages.add(messageId);
    this.ownerQueuedMessages.set(agentId, messages);
  }

  forgetOwnerQueuedMessage(agentId: string, messageId: string): void {
    const messages = this.ownerQueuedMessages.get(agentId);
    if (!messages) return;
    messages.delete(messageId);
    if (messages.size === 0) this.ownerQueuedMessages.delete(agentId);
  }

  /**
   * The one rule every turn of a held thread meets, at the hand-off every prompt passes: only the
   * owner's own app may start or steer it. Every other origin is refused here with a fixed code.
   */
  private assertHeldTurnAllowed(
    agentId: string,
    options: AgentRunOptions | undefined,
    use: "check" | "use" = "use",
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent?.config.importHold) return;
    const permit = this.unusedOwnerPermit(agentId);
    if (permit) {
      if (use === "use") permit.turnUsed = true;
      return;
    }
    const queued = options?.queuedMessage?.id;
    if (queued !== undefined && this.ownerQueuedMessages.get(agentId)?.has(queued)) {
      // Each message the owner's app queued is delivered once.
      if (use === "use") this.forgetOwnerQueuedMessage(agentId, queued);
      return;
    }
    this.logger.warn(
      { agentId, code: "import_hold_turn_refused", origin: turnOriginOf(options) },
      "A held thread's turn was refused; only the owner's own app may start it",
    );
    // A queued message whose owner admission is gone (a restart, or a second delivery) gets a
    // reason the owner can act on.
    throw new ImportHoldError(
      queued === undefined
        ? "This thread was brought in from outside Vorteo and is held; only your own app can start or steer its turns until you lift the hold."
        : "This thread is held, and this queued message can no longer be confirmed as sent from your own app (the daemon may have restarted). Send it again from your app.",
    );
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
      } else if (this.resolveProviderFamily(record.provider) === CLAUDE_PROVIDER_FAMILY) {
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

  /** The same for a thread that may not be loaded: then the policy it would be loaded with. */
  async toolPolicyOf(agentId: string): Promise<ProviderPaseoToolsPolicy | undefined> {
    if (this.agents.has(agentId) && this.paseoToolPolicies.has(agentId)) {
      return this.paseoToolPolicies.get(agentId);
    }
    const record = await this.registry?.get(agentId);
    if (!record || !this.paseoToolsEnabled || record.config?.toolAccess === "none") {
      return { enabled: false };
    }
    return this.resolvePaseoToolPolicy(record.provider);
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
    let idleItems = 0;
    let maxItemsPerAgent = 0;

    for (const agent of this.agents.values()) {
      byLifecycle[agent.lifecycle] = (byLifecycle[agent.lifecycle] ?? 0) + 1;

      if (agent.activeForegroundTurnId !== null) {
        withActiveForegroundTurn++;
      }

      if (!this.timelineStore.has(agent.id)) {
        continue;
      }

      const len = this.timelineStore.getRowCount(agent.id);
      totalItems += len;
      if (agent.lifecycle === "idle") idleItems += len;
      if (len > maxItemsPerAgent) {
        maxItemsPerAgent = len;
      }
    }

    let closedRetainedAgents = 0;
    let closedRetainedItems = 0;
    for (const closedId of this.completeRetainedTimelines) {
      if (this.agents.has(closedId) || !this.timelineStore.has(closedId)) {
        continue;
      }
      closedRetainedAgents += 1;
      closedRetainedItems += this.timelineStore.getRowCount(closedId);
    }

    return {
      total: this.agents.size,
      subscriptionCount: this.subscribers.size,
      byLifecycle,
      withActiveForegroundTurn,
      timelineStats: {
        totalItems,
        idleItems,
        maxItemsPerAgent,
        closedRetainedAgents,
        closedRetainedItems,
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
        const released = await this.releaseIdleRuntime(agentId, undefined, false).catch(
          (error: unknown) => {
            this.logger.warn(
              { err: error, agentId },
              "Could not release an idle agent after its host ended",
            );
            return false;
          },
        );
        this.logger.info(
          { agentId, released, loss: "idle", reason },
          "Idle agent's hosted session ended with its host; it reopens on demand",
        );
      }
    }
    this.messageQueueControl?.wake(agentId);
  }

  profileSwitchBoundary(agentId: string, expectedTurnId: string): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    const run = this.runs.getRun(agentId);
    if (!run || agent.activeTurnId !== expectedTurnId)
      throw new Error("The active turn changed. Reopen the profile picker.");
    return run.settledPromise;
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
              limit: options?.limitPerProvider ?? options?.limit,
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

    const limit =
      options?.limitPerProvider !== undefined ? sessions.length : (options?.limit ?? 20);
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

  recordCachedCommands(
    config: PassiveCommandCacheConfig,
    commands: readonly AgentSlashCommand[],
  ): void {
    if (!isCacheableCommandConfig(config)) return;
    const entry: CachedProviderCommandsEntry = {
      commands: structuredClone(Array.from(commands)),
      cachedAt: Date.now(),
    };
    const keys = [
      `${config.provider}\0${config.cwd}\0${config.model ?? ""}`,
      `${config.provider}\0${config.cwd}`,
    ];
    for (const key of keys) {
      this.cachedProviderCommands.delete(key);
      this.cachedProviderCommands.set(key, entry);
    }
    while (this.cachedProviderCommands.size > 128) {
      const oldest = this.cachedProviderCommands.keys().next().value;
      if (oldest === undefined) break;
      this.cachedProviderCommands.delete(oldest);
    }
  }

  private lookupCachedCommands(config: PassiveCommandCacheConfig): AgentSlashCommand[] | null {
    if (!isCacheableCommandConfig(config)) return null;
    const now = Date.now();
    const keys = [
      `${config.provider}\0${config.cwd}\0${config.model ?? ""}`,
      `${config.provider}\0${config.cwd}`,
    ];
    for (const key of keys) {
      const entry = this.cachedProviderCommands.get(key);
      if (!entry) continue;
      if (now - entry.cachedAt > PASSIVE_COMMAND_CACHE_TTL_MS) {
        this.cachedProviderCommands.delete(key);
        continue;
      }
      return structuredClone(entry.commands);
    }
    return null;
  }

  private async isUsableDirectory(cwd: string): Promise<boolean> {
    try {
      return (await stat(cwd)).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Lists slash commands for an unloaded stored thread without creating a live provider session.
   * Providers with a client-level `listCommands` implementation answer directly when enabled and
   * their working directory exists; others use any non-expired cached catalog previously observed
   * for an unrestricted thread in the same provider and working directory.
   */
  async listPassiveCommands(config: AgentSessionConfig): Promise<AgentSlashCommand[]> {
    const normalizedConfig = await this.normalizeConfig(config, {
      resolveDefaultModel: false,
      purpose: "history",
    });
    if (this.providerEnabled.get(normalizedConfig.provider) === false) {
      return [];
    }
    const client = this.clients.get(normalizedConfig.provider);
    if (
      client?.listCommands &&
      (await this.isUsableDirectory(normalizedConfig.cwd)) &&
      (await client.isAvailable())
    ) {
      const commands = await client.listCommands(normalizedConfig);
      this.recordCachedCommands(normalizedConfig, commands);
      return commands;
    }
    return this.lookupCachedCommands(normalizedConfig) ?? [];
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
      const commands = await client.listCommands(normalizedConfig);
      this.recordCachedCommands(normalizedConfig, commands);
      return { commands, builtinSkills: [] };
    }

    const session = await client.createSession(normalizedConfig);
    try {
      if (!session.listCommands) {
        throw new Error(
          `Provider '${normalizedConfig.provider}' does not support listing commands`,
        );
      }
      const commands = await session.listCommands();
      this.recordCachedCommands(normalizedConfig, commands);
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

    const withHostFeatures = (features: AgentFeature[]): AgentFeature[] => {
      const enabled = normalizedConfig.featureValues?.[COMPUTER_USE_FEATURE_ID] === true;
      const hasAttachedNodes = (normalizedConfig.attachedNodeIds?.length ?? 0) > 0;
      return hasAttachedNodes || enabled ? withComputerUseFeature(features, enabled) : features;
    };

    if (client.listFeatures) {
      return withHostFeatures(await client.listFeatures(normalizedConfig));
    }

    const session = await client.createSession(normalizedConfig);
    try {
      return withHostFeatures(session.features ?? []);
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
    payload.rewindNotice = this.rewindNotices.get(record.id) ?? null;
    const backgroundWork = this.readClosedBackgroundWork(record);
    return backgroundWork ? { ...payload, backgroundWork } : payload;
  }

  private readClosedBackgroundWork(record: StoredAgentRecord) {
    if (record.archivedAt || record.internal || this.agents.has(record.id)) return undefined;
    return this.closedBackgroundWork.get(record.id);
  }

  /**
   * The provider an agent was launched on, such as a connected account's id. Its usage session
   * names only the harness ("codex"), which a connected account shares with the base provider.
   */
  usageAccount(id: string): string | null {
    return this.agents.get(id)?.provider ?? null;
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
        {
          id: record.id,
          createdAt: Date.parse(record.createdAt),
          held: Boolean(record.config?.importHold),
        },
      ]),
    );
    for (const agent of this.listAgents()) {
      if (agent.workspaceId === workspaceId)
        agents.set(agent.id, {
          id: agent.id,
          createdAt: agent.createdAt.getTime(),
          held: Boolean(agent.config.importHold),
        });
    }
    const ordered = [...agents.values()].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    for (const agent of ordered) {
      // A held thread's text was never checked and is never sent for naming.
      if (agent.held) continue;
      const first = await this.getFirstAgentPrompt(agent.id);
      if (first) return first;
    }
    return null;
  }

  /** The first non-empty message a person sent this agent, read from durable history. */
  async getFirstAgentPrompt(agentId: string): Promise<{ sourceId: string; prompt: string } | null> {
    if (this.isPrivateFactoryAcceptance(agentId)) return null;
    // Read durable history directly so closed/archived sessions need not be resumed.
    const rows = this.durableTimelineStore
      ? await this.durableTimelineStore.getCommittedRows(agentId)
      : this.timelineStore.getRows(agentId);
    const first = rows.find((row) => row.item.type === "user_message" && row.item.text.trim());
    if (first?.item.type !== "user_message") return null;
    return { sourceId: agentId + ":" + first.seq, prompt: first.item.text.trim() };
  }

  /**
   * Whether the workspace holds any thread besides `agentId`, live or stored, archived or not.
   * Imported threads may lack a message timestamp, so any record counts.
   */
  async hasOtherAgentInWorkspace(workspaceId: string, agentId: string): Promise<boolean> {
    if (
      this.listAgents().some((agent) => agent.workspaceId === workspaceId && agent.id !== agentId)
    ) {
      return true;
    }
    const stored = (await this.registry?.listByWorkspace(workspaceId)) ?? [];
    return stored.some((record) => record.id !== agentId);
  }

  /**
   * Sets a thread's first title only while it has none, in the lane renames use, so a rename
   * made at the same moment keeps its name.
   */
  async setTitleIfUnset(agentId: string, title: string): Promise<boolean> {
    return this.runLifecycleMutation(agentId, async () => {
      if ((await this.registry?.get(agentId))?.title || !title.trim()) return false;
      await this.updateAgentMetadataUnlocked(agentId, { title });
      return true;
    });
  }

  /**
   * Replaces an automatic title only while the stored title is still `expected`. It shares the
   * lane that renames use, so a rename made while a name was being generated always wins.
   */
  async replaceTitleIfUnchanged(agentId: string, expected: string, next: string): Promise<boolean> {
    return this.runLifecycleMutation(agentId, async () => {
      const current = (await this.registry?.get(agentId))?.title ?? null;
      if (current !== expected || !next.trim()) return false;
      await this.updateAgentMetadataUnlocked(agentId, { title: next });
      return true;
    });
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

  private mergeRecoveredOwnerCommands<T extends { item: AgentTimelineItem; timestamp?: string }>(
    agentId: string,
    rows: T[],
    createRow: (recovered: { item: AgentTimelineItem; timestamp: string }) => T,
  ): T[] {
    const recovery = this.ownerCommandRecords?.recoveryTimeline?.(agentId);
    if (!recovery?.length) return rows;

    const callStatuses = new Map<string, string>();
    const noticeIds = new Set<string>();
    for (const { item } of rows) {
      if (item.type === "tool_call") {
        callStatuses.set(item.callId, item.status);
      } else if (item.type === "notification" && item.id) {
        noticeIds.add(item.id);
      }
    }
    const missing = recovery
      .filter(({ item }) => {
        if (item.type === "tool_call") {
          const status = callStatuses.get(item.callId);
          return !status || (status === "running" && item.status !== "running");
        }
        if (item.type === "notification" && item.id) return !noticeIds.has(item.id);
        return true;
      })
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (missing.length === 0) return rows;

    // Preserve provider order, including rows without a timestamp. A recovered item goes
    // before the first later timestamp and gets its sequence number during the rebuild.
    const recoveredCalls = new Set(
      missing.flatMap(({ item }) =>
        item.type === "tool_call" && item.status !== "running" ? [item.callId] : [],
      ),
    );
    const merged: T[] = [];
    let next = 0;
    for (const row of rows) {
      if (row.item.type === "tool_call" && recoveredCalls.has(row.item.callId)) continue;
      const time = row.timestamp ? Date.parse(row.timestamp) : NaN;
      while (next < missing.length && Date.parse(missing[next]!.timestamp) < time) {
        merged.push(createRow(missing[next++]!));
      }
      merged.push(row);
    }
    for (const entry of missing.slice(next)) merged.push(createRow(entry));
    return merged;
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

  private hashSavedTimelineRows(rows: readonly AgentTimelineRow[]): string {
    // Native transcripts predate durable timelines. Keep pagination stable across reads,
    // and reset cursors if the transcript changes, without registering a live session.
    // Hash row by row: one string for a whole long transcript can exceed the heap.
    const hash = createHash("sha256");
    for (const row of rows) hash.update(`${JSON.stringify(row)}\n`);
    return hash.digest("hex");
  }

  /**
   * Reads saved timeline rows and their matching epoch without waking a live session.
   * Mirrors `getTimelineRows()` row shape (raw retained/legacy rows, or projected rows when
   * backed by `durableTimelineStore`).
   */
  async readSavedTimelineRows(
    id: string,
    loadLegacyRows?: () => Promise<AgentTimelineRow[]>,
    savedSource?: { useRetainedTimeline: boolean },
  ): Promise<SavedTimelineRows> {
    const record = await this.registry?.get(id);
    if (
      this.isPrivateFactoryAcceptance(id) ||
      record?.factoryPrivateAcceptance ||
      (record && isPrivateAcceptanceWorkspace(record.cwd))
    )
      throw new Error("The private Factory Acceptance transcript is unavailable.");
    if (this.durableTimelineStore && !this.ownerCommandRecords?.recoveryTimeline?.(id).length) {
      const committed = await this.durableTimelineStore.getCommittedRows(id);
      const { epoch } = await this.durableTimelineStore.fetchCommitted(id, {
        direction: "tail",
        limit: 1,
      });
      return {
        epoch,
        rows: projectTimelineRows({ rows: committed, mode: "projected" }).map((entry) =>
          Object.assign({ seq: entry.seqEnd }, entry),
        ),
      };
    }
    if (savedSource?.useRetainedTimeline && this.timelineStore.has(id)) {
      return {
        epoch: this.timelineStore.getEpoch(id),
        rows: this.timelineStore.getRows(id),
      };
    }
    let rows: AgentTimelineRow[];
    if (this.durableTimelineStore) {
      rows = this.mergeRecoveredOwnerCommandRows(
        id,
        await this.durableTimelineStore.getCommittedRows(id),
      );
    } else if (loadLegacyRows) {
      rows = await this.savedTimelineReads.run(loadLegacyRows);
    } else {
      throw new Error("Saved timeline storage is unavailable");
    }
    return {
      epoch: this.hashSavedTimelineRows(rows),
      rows,
    };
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
    if (this.durableTimelineStore && !this.ownerCommandRecords?.recoveryTimeline?.(id).length)
      return this.durableTimelineStore.fetchCommitted(id, options);
    // A closed runtime can still have rows recorded before it obtained a native handle, and a
    // runtime closed in this process keeps its complete timeline, which it also resumes with.
    if (savedSource?.useRetainedTimeline && this.timelineStore.has(id)) {
      return this.timelineStore.fetch(id, options);
    }
    let rows: AgentTimelineRow[];
    if (this.durableTimelineStore) {
      rows = this.mergeRecoveredOwnerCommandRows(
        id,
        await this.durableTimelineStore.getCommittedRows(id),
      );
    } else if (loadLegacyRows) {
      rows = await this.savedTimelineReads.run(loadLegacyRows);
    } else {
      throw new Error("Saved timeline storage is unavailable");
    }
    const saved = new InMemoryAgentTimelineStore();
    saved.initialize(id, { rows, epoch: this.hashSavedTimelineRows(rows) });
    return saved.fetch(id, options);
  }

  private mergeRecoveredOwnerCommandRows(id: string, rows: AgentTimelineRow[]): AgentTimelineRow[] {
    const merged = this.mergeRecoveredOwnerCommands(id, rows, (recovered) => ({
      ...recovered,
      seq: 0,
    }));
    if (merged === rows) return rows;
    return merged.map((row, index) => Object.assign({}, row, { seq: index + 1 }));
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

  /** Counts currently running top-level provider subagents for a parent agent in O(1). */
  countActiveProviderSubagents(parentAgentId: string): number {
    return this.providerSubagents.countActiveTopLevel(parentAgentId);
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
      await this.assertWorkerAccountAvailable(parent, config.provider, config.model);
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

  /**
   * Restores a persisted agent that has no native provider handle yet (such as an unstarted
   * agent or a cross-vendor switched thread before its first post-switch turn). Preserves
   * timestamps, attention, usage, and retained state so hydration replays switch history cleanly.
   */
  restoreAgentFromRecord(
    config: AgentSessionConfig,
    agentId: string,
    options: RestoreAgentFromRecordOptions,
  ): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(agentId, "restoreAgentFromRecord");
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.createAgentInternal(config, resolvedAgentId, options, { restoringRecord: true }),
      ),
    );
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
            (admission.restoreUnstarted === "claude" ? CLAUDE_PROVIDER_FAMILY : "codex")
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

  private async readQueuedStoredRecord(agentId: string): Promise<StoredAgentRecord | null> {
    const registry = this.registry;
    if (!registry) return null;
    return registry.readQueued?.(agentId) ?? registry.get(agentId);
  }

  private buildCreateOpening(params: {
    restoringRecord: boolean;
    purpose: "interactive" | "history";
    existingRecord: StoredAgentRecord | null | undefined;
    options: CreateAgentOptions & Partial<RestoreAgentFromRecordOptions>;
    storedConfig: AgentSessionConfig;
  }) {
    const { restoringRecord, purpose, existingRecord, options, storedConfig } = params;
    const restoredTitle = restoringRecord ? existingRecord?.title : undefined;
    const restoredLabels = restoringRecord ? existingRecord?.labels : undefined;
    return {
      reason: restoringRecord ? ("resume" as const) : ("create" as const),
      purpose,
      workspaceId: options.workspaceId ?? null,
      title: restoredTitle ?? options.initialTitle ?? storedConfig.title ?? null,
      labels: restoredLabels ?? options.labels ?? {},
      toolAccess: factoryOpeningToolAccess(storedConfig),
    };
  }

  private async resolveCreateParent(
    options: CreateAgentOptions,
    restoringRecord: boolean,
  ): Promise<ActiveManagedAgent | StoredAgentRecord | undefined> {
    const parentId = options.labels?.[PARENT_AGENT_ID_LABEL];
    if (!parentId) return undefined;
    const liveParent = this.agents.get(parentId);
    if (liveParent) return liveParent;
    if (!restoringRecord) return undefined;
    return (await this.registry?.get(parentId)) ?? undefined;
  }

  private buildCreateRegistrationOptions(
    options: CreateAgentOptions & Partial<RestoreAgentFromRecordOptions>,
    restoringRecord: boolean,
    existingRecord?: StoredAgentRecord | null,
  ) {
    const base = {
      labels: options.labels ?? (restoringRecord ? existingRecord?.labels : undefined),
      initialTitle: options.initialTitle,
      workspaceId: options.workspaceId,
      owner: options.owner,
      workerGovernance: options.workerGovernance,
      // The authenticated creating agent, passed by create_agent; never read from labels (#659).
      createdByAgentId: options.createdByAgentId ?? undefined,
      launchEnv: options.env ? { ...options.env } : undefined,
    };
    if (!restoringRecord) {
      return {
        ...base,
        inheritWorkerNodes: true,
        launchCallerAgentId: options.launchCallerAgentId,
        historyPrimed: true,
      };
    }
    return {
      ...base,
      createdAt: options.createdAt,
      updatedAt: options.updatedAt,
      lastUserMessageAt: options.lastUserMessageAt,
      attention: options.attention,
      lastUsage: options.lastUsage,
      restoring: true,
    };
  }

  private async prepareCreateConfig(params: {
    config: AgentSessionConfig;
    resolvedAgentId: string;
    options: CreateAgentOptions & Partial<RestoreAgentFromRecordOptions>;
    restoringRecord: boolean;
  }) {
    let { config, options } = params;
    const { resolvedAgentId, restoringRecord } = params;
    if (!restoringRecord) {
      ({ config, options } = await this.applyCreatePluginDefaults(config, options));
    }
    const existingRecord = await this.readQueuedStoredRecord(resolvedAgentId);
    this.assertNotControllerManaged(resolvedAgentId, existingRecord ?? undefined);
    this.checkFactoryWorkspace(resolvedAgentId, options.workspaceId);
    if (this.needsFactoryConfig(resolvedAgentId, config)) {
      config = await this.bindFactoryCreateConfig(config, resolvedAgentId, options.workspaceId);
    }
    const delivery = await this.deliveryCreationAdmission(
      resolvedAgentId,
      config,
      options.workspaceId,
    );
    if ((await this.readStoredToolAccess(resolvedAgentId)) === "none") {
      config = { ...config, toolAccess: "none" };
    }
    if (!restoringRecord) {
      config = this.enforceMigratedDevApprovalMode(config, options.labels);
      if (!delivery?.restoreUnstarted) await this.deleteAgentState(resolvedAgentId);
    }
    const purpose =
      restoringRecord && existingRecord?.archivedAt
        ? ("history" as const)
        : ("interactive" as const);
    return { config, options, existingRecord, delivery, purpose };
  }

  private async openCreatedSession(params: {
    resolvedAgentId: string;
    client: AgentClient;
    providerLaunchConfig: AgentSessionConfig;
    launchContext: AgentLaunchContext;
    createOptions: AgentCreateSessionOptions | undefined;
    delivery:
      | {
          agentId: string;
          authorize(): Promise<boolean>;
          restoreUnstarted?: "claude" | "hosted";
        }
      | undefined;
  }): Promise<AgentSession> {
    const {
      resolvedAgentId,
      client,
      providerLaunchConfig,
      launchContext,
      createOptions,
      delivery,
    } = params;
    if (delivery) {
      await this.admitDeliveryProviderCall(resolvedAgentId, delivery.authorize);
    }
    if (delivery?.restoreUnstarted === "hosted") {
      return this.attachFactoryDelivery(
        resolvedAgentId,
        client,
        providerLaunchConfig,
        launchContext,
      );
    }
    return client.createSession(providerLaunchConfig, launchContext, createOptions);
  }

  private async createAgentInternal(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions & Partial<RestoreAgentFromRecordOptions>,
    mode?: { restoringRecord: boolean },
  ): Promise<ManagedAgent> {
    const restoringRecord = mode?.restoringRecord === true;
    // The owner turns the delete check off in a thread that exists; no new one starts without it.
    if (!restoringRecord && config.deleteCheckOff) {
      config = { ...config };
      delete config.deleteCheckOff;
    }
    this.assertAcceptingAgentRegistrations();
    if (!restoringRecord) {
      await this.assertCreateWorkspaceActive(config, options);
    }
    const assertInternalBindings = await this.admitInternalAgent(config);
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      restoringRecord ? "restoreAgentFromRecord" : "createAgent",
    );
    const prepared = await this.prepareCreateConfig({
      config,
      resolvedAgentId,
      options,
      restoringRecord,
    });
    this.assertAcceptingAgentRegistrations();
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      prepared.config,
      resolvedAgentId,
      {
        env: prepared.options.env,
        purpose: prepared.purpose,
        workspaceId: prepared.options.workspaceId,
      },
    );
    this.assertAcceptingAgentRegistrations();
    if (prepared.purpose !== "history") {
      this.requireEnabledProvider(storedConfig.provider);
    }
    const client = await this.requireAvailableClient({
      provider: storedConfig.provider,
    });
    this.assertAcceptingAgentRegistrations();
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      prepared.options.env,
      this.buildCreateOpening({
        restoringRecord,
        purpose: prepared.purpose,
        existingRecord: prepared.existingRecord,
        options: prepared.options,
        storedConfig,
      }),
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const createOptions = this.buildCreateSessionOptions(prepared.options);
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
    const session = await this.openCreatedSession({
      resolvedAgentId,
      client,
      providerLaunchConfig,
      launchContext,
      createOptions,
      delivery: prepared.delivery,
    });
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const parent = await this.resolveCreateParent(prepared.options, restoringRecord);
    // A latch that landed while this worker was starting.
    const pausedAt = inheritedQuotaPause(parent, storedConfig.provider);
    if (pausedAt) storedConfig.quotaPausedAt = pausedAt;
    const registerOptions = this.buildCreateRegistrationOptions(
      prepared.options,
      restoringRecord,
      prepared.existingRecord,
    );
    const agent = restoringRecord
      ? await this.registerSession(session, storedConfig, resolvedAgentId, registerOptions)
      : await this.registerCreatedSession(session, storedConfig, resolvedAgentId, registerOptions);
    if (!restoringRecord) await this.maybeAppendMigratedDevContinueNotice(resolvedAgentId);
    if (!restoringRecord && !agent.internal) {
      this.pluginLifecycle?.emit("agent.create.after", {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
      });
    }
    return agent;
  }

  private async assertCreateWorkspaceActive(
    config: AgentSessionConfig,
    options: CreateAgentOptions,
  ): Promise<void> {
    if (options.workspaceId && !config.internal) {
      await this.assertWorkspaceActive(options.workspaceId);
    }
  }

  private async registerCreatedSession(
    session: AgentSession,
    storedConfig: AgentSessionConfig,
    resolvedAgentId: string,
    registerOptions: Parameters<AgentManager["registerSession"]>[3],
  ): Promise<ManagedAgent> {
    const workspaceId = registerOptions?.workspaceId;
    const shouldGuardWorkspace = Boolean(workspaceId && !storedConfig.internal);
    const registerWithWorkspaceGuard = async (): Promise<ManagedAgent> => {
      if (shouldGuardWorkspace) {
        try {
          await this.assertWorkspaceActive(workspaceId);
        } catch (error) {
          this.paseoToolPolicies.delete(resolvedAgentId);
          this.detachPluginTools(resolvedAgentId);
          await this.closeUnregisteredSession(session);
          throw error;
        }
      }
      return this.registerSession(session, storedConfig, resolvedAgentId, registerOptions);
    };
    if (shouldGuardWorkspace && workspaceId && this.workspaceLock) {
      return this.workspaceLock.withLock(workspaceId, registerWithWorkspaceGuard);
    }
    return registerWithWorkspaceGuard();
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
    stored: StoredAgentRecord | null,
  ): Promise<void> {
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

  private async applyInheritedParentQuotaPause(
    mergedConfig: AgentSessionConfig,
    provider: AgentProvider,
    labels?: Record<string, string>,
  ): Promise<void> {
    const parentId = labels?.[PARENT_AGENT_ID_LABEL];
    if (!parentId) return;
    const parent = this.agents.get(parentId) ?? (await this.registry?.get(parentId));
    const pausedAt = inheritedQuotaPause(parent, provider);
    if (pausedAt) mergedConfig.quotaPausedAt = pausedAt;
  }

  private resolveResumePurposeOptions(
    record: { archivedAt?: unknown } | null,
    resumeOptions?: AgentResumeSessionOptions,
  ): {
    currentResumeOptions: AgentResumeSessionOptions | undefined;
    purpose: "history" | "interactive";
  } {
    const currentResumeOptions = record
      ? { purpose: record.archivedAt ? ("history" as const) : ("interactive" as const) }
      : resumeOptions;
    return { currentResumeOptions, purpose: currentResumeOptions?.purpose ?? "interactive" };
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
    const unpinRetainedTimeline = this.pinRetainedTimeline(resolvedAgentId);
    try {
      handle = await this.followNativeCopy(handle, resolvedAgentId);
      // A handle's metadata can come from a client's resume request as a free-form record. It
      // never decides which Nodes a thread may use: that comes only from the thread's stored
      // record or from server-built overrides, both of which were validated and pinned when the
      // Nodes were attached. Node fields in the metadata are dropped here.
      const {
        nodePolicy: _metadataPolicy,
        nodeSelectionAtCreate: _metadataNodeSelection,
        attachedNodeIds: _metadataNodeIds,
        attachedNodeFingerprints: _metadataNodePins,
        primaryNodeId: _metadataPrimaryNode,
        hostExcluded: _metadataHostExcluded,
        ...metadata
      } = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      // A queued archive or restore may have changed the record the loader originally read.
      const record = await this.readQueuedStoredRecord(resolvedAgentId);
      await this.assertOrdinaryResume(handle, resolvedAgentId, [metadata, overrides], record);
      const mergedConfig = {
        ...metadata,
        ...overrides,
        provider: handle.provider,
      } as AgentSessionConfig;
      // Only the thread's own record says that the owner turned its delete check off. The metadata is
      // free-form, and may hold a mark that has ended since.
      mergedConfig.deleteCheckOff = record?.config?.deleteCheckOff;
      const parentId = options?.labels?.[PARENT_AGENT_ID_LABEL];
      await this.applyInheritedParentQuotaPause(mergedConfig, handle.provider, options?.labels);
      // Decide residency before preparing config: an archived agent's working directory may be gone.
      const { currentResumeOptions, purpose } = this.resolveResumePurposeOptions(
        record,
        resumeOptions,
      );
      reconcileArchivedImportResume({
        config: mergedConfig,
        record,
        requestedPurpose: resumeOptions?.purpose,
      });
      // The stored record is the authority on which Nodes a thread may use. The config assembled
      // above comes from the provider's session metadata and the loader's overrides: neither
      // carries the binding for most providers, and where the metadata does, it is the binding
      // from when the session was first created, before any later attach or detach.
      if (record?.config) {
        delete mergedConfig.nodePolicy;
        delete mergedConfig.nodeSelectionAtCreate;
        delete mergedConfig.attachedNodeIds;
        delete mergedConfig.attachedNodeFingerprints;
        delete mergedConfig.primaryNodeId;
        delete mergedConfig.hostExcluded;
        restoreNodeBinding(mergedConfig, record.config);
      }
      // S-e: Narrow unloaded/stored child threads against their ancestor chain's current
      // attachedNodeIds at restore time so detached nodes are never regained on resume.
      await this.narrowChildNodesAgainstAncestors(resolvedAgentId, mergedConfig, parentId, record);
      this.applyInteractiveMigratedDevMode(
        mergedConfig,
        purpose,
        record?.labels ?? options?.labels,
      );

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
      return await this.registerSession(session, storedConfig, resolvedAgentId, {
        ...options,
        labels: options?.labels ?? record?.labels,
        launchEnv,
        persistence: handle,
        restoring: true,
      });
    } finally {
      unpinRetainedTimeline();
    }
  }

  importProviderSession(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
    /** A thread brought in from a folder starts held, in the hold's asking mode. */
    importHold?: ImportHold;
    /** False to continue on the account's default model and level, not the recorded ones. */
    useRecordedSettings?: boolean;
  }): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(this.importProviderSessionInternal(input));
  }

  private async importProviderSessionInternal(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
    importHold?: ImportHold;
    useRecordedSettings?: boolean;
  }): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    await this.assertWorkspaceActive(input.workspaceId);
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
    // A held thread is held from its first moment: the provider launches it in the hold's mode,
    // and the stored config carries the hold before anything can prompt it.
    const hold = input.importHold
      ? { importHold: { ...input.importHold }, modeId: input.importHold.modeId }
      : {};
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      {
        provider: input.provider,
        cwd: input.cwd,
        model: fallbackModelId,
        ...hold,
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
        // check; only what the catalog advertises is applied. Without this, none are read.
        ...(input.useRecordedSettings === false
          ? {}
          : {
              resolveConversationSettings: (reading: ConversationSettingsReading) =>
                this.resolveImportedConversationSettings(client, input.cwd, reading, models),
            }),
      },
    );
    await this.requireExternalMcpSupport(imported.session, providerLaunchConfig, launchContext);
    let handedToRegistration = false;
    try {
      const importedConfig = {
        ...(await this.normalizeConfig(stripInternalPaseoMcpServer(imported.config), {
          resolveDefaultModel: imported.conversationSettings === undefined,
        })),
        // Whatever the provider or its recorded settings say, a held thread keeps the hold's mode.
        ...hold,
      };
      const timelineRows = buildImportedTimelineRows(imported.timeline);
      const initialTitle = resolveImportedAgentTitle(importedConfig, timelineRows);

      handedToRegistration = true;
      let agent: ManagedAgent;
      try {
        agent = await this.registerCreatedSession(
          imported.session,
          importedConfig,
          resolvedAgentId,
          {
            labels: input.labels,
            workspaceId: input.workspaceId,
            timelineRows,
            timelineNextSeq: timelineRows.length + 1,
            persistence: imported.persistence,
            historyPrimed: true,
            initialTitle,
            publishWhenReady: true,
          },
        );
      } catch (error) {
        await this.forgetFailedImport(resolvedAgentId, imported.session);
        throw error;
      }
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

  /**
   * Moves a thread to another workspace on the folder it already works in. It stays the same
   * thread, so everything kept under its id stays attached, and its provider session is not
   * touched: a thread can move while its turn runs.
   */
  withAgentMove<T>(
    agentId: string,
    operation: (moveAgent: (move: AgentMove) => Promise<AgentMoveResult>) => Promise<T>,
  ): Promise<T> {
    return this.runLifecycleMutation(agentId, () =>
      operation((move) => this.moveAgentUnlocked(agentId, move)),
    );
  }

  private async moveAgentUnlocked(agentId: string, move: AgentMove): Promise<AgentMoveResult> {
    const registry = this.requireRegistry();
    const live = this.agents.get(agentId);
    const record = await registry.get(agentId);
    const source = live ?? record;
    if (!source || source.internal)
      throw new AgentMoveRefusal("not-found", "This thread no longer exists.");
    this.assertMovable(source, record, move);
    const moved = moveResult(source, move);
    if (live) {
      await this.assertControllerSettled(live);
      const previousWorkspaceId = live.workspaceId;
      const previousLabels = live.labels;
      const previousUpdatedAt = live.updatedAt;
      live.workspaceId = move.to.workspaceId;
      live.labels = applyLabelPatch(previousLabels, moveHistory(move));
      const moveUpdatedAt = this.touchUpdatedAt(live);
      try {
        await this.persistSnapshot(live);
      } catch (error) {
        live.workspaceId = previousWorkspaceId;
        live.labels = previousLabels;
        if (live.updatedAt === moveUpdatedAt) live.updatedAt = previousUpdatedAt;
        throw error;
      }
      this.emitState(live, { persist: false });
      this.announceMove(movedEvent(moved, null));
      return moved;
    }
    if (!record) throw new AgentMoveRefusal("not-found", "This thread no longer exists.");
    const stored: StoredAgentRecord = {
      ...record,
      workspaceId: move.to.workspaceId,
      labels: applyLabelPatch(record.labels, moveHistory(move)),
      updatedAt: this.nextStoredUpdatedAt(record),
    };
    await registry.upsert(stored);
    this.announceMove(movedEvent(moved, stored));
    return moved;
  }

  private readonly moveListeners = new Set<(event: AgentMovedEvent) => void>();

  /** Hears every thread move, loaded or not. Returns the function that stops listening. */
  onAgentMoved(listener: (event: AgentMovedEvent) => void): () => void {
    this.moveListeners.add(listener);
    return () => {
      this.moveListeners.delete(listener);
    };
  }

  private announceMove(event: AgentMovedEvent): void {
    for (const listener of this.moveListeners) listener(event);
  }

  private assertMovable(
    source: Pick<StoredAgentRecord, "id" | "workspaceId" | "cwd" | "owner">,
    record: StoredAgentRecord | null,
    move: AgentMove,
  ): void {
    if (record?.archivedAt)
      throw new AgentMoveRefusal("archived", "Restore this thread before moving it.");
    if (this.factoryProjects.has(source.id) || record?.factoryRunnerProjectId !== undefined)
      throw new AgentMoveRefusal("managed", "Factory manages this thread, so it cannot be moved.");
    // Stopping an execution archives the workspace its thread lives in at that moment.
    const runByAnExecution =
      source.owner !== undefined ||
      record?.owner !== undefined ||
      record?.config?.controllerExecutionId !== undefined ||
      this.agents.get(source.id)?.config.controllerExecutionId !== undefined;
    if (runByAnExecution)
      throw new AgentMoveRefusal(
        "managed",
        "An execution manages this thread and its workspace, so it cannot be moved.",
      );
    if (source.workspaceId !== move.from)
      throw new AgentMoveRefusal(
        "changed",
        "This thread was moved by another request. Nothing was changed.",
      );
    if (move.from === move.to.workspaceId)
      throw new AgentMoveRefusal("same-workspace", "This thread already lives in that workspace.");
    if (!areEquivalentPaths(source.cwd, move.to.cwd))
      throw new AgentMoveRefusal(
        "different-folder",
        "That workspace uses another folder. A thread can move only between workspaces on the folder it works in.",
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

  private async prepareReload(agentId: string, recovery?: PendingForegroundRun) {
    this.assertAcceptingAgentRegistrations();
    let existing = this.requireSessionAgent(agentId);
    await this.assertFactoryReloadHasHandle(existing);

    if (recovery && this.runs.getRun(agentId) !== recovery) throw new Error("Rewind already ended");
    if (!recovery && this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "reload");
      existing = this.requireSessionAgent(agentId);
    }
    return existing;
  }

  private async reloadAgentSessionInternal(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options: { rehydrateFromDisk?: boolean; recoveringRewind?: PendingForegroundRun } = {},
  ): Promise<ManagedAgent> {
    const unpinRetainedTimeline = this.pinRetainedTimeline(agentId);
    try {
      const recovery = options.recoveringRewind;
      const existing = await this.prepareReload(agentId, recovery);
      const rehydrateFromDisk = options.rehydrateFromDisk ?? false;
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
        Object.keys(stripInternalPaseoMcpServer(providerLaunchConfig).mcpServers ?? {}).length >
          0 &&
        existing.session.capabilities.supportsMcpServers !== true
      ) {
        throw this.unsupportedMcpError(providerLaunchConfig, launchContext);
      }

      let session: AgentSession | undefined;
      let closedExisting: ManagedAgentClosed | undefined;
      let handedToRegistration = false;
      try {
        closedExisting = await this.closeSessionForReload(existing, recovery);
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
          this.closedRetainedNativeOrder.delete(agentId);
          this.timelineStore.delete(agentId);
          for (const event of this.providerSubagents.deleteParent(agentId)) {
            this.dispatch({ type: "provider_subagent", event });
          }
        }

        // Preserve existing labels and timeline during reload.
        handedToRegistration = true;
        return await this.registerSession(session, storedConfig, agentId, {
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
        this.reportReloadFailure(existing, closedExisting, error, recovery);
        throw error;
      } finally {
        if (!handedToRegistration) {
          if (!recovery || closedExisting) this.detachPluginTools(agentId);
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
    } finally {
      unpinRetainedTimeline();
    }
  }

  private async closeSessionForReload(
    existing: ActiveManagedAgent,
    recovery?: PendingForegroundRun,
  ) {
    const agentId = existing.id;
    // A persisted thread can have only one writer, even when its turn is idle.
    await this.closeReloadedSession(existing.session, agentId);
    await this.drainSessionEvents(agentId);
    if (!recovery) this.cancelRunningProviderSubagents(agentId);
    const closedExisting = this.prepareAgentForClosure(existing, "agent reloaded");
    await this.persistSnapshot(closedExisting);
    if (recovery && !this.rewindControls.get(recovery)?.published) {
      closedExisting.rewindNotice = this.stopNotice(existing);
    }
    return closedExisting;
  }

  private reportReloadFailure(
    existing: ActiveManagedAgent,
    closedExisting: ManagedAgentClosed | undefined,
    error: unknown,
    recovery?: PendingForegroundRun,
  ) {
    const agentId = existing.id;
    // A Stop timeout is retryable. Never fail the thread.
    if (recovery) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
        this.recordClosedRetainedTimeline(closedExisting);
      }
      return;
    }
    if (closedExisting) {
      this.emitClosedAgent(closedExisting, { persist: false });
      this.recordClosedRetainedTimeline(closedExisting);
      void this.safeHandleSupervisorUnavailable(
        agentId,
        "Supervisor thread closed; auto-promoted.",
      );
    } else if (this.agents.get(agentId) === existing) {
      existing.lifecycle = "error";
      existing.lastError = error instanceof Error ? error.message : String(error);
      this.emitState(existing);
      void this.safeHandleSupervisorUnavailable(agentId, "Supervisor hit an error; auto-promoted.");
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
    const replay = await this.collectHistoryReplay(record, events, { passive: true });
    for (const event of replay.children) onProviderSubagent?.(event);
    const parsedCreatedAt = Date.parse(record.createdAt);
    const fallbackTimestamp = Number.isNaN(parsedCreatedAt)
      ? record.createdAt
      : new Date(parsedCreatedAt).toISOString();
    return this.buildReplayTimelineRows(replay.timeline, fallbackTimestamp, record.tasks).rows;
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

  /** Coordinator requests, stored-thread rescues and source preconditions recheck the source; app switches do not. */
  private async recheckProfileSwitchSource(
    agentId: string,
    input: AgentProfileSwitchPreviewInput &
      Partial<Pick<AgentProfileSwitchInput, "preservedSettings" | "assertSourceSettings">>,
    expectedSource: NonNullable<AgentProfileSwitchInput["expectedSource"]>,
    existing: ManagedAgent | undefined,
  ): Promise<void> {
    input.assertSourceSettings?.();
    if (
      input.expectedSource === undefined &&
      input.validateScope === undefined &&
      input.storedSource === undefined &&
      input.preservedSettings === undefined
    ) {
      return;
    }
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
    const config = carryImportHold(input.config, source.config);
    this.assertHeldSwitchAllowed(agentId, source.config, config);
    this.requireEnabledProvider(config.provider);
    const client = await this.requireAvailableClient({ provider: config.provider });
    if (config.importHold) await this.assertHeldSwitchTarget(client, config);
    const targetConfig: AgentSessionConfig = { ...config };
    if (targetConfig.provider !== source.config.provider) delete targetConfig.defaultModelId;
    targetConfig.deleteCheckOff = carryDeleteCheckOff(source.config, targetConfig, {
      sameClaudeFamily: [source.config.provider, targetConfig.provider].every(
        (provider) => this.resolveProviderFamily(provider) === CLAUDE_PROVIDER_FAMILY,
      ),
    });
    this.applyInteractiveMigratedDevMode(targetConfig, "interactive", source.labels);
    const prepared = await this.prepareSessionConfig(targetConfig, agentId);
    if (input.preservedSettings) {
      await this.validateProfileSwitchSettings(
        expectedSource.config.provider,
        input.preservedSettings,
        prepared.storedConfig,
        client,
        {
          sourceConfig: expectedSource.config,
          sourcePersistenceProvider:
            input.crossProviderRescue?.sourcePersistenceProvider ??
            input.storedSource?.record.persistence?.provider,
          sourceModel: expectedSource.config.model ?? expectedSource.runtimeInfo?.model,
          explicitTargetSelected: input.crossProviderRescue?.explicitTargetSelected,
          sharedProviders: input.crossProviderRescue?.sharedProviders,
        },
      );
    }
    await this.checkProfileSwitchScope(input, expectedSource);
    await this.recheckProfileSwitchSource(agentId, input, expectedSource, existing);
    return { existing, source, client, expectedSource, ...prepared };
  }

  /**
   * A held thread moves to another account only for the owner's own app, so its text goes to no
   * service he did not pick. Every switch passes here: the socket, agent tools, the command-line
   * tool, the account order and usage-limit moves. Starting a fresh session on the same account
   * (a lost conversation) is not a move.
   */
  private assertHeldSwitchAllowed(
    agentId: string,
    from: AgentSessionConfig,
    to: AgentSessionConfig,
  ): void {
    if (!from.importHold || to.provider === from.provider) return;
    if (this.unusedOwnerPermit(agentId)) return;
    throw new ProfileSwitchError(
      "This thread was brought in from outside Vorteo and is held. Only the owner's own app can move it to another account until the hold is lifted.",
    );
  }

  /** A held thread switches only to an account that can keep asking before it acts. */
  private async assertHeldSwitchTarget(client: AgentClient, target: AgentSessionConfig) {
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: target.cwd,
      force: false,
    });
    if (!catalog.modes.some((mode) => mode.id === target.importHold?.modeId)) {
      throw new ProfileSwitchError(
        "Incompatible target: this thread was brought in from outside Vorteo and must keep asking before it acts.",
        "incompatible-target",
      );
    }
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

  async isProviderUnavailable(provider: AgentProvider): Promise<boolean> {
    if (this.providerEnabled.get(provider) === false || this.isProviderOutOfUse(provider)) {
      return true;
    }
    if (!this.clients.has(provider)) {
      return true;
    }
    return !(await this.getProviderAvailability(provider)).available;
  }

  resolveStoredProviderFamily(
    provider: AgentProvider,
    rescueContext?: Pick<
      CrossProviderRescueContext,
      "sourceConfig" | "sourcePersistenceProvider" | "sharedProviders"
    >,
  ): AgentProvider | null {
    return resolveStoredFamily({
      provider,
      resolveRegisteredFamily: (id) => this.resolveProviderFamily(id),
      sharedProviders:
        rescueContext?.sharedProviders ?? this.getSharedProviderConfig?.()?.providers,
      persistenceProvider: rescueContext?.sourcePersistenceProvider,
      profileProviderType: rescueContext?.sourceConfig?.profileLaunch?.providerType,
      profileProvider: rescueContext?.sourceConfig?.profileLaunch?.profile?.provider,
    });
  }

  private async prepareCrossProviderRescueTarget(input: {
    sourceProvider: AgentProvider;
    target: AgentSessionConfig;
    client?: AgentClient;
    rescueContext?: CrossProviderRescueContext;
  }): Promise<{
    sourceFamily: AgentProvider;
    targetFamily: AgentProvider;
    client: AgentClient;
    catalog: Awaited<ReturnType<AgentClient["fetchCatalog"]>>;
    model: AgentModelDefinition;
    supportedFeatures: AgentFeature[];
  }> {
    const sourceProviderUnavailable = await this.isProviderUnavailable(input.sourceProvider);
    const eligibility = evaluateCrossProviderRescueEligibility({
      sourceConfig: input.rescueContext?.sourceConfig,
      sourceProviderUnavailable,
    });
    if (!eligibility.eligible) {
      throw new ProfileSwitchError(
        "Incompatible target: permission and feature preservation across providers cannot be established.",
        "incompatible-target",
      );
    }
    if (!input.rescueContext?.explicitTargetSelected) {
      throw new ProfileSwitchError(
        "Incompatible target: cross-provider rescue requires an explicit target profileId or provider/model.",
        "incompatible-target",
      );
    }
    const sourceFamily = this.resolveStoredProviderFamily(
      input.sourceProvider,
      input.rescueContext,
    );
    const targetFamily = this.resolveStoredProviderFamily(input.target.provider, {
      sharedProviders: input.rescueContext?.sharedProviders,
    });
    if (!sourceFamily || !targetFamily) {
      throw new ProfileSwitchError(
        "Incompatible target: permission and feature preservation across providers cannot be established.",
        "incompatible-target",
      );
    }
    if (!input.target.model) {
      throw new ProfileSwitchError(
        "Incompatible target: cross-provider rescue requires an explicit target model or a profile with a model.",
        "incompatible-target",
      );
    }
    const client =
      input.client ?? (await this.requireAvailableClient({ provider: input.target.provider }));
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: input.target.cwd,
      force: false,
      providerOptions: input.target.providerOptions,
    });
    const model = findAgentModel(catalog.models, input.target.model);
    if (!model) {
      throw new ProfileSwitchError(
        "Incompatible target: the model is not advertised.",
        "incompatible-target",
      );
    }
    const supportedFeatures = (await client.listFeatures?.(input.target)) ?? [];
    return { sourceFamily, targetFamily, client, catalog, model, supportedFeatures };
  }

  private resolveCrossProviderThinkingOption(
    model: AgentModelDefinition,
    explicitTargetThinking: string | undefined,
    preservedThinking: string | undefined,
  ): string | undefined {
    const supported = model.thinkingOptions ?? [];
    if (explicitTargetThinking) {
      if (!supported.some((option) => option.id === explicitTargetThinking)) {
        throw new ProfileSwitchError(
          "Incompatible target: the requested thinking option is not advertised for this model.",
          "incompatible-target",
        );
      }
      return explicitTargetThinking;
    }
    if (preservedThinking && supported.some((option) => option.id === preservedThinking)) {
      return preservedThinking;
    }
    return undefined;
  }

  async resolveCrossProviderRescueSettings(input: {
    sourceProvider: AgentProvider;
    preserved: NonNullable<AgentProfileSwitchInput["preservedSettings"]>;
    target: AgentSessionConfig;
    targetProfileModeId?: string;
    targetProfileThinkingOptionId?: string;
    targetProfileFeatureValues?: AgentSessionConfig["featureValues"];
    rescueContext?: CrossProviderRescueContext;
  }): Promise<NonNullable<AgentProfileSwitchInput["preservedSettings"]>> {
    const prepared = await this.prepareCrossProviderRescueTarget({
      sourceProvider: input.sourceProvider,
      target: input.target,
      rescueContext: input.rescueContext,
    });
    try {
      const mode = resolveCrossProviderMode({
        sourceFamily: prepared.sourceFamily,
        sourceModeId: input.preserved.modeId,
        targetFamily: prepared.targetFamily,
        requestedTargetModeId: input.targetProfileModeId,
        targetCatalogModes: prepared.catalog.modes,
      });
      const thinkingOptionId = this.resolveCrossProviderThinkingOption(
        prepared.model,
        input.targetProfileThinkingOptionId,
        input.preserved.thinkingOptionId,
      );
      const featureValues = resolveCrossProviderFeatures({
        sourceFamily: prepared.sourceFamily,
        sourceFeatureValues: input.preserved.featureValues,
        targetProfileFeatureValues: input.targetProfileFeatureValues,
        targetSupportedFeatures: prepared.supportedFeatures,
        sourceIsUnattended: mode.isUnattended,
      });
      return {
        modeId: mode.modeId,
        thinkingOptionId,
        featureValues,
      };
    } catch (error) {
      if (error instanceof CrossProviderRescueError) {
        throw new ProfileSwitchError(error.message, error.code);
      }
      throw error;
    }
  }

  private async validateCrossProviderRescueSettings(
    sourceProvider: AgentProvider,
    preserved: NonNullable<AgentProfileSwitchInput["preservedSettings"]>,
    target: AgentSessionConfig,
    client: AgentClient | undefined,
    rescueContext: CrossProviderRescueContext | undefined,
  ): Promise<void> {
    const prepared = await this.prepareCrossProviderRescueTarget({
      sourceProvider,
      target,
      client,
      rescueContext,
    });
    try {
      const mode = resolveCrossProviderMode({
        sourceFamily: prepared.sourceFamily,
        sourceModeId: preserved.modeId,
        targetFamily: prepared.targetFamily,
        requestedTargetModeId: target.modeId,
        targetCatalogModes: prepared.catalog.modes,
      });
      if (
        target.thinkingOptionId &&
        !prepared.model.thinkingOptions?.some((option) => option.id === target.thinkingOptionId)
      ) {
        throw new ProfileSwitchError(
          "Incompatible target: the preserved thinking option is not advertised for this model.",
          "incompatible-target",
        );
      }
      const expectedFeatures = resolveCrossProviderFeatures({
        sourceFamily: prepared.sourceFamily,
        sourceFeatureValues: preserved.featureValues,
        targetProfileFeatureValues: target.featureValues,
        targetSupportedFeatures: prepared.supportedFeatures,
        sourceIsUnattended: mode.isUnattended,
      });
      this.assertSupportedFeatureValues(target.featureValues, prepared.supportedFeatures);
      const actualFeatures = Object.fromEntries(
        Object.entries(target.featureValues ?? {}).filter(
          ([, value]) => value !== undefined && value !== null,
        ),
      );
      if (!isDeepStrictEqual(actualFeatures, expectedFeatures)) {
        throw new ProfileSwitchError(
          "Incompatible target: target features do not satisfy fail-closed cross-provider guards.",
          "incompatible-target",
        );
      }
    } catch (error) {
      if (error instanceof CrossProviderRescueError) {
        throw new ProfileSwitchError(error.message, error.code);
      }
      throw error;
    }
  }

  private assertSupportedFeatureValues(
    featureValues: AgentSessionConfig["featureValues"],
    supportedFeatures: readonly AgentFeature[],
  ): void {
    for (const [id, value] of Object.entries(featureValues ?? {})) {
      if (isInactiveFeatureValue(value)) continue;
      const feature = supportedFeatures.find((candidate) => candidate.id === id);
      if (!offersFeatureValue(feature, value)) throw unsupportedFeatureError(id, value);
    }
  }

  /**
   * Fits a thread's feature values to the account it moves to, within one provider family, by
   * the one rule in profile-switch/supported-settings.ts. Refuses when a feature may not be
   * dropped.
   */
  async reconcileAccountMoveFeatures(
    target: AgentSessionConfig,
    sourceFeatureValues: AgentSessionConfig["featureValues"],
    options: { strict?: boolean; sourceFeatures: readonly AgentFeature[] },
  ): Promise<{ featureValues: Record<string, boolean | string>; notKept: SettingNotKept[] }> {
    // The validation that follows every fit checks availability; do not probe the provider twice.
    const client = this.requireClient(target.provider);
    const fitted = fitFeatureValues({
      values: sourceFeatureValues,
      sourceFeatures: options.sourceFeatures,
      offered: await listOfferedFeatures(client, target),
      strict: options.strict,
    });
    if (fitted.refusal)
      throw new ProfileSwitchError(featureRefusalMessage(fitted.refusal), "incompatible-target");
    return { featureValues: fitted.featureValues, notKept: fitted.notKept };
  }

  /** The modes, thinking levels and features the target account offers for the model it will run. */
  async readSwitchTargetOffer(target: AgentSessionConfig): Promise<SwitchTargetOffer> {
    const client = await this.requireAvailableClient({ provider: target.provider });
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: target.cwd,
      force: false,
      providerOptions: target.providerOptions,
    });
    const model = target.model
      ? findAgentModel(catalog.models, target.model)
      : catalog.models.find((candidate) => candidate.isDefault);
    return {
      modes: catalog.modes,
      thinkingOptions: model?.thinkingOptions ?? [],
      features: await listOfferedFeatures(client, target),
    };
  }

  /** Resolves to true when the thread keeps a model the target does not list. */
  async validateProfileSwitchSettings(
    sourceProvider: AgentProvider,
    preserved: NonNullable<AgentProfileSwitchInput["preservedSettings"]>,
    target: AgentSessionConfig,
    client?: AgentClient,
    rescueContext?: CrossProviderRescueContext,
  ): Promise<boolean> {
    const sourceFamily = this.resolveStoredProviderFamily(sourceProvider, rescueContext);
    const targetFamily = this.resolveStoredProviderFamily(target.provider, {
      sharedProviders: rescueContext?.sharedProviders,
    });
    if (sourceProvider !== target.provider && (!sourceFamily || sourceFamily !== targetFamily)) {
      await this.validateCrossProviderRescueSettings(
        sourceProvider,
        preserved,
        target,
        client,
        rescueContext,
      );
      return false;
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
    const { model, kept } = await this.resolveSwitchModel(
      sourceProvider,
      preserved,
      target,
      catalog.models,
      rescueContext,
    );
    // A dropped model's level goes along too: no list says which it has, and it runs at this one.
    if (
      target.thinkingOptionId &&
      (model || !kept) &&
      !model?.thinkingOptions?.some((option) => option.id === target.thinkingOptionId)
    ) {
      throw new ProfileSwitchError(
        "Incompatible target: the preserved thinking option is not advertised for this model.",
        "incompatible-target",
      );
    }
    await this.validateProfileSwitchFeatures(target, client, kept ? {} : preserved);
    return kept;
  }

  /** The target's entry for the model, and whether the thread keeps it though it is unlisted. */
  private async resolveSwitchModel(
    sourceProvider: AgentProvider,
    preserved: NonNullable<AgentProfileSwitchInput["preservedSettings"]>,
    target: AgentSessionConfig,
    models: AgentModelDefinition[],
    context: CrossProviderRescueContext | undefined,
  ): Promise<{ model: AgentModelDefinition | undefined; kept: boolean }> {
    if (!target.model)
      return { model: models.find((candidate) => candidate.isDefault), kept: false };
    const model = findAgentModel(models, target.model);
    if (model) return { model, kept: false };
    if (
      preserved.fromNamedProfile ||
      !(await this.keepsUnlistedModel(sourceProvider, target, models, context))
    )
      throw new ProfileSwitchError(
        "Incompatible target: the model is not advertised.",
        "incompatible-target",
      );
    return { model: findAgentModel(models, withoutReleaseDate(target.model)), kept: true };
  }

  private async keepsUnlistedModel(
    sourceProvider: AgentProvider,
    target: AgentSessionConfig,
    targetModels: AgentModelDefinition[],
    context: CrossProviderRescueContext | undefined,
  ): Promise<boolean> {
    const client = this.clients.get(sourceProvider);
    if (!client || !target.model || !context?.sourceModel) return false;
    if (!isSameModel(target.model, context.sourceModel)) return false;
    const models = await this.readWorkspaceModelCatalog(client, target.cwd);
    return keepsRunningModel({
      model: target.model,
      source: { provider: sourceProvider, models },
      target: { provider: target.provider, models: targetModels },
      providers: context.sharedProviders ?? this.getSharedProviderConfig?.()?.providers,
    });
  }

  private async validateProfileSwitchFeatures(
    target: AgentSessionConfig,
    client: AgentClient,
    { fromNamedProfile }: { fromNamedProfile?: true },
  ): Promise<void> {
    const features = await listOfferedFeatures(client, target);
    // Unknown until a session runs: the switch judges the carried values against that session.
    if (features === null) return;
    // Computer Use is the daemon's and the thread's own; no account or profile decides it.
    const entries = Object.entries(target.featureValues ?? {}).filter(
      ([id, value]) => !(id === COMPUTER_USE_FEATURE_ID && typeof value === "boolean"),
    );
    if (fromNamedProfile && features.length === 0) {
      const explicit = this.explicitProfileSwitchFeatures(target);
      if (entries.every(([id, value]) => Object.hasOwn(explicit, id) && explicit[id] === value))
        return;
    }
    const unset = features.find(
      (feature) => !Object.hasOwn(target.featureValues ?? {}, feature.id),
    );
    if (unset) {
      throw new ProfileSwitchError(
        `Incompatible target: the thread has no value for feature '${unset.id}', which the target account offers. Set it on the thread (update_agent settings.features), or switch to a saved profile that sets it, then switch again.`,
        "unknown-setting",
      );
    }
    for (const [id, value] of entries) {
      // A feature that is off or empty asks nothing of the target, so it cannot be unsupported.
      if (isInactiveFeatureValue(value)) continue;
      const feature = features.find((candidate) => candidate.id === id);
      if (!offersFeatureValue(feature, value)) throw unsupportedFeatureError(id, value);
    }
  }

  private isSupportedFeatureValue(
    feature: AgentFeature,
    value: unknown,
  ): value is boolean | string {
    return feature.type === "toggle"
      ? typeof value === "boolean"
      : feature.type === "select" &&
          typeof value === "string" &&
          feature.options.some((option) => option.id === value);
  }

  /**
   * Feature values for a thread put on a named profile of its own provider family: the profile's
   * value where it sets a supported one, otherwise the thread's. If the target advertises no
   * features, use only settings explicitly saved on the profile. Where neither sets a value, an
   * access feature (owner-only or unattended) stays off and a feature outside the access table
   * refuses the switch, as before. The access ceiling judges the result.
   */
  async resolveSameFamilyProfileSwitchFeatures(
    target: AgentSessionConfig,
    preservedFeatures: AgentSessionConfig["featureValues"],
    client?: AgentClient,
  ): Promise<Record<string, boolean | string>> {
    client ??= await this.requireAvailableClient({ provider: target.provider });
    const supportedFeatures = await listOfferedFeatures(client, target);
    // Computer Use belongs to the thread and the daemon, not to the profile or its provider.
    const computerUse = preservedFeatures?.[COMPUTER_USE_FEATURE_ID];
    const resolved: Record<string, boolean | string> =
      typeof computerUse === "boolean" ? { [COMPUTER_USE_FEATURE_ID]: computerUse } : {};
    // Unknown until a session runs: carry the thread's values under the profile's own, and the
    // switch judges them against that session.
    if (supportedFeatures === null)
      return {
        ...knownFeatureValues(preservedFeatures),
        ...this.explicitProfileSwitchFeatures(target),
        ...resolved,
      };
    if (supportedFeatures.length === 0)
      return { ...this.explicitProfileSwitchFeatures(target), ...resolved };
    for (const feature of supportedFeatures) {
      const value = this.namedProfileFeatureValue(
        feature,
        target.featureValues?.[feature.id],
        preservedFeatures?.[feature.id],
      );
      if (value !== undefined) resolved[feature.id] = value;
    }
    return resolved;
  }

  private explicitProfileSwitchFeatures(
    target: AgentSessionConfig,
  ): Record<string, boolean | string> {
    const entries = Object.entries(target.profileLaunch?.profile.featureValues ?? {});
    const settings = entries.filter((entry): entry is [string, boolean | string] => {
      const [, value] = entry;
      return typeof value === "boolean" || typeof value === "string";
    });
    return Object.fromEntries(settings);
  }

  private namedProfileFeatureValue(
    feature: AgentFeature,
    fromProfile: unknown,
    fromThread: unknown,
  ): boolean | string | undefined {
    if (this.isSupportedFeatureValue(feature, fromProfile)) return fromProfile;
    if (this.isSupportedFeatureValue(feature, fromThread)) return fromThread;
    const rule = FEATURE_TABLE[feature.id];
    if (rule === "owner-only-when-true" || rule === "unattended-when-true") return false;
    if (rule === undefined) {
      throw new ProfileSwitchError(
        "Incompatible target: effective source feature values are unknown.",
        "unknown-setting",
      );
    }
    return this.isSupportedFeatureValue(feature, feature.value) ? feature.value : undefined;
  }

  private async switchAgentProfileInternal(
    agentId: string,
    input: AgentProfileSwitchInput,
  ): Promise<ManagedAgent> {
    const unpinRetainedTimeline = this.pinRetainedTimeline(agentId);
    try {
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
      const sameService = await this.sharesServiceVendor({
        source: {
          provider: source.config.provider,
          model: source.runtimeInfo?.model ?? source.config.model,
        },
        target: client,
        targetModel: storedConfig.model,
        // Each side as the native carry judges it: the source with its thread's launch environment,
        // the target with the one the new session launches with.
        sourceLaunchEnv: existing?.launchEnv,
        targetLaunchEnv: launchContext.env,
      });
      const earlierSwitches = await this.judgeEarlierSwitchVendors(source.profileSwitches);
      // The owner's answer matters only for a move to another vendor.
      const buildHistoryLookup = (sameVendor: boolean) => ({
        sameVendor,
        ...(!sameVendor && input.ownerHistoryLookups !== undefined
          ? { ownerAllowed: input.ownerHistoryLookups }
          : {}),
      });
      // The target's catalog can list a larger window than this account is served.
      const reportedContextWindowTokens = input.carryContext
        ? await this.reportedContextWindowTokens(storedConfig.provider, launchConfig.model)
        : undefined;
      // A carried native session keeps its own history, so it needs no recorded context; it keeps
      // the context an earlier switch recorded, which its native history does not hold.
      const planSwitch = (nativeSession: boolean): ProfileSwitchPlan => {
        // Carrying the native session needs both accounts on one service.
        const sameVendor = nativeSession || sameService;
        // Projection merges each tool call's states, so a call is handed over once.
        const handoff =
          nativeSession || !input.carryContext
            ? null
            : buildHandoff(
                projectTimelineRows({ rows: sourceRows, mode: "projected" }).map(
                  (entry) => entry.item,
                ),
                handoffBudgetChars(
                  input.targetModels ?? [],
                  launchConfig.model,
                  reportedContextWindowTokens,
                ),
              );
        // The note joins the session instructions. The record waits for the session's first
        // message, where the provider compacts it with the rest of the conversation.
        const carried = handoff === null ? undefined : input.carryContext?.(handoff.text);
        const { instructions, pendingContext } = this.plannedSwitchContext({
          nativeSession,
          carried,
          sourceInstructions: source.config.systemPrompt,
          latest,
          target: client,
        });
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
            ...(input.accountOrderReturnAfter === undefined
              ? {}
              : { accountOrderReturnAfter: input.accountOrderReturnAfter }),
            marker: {
              type: "profile_switch",
              switchId: randomUUID(),
              reason: input.reason,
              from: describeProfileEndpoint(
                source.config,
                source.runtimeInfo?.model ?? source.config.model,
              ),
              to: describeProfileEndpoint(planned, planned.model),
              carriedContextChars:
                handoff === null ? input.carriedContextChars : handoff.text.length,
              ...(nativeSession ? { nativeSession: true } : {}),
              ...(input.recordedContextOnly ? { carryAbandoned: true } : {}),
              ...(handoff ? { handoff: handoff.report } : {}),
              ...notKeptField(input.settingsNotKept),
            },
            ...(nativeSession && unconfirmedCarry ? { unconfirmedCarry } : {}),
            ...(pendingContext ? { pendingContext } : {}),
            historyLookup: buildHistoryLookup(sameVendor),
          },
        };
      };
      const prepareFallback = async () => {
        const plan = planSwitch(false);
        const previousSwitchId =
          splitCarriedSwitches(source.profileSwitches).retained?.marker.switchId ?? null;
        // No size refuses a switch: the rows a reload replays at full size are saved exactly,
        // and older tool calls are shortened so the segment grows with the conversation, not
        // its output.
        await this.requireRegistry().switchHistory.writeSegment(agentId, {
          switchId: plan.record.marker.switchId,
          previousSwitchId,
          events: selectSwitchSegmentEvents(
            sourceRows,
            previousSwitchId,
            plan.record,
            SWITCH_HISTORY_REPLAY_MAX_BYTES,
          ),
        });
        return plan;
      };
      // When a new session is the only plan, validate its history before closing the source.
      const plan = nativeSource ? null : await prepareFallback();

      // History and launch preparation yield. Recheck before closing the source; settings
      // setters share this lifecycle lane and resolve their session only after acquiring it.
      // The scope check runs last: it is the switch's commit point, the last check before the
      // first step that cannot be undone, closing the source session. Nothing awaits between it
      // and that close. After it the switch completes; a reading that arrives later is a new
      // event for the next turn's own admission on the new account, never a rollback.
      await this.recheckProfileSwitchSource(agentId, input, expectedSource, existing);
      await this.checkProfileSwitchScope(input, expectedSource);

      // Said here only when the switch itself ends the mark. One it carried and the new session's mode
      // then ended is said when that session is registered.
      const endsDeleteCheckOff = losesDeleteCheckOff(source.config, storedConfig);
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
        earlierSwitches,
        sameService,
        carriedFeatures: input.carriedFeatures,
      });
      await this.finalizeProfileSwitch(agentId, record, earlierSwitches);
      this.noteDeleteCheckBackOn(agentId, endsDeleteCheckOff);
      return this.requireAgent(agentId);
    } finally {
      unpinRetainedTimeline();
    }
  }

  /**
   * Whether two accounts reach the same vendor's service, so the target may see what the source
   * produced without exposing anything new. Accounts of one provider family do only when both
   * clients name their service and the names match: a derived account can point the same program
   * at another company's service. On one account, a program that names its service reaches one
   * vendor; one that does not, such as OpenCode or Copilot, may serve several companies' models,
   * so only the same model counts.
   */
  /**
   * The smallest context window this account's threads have reported for the model, live or
   * stored. Unknown until one of them has finished a turn on it.
   */
  private async reportedContextWindowTokens(
    provider: string,
    model: string | undefined,
  ): Promise<number | undefined> {
    const reports: ReportedContextWindow[] = [];
    for (const agent of this.agents.values()) {
      reports.push({
        provider: agent.provider,
        models: [agent.config.model, agent.runtimeInfo?.model],
        contextWindowMaxTokens: agent.lastUsage?.contextWindowMaxTokens,
      });
    }
    for (const record of (await this.registry?.list()) ?? []) {
      reports.push({
        provider: record.provider,
        models: [record.config?.model, record.runtimeInfo?.model],
        contextWindowMaxTokens: record.lastUsage?.contextWindowMaxTokens,
      });
    }
    return smallestReportedContextWindow(reports, provider, model);
  }

  private async sharesServiceVendor(input: {
    source: { provider: AgentProvider; model: string | null | undefined };
    target: AgentClient;
    targetModel: string | null | undefined;
    sourceLaunchEnv: Record<string, string> | undefined;
    targetLaunchEnv: Record<string, string> | undefined;
  }): Promise<boolean> {
    const { target } = input;
    const sourceProvider = input.source.provider;
    if (sourceProvider === target.provider) {
      return Boolean(target.describeServiceBackend) || input.source.model === input.targetModel;
    }
    const family = this.resolveProviderFamily(sourceProvider);
    if (!family || family !== this.resolveProviderFamily(target.provider)) return false;
    const source = this.clients.get(sourceProvider);
    try {
      const [from, to] = await Promise.all([
        source?.describeServiceBackend?.(input.sourceLaunchEnv),
        target.describeServiceBackend?.(input.targetLaunchEnv),
      ]);
      return Boolean(from && to && !from.unsure && !to.unsure && from.backend === to.backend);
    } catch (error) {
      this.logger.warn({ err: error }, "Could not compare the services of two accounts");
      return false;
    }
  }

  /**
   * Switch records from before lookups existed, judged as a new switch is: from the accounts and
   * models each names. An account no longer configured counts as another vendor.
   */
  private async judgeEarlierSwitchVendors(
    switches: ProfileSwitchRecord[] | undefined,
  ): Promise<ProfileSwitchRecord[] | undefined> {
    if (!switches?.some(needsVendorJudgement)) return switches;
    const judged: ProfileSwitchRecord[] = [];
    for (const record of switches) {
      if (!needsVendorJudgement(record)) {
        judged.push(record);
        continue;
      }
      const { from, to } = record.marker;
      const target = this.clients.get(to.provider);
      const sameVendor = target
        ? await this.sharesServiceVendor({
            source: { provider: from.provider, model: from.model },
            target,
            targetModel: to.model,
            sourceLaunchEnv: undefined,
            targetLaunchEnv: undefined,
          })
        : false;
      judged.push({ ...record, historyLookup: { sameVendor, inferred: true } });
    }
    return judged;
  }

  /**
   * Judges a loaded thread's switch records from before lookups existed, keeping any decision
   * recorded meanwhile, so its marker and its history tool agree.
   */
  private async judgeLoadedSwitchVendors(agentId: string): Promise<void> {
    const before = this.agents.get(agentId)?.profileSwitches;
    if (!before?.some(needsVendorJudgement)) return;
    const judged = await this.judgeEarlierSwitchVendors(before);
    const agent = this.agents.get(agentId);
    if (!agent?.profileSwitches || !judged) return;
    const decisions = new Map(
      judged.map((record) => [record.marker.switchId, record.historyLookup]),
    );
    agent.profileSwitches = agent.profileSwitches.map((record) => {
      const decision = decisions.get(record.marker.switchId);
      return record.historyLookup || !decision ? record : { ...record, historyLookup: decision };
    });
    this.enqueueBackgroundPersist(agent);
    this.emitState(agent, { persist: false });
  }

  /**
   * A page of the thread's recorded history for its own session, within the access the daemon
   * recorded at its switches. Only the thread itself calls this, through its agent tools.
   */
  async readThreadHistory(agentId: string, query: HistoryQuery): Promise<HistoryPage> {
    const agent = this.requireAgent(agentId);
    await this.hydrateTimelineFromLegacyProviderHistory(agent);
    await this.judgeLoadedSwitchVendors(agentId);
    // Re-read after awaiting so a concurrent disable or cross-vendor switch always takes effect.
    const current = this.requireAgent(agentId);
    return pageThreadHistory({
      rows: this.timelineStore.getRows(agentId),
      epoch: this.timelineStore.getEpoch(agentId),
      access: resolveHistoryLookupAccess(current.profileSwitches),
      query,
    });
  }

  /**
   * Turns off history lookups for a thread, for good: no request turns them back on. Recorded on
   * the latest switch, whose marker offers it.
   */
  async disableHistoryLookups(
    agentId: string,
  ): Promise<{ live: true } | { live: false; record: StoredAgentRecord }> {
    return this.runLifecycleMutation(agentId, async () => {
      const at = new Date().toISOString();
      const live = this.agents.get(agentId);
      if (live) {
        const previousSwitches = live.profileSwitches;
        live.profileSwitches = turnOffHistoryLookups(live.profileSwitches ?? [], at);
        try {
          await this.persistSnapshot(live);
        } catch (error) {
          live.profileSwitches = previousSwitches;
          throw error;
        }
        this.emitState(live, { persist: false });
        return { live: true as const };
      }
      const record = await this.requireRegistry().turnOffHistoryLookups(agentId, at);
      return { live: false as const, record };
    });
  }

  /**
   * The source's native session, when the target can carry it: the same account under another
   * profile, or another account of the same provider family, where both clients support the
   * carry. Null starts a new session, as does a session id another thread already holds on the
   * target account, or a source account that is turned off: its client is not loaded, so the
   * switch always continues with recorded context.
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
    if (this.providerEnabled.get(sourceProvider) === false) return null;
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
      // The host may still be opening the carried session, so a new session could attach to it
      // under a record that says recorded context. Fail the switch; the next load settles it.
      if (error instanceof SessionHostOpeningError || error instanceof SessionHostUnresponsiveError)
        throw error;
      this.logger.warn(
        { err: error, agentId: input.agentId },
        "Could not carry the native session; switching with recorded context",
      );
      return null;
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
    /** The source's switch records, with those from before lookups existed judged. */
    earlierSwitches: ProfileSwitchRecord[] | undefined;
    sameService: boolean;
    carriedFeatures: AgentProfileSwitchInput["carriedFeatures"];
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
    // Capture the last observation before closing the old session invalidates it.
    const sourceGoal = existing?.session.goals?.state;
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
      settleCarriedFeatures(client, session, plan, params.carriedFeatures);
      await this.requireExternalMcpSupport(session, plan.providerLaunchConfig, launchContext);
      this.assertAcceptingAgentRegistrations();

      const { storedConfig, record } = plan;
      const goalTransfer = await restoreSwitchedGoal(
        sourceGoal,
        session.goals,
        params.sameService && this.resolveProviderFamily(client.provider) === "codex",
      );
      if (goalTransfer) record.marker.goalTransfer = goalTransfer;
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
        profileSwitches: [
          ...(params.earlierSwitches ?? []).map((earlier) =>
            withoutPendingContext(withoutUnconfirmedCarry(earlier)),
          ),
          record,
        ],
      });
      await this.maybeAppendMigratedDevContinueNotice(agentId);
      return plan;
    } catch (error) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
        this.recordClosedRetainedTimeline(closedExisting);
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
    if (record.marker.to.provider !== record.marker.from.provider) {
      this.ownerPickedAccounts.delete(agentId);
    }
    this.routedLaunches.delete(agentId);
    this.accountQuotaGate?.clearWaitingAgent(agentId);
    this.messageQueueControl?.wake(agentId);
    this.logger.info(
      { agentId, from: record.marker.from.provider, to: record.marker.to.provider },
      "agent.profile.switched",
    );
  }

  /**
   * What a planned session is told about the thread's moves: a note for its instructions and
   * the record still owed to its next message.
   */
  private plannedSwitchContext(input: {
    nativeSession: boolean;
    /** What a new session is given. Undefined when the switch records no context. */
    carried: SwitchInstructions | undefined;
    sourceInstructions: string | undefined;
    latest: ProfileSwitchRecord | undefined;
    target: AgentClient;
  }): { instructions?: string; pendingContext?: string | null } {
    const { carried, latest } = input;
    if (!input.nativeSession) {
      return { instructions: carried?.instructions, pendingContext: carried?.record };
    }
    // A carried session keeps the context an earlier switch recorded, and a record it has
    // taken no message for since that switch.
    const kept = readCarriedInstructions(input.sourceInstructions);
    if (!kept || latest?.pendingContext || !input.target.resumeAppliesInstructions) {
      return { instructions: kept, pendingContext: latest?.pendingContext };
    }
    // Instructions written before records travelled in a message still end with theirs. The
    // carried session starts again from the planned config, so a provider that applies it takes
    // the record in a message instead; one that keeps its first instructions would hold it twice.
    const moved = splitEmbeddedRecord(kept);
    return moved
      ? { instructions: moved.instructions, pendingContext: moved.record }
      : { instructions: kept };
  }

  /**
   * Starts the turn, with the record the latest switch still owes its session ahead of the
   * prompt. A command leaves it for the next message, and a steer never carries it: the record
   * belongs at the start of the conversation, ahead of a turn. Not async, so a turn that owes
   * nothing starts exactly when the session starts it.
   */
  private startTurnWithOwedContext(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    options: AgentRunOptions | undefined,
  ): Promise<{ turnId: string }> {
    const owed = agent.profileSwitches?.at(-1)?.pendingContext;
    if (!owed || startsWithCommand(prompt)) return agent.session.startTurn(prompt, options);
    return agent.session.startTurn(withRecordedContext(prompt, owed), options).then((result) => {
      // The session accepted the message, so its transcript holds the record from here on. A
      // session that refused it keeps the record owed for the next message.
      const switches = agent.profileSwitches ?? [];
      const latest = switches.at(-1);
      if (latest?.pendingContext !== undefined) {
        agent.profileSwitches = [...switches.slice(0, -1), withoutPendingContext(latest)];
        this.enqueueBackgroundPersist(agent);
      }
      return result;
    });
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
    if (this.isBusyForProfileSwitch(agentId))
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
      this.releaseAfterLateClose(session, agentId, operation);
      throw new Error("Timed out closing previous session during refresh");
    }
  }

  /**
   * A close that outlives the refresh budget leaves the thread holding a session that refuses
   * every turn. Ownership stays until the close finishes; then the runtime is released so the
   * next message reopens the thread instead of failing until someone retries the refresh.
   */
  private releaseAfterLateClose(
    session: AgentSession,
    agentId: string,
    close: Promise<void>,
  ): void {
    if (this.lateCloseReleases.has(session)) return;
    this.lateCloseReleases.add(session);
    const stillHeld = () =>
      this.agents.get(agentId)?.session === session && !this.hasInFlightRun(agentId);
    void close
      .then(() =>
        this.runLifecycleMutation(agentId, async () => {
          // A retry may already have replaced the session, and a Stop recovery owns its run.
          if (!stillHeld()) return;
          // The session is already closed; only the thread's closure remains.
          await this.closeAgentRuntime(agentId, stillHeld, async () => true);
          this.logger.info({ agentId }, "Released a thread whose session closed after a timeout");
        }),
      )
      .catch((error) => {
        this.lateCloseReleases.delete(session);
        this.logger.warn({ err: error, agentId }, "Could not release a thread after a late close");
      });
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
            this.messageQueueControl?.wake(agent.id);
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
      const hadLive = this.agents.has(agentId);
      if (hadLive) await this.closeAgentRuntime(agentId, options?.onlyIfIdle);
      if (
        hadLive &&
        this.acceptingAgentRegistrations &&
        this.automaticCloses.get(agentId) !== "archive"
      ) {
        await this.safeHandleSupervisorUnavailable(
          agentId,
          "Supervisor thread closed; auto-promoted.",
        );
      }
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
    this.automaticCloses.set(agentId, "release");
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
    const session = this.agents.get(agentId)?.session;
    const released = await this.releaseIdleRuntime(agentId, expected, true);
    if (released && session) this.noteIdleRelease(agentId, session);
    return released;
  }

  /**
   * A local runtime is also kept, before anything is reserved, while it reports running work or
   * its provider does not allow the stop: closing it would end a background shell or watcher that
   * nothing else reports. A durable host asks its provider itself when it closes. `checkWork` is
   * false for a session whose host is gone, which cannot be asked.
   */
  private async releaseIdleRuntime(
    agentId: string,
    expected: IdleSessionObservation | undefined,
    checkWork: boolean,
  ): Promise<boolean> {
    const queue = this.messageQueueControl;
    if (this.automaticCloses.has(agentId)) return refuseIdleRelease(expected, "closing");
    if (!queue?.read) return refuseIdleRelease(expected, "queue-unavailable");
    const initial = this.idleSessionGuard(agentId, expected);
    if (initial) return refuseIdleRelease(expected, initial);
    const unchanged = this.idleObservation(agentId, checkWork);
    const snapshot = await queue.read(agentId);
    if (snapshot.paused) return refuseIdleRelease(expected, "queue-paused");
    if (snapshot.items.length > 0) return refuseIdleRelease(expected, "queued-messages");
    if (snapshot.deliveryError) return refuseIdleRelease(expected, "delivery-error");
    if (await queue.restartContinuationHeld?.(agentId))
      return refuseIdleRelease(expected, "restart-continuation");
    // Final check, then reserve the agent in the same synchronous step. Run admission
    // (streamAgent, queued delivery) refuses an agent with a reserved run, so no turn can start
    // on a session while it closes; a refused queue item is delivered after the agent reopens.
    const recheck = this.idleSessionGuard(agentId, expected);
    if (recheck) return refuseIdleRelease(expected, recheck);
    // The waits for a local runtime end with the final check repeated in this synchronous step.
    const localChecks = this.localIdleRuntimeChecks(agentId, unchanged);
    if (localChecks && !(await localChecks())(expected)) return false;
    // The marker, unlike the reservation, cannot be settled by a Stop or a replacement's
    // cancellation timeout, so admission stays closed until the close itself settles.
    const reservation = this.runs.createPendingRun(agentId, "idle-release");
    this.automaticCloses.set(agentId, "release");
    const hosted = Boolean(this.agents.get(agentId)?.session?.isDurablyHosted?.());
    try {
      // The host additionally refuses atomically if its session is no longer idle.
      await this.closeAgent(agentId, hosted ? { onlyIfIdle: true } : undefined);
      return true;
    } catch (error) {
      if (!hosted) throw error;
      return refuseIdleRelease(expected, "host-refused");
    } finally {
      // A completed close clears the agent's runs; otherwise drop only our own reservation.
      if (this.runs.getRun(agentId) === reservation) this.runs.clearAgentRun(agentId);
      this.automaticCloses.delete(agentId);
    }
  }

  /**
   * True while the agent, its session and its last update are the ones observed now, no stop or
   * archive of that session has started since, even one that failed and changed nothing else, and
   * none is still unsettled, even one whose caller gave up waiting. None for a lost host.
   */
  private idleObservation(agentId: string, checkWork: boolean): (() => boolean) | null {
    if (!checkWork) return null;
    const agent = this.agents.get(agentId);
    if (!agent) return () => false;
    const { session } = agent;
    const updatedAt = agent.updatedAt.getTime();
    const started = this.runtimeUses.get(session)?.started ?? 0;
    return () => {
      const stops = this.runtimeUses.get(session);
      return (
        this.agents.get(agentId) === agent &&
        agent.session === session &&
        agent.updatedAt.getTime() === updatedAt &&
        (stops?.started ?? 0) === started &&
        (stops?.pending ?? 0) === 0
      );
    };
  }

  /**
   * The added checks, for a session whose provider runs in this worker only. A hosted wrapper
   * reports its own status even when its host is lost or fenced, and takes the previous path.
   */
  private localIdleRuntimeChecks(
    agentId: string,
    unchanged: (() => boolean) | null,
  ): (() => Promise<(expected: IdleSessionObservation | undefined) => boolean>) | null {
    const session = this.agents.get(agentId)?.session;
    if (!unchanged || !session || session.hostedStatus !== undefined) return null;
    if (session.isDurablyHosted?.()) return null;
    return () => this.localIdleRuntimeMayStop(agentId, unchanged);
  }

  /**
   * Runs before the reservation, so a keep needs no undoing. Resolves to the final check, which
   * the caller runs in the same synchronous step as its reservation.
   */
  private async localIdleRuntimeMayStop(
    agentId: string,
    unchanged: () => boolean,
  ): Promise<(expected: IdleSessionObservation | undefined) => boolean> {
    const keep = (reason: string) => (expected?: IdleSessionObservation) =>
      refuseIdleRelease(expected, reason);
    const agent = this.agents.get(agentId);
    if (!agent || !unchanged()) return keep("changed");
    const liveWork = this.keepForLiveWork(agent);
    if (liveWork) return keep(liveWork);
    // A session that was only opened, as for a timeline read, is not asked: its provider would
    // answer no before its first turn and the thread would keep its process until a restart.
    const kept = this.workedSessions.has(agent.session)
      ? await this.idleRuntimeProbe.keepReason(agent.session, this.idleRuntimeProbeTimeoutMs)
      : null;
    if (kept) {
      // An answer about a session the agent no longer has says nothing about its current one.
      if (unchanged()) this.noteIdleKeep(agent, kept);
      return keep(kept);
    }
    // The queue may have been paused, given a message, failed a delivery or been held for a
    // restart while the provider answered.
    if (!unchanged()) return keep("changed");
    if (!(await this.idleQueueStillQuiet(agentId))) return keep("queue-recheck");
    return (expected) => {
      if (!unchanged()) return refuseIdleRelease(expected, "changed");
      const reason = this.idleSessionGuard(agentId, expected) ?? this.keepForLiveWork(agent);
      if (reason) return refuseIdleRelease(expected, reason);
      return !this.keepWhileSettling(agent) || refuseIdleRelease(expected, "provider-settling");
    };
  }

  /** A provider that may be starting a process now, or cannot say, keeps its session. */
  private keepWhileSettling(agent: LiveManagedAgent): boolean {
    let settling: boolean;
    try {
      settling = agent.session.isProviderSettling?.() === true;
    } catch {
      settling = true;
    }
    if (settling) this.noteIdleKeep(agent, "provider-settling");
    return settling;
  }

  /** The read after the provider check; a failed read keeps the thread for this pass. */
  private async idleQueueStillQuiet(agentId: string): Promise<boolean> {
    const queue = this.messageQueueControl;
    if (!queue?.read) return false;
    try {
      const snapshot = await queue.read(agentId);
      if (snapshot.paused || snapshot.items.length > 0 || snapshot.deliveryError) return false;
      return !(await queue.restartContinuationHeld?.(agentId));
    } catch (error) {
      this.logger.warn(
        { err: error, agentId },
        "Kept an idle thread's provider session: its queue could not be read again",
      );
      return false;
    }
  }

  private keepForLiveWork(agent: LiveManagedAgent): IdleKeepReason | null {
    const reason = this.idleLiveWorkReason(agent);
    if (reason) this.noteIdleKeep(agent, reason);
    return reason;
  }

  /** Work the attached runtime itself reported; replayed history can keep a stale "running". */
  private idleLiveWorkReason(agent: LiveManagedAgent): IdleKeepReason | null {
    if (agent.backgroundWork?.some((item) => item.status === "running"))
      return "running-background-work";
    for (const child of this.liveProviderChildren.get(agent)?.values() ?? []) {
      if (child.status === "running") return "running-provider-child";
    }
    return null;
  }

  /** Logged once per session and reason; the timeline would restart the idle period. */
  private noteIdleKeep(agent: LiveManagedAgent, reason: IdleKeepReason): void {
    let reasons = this.idleKeepReasons.get(agent.session);
    if (!reasons) {
      reasons = new Set();
      this.idleKeepReasons.set(agent.session, reasons);
    }
    if (reasons.has(reason)) return;
    reasons.add(reason);
    this.logger.info(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        reason,
        // Foreground turns finished on this load only; provider-started work is not counted.
        ranForegroundTurn: agent.finalizedForegroundTurnIds.size > 0,
      },
      "Kept an idle thread's provider session; it may still have work",
    );
  }

  private noteIdleRelease(agentId: string, session: AgentSession): void {
    const reasons = this.idleKeepReasons.get(session);
    if (!reasons) return;
    this.idleKeepReasons.delete(session);
    this.logger.info(
      { agentId, reasons: [...reasons] },
      "Released an idle thread's provider session that an earlier pass kept",
    );
  }

  /**
   * True while an automatic release (idle release, hosted upgrade release, runtime collector)
   * emits this agent's closed state. Subscribers run synchronously inside that emit.
   */
  isReleasingRuntime(agentId: string): boolean {
    return this.releasingRuntimes.has(agentId);
  }

  /** Match the idle total in getMetricsSnapshot without copying entire agent records. */
  listIdleSessions(): IdleSessionSnapshot[] {
    const sessions: IdleSessionSnapshot[] = [];
    for (const agent of this.agents.values()) {
      if (agent.lifecycle !== "idle") continue;
      sessions.push({
        id: agent.id,
        session: agent.session,
        updatedAt: agent.updatedAt.getTime(),
        rows: this.timelineStore.getRowCount(agent.id),
        internal: Boolean(agent.internal),
      });
    }
    return sessions;
  }

  /** Only accelerate release when the closed cache can evict and reload this history. */
  idleTimelineExclusion(agentId: string): string | null {
    const agent = this.agents.get(agentId);
    if (!agent?.historyPrimed) return "history-unprimed";
    if (!agent.persistence?.sessionId) return "no-saved-session";
    if (!this.readsHistoryPassively(agent.persistence.provider)) return "no-passive-reader";
    if (this.pinnedRetainedTimelines.has(agentId)) return "pinned-history";
    return this.idleSessionGuard(agentId);
  }

  private idleSessionGuard(agentId: string, expected?: IdleSessionObservation): string | null {
    const agent = this.agents.get(agentId);
    if (!agent?.session || agent.lifecycle !== "idle" || agent.internal) return "not-idle";
    // A newer update or a reopened session restarts the idle period the caller measured.
    if (expected && !matchesIdleObservation(agent, expected)) return "changed";
    if (this.isRestartDraining()) return "restart";
    if (this.inFlightAgentCloses.has(agentId)) return "closing";
    if (this.lifecycleMutationTails.has(agentId)) return "lifecycle-change";
    if (this.hasInFlightRun(agentId)) return "active-run";
    return this.idleWorkGuard(agent);
  }

  private idleWorkGuard(agent: LiveManagedAgent): string | null {
    const agentId = agent.id;
    const awaitingPermission =
      agent.pendingPermissions.size > 0 || agent.inFlightPermissionResponses.size > 0;
    if (agent.activeTurnId) return "active-turn";
    if (awaitingPermission) return "permission";
    if (agent.pendingReplacement) return "replacement";
    if (this.controllerSessions.has(agentId)) return "controller";
    if (agent.owner) return "owned";
    if (agent.queueGoalHold) return "queue-goal";
    // Closing a watched child would send its caller a "was closed" notification.
    if (hasArmedFinishNotification(this, agentId)) return "finish-notification";
    if (hasQuotaOrControllerHold(agent.config)) return "quota-or-controller";
    if (hasLiveGoal(agent.session)) return "live-goal";
    return null;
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

  /** Counts a use as started and unsettled until the returned function is called. */
  private beginRuntimeUse(session: AgentSession): () => void {
    const stops = this.countRuntimeUse(session);
    stops.pending += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      stops.pending -= 1;
    };
  }

  private countRuntimeUse(session: AgentSession): { started: number; pending: number } {
    let stops = this.runtimeUses.get(session);
    if (!stops) {
      stops = { started: 0, pending: 0 };
      this.runtimeUses.set(session, stops);
    }
    stops.started += 1;
    return stops;
  }

  /**
   * Every call on a local session counts as a use of its runtime, so a caller added later cannot
   * slip past idle release. The exempt reads are the ones the idle check itself makes; none starts
   * or replaces a process. Hosted and controller sessions are never idle-released locally and stay
   * as they are.
   */
  private registerLocalSession(session: AgentSession, config: AgentSessionConfig): AgentSession {
    if (config.controllerExecutionId || session.hostedStatus !== undefined) return session;
    if (session.isDurablyHosted?.()) return session;
    const counted: AgentSession = countRuntimeUses(
      session,
      (method) => {
        // Before the provider starts the work, so a start that fails still counts.
        if (method && WORK_STARTING_CALLS.has(method)) this.workedSessions.add(counted);
        return this.beginRuntimeUse(counted);
      },
      IDLE_CHECK_READS,
    );
    this.rawSessions.set(counted, session);
    return counted;
  }

  /**
   * Keeps idle release off a live agent from the start of an archive until it ends, archived or
   * not. Archive waits on workspace checks and cancellation before it reaches its close.
   */
  beginArchive(agentId: string): () => void {
    const session = this.agents.get(agentId)?.session;
    return session ? this.beginRuntimeUse(session) : () => {};
  }

  private async closeAgentRuntime(
    agentId: string,
    condition?: boolean | (() => boolean),
    settleFactoryClose?: () => Promise<boolean>,
  ): Promise<boolean> {
    const onlyIfIdle = condition === true;
    const canClose = typeof condition === "function" ? condition : undefined;
    const agent = this.requireAgent(agentId);
    this.countRuntimeUse(agent.session);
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
    const releasing = condition !== undefined || this.automaticCloses.get(agentId) === "release";
    if (releasing) this.releasingRuntimes.add(agentId);
    try {
      this.emitClosedAgent(closedAgent, { persist: false });
    } finally {
      this.releasingRuntimes.delete(agentId);
    }
    this.recordClosedRetainedTimeline(closedAgent);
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

  async assertAgentArchiveAllowed(agentId: string, options?: ArchiveAgentOptions): Promise<void> {
    const live = this.getAgent(agentId);
    const agent = live ?? (await this.registry?.get(agentId));
    // Running is judged only here, before archive cancels the run, so a refusal
    // never follows a cancellation. Later checks repeat the workspace rules.
    if (agent?.workspaceId)
      await this.assertThreadArchive(agent.workspaceId, agentId, { judgeRunning: true });
    if (options?.guardOpenQuestions) await this.assertNoOpenQuestionsForArchive(agentId);
  }

  private pendingQuestionReasonFor(
    agentId: string,
    live: LiveManagedAgent | undefined,
    stored: StoredAgentRecord | null | undefined,
  ) {
    const questions = live
      ? (this.registry?.getLoadedRecord(agentId)?.questions ?? live.questions)
      : stored?.questions;
    return pendingQuestionBlockReason(questions);
  }

  private cascadedChildrenForArchive(
    parentId: string,
    parent: Pick<StoredAgentRecord, "workspaceId">,
    records: readonly StoredAgentRecord[],
  ): Array<{ id: string; record: StoredAgentRecord | null }> {
    const storedChildren = records
      .filter(
        (record) =>
          record.labels?.[PARENT_AGENT_ID_LABEL] === parentId &&
          !shouldDetachFromArchivedParent(parent, record),
      )
      .map((record) => ({ id: record.id, record }));
    const internalChildren = [...this.agents.values()]
      .filter((agent) => agent.internal && getParentAgentIdFromLabels(agent.labels) === parentId)
      .map((agent) => ({ id: agent.id, record: null }));
    return [...storedChildren, ...internalChildren];
  }

  /**
   * An archive an agent starts waits while the thread, or a child the archive would take with
   * it, still has an open question or an answer not yet delivered. The owner's own archive is
   * not held by this rule.
   */
  private async assertNoOpenQuestionsForArchive(agentId: string): Promise<void> {
    const live = this.agents.get(agentId);
    const stored = live
      ? this.registry?.getLoadedRecord(agentId)
      : await this.registry?.get(agentId);
    if (stored?.archivedAt) return;
    const directReason = this.pendingQuestionReasonFor(agentId, live, stored);
    if (directReason) throw new OpenQuestionArchiveBlockedError(agentId, agentId, directReason);

    const root = live ?? stored;
    if (!root) return;

    const records = this.registry
      ? (await this.registry.list()).filter((record) => !record.archivedAt)
      : [];
    const seen = new Set<string>([agentId]);
    const pending = this.cascadedChildrenForArchive(agentId, root, records);
    while (pending.length > 0) {
      const { id, record } = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const liveChild = this.agents.get(id);
      const childReason = this.pendingQuestionReasonFor(id, liveChild, record);
      if (childReason) throw new OpenQuestionArchiveBlockedError(agentId, id, childReason);
      pending.push(
        ...this.cascadedChildrenForArchive(
          id,
          record ?? { workspaceId: liveChild?.workspaceId },
          records,
        ),
      );
    }
  }

  /** The thread and every child a guarded archive of it would take with it. */
  private async questionArchiveScope(agentId: string): Promise<string[]> {
    const live = this.agents.get(agentId);
    const stored = live
      ? this.registry?.getLoadedRecord(agentId)
      : await this.registry?.get(agentId);
    const root = live ?? stored;
    if (!root) return [agentId];
    const records = this.registry
      ? (await this.registry.list()).filter((record) => !record.archivedAt)
      : [];
    const seen = new Set<string>([agentId]);
    const pending = this.cascadedChildrenForArchive(agentId, root, records);
    while (pending.length > 0) {
      const { id, record } = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const liveChild = this.agents.get(id);
      pending.push(
        ...this.cascadedChildrenForArchive(
          id,
          record ?? { workspaceId: liveChild?.workspaceId },
          records,
        ),
      );
    }
    return [...seen];
  }

  isQuestionArchiveFenced(agentId: string): boolean {
    return (this.questionArchiveFences.get(agentId) ?? 0) > 0;
  }

  /**
   * Holds every thread the archive would take before checking them, so a question asked at any
   * point during the archive is either seen by the check or refused when it is written.
   */
  private withQuestionArchiveFence<T>(agentId: string, run: () => Promise<T>): Promise<T> {
    return this.guardQuestionArchive([agentId], run);
  }

  /**
   * For an archive an agent starts over several threads, such as a whole workspace: fences every
   * thread and the children their archives take, refuses while any has an open question or an
   * undelivered answer, and keeps new asks out until `run` ends.
   */
  async guardQuestionArchive<T>(agentIds: readonly string[], run: () => Promise<T>): Promise<T> {
    const scope = new Set<string>();
    for (const agentId of agentIds) {
      for (const id of await this.questionArchiveScope(agentId)) scope.add(id);
    }
    for (const id of scope) {
      this.questionArchiveFences.set(id, (this.questionArchiveFences.get(id) ?? 0) + 1);
    }
    try {
      for (const agentId of agentIds) await this.assertNoOpenQuestionsForArchive(agentId);
      return await run();
    } finally {
      for (const id of scope) {
        const count = (this.questionArchiveFences.get(id) ?? 1) - 1;
        if (count > 0) this.questionArchiveFences.set(id, count);
        else this.questionArchiveFences.delete(id);
      }
    }
  }

  private async assertThreadArchive(
    workspaceId: string,
    agentId: string,
    options?: { judgeRunning?: boolean },
  ): Promise<void> {
    if (!this.assertThreadArchiveAllowed) {
      await this.assertWorkspaceArchiveAllowed?.(workspaceId);
      return;
    }
    const judgeRunning = options?.judgeRunning === true;
    const isRunning = (id: string): boolean => {
      if (!judgeRunning) return false;
      const live = this.agents.get(id);
      return live ? live.lifecycle === "running" || this.runs.hasRun(id) : false;
    };
    await this.assertThreadArchiveAllowed({
      workspaceId,
      agentId,
      running: isRunning(agentId),
    });
    // Check every child that cascadeArchiveChildren would archive with this thread before
    // mutating the parent, so a scheduled or protected descendant refuses cleanly up front.
    const scope = await this.questionArchiveScope(agentId);
    for (const childId of scope) {
      if (childId === agentId) continue;
      const liveChild = this.agents.get(childId);
      const storedChild = liveChild ? null : await this.registry?.get(childId);
      const childWorkspaceId = liveChild?.workspaceId ?? storedChild?.workspaceId;
      if (!childWorkspaceId) continue;
      await this.assertThreadArchiveAllowed({
        workspaceId: childWorkspaceId,
        agentId: childId,
        running: isRunning(childId),
      });
    }
  }

  async archiveAgent(
    agentId: string,
    options?: ArchiveAgentOptions,
  ): Promise<{ archivedAt: string }>;
  async archiveAgent(
    agentId: string,
    worker: { parent: AgentAddress; workerServerId: string; mode?: WorkerArchiveMode },
  ): Promise<GuardedWorkerArchiveResult>;
  async archiveAgent(
    agentId: string,
    optionsOrWorker?:
      | ArchiveAgentOptions
      | { parent: AgentAddress; workerServerId: string; mode?: WorkerArchiveMode },
  ): Promise<{ archivedAt: string } | GuardedWorkerArchiveResult> {
    const endArchive = this.beginArchive(agentId);
    try {
      return await this.archiveAgentUnderGuard(agentId, optionsOrWorker);
    } finally {
      endArchive();
    }
  }

  private async archiveAgentUnderGuard(
    agentId: string,
    optionsOrWorker?:
      | ArchiveAgentOptions
      | { parent: AgentAddress; workerServerId: string; mode?: WorkerArchiveMode },
  ): Promise<{ archivedAt: string } | GuardedWorkerArchiveResult> {
    if (optionsOrWorker && "parent" in optionsOrWorker) {
      return this.archiveFinishedWorker(
        agentId,
        optionsOrWorker.parent,
        optionsOrWorker.workerServerId,
        optionsOrWorker.mode,
      );
    }
    const agent = this.requireAgent(agentId);
    if (agent.workspaceId) await this.assertThreadArchive(agent.workspaceId, agentId);
    if (!optionsOrWorker?.guardOpenQuestions) {
      await this.messageQueueControl?.pause(agentId);
      return this.runLifecycleMutation(agentId, () => this.archiveAgentUnlocked(agentId));
    }
    // Checked again inside the lifecycle lock so a question opened meanwhile still refuses.
    return this.runLifecycleMutation(agentId, () =>
      this.withQuestionArchiveFence(agentId, async () => {
        await this.messageQueueControl?.pause(agentId);
        return this.archiveAgentUnlocked(agentId);
      }),
    );
  }

  /**
   * Idempotent archive path used by workspace teardown when archiving every agent in a workspace
   * concurrently. Parent-to-child cascade or concurrent idle runtime release can archive or retire
   * a live child while teardown iterates; this serializes per agent via runLifecycleMutation and
   * succeeds when the agent is already archived or retired, while propagating genuine failures.
   */
  async archiveAgentForWorkspaceTeardown(
    agentId: string,
    archivedAt = new Date().toISOString(),
  ): Promise<{ archivedAt: string } | null> {
    const endArchive = this.beginArchive(agentId);
    try {
      return await this.archiveForTeardownUnderGuard(agentId, archivedAt);
    } finally {
      endArchive();
    }
  }

  private async archiveForTeardownUnderGuard(
    agentId: string,
    archivedAt: string,
  ): Promise<{ archivedAt: string } | null> {
    const liveBeforeLock = this.agents.get(agentId);
    const storedBeforeLock = liveBeforeLock ? null : await this.registry?.get(agentId);
    if (liveBeforeLock || (storedBeforeLock && !storedBeforeLock.archivedAt)) {
      const workspaceId = liveBeforeLock?.workspaceId ?? storedBeforeLock?.workspaceId;
      if (workspaceId) await this.assertThreadArchive(workspaceId, agentId);
    }
    await this.messageQueueControl?.pause(agentId);
    return this.runLifecycleMutation(agentId, async () => {
      if (this.agents.has(agentId)) {
        return this.archiveAgentUnlocked(agentId, archivedAt);
      }
      const stored = this.registry ? await this.registry.get(agentId) : null;
      if (!stored) {
        // Internal agents are not persisted and are already gone once retired by parent cascade.
        return null;
      }
      if (stored.archivedAt) {
        return { archivedAt: stored.archivedAt };
      }
      await this.archiveSnapshotUnlocked(agentId, archivedAt);
      return { archivedAt };
    });
  }

  private async archiveFinishedWorker(
    agentId: string,
    expectedParent: AgentAddress,
    workerServerId: string,
    mode?: WorkerArchiveMode,
  ): Promise<GuardedWorkerArchiveResult> {
    return this.runLifecycleMutation(agentId, async () => {
      const live = this.agents.get(agentId);
      const stored = live
        ? this.registry?.getLoadedRecord(agentId)
        : await this.requireRegistry().get(agentId);
      const current = live ?? stored;
      if (!current) return { refused: "gone" };
      // Already archived, by another client or with its parent: what Clear asked for is true.
      if (stored?.archivedAt) return { archivedAt: stored.archivedAt };
      if (current.internal) return { refused: "not_finished" };
      const parent = getParentAddressFromLabels(current.labels, workerServerId);
      if (parent?.agentId !== expectedParent.agentId || parent.serverId !== expectedParent.serverId)
        return { refused: "moved" };
      const refusal = this.workerArchiveRefusal(agentId, live, stored, mode);
      if (refusal) return { refused: refusal };
      // The archive takes the workers below, so it waits until they are finished too, and the
      // worker itself is checked again after that read.
      if (await this.hasUnfinishedWorkerBelow(agentId, current)) return { refused: "subagents" };
      const again = this.workerArchiveRefusal(agentId, this.agents.get(agentId), stored, mode);
      if (again) return { refused: again };

      // Hold run admission across queue persistence and archive. This path never cancels a turn.
      this.automaticCloses.set(agentId, "archive");
      try {
        await this.assertAgentArchiveAllowed(agentId);
        await this.messageQueueControl?.pause(agentId);
        if (live) return await this.archiveAgentUnlocked(agentId);
        const archivedAt = new Date().toISOString();
        await this.archiveSnapshotUnlocked(agentId, archivedAt);
        return { archivedAt };
      } finally {
        this.automaticCloses.delete(agentId);
      }
    });
  }

  /**
   * A finished worker has no hold by the shared rule (`workerHold`, which the app's count also
   * uses): it stopped (`idle`, or `closed` once its idle session was released) without an error,
   * no permission prompt, async question or open question waits for the owner, and nothing on its
   * record (a blocked or review checklist item, an undelivered answer, a usage or quota hold, an
   * active goal) will wake it. A failed turn's `lastError` survives the release.
   */
  private isFinishedWorker(
    agentId: string,
    live: LiveManagedAgent | undefined,
    stored: StoredAgentRecord | null | undefined,
  ): boolean {
    return this.finishedWorkerRefusal(agentId, live, stored) === null;
  }

  /**
   * The archive rule for Clear finished (no mode) and the bulk archive (a mode). Refuses by
   * default: "failed" takes only a failed worker, "stopped" a finished or failed one. A failed
   * worker is still kept when a turn is open or starting, or when something on its record will
   * wake it (a review or blocked item, an undelivered answer, a usage or quota hold, an active
   * goal), because the failure would otherwise hide that wait.
   */
  private workerArchiveRefusal(
    agentId: string,
    live: LiveManagedAgent | undefined,
    stored: StoredAgentRecord | null | undefined,
    mode: WorkerArchiveMode | undefined,
  ): ArchiveWorkerRefusal | null {
    const refusal = this.finishedWorkerRefusal(agentId, live, stored);
    if (!mode) return refusal;
    if (refusal === null) return mode === "failed" ? "not_finished" : null;
    if (refusal !== "failed") return refusal;
    const facts = this.workerFinishFacts(agentId, live, stored);
    if (facts.turnOpen) return "working";
    if (hasRecordedWait(facts)) return "waiting";
    return null;
  }

  /** Why a worker is not finished by the rule above, or null when it is. */
  private finishedWorkerRefusal(
    agentId: string,
    live: LiveManagedAgent | undefined,
    stored: StoredAgentRecord | null | undefined,
  ): ArchiveWorkerRefusal | null {
    const hold = workerHold(this.workerFinishFacts(agentId, live, stored));
    // A close or release in progress settles first; Clear can ask again afterwards.
    if (hold === "working" && this.automaticCloses.has(agentId)) return "not_finished";
    return hold;
  }

  /** A worker's facts for the shared rule: its live session when loaded, else its saved record. */
  private workerFinishFacts(
    agentId: string,
    live: LiveManagedAgent | undefined,
    stored: StoredAgentRecord | null | undefined,
  ): WorkerFinishFacts {
    const turnOpen =
      Boolean(live?.activeTurnId) ||
      this.hasInFlightRun(agentId) ||
      this.automaticCloses.has(agentId);
    if (!live) {
      return {
        status: stored?.lastStatus ?? "closed",
        turnOpen,
        lastError: stored?.lastError,
        pendingPermissionCount: pendingCodexAsyncQuestions(stored?.persistence).length,
        questions: stored?.questions,
        tasks: stored?.tasks,
        usageLimitHold: stored?.config?.usageLimitHold,
        quotaPausedAt: stored?.config?.quotaPausedAt,
      };
    }
    const record = this.registry?.getLoadedRecord(agentId) ?? stored;
    return {
      status: live.lifecycle,
      turnOpen,
      lastError: live.lastError,
      pendingPermissionCount: live.pendingPermissions.size + live.inFlightPermissionResponses.size,
      questions: record?.questions,
      tasks: record?.tasks,
      usageLimitHold: live.config.usageLimitHold,
      quotaPausedAt: live.config.quotaPausedAt,
      goalState: live.session.goals?.state,
    };
  }

  /**
   * Why a plain archive would interrupt work, or null: the thread itself, or a worker the archive
   * would take with it, is running or starting a turn.
   */
  async archiveBusyRefusal(agentId: string): Promise<"working" | "subagents" | null> {
    const busy = (id: string) => {
      const live = this.agents.get(id);
      return (
        Boolean(live && (live.lifecycle === "running" || live.activeTurnId)) ||
        this.runs.hasRun(id) ||
        this.hasInFlightRun(id)
      );
    };
    const root = this.agents.get(agentId) ?? (await this.registry?.get(agentId));
    if (!root) return null;
    if (busy(agentId)) return "working";
    return (await this.someWorkerBelow(agentId, root, (id) => busy(id))) ? "subagents" : null;
  }

  /**
   * True when a worker that archiving this one would take, at any depth, is not finished. It
   * follows the cascade: a child in another workspace or with an open tab is detached, not
   * archived, so it and the workers below it are left out. Internal children never reach the
   * registry; they are always archived with their parent, so loaded ones are checked as well.
   */
  private async hasUnfinishedWorkerBelow(
    agentId: string,
    root: Pick<StoredAgentRecord, "workspaceId">,
  ): Promise<boolean> {
    return this.someWorkerBelow(
      agentId,
      root,
      (id, record) => !this.isFinishedWorker(id, this.agents.get(id), record),
    );
  }

  /** Whether any worker an archive of `agentId` would take with it matches `matches`. */
  private async someWorkerBelow(
    agentId: string,
    root: Pick<StoredAgentRecord, "workspaceId">,
    matches: (id: string, record: StoredAgentRecord | null) => boolean,
  ): Promise<boolean> {
    const records = (await this.requireRegistry().list()).filter((record) => !record.archivedAt);
    const childrenOf = (parentId: string, parent: Pick<StoredAgentRecord, "workspaceId">) =>
      records.filter(
        (record) =>
          record.labels?.[PARENT_AGENT_ID_LABEL] === parentId &&
          !shouldDetachFromArchivedParent(parent, record),
      );
    const below = (parentId: string, parent: Pick<StoredAgentRecord, "workspaceId">) => [
      ...childrenOf(parentId, parent).map((record) => ({ id: record.id, record })),
      ...[...this.agents.values()]
        .filter((agent) => agent.internal && getParentAgentIdFromLabels(agent.labels) === parentId)
        .map((agent) => ({ id: agent.id, record: null })),
    ];
    const seen = new Set<string>([agentId]);
    const pending: Array<{ id: string; record: StoredAgentRecord | null }> = below(agentId, root);
    while (pending.length > 0) {
      const { id, record } = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (matches(id, record)) return true;
      pending.push(...below(id, record ?? { workspaceId: this.agents.get(id)?.workspaceId }));
    }
    return false;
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

    await this.saveSnapshot(this.registry, agent, {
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
    await this.safeHandleSupervisorUnavailable(agentId);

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
    this.ownerQueuedMessages.delete(record.id);
    if (!record.archivedAt && !record.internal) {
      this.pluginLifecycle?.emit("agent.archive.after", {
        agent: describeHookAgent(archivedRecord),
        archivedAt: archivedRecord.archivedAt,
      });
    }
    return archivedRecord;
  }

  private async fireAgentArchived(agentId: string): Promise<void> {
    this.clearQuestionEscalationTimersForAgent(agentId);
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

  /**
   * Sends a stored thread's state. A stored thread always reads as closed, so a re-send after
   * something other than its lifecycle changed says `factsOnly`; only archiving, which is the
   * thread's end, leaves it out.
   */
  private dispatchStoredAgentState(
    record: StoredAgentRecord,
    options?: { factsOnly?: boolean },
  ): void {
    const updatedAt = new Date(record.updatedAt);
    const attention = extractAttention(record);
    this.dispatch({
      type: "agent_state",
      ...(options?.factsOnly ? { factsOnly: true } : {}),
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
        rewindNotice: this.rewindNotices.get(record.id),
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
        tasks: record.tasks,
        journal: record.journal,
        questions: record.questions,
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

  async setAgentMode(
    agentId: string,
    modeId: string,
    options?: AgentConfigEditOptions,
  ): Promise<AgentProviderNotice | null> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        // Every caller reaches the mode through here: requests, config applies, prompts carrying
        // a mode, agent tools, connected hosts, schedules and queued messages.
        const notice = await this.applyAgentMode(agent, modeId, options);
        this.emitState(agent);
        return notice;
      }),
    );
  }

  private async applyAgentMode(
    agent: ActiveManagedAgent,
    modeId: string,
    options: AgentConfigEditOptions | undefined,
  ): Promise<AgentProviderNotice | null> {
    const agentId = agent.id;
    assertImportHoldMode(agent.config, modeId);
    const factoryRunner = this.factoryProjects.has(agentId)
      ? await this.factoryHostRunner(agentId, agent.workspaceId)
      : null;
    if (factoryRunner) this.assertFactoryHostRunner(factoryRunner, agent.config, modeId);
    const notice = (await agent.session.setMode(modeId)) ?? null;
    await this.drainSessionEvents(agentId);
    const currentMode = (await agent.session.getCurrentMode()) ?? modeId;
    agent.config.modeId = currentMode ?? undefined;
    agent.currentModeId = currentMode;
    this.endDeleteCheckOffOutsideBypass(agent, { byOwner: options?.ownerManualEdit === true });
    detachOrdinaryProfileAfterEdit(agent, options);
    // Update runtimeInfo to reflect the new mode
    if (agent.runtimeInfo) {
      agent.runtimeInfo = { ...agent.runtimeInfo, modeId: currentMode };
    }
    this.touchUpdatedAt(agent);
    return notice;
  }

  /**
   * Turns Claude's check for deletes off, or on again, in one existing thread. Off also puts the
   * thread in Bypass mode. It grants everything Bypass still asks about, so its one caller first
   * checks that the request comes from the owner's own app; no agent tool, command line or schedule
   * reaches it. See delete-check.ts.
   */
  async setDeleteCheck(agentId: string, input: { off: boolean }): Promise<void> {
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        try {
          if (input.off) await this.turnDeleteCheckOff(agent);
          else await this.turnDeleteCheckOn(agent);
        } finally {
          // Also after a failure: the mode may have changed, and the app must show what holds now.
          this.touchUpdatedAt(agent);
          this.emitState(agent);
        }
        this.logger.info({ agentId, off: input.off }, "The owner set the delete check of a thread");
      }),
    );
  }

  private async turnDeleteCheckOff(agent: ActiveManagedAgent): Promise<void> {
    const { session } = agent;
    const modes = await session.getAvailableModes();
    if (!modes.some(({ id }) => id === DELETE_CHECK_MODE))
      throw new DeleteCheckError("This thread cannot run in Bypass mode.");
    if (!session.setDeleteCheckOff)
      throw new DeleteCheckError(
        "This thread's session started before this option existed, or its provider has no delete check. Reload the thread and try again.",
      );
    const mode = await session.getCurrentMode();
    if (mode === DELETE_CHECK_MODE) {
      // An earlier change whose reply was lost can have left the thread showing another mode.
      this.applyObservedMode(agent, mode);
      if (agent.runtimeInfo) agent.runtimeInfo = { ...agent.runtimeInfo, modeId: mode };
    } else await this.applyAgentMode(agent, DELETE_CHECK_MODE, { ownerManualEdit: true });
    // On the thread before the session hears of it, and saved: every other save in between then
    // writes it too, and the session never runs without a check that the thread shows as on.
    agent.config.deleteCheckOff = { threadId: agent.id, at: new Date().toISOString() };
    try {
      this.touchUpdatedAt(agent);
      await this.persistSnapshot(agent);
      this.emitState(agent, { persist: false });
      await session.setDeleteCheckOff(agent.config.deleteCheckOff);
    } catch (error) {
      // The session may have taken it before its reply was lost. If it cannot be told to drop it,
      // the thread goes on showing the check as off.
      await session.setDeleteCheckOff?.(null).then(
        () => delete agent.config.deleteCheckOff,
        (clearError: unknown) =>
          this.logger.warn(
            { err: clearError, agentId: agent.id },
            "Could not turn the delete check on again after a failure",
          ),
      );
      throw error;
    }
  }

  /** Accepted only once it is saved, or a restart would bring the mark back. */
  private async turnDeleteCheckOn(agent: ActiveManagedAgent): Promise<void> {
    await agent.session.setDeleteCheckOff?.(null);
    delete agent.config.deleteCheckOff;
    await this.persistSnapshot(agent);
  }

  /** Any other mode ends the owner's mark. The provider session ends its own copy the same way. */
  private endDeleteCheckOffOutsideBypass(
    agent: ActiveManagedAgent,
    { byOwner }: { byOwner: boolean },
  ): void {
    if (!agent.config.deleteCheckOff || agent.currentModeId === DELETE_CHECK_MODE) return;
    delete agent.config.deleteCheckOff;
    // The session ended its own when its mode changed. A hosted one also keeps what to tell its host
    // after a lost connection, and must forget that.
    void agent.session
      .setDeleteCheckOff?.(null)
      .catch((error: unknown) =>
        this.logger.warn(
          { err: error, agentId: agent.id },
          "Could not clear the delete check mark",
        ),
      );
    if (!byOwner) this.noteDeleteCheckBackOn(agent.id);
  }

  /**
   * Gives a session that just opened, or was found running, the mark its thread's record holds. One
   * that has ended goes, and the conversation says so. If the session cannot be told, the thread
   * asks while it shows the check as off; it never deletes unasked while it shows it as on.
   */
  private async tellSessionDeleteCheckOff(agent: ActiveManagedAgent): Promise<void> {
    if (!agent.config.deleteCheckOff) return;
    const mark = activeDeleteCheckOff(agent.config, { id: agent.id, modeId: agent.currentModeId });
    if (!mark) {
      delete agent.config.deleteCheckOff;
      this.noteDeleteCheckBackOn(agent.id);
      return;
    }
    try {
      await agent.session.setDeleteCheckOff?.(mark);
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: agent.id },
        "Could not turn the delete check off in the opened session",
      );
    }
  }

  private noteDeleteCheckBackOn(agentId: string, ended = true): void {
    if (!ended) return;
    this.trackBackgroundTask(
      this.appendTimelineItem(agentId, {
        type: "notification",
        level: "info",
        message: DELETE_CHECK_BACK_ON,
      }).then(
        () => undefined,
        (error: unknown) =>
          this.logger.warn({ err: error, agentId }, "Could not note that the delete check is on"),
      ),
    );
  }

  /**
   * The owner lifts the trust hold on a thread brought in from a folder. His acknowledgement is
   * recorded on the thread before the hold is cleared, and stays, with when it was brought in.
   */
  async liftImportHold(agentId: string, input: { acknowledged: boolean }): Promise<void> {
    if (input.acknowledged !== true) {
      throw new ImportHoldError("Lifting the hold needs your acknowledgement.");
    }
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.agents.get(agentId);
      if (agent) {
        const hold = agent.config.importHold;
        if (!hold) return;
        const lifted: ImportHoldLifted = {
          since: hold.since,
          at: new Date().toISOString(),
          ...(hold.origin ? { origin: hold.origin } : {}),
        };
        // Turn admission can read the live config while this write is in flight.
        const config = { ...agent.config, importHoldLifted: lifted };
        delete config.importHold;
        const updatedAt = this.nextAgentUpdatedAt(agent.updatedAt);
        await this.persistSnapshot({ ...agent, config, updatedAt });
        agent.config.importHoldLifted = lifted;
        delete agent.config.importHold;
        this.ownerQueuedMessages.delete(agentId);
        if (agent.updatedAt < updatedAt) agent.updatedAt = updatedAt;
        if (agent.session) agent.session.liftImportHold?.(lifted);
        this.emitState(agent, { persist: false });
        return;
      }
      // Lifting holds on unloaded imported threads must not wake their provider sessions.
      const record = await this.readQueuedStoredRecord(agentId);
      if (!record) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      const hold = record.config?.importHold;
      if (!hold) return;
      const lifted: ImportHoldLifted = {
        since: hold.since,
        at: new Date().toISOString(),
        ...(hold.origin ? { origin: hold.origin } : {}),
      };
      const registry = this.requireRegistry();
      const updated = await registry.liftImportHold(agentId, lifted);
      this.ownerQueuedMessages.delete(agentId);
      if (updated) this.dispatchStoredAgentState(updated, { factsOnly: true });
    });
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
            this.stoppedRestartContinuations.has(agentId) ||
            // A signed-out account would only fail the restarted turn.
            this.signedOutAccounts?.isSignedOut(agent.provider)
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
          const stream = this.streamUnlessHeld(agentId, prompt, {
            origin: "agent",
            automaticRecoveryPermit: permit,
          });
          if (!stream) return null;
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

  /**
   * Why a thread's goal cannot be read through its session or changed. A provider that keeps
   * its goal for itself, as Claude Code does with `/goal`, gets the plain facts: the daemon can
   * only read it, it cannot be paused, and the owner changes it by typing the command.
   */
  private goalsUnavailable(agent: Pick<ManagedAgent, "provider">): Error {
    const command = this.clients.get(agent.provider)?.nativeGoalCommand;
    if (!command) return new Error("This provider does not support goals");
    return new Error(
      `This thread's provider keeps its goal itself, and Vorteo can only read it. It cannot be paused or edited from here. The owner changes it by typing ${command} <text>, or ${command} clear to stop it.`,
    );
  }

  /**
   * The goal a thread's own agent can read: the session's, or one the provider keeps for itself
   * and the daemon can only read, such as Claude Code's `/goal`. Only the agent's read tool
   * calls this. Everything that acts on a goal reads `session.goals` and must pause the goal
   * to do its work, so a goal that cannot be paused must never reach the queue, restart, stop
   * or idle paths: it stays out of `session.goals` and out of `readAgentGoal`.
   */
  async readThreadGoal(agentId: string): Promise<{
    state: import("@getpaseo/protocol/agent-goals").AgentGoalState;
    /** Set when the provider keeps the goal itself: what the owner types to change it. */
    nativeCommand?: string;
  }> {
    const agent = this.requireSessionAgent(agentId);
    if (agent.session.goals) return { state: await this.readAgentGoal(agentId) };
    const client = this.clients.get(agent.provider);
    const nativeCommand = client?.nativeGoalCommand;
    if (!client?.readNativeGoal || !nativeCommand) throw this.goalsUnavailable(agent);
    const handle = agent.persistence;
    const objective = handle ? await client.readNativeGoal(handle, agent.launchEnv) : null;
    return {
      nativeCommand,
      state: {
        status: "ready",
        observedAt: new Date(this.now()).toISOString(),
        // The provider reports no budget, usage or times for a goal it keeps itself.
        goal:
          handle && objective
            ? {
                threadId: handle.nativeHandle ?? handle.sessionId,
                objective: objective.slice(0, GOAL_OBJECTIVE_MAX_CHARS),
                status: "active",
                tokenBudget: null,
                tokensUsed: 0,
                timeUsedSeconds: 0,
                createdAt: 0,
                updatedAt: 0,
              }
            : null,
      },
    };
  }

  async readAgentGoal(
    agentId: string,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState> {
    const agent = this.requireSessionAgent(agentId);
    if (!agent.session.goals) throw this.goalsUnavailable(agent);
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
    const seenStop = this.manualStopMarks.get(agentId);
    const state = await this.withQueueGoalMutation(agentId, () =>
      setGoalWithQueueOwnership(
        input,
        this.queueGoalPort(agentId, async () => false),
        (next) => this.setAgentGoalUnlocked(agentId, next, options),
      ),
    );
    // The provider starts a resumed goal's turns itself, so the stored Stop ends here.
    if (activates && state.status === "ready") this.endStoredStop(agentId, seenStop);
    return state;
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
    if (!agent.session.goals) throw this.goalsUnavailable(agent);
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
      if (!agent.session.goals) throw this.goalsUnavailable(agent);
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

  async setAgentModel(
    agentId: string,
    modelId: string | null,
    options?: AgentConfigEditOptions,
  ): Promise<void> {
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
        detachOrdinaryProfileAfterEdit(agent, options);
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
    options?: AgentConfigEditOptions,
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
        detachOrdinaryProfileAfterEdit(agent, options);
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

  async setAgentFeature(
    agentId: string,
    featureId: string,
    value: unknown,
    options?: AgentConfigEditOptions,
  ): Promise<void> {
    // Null clears the thread's value. It must never be stored as a value of its own.
    if (value === null || value === undefined) return this.clearAgentFeature(agentId, featureId);
    if (featureId === COMPUTER_USE_FEATURE_ID) {
      await this.runLifecycleMutation(agentId, async () => {
        const agent = this.requireAgent(agentId);
        agent.config.featureValues = {
          ...agent.config.featureValues,
          [COMPUTER_USE_FEATURE_ID]: Boolean(value),
        };
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      });
      return;
    }
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(agentId, async (agent) => {
        if (!agent.session.setFeature) {
          throw new Error("Agent session does not support setting features");
        }

        await agent.session.setFeature(featureId, value);
        await this.drainSessionEvents(agentId);
        agent.config.featureValues = { ...agent.config.featureValues, [featureId]: value };
        detachOrdinaryProfileAfterEdit(agent, options);
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      }),
    );
  }

  /**
   * Removes a thread's stored value for a feature. A provider toggle that is on is switched off
   * first, and a choice goes back to its default, so clearing never leaves the session running a
   * value without a record. A thread with Nodes still shows the Computer Use toggle, off: that is
   * the control, not a stored value.
   */
  private async clearAgentFeature(agentId: string, featureId: string): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireAgent(agentId);
      const live = agent.features?.find((feature) => feature.id === featureId);
      const resting = featureId === COMPUTER_USE_FEATURE_ID ? undefined : restingFeatureValue(live);
      if (resting !== undefined && "session" in agent && agent.session?.setFeature) {
        await agent.session.setFeature(featureId, resting);
        await this.drainSessionEvents(agentId);
      }
      if (agent.config.featureValues && Object.hasOwn(agent.config.featureValues, featureId)) {
        const { [featureId]: _cleared, ...rest } = agent.config.featureValues;
        agent.config.featureValues = rest;
      }
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    });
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
      // Clients resend labels the agent already has. Such a write is neither persisted nor
      // broadcast; the session answers its sender with the agent (Session.handleUpdateAgentRequest).
      // It is skipped only when saving the live agent would store exactly the record already
      // stored, apart from the activity times streaming advances without a save, and that record
      // is not older than the last broadcast. This is judged in the agent's write queue after its
      // queued writes, so a skip never leaves storage different from a save (one that failed, or a
      // stale writer that put an old record back, leaves a difference and the resend saves). Other
      // windows learn state only from a broadcast, so an agent whose failed save was never
      // broadcast is not skipped either.
      if (isLabelPatchApplied(liveAgent.labels, patch) && !this.stateNotBroadcast.has(agentId)) {
        if (!this.registry) return { record: null, live: true, skipped: true };
        if (await this.registry.isSnapshotStored(liveAgent, this.broadcastUpdatedAt.get(agentId))) {
          return { record: await this.registry.get(agentId), live: true, skipped: true };
        }
      }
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

    const hasNodeUpdates =
      patch.nodePolicy !== undefined ||
      patch.attachedNodeIds !== undefined ||
      patch.attachedNodeFingerprints !== undefined ||
      patch.primaryNodeId !== undefined ||
      patch.hostExcluded !== undefined;
    const nextConfig = hasNodeUpdates
      ? applyStoredNodeBindingPatch(record.config, patch)
      : record.config;

    const nextRecord = {
      ...record,
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.labels ? { labels: applyLabelPatch(record.labels, patch.labels) } : {}),
      ...(hasNodeUpdates ? { config: nextConfig } : {}),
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

  /**
   * Writes the parent labels a create writes, for a thread the caller already checked may go
   * back under this parent. State that moved since that check is refused as `changed`. It never
   * writes `createdByAgentId`.
   */
  async attachAgent(
    agentId: string,
    parent: { agentId: string; serverId?: string },
  ): Promise<AgentAttachResult> {
    return this.runLifecycleMutation(agentId, async () => {
      const liveAgent = this.agents.get(agentId);
      const stored = liveAgent ? null : await this.requireRegistry().get(agentId);
      const labels = liveAgent?.labels ?? stored?.labels;
      if (!labels || stored?.archivedAt || liveAgent?.internal || stored?.internal)
        throw new AgentAttachRefusal("changed", ATTACH_CHANGED_MESSAGE);
      const currentParentAgentId = getParentAgentIdFromLabels(labels);
      if (currentParentAgentId && currentParentAgentId !== parent.agentId)
        throw new AgentAttachRefusal("changed", ATTACH_CHANGED_MESSAGE);
      if (currentParentAgentId) {
        if (liveAgent) await this.persistSnapshot(liveAgent);
        const record = stored ?? (await this.requireRegistry().get(agentId));
        if (!record) throw new Error(`Agent not found in storage after attach: ${agentId}`);
        return { record, live: Boolean(liveAgent), attached: false };
      }
      const { record } = await this.writeLabels(agentId, {
        [PARENT_AGENT_ID_LABEL]: parent.agentId,
        ...(parent.serverId ? { [PARENT_SERVER_ID_LABEL]: parent.serverId } : {}),
      });
      if (!record) throw new Error(`Agent not found in storage after attach: ${agentId}`);
      return { record, live: Boolean(liveAgent), attached: true };
    });
  }

  setParentWatches(watches: ParentWatches): void {
    this.parentWatches = watches;
  }

  /** The detach stands when this fails; the watch then ends at the child's next outcome. */
  async removeParentWatch(childAgentId: string): Promise<boolean> {
    try {
      return (await this.parentWatches?.remove(childAgentId)) ?? false;
    } catch (error) {
      this.logger.warn({ err: error, childAgentId }, "A detached thread's parent watch stayed");
      return false;
    }
  }

  /** True when the watch was registered. The attach stands when this fails. */
  async restoreParentWatch(parentAgentId: string, childAgentId: string): Promise<boolean> {
    if (!this.parentWatches) return false;
    try {
      await this.parentWatches.restore(parentAgentId, childAgentId);
      return true;
    } catch (error) {
      this.logger.warn(
        { err: error, parentAgentId, childAgentId },
        "An attached thread's parent watch was not restored",
      );
      return false;
    }
  }

  notifyAgentState(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.internal) {
      return;
    }
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  /**
   * Counts a message a held thread refused, for the owner's notice on that thread. Only the
   * sender and a count are kept, never the message. An unloaded thread is not started.
   */
  async noteHeldRefusal(agentId: string, sender: Omit<ImportHoldRefusal, "count">): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const live = this.agents.get(agentId);
      if (live) {
        const hold = live.config.importHold;
        if (!hold) return;
        live.config.importHold = withHeldRefusal(hold, sender);
        await this.persistSnapshot(live);
        this.emitState(live, { persist: false });
        return;
      }
      const registry = this.requireRegistry();
      if (!(await registry.recordHeldRefusal(agentId, sender))) return;
      const record = await registry.get(agentId);
      if (record) this.dispatchStoredAgentState(record, { factsOnly: true });
    });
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
        if (record.archivedAt || record.requiresAttention === false) return;
        const nextRecord: StoredAgentRecord = {
          ...record,
          updatedAt: this.nextStoredUpdatedAt(record),
          requiresAttention: false,
          attentionReason: null,
          attentionTimestamp: null,
          markedUnread: undefined,
        };
        await registry.upsert(nextRecord);
        this.dispatchStoredAgentState(nextRecord, { factsOnly: true });
      });
      return;
    }
    if (agent.attention.requiresAttention || agent.attention.unknown) {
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
        markedUnread: true,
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
        markedUnread: true,
      };
      await registry.upsert(nextRecord);
      this.dispatchStoredAgentState(nextRecord, { factsOnly: true });
    });
  }

  async archiveSnapshot(
    agentId: string,
    archivedAt: string,
    options?: ArchiveAgentOptions,
  ): Promise<StoredAgentRecord> {
    const record = await this.requireRegistry().get(agentId);
    if (record?.workspaceId) await this.assertThreadArchive(record.workspaceId, agentId);
    if (!options?.guardOpenQuestions) {
      await this.messageQueueControl?.pause(agentId);
      return this.runLifecycleMutation(agentId, () =>
        this.archiveSnapshotUnlocked(agentId, archivedAt),
      );
    }
    return this.runLifecycleMutation(agentId, () =>
      this.withQuestionArchiveFence(agentId, async () => {
        await this.messageQueueControl?.pause(agentId);
        return this.archiveSnapshotUnlocked(agentId, archivedAt);
      }),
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
    await this.safeHandleSupervisorUnavailable(agentId);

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

  async assertWorkspaceActive(workspaceId: string | undefined, agentId?: string): Promise<void> {
    if (!workspaceId || !this.workspaceLookup) return;
    const workspace = await this.workspaceLookup(workspaceId);
    if (!workspace || workspace.archivedAt) {
      throw new WorkspaceArchivedError(workspaceId, agentId);
    }
  }

  async unarchiveSnapshot(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch; refreshImportedSettings?: boolean },
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const preRead = updates?.workspaceId ? null : await this.registry?.get(agentId);
      const targetWorkspaceId = updates?.workspaceId ?? preRead?.workspaceId;
      const run = () =>
        this.runLifecycleMutation(agentId, () =>
          this.unarchiveSnapshotUnlocked(agentId, updates, targetWorkspaceId),
        );
      const outcome =
        targetWorkspaceId && this.workspaceLock
          ? await this.workspaceLock.withLock(targetWorkspaceId, run)
          : await run();
      if (outcome !== "retry_lock") return outcome;
    }
    throw new Error(`Workspace assignment changed repeatedly while unarchiving ${agentId}`);
  }

  private async unarchiveSnapshotUnlocked(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch; refreshImportedSettings?: boolean },
    lockedWorkspaceId?: string,
  ): Promise<boolean | "retry_lock"> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || !record.archivedAt) {
      return false;
    }
    const targetWorkspaceId = updates?.workspaceId ?? record.workspaceId;
    if (targetWorkspaceId && this.workspaceLock && lockedWorkspaceId !== targetWorkspaceId) {
      return "retry_lock";
    }
    if (!record.internal) {
      await this.assertWorkspaceActive(targetWorkspaceId, agentId);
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

  /**
   * Moves a thread whose native session another program writes onto a copy of that session,
   * forked with its whole history. The thread keeps its id, timeline and settings; its next
   * load resumes the copy, and the other program keeps the original. A request naming a session
   * the thread no longer uses is refused unless this copy already replaced it.
   */
  continueInNativeCopy(agentId: string, input: { expectedSessionId: string }): Promise<void> {
    return this.runLifecycleMutation(agentId, async () => {
      const registry = this.requireRegistry();
      const record = await registry.get(agentId);
      if (!record) throw new Error(`Agent not found: ${agentId}`);
      const refusal = nativeCopyRefusal(record);
      if (refusal) throw new Error(refusal);
      const original = record.persistence!;
      if (original.sessionId !== input.expectedSessionId) {
        if (original.metadata?.forkedFrom === input.expectedSessionId) return;
        throw new Error(
          "This thread now uses another conversation. Send the draft again to retry.",
        );
      }
      await this.closeIdleRuntimeForNativeCopy(agentId);
      const client = this.requireClient(record.provider);
      if (!client.forkNativeSession)
        throw new Error("This provider cannot continue a conversation in a copy.");
      // As resume does: the coordinator's sign-in refresh comes first.
      await this.awaitProviderStart(record.provider);
      const copy = await client.forkNativeSession(original, {
        cwd: record.cwd,
        // As on resume: the account's configured home outranks the thread's saved launch env,
        // so the copy lands in the Codex home the next load reads.
        env: {
          ...record.launchEnv,
          ...this.providerDefinitions.get(record.provider)?.configuredEnv,
        },
      });
      // The fork takes seconds: change only the saved session, and only if nothing moved it.
      // The copy names the conversation it came from, the way back if it is ever needed.
      const replaced = await registry.replaceNativeSession(agentId, input.expectedSessionId, {
        ...original,
        ...copy,
        metadata: { ...copy.metadata, forkedFrom: input.expectedSessionId },
      });
      if (!replaced) throw new Error("This thread changed while it was being copied. Try again.");
      this.logger.info(
        { agentId, from: input.expectedSessionId, to: copy.sessionId },
        "Continued a thread held by another program in a native copy",
      );
    });
  }

  private async closeIdleRuntimeForNativeCopy(agentId: string): Promise<void> {
    const live = this.agents.get(agentId);
    if (!live) return;
    const canClose = () =>
      this.agents.get(agentId) === live &&
      !this.hasInFlightRun(agentId) &&
      !this.foregroundMutationTails.has(agentId) &&
      !live.activeTurnId &&
      !live.pendingReplacement &&
      live.pendingPermissions.size === 0 &&
      live.inFlightPermissionResponses.size === 0;
    const busy = "Wait for the current turn or permission to finish, then continue in a copy.";
    if (this.automaticCloses.has(agentId) || !canClose()) throw new Error(busy);

    // Hold the same admission barrier as an idle release until runtime closure settles.
    this.automaticCloses.set(agentId, "release");
    try {
      const hosted = live.session?.isDurablyHosted?.() === true;
      const closed = await this.closeAgentRuntime(
        agentId,
        canClose,
        hosted ? () => this.stopAgentSession(live, true) : undefined,
      );
      if (!closed) throw new Error(busy);
    } finally {
      this.automaticCloses.delete(agentId);
    }
  }

  /** A load that read the record before a native copy replaced its session resumes the copy. */
  private async followNativeCopy(
    handle: AgentPersistenceHandle,
    agentId: string,
  ): Promise<AgentPersistenceHandle> {
    const current = (await this.registry?.get(agentId))?.persistence;
    return current &&
      current.sessionId !== handle.sessionId &&
      current.metadata?.forkedFrom === handle.sessionId
      ? current
      : handle;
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

  /**
   * Updates a thread's title and labels. labelWriteSkipped is true when a live thread already had
   * the labels and nothing was saved or broadcast, so the caller's view must be refreshed directly.
   *
   * A Node change depends on what the thread and its parents hold, which earlier queued changes can
   * alter. Pass a function for it: it runs at this change's turn, and nothing is saved if it throws.
   */
  async updateAgentMetadata(
    agentId: string,
    change: AgentMetadataUpdate | (() => Promise<AgentMetadataUpdate>),
  ): Promise<{ labelWriteSkipped: boolean }> {
    const { updates, outcome } = await this.runLifecycleMutation(agentId, async () => {
      const current = typeof change === "function" ? await change() : change;
      return {
        updates: current,
        outcome: await this.updateAgentMetadataUnlocked(agentId, current),
      };
    });
    // Never nest lifecycle lanes. Each worker checks its current parent and the
    // parent's latest grant again when its own turn to write arrives.
    if (updates.attachedNodeIds !== undefined || updates.repinnedNodeIds?.length) {
      await this.cascadeNodeChanges(agentId, updates);
    }
    // A sharing parent's new Nodes reach its workers too. The grant reads the parent's stored
    // choice again inside each worker's lane, so a parent that stopped sharing grants nothing.
    if (updates.nodePolicy !== undefined || updates.attachedNodeIds !== undefined) {
      await this.shareNodesWithWorkers(agentId);
    }
    return outcome;
  }

  private inheritWorkerNodes(worker: ManagedAgent): void {
    const parentId = worker.createdByAgentId;
    if (!parentId || worker.internal || !isManagedWorker(worker, parentId)) return;
    // A thread without tools holds no Nodes, also when its parent shares its own.
    if (worker.config.toolAccess === "none") return;
    const parent = this.agents.get(parentId);
    if (!parent) return;
    const grant = sharedWorkerBinding(parent.config, worker.config);
    if (grant) Object.assign(worker.config, grant);
  }

  private async shareNodesWithWorkers(parentId: string): Promise<void> {
    const candidates = new Set<string>();
    for (const record of (await this.registry?.list()) ?? []) {
      if (!record.archivedAt && isManagedWorker(record, parentId)) candidates.add(record.id);
    }
    for (const worker of this.agents.values()) {
      if (!worker.internal && isManagedWorker(worker, parentId)) candidates.add(worker.id);
    }
    candidates.delete(parentId);
    for (const id of candidates) {
      await this.runLifecycleMutation(id, async () => {
        const [stored, source] = await Promise.all([
          this.registry?.get(id),
          this.registry?.get(parentId),
        ]);
        if (stored?.archivedAt || source?.archivedAt) return;
        const live = this.agents.get(id);
        const worker = live ?? stored;
        const parent = this.agents.get(parentId) ?? source;
        if (live?.internal || !worker || !parent?.config || !isManagedWorker(worker, parentId))
          return;
        if (worker.config?.toolAccess === "none") return;
        const grant = sharedWorkerBinding(parent.config, worker.config ?? {});
        if (!grant) return;
        await this.updateAgentMetadataUnlocked(id, grant);
        this.logger.info(
          { agentId: id, parentId, nodeIds: grant.attachedNodeIds },
          "Shared execution Nodes with a managed worker",
        );
      });
    }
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

  /**
   * Pins an attached Node that has no certificate pin, on the thread's first use of it, and
   * returns the pin. An attachment normally gets its pin when it is made; one without (a thread
   * from before pinning) gets it here, once, and is then held to it like any other.
   *
   * - Concurrent first calls run in order, so they end with one pin.
   * - The pin is stored before this resolves: in the live thread's saved snapshot, or in the
   *   stored record of an unloaded parent.
   * - A child takes its parent's pin, pinning the parent first if need be, so parent and child
   *   are never held to different certificates, and a child cannot pin a Node its parent does
   *   not have.
   * - It rejects, writing nothing, when the Node is not attached or its certificate cannot be
   *   read from the registry.
   */
  pinAttachedNodeOnFirstUse(
    agentId: string,
    nodeId: string,
    readFingerprint: () => Promise<string | null>,
  ): Promise<string> {
    // Serialize first uses per Node, walking the entire parent chain inside one
    // attempt. Even simultaneous calls from opposite ends of a cycle cannot
    // wait on each other's promises.
    const previous = this.firstUseNodePins.get(nodeId);
    const attempt = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.takeFirstUsePin(agentId, nodeId, readFingerprint, new Set()))
      .finally(() => {
        if (this.firstUseNodePins.get(nodeId) === attempt) this.firstUseNodePins.delete(nodeId);
      });
    this.firstUseNodePins.set(nodeId, attempt);
    return attempt;
  }

  private async takeFirstUsePin(
    agentId: string,
    nodeId: string,
    readFingerprint: () => Promise<string | null>,
    seen: Set<string>,
  ): Promise<string> {
    if (seen.has(agentId)) throw new Error(`Thread ${agentId} is its own ancestor.`);
    seen.add(agentId);
    const live = this.agents.get(agentId);
    const stored = live ? null : ((await this.registry?.get(agentId)) ?? null);
    const config = live?.config ?? stored?.config;
    if (!config || !(config.attachedNodeIds ?? []).includes(nodeId)) {
      throw new Error(`Node "${nodeId}" is not attached to thread ${agentId}.`);
    }
    const existing = config.attachedNodeFingerprints?.[nodeId];
    if (existing) return existing;

    const parentId = await this.knownParentId(live ?? stored);
    // A child is held to its parent's pin. The parent's own first use reads the registry.
    const fingerprint = parentId
      ? await this.takeFirstUsePin(parentId, nodeId, readFingerprint, seen)
      : await readFingerprint();
    if (!fingerprint) {
      throw new Error(
        `Node "${nodeId}" is not registered on this Host, so its certificate cannot be pinned. Nothing was run on it.`,
      );
    }
    return this.runLifecycleMutation(agentId, async () => {
      const current = this.agents.get(agentId);
      if (current && !current.config.attachedNodeIds?.includes(nodeId)) {
        throw new Error(`Node "${nodeId}" is no longer attached to thread ${agentId}.`);
      }
      const saved = await this.requireRegistry().pinAttachedNode(agentId, nodeId, fingerprint);
      // Only expose a pin to other tools once it is durable.
      if (current) {
        current.config.attachedNodeFingerprints = {
          ...current.config.attachedNodeFingerprints,
          [nodeId]: saved.fingerprint,
        };
      }
      if (saved.created) {
        this.logger.info(
          { agentId, nodeId, fingerprint: saved.fingerprint.slice(0, 12) },
          "Pinned a Node's certificate on first use",
        );
      }
      return saved.fingerprint;
    });
  }

  /** The thread's parent, when this Host still has that thread live or stored. */
  private async knownParentId(
    owner: Parameters<typeof nodeParent>[0] | null,
  ): Promise<string | null> {
    const parentId = owner ? nodeParent(owner) : null;
    if (!parentId) return null;
    if (this.agents.has(parentId)) return parentId;
    return (await this.registry?.get(parentId)) ? parentId : null;
  }

  private async readParentNodeScope(
    agentId: string,
  ): Promise<{ attachedNodeIds: string[]; nextParentId: string | null } | null> {
    const live = this.agents.get(agentId);
    if (live) {
      return {
        attachedNodeIds: live.config.attachedNodeIds ?? [],
        nextParentId: nodeParent(live),
      };
    }
    // Behind any queued write, and absent while it is being deleted: a Node removal or deletion
    // still being saved must narrow the child, not the copy cached before it.
    const stored = await this.readQueuedStoredRecord(agentId);
    if (!stored) return null;
    // A parent stored without settings holds no Nodes; lifecycle-command reads it the same way.
    return {
      attachedNodeIds: stored.config?.attachedNodeIds ?? [],
      nextParentId: nodeParent(stored),
    };
  }

  private narrowChildNodesAgainstLiveAncestors(child: ManagedAgent): void {
    if (child.config.nodePolicy?.independent || !child.config.attachedNodeIds?.length) return;
    const visited = new Set<string>([child.id]);
    let cursor = nodeParent(child);
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = this.agents.get(cursor);
      if (!parent) return;
      intersectChildNodeBindingWithParent(child.config, parent.config.attachedNodeIds ?? []);
      cursor = nodeParent(parent);
    }
  }

  /**
   * A thread whose Nodes were cut to a caller that is not its Node parent takes the caller's
   * current Nodes and its chain as the bound. A caller that is gone leaves it none.
   */
  private async narrowChildNodesAgainstLaunchCaller(
    agentId: string,
    config: AgentSessionConfig,
    callerId: string,
  ): Promise<void> {
    if (config.nodePolicy?.independent || !config.attachedNodeIds?.length) return;
    const caller = await this.readParentNodeScope(callerId);
    if (!caller) {
      intersectChildNodeBindingWithParent(config, []);
      delete config.hostExcluded;
      return;
    }
    intersectChildNodeBindingWithParent(config, caller.attachedNodeIds);
    await this.narrowChildNodesAgainstAncestors(
      agentId,
      config,
      caller.nextParentId ?? undefined,
      null,
    );
  }

  /** The live pass of narrowChildNodesAgainstLaunchCaller, with no await before publication. */
  private narrowChildNodesAgainstLiveLaunchCaller(child: ManagedAgent, callerId: string): void {
    if (child.config.nodePolicy?.independent || !child.config.attachedNodeIds?.length) return;
    const visited = new Set<string>([child.id]);
    let cursor: string | null = callerId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const ancestor = this.agents.get(cursor);
      if (!ancestor) return;
      intersectChildNodeBindingWithParent(child.config, ancestor.config.attachedNodeIds ?? []);
      cursor = nodeParent(ancestor);
    }
  }

  private async narrowChildNodesAgainstAncestors(
    agentId: string,
    config: AgentSessionConfig,
    parentIdFromOptions: string | undefined,
    record: StoredAgentRecord | null,
  ): Promise<void> {
    if (config.nodePolicy?.independent) return;
    const initialParentId =
      parentIdFromOptions ??
      record?.createdByAgentId ??
      (record ? getParentAgentIdFromLabels(record.labels) : null);
    if (!initialParentId || !config.attachedNodeIds?.length) {
      return;
    }
    const visited = new Set<string>([agentId]);
    let cursor: string | null = initialParentId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = await this.readParentNodeScope(cursor);
      if (!parent) {
        // Without a launch selection, the worker relies on its ancestor for these Nodes.
        if (!config.nodeSelectionAtCreate) {
          intersectChildNodeBindingWithParent(config, []);
          delete config.hostExcluded;
        }
        break;
      }
      const beforeIds = [...(config.attachedNodeIds ?? [])];
      const beforePrimary = config.primaryNodeId;
      intersectChildNodeBindingWithParent(config, parent.attachedNodeIds);
      const afterSet = new Set(config.attachedNodeIds ?? []);
      const removedNodeIds = beforeIds.filter((id) => !afterSet.has(id));
      const clearedPrimary = beforePrimary && !config.primaryNodeId ? beforePrimary : undefined;
      if (removedNodeIds.length > 0 || clearedPrimary) {
        this.logger.info(
          { agentId, ancestorAgentId: cursor, removedNodeIds, clearedPrimary },
          "Narrowed child execution nodes against ancestor on resume",
        );
      }
      cursor = parent.nextParentId;
    }
  }

  // Include closed intermediates. A resume-time intersection alone misses a
  // revocation if the supervisor reattaches the Node before the worker reopens.
  private async cascadeNodeChanges(
    rootAgentId: string,
    updates: Pick<AgentMetadataPatch, "attachedNodeIds" | "attachedNodeFingerprints"> & {
      repinnedNodeIds?: string[];
    },
  ): Promise<void> {
    const parents = new Map<string, string | null>();
    for (const record of (await this.registry?.list()) ?? [])
      parents.set(record.id, nodeParent(record));
    for (const live of this.agents.values()) parents.set(live.id, nodeParent(live));
    const children = new Map<string, string[]>();
    for (const [id, parent] of parents) {
      if (!parent) continue;
      const ids = children.get(parent) ?? [];
      ids.push(id);
      children.set(parent, ids);
    }

    const pending = new Set([rootAgentId]);
    for (const parent of pending) {
      for (const id of children.get(parent) ?? []) {
        if (pending.has(id)) continue;
        await this.runLifecycleMutation(id, async () => {
          const child = this.agents.get(id) ?? (await this.registry?.get(id));
          if (!child || nodeParent(child) !== parent) return;
          pending.add(id);
          if (!child.config?.attachedNodeIds?.length) return;
          const config = { ...child.config };
          const narrowed =
            updates.attachedNodeIds !== undefined &&
            intersectChildNodeBindingWithParent(config, updates.attachedNodeIds);
          const repinned = applyRepinnedFingerprintsToConfig(
            config,
            updates.repinnedNodeIds ?? [],
            updates.attachedNodeFingerprints ?? {},
          );
          if (!narrowed && !repinned.length) return;
          await this.updateAgentMetadataUnlocked(id, {
            attachedNodeIds: config.attachedNodeIds,
            attachedNodeFingerprints: config.attachedNodeFingerprints ?? {},
            primaryNodeId: config.primaryNodeId ?? null,
          });
          this.logger.info(
            { rootAgentId, childAgentId: id, narrowed, repinned },
            "Updated descendant execution Node access",
          );
        });
      }
    }
  }

  private async applyLiveAgentNodeUpdates(
    liveAgent: ManagedAgent,
    updates: AgentMetadataUpdate,
  ): Promise<void> {
    if (updates.nodePolicy) liveAgent.config.nodePolicy = { ...updates.nodePolicy };
    if (updates.attachedNodeIds !== undefined) {
      liveAgent.config.attachedNodeIds = [...updates.attachedNodeIds];
      if (
        liveAgent.config.primaryNodeId &&
        !liveAgent.config.attachedNodeIds.includes(liveAgent.config.primaryNodeId)
      ) {
        delete liveAgent.config.primaryNodeId;
      }
    }
    if (updates.attachedNodeFingerprints !== undefined) {
      if (Object.keys(updates.attachedNodeFingerprints).length > 0) {
        liveAgent.config.attachedNodeFingerprints = { ...updates.attachedNodeFingerprints };
      } else {
        delete liveAgent.config.attachedNodeFingerprints;
      }
    }
    if (updates.primaryNodeId !== undefined) {
      if (updates.primaryNodeId) {
        liveAgent.config.primaryNodeId = updates.primaryNodeId;
      } else {
        delete liveAgent.config.primaryNodeId;
      }
    }
    if (updates.hostExcluded !== undefined) {
      if (updates.hostExcluded) {
        liveAgent.config.hostExcluded = true;
      } else {
        delete liveAgent.config.hostExcluded;
      }
    }
    await this.persistSnapshot(liveAgent);
    this.emitState(liveAgent);
  }

  private async updateAgentMetadataUnlocked(
    agentId: string,
    updates: AgentMetadataUpdate,
  ): Promise<{ labelWriteSkipped: boolean }> {
    const liveAgent = this.getAgent(agentId);
    if (liveAgent) {
      if (updates.title) {
        await this.setTitle(agentId, updates.title);
      }
      const labelWrite = updates.labels ? await this.writeLabels(agentId, updates.labels) : null;
      const hasNodeUpdates =
        updates.nodePolicy !== undefined ||
        updates.attachedNodeIds !== undefined ||
        updates.attachedNodeFingerprints !== undefined ||
        updates.primaryNodeId !== undefined ||
        updates.hostExcluded !== undefined;
      if (hasNodeUpdates) {
        await this.applyLiveAgentNodeUpdates(liveAgent, updates);
      }
      // A title or node change was broadcast, which already refreshes every view.
      return {
        labelWriteSkipped: labelWrite?.skipped === true && !updates.title && !hasNodeUpdates,
      };
    }

    await this.writeStoredMetadata(agentId, updates);
    return { labelWriteSkipped: false };
  }

  /** First-use Node pins being taken, by thread and Node, so concurrent calls share one. */
  private readonly firstUseNodePins = new Map<string, Promise<string>>();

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

  /**
   * What Vorteo wrote into the thread's queue and has not sent, such as another thread's message
   * saved at an account floor. A paused queue counts: its messages have not gone out either.
   */
  async unsentAutomaticMessages(agentId: string): Promise<QueueItem[]> {
    const snapshot = await this.messageQueueControl?.read?.(agentId);
    return (snapshot?.items ?? []).filter(
      (item) =>
        isAutomaticQueueItem(item) &&
        (item.delivery.status === "queued" || item.delivery.status === "dispatching"),
    );
  }

  /** The messages that wait for a thread's turn to end, on disk. Throws before it is opened. */
  threadQueue(): ThreadQueue {
    const queue = this.messageQueueControl;
    if (!queue?.read || !queue.mutate || !queue.messageState || !queue.subscribe)
      throw new Error("This daemon cannot queue messages for a thread.");
    return queue as ThreadQueue;
  }

  /** Notifies listeners whenever a thread is manually stopped, running or idle. */
  onManualStop(listener: (agentId: string) => void): () => void {
    this.manualStopListeners.add(listener);
    return () => this.manualStopListeners.delete(listener);
  }

  /** Queue an owner message for a thread; it is delivered now or when the active turn ends. */
  async queueOwnerMessage(agentId: string, messageId: string, text: string): Promise<void> {
    this.requireAgent(agentId);
    const queue = this.messageQueueControl;
    if (!queue?.queueOwnerMessage)
      throw new Error("This daemon cannot deliver messages to the thread.");
    await queue.queueOwnerMessage(agentId, messageId, text);
  }

  /** Whether this turn is over or being stopped, so nothing more should be handed to it. */
  private turnIsEnding(agentId: string, turnId: string | null): boolean {
    const stop = this.manualStopMarks.get(agentId);
    return (
      (stop && !stop.finished) ||
      this.pendingCancellations.has(agentId) ||
      this.interrupting.has(agentId) ||
      this.queueReviewGate(agentId).turnId !== turnId
    );
  }

  /** The account and running turn a queue review or pickup by this thread is checked against. */
  private queueReviewGate(agentId: string): import("../message-queue/store.js").QueueReviewGate {
    const agent = this.requireAgent(agentId);
    return {
      provider: agent.provider,
      ...(agent.config.profileId ? { profileId: agent.config.profileId } : {}),
      turnId: agent.activeForegroundTurnId ?? agent.activeTurnId ?? null,
    };
  }

  /** The account queue review would be tied to if the owner turned it on now. */
  queueReviewScope(agentId: string): import("../message-queue/store.js").QueueReviewScope | null {
    const agent = this.agents.get(agentId);
    if (!agent) return null;
    return {
      provider: agent.provider,
      ...(agent.config.profileId ? { profileId: agent.config.profileId } : {}),
    };
  }

  /** Excerpts of the queued owner messages this thread may take into its running turn. */
  async reviewQueuedMessages(agentId: string) {
    const queue = this.messageQueueControl;
    if (!queue?.reviewQueue)
      return { available: false as const, reason: "This daemon has no queue review." };
    const review = await queue.reviewQueue(agentId, this.queueReviewGate(agentId));
    if (!review.available) return review;
    const { snapshot: _snapshot, ...shown } = review;
    return shown;
  }

  /** Takes one reviewed message out of this thread's queue and returns it to the running turn. */
  async acceptQueuedMessage(
    agentId: string,
    input: import("../message-queue/review-tools.js").AcceptQueuedMessageInput,
  ) {
    const queue = this.messageQueueControl;
    if (!queue?.pickup) throw new Error("This daemon has no queue review.");
    const gate = this.queueReviewGate(agentId);
    const item = await queue.pickup(agentId, {
      messageId: input.id,
      reason: input.reason,
      gate,
      heldBack: () => this.turnIsEnding(agentId, gate.turnId),
    });
    // The provider never echoes a message it received as a tool result, so the conversation
    // gets it here, under the identity a reload restores it with from the queue's record.
    const agent = this.agents.get(agentId);
    if (agent) {
      // The message has left the queue, so the agent must get it whatever happens here.
      try {
        this.recordSubmittedPrompt(agent, item.text, item.id, "accepted", {
          messageId: item.id,
          ...(gate.turnId ? { turnId: gate.turnId } : {}),
          queuedMessage: item,
        });
        this.emitState(agent);
      } catch (error) {
        this.logger.error({ err: error, agentId }, "Could not show a taken queue message");
      }
    }
    return {
      accepted: true as const,
      id: item.id,
      from: "owner" as const,
      text: item.text,
      note: "The owner sent this message to this thread. It has left the queue; handle it in this turn.",
    };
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

  /** Supplies the durable inter-agent notifier used to wake supervisors when child questions climb. */
  setQuestionEscalationNotifier(notifier: QuestionEscalationNotifier | undefined): void {
    this.questionEscalationNotifier = notifier;
  }

  /**
   * The thread that created this one, as the daemon recorded it. The parent label is not used:
   * agents can write labels, and a reviewer may answer questions without the owner seeing them.
   */
  private async resolveQuestionParentId(agentId: string): Promise<string | null> {
    const live = this.agents.get(agentId);
    if (live) return live.createdByAgentId ?? null;
    const stored = await this.registry?.get(agentId);
    return stored?.createdByAgentId ?? null;
  }

  private isProviderUnavailableForSupervisor(provider: AgentProvider | undefined): boolean {
    if (!provider) return false;
    return (
      this.isProviderOutOfUse(provider) ||
      this.providerEnabled.get(provider) === false ||
      this.isAccountSignedOut(provider)
    );
  }

  private async isEligibleSupervisor(candidateId: string): Promise<boolean> {
    const live = this.agents.get(candidateId);
    const stored = live
      ? this.registry?.getLoadedRecord(candidateId)
      : await this.registry?.get(candidateId);
    if (!live && !stored) return false;
    const { quotaPausedAt, usageLimitHold, importHold } =
      (live ? live.config : stored?.config) ?? {};
    return isEligibleQuestionSupervisor({
      archivedAt: stored?.archivedAt,
      internal: live?.internal ?? stored?.internal,
      status: live ? live.lifecycle : (stored?.lastStatus ?? "closed"),
      quotaPausedAt,
      usageLimitHold,
      importHold,
      providerOutOfUse: this.isProviderUnavailableForSupervisor(live?.provider ?? stored?.provider),
    });
  }

  private async findNextQuestionSupervisor(
    fromAgentId: string,
    excludedIds?: ReadonlySet<string>,
  ): Promise<string | null> {
    if (!this.questionEscalationNotifier) return null;
    const seen = new Set<string>([fromAgentId, ...(excludedIds ?? [])]);
    let currentId: string | null = await this.resolveQuestionParentId(fromAgentId);
    while (currentId) {
      if (seen.has(currentId)) return null;
      seen.add(currentId);
      if (await this.isEligibleSupervisor(currentId)) return currentId;
      currentId = await this.resolveQuestionParentId(currentId);
    }
    return null;
  }

  private async agentTitleFor(agentId: string): Promise<string | undefined> {
    const live = this.agents.get(agentId);
    const title = live?.config.title ?? (await this.registry?.get(agentId))?.title;
    return title?.trim() || undefined;
  }

  private async syncQuestionState(
    agentId: string,
    questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[],
  ): Promise<void> {
    const live = this.agents.get(agentId);
    if (live) {
      live.questions = questions;
      this.emitState(live, { persist: false });
      return;
    }
    const stored = await this.registry?.get(agentId);
    if (stored) this.dispatchStoredAgentState(stored, { factsOnly: true });
  }

  /**
   * Records that a default time passed or that its thread was told, or takes that back when `at`
   * is null, and shows it to open apps. False when there was nothing to change.
   */
  async recordQuestionDefault(
    agentId: string,
    notice: DefaultNotice,
    mark: DefaultNoticeMark,
    at: string | null,
  ): Promise<boolean> {
    const questions = await this.requireRegistry().markDefaultNotice(agentId, notice, mark, at);
    if (questions) await this.syncQuestionState(agentId, questions);
    return questions !== null;
  }

  private questionTimerKey(agentId: string, questionId: string): string {
    return `${agentId}:${questionId}`;
  }

  private clearQuestionEscalationTimer(
    agentId: string,
    questionId: string,
    expectedReviewerId?: string,
  ): void {
    const key = this.questionTimerKey(agentId, questionId);
    const entry = this.questionEscalationTimers.get(key);
    if (entry && (!expectedReviewerId || entry.expectedReviewerId === expectedReviewerId)) {
      clearTimeout(entry.timer);
      this.questionEscalationTimers.delete(key);
    }
    const dispatched = this.dispatchedSupervisorQuestions.get(key);
    if (dispatched && (!expectedReviewerId || dispatched.reviewerId === expectedReviewerId)) {
      this.dispatchedSupervisorQuestions.delete(key);
    }
  }

  private clearQuestionEscalationTimersForAgent(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const [key, entry] of this.questionEscalationTimers.entries()) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(entry.timer);
      this.questionEscalationTimers.delete(key);
    }
    for (const [key, entry] of this.dispatchedSupervisorQuestions.entries()) {
      if (entry.originatorAgentId === agentId || entry.reviewerId === agentId) {
        this.dispatchedSupervisorQuestions.delete(key);
      }
    }
  }

  private clearAllQuestionEscalationTimers(): void {
    for (const entry of this.questionEscalationTimers.values()) clearTimeout(entry.timer);
    this.questionEscalationTimers.clear();
    this.dispatchedSupervisorQuestions.clear();
  }

  /** Records that a supervisor notification actually reached the reviewer's running turn. */
  markSupervisorQuestionDispatched(
    originatorAgentId: string,
    questionId: string,
    reviewerId: string,
  ): void {
    if (!this.acceptingAgentRegistrations) return;
    const key = this.questionTimerKey(originatorAgentId, questionId);
    this.dispatchedSupervisorQuestions.set(key, { originatorAgentId, questionId, reviewerId });
  }

  private async handleSupervisorTurnCompleted(reviewerId: string): Promise<void> {
    if (!this.acceptingAgentRegistrations) return;
    const pending: Array<{ originatorAgentId: string; questionId: string }> = [];
    for (const [key, entry] of this.dispatchedSupervisorQuestions.entries()) {
      if (entry.reviewerId !== reviewerId) continue;
      this.dispatchedSupervisorQuestions.delete(key);
      pending.push({ originatorAgentId: entry.originatorAgentId, questionId: entry.questionId });
    }
    const note = "Supervisor finished turn without resolving or escalating; auto-promoted.";
    for (const item of pending) {
      try {
        await this.stallEscalateQuestion(item.originatorAgentId, item.questionId, reviewerId, note);
      } catch (error) {
        this.logger.warn(
          {
            err: error,
            originatorAgentId: item.originatorAgentId,
            questionId: item.questionId,
            reviewerId,
          },
          "Question escalation after supervisor turn completion failed; scheduling retry",
        );
        this.scheduleQuestionEscalationRetry({
          originatorAgentId: item.originatorAgentId,
          questionId: item.questionId,
          expectedReviewerId: reviewerId,
          note,
          attempt: 0,
        });
      }
    }
  }

  /**
   * A report that `childAgentId` stopped was delivered into a turn of the thread that started it.
   * `observedAt` is the `updatedAt` of the state the report describes. Recorded only while that
   * stop is the child's latest: a report about a stop the child has since left says nothing about
   * the one it rests in now. Not recorded either when a turn of the starter was canceled before
   * this is saved, since the report may have been dropped with it. The first time stands if the
   * starter is told of the same stop again.
   */
  /**
   * Current cancellation/rejection epoch for `starterAgentId`, captured at dispatch time so a
   * late acknowledgment cannot record a stop whose starter turn already failed or was canceled.
   */
  stopNoticeEpoch(starterAgentId: string): number {
    return this.agents.get(starterAgentId)?.turnsCanceled ?? 0;
  }

  /**
   * Binds a stop-notice delivery to the starter's current/starting turn.
   * When `turnId` was already bound at the accepted-turn boundary (before staged provider events
   * ran), returns that exact token so early terminal events are never missed.
   */
  captureStopNoticeToken(starterAgentId: string, turnId?: string): StopNoticeToken {
    if (turnId) {
      const existing = this.turnStopNoticeTokens.get(starterAgentId)?.get(turnId);
      if (existing) return existing;
    }
    const token: StopNoticeToken = {
      starterAgentId,
      ...(turnId ? { turnId } : {}),
      outcome: "open",
      completedAt: null,
    };
    this.trackOpenStopNoticeToken(starterAgentId, token);
    if (turnId) this.rememberTurnStopNoticeToken(starterAgentId, turnId, token);
    return token;
  }

  /**
   * Binds `turnId` at the accepted-turn boundary before staged provider events release, attaching
   * `turnId` to any open untagged direct-dispatch tokens and pre-creating the turn's token.
   */
  private bindTurnStopNoticeToken(starterAgentId: string, turnId: string): StopNoticeToken {
    const open = this.openStopNoticeTokens.get(starterAgentId);
    if (open) {
      for (const candidate of open) {
        if (candidate.outcome === "open" && !candidate.turnId) {
          candidate.turnId = turnId;
        }
      }
    }
    return this.captureStopNoticeToken(starterAgentId, turnId);
  }

  private trackOpenStopNoticeToken(starterAgentId: string, token: StopNoticeToken): void {
    let set = this.openStopNoticeTokens.get(starterAgentId);
    if (!set) {
      set = new Set();
      this.openStopNoticeTokens.set(starterAgentId, set);
    }
    set.add(token);
  }

  private rememberTurnStopNoticeToken(
    starterAgentId: string,
    turnId: string,
    token: StopNoticeToken,
  ): void {
    let byTurn = this.turnStopNoticeTokens.get(starterAgentId);
    if (!byTurn) {
      byTurn = new Map();
      this.turnStopNoticeTokens.set(starterAgentId, byTurn);
    }
    byTurn.set(turnId, token);
    if (byTurn.size > MAX_TRACKED_STOP_TURNS) {
      const oldest = byTurn.keys().next().value;
      if (oldest !== undefined) {
        const evicted = byTurn.get(oldest);
        byTurn.delete(oldest);
        if (evicted) this.openStopNoticeTokens.get(starterAgentId)?.delete(evicted);
      }
    }
  }

  private recordStopOutcomeEvent(
    starterAgentId: string,
    kind: "completed" | "canceled",
    completedAt: string | null,
  ): void {
    const seq = (this.stopOutcomeSeqs.get(starterAgentId) ?? 0) + 1;
    this.stopOutcomeSeqs.set(starterAgentId, seq);
    let log = this.stopOutcomeLogs.get(starterAgentId);
    if (!log) {
      log = [];
      this.stopOutcomeLogs.set(starterAgentId, log);
    }
    log.push({ seq, kind, completedAt });
    if (log.length > MAX_TRACKED_STOP_TURNS) {
      const evicted = log.shift();
      if (evicted) this.stopOutcomeEvictedSeqs.set(starterAgentId, evicted.seq);
    }
  }

  /**
   * Resolves a token's effective outcome, including the first intervening turn completion or
   * cancellation that happened after a failed-turn token retired from active tracking.
   */
  private resolveStopNoticeTokenOutcome(
    starterAgentId: string,
    token: StopNoticeToken,
  ): { outcome: "open" | "completed" | "canceled"; completedAt: string | null } {
    if (token.outcome !== "open" || token.retiredAtSeq === undefined) {
      return { outcome: token.outcome, completedAt: token.completedAt };
    }
    const evictedThrough = this.stopOutcomeEvictedSeqs.get(starterAgentId) ?? 0;
    if (token.retiredAtSeq < evictedThrough) {
      // Retired before the bounded outcome window; fail safe so ancient stops are never resurrected.
      return { outcome: "canceled", completedAt: null };
    }
    const log = this.stopOutcomeLogs.get(starterAgentId);
    if (log) {
      for (const entry of log) {
        if (entry.seq > token.retiredAtSeq) {
          return { outcome: entry.kind, completedAt: entry.completedAt };
        }
      }
    }
    return { outcome: "open", completedAt: null };
  }

  /**
   * Retires active tracking for tokens of a turn that failed productively or with an ordinary
   * error, leaving their `outcome: "open"` intact and stamping `retiredAtSeq` so any in-flight
   * acknowledgment observes the first intervening cancellation or completion without unbounded
   * token retention.
   */
  private retireOpenStopNoticeTokens(starterAgentId: string, turnId?: string): void {
    const retiredAtSeq = this.stopOutcomeSeqs.get(starterAgentId) ?? 0;
    const tokens = this.openStopNoticeTokens.get(starterAgentId);
    if (tokens) {
      for (const token of tokens) {
        if (turnId && token.turnId && token.turnId !== turnId) continue;
        token.retiredAtSeq = retiredAtSeq;
        tokens.delete(token);
      }
      if (tokens.size === 0) this.openStopNoticeTokens.delete(starterAgentId);
    }
    if (turnId) {
      const bound = this.turnStopNoticeTokens.get(starterAgentId)?.get(turnId);
      if (bound && bound.outcome === "open" && bound.retiredAtSeq === undefined) {
        bound.retiredAtSeq = retiredAtSeq;
      }
    }
  }

  private recordCanceledStopTurn(starterAgentId: string, turnId: string): boolean {
    let set = this.canceledStopNoticeTurns.get(starterAgentId);
    if (!set) {
      set = new Set();
      this.canceledStopNoticeTurns.set(starterAgentId, set);
    }
    if (set.has(turnId)) return false;
    set.add(turnId);
    if (set.size > MAX_TRACKED_STOP_TURNS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return true;
  }

  private settleOpenStopNoticeTokens(
    starterAgentId: string,
    outcome: "completed" | "canceled",
    completedAt: string | null = null,
    turnId?: string,
  ): void {
    const tokens = this.openStopNoticeTokens.get(starterAgentId);
    if (tokens) {
      for (const token of tokens) {
        if (turnId && token.turnId && token.turnId !== turnId) continue;
        tokens.delete(token);
        if (token.outcome !== "open") continue;
        token.outcome = outcome;
        token.completedAt = completedAt;
      }
      if (tokens.size === 0) this.openStopNoticeTokens.delete(starterAgentId);
    }
    if (turnId) {
      const bound = this.turnStopNoticeTokens.get(starterAgentId)?.get(turnId);
      if (bound && bound.outcome === "open") {
        bound.outcome = outcome;
        bound.completedAt = completedAt;
      }
    }
  }

  private serializeStopFactsForStarter<T>(
    starterAgentId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.stopFactLanes.get(starterAgentId) ?? Promise.resolve();
    const result = previous.then(action, action);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.stopFactLanes.set(starterAgentId, tail);
    void tail.then(() => {
      if (this.stopFactLanes.get(starterAgentId) === tail) {
        this.stopFactLanes.delete(starterAgentId);
      }
      return undefined;
    });
    return result;
  }

  async noteStopNoticeTaken(
    childAgentId: string,
    starterAgentId: string,
    observedAt: string,
    captured?: number | StopNoticeToken,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) return;
    let token: StopNoticeToken | null = null;
    let canceledEpoch: number | null = null;
    if (typeof captured === "object" && captured !== null) {
      token = captured;
    } else if (typeof captured === "number") {
      canceledEpoch = captured;
    } else {
      token = this.captureStopNoticeToken(starterAgentId);
    }
    const effectiveTokenOutcome = () =>
      token ? this.resolveStopNoticeTokenOutcome(starterAgentId, token) : null;
    const isRejected = (): boolean => {
      const resolved = effectiveTokenOutcome();
      return resolved
        ? resolved.outcome === "canceled"
        : this.stopNoticeEpoch(starterAgentId) !== canceledEpoch;
    };

    await this.serializeStopFactsForStarter(starterAgentId, async () => {
      if (isRejected()) return;
      const child = this.agents.get(childAgentId);
      if (child && (child.activeTurnId || child.lifecycle === "running")) return;
      const at = this.nextStopFactTime(starterAgentId);
      const saved = await registry.updateStopFacts(childAgentId, (record) => {
        const resolved = effectiveTokenOutcome();
        if (
          getParentAgentIdFromLabels(record.labels) !== starterAgentId ||
          (record.stopSeenByParentAt && record.stopSeenByParentId === starterAgentId) ||
          describesEarlierStop(record.stopFactsResetAt, observedAt) ||
          (resolved
            ? resolved.outcome === "canceled"
            : this.stopNoticeEpoch(starterAgentId) !== canceledEpoch)
        ) {
          return null;
        }
        let handledAt: string | null = null;
        if (resolved?.outcome === "completed") {
          handledAt =
            resolved.completedAt && resolved.completedAt >= at
              ? resolved.completedAt
              : this.nextStopFactTime(starterAgentId);
        }
        return {
          stopSeenByParentId: starterAgentId,
          stopSeenByParentAt: at,
          stopHandledByParentAt: handledAt,
        };
      });
      if (saved) {
        const seenKey = `${starterAgentId}:${childAgentId}`;
        if (token?.turnId) this.childSeenTurnIds.set(seenKey, token.turnId);
        else this.childSeenTurnIds.delete(seenKey);
        this.publishStopFacts(saved);
      }
    });
  }

  /**
   * A thread's turn ended as completed. That handles the stops it was told of, unless the turn had
   * been asked to stop: Claude ends a turn it opened itself as completed when it is stopped, and
   * then withdraws the messages it had not started. A turn that finishes by itself just as it is
   * asked to stop counts as stopped too, since not told is the safer mistake.
   */
  private settleStopsToldTo(starter: ManagedAgent, turnId?: string): void {
    if (starter.turnAskedToStop === (starter.stopsLeft ?? 0)) {
      this.noteTurnCanceled(starter, turnId);
      return;
    }
    const completedAt = this.nextStopFactTime(starter.id);
    this.recordStopOutcomeEvent(starter.id, "completed", completedAt);
    this.settleOpenStopNoticeTokens(starter.id, "completed", completedAt, turnId);
    this.trackStopFactsWrite(starter.id, this.markStopsHandledBy(starter.id, completedAt));
  }

  /**
   * The present time, but later than the last one given for this starter. What a turn's end settles
   * is told by comparing times, and its end and the next turn's first report can be handled within
   * one millisecond.
   */
  private nextStopFactTime(starterAgentId: string): string {
    const starter = this.agents.get(starterAgentId);
    const at = Math.max(this.now(), (starter?.lastStopFactAt ?? 0) + 1);
    if (starter) starter.lastStopFactAt = at;
    return new Date(at).toISOString();
  }

  private noteTurnCanceled(starter: ManagedAgent, turnId?: string): void {
    if (turnId) this.recordCanceledStopTurn(starter.id, turnId);
    starter.turnsCanceled = (starter.turnsCanceled ?? 0) + 1;
    this.recordStopOutcomeEvent(starter.id, "canceled", null);
    this.settleOpenStopNoticeTokens(starter.id, "canceled", null, turnId);
    // A message the model had not taken goes with the turn. If one was already on its way to the
    // model, not told is the safer mistake.
    delete starter.steersNotTaken;
    // A current terminal cancellation clears all eligible unhandled seen notices (including one
    // left over from an earlier productive failure), unlike a delayed historical requeue.
    this.trackStopFactsWrite(starter.id, this.forgetUnhandledStopNotices(starter.id));
  }

  /**
   * An unproductive account-limit rejection returned a queued turn to the queue before model work
   * ran. Forget any unhandled stop notices attributed to that rejected attempt so a later unrelated
   * turn cannot mark them handled. Scoped to `turnId` and idempotent with terminal cancellation so
   * a delayed requeue can never cancel a newer turn's notice.
   */
  private noteQuotaRequeuedTurn(starterAgentId: string, turnId?: string): void {
    if (turnId && !this.recordCanceledStopTurn(starterAgentId, turnId)) {
      return;
    }
    const starter = this.agents.get(starterAgentId);
    if (starter && (!turnId || !starter.activeTurnId || starter.activeTurnId === turnId)) {
      starter.turnsCanceled = (starter.turnsCanceled ?? 0) + 1;
      delete starter.steersNotTaken;
    }
    this.settleOpenStopNoticeTokens(starterAgentId, "canceled", null, turnId);
    this.trackStopFactsWrite(
      starterAgentId,
      this.forgetUnhandledStopNotices(starterAgentId, turnId),
    );
  }

  /**
   * A thread finished a turn normally: every stop it had been told of counts as handled. This
   * says the starter got through a turn after being told, not that it read or acted on the result.
   */
  private async markStopsHandledBy(starterAgentId: string, completedAt?: string): Promise<void> {
    await this.changeStopsToldTo(starterAgentId, (endedAt) => ({
      stopHandledByParentAt: completedAt && completedAt >= endedAt ? completedAt : endedAt,
    }));
  }

  /**
   * A thread's turn was canceled. A report taken into that turn may have been dropped unread
   * (Claude withdraws a message it had not started), so the stops it was told of and has not
   * handled since count as not told. One it had in fact read stays unmarked: nothing tells it
   * again.
   */
  private async forgetUnhandledStopNotices(starterAgentId: string, turnId?: string): Promise<void> {
    await this.changeStopsToldTo(
      starterAgentId,
      () => ({
        stopSeenByParentId: null,
        stopSeenByParentAt: null,
      }),
      turnId
        ? (record) => {
            const seenTurn = this.childSeenTurnIds.get(`${starterAgentId}:${record.id}`);
            return !seenTurn || seenTurn === turnId;
          }
        : undefined,
    );
  }

  /**
   * Changes every sub-thread whose stop `starterAgentId` was told of and has not handled. Called as
   * its turn ends, and only what it was told by then counts: the writes below take time, and its
   * next turn can be told of another stop meanwhile.
   */
  private async changeStopsToldTo(
    starterAgentId: string,
    change: (endedAt: string) => StopFactsPatch,
    matches?: (record: StoredAgentRecord) => boolean,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) return;
    await this.serializeStopFactsForStarter(starterAgentId, async () => {
      const endedAt = this.nextStopFactTime(starterAgentId);
      const patch = change(endedAt);
      const startedHere = (record: StoredAgentRecord): boolean =>
        getParentAgentIdFromLabels(record.labels) === starterAgentId;
      const waiting = (record: StoredAgentRecord): boolean =>
        startedHere(record) &&
        record.stopSeenByParentId === starterAgentId &&
        record.stopSeenByParentAt !== undefined &&
        record.stopSeenByParentAt <= endedAt &&
        !record.stopHandledByParentAt &&
        (matches ? matches(record) : true);
      for (const record of await registry.list()) {
        // The list does not show a told mark that is still being written. The change itself waits
        // for that write, so only there can the mark be judged.
        if (!startedHere(record)) continue;
        const saved = await registry.updateStopFacts(record.id, (current) =>
          waiting(current) ? patch : null,
        );
        if (saved) this.publishStopFacts(saved);
      }
    });
  }

  /** Saves the opening sentence of the reply that ended a thread's turn, for the thread list. */
  private async recordResultSummary(agentId: string): Promise<void> {
    const registry = this.registry;
    if (!registry) return;
    const stopsLeft = this.agents.get(agentId)?.stopsLeft;
    const summary = summarizeResult(await this.latestReply(agentId));
    // The thread left this stop meanwhile and its facts were cleared: this reply is not its latest.
    if (this.agents.get(agentId)?.stopsLeft !== stopsLeft) return;
    const saved = await registry.updateStopFacts(agentId, () => ({
      resultSummary: summary ?? null,
    }));
    if (saved) this.publishStopFacts(saved);
  }

  /**
   * The reply that ended the latest turn, without reading the whole timeline: this runs when
   * every turn ends. A reply whose opening is no longer in memory gives its remembered part.
   */
  private async latestReply(agentId: string): Promise<string | null> {
    if (this.isPrivateFactoryAcceptance(agentId)) return null;
    const live = this.timelineStore.has(agentId)
      ? this.timelineStore.getLastAssistantMessage(agentId)
      : null;
    return live ?? (await this.durableTimelineStore?.getLastAssistantMessage(agentId)) ?? null;
  }

  /**
   * A thread has left its latest stop: a turn began, a turn failed to start, or its conversation
   * was rewound. What was recorded about that stop no longer applies.
   */
  private leaveLatestStop(agent: ManagedAgent): void {
    agent.stopsLeft = (agent.stopsLeft ?? 0) + 1;
    // A thread's `updatedAt` only moves forward, so every state read before this is older than
    // `resetAt` and every state read from here on is not. That tells a late report about the
    // stop just left from a report about the next one.
    const resetAt = this.touchUpdatedAt(agent).toISOString();
    this.trackStopFactsWrite(agent.id, this.clearStopFacts(agent.id, resetAt));
  }

  private async clearStopFacts(agentId: string, resetAt: string): Promise<void> {
    const before = { shown: false };
    const saved = await this.registry?.updateStopFacts(agentId, (record) => {
      before.shown = Boolean(record.stopSeenByParentAt || record.resultSummary);
      return {
        stopSeenByParentId: null,
        stopSeenByParentAt: null,
        stopHandledByParentAt: null,
        resultSummary: null,
        stopFactsResetAt: resetAt,
      };
    });
    if (!saved || !before.shown) return;
    // Facts are left out while a turn is open, so only a thread at rest has a change to send.
    const live = this.agents.get(agentId);
    if (!live?.activeTurnId && live?.lifecycle !== "running") this.publishStopFacts(saved);
  }

  private trackStopFactsWrite(agentId: string, write: Promise<unknown>): void {
    this.trackBackgroundTask(
      write.then(
        () => undefined,
        (err: unknown) => {
          this.logger.warn({ err, agentId }, "Failed to save a thread's stop facts");
        },
      ),
    );
  }

  /**
   * Re-sends a thread's state after its stored stop facts changed. Marked as facts only: the
   * thread's lifecycle did not change, and a stored thread's re-send would otherwise read as
   * closed to whoever waits for it to finish.
   */
  private publishStopFacts(record: StoredAgentRecord): void {
    if (record.internal) return;
    const live = this.agents.get(record.id);
    if (live) this.emitState(live, { persist: false, factsOnly: true });
    else this.dispatchStoredAgentState(record, { factsOnly: true });
  }

  /** Looks for quiet turns once a minute. */
  startQuietTurnSweep(intervalMs = 60_000): void {
    this.quietTurnTimer ??= setInterval(() => {
      try {
        this.sweepQuietTurns();
      } catch (error) {
        this.logger.warn({ err: error }, "Quiet turn sweep failed");
      }
    }, intervalMs);
    this.quietTurnTimer.unref?.();
  }

  /**
   * Sets `quietSince` on each watched turn whose provider has sent nothing for
   * `QUIET_TURN_AFTER_MS` while nothing on record explains the silence, and removes it when
   * something does. Clients are told only when the mark appears or goes; the next provider event
   * or the end of the turn also removes it.
   */
  sweepQuietTurns(now = this.now()): void {
    for (const agentId of this.quietTurns.watched()) {
      const agent = this.agents.get(agentId);
      if (!agent?.activeTurnId || agent.lifecycle !== "running") {
        this.quietTurns.close(agentId);
        continue;
      }
      const since = this.silenceExplained(agent) ? null : this.quietTurns.quietSince(agentId, now);
      const quietSince = since === null ? undefined : new Date(since).toISOString();
      if (quietSince === agent.quietSince) continue;
      agent.quietSince = quietSince;
      this.emitState(agent, { persist: false, factsOnly: true });
    }
  }

  /** Something on record says why an open turn is silent: it is waiting, not stalled. */
  private silenceExplained(agent: ManagedAgent): boolean {
    return (
      Boolean(agent.internal) ||
      agent.pendingPermissions.size > 0 ||
      agent.inFlightPermissionResponses.size > 0 ||
      Boolean(agent.rewind) ||
      hasActiveUsageLimitHold(agent.config) ||
      this.countActiveProviderSubagents(agent.id) > 0 ||
      this.hasRunningBackgroundWork(agent)
    );
  }

  /** Any live provider event ends a quiet spell. */
  private noteProviderEvent(agent: ManagedAgent, event: AgentStreamEvent): void {
    this.quietTurns.event(agent.id, this.now(), event);
    if (!agent.quietSince) return;
    agent.quietSince = undefined;
    this.emitState(agent, { persist: false, factsOnly: true });
  }

  private armQuestionEscalationTimer(
    originatorAgentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): void {
    this.clearQuestionEscalationTimer(originatorAgentId, question.id);
    if (!this.acceptingAgentRegistrations) return;
    if (question.status !== "open" || question.audience !== "supervisor") return;
    const reviewerId = question.reviewerAgentId;
    if (!reviewerId) return;
    const deadline = questionEscalationDeadline(
      question,
      this.questionEscalationConfig.timeoutMs,
      this.questionEscalationConfig.totalCapMs,
    );
    if (!deadline) return;
    const remaining = deadline.deadlineMs - this.now();
    const key = this.questionTimerKey(originatorAgentId, question.id);
    const timer = setTimeout(
      () => {
        if (this.questionEscalationTimers.get(key)?.timer === timer) {
          this.questionEscalationTimers.delete(key);
        }
        if (!this.acceptingAgentRegistrations) return;
        const nowMs = this.now();
        if (nowMs < deadline.deadlineMs) {
          this.armQuestionEscalationTimer(originatorAgentId, question);
          return;
        }
        const hitTotalCap = nowMs >= deadline.totalCapDeadlineMs;
        const note = hitTotalCap
          ? "Supervisor review exceeded total wait limit; auto-promoted to owner."
          : "Supervisor review timed out; auto-promoted.";
        void this.stallEscalateQuestion(originatorAgentId, question.id, reviewerId, note, {
          forceOwner: hitTotalCap,
        }).catch((error: unknown) => {
          this.logger.warn(
            { err: error, originatorAgentId, reviewerId, questionId: question.id },
            "Question stall escalation failed; scheduling retry",
          );
          this.scheduleQuestionEscalationRetry({
            originatorAgentId,
            questionId: question.id,
            expectedReviewerId: reviewerId,
            note,
            attempt: 0,
            forceOwner: hitTotalCap,
          });
        });
      },
      Math.max(0, remaining),
    );
    timer.unref?.();
    this.questionEscalationTimers.set(key, { timer, expectedReviewerId: reviewerId });
  }

  private scheduleQuestionEscalationRetry(input: {
    originatorAgentId: string;
    questionId: string;
    expectedReviewerId: string;
    note: string;
    attempt: number;
    startupRestore?: boolean;
    forceOwner?: boolean;
  }): void {
    const { originatorAgentId, questionId, expectedReviewerId, attempt } = input;
    const key = this.questionTimerKey(originatorAgentId, questionId);
    const existing = this.questionEscalationTimers.get(key);
    if (existing && existing.expectedReviewerId !== expectedReviewerId) return;
    this.clearQuestionEscalationTimer(originatorAgentId, questionId, expectedReviewerId);
    if (!this.acceptingAgentRegistrations) return;
    const fastDelays = this.questionEscalationConfig.retryDelaysMs;
    const usingFallback = attempt >= fastDelays.length;
    if (attempt === fastDelays.length) {
      this.logger.warn(
        { originatorAgentId, questionId, expectedReviewerId, attempts: attempt },
        "Fast question escalation retries exhausted; switching to coarse periodic fallback",
      );
    }
    const delayMs = Math.max(
      0,
      usingFallback ? this.questionEscalationConfig.fallbackRetryMs : (fastDelays[attempt] ?? 0),
    );
    const timer = setTimeout(() => {
      if (this.questionEscalationTimers.get(key)?.timer === timer) {
        this.questionEscalationTimers.delete(key);
      }
      if (!this.acceptingAgentRegistrations) return;
      void this.retryQuestionEscalation(input);
    }, delayMs);
    timer.unref?.();
    this.questionEscalationTimers.set(key, { timer, expectedReviewerId });
  }

  private async retryQuestionEscalation(input: {
    originatorAgentId: string;
    questionId: string;
    expectedReviewerId: string;
    note: string;
    attempt: number;
    startupRestore?: boolean;
    forceOwner?: boolean;
  }): Promise<void> {
    const { originatorAgentId, questionId, expectedReviewerId, note, attempt, startupRestore } =
      input;
    if (!this.registry || !this.acceptingAgentRegistrations) return;
    try {
      const record = await this.registry.get(originatorAgentId);
      if (!this.acceptingAgentRegistrations || !record || record.archivedAt) return;
      const current = (record.questions ?? []).find((item) => item.id === questionId);
      if (
        !current ||
        current.status !== "open" ||
        current.audience !== "supervisor" ||
        current.reviewerAgentId !== expectedReviewerId
      ) {
        return;
      }
      if (startupRestore) {
        await this.restoreSingleQuestionTimer(originatorAgentId, current, expectedReviewerId);
      } else {
        await this.stallEscalateQuestion(originatorAgentId, questionId, expectedReviewerId, note, {
          forceOwner: input.forceOwner,
        });
      }
    } catch (error) {
      if (error instanceof QuestionError) return;
      const nextAttempt = Math.min(attempt + 1, this.questionEscalationConfig.retryDelaysMs.length);
      this.logger.warn(
        { err: error, originatorAgentId, questionId, expectedReviewerId, attempt: nextAttempt },
        "Question escalation retry failed; scheduling next retry",
      );
      this.scheduleQuestionEscalationRetry({
        ...input,
        attempt: nextAttempt,
      });
    }
  }

  private async notifyQuestionSupervisor(
    originatorAgentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[] | null> {
    const notifier = this.questionEscalationNotifier;
    const reviewerId = question.reviewerAgentId;
    if (!notifier || !reviewerId || question.audience !== "supervisor") return null;
    if (!(await this.isEligibleSupervisor(reviewerId))) {
      return this.stallEscalateQuestion(
        originatorAgentId,
        question.id,
        reviewerId,
        "Supervisor became unavailable before delivery; auto-promoted.",
      );
    }
    const live = this.agents.get(originatorAgentId);
    const stored = live ? null : await this.registry?.get(originatorAgentId);
    const entry: ChildQuestionEntry = {
      agentId: originatorAgentId,
      agentTitle: live?.config.title ?? stored?.title ?? null,
      workspaceId: live?.workspaceId ?? stored?.workspaceId ?? null,
      question,
    };
    try {
      await notifier({
        recipientId: reviewerId,
        questionId: question.id,
        messageId: questionReviewMessageId(question.id, reviewerId),
        text: formatSupervisorQuestionPrompt(entry),
        sourceAgentId: originatorAgentId,
        sourceAgentTitle: entry.agentTitle,
      });
      return null;
    } catch (error) {
      this.logger.warn(
        { err: error, originatorAgentId, reviewerId, questionId: question.id },
        "Failed to notify supervisor of child question; auto-advancing",
      );
      if (!this.acceptingAgentRegistrations || isRestartHoldError(error)) return null;
      return this.escalateAfterSupervisorNotificationFailure(
        originatorAgentId,
        question.id,
        reviewerId,
      );
    }
  }

  private async escalateAfterSupervisorNotificationFailure(
    originatorAgentId: string,
    questionId: string,
    reviewerId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[] | null> {
    if (!this.acceptingAgentRegistrations) return null;
    const fallbackNote = "Supervisor could not be reached; auto-promoted.";
    try {
      return await this.stallEscalateQuestion(
        originatorAgentId,
        questionId,
        reviewerId,
        fallbackNote,
      );
    } catch (fallbackError) {
      if (fallbackError instanceof QuestionError) return null;
      this.logger.warn(
        { err: fallbackError, originatorAgentId, reviewerId, questionId },
        "Fallback escalation after supervisor notification failure failed; scheduling bounded retry",
      );
      this.scheduleQuestionEscalationRetry({
        originatorAgentId,
        questionId,
        expectedReviewerId: reviewerId,
        note: fallbackNote,
        attempt: 0,
      });
      return null;
    }
  }

  /** Auto-promotes a child question when an async supervisor delivery fails outside shutdown/hold. */
  async handleSupervisorNotificationFailure(
    originatorAgentId: string,
    questionId: string,
    reviewerAgentId: string,
  ): Promise<void> {
    await this.escalateAfterSupervisorNotificationFailure(
      originatorAgentId,
      questionId,
      reviewerAgentId,
    );
  }

  private async stallEscalateQuestion(
    originatorAgentId: string,
    questionId: string,
    reviewerAgentId: string,
    note: string,
    options?: { forceOwner?: boolean },
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[] | null> {
    if (!this.registry || !this.acceptingAgentRegistrations) return null;
    const record = await this.registry.get(originatorAgentId);
    const current = record?.questions?.find((item) => item.id === questionId);
    if (
      !record ||
      record.archivedAt ||
      !current ||
      current.status !== "open" ||
      current.audience !== "supervisor" ||
      current.reviewerAgentId !== reviewerAgentId
    ) {
      return null;
    }
    const askedAt = Date.parse(current.askedAt);
    const totalCapReached =
      options?.forceOwner === true ||
      (!Number.isNaN(askedAt) && this.now() - askedAt >= this.questionEscalationConfig.totalCapMs);
    const nextReviewerAgentId = totalCapReached
      ? null
      : await this.findNextQuestionSupervisor(reviewerAgentId, new Set([originatorAgentId]));
    const reviewerTitle = await this.agentTitleFor(reviewerAgentId);
    let escalated: import("@getpaseo/protocol/agent-questions").AgentQuestion;
    let questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
    try {
      const outcome = await this.registry.escalateQuestion(originatorAgentId, {
        questionId,
        reviewerAgentId,
        reviewerTitle,
        nextReviewerAgentId,
        note,
        stall: true,
      });
      escalated = outcome.escalated;
      questions = outcome.questions;
    } catch (error) {
      if (error instanceof QuestionError) return null;
      throw error;
    }
    this.clearQuestionEscalationTimer(originatorAgentId, questionId, reviewerAgentId);
    await this.syncQuestionState(originatorAgentId, questions);
    this.announcePromotedQuestion(originatorAgentId, escalated);
    if (escalated.audience === "supervisor" && escalated.reviewerAgentId) {
      this.armQuestionEscalationTimer(originatorAgentId, escalated);
      const nextFallback = await this.notifyQuestionSupervisor(originatorAgentId, escalated);
      if (nextFallback) return nextFallback;
    }
    return questions;
  }

  private async safeHandleSupervisorUnavailable(
    unavailableAgentId: string,
    note = "Supervisor thread was archived; auto-promoted.",
  ): Promise<void> {
    try {
      await this.handleSupervisorUnavailable(unavailableAgentId, note);
    } catch (error) {
      this.logger.warn(
        { err: error, unavailableAgentId },
        "Failed to promote child questions after supervisor became unavailable",
      );
    }
  }

  private async handleSupervisorUnavailable(
    unavailableAgentId: string,
    note: string,
  ): Promise<void> {
    if (!this.registry || !this.acceptingAgentRegistrations) return;
    const records = await this.registry.list();
    for (const record of records) {
      if (record.archivedAt) continue;
      const live = this.agents.get(record.id);
      const questions = live?.questions ?? record.questions ?? [];
      for (const question of questions) {
        if (
          question.status !== "open" ||
          question.audience !== "supervisor" ||
          question.reviewerAgentId !== unavailableAgentId
        ) {
          continue;
        }
        try {
          await this.stallEscalateQuestion(record.id, question.id, unavailableAgentId, note);
        } catch (error) {
          this.logger.warn(
            { err: error, agentId: record.id, questionId: question.id, unavailableAgentId },
            "Failed to promote child question after supervisor became unavailable; scheduling retry",
          );
          this.scheduleQuestionEscalationRetry({
            originatorAgentId: record.id,
            questionId: question.id,
            expectedReviewerId: unavailableAgentId,
            note,
            attempt: 0,
          });
        }
      }
    }
  }

  /** Re-arms stall timers and re-notifies live supervisors for open triage questions on startup. */
  async restoreQuestionEscalationTimers(): Promise<void> {
    if (!this.registry) return;
    const records = await this.registry.list();
    for (const record of records) {
      if (record.archivedAt) continue;
      for (const question of record.questions ?? []) {
        if (question.status !== "open" || question.audience !== "supervisor") continue;
        const reviewerId = question.reviewerAgentId;
        if (!reviewerId) continue;
        try {
          await this.restoreSingleQuestionTimer(record.id, question, reviewerId);
        } catch (error) {
          this.logger.warn(
            { err: error, agentId: record.id, questionId: question.id, reviewerId },
            "Failed to restore supervisor question escalation timer; scheduling retry",
          );
          this.scheduleQuestionEscalationRetry({
            originatorAgentId: record.id,
            questionId: question.id,
            expectedReviewerId: reviewerId,
            note: "Supervisor review timed out; auto-promoted.",
            attempt: 0,
            startupRestore: true,
          });
        }
      }
    }
  }

  private async restoreSingleQuestionTimer(
    originatorAgentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
    reviewerId: string,
  ): Promise<void> {
    if (!(await this.isEligibleSupervisor(reviewerId))) {
      await this.stallEscalateQuestion(
        originatorAgentId,
        question.id,
        reviewerId,
        "Supervisor thread unavailable on startup; auto-promoted.",
      );
      return;
    }
    const deadline = questionEscalationDeadline(
      question,
      this.questionEscalationConfig.timeoutMs,
      this.questionEscalationConfig.totalCapMs,
    );
    const nowMs = this.now();
    if (deadline && nowMs >= deadline.deadlineMs) {
      const hitTotalCap = nowMs >= deadline.totalCapDeadlineMs;
      await this.stallEscalateQuestion(
        originatorAgentId,
        question.id,
        reviewerId,
        hitTotalCap
          ? "Supervisor review exceeded total wait limit; auto-promoted to owner."
          : "Supervisor review timed out; auto-promoted.",
        { forceOwner: hitTotalCap },
      );
      return;
    }
    this.armQuestionEscalationTimer(originatorAgentId, question);
    await this.notifyQuestionSupervisor(originatorAgentId, question);
  }

  /** Lists open child questions currently waiting on this supervisor thread. */
  async listChildQuestions(reviewerAgentId: string): Promise<ChildQuestionEntry[]> {
    const records = await this.requireRegistry().list();
    const entries: ChildQuestionEntry[] = [];
    for (const record of records) {
      if (record.archivedAt) continue;
      const live = this.agents.get(record.id);
      const questions = live?.questions ?? record.questions ?? [];
      for (const question of questions) {
        if (
          question.status === "open" &&
          question.audience === "supervisor" &&
          question.reviewerAgentId === reviewerAgentId
        ) {
          entries.push({
            agentId: record.id,
            agentTitle: live?.config.title ?? record.title ?? null,
            workspaceId: live?.workspaceId ?? record.workspaceId ?? null,
            question: structuredClone(question),
          });
        }
      }
    }
    return entries.sort((left, right) =>
      (left.question.reviewerAssignedAt ?? left.question.askedAt).localeCompare(
        right.question.reviewerAssignedAt ?? right.question.askedAt,
      ),
    );
  }

  /** Supervisor answers a subagent's open question directly and wakes the subagent. */
  async resolveChildQuestion(
    reviewerAgentId: string,
    input: {
      agentId: string;
      questionId: string;
      answer: string;
      optionIds?: string[];
      note?: string;
    },
  ): Promise<{ question: import("@getpaseo/protocol/agent-questions").AgentQuestion }> {
    if (!this.messageQueueControl?.queueQuestionAnswer) {
      throw new QuestionError("unavailable", "This daemon cannot deliver answers to the thread.");
    }
    const supervisorTitle = await this.agentTitleFor(reviewerAgentId);
    const { questions, answered } = await this.requireRegistry().resolveQuestionBySupervisor(
      input.agentId,
      {
        questionId: input.questionId,
        supervisorAgentId: reviewerAgentId,
        supervisorTitle,
        answer: input.answer,
        optionIds: input.optionIds,
        note: input.note,
      },
    );
    this.clearQuestionEscalationTimer(input.agentId, input.questionId);
    await this.syncQuestionState(input.agentId, questions);
    let latest = answered;
    if (!answered.answerDeliveredAt) {
      const delivered = await this.deliverAnswer(input.agentId, answered);
      latest = delivered.find((item) => item.id === input.questionId) ?? answered;
    }
    return { question: structuredClone(latest) };
  }

  private async assertEscalatableChildQuestion(
    agentId: string,
    questionId: string,
    reviewerAgentId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion> {
    const record = await this.requireRegistry().get(agentId);
    if (!record) throw new QuestionError("not_found", "Thread not found.");
    if (record.archivedAt) {
      throw new QuestionError("not_found", "Only an active thread can escalate questions.");
    }
    const existing = (record.questions ?? []).find((item) => item.id === questionId);
    if (!existing) throw new QuestionError("not_found", `Question ${questionId} does not exist.`);
    if (existing.status !== "open") {
      throw new QuestionError(
        "conflict",
        `Only open questions can be escalated; this one is ${existing.status}.`,
      );
    }
    if (existing.audience !== "supervisor" || existing.reviewerAgentId !== reviewerAgentId) {
      throw new QuestionError(
        "conflict",
        "This question is not currently assigned to you for supervisor review.",
      );
    }
    return existing;
  }

  /**
   * Supervisor passes a subagent's open question up the ladder — optionally polishing the
   * wording and publishing an upgraded visual artifact directly onto the originator's gallery.
   */
  async escalateChildQuestion(
    reviewerAgentId: string,
    input: {
      agentId: string;
      questionId: string;
      question?: string;
      why?: string;
      recommendedDefault?: string;
      note?: string;
      artifact?: PublishPreviewInput;
    },
  ): Promise<{
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion;
    artifactVersion?: PreviewVersion;
  }> {
    const existing = await this.assertEscalatableChildQuestion(
      input.agentId,
      input.questionId,
      reviewerAgentId,
    );

    let artifactVersion: PreviewVersion | undefined;
    let nextWhy = input.why;
    if (input.artifact) {
      if (!this.previews) {
        throw new QuestionError("unavailable", "Preview artifacts are not enabled on this daemon.");
      }
      // Publish onto the originator thread so the visual stays in the originator's workspace gallery.
      artifactVersion = await this.previews.publish(input.artifact, input.agentId);
      nextWhy = mergeUpgradedArtifactIntoWhy(input.why ?? existing.why, artifactVersion);
    }

    let questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
    let escalated: import("@getpaseo/protocol/agent-questions").AgentQuestion;
    try {
      const askedAt = Date.parse(existing.askedAt);
      const totalCapReached =
        !Number.isNaN(askedAt) && this.now() - askedAt >= this.questionEscalationConfig.totalCapMs;
      const nextReviewerAgentId = totalCapReached
        ? null
        : await this.findNextQuestionSupervisor(reviewerAgentId, new Set([input.agentId]));
      const reviewerTitle = await this.agentTitleFor(reviewerAgentId);
      const outcome = await this.requireRegistry().escalateQuestion(input.agentId, {
        questionId: input.questionId,
        reviewerAgentId,
        reviewerTitle,
        nextReviewerAgentId,
        question: input.question,
        why: nextWhy,
        recommendedDefault: input.recommendedDefault,
        note: input.note,
      });
      questions = outcome.questions;
      escalated = outcome.escalated;
    } catch (error) {
      if (artifactVersion) {
        await this.previews
          ?.removeArtifact({ versionId: artifactVersion.id }, input.agentId)
          .catch(() => undefined);
      }
      throw error;
    }
    this.clearQuestionEscalationTimer(input.agentId, input.questionId, reviewerAgentId);
    await this.syncQuestionState(input.agentId, questions);
    this.announcePromotedQuestion(input.agentId, escalated);
    let latest = escalated;
    if (escalated.audience === "supervisor" && escalated.reviewerAgentId) {
      this.armQuestionEscalationTimer(input.agentId, escalated);
      const fallback = await this.notifyQuestionSupervisor(input.agentId, escalated);
      if (fallback) latest = fallback.find((item) => item.id === input.questionId) ?? escalated;
    }
    return {
      question: structuredClone(latest),
      ...(artifactVersion ? { artifactVersion } : {}),
    };
  }

  private async maybeNotifyNewSupervisorQuestion(
    agentId: string,
    questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[],
    questionId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const saved = questions.find((item) => item.id === questionId);
    if (!saved || saved.status !== "open" || saved.audience !== "supervisor") return questions;
    if (!saved.reviewerAgentId) return questions;
    this.armQuestionEscalationTimer(agentId, saved);
    const fallback = await this.notifyQuestionSupervisor(agentId, saved);
    return fallback ?? questions;
  }

  setProseQuestionExtractor(extractor: ProseQuestionExtractor | null): void {
    this.proseQuestionExtractor = extractor;
  }

  isProseTurnStillLatest(agentId: string, turnEpoch: string, turnEndSeq: number): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || !this.timelineStore.has(agentId)) return false;
    if (this.timelineStore.getEpoch(agentId) !== turnEpoch) return false;
    if (this.hasInFlightRun(agentId)) return false;
    if (hasNewTurnTriggerAfterSeq(this.timelineStore.getRows(agentId), turnEndSeq)) return false;
    return !(agent.questions ?? []).some(
      (question) =>
        question.status !== "withdrawn" &&
        question.askedEpoch === turnEpoch &&
        question.askedSeq !== undefined &&
        question.askedSeq > turnEndSeq,
    );
  }

  private shouldBypassQuestionSupervisor(
    agent: ManagedAgent,
    mutation: Extract<
      import("@getpaseo/protocol/agent-questions").QuestionMutation,
      { operation: "ask" }
    >,
    options: { askedBy?: string } | undefined,
  ): boolean {
    if (agent.internal || agent.lastUserMessageAt !== null) return true;
    if (options?.askedBy === AUTO_EXTRACT_ASKED_BY) return true;
    if (options?.askedBy?.startsWith(DAEMON_ASKED_BY_PREFIX)) return true;
    if (questionHasOptionMedia(mutation.input)) return true;
    return mutation.audience === "owner";
  }

  private async resolveInitialQuestionRouting(
    agent: ManagedAgent,
    mutation: import("@getpaseo/protocol/agent-questions").QuestionMutation,
    priorQuestion: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
    options: { askedBy?: string } | undefined,
  ): Promise<InitialQuestionRouting | undefined> {
    if (mutation.operation !== "ask" || priorQuestion) return undefined;
    if (mutation.audience === "owner") return { audience: "owner" };
    if (this.shouldBypassQuestionSupervisor(agent, mutation, options)) return undefined;
    const reviewerAgentId = await this.findNextQuestionSupervisor(agent.id);
    if (!reviewerAgentId) return undefined;
    return {
      audience: "supervisor",
      reviewerAgentId,
      ...(agent.config.title ? { askedByTitle: agent.config.title } : {}),
    };
  }

  async mutateQuestions(
    agentId: string,
    requested: import("@getpaseo/protocol/agent-questions").QuestionMutation,
    options?: { askedBy?: string },
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const agent = this.requireAgent(agentId);
    const mutation =
      requested.operation === "ask"
        ? { ...requested, id: requested.id || randomUUID() }
        : requested;
    // Also read for an ask: a retried ask reuses its ID and must not be announced twice.
    const priorQuestions = await this.readQuestions(agentId);
    const priorQuestion = priorQuestions.find((item) => item.id === mutation.id);
    const newlyFrozenIds: string[] = [];
    let questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
    const routing = await this.resolveInitialQuestionRouting(
      agent,
      mutation,
      priorQuestion,
      options,
    );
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
        routing,
        ...(options?.askedBy ? { askedBy: options.askedBy } : {}),
        refuseNewAsk: () => this.isQuestionArchiveFenced(agentId),
      });
    } catch (error) {
      await Promise.all(
        newlyFrozenIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
      );
      throw error;
    }
    const promoted = this.settleQuestionReview(agentId, mutation, priorQuestion, questions);
    // Retiring or trimming a question frees media no remaining question refers to.
    if (mutation.operation === "update" || mutation.operation === "withdraw") {
      await this.removeUnreferencedQuestionMedia(priorQuestions, questions);
    }
    agent.questions = questions;
    this.emitState(agent, { persist: false });
    if (mutation.operation === "withdraw") this.onQuestionChanged?.(agentId, mutation.id);
    if (mutation.operation === "ask" && !priorQuestion) {
      this.announceQuestion(
        agentId,
        questions.find((item) => item.id === mutation.id),
      );
      questions = await this.maybeNotifyNewSupervisorQuestion(agentId, questions, mutation.id);
    }
    // A retry for the owner or an update with pictures can promote a question under review.
    if (promoted) this.announcePromotedQuestion(agentId, promoted);
    return structuredClone(questions);
  }

  /**
   * Stops the review timer when a question leaves parent review or is withdrawn, and returns the
   * question when the change handed it to the owner.
   */
  private settleQuestionReview(
    agentId: string,
    mutation: import("@getpaseo/protocol/agent-questions").QuestionMutation,
    prior: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
    questions: readonly import("@getpaseo/protocol/agent-questions").AgentQuestion[],
  ): import("@getpaseo/protocol/agent-questions").AgentQuestion | null {
    const id = mutation.id;
    if (!prior || !id) return null;
    const next = questions.find((item) => item.id === id);
    const leftReview =
      prior.status === "open" && prior.audience === "supervisor" && next?.audience !== "supervisor";
    if (leftReview || mutation.operation === "withdraw")
      this.clearQuestionEscalationTimer(agentId, id);
    return leftReview && next ? next : null;
  }

  private async removeUnreferencedQuestionMedia(
    priorQuestions: readonly import("@getpaseo/protocol/agent-questions").AgentQuestion[],
    nextQuestions: readonly import("@getpaseo/protocol/agent-questions").AgentQuestion[],
  ): Promise<void> {
    if (!this.previews) return;
    const keptMediaIds = new Set(
      nextQuestions
        .filter((candidate) => candidate.status !== "withdrawn")
        .flatMap((candidate) => collectQuestionMediaIds(candidate)),
    );
    const retiredMediaIds = new Set<string>();
    for (const candidate of priorQuestions) {
      for (const id of collectQuestionMediaIds(candidate)) {
        if (!keptMediaIds.has(id)) retiredMediaIds.add(id);
      }
    }
    if (retiredMediaIds.size === 0) return;
    await Promise.all(
      Array.from(retiredMediaIds, (id) =>
        this.previews?.removeQuestionMedia(id).catch(() => undefined),
      ),
    );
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

  /**
   * The owner puts an open question off or brings it back. The thread is neither loaded nor told,
   * and nobody is notified; clients see the change in the thread's state.
   */
  async setQuestionPostponed(
    agentId: string,
    input: import("./questions/model.js").PostponeQuestionInput,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion> {
    const { questions, question } = await this.requireRegistry().setQuestionPostponed(
      agentId,
      input,
    );
    await this.syncQuestionState(agentId, questions);
    return question;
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
    const existing = mutation.id
      ? (await this.readQuestions(agentId)).find((item) => item.id === mutation.id)
      : undefined;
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
  /** Resolve a frozen question-media token to its local file path for same-host agent tools. */
  async resolveQuestionMediaPath(mediaId: string): Promise<string | null> {
    const resolved = await this.previews?.resolveQuestionMedia(mediaId);
    return resolved?.file ?? null;
  }

  /** Resolve existing answer idempotency or freeze new uploaded answer images before persistence. */
  private async prepareAnswerMediaForSave(
    existing: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
    input: import("./questions/model.js").OwnerAnswerInput & {
      attachments?: import("@getpaseo/protocol/agent-questions").QuestionAnswerUpload[];
      uploadsHome?: string;
    },
  ): Promise<{
    answerMedia: import("@getpaseo/protocol/agent-questions").QuestionAnswerMedia[] | undefined;
    newlyFrozenIds: string[];
  }> {
    if (existing?.status === "withdrawn") {
      throw new QuestionError(
        "conflict",
        "The agent withdrew this question; it no longer needs an answer.",
      );
    }
    if (existing?.status === "answered") {
      const incoming =
        input.attachments ??
        input.answerMedia?.map((item) => ({ ...item, id: item.attachmentId ?? item.id }));
      if (
        existing.answer !== input.answer ||
        !sameAnswerAttachments(existing.answerMedia, incoming)
      ) {
        throw new QuestionError("conflict", "This question was already answered.");
      }
      return { answerMedia: existing.answerMedia, newlyFrozenIds: [] };
    }
    if (!input.attachments?.length) {
      return { answerMedia: input.answerMedia, newlyFrozenIds: [] };
    }
    if (!this.previews || !input.uploadsHome) {
      throw new QuestionError(
        "unavailable",
        "Question answer file storage is unavailable on this daemon.",
      );
    }
    const frozen = await freezeUploadedAnswerMedia(
      input.attachments,
      input.uploadsHome,
      this.previews,
    );
    return { answerMedia: frozen.media, newlyFrozenIds: frozen.newlyFrozenIds };
  }

  private async validateAnswerLeadLaunch(
    agentId: string,
    launch: LeadLaunchRecord | null | undefined,
    input: {
      attachments?: import("@getpaseo/protocol/agent-questions").QuestionAnswerUpload[];
      answerMedia?: import("@getpaseo/protocol/agent-questions").QuestionAnswerMedia[];
    },
  ): Promise<void> {
    if (!launch) return;
    if (leadLaunchExpired(launch, Date.now())) {
      await this.closeExpiredLeadLaunch(agentId, launch.id, Date.now());
      throw new QuestionError(
        "conflict",
        "This launch request expired after 24 hours, so nothing was started. The agent can ask again.",
      );
    }
    if (input.attachments?.length || input.answerMedia?.length) {
      throw new QuestionError(
        "invalid",
        "Launch confirmation questions do not accept image attachments.",
      );
    }
  }

  async answerQuestion(
    agentId: string,
    input: import("./questions/model.js").OwnerAnswerInput & {
      attachments?: import("@getpaseo/protocol/agent-questions").QuestionAnswerUpload[];
      uploadsHome?: string;
    },
    hooks: {
      /** Loads the thread. Called only for an answer that starts a lead, which needs it live. */
      ensureLoaded?: () => Promise<unknown>;
      /** Called once the answer is saved and broadcast, before it is queued for the thread. */
      onSaved?: (questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[]) => void;
    } = {},
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const startedAt = performance.now();
    if (!this.messageQueueControl?.queueQuestionAnswer)
      throw new QuestionError("unavailable", "This daemon cannot deliver answers to the thread.");
    const launch = await this.requireRegistry().readLeadLaunch(agentId, input.questionId);
    // An ordinary answer is saved without loading its thread: reloading an idle thread first
    // made the owner wait for a provider start. The queue loads the thread when it delivers.
    if (launch) await hooks.ensureLoaded?.();
    await this.validateAnswerLeadLaunch(agentId, launch, input);
    const existing = (await this.readQuestions(agentId)).find(
      (item) => item.id === input.questionId,
    );
    if ((launch || isRunQuestion(existing)) && existing?.status === "open") {
      // Such an answer must name exactly one stored option; free text is never interpreted.
      try {
        input = { ...input, optionIds: [chosenOptionId(existing, input)], source: "option" };
      } catch (error) {
        if (!launch) throw new QuestionError("invalid", "Choose one of the listed options.");
        throw new QuestionError("invalid", (error as Error).message);
      }
    }
    const { answerMedia, newlyFrozenIds } = await this.prepareAnswerMediaForSave(existing, input);
    // Recovery must not settle this launch between the answer's write and its claim.
    const guarded = launch && !this.leadLaunchesInFlight.has(launch.id) ? launch.id : null;
    if (guarded) this.leadLaunchesInFlight.add(guarded);
    try {
      const { questions, answered } = await this.commitAnswerWithRollback(
        agentId,
        input,
        answerMedia,
        newlyFrozenIds,
      );
      this.clearQuestionEscalationTimer(agentId, input.questionId);
      const loaded = this.agents.has(agentId);
      await this.syncQuestionState(agentId, questions);
      this.onQuestionChanged?.(agentId, answered.id);
      // The owner sees only questions that are theirs; ones under supervisor review stay out.
      const cloneSnapshot = (list: import("@getpaseo/protocol/agent-questions").AgentQuestion[]) =>
        structuredClone(snapshotQuestions(list) ?? []);
      // The answer is durable from here. The caller may reply now; queueing follows, and a
      // failure after this point is recovered when the thread loads or the daemon starts.
      const savedMs = Math.round(performance.now() - startedAt);
      this.acknowledgeSavedAnswer(agentId, hooks.onSaved, cloneSnapshot(questions));
      if (answered.answerDeliveredAt) return cloneSnapshot(questions);
      if (launch && (await this.runConfirmedLeadLaunch(agentId, answered)) === "already-claimed")
        // Another answer request owns this launch and delivers its outcome.
        return cloneSnapshot(questions);
      return cloneSnapshot(
        await this.queueSavedAnswer(agentId, answered, { loaded, savedMs, startedAt }),
      );
    } finally {
      if (guarded) this.leadLaunchesInFlight.delete(guarded);
    }
  }

  private acknowledgeSavedAnswer(
    agentId: string,
    onSaved:
      | ((questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[]) => void)
      | undefined,
    questions: import("@getpaseo/protocol/agent-questions").AgentQuestion[],
  ): void {
    try {
      onSaved?.(questions);
    } catch (error) {
      // A reply that could not be sent must not leave the saved answer unqueued.
      this.logger.warn({ err: error, agentId }, "Open question answer acknowledgement failed");
    }
  }

  /** Queue an answer that is already saved, and retry in the background when that fails. */
  private async queueSavedAnswer(
    agentId: string,
    answered: import("@getpaseo/protocol/agent-questions").AgentQuestion,
    timing: { loaded: boolean; savedMs: number; startedAt: number },
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    let queued: import("@getpaseo/protocol/agent-questions").AgentQuestion[];
    try {
      queued = await this.deliverAnswer(agentId, answered);
    } catch (error) {
      // The owner was told the answer is saved, so queueing is tried again while the daemon
      // stays up instead of waiting for the thread's next load.
      this.retryAnswerDelivery(agentId, answered.id, 0);
      throw error;
    }
    // A thread that finished loading meanwhile may have read its questions before the save.
    if (!timing.loaded && this.agents.has(agentId))
      await this.syncQuestionState(agentId, await this.readQuestions(agentId));
    this.logger.info(
      {
        agentId,
        questionId: answered.id,
        loaded: timing.loaded,
        savedMs: timing.savedMs,
        queuedMs: Math.round(performance.now() - timing.startedAt),
      },
      "Open question answer saved and queued",
    );
    return queued;
  }

  private async commitAnswerWithRollback(
    agentId: string,
    input: import("./questions/model.js").OwnerAnswerInput & {
      attachments?: import("@getpaseo/protocol/agent-questions").QuestionAnswerUpload[];
      uploadsHome?: string;
    },
    answerMedia: import("@getpaseo/protocol/agent-questions").QuestionAnswerMedia[] | undefined,
    newlyFrozenIds: readonly string[],
  ) {
    try {
      const { attachments: _uploads, uploadsHome: _home, ...ownerAnswer } = input;
      const result = await this.requireRegistry().answerQuestion(agentId, {
        ...ownerAnswer,
        ...(answerMedia?.length ? { answerMedia } : {}),
      });
      if (newlyFrozenIds.length > 0) {
        const savedMediaIds = new Set(collectQuestionMediaIds(result.answered));
        const orphanedIds = newlyFrozenIds.filter((id) => !savedMediaIds.has(id));
        if (orphanedIds.length > 0) {
          await Promise.all(
            orphanedIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
          );
        }
      }
      return result;
    } catch (error) {
      await Promise.all(
        newlyFrozenIds.map((id) => this.previews?.removeQuestionMedia(id).catch(() => undefined)),
      );
      throw error;
    }
  }

  /**
   * A queued answer the owner deleted before delivery reopens its question, so it can be
   * answered again; the deleted answer is never sent. True when the removal still stands,
   * false when there was none or the question has since been answered again. A lead launch or
   * graph run question stays answered, because its answer already took effect, and so does
   * a question on an archived thread.
   */
  private async reopenRemovedAnswer(agentId: string, questionId: string): Promise<boolean> {
    const queue = this.messageQueueControl;
    if (!queue?.removedAnswer || !queue.clearRemovedAnswer) return false;
    const removed = await queue.removedAnswer(agentId, questionId);
    if (!removed) return false;
    const registry = this.requireRegistry();
    const stored = (await this.readQuestions(agentId)).find((item) => item.id === questionId);
    if (isRunQuestion(stored) || (await registry.readLeadLaunch(agentId, questionId))) return true;
    // An archived thread is left as it is: nothing reopens and nothing is queued for it.
    if ((await registry.get(agentId))?.archivedAt) return true;
    const reopened = await registry.reopenUndeliveredAnswer(agentId, questionId, removed.removedAt);
    await queue.clearRemovedAnswer(agentId, questionId);
    if (!reopened) return false;
    await this.syncQuestionState(agentId, reopened);
    this.onQuestionChanged?.(agentId, questionId);
    this.logger.info(
      { agentId, questionId },
      "Question reopened: its queued answer was deleted before delivery",
    );
    return true;
  }

  /** The question's list when its answer needs no queueing: already accepted, or deleted. */
  private async answerSettledWithoutQueueing(
    agentId: string,
    questionId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[] | null> {
    const messageId = answerMessageId(questionId);
    const accepted = await this.messageQueueControl?.acceptedHistory(agentId);
    // An acceptance committed before a crash cut off its record needs only the record.
    if (accepted?.some((entry) => entry.item.id === messageId))
      return this.recordAnswerReceived(agentId, questionId);
    // The owner deleted this answer from the queue: never queue it again by itself.
    if (await this.reopenRemovedAnswer(agentId, questionId)) return this.readQuestions(agentId);
    return null;
  }

  private async resolveAnswerQueueAttachments(
    answerMedia: NonNullable<
      import("@getpaseo/protocol/agent-questions").AgentQuestion["answerMedia"]
    >,
  ): Promise<{
    mediaPaths: Map<string, string>;
    queueAttachments: import("../message-queue/attachments.js").CapturedAttachmentSource[];
  }> {
    const mediaPaths = new Map<string, string>();
    const queueAttachments: import("../message-queue/attachments.js").CapturedAttachmentSource[] =
      [];
    const kinds = resolveAnswerAttachmentKinds(answerMedia);
    for (const [index, item] of answerMedia.entries()) {
      const resolved = await this.previews?.resolveQuestionMedia(item.id);
      if (!resolved?.file) {
        throw new QuestionError(
          "unavailable",
          `Attached question answer file ${item.fileName} is unavailable on this daemon.`,
        );
      }
      mediaPaths.set(item.id, resolved.file);
      queueAttachments.push({
        attachment: {
          kind: kinds[index] ?? "file",
          id: item.attachmentId ?? `qmedia_${item.id}`,
          fileName: item.fileName,
          mimeType: item.mimeType,
          size: item.size,
        },
        sourcePath: resolved.file,
      });
    }
    return { mediaPaths, queueAttachments };
  }

  /** Queue acceptance, including after recovery, records receipt through onMessageAccepted. */
  private async deliverAnswer(
    agentId: string,
    question: import("@getpaseo/protocol/agent-questions").AgentQuestion,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const queue = this.messageQueueControl;
    if (!queue?.queueQuestionAnswer)
      throw new QuestionError("unavailable", "This daemon cannot deliver answers to the thread.");
    const enqueueAnswer = queue.queueQuestionAnswer.bind(queue);
    const messageId = answerMessageId(question.id);
    const fromOwnerApp = this.ownerAppTurn.getStore()?.agentId === agentId;
    const settled = await this.answerSettledWithoutQueueing(agentId, question.id);
    if (settled) return settled;
    const launch = await this.requireRegistry().readLeadLaunch(agentId, question.id);
    const outcome = leadLaunchOutcomeText(launch ?? undefined);
    // An expired request was closed by the daemon, not answered by the owner.
    const expired = question.answeredBy === LEAD_LAUNCH_EXPIRY_ACTOR;
    const { mediaPaths, queueAttachments } = await this.resolveAnswerQueueAttachments(
      question.answerMedia ?? [],
    );
    let message = answerMessage(question, mediaPaths);
    if (outcome) message = expired ? outcome : `${message}\n\n${outcome}`;
    if (isRunQuestion(question))
      message = `The owner answered "${question.question}" for a graph run that this thread started: ${question.answer}\n\nThe run is acting on this answer. Do nothing about it yourself.`;
    // Delivery must use the saved answer's mark instead of inheriting the owner's whole request.
    const hooks = fromOwnerApp
      ? { afterCommit: () => this.noteOwnerQueuedMessage(agentId, messageId) }
      : undefined;
    await this.enqueueUnlessWithdrawn(agentId, question, (beforeCommit) =>
      this.ownerAppTurn.exit(() =>
        enqueueAnswer(agentId, question.id, message, {
          ...hooks,
          beforeCommit,
          attachments: queueAttachments,
        }),
      ),
    );
    // A closed thread is not loaded; its saved record holds the answer just queued.
    const live = this.agents.get(agentId);
    if (live) return structuredClone(live.questions ?? []);
    return structuredClone((await this.requireRegistry().get(agentId))?.questions ?? []);
  }

  /**
   * The owner may delete an answer, and its question reopen, while the answer is still being
   * prepared for the queue. The check runs inside the queue's lane, so it only reads what is
   * already saved and never waits for a question change in progress.
   */
  private async enqueueUnlessWithdrawn(
    agentId: string,
    answered: import("@getpaseo/protocol/agent-questions").AgentQuestion,
    enqueue: (beforeCommit: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    let withdrawn = false;
    try {
      await enqueue(async () => {
        const record = await this.registry?.get(agentId);
        const saved = record?.questions?.find((item) => item.id === answered.id);
        if (!saved) return;
        withdrawn = saved.status !== "answered" || saved.answeredAt !== answered.answeredAt;
        if (withdrawn) throw new QuestionError("conflict", "This answer was withdrawn.");
      });
    } catch (error) {
      if (!withdrawn) throw error;
    }
  }

  /** Mark the answer delivered and journal it once the agent has actually received it. */
  private async recordAnswerReceived(
    agentId: string,
    questionId: string,
  ): Promise<import("@getpaseo/protocol/agent-questions").AgentQuestion[]> {
    const registry = this.requireRegistry();
    const priorQuestions = await this.readQuestions(agentId);
    const questions = await registry.markAnswerDelivered(agentId, questionId);
    // Delivery trims old closed questions; their answer photos go with them.
    await this.removeUnreferencedQuestionMedia(priorQuestions, questions);
    const question = questions.find((candidate) => candidate.id === questionId);
    const agent = this.agents.get(agentId);
    if (agent) {
      agent.questions = questions;
      this.emitState(agent, { persist: false });
    }
    if (question?.answeredAt)
      this.logger.info(
        { agentId, questionId, waitedMs: Date.now() - Date.parse(question.answeredAt) },
        "Open question answer delivered",
      );
    // An open question has no answer to record; its entry ID belongs to the answer still to come.
    if (!question || question.status === "open") return structuredClone(questions);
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

  private storedQuestionsOr<Fallback>(agentId: string, fallback: Fallback) {
    return this.registry?.getLoadedRecord(agentId)?.questions ?? fallback;
  }

  /** Recover answers saved before a crash or failure prevented their delivery. */
  private async deliverPendingAnswers(
    agentId: string,
    questions = this.agents.get(agentId)?.questions ?? [],
  ): Promise<void> {
    const pending = questions.filter(
      (question) => question.status === "answered" && !question.answerDeliveredAt,
    );
    for (const question of pending) {
      await this.settleInterruptedLeadLaunch(agentId, question.id);
      await this.deliverAnswer(agentId, question);
    }
  }

  /** Queue a saved answer again after a failure, a bounded number of times. */
  private retryAnswerDelivery(agentId: string, questionId: string, attempt: number): void {
    const delay = (this.answerDeliveryRetryDelaysMs ?? ANSWER_DELIVERY_RETRY_DELAYS_MS)[attempt];
    if (delay === undefined) {
      this.logger.warn(
        { agentId, questionId, attempts: attempt },
        "Open question answer was not queued; it waits for the thread's next load or a daemon start",
      );
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const question = (await this.readQuestions(agentId)).find(
            (item) => item.id === questionId,
          );
          if (question?.status !== "answered" || question.answerDeliveredAt) return;
          await this.deliverAnswer(agentId, question);
        } catch (error) {
          this.logger.warn(
            { err: error, agentId, questionId, attempt: attempt + 1 },
            "Open question answer delivery is pending",
          );
          this.retryAnswerDelivery(agentId, questionId, attempt + 1);
        }
      })();
    }, delay);
    timer.unref?.();
  }

  /**
   * On startup, queue every saved answer that was never queued, for threads that are not loaded
   * too. A lead launch request the daemon closed as expired is left for its thread's next load,
   * so a start does not wake a dormant coordinator. An answer is saved before it is queued, so a stop between the two leaves it here. The
   * answer's stable message ID makes a repeat harmless.
   */
  async deliverSavedAnswers(): Promise<void> {
    if (!this.registry || !this.messageQueueControl?.queueQuestionAnswer) return;
    for (const record of await this.registry.list()) {
      if (record.archivedAt) continue;
      try {
        await this.deliverPendingAnswers(
          record.id,
          (record.questions ?? []).filter(
            (question) => question.answeredBy !== LEAD_LAUNCH_EXPIRY_ACTOR,
          ),
        );
      } catch (error) {
        this.logger.warn(
          { err: error, agentId: record.id },
          "Open question answer delivery is pending",
        );
      }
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

  /**
   * Before a foreground turn, hands the thread any built-in release skill changes applied since
   * its last turn. Chat-only (`toolAccess === "none"`) threads have no skills and are skipped.
   * When the check or hand-over fails, the thread keeps its skills, the turn's own skill check
   * still applies, and the next turn tries again.
   */
  private skillRefreshDue(agent: ActiveManagedAgent): boolean {
    if (agent.config.toolAccess === "none") return false;
    const refresher = this.skillRefresher;
    if (!refresher || !agent.session.refreshSkills) return false;
    return agent.skillGeneration !== refresher.generation();
  }

  private async refreshSkillsBeforeTurn(agent: ActiveManagedAgent): Promise<void> {
    const refresher = this.skillRefresher;
    const refresh = agent.session.refreshSkills?.bind(agent.session);
    if (!refresher || !refresh) return;
    const generation = refresher.generation();
    const seen = agent.skillGeneration;
    if (seen === generation) return;
    try {
      if (!sessionSkillSnapshot(agent.config)) {
        // Without a recorded selection the provider only reads its folders again, and only for
        // a change made since this thread's first turn here.
        if (seen !== undefined) await refresh(null);
        agent.skillGeneration = generation;
        return;
      }
      const outcome = await refresher.refresh(agent.config);
      const refreshed = outcome.refresh;
      if (refreshed) {
        await refresh(refreshed.snapshot);
        replaceSessionSkillSnapshot(agent.config, refreshed.snapshot);
        await this.persistSnapshot(agent);
        await this.appendTimelineItem(agent.id, {
          type: "notification",
          level: "info",
          message: describeSkillChanges(refreshed.changes),
        });
      }
      if (outcome.complete) agent.skillGeneration = generation;
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: agent.id },
        "Could not bring this thread's skills up to date; it keeps its current skills",
      );
    }
  }

  private factoryAdmissionApplies(agentId: string): boolean {
    return this.factoryProjects.has(agentId) || this.isPrivateFactoryAcceptance(agentId);
  }

  /** Factory admission for a thread's turn: its host runner, delivery and private Acceptance. */
  private async admitFactoryTurn(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<void> {
    const agentId = agent.id;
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
  }

  /**
   * Inspects (`dryRun: true`) or applies updated saved-profile custom instructions and skill
   * selections across one or more existing threads on their next message. Node access changes
   * never mutate a running thread and are reported honestly as `nodeAccessRequiresRecreate`.
   */
  async applyProfileUpdates(input: {
    profileId?: string;
    agentIds?: readonly string[];
    dryRun?: boolean;
    applyInstructions?: boolean;
    applySkills?: boolean;
    applyHelperCaps?: boolean;
    applyQuotaReserve?: boolean;
    applyEffortAndPermissions?: boolean;
    settings: AdmittedProfileConfig;
    installation?: InstallationSkillScope;
    home?: string;
    /** This daemon's server id, for the access ceiling's environment. */
    serverId?: string;
  }): Promise<AgentProfileThreadUpdateItem[]> {
    const {
      profileId,
      agentIds,
      dryRun = false,
      applyInstructions = true,
      applySkills = true,
      applyHelperCaps = true,
      applyQuotaReserve = true,
      applyEffortAndPermissions = true,
      settings,
      installation,
      home,
      serverId,
    } = input;
    const targets = await this.resolveProfileUpdateTargets(profileId, agentIds, settings);
    const items: AgentProfileThreadUpdateItem[] = [];
    for (const targetId of targets) {
      // One thread's failure is that thread's result; the rest of a bulk apply still runs.
      try {
        items.push(
          await this.applyProfileUpdateToSingleThread({
            agentId: targetId,
            dryRun,
            applyInstructions,
            applySkills,
            applyHelperCaps,
            applyQuotaReserve,
            applyEffortAndPermissions,
            settings,
            installation,
            home,
            serverId,
            requestedProfileId: profileId,
          }),
        );
      } catch (error) {
        this.logger.warn({ err: error, agentId: targetId }, "Could not apply a profile update");
        items.push(failedProfileUpdateItem(targetId, error));
      }
    }
    return items;
  }

  private async resolveProfileUpdateTargets(
    profileId: string | undefined,
    agentIds: readonly string[] | undefined,
    settings: AdmittedProfileConfig,
  ): Promise<string[]> {
    if (agentIds && agentIds.length > 0) return [...new Set(agentIds)];
    if (!profileId) return [];
    const matched = new Set<string>();
    for (const live of this.agents.values()) {
      if (threadMatchesProfileId(live.config, profileId, settings)) matched.add(live.id);
    }
    if (this.registry) {
      for (const record of await this.registry.list()) {
        if (record.archivedAt || matched.has(record.id)) continue;
        if (threadMatchesProfileId(record.config as AgentSessionConfig, profileId, settings)) {
          matched.add(record.id);
        }
      }
    }
    return [...matched];
  }

  private async applyProfileUpdateToSingleThread(
    input: ProfileUpdateThreadInput,
  ): Promise<AgentProfileThreadUpdateItem> {
    const live = this.agents.get(input.agentId);
    if (live && input.dryRun) return (await this.applyProfileUpdateToLiveThread(live, input)).item;
    if (live) return this.applyProfileUpdateToLockedLiveThread(input);
    if (!this.registry) return skippedProfileUpdateItem(input.agentId);
    const stored = await this.applyProfileUpdateToStoredThread(input);
    // The thread loaded while this one waited its turn: apply to the running session instead.
    if (stored === "became-live") return this.applyProfileUpdateToSingleThread(input);
    return stored;
  }

  /**
   * A change to a running thread's mode, effort or skills takes the thread's lifecycle lane like
   * `setAgentMode` and `switchAgentProfile`, so it cannot interleave with a reload, a switch or a
   * mode change already under way. The idle release comes after the lane is free.
   */
  private async applyProfileUpdateToLockedLiveThread(
    input: ProfileUpdateThreadInput,
  ): Promise<AgentProfileThreadUpdateItem> {
    const applied = await this.runLifecycleMutation(input.agentId, () =>
      this.withLiveInteractiveSessionUnlocked(input.agentId, (agent) =>
        this.applyProfileUpdateToLiveThread(agent, input),
      ),
    );
    if (applied.item.outcome !== "updated") return applied.item;
    // Instructions, a switched-off helper team and anything the provider could not confirm reach
    // the provider only when its session starts.
    const needsNewSession =
      applied.item.instructionsChanged || applied.delegationSwitchedOff || applied.needsRestart;
    let released = false;
    const live = this.agents.get(input.agentId);
    if (needsNewSession && live?.lifecycle === "idle") {
      released = await this.releaseIdleSession(input.agentId).catch(() => false);
    }
    const item: AgentProfileThreadUpdateItem =
      needsNewSession && !released ? { ...applied.item, appliesAfterRestart: true } : applied.item;
    if (this.agents.has(input.agentId))
      this.emitState(this.agents.get(input.agentId)!, { persist: false });
    await this.appendTimelineItem(input.agentId, {
      type: "notification",
      level: "info",
      message: describeThreadProfileUpdateNotice(item),
    });
    return item;
  }

  /**
   * Applies to the provider session first and records the new configuration only once the
   * session took it, so the saved configuration never claims a mode, effort or feature the
   * provider is not running. A provider refusal is this thread's `error` result.
   */
  private async applyProfileUpdateToLiveThread(
    live: ActiveManagedAgent,
    input: ProfileUpdateThreadInput,
  ): Promise<{
    item: AgentProfileThreadUpdateItem;
    delegationSwitchedOff: boolean;
    needsRestart?: boolean;
  }> {
    const launchId = live.config.profileLaunch?.profile.id;
    const savedProfile = launchId
      ? resolveSavedProfileForUpdate(launchId, input.settings)
      : undefined;
    if (!savedProfile) {
      return {
        item: skippedProfileUpdateItem(input.agentId, launchId),
        delegationSwitchedOff: false,
      };
    }
    // Checked again inside the lane: the thread may have switched profile while a batch waited.
    if (profileChangedSinceRequest(input, savedProfile.id)) {
      return { item: profileChangedItem(input.agentId, launchId), delegationSwitchedOff: false };
    }
    this.restoreLatestQuotaReserve(live.id, live.config);
    const evaluated = await evaluateThreadProfileUpdate({
      agentId: input.agentId,
      config: live.config,
      savedProfile,
      settings: input.settings,
      installation: input.installation,
      home: input.home,
      applyInstructions: input.applyInstructions,
      applySkills: input.applySkills,
      applyHelperCaps: input.applyHelperCaps,
      applyQuotaReserve: input.applyQuotaReserve,
      applyEffortAndPermissions: input.applyEffortAndPermissions,
    });
    assertProfileUpdateKeepsHold(live.config, evaluated);
    await this.assertProfileUpdateWithinCreatorAccess(
      ceilingCreator(live),
      snapshotRecord(live),
      evaluated,
      input,
    );
    if (input.dryRun || !evaluated.hasChanges) {
      return { item: evaluated.item, delegationSwitchedOff: false };
    }
    const hadHelpers = !launchDelegationOff(live.config.profileLaunch);
    const delegationSwitchedOff = evaluated.nextHelperCaps?.delegation === "off" && hadHelpers;
    let confirmed: boolean;
    try {
      confirmed = await this.applyEvaluatedUpdateToSession(live, evaluated);
    } catch (error) {
      // A stale session is retried by the caller on a fresh one.
      if (isStaleProviderSessionError(error)) throw error;
      return {
        item: {
          ...evaluated.item,
          outcome: "error",
          error: error instanceof Error ? error.message : "The provider refused the update.",
        },
        delegationSwitchedOff: false,
      };
    }
    applyEvaluatedProfileUpdateToConfig(live.config, evaluated);
    if (evaluated.item.quotaReserveChanged) {
      this.reserveObservations.delete(live.id);
    }
    await this.persistSnapshot(live);
    // A second drift scan must find nothing left for what was applied (row U27).
    if (
      confirmed &&
      evaluated.item.effortAndPermissionsChanged &&
      (await this.profileUpdateStillDrifts(live, savedProfile, input))
    ) {
      return {
        item: {
          ...evaluated.item,
          outcome: "error",
          error: "The provider did not keep the profile's mode, effort or features.",
        },
        delegationSwitchedOff,
      };
    }
    return {
      item: { ...evaluated.item, outcome: "updated" },
      delegationSwitchedOff,
      // Not confirmed by the provider: the saved settings take effect when the session restarts.
      needsRestart: !confirmed,
    };
  }

  private async profileUpdateStillDrifts(
    live: ActiveManagedAgent,
    savedProfile: NonNullable<ReturnType<typeof resolveSavedProfileForUpdate>>,
    input: ProfileUpdateThreadInput,
  ): Promise<boolean> {
    const rescan = await evaluateThreadProfileUpdate({
      agentId: live.id,
      config: live.config,
      savedProfile,
      settings: input.settings,
      installation: input.installation,
      home: input.home,
      applyInstructions: false,
      applySkills: false,
      applyHelperCaps: false,
      applyQuotaReserve: false,
      applyEffortAndPermissions: true,
    });
    return rescan.item.effortAndPermissionsChanged === true;
  }

  /**
   * The parts of an evaluated update the provider session itself has to take. Returns false when
   * the provider cannot confirm it now: the change is saved and reaches the provider when its
   * session restarts (rows U25 to U28).
   */
  private async applyEvaluatedUpdateToSession(
    live: ActiveManagedAgent,
    evaluated: Awaited<ReturnType<typeof evaluateThreadProfileUpdate>>,
  ): Promise<boolean> {
    const effortUpdate = evaluated.nextEffortAndPermissions;
    if (effortUpdate?.modeChanged && effortUpdate.modeId) {
      await this.assertProfileUpdateModeAllowed(live, effortUpdate.modeId);
    }
    let confirmed = true;
    if (evaluated.item.effortAndPermissionsChanged && effortUpdate) {
      confirmed = await this.applyLiveEffortAndPermissionsUpdate(live, effortUpdate);
    }
    if (live.session.refreshSkills && evaluated.item.skillsChanged) {
      await live.session.refreshSkills(evaluated.nextSkillSnapshot ?? null);
    }
    return confirmed;
  }

  /** A thread another agent started stays within that agent's access; see ceiling.ts. */
  private async assertProfileUpdateWithinCreatorAccess(
    creatorId: string | null | undefined,
    child: CeilingAgentRecord,
    evaluated: Awaited<ReturnType<typeof evaluateThreadProfileUpdate>>,
    input: Pick<ProfileUpdateThreadInput, "settings" | "serverId">,
  ): Promise<void> {
    if (!creatorId) return;
    const next = evaluated.nextEffortAndPermissions;
    if (!next || (!next.modeChanged && !next.featuresChanged)) return;
    const creator = this.agents.get(creatorId);
    const refusal = await profileUpdateCeilingRefusal({
      supervisor: creator ? snapshotRecord(creator) : null,
      child,
      change: {
        ...(next.modeChanged ? { modeId: next.modeId ?? null } : {}),
        ...(next.featuresChanged ? { featureValues: next.featureValues ?? {} } : {}),
      },
      serverId: input.serverId,
      providers: input.settings.providers ?? {},
    });
    if (refusal) throw new Error(refusal);
  }

  /**
   * The access ceiling for a thread put on a named saved profile: the settings it switches to may
   * not raise it above the agent that started it, nor above the agent that asked for the switch.
   * An owner-made thread switched by the owner has neither. Returns the refusal, or null.
   */
  async profileSwitchCeilingRefusal(input: {
    agentId: string;
    callerAgentId?: string;
    targetProvider?: AgentProvider;
    next: { modeId?: string | null; featureValues?: Record<string, unknown> };
    serverId?: string;
    providers?: MutableDaemonConfig["providers"];
  }): Promise<string | null> {
    const live = this.agents.get(input.agentId);
    const record = live ? null : await this.readQueuedStoredRecord(input.agentId);
    if (!live && !record) return null;
    const child = live
      ? snapshotRecord(live)
      : storedRecordForCeiling(record!, {
          ...(structuredClone(record!.config) as AgentSessionConfig),
          provider: record!.provider,
        });
    const judges = new Set(
      [ceilingCreator(live ?? record!), input.callerAgentId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    );
    for (const judgeId of judges) {
      // A thread that asks to switch itself is judged against itself as it is now.
      const judge = judgeId === input.agentId ? null : this.agents.get(judgeId);
      const self = judgeId === input.agentId ? child : null;
      const refusal = await profileUpdateCeilingRefusal({
        supervisor: judge ? snapshotRecord(judge) : self,
        child,
        targetProvider: input.targetProvider,
        change: {
          ...(input.next.modeId !== undefined ? { modeId: input.next.modeId } : {}),
          ...(input.next.featureValues !== undefined
            ? { featureValues: input.next.featureValues }
            : {}),
        },
        serverId: input.serverId,
        providers: input.providers ?? {},
        action: "switch",
      });
      if (refusal) return refusal;
    }
    return null;
  }

  private async assertProfileUpdateModeAllowed(
    live: Pick<ActiveManagedAgent, "id" | "workspaceId" | "config">,
    modeId: string,
  ): Promise<void> {
    if (!this.factoryProjects.has(live.id)) return;
    const factoryRunner = await this.factoryHostRunner(live.id, live.workspaceId);
    if (factoryRunner) this.assertFactoryHostRunner(factoryRunner, live.config, modeId);
  }

  private async applyLiveEffortAndPermissionsUpdate(
    live: ActiveManagedAgent,
    effortUpdate: NonNullable<
      Awaited<ReturnType<typeof evaluateThreadProfileUpdate>>["nextEffortAndPermissions"]
    >,
  ): Promise<boolean> {
    // The mode goes last, and a step that throws puts back every step already sent, so a refused
    // update never leaves the thread with a wider mode or feature than it had.
    const before = liveEffortAndPermissions(live);
    const sent: LiveSettingStep[] = [];
    try {
      sent.push("thinking");
      const thinking = effortUpdate.thinkingChanged
        ? await this.applyLiveThinkingUpdate(live, effortUpdate.thinkingOptionId ?? null)
        : true;
      sent.push("features");
      const features = effortUpdate.featuresChanged
        ? await this.applyLiveFeatureUpdate(live, effortUpdate.featureValues ?? {})
        : true;
      sent.push("mode");
      const mode = effortUpdate.modeChanged
        ? await this.applyLiveModeUpdate(live, effortUpdate)
        : true;
      return mode && thinking && features;
    } catch (error) {
      await this.restoreLiveEffortAndPermissions(live, before, effortUpdate, sent);
      throw error;
    }
  }

  /** Best effort: each step that was sent goes back to the value the thread had before. */
  private async restoreLiveEffortAndPermissions(
    live: ActiveManagedAgent,
    before: ReturnType<typeof liveEffortAndPermissions>,
    effortUpdate: { modeChanged?: boolean; thinkingChanged?: boolean; featuresChanged?: boolean },
    sent: readonly LiveSettingStep[],
  ): Promise<void> {
    const attempt = async (step: string, run: () => Promise<unknown>) => {
      try {
        const notice = await run();
        // A provider notice while putting a setting back is logged; the item already reports
        // the error that started the rollback.
        if (notice)
          this.logger.info({ agentId: live.id, step, notice }, "Profile update rollback notice");
      } catch (error) {
        this.logger.warn({ err: error, agentId: live.id, step }, "Profile update rollback failed");
      }
    };
    if (sent.includes("mode") && effortUpdate.modeChanged && before.modeId) {
      const modeId = before.modeId;
      await attempt("mode", async () => {
        await live.session.setMode(modeId);
        live.config.modeId = modeId;
        live.currentModeId = modeId;
        if (live.runtimeInfo) live.runtimeInfo = { ...live.runtimeInfo, modeId };
      });
    }
    if (sent.includes("features") && effortUpdate.featuresChanged && live.session.setFeature) {
      const setFeature = live.session.setFeature.bind(live.session);
      for (const [id, value] of Object.entries(before.featureValues)) {
        await attempt(`feature ${id}`, () => setFeature(id, value));
      }
    }
    if (
      sent.includes("thinking") &&
      effortUpdate.thinkingChanged &&
      live.session.setThinkingOption
    ) {
      const setThinking = live.session.setThinkingOption.bind(live.session);
      await attempt("thinking", () => setThinking(before.thinkingOptionId));
    }
    await this.drainSessionEvents(live.id).catch(() => undefined);
  }

  /**
   * Sets the mode and reads it back. A cleared mode is not sent: the provider's default comes with
   * the next session, so it counts as not confirmed (row U26). Until confirmed, the thread keeps
   * reporting the mode it runs, so the access check still sees the wider one.
   */
  private async applyLiveModeUpdate(
    live: ActiveManagedAgent,
    effortUpdate: { modeId?: string },
  ): Promise<boolean> {
    if (!effortUpdate.modeId) return false;
    await live.session.setMode(effortUpdate.modeId);
    await this.drainSessionEvents(live.id);
    const currentMode = await live.session.getCurrentMode();
    if (currentMode !== effortUpdate.modeId) return false;
    live.config.modeId = currentMode;
    live.currentModeId = currentMode;
    this.endDeleteCheckOffOutsideBypass(live, { byOwner: false });
    if (live.runtimeInfo) live.runtimeInfo = { ...live.runtimeInfo, modeId: currentMode };
    return true;
  }

  private async applyLiveThinkingUpdate(
    live: ActiveManagedAgent,
    nextThinking: string | null,
  ): Promise<boolean> {
    if (!live.session.setThinkingOption) return false;
    await live.session.setThinkingOption(nextThinking);
    await this.drainSessionEvents(live.id);
    const runtimeInfo = await live.session.getRuntimeInfo();
    // A provider that does not report its effort cannot confirm the change (row U28).
    if (runtimeInfo.thinkingOptionId === undefined) return false;
    if ((runtimeInfo.thinkingOptionId ?? null) !== nextThinking) return false;
    live.config.thinkingOptionId = nextThinking ?? undefined;
    if (live.runtimeInfo)
      live.runtimeInfo = { ...live.runtimeInfo, thinkingOptionId: nextThinking };
    return true;
  }

  /**
   * Sends every changed feature, and a feature the profile no longer sets as switched off (a
   * toggle) or back to the provider's "default" option (a select that offers one), then reads the
   * provider's features back. A cleared feature with no such reset (a select without "default",
   * or one the provider does not describe) is not guessed at: nothing is sent and the change
   * applies at restart. A missing setter or read-back is not a match.
   */
  private async applyLiveFeatureUpdate(
    live: ActiveManagedAgent,
    nextValues: Record<string, unknown>,
  ): Promise<boolean> {
    const wanted: Record<string, unknown> = { ...nextValues };
    for (const id of Object.keys(live.config.featureValues ?? {})) {
      if (id in wanted) continue;
      const cleared = clearedFeatureValue(live.session.features?.find((f) => f.id === id));
      if (cleared === undefined) return false;
      wanted[id] = cleared;
    }
    if (!live.session.setFeature) return false;
    for (const [featureId, value] of Object.entries(wanted)) {
      await live.session.setFeature(featureId, value);
    }
    await this.drainSessionEvents(live.id);
    const reported = live.session.features;
    if (!reported) return false;
    return Object.entries(wanted).every(([id, value]) => {
      const feature = reported.find((candidate) => candidate.id === id);
      return feature !== undefined && isDeepStrictEqual(feature.value, value);
    });
  }

  private async applyProfileUpdateToStoredThread(
    input: ProfileUpdateThreadInput,
  ): Promise<AgentProfileThreadUpdateItem | "became-live"> {
    return this.runLifecycleMutation(input.agentId, async () => {
      if (this.agents.has(input.agentId)) return "became-live" as const;
      const registry = this.requireRegistry();
      const record = await this.readQueuedStoredRecord(input.agentId);
      if (!record || record.archivedAt) return skippedProfileUpdateItem(input.agentId);
      const storedConfig = structuredClone(record.config) as AgentSessionConfig;
      const launchId = storedConfig.profileLaunch?.profile.id;
      const savedProfile = launchId
        ? resolveSavedProfileForUpdate(launchId, input.settings)
        : undefined;
      if (!savedProfile) return skippedProfileUpdateItem(input.agentId, launchId);
      if (profileChangedSinceRequest(input, savedProfile.id))
        return profileChangedItem(input.agentId, launchId);
      const evaluated = await evaluateThreadProfileUpdate({
        agentId: input.agentId,
        // A stored record keeps its provider beside its config. The update is judged with it, and
        // never written back into the stored config.
        config: { ...storedConfig, provider: record.provider },
        savedProfile,
        settings: input.settings,
        installation: input.installation,
        home: input.home,
        applyInstructions: input.applyInstructions,
        applySkills: input.applySkills,
        applyHelperCaps: input.applyHelperCaps,
        applyQuotaReserve: input.applyQuotaReserve,
        applyEffortAndPermissions: input.applyEffortAndPermissions,
      });
      assertProfileUpdateKeepsHold(storedConfig, evaluated);
      const storedForJudging = { ...storedConfig, provider: record.provider };
      await this.assertProfileUpdateWithinCreatorAccess(
        ceilingCreator(record),
        storedRecordForCeiling(record, storedForJudging),
        evaluated,
        input,
      );
      const stored = evaluated.nextEffortAndPermissions;
      if (stored?.modeChanged && stored.modeId) {
        await this.assertProfileUpdateModeAllowed(
          { id: record.id, workspaceId: record.workspaceId, config: storedForJudging },
          stored.modeId,
        );
      }
      if (input.dryRun || !evaluated.hasChanges) return evaluated.item;
      applyEvaluatedProfileUpdateToConfig(storedConfig, evaluated);
      const updatedItem: AgentProfileThreadUpdateItem = { ...evaluated.item, outcome: "updated" };
      endStoredDeleteCheckOff(storedConfig, stored);
      const nextRecord: StoredAgentRecord = {
        ...record,
        config: storedConfig as StoredAgentRecord["config"],
        ...(evaluated.item.effortAndPermissionsChanged &&
        evaluated.nextEffortAndPermissions?.modeChanged
          ? { lastModeId: evaluated.nextEffortAndPermissions.modeId ?? null }
          : {}),
        updatedAt: this.nextStoredUpdatedAt(record),
      };
      // The loader can read the old configuration while this apply evaluates in the lifecycle
      // lane, before the write is queued. Waiting for that load here would hold up its resume.
      if (this.agents.has(input.agentId)) return "became-live" as const;
      if (isAgentInitializationPending(this, input.agentId)) {
        throw new Error("The thread is opening. Apply the profile again once it has opened.");
      }
      await registry.upsert(nextRecord);
      if (evaluated.item.quotaReserveChanged) {
        this.reserveObservations.delete(record.id);
      }
      this.dispatchStoredAgentState(nextRecord, { factsOnly: true });
      // No timeline notice: a thread that is not loaded has no live timeline to append to, and
      // the change is already saved. The thread shows its new setup when it next loads.
      return updatedItem;
    });
  }

  private async startPendingForegroundTurn(params: {
    agent: ActiveManagedAgent;
    agentId: string;
    pendingRun: PendingForegroundRun;
    prompt: AgentPromptInput;
    options?: AgentRunOptions;
  }): Promise<{ turnId: string; ownerCommands: ReadonlySet<string> }> {
    const { agent, agentId, pendingRun, prompt, options } = params;
    let handOff: OwnerCommandHandOff<AgentRunOptions> | undefined;
    try {
      // A refused held turn does no preparation either; the hand-off checks again and uses the permit.
      this.assertHeldTurnAllowed(agentId, options, "check");
      // Only a Factory thread waits here, so any other turn keeps its ordering.
      if (this.factoryAdmissionApplies(agentId))
        await this.admitFactoryTurn(agent, prompt, options);
      // Finish all asynchronous preparation before handing off the prompt.
      // Only a due refresh waits, so a turn with nothing to refresh keeps its ordering.
      if (this.skillRefreshDue(agent)) await this.refreshSkillsBeforeTurn(agent);
      handOff = this.handOffPendingTurn(agentId, pendingRun, prompt, options);
      const result = await this.startTurnWithOwedContext(agent, handOff.prompt, handOff.options);
      handOff.accepted();
      if (pendingRun.settled) {
        throw new Error(`Agent ${agentId} run was canceled before its turn started`);
      }
      return { turnId: result.turnId, ownerCommands: handOff.delivered };
    } catch (error) {
      if (error instanceof StartCanceledError && agent.config.importHold) {
        // The canceled start was the owner's turn. Descendants of the request cannot reuse it.
        const permit = this.unusedOwnerPermit(agentId);
        if (permit) permit.turnUsed = true;
      }
      const visibleError = this.acceptanceStartError(agentId, error);
      // A stale session never took the prompt, and the caller starts the same run again on
      // a fresh session: the delivery is still to be made.
      if (isStaleProviderSessionError(error)) handOff?.declined();
      if (pendingRun.settled) {
        throw visibleError;
      }
      if (isStaleProviderSessionError(error) || isSessionHostFrameTooLargeError(error)) {
        // Retry a stale session or retain an oversized prompt in its composer.
        this.runs.settleForegroundStart(pendingRun, {
          status: "failed",
          error: visibleError instanceof Error ? visibleError.message : "Failed to start turn",
          cause: visibleError,
        });
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        throw visibleError;
      }
      const errorMsg =
        visibleError instanceof Error ? visibleError.message : "Failed to start turn";
      // The original error travels as the cause, so a typed refusal reaches the send reply.
      this.runs.settleForegroundStart(pendingRun, {
        status: "failed",
        error: errorMsg,
        cause: visibleError,
      });
      try {
        // A terminal rejection belongs after the submitted prompt even though no provider turn exists.
        if (options?.clientMessageId) {
          this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "rejected", {
            messageId: options.clientMessageId,
          });
        }
        if (!(error instanceof StartCanceledError)) {
          // The thread now rests in this failure, which nobody has been told of. As below, a
          // failure that arrives after its thread was replaced changes nothing.
          if (this.agents.get(agentId) === agent) this.leaveLatestStop(agent);
          await this.handleStreamEvent(
            agent,
            {
              type: "turn_failed",
              provider: agent.provider,
              error: errorMsg,
              code: providerStartFailureCode(error, errorMsg),
            },
            { failedStart: pendingRun },
          );
        }
      } finally {
        // A steer waiting on this start is released only once the run is cleared.
        this.runs.settleForegroundRun(agentId, pendingRun.token);
      }
      throw visibleError;
    }
  }

  private handOffPendingTurn(
    agentId: string,
    run: PendingForegroundRun,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): OwnerCommandHandOff<AgentRunOptions> {
    if (run.settled || run.cancelRequested) throw new StartCanceledError(agentId);
    const handOff = this.handOff(agentId, prompt, options);
    run.handedOff = true;
    return handOff;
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
    return this.reserveForegroundTurn(agentId, prompt, options);
  }

  private shouldWaitForRuntimeCollection(agentId: string): boolean {
    return this.collectingRuntimes.has(agentId) || (!this.agents.has(agentId) && !!this.registry);
  }

  private reserveForegroundTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
    hold?: ReplacementHold,
  ): AsyncGenerator<AgentStreamEvent> {
    this.assertAcceptingAgentRegistrations();
    // A held runtime fails the collector's final eligibility check. Only ordinary
    // sends may defer reservation until after the collector has finished.
    if (!hold && this.shouldWaitForRuntimeCollection(agentId))
      return this.streamAfterRuntimeCollection(agentId, prompt, options);
    const existingAgent = this.requireSessionAgent(agentId);
    this.assertNotAutomaticallyClosing(agentId);
    this.assertQuotaNotPaused(agentId);
    existingAgent.session.assertPromptFits?.(prompt, withoutStartSignal(options));
    assertStartStillWanted(options);
    // The money check: synchronous, with nothing between it and the reservation below.
    this.assertAccountOrderAdmits(existingAgent, options);
    this.assertSignedInForAutomaticTurn(existingAgent, options);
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
    if (
      existingAgent.activeForegroundTurnId ||
      this.runs.hasRun(agentId) ||
      this.replacementHolds.get(existingAgent) !== hold
    ) {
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

    const pendingRun = this.runs.createPendingRun(agentId);
    hold?.bind(pendingRun);
    const agent = existingAgent;
    agent.lastError = undefined;
    if (!options?.automaticRecoveryPermit) this.recordManualStop(agentId, false);

    const streamForwarder = async function* streamForwarder(this: AgentManager) {
      let turnId: string;
      let turnStream: ReturnType<AgentRunState["createTurnStream"]> | null = null;
      const started = await this.startPendingForegroundTurn({
        agent,
        agentId,
        pendingRun,
        prompt,
        options,
      });
      turnId = started.turnId;

      if (pendingRun.settled) throw new StartCanceledError(agentId);
      if (hold) this.releaseHold(agent, hold);
      const turnStartedAt = new Date();
      this.runs.settleForegroundStart(pendingRun, { status: "started", turnId });
      agent.activeForegroundTurnId = turnId;
      this.openActiveTurn(agent, turnId, turnStartedAt, true);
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
          ownerCommands: started.ownerCommands,
          providerMessageId:
            stagedSubmittedPromptEcho?.item.type === "user_message"
              ? stagedSubmittedPromptEcho.item.messageId
              : undefined,
        });
      }
      this.bindTurnStopNoticeToken(agent.id, turnId);
      for (const stagedEvent of pendingRun.stagedEvents.splice(0)) {
        const isAcceptedTurnStart =
          stagedEvent.type === "turn_started" && getAgentStreamEventTurnId(stagedEvent) === turnId;
        if (isAcceptedTurnStart || stagedEvent === stagedSubmittedPromptEcho) {
          continue;
        }
        this.orderSessionEvent(agent.id, stagedEvent);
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
      const refreshed = this.refreshRuntimeInfoAfterTurn(agent, turnStream.waiter);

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
        await refreshed;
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
        terminalError: mutableAgent.lastError,
        pendingReplacement: mutableAgent.pendingReplacement,
      },
      "agent.manager.finalize",
    );
    this.settleLifecycle(agent);
  }

  private settleLifecycle(agent: ActiveManagedAgent): void {
    if (this.agents.get(agent.id) !== agent || this.replacementHolds.has(agent)) return;
    if (this.runs.hasRun(agent.id) || agent.activeForegroundTurnId || agent.activeTurnId) {
      // Keep the internal busy state. The remaining turn owns the next publication.
      agent.lifecycle = "running";
      return;
    }
    agent.lifecycle = agent.lastError ? "error" : "idle";
    this.touchUpdatedAt(agent);
    this.emitState(agent);
    if (agent.lifecycle === "error") {
      void this.safeHandleSupervisorUnavailable(
        agent.id,
        "Supervisor hit an error; auto-promoted.",
      );
    }
  }

  private onRunCleared(agentId: string, run: TrackedAgentRun): void {
    if (run.kind !== "foreground") return;
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const hold = this.replacementHolds.get(agent);
    const released = hold?.run === run && this.releaseHold(agent, hold);
    // Accepted turns settle after their active IDs are cleared. Idle release and
    // rewind also use pending reservations, but neither represents a failed start.
    if (run.start.status === "failed") {
      this.finalizeForegroundTurn(agent);
    } else if (released || (run.start.status === "pending" && run.cancelRequested)) {
      this.settleLifecycle(agent);
    }
  }

  /**
   * `startedByHost` is false for a turn the provider opened on its own. Such a turn is not
   * watched for silence: one picked up after a restart may be inside a tool call this Host never
   * saw begin.
   */
  private openActiveTurn(
    agent: ActiveManagedAgent,
    turnId: string,
    startedAt: Date,
    startedByHost = false,
  ): void {
    agent.activeTurnId = turnId;
    agent.activeTurnStartedAt = startedAt;
    agent.activeTurnHadToolCall = false;
    agent.quietSince = undefined;
    if (startedByHost) this.quietTurns.open(agent.id, this.now());
    else this.quietTurns.close(agent.id);
    this.leaveLatestStop(agent);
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
    agent.activeTurnHadToolCall = false;
    agent.quietSince = undefined;
    this.quietTurns.close(agent.id);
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
    agent.session.assertPromptFits?.(prompt, withoutStartSignal(options));
    return this.replaceForegroundTurn(agent, prompt, options);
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
      const handOff = this.handOff(agentId, prompt, options);
      const admission = await agent.session.steerActiveTurn!(handOff.prompt, {
        ...handOff.options,
        expectedTurnId,
      });
      if (admission.status === "accepted") {
        handOff.accepted();
        await this.recordAcceptedSteer(
          agent,
          prompt,
          options?.clientMessageId,
          expectedTurnId,
          admission.providerMessageId,
          options?.intent,
          options?.origin,
          handOff.delivered,
        );
      } else {
        handOff.declined();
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
   * Calls `onTaken` once the model takes a message about to join a running turn: when the session
   * reports that, or for a session that cannot report it, when it accepts the message.
   */
  private watchSteer(
    agent: ActiveManagedAgent,
    options: AgentSteerOptions | undefined,
    onTaken: (() => void) | undefined,
  ): { begin(): { reportSettlement?: true }; answered(accepted: boolean): void } {
    const clientMessageId = options?.clientMessageId;
    if (!onTaken || !clientMessageId || agent.session.reportsSteerSettlement !== true)
      return {
        begin: () => ({}),
        answered: (accepted) => {
          if (accepted) onTaken?.();
        },
      };
    return {
      // Before the session is asked, because its report can come before its answer.
      begin: () => {
        (agent.steersNotTaken ??= new Map()).set(clientMessageId, onTaken);
        return { reportSettlement: true };
      },
      answered: (accepted) => {
        if (!accepted) agent.steersNotTaken?.delete(clientMessageId);
      },
    };
  }

  /**
   * fallback "defer" never cancels the running turn: a refused steer reports busy so the caller
   * can deliver at the next turn boundary. Agent messages use it, because providers such as
   * ACP Antigravity only accept a steer while the turn waits on background tools, and replacing
   * a coordinator's turn for every child notification discards the work it was doing.
   *
   * `onTaken` is called once the model takes a message that joined the turn. See `watchSteer`.
   */
  async steerOrReplaceActiveTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentSteerOptions,
    fallback: "replace" | "defer" = "replace",
    onTaken?: () => void,
  ): Promise<ActiveTurnSteerDispatchResult> {
    const seenStop = this.manualStopMarks.get(agentId);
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
    // A Stop takes a moment to finish and cancels every turn that runs until then, also one the
    // provider starts meanwhile, so a message joining such a turn does not end it. Starting a
    // foreground turn ends any older Stop, so one that is still set belongs to that turn.
    const joinsLaterTurn =
      agent.activeForegroundTurnId === null && !(seenStop && !seenStop.finished);
    // A refused steer would otherwise fall back to replacing the running turn.
    agent.session.assertPromptFits?.(prompt);
    const watch = this.watchSteer(agent, options, onTaken);

    const result = agent.session.steerActiveTurn
      ? await this.runSteerAdmission(agent, expectedTurnId, async () => {
          const handOff = this.handOff(agentId, prompt, options);
          const admission = await agent.session.steerActiveTurn!(handOff.prompt, {
            ...handOff.options,
            expectedTurnId,
            ...watch.begin(),
          });
          if (admission.status === "accepted") {
            handOff.accepted();
            await this.recordAcceptedSteer(
              agent,
              prompt,
              options?.clientMessageId,
              expectedTurnId,
              admission.providerMessageId,
              options?.intent,
              options?.origin,
              handOff.delivered,
            );
          } else {
            handOff.declined();
          }
          watch.answered(admission.status === "accepted");
          return admission;
        })
      : { status: "unavailable" as const };
    if (result.status === "accepted") {
      // The provider can start a turn after a Stop. A message that joins it puts the thread to work
      // again, so wakes and reviews may start it. Restart recovery still counts it as stopped.
      if (joinsLaterTurn) this.endStoredStop(agentId, seenStop);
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
      iterator: await this.replaceForegroundTurn(agent, prompt, stripSteerOptions(options)),
    };
  }

  /**
   * Whether a queued answer may be handed to this thread's running turn. Only a session that
   * reports what became of a steered message qualifies: its acknowledgement alone proves nothing.
   */
  canJoinQueuedAnswer(agentId: string): boolean {
    const session = this.getAgent(agentId)?.session;
    return (
      session?.steerActiveTurn !== undefined &&
      session.reportsSteerSettlement === true &&
      session.ambiguousSteerAcknowledgement !== true &&
      !this.isRestartDraining() &&
      this.hasInFlightRun(agentId)
    );
  }

  /**
   * Hands a queued answer to the running turn without ending or replacing it. Null means the
   * provider was never given the message, so the queue may release its claim; a throw means it
   * may hold it. A result is a hand-over, not delivery: the session's `steer_settled` event
   * says whether the model started the message or the provider gave it back.
   */
  async joinQueuedAnswer(
    agentId: string,
    prompt: AgentPromptInput,
    item: QueueItem,
    clientMessageId: string,
    stillAllowed: () => boolean,
  ): Promise<{ turnId: string } | null> {
    if (!this.canJoinQueuedAnswer(agentId)) return null;
    const agent = this.requireSessionAgent(agentId);
    const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!turnId) return null;
    const options = { clientMessageId, queuedMessage: item };
    let handed = false;
    try {
      // Everything ordinary delivery would refuse is refused here, before the provider is asked.
      this.assertQuotaNotPaused(agentId);
      this.assertHeldTurnAllowed(agentId, options, "check");
      agent.session.assertPromptFits?.(prompt, options);
      const admission = await this.runSteerAdmission(agent, turnId, async () => {
        // A pause, a restart hold or a Stop can begin while the admission waited its turn.
        if (!stillAllowed() || this.isRestartDraining()) return { status: "unavailable" as const };
        const handOff = this.handOff(agentId, prompt, options);
        handed = true;
        const result = await agent.session.steerActiveTurn!(handOff.prompt, {
          ...handOff.options,
          expectedTurnId: turnId,
          reportSettlement: true,
        });
        if (result.status !== "accepted") {
          handOff.declined();
          return result;
        }
        handOff.accepted();
        await this.recordAcceptedSteer(
          agent,
          prompt,
          clientMessageId,
          turnId,
          result.providerMessageId,
          undefined,
          undefined,
          handOff.delivered,
        );
        return result;
      });
      return admission.status === "accepted" ? { turnId } : null;
    } catch (error) {
      if (!handed) return null;
      throw error;
    }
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
          this.orderSessionEvent(agent.id, event);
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

  private releaseHold(agent: ActiveManagedAgent, hold: ReplacementHold): boolean {
    if (this.replacementHolds.get(agent)?.id !== hold.id) return false;
    this.replacementHolds.delete(agent);
    agent.pendingReplacement = false;
    hold.end();
    return true;
  }

  private requestStartCancellation(agentId: string): void {
    const run = this.runs.getPendingRun(agentId);
    if (run?.start.status === "pending") run.cancelRequested = true;
  }

  private async replaceForegroundTurn(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    // A turn held at a floor must not cancel the turn it would replace. A billing hold still does:
    // the owner's interrupt stops the running turn and its message waits.
    this.assertAccountOrderAdmits(agent, options, "floor");
    const hold = new ReplacementHold();
    // Claim before waiting for the mutation lane. A suspended start can resume first.
    this.requestStartCancellation(agent.id);
    this.replacementHolds.get(agent)?.end();
    this.replacementHolds.set(agent, hold);
    agent.pendingReplacement = true;
    try {
      agent.lifecycle = "running";
      this.touchUpdatedAt(agent);
      this.emitState(agent);
      await this.cancelAgentRunBefore(agent.id, "replace");
      if (this.agents.get(agent.id) !== agent || this.replacementHolds.get(agent) !== hold) {
        throw new Error("Replacement superseded by Stop, closure or another replacement");
      }
      const iterator = this.reserveForegroundTurn(agent.id, prompt, options, hold);
      if (!hold.run || this.runs.getRun(agent.id) !== hold.run) {
        throw new Error("Replacement did not reserve its turn");
      }
      return iterator;
    } catch (error) {
      if (this.releaseHold(agent, hold)) this.settleLifecycle(agent);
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
    ownerCommands?: ReadonlySet<string>,
  ): Promise<void> {
    if (!clientMessageId) {
      return;
    }
    this.recordSubmittedPrompt(agent, prompt, clientMessageId, "accepted", {
      messageId: clientMessageId,
      turnId: expectedTurnId,
      intent,
      origin,
      ownerCommands,
      ...(providerMessageId ? { providerMessageId } : {}),
    });
    this.emitState(agent);
  }

  async waitForAgentRunStart(agentId: string, options?: WaitForAgentStartOptions): Promise<void> {
    const agent = this.requireAgent(agentId);
    const run = this.runs.getPendingRun(agentId);
    const captured = run ?? this.replacementHolds.get(agent)?.reservation;
    if (!captured) {
      if (agent.lifecycle === "running") return;
      throw new Error(`Agent ${agentId} has no pending run`);
    }
    if (run?.start.status === "started") return;
    const signal = options?.signal;
    if (signal?.aborted) throw createAbortError(signal, "wait_for_agent_start aborted");
    const result = this.waitForCapturedStart(agentId, captured);
    if (!signal) return result;
    let abort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(createAbortError(signal, "wait_for_agent_start aborted"));
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([result, aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async waitForCapturedStart(
    agentId: string,
    captured: PendingForegroundRun | Promise<PendingForegroundRun | null>,
  ): Promise<void> {
    const run = await captured;
    if (run) {
      await run.startResult;
      if (run.start.status === "started") return;
      if (run.start.status === "failed")
        throw new Error(run.start.error, { cause: run.start.cause });
    }
    throw new Error(`Agent ${agentId} run finished before starting`);
  }

  async respondToPermission(
    agentId: string,
    requestId: string,
    answer: AgentPermissionResponse,
    // Fails closed: an answer not known to be the owner's never reaches a held thread.
    answeredBy: { ownerAdmitted: boolean; mayBeOwner?: boolean } = { ownerAdmitted: false },
  ): Promise<AgentPermissionResult | void> {
    const agent = this.requireAgent(agentId);
    const response = heldPermissionAnswer(agent.config, answer, answeredBy);
    if (response.behavior === "allow" && this.factoryProjects.has(agentId))
      throw new ToolAccessError("Factory Host runners cannot receive tool approval overrides.");
    if (agent.inFlightPermissionResponses.has(requestId)) {
      throw new Error("A response to this permission request is already being submitted");
    }
    agent.inFlightPermissionResponses.add(requestId);

    try {
      const result = await agent.session.respondToPermission(requestId, response);
      agent.pendingPermissions.delete(requestId);
      if (answeredBy.ownerAdmitted || answeredBy.mayBeOwner)
        agent.ownerAnsweredPermissionAt = new Date().toISOString();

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
    options?: { reason: "manual"; rewindId?: string },
  ): Promise<AgentRunCancellationResult> {
    if (options?.rewindId) return this.stopRewind(agentId, options.rewindId);
    return this.cancelCurrentRun(agentId, options);
  }

  private async cancelCurrentRun(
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
      this.requestStartCancellation(agentId);
      const hold = controlled && this.replacementHolds.get(controlled);
      if (controlled && hold && (!hold.run || this.runs.getRun(agentId) !== hold.run)) {
        this.releaseHold(controlled, hold);
        this.settleLifecycle(controlled);
      }
      this.recordManualStop(agentId, true);
      const stop = this.currentManualStop(agentId);
      try {
        return await this.finishManualStop(agentId);
      } finally {
        if (stop) stop.finished = true;
      }
    }
    return this.cancelTrackedRun(agentId);
  }

  private async finishManualStop(agentId: string): Promise<AgentRunCancellationResult> {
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
    return this.cancelTrackedRun(agentId);
  }

  private async cancelTrackedRun(agentId: string): Promise<AgentRunCancellationResult> {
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

  private recordManualStop(agentId: string, stopped: boolean): void {
    if (stopped) this.stoppedRestartContinuations.add(agentId);
    else this.stoppedRestartContinuations.delete(agentId);
    this.saveManualStop(agentId, stopped);
    if (stopped) {
      for (const listener of this.manualStopListeners) listener(agentId);
    }
  }

  /** Lets a caller that waits for other work tell whether a newer Stop arrived meanwhile. */
  currentManualStop(agentId: string): ManualStop | null {
    return this.manualStopMarks.get(agentId) || null;
  }

  /** Ends the Stop that was in force when the caller began, never one that came after. */
  private endStoredStop(agentId: string, seenStop: ManualStop | false | undefined): void {
    if (this.manualStopMarks.get(agentId) === seenStop) this.saveManualStop(agentId, false);
  }

  /** The stored mark outlives a restart. Saving it never delays the Stop or the next turn. */
  private saveManualStop(agentId: string, stopped: boolean): void {
    const registry = this.registry;
    if (
      !stopped &&
      !this.manualStopMarks.get(agentId) &&
      !registry?.getLoadedRecord(agentId)?.manuallyStoppedAt
    )
      return;
    this.manualStopMarks.set(agentId, stopped ? { finished: false } : false);
    void registry
      ?.setManuallyStopped(agentId, stopped ? new Date(this.now()).toISOString() : null)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, agentId, stopped }, "A manual stop was not recorded");
      });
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

  private runToInterrupt(agent: ActiveManagedAgent): TrackedAgentRun | null {
    const tracked = this.runs.getRun(agent.id);
    if (tracked) return tracked;
    // A consumer can return its iterator while the provider turn is still active.
    // A hold alone, however, has no provider work to interrupt.
    const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (agent.lifecycle !== "running" || (agent.pendingReplacement && !turnId)) return null;
    return this.runs.trackAutonomousRun(agent.id, turnId);
  }

  private async cancelAgentRunNow(agentId: string): Promise<AgentRunCancellationResult> {
    this.interrupting.set(agentId, (this.interrupting.get(agentId) ?? 0) + 1);
    try {
      return await this.interruptCurrentRun(agentId);
    } finally {
      const remaining = (this.interrupting.get(agentId) ?? 1) - 1;
      if (remaining) this.interrupting.set(agentId, remaining);
      else this.interrupting.delete(agentId);
    }
  }

  private async interruptCurrentRun(agentId: string): Promise<AgentRunCancellationResult> {
    const agent = this.requireSessionAgent(agentId);
    const run = this.runToInterrupt(agent);
    if (!run) {
      return { status: "not_running" };
    }

    // A rewind can be in the provider without ever handing off a prompt.
    const beforeDispatch = run.kind === "foreground" && run.purpose !== "rewind" && !run.handedOff;
    this.requestStartCancellation(agentId);
    const interruptAcknowledged =
      beforeDispatch || (await this.interruptSession(agent.session, agentId));
    const settlement = await this.waitWithTimeout({
      operation: run.settledPromise,
      timeoutMs: interruptAcknowledged
        ? INTERRUPT_SESSION_TIMEOUT_MS
        : this.rescueTimeouts.interruptSessionMs,
    });

    if (!interruptAcknowledged) {
      return { status: settlement === "completed" ? "settled" : "refused" };
    }

    if (settlement === "timed_out" && this.runs.getRun(agentId) !== run)
      return { status: "settled" };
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
      // A native rewind still mutates the session. Only its own completion can free it.
      if (run.purpose === "rewind") return { status: "refused" };
      this.logger.warn(
        { agentId, kind: run.kind },
        "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
      );
      this.runs.settleForegroundRun(agentId, run.token);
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
    // Noted before the provider is asked, since it can end the turn within the call. Every turn
    // that opens counts up `stopsLeft`, so this never speaks of a later turn.
    const agent = this.agents.get(agentId);
    if (agent) agent.turnAskedToStop = agent.stopsLeft ?? 0;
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
      if (this.agents.get(agentId) !== agent) return;
      // Quiet history hydration still needs to restore descriptors cleared by an unloaded list.
      // Publish the final snapshot without replaying the parent's timeline or child history.
      for (const subagent of this.providerSubagents.list(agentId)) {
        this.dispatch({ type: "provider_subagent", event: { type: "upsert", subagent } });
      }
      await this.maybeAppendMigratedDevContinueNotice(agentId);
    } finally {
      // Rows from history are committed (or were already); held live events may follow them now.
      agent.session.historyApplied?.();
    }
  }

  /**
   * Host-side enforcement for conversations migrated from the legacy Dev container (Round 6 #2):
   * on first continuation, always start in the provider's strictest approval mode regardless of
   * permissive Host defaults. Once the one-time notice is stamped, the owner may change mode freely.
   */
  private applyInteractiveMigratedDevMode(
    config: AgentSessionConfig,
    purpose: AgentResumePurpose,
    labels?: Record<string, string>,
  ): void {
    if (purpose !== "interactive") return;
    Object.assign(config, this.enforceMigratedDevApprovalMode(config, labels));
  }

  private enforceMigratedDevApprovalMode(
    config: AgentSessionConfig,
    labels?: Record<string, string>,
  ): AgentSessionConfig {
    if (
      !isMigratedFromDevAgent({ labels }) ||
      labels?.[MIGRATED_DEV_CONTINUE_NOTICED_LABEL] === "true"
    ) {
      return config;
    }
    const restrictiveMode = strictestApprovalModeForProvider(
      config.provider,
      this.resolveProviderFamily(config.provider),
    );
    return restrictiveMode ? { ...config, modeId: restrictiveMode } : config;
  }

  /** Appends a one-time notice when a Dev-migrated conversation is first continued on the Host. */
  private async maybeAppendMigratedDevContinueNotice(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (
      !agent ||
      !isMigratedFromDevAgent(agent) ||
      agent.labels[MIGRATED_DEV_CONTINUE_NOTICED_LABEL] === "true"
    ) {
      return;
    }
    const stored = this.registry ? await this.registry.get(agentId) : null;
    if (stored?.archivedAt) return;
    agent.labels = {
      ...agent.labels,
      [MIGRATED_DEV_CONTINUE_NOTICED_LABEL]: "true",
    };
    await this.appendTimelineItem(agentId, {
      type: "notification",
      id: `migrated-from-dev:${agentId}`,
      level: "info",
      message: "This imported conversation continues under this Host account.",
    });
  }

  private markUserMessage(agent: ManagedAgent) {
    agent.lastUserMessageAt = new Date();
    if (agent.rewindNotice && !agent.rewindNotice.files) {
      this.rewindNotices.delete(agent.id);
      agent.rewindNotice = null;
    }
  }

  async dismissRewind(agentId: string, id: string): Promise<void> {
    if (this.rewindNotices.get(agentId)?.id !== id) return;
    const stored = this.agents.has(agentId) ? undefined : await this.registry?.get(agentId);
    if (this.rewindNotices.get(agentId)?.id !== id) return;
    this.rewindNotices.delete(agentId);
    const agent = this.agents.get(agentId);
    if (!agent) {
      if (stored) this.dispatchStoredAgentState(stored, { factsOnly: true });
      return;
    }
    agent.rewindNotice = null;
    this.emitState(agent, { persist: false });
  }

  private async stopRewind(agentId: string, id: string): Promise<AgentRunCancellationResult> {
    const agent = this.agents.get(agentId);
    const run = this.runs.getPendingRun(agentId);
    if (!run || run.token !== id || agent?.rewind?.id !== id) return { status: "not_running" };
    const control = this.rewindControls.get(run);
    if (!control) return { status: "not_running" };
    control.stop ??= this.interruptRewind(agent, run, control);
    return control.stop;
  }

  private async interruptRewind(
    agent: ActiveManagedAgent,
    run: PendingForegroundRun,
    control: RewindControl,
  ): Promise<AgentRunCancellationResult> {
    const agentId = agent.id;
    const progress = agent.rewind;
    if (!progress) return { status: "not_running" };
    agent.rewind = { ...progress, stopping: true };
    this.emitState(agent, { persist: false });
    // Start the grace period even if interrupt itself hangs.
    void this.interruptSession(agent.session, agentId);
    await this.waitWithTimeout({ operation: run.settledPromise, timeoutMs: 2000 });
    if (this.runs.getRun(agentId) !== run) return { status: "settled" };
    const recovery = this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, async () => {
        if (this.agents.get(agentId) !== agent || this.runs.getRun(agentId) !== run) return;
        await this.reloadAgentSessionInternal(agentId, undefined, { recoveringRewind: run });
      }),
    );
    // Stop reports a failed resume. The initiating request still ended by Stop
    // once its old session was retired, even if the replacement failed to open.
    control.recovery = recovery;
    try {
      await recovery;
      return { status: "settled" };
    } finally {
      if (this.agents.get(agentId) !== agent) control.retire();
      else {
        // A failed close cannot free the provider reservation. Allow a retry.
        control.recovery = undefined;
        control.stop = undefined;
        agent.rewind = progress;
        this.emitState(agent, { persist: false });
      }
    }
  }

  private stopNotice(agent: ManagedAgent) {
    const progress = agent.rewind;
    if (!progress) return agent.rewindNotice;
    if (agent.rewindNotice?.files && progress.mode === "conversation") return agent.rewindNotice;
    const notice = { id: progress.id, files: progress.mode !== "conversation" };
    this.rewindNotices.set(agent.id, notice);
    return notice;
  }

  private resolveRewindMessage(agentId: string, messageId: string) {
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
    return submittedRow?.providerMessageId ?? messageId;
  }

  async rewind(agentId: string, messageId: string, mode: RewindMode): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    assertRewindModeAllowed(agent.config, mode);
    // Rewind cancels any reservation, so it must not run while an idle release is closing.
    this.assertNotAutomaticallyClosing(agentId);
    const providerMessageId = this.resolveRewindMessage(agentId, messageId);
    const control = new RewindControl();
    // Reserve an idle agent before queue persistence yields to new prompts.
    let lock = this.hasInFlightRun(agentId)
      ? undefined
      : this.runs.createPendingRun(agentId, "rewind");
    try {
      if (!lock) {
        await this.cancelAgentRunBefore(agentId, "rewind");
        // Another sender can acquire a hold or reserve the next run during cancellation.
        this.assertNotAutomaticallyClosing(agentId);
        if (
          this.agents.get(agentId) !== agent ||
          this.hasInFlightRun(agentId) ||
          agent.activeTurnId
        )
          throw new Error("Cannot rewind a busy or closed agent");
        lock = this.runs.createPendingRun(agentId, "rewind");
      }
      this.rewindControls.set(lock, control);
      agent.rewind = { id: lock.token, mode, messageId, startedAt: Date.now() };
      this.emitState(agent, { persist: false });
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.start",
      );
      await Promise.race([
        this.performRewind(agent, mode, messageId, providerMessageId, control),
        control.retired,
      ]);
      if (control.recovery) throw new RewindStoppedError();
      if (this.agents.get(agentId) !== agent) return;
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.complete",
      );
    } catch (error) {
      if (control.recovery) {
        await this.settleRecoveredRewind(agent, control.recovery, control.published);
        return;
      }
      if (
        !control.published &&
        agent.rewind?.stopping &&
        lock &&
        this.agents.get(agentId) === agent
      ) {
        agent.rewindNotice = this.stopNotice(agent);
        throw new RewindStoppedError();
      }
      if (!lock || this.agents.get(agentId) !== agent) throw error;
      // Native rewind can commit a fork before history refresh fails. Recovery
      // must resume that latest handle rather than the abandoned conversation.
      this.refreshSessionPersistence(agent);
      await this.persistSnapshot(agent);
      if (this.agents.get(agentId) !== agent) throw error;
      this.logger.warn(
        { err: error, agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.failed",
      );
      throw error;
    } finally {
      if (lock) this.releaseRewind(agent, lock);
    }
  }

  private async settleRecoveredRewind(
    agent: ActiveManagedAgent,
    recovery: Promise<void>,
    published: boolean,
  ) {
    try {
      await recovery;
    } catch (error) {
      if (this.agents.get(agent.id) === agent) throw error;
    }
    // A late Stop can release a stalled metadata refresh after the chat changed.
    if (!published) throw new RewindStoppedError();
  }

  private releaseRewind(agent: ActiveManagedAgent, lock: PendingForegroundRun) {
    if (this.agents.get(agent.id) === agent && agent.rewind?.id === lock.token) {
      agent.rewind = null;
      this.emitState(agent, { persist: false });
    }
    this.runs.settleForegroundRun(agent.id, lock.token);
  }

  private async performRewind(
    agent: ActiveManagedAgent,
    mode: RewindMode,
    messageId: string,
    providerMessageId: string,
    control: RewindControl,
  ) {
    const agentId = agent.id;
    const revert = resolveRewindCapability(agent.session, mode);
    const removedIds =
      mode === "files" ? null : await this.planRewindQueue(agent, messageId, providerMessageId);
    if (this.agents.get(agentId) !== agent) throw new Error("Cannot rewind a closed agent");
    // Up to here a refused or stopped Rewind has changed nothing, the queue included.
    if (agent.rewind?.stopping) throw new RewindStoppedError();
    if (removedIds) {
      await this.commitRewindQueue(agent, removedIds);
      // A Stop during the queue change still stops; the queue stays paused for the owner.
      if (agent.rewind?.stopping) throw new RewindStoppedError();
    }
    await revert({ messageId: providerMessageId });
    // Closing or archiving retires this object. The same ID may already be open again.
    if (this.agents.get(agentId) !== agent) return;
    // The conversation changed: the stop its starter was told of is no longer its latest.
    if (mode !== "files") this.leaveLatestStop(agent);
    if (control.recovery) return;
    await this.finishRewind(agent, mode, control);
  }

  private async finishRewind(
    agent: ActiveManagedAgent,
    mode: RewindMode,
    control: RewindControl,
  ): Promise<void> {
    const agentId = agent.id;
    if (mode !== "files") {
      await this.hydrateTimelineFromProvider(agentId, {
        force: true,
        broadcast: true,
        broadcastTimeline: false,
      });
      // A forced recovery may have started during hydration. Check again
      // after history I/O, before notifying tabs of a changed conversation.
      if (this.agents.get(agentId) !== agent || control.recovery) return;
      control.published = true;
      this.dispatch({
        type: "timeline_replacement",
        agentId,
        epoch: this.timelineStore.getEpoch(agentId),
      });
    } else control.published = true;
    // Rewind stages provider events under the run lock; publish its final state directly.
    this.refreshSessionPersistence(agent);
    await this.refreshSessionState(agent, { emit: false });
    if (this.agents.get(agentId) !== agent) return;
    await this.persistSnapshot(agent);
    if (this.agents.get(agentId) !== agent) return;
    this.emitState(agent, { persist: false });
  }

  /** Checks the queue for a conversation Rewind and lists the messages it removes, changing nothing. */
  private async planRewindQueue(
    agent: ActiveManagedAgent,
    messageId: string,
    providerMessageId: string,
  ): Promise<string[] | null> {
    const queue = this.messageQueueControl;
    if (!queue) return null;
    const agentId = agent.id;
    const rows = this.timelineStore.getRows(agentId);
    const target = rows.findIndex(
      (row) =>
        row.item.type === "user_message" &&
        (row.item.messageId === messageId ||
          row.item.clientMessageId === messageId ||
          row.providerMessageId === providerMessageId),
    );
    if (target < 0) {
      const accepted = await queue.acceptedHistory(agentId);
      if (this.agents.get(agentId) !== agent) return null;
      if (accepted.length)
        throw new Error("Reload the conversation before rewinding queued message history.");
    }
    return rows.slice(Math.max(0, target)).flatMap((row) => {
      if (row.item.type !== "user_message") return [];
      return [row.item.messageId, row.item.clientMessageId, row.providerMessageId].filter(
        (id): id is string => typeof id === "string",
      );
    });
  }

  /** Pauses the queue and keeps the removed messages from coming back; the Rewind owns the run. */
  private async commitRewindQueue(agent: ActiveManagedAgent, removedIds: string[]): Promise<void> {
    const queue = this.messageQueueControl;
    if (!queue) return;
    await queue.pause(agent.id);
    if (this.agents.get(agent.id) !== agent) return;
    await queue.suppressHistoryRestoration(agent.id, removedIds);
  }

  async deleteAgentState(agentId: string): Promise<void> {
    this.ownerQueuedMessages.delete(agentId);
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
    if (managed.profileSwitches?.some(needsVendorJudgement)) {
      // After registration finishes: the judgement asks the account clients, and emits the result.
      void this.runLifecycleMutation(managed.id, () =>
        this.judgeLoadedSwitchVendors(managed.id),
      ).catch((error: unknown) =>
        this.logger.warn({ err: error, agentId: managed.id }, "Could not judge earlier switches"),
      );
    }
    managed.blockedGoalReviewNeeded = record?.blockedGoalReviewNeeded;
    managed.queueGoalHold = record?.queueGoalHold;
  }

  private async registerSession(
    session: AgentSession,
    config: AgentSessionConfig,
    agentId: string,
    options?: {
      inheritWorkerNodes?: boolean;
      /** See CreateAgentOptions.launchCallerAgentId. */
      launchCallerAgentId?: string;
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
    let unpinRetainedTimeline: (() => void) | undefined;
    try {
      this.assertRegistrationCanFinish();
      const resolvedAgentId = validateAgentId(agentId, "registerSession");
      if (this.agents.has(resolvedAgentId)) {
        throw new Error(`Agent with id ${resolvedAgentId} already exists`);
      }
      unpinRetainedTimeline = this.pinRetainedTimeline(resolvedAgentId);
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
      managed.workspaceRootIdentity = await tryCaptureWorkspaceRootIdentity(managed.cwd);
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
      // A detach on an ancestor while this child's provider was starting is in no record the
      // cascade reads yet, so narrow the child against its chain as it is now.
      await this.narrowChildNodesAgainstAncestors(
        resolvedAgentId,
        managed.config,
        nodeParent(managed) ?? undefined,
        null,
      );
      // A caller that is not the Node parent (a detached or lead launch) bounded these Nodes at
      // launch, and no cascade reaches this thread from it: narrow against it as it is now.
      const launchCaller =
        options?.launchCallerAgentId && options.launchCallerAgentId !== nodeParent(managed)
          ? options.launchCallerAgentId
          : undefined;
      if (launchCaller)
        await this.narrowChildNodesAgainstLaunchCaller(
          resolvedAgentId,
          managed.config,
          launchCaller,
        );
      this.assertRegistrationCanFinish();
      // Take the current grant immediately before publication so a detach during
      // provider startup cannot be undone by an earlier copy of the parent config.
      if (options?.inheritWorkerNodes) this.inheritWorkerNodes(managed);
      // Live ancestors once more with no await before the child is listed: from here on the
      // cascade sees the child.
      this.narrowChildNodesAgainstLiveAncestors(managed);
      if (launchCaller) this.narrowChildNodesAgainstLiveLaunchCaller(managed, launchCaller);
      // An answer saved while this thread was loading is in its record, not in the copy read
      // earlier. Nothing is awaited between this read and listing the thread.
      managed.questions = this.storedQuestionsOr(resolvedAgentId, managed.questions);
      this.agents.set(resolvedAgentId, managed);
      this.completeRetainedTimelines.delete(resolvedAgentId);
      this.closedRetainedNativeOrder.delete(resolvedAgentId);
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
      await this.tellSessionDeleteCheckOff(managed);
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
    } finally {
      unpinRetainedTimeline?.();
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
    const initial = agent.session.initialTimeline ?? [];
    if (!agent.historyPrimed) {
      if (initial.length === 0) return;
      // Legacy/imported chats need their existing history before startup rows.
      await this.primeTimelineFromLegacyProviderHistory(agent, false, history);
    } else {
      const rows = buildImportedTimelineRows(initial);
      const seed =
        this.timelineStore.getLatestSeq(agent.id) === null
          ? this.mergeRecoveredOwnerCommandRows(agent.id, rows)
          : rows;
      for (const entry of seed) {
        this.recordTimeline(agent.id, entry.item, { timestamp: entry.timestamp });
      }
      if (initial.length === 0) return;
    }
    this.refreshSessionPersistence(agent);
  }

  private restartHoldWaiters = new Set<() => void>();

  private clearRestartDrain(): void {
    this.restartDrainId = null;
    this.restartDrainStop = null;
    this.restartDrainBegun = null;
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

  /**
   * The caller can remove the workspace after a failed import. Unload the thread
   * without saving it again. The import has a fresh id, so any record or timeline
   * at that id belongs to the failed attempt.
   */
  private async forgetFailedImport(agentId: string, session: AgentSession): Promise<void> {
    const agent = this.agents.get(agentId);
    if (agent && agent.session !== session && this.rawSessions.get(agent.session) !== session)
      return;
    if (agent) {
      this.prepareAgentForClosure(agent, "Import failed");
      await this.closeUnregisteredSession(session);
    }
    // In memory first, tool policy included, so a storage error below cannot skip it.
    this.discardRetainedAgentState(agentId);
    try {
      await this.deleteCommittedTimeline(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not delete the failed import's timeline");
    }
    const saved = await this.registry?.get(agentId).catch((error: unknown) => {
      this.logger.warn({ err: error, agentId }, "Could not read the failed import's record");
      return null;
    });
    try {
      await this.registry?.remove(agentId);
      // Clients can discover the loaded thread while the first save is pending.
      const removed = saved ?? agent;
      if (removed) this.notifyAgentRemoved(removed);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not delete the failed import's record");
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
          historyPrimed?: boolean;
          createdAt?: Date;
          updatedAt?: Date;
        }
      | undefined;
  }): Promise<{ durableTimelineHasRows: boolean }> {
    const { agentId, now, options } = params;
    const timelineAlreadyPrimed =
      this.timelineStore.has(agentId) && this.completeRetainedTimelines.has(agentId);
    const explicitTimelineSeed = buildExplicitTimelineSeedForRegister(now, options);
    const shouldSeedFromDurable =
      !explicitTimelineSeed && !timelineAlreadyPrimed && this.durableTimelineStore;
    const durableTimelineSeed = shouldSeedFromDurable
      ? await this.loadCommittedTimelineSeed(agentId, now)
      : null;
    const durableTimelineHasRows =
      timelineAlreadyPrimed ||
      (durableTimelineSeed != null && (durableTimelineSeed.nextSeq ?? 1) > 1);
    const timelineSeed = explicitTimelineSeed ?? durableTimelineSeed;
    const resetIncompleteRetainedTimeline =
      !timelineAlreadyPrimed &&
      options?.historyPrimed === undefined &&
      this.timelineStore.has(agentId);
    if (timelineSeed || !this.timelineStore.has(agentId) || resetIncompleteRetainedTimeline) {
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
      rewindNotice: this.rewindNotices.get(resolvedAgentId),
      provider: config.provider,
      cwd: config.cwd,
      workspaceId: options?.workspaceId,
      owner: options?.owner,
      createdByAgentId: options?.createdByAgentId,
      launchEnv: options?.launchEnv,
      session: this.registerLocalSession(session, config),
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
    const hasTimeline = this.timelineStore.has(agent.id);
    const hasMissingSwitchHistory =
      hasTimeline &&
      Boolean(agent.profileSwitches?.length) &&
      this.timelineStore.getLatestSeq(agent.id) === null;
    if (agent.historyPrimed && hasTimeline && !hasMissingSwitchHistory) {
      this.completeRetainedTimelines.add(agent.id);
    } else {
      this.completeRetainedTimelines.delete(agent.id);
    }
    this.agents.delete(agent.id);
    this.previousStatuses.delete(agent.id);
    this.stateNotBroadcast.delete(agent.id);
    this.broadcastUpdatedAt.delete(agent.id);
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
    // The run callback cannot look up a retired agent. Also end any wait for a reservation.
    const retiredHold = this.replacementHolds.get(agent);
    if (retiredHold) this.releaseHold(agent, retiredHold);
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
      rewind: null,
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

  private pinRetainedTimeline(agentId: string): () => void {
    this.pinnedRetainedTimelines.set(agentId, (this.pinnedRetainedTimelines.get(agentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.pinnedRetainedTimelines.get(agentId) ?? 1) - 1;
      if (remaining > 0) {
        this.pinnedRetainedTimelines.set(agentId, remaining);
        return;
      }
      this.pinnedRetainedTimelines.delete(agentId);
      if (!this.agents.has(agentId) && this.closedRetainedNativeOrder.has(agentId)) {
        this.evictClosedRetainedTimelines();
      }
    };
  }

  private readsHistoryPassively(provider: AgentProvider): boolean {
    const seen = new Set<AgentProvider>();
    let current = provider;
    while (!seen.has(current)) {
      seen.add(current);
      const base = this.providerDefinitions.get(current)?.derivedFromProviderId;
      if (!base) break;
      current = base;
    }
    return PASSIVE_HISTORY_PROVIDER_FAMILIES.has(current);
  }

  private recordClosedRetainedTimeline(closedAgent: ManagedAgentClosed): void {
    const agentId = closedAgent.id;
    this.closedRetainedNativeOrder.delete(agentId);
    const persistence = closedAgent.persistence;
    if (
      !persistence?.sessionId ||
      !this.readsHistoryPassively(persistence.provider) ||
      !this.completeRetainedTimelines.has(agentId) ||
      !this.timelineStore.has(agentId) ||
      this.agents.has(agentId)
    ) {
      return;
    }
    this.closedRetainedNativeOrder.add(agentId);
    this.evictClosedRetainedTimelines();
  }

  private evictClosedRetainedTimelines(): void {
    const eligible: string[] = [];
    let totalRows = 0;
    for (const candidateId of this.closedRetainedNativeOrder) {
      if (
        this.agents.has(candidateId) ||
        !this.completeRetainedTimelines.has(candidateId) ||
        !this.timelineStore.has(candidateId)
      ) {
        this.closedRetainedNativeOrder.delete(candidateId);
        continue;
      }
      if (this.pinnedRetainedTimelines.has(candidateId)) {
        continue;
      }
      eligible.push(candidateId);
      totalRows += this.timelineStore.getRowCount(candidateId);
    }

    let remainingAgents = eligible.length;
    for (const candidateId of eligible) {
      if (
        remainingAgents <= this.maxClosedRetainedTimelineAgents &&
        totalRows <= this.maxClosedRetainedTimelineRows
      ) {
        break;
      }
      const rows = this.timelineStore.getRowCount(candidateId);
      this.closedRetainedNativeOrder.delete(candidateId);
      this.completeRetainedTimelines.delete(candidateId);
      this.timelineStore.delete(candidateId);
      remainingAgents -= 1;
      totalRows -= rows;
    }
  }

  private discardRetainedAgentState(agentId: string): void {
    this.ownerPickedAccounts.delete(agentId);
    this.routedLaunches.delete(agentId);
    this.rewindNotices.delete(agentId);
    this.closedBackgroundWork.delete(agentId);
    this.privateAcceptanceOutput.delete(agentId);
    this.completeRetainedTimelines.delete(agentId);
    this.closedRetainedNativeOrder.delete(agentId);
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
      // A turn the provider began by itself, such as a background task waking the agent.
      if (event.type === "turn_started") this.workedSessions.add(agent.session);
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

  /**
   * Observe what became of a steered message whose sender asked for a `steer_settled` report.
   * Listeners are called as soon as the session reports it, ahead of the turn's own events.
   */
  onSteerSettled(listener: SteerSettledListener): () => void {
    this.steerSettledListeners.add(listener);
    return () => this.steerSettledListeners.delete(listener);
  }

  private notifySteerSettled(
    agentId: string,
    event: Extract<AgentStreamEvent, { type: "steer_settled" }>,
  ): void {
    const saved = this.messageQueueControl?.steerSettled?.(
      agentId,
      event.clientMessageId,
      event.outcome,
    );
    // Tracked so a shutdown waits for a returned answer to be saved as queued again.
    if (saved)
      this.trackBackgroundTask(
        saved.catch((error: unknown) => {
          this.logger.warn({ err: error, agentId }, "A steer settlement was not saved");
        }),
      );
    for (const listener of this.steerSettledListeners) {
      try {
        listener(agentId, event.clientMessageId, event.outcome);
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "A steer settlement listener failed");
      }
    }
  }

  private enqueueSessionEvent(agentId: string, event: AgentStreamEvent): void {
    // Not held behind a steer admission or a starting turn: the sender must hear this even when
    // the turn it belongs to has already been finalized, as after Stop.
    if (event.type === "steer_settled") {
      this.notifySteerSettled(agentId, event);
      // `onTaken` keeps its place among the turn's events instead. A message taken into the next
      // turn must not overtake the end of the turn before it, which would then count it as its own.
      if (!this.agents.get(agentId)?.steersNotTaken?.has(event.clientMessageId)) return;
    }
    this.orderSessionEvent(agentId, event);
    // A steer is refused while the provider compacts, so an answer given meanwhile is still queued.
    if (
      event.type === "timeline" &&
      event.item.type === "compaction" &&
      event.item.status === "completed"
    )
      this.messageQueueControl?.joinWaitingAnswer?.(agentId);
  }

  /** Handles an event after every earlier one of its session, also when some are being held. */
  private orderSessionEvent(agentId: string, event: AgentStreamEvent): void {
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
        if (event.type === "steer_settled") {
          const onTaken = current.steersNotTaken?.get(event.clientMessageId);
          current.steersNotTaken?.delete(event.clientMessageId);
          if (event.outcome === "started") onTaken?.();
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
    await this.saveSnapshot(this.registry, agent, options);
  }

  /** Saves an agent's snapshot and marks a live agent whose save failed as not broadcast. */
  private async saveSnapshot(
    registry: AgentStorage,
    agent: ManagedAgent,
    options?: { title?: string | null; internal?: boolean },
  ): Promise<void> {
    try {
      await registry.applySnapshot(agent, options);
    } catch (error) {
      // The caller usually changed live state and broadcasts only after this save succeeds. A copy
      // of the live agent marks it too.
      if (this.agents.has(agent.id)) this.stateNotBroadcast.add(agent.id);
      throw error;
    }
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
      this.endDeleteCheckOffOutsideBypass(agent, { byOwner: false });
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
      // Without a mode the app would show a thread whose delete check is off as an ordinary one.
      if (!agent.config.deleteCheckOff) agent.currentModeId = null;
    }

    try {
      this.adoptPendingPermissions(agent, agent.session.getPendingPermissions());
    } catch {
      agent.pendingPermissions.clear();
    }

    this.syncFeaturesFromSession(agent);
    await this.refreshRuntimeInfo(agent, options);
  }

  /**
   * Refreshes when the turn ends, not when its reader gets there: a reader that lags behind would
   * overwrite settings chosen since, or change them under an account switch.
   */
  private async refreshRuntimeInfoAfterTurn(
    agent: ActiveManagedAgent,
    turn: ForegroundTurnWaiter,
  ): Promise<void> {
    await turn.settledPromise;
    if (!agent.activeForegroundTurnId) await this.refreshRuntimeInfo(agent);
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

  private projectHistoryItem(
    agentId: string,
    item: AgentTimelineItem,
    retained: boolean | undefined,
    replay: { issued: IssuedOwnerCommandRecord; recordToken: string | undefined; passive: boolean },
  ): AgentTimelineItem[] {
    const { issued, recordToken, passive } = replay;
    if (retained !== undefined) {
      const commandId = ownerCommandTimelineId(item);
      if (commandId && this.ownerCommandRecords?.hasCommand?.(agentId, commandId)) {
        // Legacy segments could contain raw provider tool calls. Use the ledger row for
        // those IDs. Newly marked segments can keep the daemon's original output.
        return retained ? [item] : [];
      }
    }
    if (passive && item.type === "user_message" && isSystemInjectedEnvelope(item.text)) return [];
    const projected = projectAgentMessages(item, issued, recordToken);
    if (!passive || item.type === "tool_call") return projected;
    if (projected.some((entry) => entry.type === "tool_call" && entry.name === "owner_command"))
      return projected;
    // A passive view shows a message as written, without the record a switch sent ahead of it.
    const shown = withoutRecordedContext(item, recordToken);
    return shown ? [shown] : [];
  }

  private async collectHistoryReplay(
    agent: Pick<ActiveManagedAgent, "id" | "provider" | "profileSwitches" | "goalSubmissions"> & {
      // The instructions of the session whose transcript this is, live or stored.
      config?: { systemPrompt?: string | null } | null;
    },
    history: AsyncIterable<AgentStreamEvent> | Iterable<AgentStreamEvent>,
    options?: { passive: boolean },
  ) {
    const timeline: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
    const children: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
    const replay = {
      issued: this.issuedOwnerCommandOnce(agent.id),
      // The transcript holds a switch's record under the token its instructions name.
      recordToken: handoffToken(agent.config?.systemPrompt),
      passive: options?.passive === true,
    };
    const retained = new WeakMap<AgentTimelineItem, boolean>();
    for await (const rawEvent of this.streamHistoryWithSubmissions(
      agent,
      history,
      retained,
      options,
    )) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (rawEvent.type === "timeline" && event.type === "timeline") {
        for (const item of this.projectHistoryItem(
          agent.id,
          event.item,
          retained.get(rawEvent.item),
          replay,
        )) {
          timeline.push({ ...event, item });
        }
      } else if (event.type === "provider_subagent") {
        children.push(event);
      }
    }
    return {
      children,
      timeline: this.mergeRecoveredOwnerCommands(agent.id, timeline, (recovered) => ({
        ...recovered,
        type: "timeline" as const,
        provider: agent.provider,
      })),
    };
  }

  private async *streamHistoryWithSubmissions(
    agent: Pick<ActiveManagedAgent, "id" | "provider" | "profileSwitches" | "goalSubmissions">,
    history: AsyncIterable<AgentStreamEvent> | Iterable<AgentStreamEvent>,
    retained: WeakMap<AgentTimelineItem, boolean>,
    options?: { passive: boolean },
  ): AsyncGenerator<AgentStreamEvent> {
    // The current native session replays everything since it began, across every switch that
    // carried it; retained segments supply only what is older than that session.
    const { retained: retainedSwitch, carried } = splitCarriedSwitches(agent.profileSwitches);
    history = prependSwitchHistory(
      await this.readSwitchHistory(agent.id, retainedSwitch),
      agent.provider,
      carried.length > 0 ? insertCarriedSwitchMarkers(history, agent.provider, carried) : history,
      retained,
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
    const { timeline, children } = await this.collectHistoryReplay(
      agent,
      agent.session.streamHistory(),
    );

    if (this.agents.get(agent.id) !== agent) return;
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    await this.deleteCommittedTimeline(agent.id);
    if (this.agents.get(agent.id) !== agent) return;
    this.timelineStore.delete(agent.id);
    this.timelineStore.initialize(agent.id, { timestamp: new Date().toISOString() });
    agent.historyPrimed = true;

    for (const event of this.providerSubagents.deleteParent(agent.id)) {
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event });
      }
    }
    for (const event of children) {
      const update = this.applyProviderChildHistory(agent, event);
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event: update });
      }
    }
    agent.tasks = managedChecklist(agent.tasks);
    const fallbackTimestamp = agent.createdAt.toISOString();
    for (const event of timeline) {
      event.item = mergeProviderChecklistEvent(event.item, agent.tasks);
      const row = this.recordTimeline(agent.id, event.item, {
        timestamp: event.timestamp ?? fallbackTimestamp,
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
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

  private recordPrimedReplayTimeline(
    agent: ActiveManagedAgent,
    timeline: readonly Extract<AgentStreamEvent, { type: "timeline" }>[],
    broadcast: boolean | (() => boolean),
    timelineEvents: Array<{
      event: Extract<AgentStreamEvent, { type: "timeline" }>;
      row: AgentTimelineRow;
    }>,
  ): void {
    const deferredBroadcast = typeof broadcast === "function";
    const fallbackTimestamp = agent.createdAt.toISOString();
    if (
      !this.durableTimelineStore &&
      timeline.length > 0 &&
      this.timelineStore.getLatestSeq(agent.id) === null
    ) {
      const built = this.buildReplayTimelineRows(timeline, fallbackTimestamp, agent.tasks);
      agent.tasks = built.tasks;
      const epoch = this.hashSavedTimelineRows(built.rows);
      this.timelineStore.initialize(agent.id, { rows: built.rows, epoch });
      if (deferredBroadcast) {
        timelineEvents.push(...built.events);
      } else if (broadcast) {
        for (const { event, row } of built.events) {
          this.dispatchStream(agent.id, event, {
            seq: row.seq,
            epoch,
            timestamp: row.timestamp,
          });
        }
      }
      return;
    }
    agent.tasks = managedChecklist(agent.tasks);
    for (const event of timeline) {
      event.item = mergeProviderChecklistEvent(event.item, agent.tasks);
      const row = this.recordTimeline(agent.id, event.item, {
        timestamp: event.timestamp ?? fallbackTimestamp,
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
      if (deferredBroadcast) {
        timelineEvents.push({ event, row });
      } else if (broadcast) {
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
  }

  private async primeTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    broadcast: boolean | (() => boolean),
    history:
      | AsyncIterable<AgentStreamEvent>
      | Iterable<AgentStreamEvent> = agent.session.streamHistory(),
  ): Promise<void> {
    const deferredBroadcast = typeof broadcast === "function";
    agent.historyPrimed = false;
    let replay: Awaited<ReturnType<AgentManager["collectHistoryReplay"]>>;
    try {
      // Collect the whole replay before touching either store. A stream that fails
      // halfway then leaves the committed timeline as it was, instead of a partial
      // copy the next attempt would append to.
      replay = await this.collectHistoryReplay(agent, history);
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
    for (const event of replay.children) {
      const update = this.applyProviderChildHistory(agent, event);
      const managerEvent: AgentManagerEvent = { type: "provider_subagent", event: update };
      if (deferredBroadcast) {
        providerSubagentEvents.push(managerEvent);
      } else if (broadcast) {
        this.dispatch(managerEvent);
      }
    }
    this.recordPrimedReplayTimeline(agent, replay.timeline, broadcast, timelineEvents);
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

  private noteActiveTurnToolCall(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    eventTurnId: string | undefined,
  ): void {
    if (
      event.type === "timeline" &&
      event.item.type === "tool_call" &&
      agent.activeTurnId &&
      (!eventTurnId || eventTurnId === agent.activeTurnId)
    ) {
      agent.activeTurnHadToolCall = true;
    }
  }

  private async handleStreamEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    options?: HandleStreamEventOptions,
  ): Promise<boolean> {
    const { fromHistory, failedStart } = options ?? {};
    event = limitAgentStreamEventContent(event);
    const identified = attachManagedTurnIdentity(agent, event, fromHistory === true);
    event = identified.event;
    const eventTurnId = identified.turnId;
    const isForegroundEvent = agent.activeForegroundTurnId === eventTurnId;
    this.traceHandleStreamEventStart(agent, event, eventTurnId, isForegroundEvent);
    if (this.isFinalizedTurnEvent(agent, event, eventTurnId)) return false;

    // Only update timestamp for live events, not history replay
    if (!fromHistory) {
      this.touchUpdatedAt(agent);
      this.noteProviderEvent(agent, event);
      this.noteActiveTurnToolCall(agent, event, eventTurnId);
      if (this.agentStreamCoalescer.handle(agent.id, event)) {
        this.traceCoalescerBuffered(agent, event, eventTurnId);
        return false;
      }
      this.agentStreamCoalescer.flushFor(agent.id);
    }

    let terminalDisposition: ActiveTurnTerminalDisposition = "untracked";
    const turnStartedAt = agent.activeTurnStartedAt;
    const hadToolCallBeforeTerminal = agent.activeTurnHadToolCall === true;
    if (isTurnTerminalEvent(event)) {
      terminalDisposition = this.applyActiveTurnTerminal(agent, eventTurnId, fromHistory === true);
    }

    const flags: StreamEventFlags = { shouldDispatchEvent: true, shouldNotifyWaiters: true };
    this.settleRoutedLaunch(agent, event, terminalDisposition, options);

    const dispatchPromise = this.dispatchStreamEventByType({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      turnStartedAt,
      turnHadToolCall: terminalDisposition === "closed_current" ? hadToolCallBeforeTerminal : false,
      flags,
    });
    if (dispatchPromise) {
      await dispatchPromise;
    }
    if (failedStart?.settled) return false;

    if (!fromHistory) {
      if (isTurnTerminalEvent(event)) {
        this.runs.settleTerminalRun(agent.id, eventTurnId);
        if (isForegroundEvent) {
          this.finalizeForegroundTurn(agent, eventTurnId);
        } else if (
          !failedStart &&
          terminalDisposition !== "stale" &&
          !agent.activeForegroundTurnId
        ) {
          this.settleLifecycle(agent);
        }
      }

      if (flags.shouldDispatchEvent) {
        this.dispatchStream(agent.id, event, { timestamp: new Date().toISOString() });
      }
    }

    this.traceHandleStreamEventEnd(agent, event, eventTurnId, flags);

    return flags.shouldNotifyWaiters;
  }

  private isFinalizedTurnEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    eventTurnId: string | undefined,
  ): boolean {
    return Boolean(
      eventTurnId &&
      (isTurnTerminalEvent(event) || event.type === "turn_started") &&
      this.runs.hasFinalizedTurn(agent, eventTurnId),
    );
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
    turnStartedAt: Date | null;
    turnHadToolCall: boolean;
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
          terminalDisposition,
          turnStartedAt: params.turnStartedAt,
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
          turnStartedAt: params.turnStartedAt,
          turnHadToolCall: params.turnHadToolCall,
          options,
        });
      case "turn_canceled":
        this.onStreamTurnCanceled({
          agent,
          event,
          eventTurnId,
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
    const projected = projectAgentMessages(
      event.item,
      this.issuedOwnerCommand(agent.id),
      handoffToken(agent.config.systemPrompt),
    );
    for (const item of projected) {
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
        this.markUserMessage(agent);
        this.emitState(agent);
      }
      flags.shouldNotifyWaiters = true;
    }
  }

  private onStreamTurnCompleted(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_completed" }>;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
    turnStartedAt: Date | null;
    options: { fromHistory?: boolean } | undefined;
  }): void {
    const { agent, event, eventTurnId, terminalDisposition } = params;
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
    // A completed turn can clear a stop that applies to the model that ran.
    if (!params.options?.fromHistory) {
      this.manualQuotaOverrideAgents.delete(agent.id);
      this.accountQuotaGate?.clearLiveStop(agent.provider, this.usageLimitModel(agent), {
        recordCompletion: true,
      });
      if (agent.config.usageLimitHold) {
        delete agent.config.usageLimitHold;
        this.emitState(agent);
      }
      this.signedOutAccounts?.reportTurnCompleted(
        agent.provider,
        terminalDisposition === "closed_current" ? params.turnStartedAt : null,
      );
      void this.accountQuotaGate?.recheckWaitingAgents(agent.provider);
      this.confirmCarriedSession(agent, event.usage);
      this.scheduleProseQuestionExtraction(agent, eventTurnId);
      void this.handleSupervisorTurnCompleted(agent.id);
      if (!agent.internal) {
        this.trackStopFactsWrite(agent.id, this.recordResultSummary(agent.id));
      }
      this.settleStopsToldTo(agent, eventTurnId);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private scheduleProseQuestionExtraction(
    agent: ActiveManagedAgent,
    turnId: string | undefined,
  ): void {
    if (agent.config.importHold) return;
    const extractor = this.proseQuestionExtractor;
    if (!extractor || !this.timelineStore.has(agent.id)) return;
    const turnEpoch = this.timelineStore.getEpoch(agent.id);
    const rows = this.timelineStore.getRows(agent.id);
    const questions = agent.questions ?? [];
    const turn = extractCompletedTurnForProseCheck(rows, questions, turnEpoch);
    const hasParent = Boolean(agent.createdByAgentId || agent.labels?.["paseo.parent-agent-id"]);
    const openQuestions = questions
      .filter((question) => question.status === "open")
      .map(({ id, question, recommendedDefault }) => ({ id, question, recommendedDefault }));
    void extractor
      .inspectTurn({
        agentId: agent.id,
        cwd: agent.config.cwd,
        turnEpoch,
        turnKey: `${turnEpoch}:${turnId ?? "turn"}:${turn.turnEndSeq}`,
        turnEndSeq: turn.turnEndSeq,
        internal: Boolean(agent.internal || agent.config.internal),
        isChildWorkerWithoutOwnerMessage: hasParent && agent.lastUserMessageAt === null,
        triggerUserMessage: turn.triggerUserMessage,
        triggerUserOrigin: turn.triggerUserOrigin,
        assistantReply: turn.assistantReply,
        calledUpdateQuestionsAskInTurn: turn.calledUpdateQuestionsAskInTurn,
        openQuestions,
      })
      .catch((error: unknown) => {
        this.logger.warn(
          { err: error, agentId: agent.id, turnId },
          "Unexpected prose question extraction error",
        );
      });
  }

  private settleFailedTurnStopNotices(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
    eventTurnId: string | undefined,
    turnHadToolCall: boolean,
  ): void {
    if (
      event.code === "quota_exhausted" &&
      event.usageLimit?.unproductive === true &&
      !turnHadToolCall
    ) {
      this.noteTurnCanceled(agent, eventTurnId);
      return;
    }
    this.retireOpenStopNoticeTokens(agent.id, eventTurnId);
  }

  private async onStreamTurnFailed(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    turnStartedAt: Date | null;
    turnHadToolCall: boolean;
    options: HandleStreamEventOptions | undefined;
  }): Promise<void> {
    const {
      agent,
      event,
      eventTurnId,
      isForegroundEvent,
      terminalDisposition,
      turnHadToolCall,
      options,
    } = params;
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
    const { failedStart, fromHistory } = options ?? {};
    if (terminalDisposition === "stale") return;
    if (!fromHistory) {
      this.manualQuotaOverrideAgents.delete(agent.id);
      this.reportRejectedSignIn(params);
    }
    // Awaited only for a usage limit: a wait on every failure lets a caller waiting for the turn
    // to start see it running before this failure has been recorded.
    if (!fromHistory) {
      this.settleFailedTurnStopNotices(agent, event, eventTurnId, turnHadToolCall);
      if (event.code === "quota_exhausted") {
        await this.holdForLiveUsageLimit(agent, event);
      }
    }
    // A capacity refusal ends this turn, but the session can accept its next prompt.
    // Leave it eligible for ordinary idle-thread review on the next eligible tick.
    const unavailable = event.code === "provider_unavailable";
    await this.recordProviderLimitReview(agent, event, isForegroundEvent, options);
    // A timed-out failure still belongs in this session's history, but it must
    // not change the next turn's state or resolve that turn's permissions.
    if (failedStart && this.agents.get(agent.id) !== agent) return;
    if (!failedStart?.settled) agent.lastError = unavailable ? undefined : event.error;
    await this.appendSystemErrorTimelineMessage(
      agent,
      event.provider,
      this.formatTurnFailedMessage(event),
      options,
    );
    if (failedStart?.settled) return;
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Turn failed");
    if (!fromHistory) this.noteCarriedTurnFailure(agent, event);
  }

  /** Holds the account when a live turn failed because its sign-in was rejected. */
  private reportRejectedSignIn(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>;
    terminalDisposition: ActiveTurnTerminalDisposition;
    turnStartedAt: Date | null;
  }): void {
    const { agent, event, terminalDisposition, turnStartedAt } = params;
    if (event.code !== SIGN_IN_REQUIRED_CODE) return;
    // Only the turn this event closed has a known start; any other failure reports none.
    const startedAt = terminalDisposition === "closed_current" ? turnStartedAt : null;
    this.signedOutAccounts?.reportTurnFailure(agent.provider, agent.id, startedAt);
  }

  /** Holds a thread that just stopped at a usage limit, and pauses its team on that account. */
  private async holdForLiveUsageLimit(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
  ): Promise<void> {
    const model = this.usageLimitModel(agent);
    this.usageLimitObserver?.(agent.provider, event, model);
    const report = event.usageLimit;
    // Validate the scope on the originating thread before copying its hold to teammates.
    const family =
      this.resolveProviderType(agent.provider) === "claude" ? claudeModelFamily(model) : null;
    this.holdForUsageLimit(
      agent,
      report && {
        ...report,
        claudeModelFamily:
          report.claudeModelFamily === family ? report.claudeModelFamily : undefined,
      },
    );
    await this.pauseQuotaTeam(agent);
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
    terminalDisposition: ActiveTurnTerminalDisposition;
    options:
      | {
          fromHistory?: boolean;
        }
      | undefined;
  }): void {
    const { agent, event, eventTurnId, terminalDisposition, options } = params;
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
      this.noteTurnCanceled(agent, eventTurnId);
    }
    agent.lastError = undefined;
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Interrupted");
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
    } else {
      this.leaveLatestStop(agent);
    }
    agent.lastError = undefined;
    agent.attention = { requiresAttention: false };
    agent.lifecycle = "running";
    this.emitState(agent);
    // A provider began this turn on its own under a restart hold that has begun: tell it and
    // save its continuation now, as for the turns that were running then. A capture alone,
    // which an idle-only restart takes briefly, tells no one.
    if (this.restartDrainBegun) this.scheduleRestartPreparation(agent, this.restartDrainBegun);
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
    // The daemon starts an owner command's entry outside any turn. Recording its delivery
    // under a turn would give clients a second identity for the same entry.
    if (item.type === "tool_call" && isOwnerCommandCallId(item.callId)) turnId = undefined;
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
          ownerCommands?: ReadonlySet<string>;
        } = "accepted",
    suppliedOptions?: {
      messageId?: string;
      providerMessageId?: string;
      turnId?: string;
      intent?: "goal";
      origin?: "agent";
      queuedMessage?: QueueItem;
      /** The owner command records this hand-off delivered as the daemon's own. */
      ownerCommands?: ReadonlySet<string>;
    },
  ): void {
    if (this.isPrivateFactoryAcceptance(agent.id)) return;
    const outcome = typeof outcomeOrOptions === "string" ? outcomeOrOptions : "accepted";
    const options =
      (typeof outcomeOrOptions === "string" ? suppliedOptions : outcomeOrOptions) ?? {};
    const items = projectAgentMessages(
      {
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
      },
      // Only what the hand-off delivered as the daemon's own earns the entry here. The same
      // text accepted from any other route is shown as the message it is.
      (messageId, record) =>
        options.ownerCommands?.has(messageId) === true &&
        this.issuedOwnerCommand(agent.id)(messageId, record),
    );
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
    if (item.type === "user_message") this.markUserMessage(agent);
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

    const text = `${SYSTEM_ERROR_ROW_PREFIX} ${normalized}`;
    const lastItem = await this.getLastItemFromStores(agent.id);
    if (this.agents.get(agent.id) !== agent) return;
    if (lastItem?.type === "assistant_message" && lastItem.text === text) {
      return;
    }

    // Preserve a distinct row identity when timelines are rebuilt or combined across sessions.
    const item: AgentTimelineItem = {
      type: "assistant_message",
      text,
      messageId: `${SYSTEM_ERROR_ROW_ID_PREFIX}${randomUUID()}`,
    };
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

  private normalizeTimelineRecordInput(
    item: AgentTimelineItem,
    options?: {
      timestamp?: string;
      providerMessageId?: string;
      turnId?: string;
    },
  ): {
    item: AgentTimelineItem;
    options?: {
      timestamp?: string;
      providerMessageId?: string;
      turnId?: string;
    };
  } {
    if (item.type === "user_message" && item.queue && item.clientMessageId) {
      const providerMessageId =
        item.messageId !== item.clientMessageId ? item.messageId : options?.providerMessageId;
      if (providerMessageId) options = { ...options, providerMessageId };
      item = { ...item, messageId: item.clientMessageId };
    }
    return {
      item: limitAgentTimelineItemContent(item),
      options,
    };
  }

  private buildReplayTimelineRows(
    timeline: readonly Extract<AgentStreamEvent, { type: "timeline" }>[],
    fallbackTimestamp: string,
    initialTasks?: readonly AgentTaskItem[],
  ): {
    rows: AgentTimelineRow[];
    tasks: AgentTaskItem[];
    events: Array<{
      event: Extract<AgentStreamEvent, { type: "timeline" }>;
      row: AgentTimelineRow;
    }>;
  } {
    let tasks = managedChecklist(initialTasks);
    const rows: AgentTimelineRow[] = [];
    const events: Array<{
      event: Extract<AgentStreamEvent, { type: "timeline" }>;
      row: AgentTimelineRow;
    }> = [];
    for (const event of timeline) {
      const mergedItem = mergeProviderChecklistEvent(event.item, tasks);
      const normalized = this.normalizeTimelineRecordInput(mergedItem, {
        timestamp: event.timestamp ?? fallbackTimestamp,
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
      const row: AgentTimelineRow = {
        seq: rows.length + 1,
        timestamp: normalized.options?.timestamp ?? fallbackTimestamp,
        item: normalized.item,
        ...(normalized.options?.turnId ? { turnId: normalized.options.turnId } : {}),
        ...(normalized.options?.providerMessageId
          ? { providerMessageId: normalized.options.providerMessageId }
          : {}),
      };
      if (normalized.item.type === "todo") {
        tasks = normalized.item.items;
      }
      rows.push(row);
      events.push({ event: { ...event, item: normalized.item }, row });
    }
    return { rows, tasks, events };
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
    const normalized = this.normalizeTimelineRecordInput(item, options);
    const row = this.timelineStore.append(agentId, normalized.item, normalized.options);
    if (normalized.item.type === "todo") {
      const agent = this.agents.get(agentId);
      if (agent) agent.tasks = normalized.item.items;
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

  private emitState(
    agent: ManagedAgent,
    options?: { persist?: boolean; factsOnly?: boolean },
  ): void {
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

    this.stateNotBroadcast.delete(agent.id);
    if (this.agents.has(agent.id)) this.broadcastUpdatedAt.set(agent.id, agent.updatedAt);
    this.dispatch({
      type: "agent_state",
      ...(options?.factsOnly ? { factsOnly: true } : {}),
      agent: { ...agent },
    });
  }

  private syncFeaturesFromSession(agent: ManagedAgent): void {
    const base =
      "session" in agent && agent.session?.features
        ? agent.session.features
        : (agent.features ?? []);
    const enabled = agent.config.featureValues?.[COMPUTER_USE_FEATURE_ID] === true;
    const hasAttachedNodes = (agent.config.attachedNodeIds?.length ?? 0) > 0;
    if (hasAttachedNodes || enabled) {
      agent.features = withComputerUseFeature(base, enabled);
    } else if ("session" in agent && agent.session?.features) {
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
    this.clearAllQuestionEscalationTimers();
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
    if (toolLess || (storedConfig.internal && storedConfig.leanMetadata)) {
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

  /** Whether an agent on this provider can launch without tools: Claude and Codex accounts. */
  supportsToolLessLaunch(provider: AgentProvider): boolean {
    const family = this.resolveProviderFamily(provider);
    return family !== null && TOOL_LESS_PROVIDER_FAMILIES.has(family);
  }

  private assertToolLessProvider(provider: AgentProvider): void {
    if (!this.supportsToolLessLaunch(provider)) {
      throw new ToolAccessError(
        `A thread without tools can only run on a Claude or Codex account. '${provider}' cannot turn off its built-in tools.`,
      );
    }
  }

  /**
   * Effective tool access for an agent, for authorization decisions. Returns "none" only when
   * the agent's live or stored config records `toolAccess: "none"` and its provider resolves
   * to a family that enforces it (Claude or Codex) through the provider registry.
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
    return this.supportsToolLessLaunch(provider) ? "none" : "default";
  }

  private applyDaemonAppendSystemPrompt(config: AgentSessionConfig): AgentSessionConfig {
    const nodeGuidance = config.internal ? undefined : executionNodesGuidance(config);
    // Factory's sealed review and Codex sessions have no tools to run checks with.
    const sealed = config.internal || config.factoryReviewHead || config.factoryCodexBoundary;
    const daemonAppendSystemPrompt = composeSystemPromptParts(
      config.internal ? undefined : AGENT_LAUNCH_GUIDANCE,
      config.internal ? undefined : ownerTimeZoneGuidance(this.ownerTimeZone),
      sealed ? undefined : labRuntimeGuidance(this.installationType),
      nodeGuidance,
      this.appendSystemPrompt,
    );
    const next = { ...withoutStaleDelegationOff(config) };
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
  limits: Map<string, LaunchUsageLimits>,
  provider: string,
  providerType: string,
  hold: UsageLimitHold,
  { now, family }: { now: number; family: ClaudeModelFamily | null },
): void {
  if (hold.releasedAt) return;
  const end =
    hold.resetsAt ??
    new Date(Date.parse(hold.stoppedAt) + USAGE_LIMIT_UNKNOWN_RESET_MS).toISOString();
  if (!(Date.parse(end) > now)) return;
  const current = limits.get(provider);
  if (family) {
    // One model family's limit leaves the account's other models free.
    const until = current?.claudeFamilies?.[family];
    if (!until || end > until)
      limits.set(provider, {
        ...current,
        claudeFamilies: { ...current?.claudeFamilies, [family]: end },
      });
    return;
  }
  const scope = isGoogleThirdPartyWindow(providerType, hold.window) ? "thirdParty" : "account";
  const until = current?.[scope];
  if (!until || end > until) limits.set(provider, { ...current, [scope]: end });
}

function collectQuestionMediaIds(
  question: import("@getpaseo/protocol/agent-questions").AgentQuestion | undefined,
): string[] {
  if (!question) return [];
  const ids: string[] = [];
  if (question.input && (question.input.kind === "choice" || question.input.kind === "multi")) {
    for (const option of question.input.options) {
      for (const item of option.media ?? []) {
        if (item.id) ids.push(item.id);
      }
    }
  }
  for (const item of question.answerMedia ?? []) {
    if (item.id) ids.push(item.id);
  }
  return ids;
}

async function tryCaptureWorkspaceRootIdentity(
  cwd: string,
): Promise<WorkspaceRootIdentity | undefined> {
  try {
    return await captureWorkspaceRootIdentity(cwd);
  } catch {
    return undefined;
  }
}

export function applyRepinnedFingerprintsToConfig(
  config: Pick<AgentSessionConfig, "attachedNodeIds" | "attachedNodeFingerprints">,
  repinnedNodeIds: readonly string[],
  parentFingerprints: Record<string, string>,
): string[] {
  const attached = config.attachedNodeIds ?? [];
  if (attached.length === 0) return [];
  const attachedSet = new Set(attached);
  const updated: string[] = [];
  for (const nodeId of repinnedNodeIds) {
    if (!attachedSet.has(nodeId)) continue;
    const nextFp = parentFingerprints[nodeId];
    if (!nextFp) continue;
    const prevFp = config.attachedNodeFingerprints?.[nodeId];
    if (prevFp === nextFp) continue;
    config.attachedNodeFingerprints = { ...config.attachedNodeFingerprints, [nodeId]: nextFp };
    updated.push(nodeId);
  }
  return updated;
}

interface ProfileUpdateThreadInput {
  agentId: string;
  dryRun: boolean;
  applyInstructions: boolean;
  applySkills: boolean;
  applyHelperCaps: boolean;
  applyQuotaReserve: boolean;
  applyEffortAndPermissions: boolean;
  settings: AdmittedProfileConfig;
  installation?: InstallationSkillScope;
  home?: string;
  serverId?: string;
  /** The profile a batch was asked for; a thread now on another profile is skipped (row U29). */
  requestedProfileId?: string;
}

function profileChangedSinceRequest(input: ProfileUpdateThreadInput, savedId: string): boolean {
  if (!input.requestedProfileId) return false;
  return resolveSavedProfileForUpdate(input.requestedProfileId, input.settings)?.id !== savedId;
}

function profileChangedItem(agentId: string, profileId?: string): AgentProfileThreadUpdateItem {
  return {
    ...skippedProfileUpdateItem(agentId, profileId),
    error: "This thread moved to another profile while the update waited.",
  };
}

type LiveSettingStep = "thinking" | "features" | "mode";

/** The live thread's mode, effort and features, to put back if an update is refused midway. */
function liveEffortAndPermissions(live: ActiveManagedAgent) {
  return {
    modeId: live.currentModeId ?? live.config.modeId ?? null,
    thinkingOptionId: live.config.thinkingOptionId ?? null,
    featureValues: structuredClone(live.config.featureValues ?? {}),
  };
}

/** The value a feature the profile no longer sets goes back to; undefined keeps its value. */
function clearedFeatureValue(feature: AgentFeature | undefined): boolean | string | undefined {
  if (!feature) return undefined;
  if (feature.type === "toggle") return false;
  return feature.options.some((option) => option.id === "default") ? "default" : undefined;
}

/**
 * Whose access a profile update is judged against: the thread's creator, also after it was
 * detached from it (detaching ends supervision, not the ceiling). A thread the owner made
 * independent has none.
 */
function ceilingCreator(thread: {
  createdByAgentId?: string | null;
  config?: { nodePolicy?: { independent?: boolean } } | null;
}): string | null {
  if (thread.config?.nodePolicy?.independent) return null;
  return thread.createdByAgentId ?? null;
}

/** Supervisors and workers keep their frozen profile binding and policy after an owner edit. */
function detachOrdinaryProfileAfterEdit(
  agent: ManagedAgent,
  options: AgentConfigEditOptions | undefined,
): void {
  if (
    !options?.ownerManualEdit ||
    agent.createdByAgentId ||
    getParentAgentIdFromLabels(agent.labels)
  )
    return;
  const launch = agent.config.profileLaunch;
  if (
    launch?.worker ||
    launch?.workers?.length ||
    launchDelegationOff(launch) ||
    launch?.profile.workerProfileId?.trim() ||
    launch?.profile.workerProfileIds?.length
  )
    return;
  delete agent.config.profileLaunch;
  delete agent.config.profileId;
}

/** A stored thread as the access ceiling reads it: its provider and last mode sit on the record. */
function storedRecordForCeiling(
  record: StoredAgentRecord,
  config: AgentSessionConfig,
): CeilingAgentRecord {
  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    currentModeId: record.lastModeId ?? config.modeId ?? null,
    runtimeInfo: undefined,
    config,
    features: undefined,
  } as CeilingAgentRecord;
}

function failedProfileUpdateItem(agentId: string, error: unknown): AgentProfileThreadUpdateItem {
  return {
    ...skippedProfileUpdateItem(agentId),
    outcome: "error",
    error: error instanceof Error ? error.message : "The update could not be applied.",
  };
}

function skippedProfileUpdateItem(agentId: string, profileId = ""): AgentProfileThreadUpdateItem {
  return {
    agentId,
    profileId,
    outcome: "skipped",
    instructionsChanged: false,
    skillsChanged: false,
    skillChanges: [],
    helperCapsChanged: false,
    quotaReserveChanged: false,
    effortAndPermissionsChanged: false,
    nodeAccessRequiresRecreate: false,
  };
}

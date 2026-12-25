import type { ProviderDetection } from "@getpaseo/protocol/agent-types";
import type { ClaudeModelFamily } from "@getpaseo/protocol/usage-limit";
import type { CompactionInspection } from "@getpaseo/protocol/messages";
import type { SkillSnapshot } from "@getpaseo/protocol/skill-library";
import type { AgentContextBreakdown } from "@getpaseo/protocol/agent-context";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ProviderLoginSession } from "../../services/provider-login/session.js";
import type {
  AgentFeature,
  AgentFeatureSelect,
  AgentFeatureToggle,
  AgentProviderNotice,
  AgentTaskItem,
  AgentToolAccessSetting,
  JsonValue,
  ProfileSwitchTimelineItem,
  ProviderOptions,
  ToolPolicy,
} from "@getpaseo/protocol/agent-types";
import type {
  AgentAttachment,
  AgentProfileLaunch,
  ProviderCliUpdate,
} from "@getpaseo/protocol/messages";
import type {
  QuotaReserveConfig,
  QuotaReserveLaunchPolicy,
} from "@getpaseo/protocol/quota-reserve";
import type {
  ProviderResetAttempt,
  ProviderResetCredit,
  ProviderResetOutcome,
  ProviderResetSnapshot,
} from "@getpaseo/protocol/provider-reset";
import type { ProviderAccountMetadata } from "@getpaseo/protocol/provider-login";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type { AgentBackgroundWorkItem } from "@getpaseo/protocol/agent-background-work";
import type { PaseoToolCatalog } from "./tools/types.js";

export type {
  AgentBackgroundWorkItem,
  AgentFeature,
  AgentFeatureSelect,
  AgentFeatureToggle,
  AgentProviderNotice,
  AgentTaskItem,
};

export type AgentProvider = string;

export interface AgentMetadata {
  [key: string]: unknown;
}

/**
 * Stdio-based MCP server (spawns a subprocess).
 */
export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * HTTP-based MCP server.
 */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * SSE-based MCP server (Server-Sent Events over HTTP).
 */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * Canonical MCP server configuration.
 * Discriminated union by `type` field.
 * Each provider normalizes this to their expected format.
 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

export interface AgentMode {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  colorTier?: string;
  isUnattended?: boolean;
}

export type ProviderStatus = "ready" | "loading" | "error" | "unavailable";

export interface AgentModelDefinition {
  provider: AgentProvider;
  id: string;
  aliases?: string[];
  isSelectable?: boolean;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
  contextWindowMaxTokens?: number;
  localEndpoint?: {
    status: "reachable" | "unreachable";
    checkedAt: string;
  };
  thinkingOptions?: AgentSelectOption[];
  defaultThinkingOptionId?: string;
}

export interface AgentSelectOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
}

export function normalizeAgentModelDefinition(model: AgentModelDefinition): AgentModelDefinition {
  const defaultThinkingOptionId =
    model.defaultThinkingOptionId ?? model.thinkingOptions?.find((option) => option.isDefault)?.id;
  if (!defaultThinkingOptionId || defaultThinkingOptionId === model.defaultThinkingOptionId) {
    return model;
  }
  return { ...model, defaultThinkingOptionId };
}

export function filterSelectableAgentModels(
  models: AgentModelDefinition[] | undefined,
): AgentModelDefinition[] {
  return models?.filter((model) => model.isSelectable !== false) ?? [];
}

// Provider API ids can carry a release date that the catalog's ids and aliases leave out.
const RELEASE_DATE = /-\d{8}$/;

export function withoutReleaseDate(name: string): string {
  return name.replace(RELEASE_DATE, "");
}

/** The listed model a name stands for: its id, else an alias. */
export function findAgentModel<T extends Pick<AgentModelDefinition, "id" | "aliases">>(
  models: readonly T[],
  name: string,
): T | undefined {
  return (
    models.find((model) => model.id === name) ??
    models.find((model) => model.aliases?.includes(name))
  );
}

export interface ProviderSnapshotEntry {
  cliUpdate?: ProviderCliUpdate;
  provider: AgentProvider;
  status: ProviderStatus;
  enabled: boolean;
  source?: "builtin" | "custom";
  error?: string;
  hostCredentialUnavailable?: boolean;
  /** Coordinator-observed expiry in epoch milliseconds. Missing expiry gives no current evidence. */
  hostGrantExpiresAt?: number;
  models?: AgentModelDefinition[];
  modes?: AgentMode[];
  fetchedAt?: string;
  label?: string;
  description?: string;
  iconSvg?: string;
  defaultModeId?: string | null;
  /** Why a provider's own sign-in cannot be used; see the protocol's ProviderSnapshotEntry. */
  detected?: ProviderDetection;
  /** A stable code for `error`, such as gateway_key_rejected. */
  errorCode?: string;
  accounts?: ProviderAccountMetadata;
}

export interface AgentCreateConfigParent {
  provider: AgentProvider;
  modeId: string | null;
  isUnattended: boolean;
}

export interface ResolveAgentCreateConfigInput {
  provider: AgentProvider;
  requestedMode: string | undefined;
  featureValues: Record<string, unknown> | undefined;
  parent: AgentCreateConfigParent | null;
  unattended: boolean;
  availableModes: AgentMode[] | undefined;
}

export interface ResolveAgentCreateConfigResult {
  modeId: string | undefined;
  featureValues: Record<string, unknown> | undefined;
}

export interface AgentCreateConfigUnattendedInput {
  modeId: string | null;
  config: AgentSessionConfig;
  features?: AgentFeature[];
  availableModes: AgentMode[];
}

export interface AgentCapabilityFlags {
  [capability: string]: boolean | undefined;
  supportsStreaming: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
  supportsNativePaseoTools?: boolean;
  supportsReasoningStream: boolean;
  supportsToolInvocations: boolean;
  supportsRewindConversation?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
}

export interface AgentPersistenceHandle {
  provider: AgentProvider;
  sessionId: string;
  /** Provider specific handle (Codex thread id, Claude resume token, etc). */
  nativeHandle?: string;
  metadata?: AgentMetadata;
}

/** Where one account keeps a native session, for another account of its family to carry. */
export interface NativeSessionLocation {
  handle: AgentPersistenceHandle;
  /** The account's own home for native sessions. Provider-defined; never a credential. */
  home: string;
  /**
   * Names the service the account talks to, in a form the provider defines. Another service
   * may refuse history this one produced, so a target on a different one declines the carry.
   */
  backend: string;
  /**
   * True when the account's own settings file could not be read with certainty, so `backend`
   * counts the launch environment alone. Only a target in the same home, whose file cannot
   * differ, then takes the session.
   */
  backendUnsure?: boolean;
}

export type AgentPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | AgentAttachment;

export type AgentPromptInput = string | AgentPromptContentBlock[];

/** A provider-reported usage limit: when the rejected window resets, if known. */
export interface UsageLimitReport {
  resetsAt?: string;
  window?: string;
  /** The Claude model family the limit named, such as Fable, when it named one. */
  claudeModelFamily?: ClaudeModelFamily;
  /** True when the turn failed before running tools or producing substantive work. */
  unproductive?: boolean;
}

export interface AgentRunOptions {
  /** Trusted runtime-only authority, checked immediately before native dispatch. Never wire input. */
  automaticRecoveryPermit?: QuotaAdmissionPermit;
  /**
   * Trusted runtime-only: this hand-off is the daemon's own delivery of these finished owner
   * commands. Checked and removed immediately before native dispatch. Never wire input.
   */
  ownerCommandDelivery?: import("./agent-messages/envelope.js").OwnerCommandDelivery;
  /**
   * Trusted runtime-only: once it aborts, a turn that is not reserved yet never starts. Checked at
   * the reservation, also when a stale session is reopened, and never given to the provider.
   */
  startSignal?: AbortSignal;
  origin?: "agent";
  queuedMessage?: import("@getpaseo/protocol/message-queue").QueueItem;
  intent?: "goal";
  outputSchema?: unknown;
  resumeFrom?: AgentPersistenceHandle;
  maxThinkingTokens?: number;
  clientMessageId?: string;
  /** Trusted runtime-only: the owner's own "send now" overrides the account order's hold. */
  accountOrderOverride?: boolean;
  /**
   * Trusted runtime-only: the owner's own words start this turn (a message they sent, queued or
   * answered with), so a connection's floor, which keeps usage back from automatic work, does
   * not hold it. Never wire input.
   */
  ownerTurn?: boolean;
}

export interface AgentSteerOptions extends AgentRunOptions {
  /** Deny permissions that block this steer. An accepted steer must honor this contract. */
  clearPendingPermissions?: boolean;
}

// providerMessageId names the steered message in the provider's own history, when the provider
// mints one. Rewinding to the message needs it.
export type SteerResult =
  | { status: "accepted"; providerMessageId?: string }
  | { status: "unavailable" }
  | { status: "busy"; message: string };

export interface SteerActiveTurnOptions extends AgentSteerOptions {
  expectedTurnId: string;
  /**
   * Ask for a `steer_settled` event for this message. Set only for a session that declares
   * `reportsSteerSettlement`, and only together with `clientMessageId`, which names the message.
   */
  reportSettlement?: boolean;
}

export interface AgentUsage {
  sessionTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  /**
   * Estimated session cost from token counts and list prices, for providers that report no
   * cost. Clients show it as an estimate when totalCostUsd is absent.
   */
  estimatedCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

export const TOOL_CALL_ICON_NAMES = [
  "wrench",
  "square_terminal",
  "eye",
  "pencil",
  "search",
  "bot",
  "sparkles",
  "brain",
  "mic_vocal",
] as const;

export type ToolCallIconName = (typeof TOOL_CALL_ICON_NAMES)[number];

export type ToolCallDetail =
  | {
      type: "shell";
      command: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | {
      type: "read";
      filePath: string;
      content?: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: "edit";
      filePath: string;
      oldString?: string;
      newString?: string;
      unifiedDiff?: string;
    }
  | {
      type: "write";
      filePath: string;
      content?: string;
    }
  | {
      type: "search";
      query: string;
      toolName?: "search" | "grep" | "glob" | "web_search";
      content?: string;
      filePaths?: string[];
      webResults?: Array<{
        title: string;
        url: string;
      }>;
      annotations?: string[];
      numFiles?: number;
      numMatches?: number;
      durationMs?: number;
      durationSeconds?: number;
      truncated?: boolean;
      mode?: "content" | "files_with_matches" | "count";
    }
  | {
      type: "fetch";
      url: string;
      prompt?: string;
      result?: string;
      code?: number;
      codeText?: string;
      bytes?: number;
      durationMs?: number;
    }
  | {
      type: "worktree_setup";
      worktreePath: string;
      branchName: string;
      log: string;
      commands: Array<{
        index: number;
        command: string;
        cwd: string;
        log: string;
        status: "running" | "completed" | "failed";
        exitCode: number | null;
        durationMs?: number;
      }>;
      truncated?: boolean;
    }
  | {
      type: "sub_agent";
      subAgentType?: string;
      description?: string;
      childSessionId?: string;
      // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30. Apps before v0.14.1
      // require `log`; every producer sends it empty and carries the same tag. Optional here because
      // protocol timeline items, where `log` is optional, flow into this type.
      log?: string;
      actions?: Array<{
        index: number;
        toolName: string;
        summary?: string;
      }>;
    }
  | {
      type: "plain_text";
      label?: string;
      text?: string;
      icon?: ToolCallIconName;
    }
  | {
      type: "plan";
      text: string;
    }
  | {
      type: "unknown";
      input: unknown;
      output: unknown;
    };

interface ToolCallBase {
  [key: string]: unknown;
  type: "tool_call";
  callId: string;
  name: string;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
  /** Set when the row is a delivered agent message rather than a provider tool call. */
  agentMessage?: AgentMessage;
}

type ToolCallRunningTimelineItem = ToolCallBase & {
  status: "running";
  error: null;
};

type ToolCallCompletedTimelineItem = ToolCallBase & {
  status: "completed";
  error: null;
};

type ToolCallFailedTimelineItem = ToolCallBase & {
  status: "failed";
  error: unknown;
};

type ToolCallCanceledTimelineItem = ToolCallBase & {
  status: "canceled";
  error: null;
};

export type ToolCallTimelineItem =
  | ToolCallRunningTimelineItem
  | ToolCallCompletedTimelineItem
  | ToolCallFailedTimelineItem
  | ToolCallCanceledTimelineItem;

export interface CompactionTimelineItem {
  [key: string]: unknown;
  type: "compaction";
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
  compactionId?: string;
  inspection?: CompactionInspection;
}

export interface PluginTimelineItem {
  type: "plugin";
  id: string;
  pluginId: string;
  kind: string;
  version: number;
  data: JsonValue;
}

export type AgentTimelineItem =
  | {
      type: "user_message";
      text: string;
      messageId?: string;
      clientMessageId?: string;
      intent?: "goal";
      /** Set only by trusted agent dispatch, never inferred from prompt text. */
      origin?: "agent";
      queue?: import("@getpaseo/protocol/message-queue").QueuePresentation;
    }
  | {
      type: "assistant_message";
      text: string;
      messageId?: string;
      /** The model the provider reported for this reply; absent when it reported none. */
      model?: string;
    }
  | { type: "reasoning"; text: string }
  | ToolCallTimelineItem
  | { type: "todo"; items: AgentTaskItem[] }
  | { type: "error"; message: string }
  | {
      type: "notification";
      id?: string;
      level: "info" | "warning" | "error";
      message: string;
      /** Optional longer text the client shows on request, such as a full command. */
      details?: string;
    }
  | CompactionTimelineItem
  | ProfileSwitchTimelineItem
  | PluginTimelineItem;

export type AgentStreamEvent =
  | {
      type: "goal_changed";
      provider: AgentProvider;
      state: import("@getpaseo/protocol/agent-goals").AgentGoalState;
    }
  /**
   * The provider's complete current list of background work, sent whenever it changes. It
   * replaces the previous list; a missed event cannot leave a stale row behind.
   */
  | {
      type: "background_work";
      provider: AgentProvider;
      items: AgentBackgroundWorkItem[];
      /** The worker sampled the attached host instead of receiving a provider report. */
      fromHostSnapshot?: true;
    }
  | { type: "thread_started"; sessionId: string; provider: AgentProvider }
  | { type: "turn_started"; provider: AgentProvider; turnId?: string }
  | { type: "turn_completed"; provider: AgentProvider; usage?: AgentUsage; turnId?: string }
  | { type: "usage_updated"; provider: AgentProvider; usage: AgentUsage; turnId?: string }
  | {
      type: "mode_changed";
      provider: AgentProvider;
      currentModeId: string | null;
      availableModes: AgentMode[];
    }
  | { type: "model_changed"; provider: AgentProvider; runtimeInfo: AgentRuntimeInfo }
  | {
      type: "thinking_option_changed";
      provider: AgentProvider;
      thinkingOptionId: string | null;
    }
  | {
      type: "turn_failed";
      provider: AgentProvider;
      error: string;
      code?: string;
      diagnostic?: string;
      turnId?: string;
      /** Set with code `quota_exhausted` when the provider reported which usage window stopped the turn. */
      usageLimit?: UsageLimitReport;
    }
  | { type: "turn_canceled"; provider: AgentProvider; reason: string; turnId?: string }
  /**
   * What became of an accepted steer whose caller asked with `reportSettlement`. `started`: the
   * provider took the message into a turn, though that request can still fail; it is sent before
   * the `turn_completed` of the turn that read it. `withdrawn`: the message was taken back or
   * cancelled unread, and the model will never see it. A message still unread when its turn ends
   * is neither: it stays with the provider and settles later, normally as `started` when it opens
   * the next turn. Closing a session withdraws what it can; one that dies sends nothing. Internal
   * to the Host; never sent to clients.
   */
  | {
      type: "steer_settled";
      provider: AgentProvider;
      clientMessageId: string;
      outcome: "started" | "withdrawn";
    }
  | {
      type: "timeline";
      item: AgentTimelineItem;
      provider: AgentProvider;
      turnId?: string;
      timestamp?: string;
    }
  | {
      type: "permission_requested";
      provider: AgentProvider;
      request: AgentPermissionRequest;
      turnId?: string;
    }
  | {
      type: "permission_resolved";
      provider: AgentProvider;
      requestId: string;
      resolution: AgentPermissionResponse;
      turnId?: string;
    }
  | {
      type: "attention_required";
      provider: AgentProvider;
      reason: "finished" | "error" | "permission";
      timestamp: string;
    }
  | {
      type: "provider_subagent";
      provider: AgentProvider;
      event: import("./provider-subagents/store.js").ProviderSubagentInputEvent;
    };

export function getAgentStreamEventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event ? event.turnId : undefined;
}

export type AgentPermissionRequestKind = "tool" | "plan" | "question" | "mode" | "other";

export type AgentPermissionUpdate = AgentMetadata;

export interface AgentPermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface AgentPermissionRequest {
  id: string;
  provider: AgentProvider;
  name: string;
  kind: AgentPermissionRequestKind;
  title?: string;
  description?: string;
  input?: AgentMetadata;
  detail?: ToolCallDetail;
  suggestions?: AgentPermissionUpdate[];
  actions?: AgentPermissionAction[];
  metadata?: AgentMetadata;
}

export type AgentPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: AgentMetadata;
      updatedPermissions?: AgentPermissionUpdate[];
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface AgentRunResult {
  sessionId: string;
  finalText: string;
  usage?: AgentUsage;
  timeline: AgentTimelineItem[];
  canceled?: boolean;
}

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  extra?: AgentMetadata;
}

export type AgentSlashCommandKind = "command" | "skill";

/**
 * Represents a slash command available in an agent session.
 * Commands are executed by sending them as prompts with / prefix.
 */
export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: AgentSlashCommandKind;
}

export interface DraftSkillCatalog {
  skills: string[];
  builtinSkills: string[];
}

export interface ListImportableSessionsOptions {
  providerOptions?: ProviderOptions;
  limit?: number;
  /** Optional case-insensitive descriptor search text. */
  query?: string;
  /**
   * Maximum number of cheap persisted-session candidates to inspect before
   * applying the result limit. Providers must cap this at 500.
   */
  scanLimit?: number;
  /**
   * Optional cwd hint. Providers that can cheaply pre-filter importable
   * sessions by working directory should do so before doing expensive work.
   */
  cwd?: string;
}

export interface ImportableProviderSession {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  lastActivityAt: Date;
}

/** Where a thread brought in from a folder came from, kept for good (move day needs it). */
export interface ImportOrigin {
  /** The named folder's own name, such as "personal-mac". */
  source: string;
  /** SHA-256 of the source transcript as it was read, before anything was left out. */
  sha256: string;
  /** The import run that brought it in. */
  runId: string;
}

export interface ImportHold {
  /** When the thread was brought in. */
  since: string;
  origin?: ImportOrigin;
  /** The asking mode it keeps while held, such as Claude's "default" (Always Ask). */
  modeId: string;
  /** Senders whose messages were refused while held: who and how many, never the text. */
  refused?: ImportHoldRefusal[];
  /** Refusals from senders beyond the listed ones. */
  refusedOthers?: number;
}

/** One sender whose messages a held thread refused, counted by its id. */
export interface ImportHoldRefusal {
  kind: "thread" | "schedule" | "worker";
  /** The sending thread's or schedule's id; the count is kept per id. */
  id: string;
  /** Its title or name as of the latest refusal. */
  from: string;
  count: number;
}

/** The owner's mark on one thread: Bypass mode there runs deletes without asking. */
export interface DeleteCheckOff {
  /** The thread it was given to; it has no effect in any other. */
  threadId: string;
  at: string;
  /** Over since a change made while the thread was not loaded, and not yet said in it. */
  ended?: boolean;
}

/** What stays on the thread for good once the owner lifts its hold. */
export interface ImportHoldLifted {
  /** When the thread was brought in, which its marker shows. */
  since: string;
  /** When the owner lifted the hold. */
  at: string;
  origin?: ImportOrigin;
}

export interface ImportProviderSessionInput {
  providerHandleId: string;
  cwd: string;
}

/**
 * A conversation's last model and reasoning level, read from its own session file. Absent fields
 * are unknown: the file recorded none, or could not be read.
 */
export interface ConversationSettingsReading {
  /** The ids the last reply recorded for its model, the most specific first. */
  modelIds?: string[];
  thinkingOptionId?: string;
}

/** The recorded settings an import applies: only what the provider's catalog advertises. */
export interface ConversationSettings {
  model?: string;
  defaultModelId?: string;
  thinkingOptionId?: string;
}

export interface ImportProviderSessionContext {
  config: AgentSessionConfig;
  storedConfig: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
  /** Checks a conversation's recorded settings against the provider's catalog. */
  resolveConversationSettings?(
    reading: ConversationSettingsReading | null,
  ): ConversationSettings | Promise<ConversationSettings>;
}

export interface ImportedTimelineEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

export interface ImportedProviderSession {
  session: AgentSession;
  config: AgentSessionConfig;
  persistence: AgentPersistenceHandle;
  timeline: ImportedTimelineEntry[];
  providerSubagentEvents?: Extract<AgentStreamEvent, { type: "provider_subagent" }>[];
  /** The conversation's own settings the import applied, when the provider reads them. */
  conversationSettings?: ConversationSettings;
}

export interface AgentSessionConfig {
  provider: AgentProvider;
  /** Trusted controller registration only. Ordinary launch/resume must refuse. */
  controllerExecutionId?: string;
  profileId?: string;
  quotaReservePolicy?: QuotaReserveLaunchPolicy;
  profileLaunch?: AgentProfileLaunch;
  skillSnapshot?: SkillSnapshot;
  quotaPausedAt?: string;
  /** Set while the thread waits for a provider usage limit to reset; see UsageLimitResumeService. */
  usageLimitHold?: import("@getpaseo/protocol/usage-limit").UsageLimitHold;
  quotaResetAt?: string;
  quotaReserve?: QuotaReserveConfig;
  cwd: string;
  /**
   * Provider-agnostic system/developer instruction string.
   * Mapped by each provider to its native instruction field.
   */
  systemPrompt?: string;
  /**
   * Daemon-level instructions appended at runtime. This is deliberately not
   * persisted into agent config so daemon setting changes apply cleanly.
   */
  daemonAppendSystemPrompt?: string;
  modeId?: string;
  model?: string;
  /**
   * The model this thread was given because its imported conversation recorded none. Clients mark
   * the model as a default while the thread still runs it.
   */
  defaultModelId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  title?: string | null;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * "none" makes a Claude-family agent unable to call any tool: the daemon injects no Vorteo
   * tools or MCP servers and the provider disables its built-in tools. Owner-only, set at
   * creation, and preserved by every later launch and reconfiguration.
   */
  toolAccess?: AgentToolAccessSetting;
  /** Optional reduced launch for internal metadata. Never overrides toolAccess. */
  leanMetadata?: boolean;
  /** Daemon-only admission policy for a Factory checkout Reviewer. */
  factoryReviewHead?: string;
  /** Internal macOS Factory policy. No wire input may set it. */
  factoryCodexBoundary?: "checkout-write" | "no-tool-effects";
  /** Only the direct owner app can grant independence or share Nodes with workers. */
  nodePolicy?: { independent: boolean; shareWithWorkers: boolean };
  /** This worker's Nodes were selected explicitly or by its profile at launch. */
  nodeSelectionAtCreate?: true;
  /** Attached Execution Node IDs authorized for this thread. */
  attachedNodeIds?: string[];
  /** Pinned TLS certificate SHA-256 fingerprints captured when each node was attached. */
  attachedNodeFingerprints?: Record<string, string>;
  /** Optional primary remote Execution Node ID for remote-first workspace framing. */
  primaryNodeId?: string;
  /** Advisory preference: prefer remote nodes for workloads (Host tools remain available). */
  hostExcluded?: boolean;
  /**
   * Set on a thread brought in from a folder outside Vorteo's accounts: it stays
   * in `modeId` and takes permission answers only from the owner until he lifts the hold.
   */
  importHold?: ImportHold;
  /** Recorded before the hold is cleared, and kept: files are never rewound in such a thread. */
  importHoldLifted?: ImportHoldLifted;
  /** The owner turned the delete check off for this thread; see delete-check.ts. */
  deleteCheckOff?: DeleteCheckOff;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   * They are used for ephemeral system tasks like commit/PR generation.
   */
  internal?: boolean;
}

export interface AgentLaunchContext {
  /** Trusted launch-only requirement. Never persisted or sent to a provider. */
  requirePrivateAcceptance?: true;
  /** Launch-only plugin MCP servers and their owners; never persisted. */
  mcpServers?: Record<string, McpServerConfig>;
  mcpServerOwners?: Record<string, string>;
  agentId?: string;
  env?: Record<string, string>;
  /**
   * Runtime-only internal Paseo tools. This must never be persisted into
   * AgentSessionConfig; providers may adapt it to their native tool surface.
   */
  paseoTools?: PaseoToolCatalog;
}

export interface AgentCreateSessionOptions {
  /**
   * Whether the provider should leave a durable native session behind.
   * Defaults to true. Providers that cannot honor false should no-op.
   */
  persistSession?: boolean;
  /**
   * Model ids added by provider configuration (`models` / `additionalModels`).
   * Providers that validate against runtime-advertised models must accept these.
   */
  configuredModelIds?: readonly string[];
}

/** What a resumed session is for: driving the agent, or reading what it already did. */
export type AgentResumePurpose = "interactive" | "history";

/** Runtime-only intent for a persisted-session resume. Never persist this option. */
export interface AgentResumeSessionOptions {
  /** Defaults to interactive. History loading may be read-only for archived native sessions. */
  purpose?: AgentResumePurpose;
  /** See AgentCreateSessionOptions.configuredModelIds. */
  configuredModelIds?: readonly string[];
}

/**
 * Returned by respondToPermission when the permission resolution requires
 * a follow-up turn (e.g. Codex plan approval → implementation).
 */
export interface AgentPermissionResult {
  followUpPrompt?: AgentPromptInput;
}

export interface QuotaAdmissionRequest {
  observation: import("@getpaseo/protocol/quota-governor").QuotaObservation;
  operation: "start" | "steer" | "compact";
  threadId: string | null;
  nativeTurnId: string | null;
}

export interface QuotaAdmissionPermit {
  /** Synchronously reject expired or revoked execution/policy/authentication authority. */
  assertValidForDispatch(): void;
}

/**
 * Runtime-only coordinator boundary. A denial must throw, without awaiting
 * interruption of the admitting session: its pending start is waiting on this hook.
 */
export type QuotaAdmissionGuard = (request: QuotaAdmissionRequest) => Promise<QuotaAdmissionPermit>;

/** Trusted runtime input, never accepted from a worker tool or persisted as a callback. */
export interface QuotaGovernedSessionInput {
  /** Host-local retained placement, supplied only by the trusted controller. */
  placement?: {
    hostId: string;
    projectId: string;
    projectRoot: string;
    projectKey: string;
    workspaceId: string;
  };
  /** Trusted controller callbacks, never accepted from public agent config. */
  inspection?: {
    executionId: string;
    title: string;
    stop(): Promise<void>;
    assertSettled(): Promise<void>;
  };
  config: AgentSessionConfig;
  account: import("@getpaseo/protocol/quota-governor").QuotaAccount;
  guard: QuotaAdmissionGuard;
  /** Coordinator-selected native profile. The coordinator must verify its filesystem and tool policy. */
  permissionProfile?: string;
  /** Trusted host callback only. Tokens travel over provider stdin, never worker configuration. */
  externalChatgptAuth?: {
    assertCurrent(): void;
    readTokens(reason: "initial" | "unauthorized"): Promise<{
      accessToken: string;
      chatgptAccountId: string;
      chatgptPlanType?: string | null;
    }>;
  };
  /** Trusted launcher owns its environment and settlement of every descendant. */
  processCustody?: {
    spawn(command: string, args: string[]): Promise<ChildProcessWithoutNullStreams>;
    settle(child: ChildProcessWithoutNullStreams): Promise<void>;
  };
  launchContext?: AgentLaunchContext;
  resumeHandle?: AgentPersistenceHandle;
}

export interface CapturedQuotaExecutionClient {
  openSession(input: QuotaGovernedSessionInput): Promise<AgentSession>;
  /** Call inside the execution authority guard, including immediately before dispatch. */
  assertCurrent(): void;
}

/** Retains trusted cleanup custody when native construction cannot prove disposal. */
export class QuotaConstructionCleanupError extends Error {
  constructor(readonly retryCleanup: () => Promise<void>) {
    super("Quota session construction cleanup is unresolved; account construction is fenced.");
    this.name = "QuotaConstructionCleanupError";
  }
}

export interface AgentGoals {
  readonly state: import("@getpaseo/protocol/agent-goals").AgentGoalState;
  read(): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState>;
  set(
    input: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput,
  ): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState>;
  clear(): Promise<import("@getpaseo/protocol/agent-goals").AgentGoalState>;
}

export interface AgentUsageSession {
  provider: string;
  model?: string;
  env: Record<string, string>;
  sessionKey: string;
}

export interface AgentSession {
  /** Opt in only when startTurn checks automaticRecoveryPermit and cannot implicitly resume native work. */
  readonly supportsAutomaticRecoveryDispatch?: boolean;
  /**
   * Set when a steer can reach the provider yet report unavailable or fail, so its
   * acknowledgement cannot prove delivery. Owner answers then wait for the turn to end.
   */
  readonly ambiguousSteerAcknowledgement?: boolean;
  /**
   * Set when the session can say what became of an accepted steer: see `steer_settled`. Without
   * it an accepted steer proves only that the provider's adapter took the message, not that the
   * model read it.
   */
  readonly reportsSteerSettlement?: boolean;
  usageSession?(): AgentUsageSession | null;
  readonly provider: AgentProvider;
  readonly id: string | null;
  readonly capabilities: AgentCapabilityFlags;
  readonly features?: AgentFeature[];
  readonly goals?: AgentGoals;
  /** Provider-reported breakdown of the context window; omitted when the provider has none. */
  getContextBreakdown?(): Promise<AgentContextBreakdown | null>;
  /** New provider-owned rows to commit on registration. streamHistory must also
   * replay them at their original timestamps; restored sessions omit old rows. */
  readonly initialTimeline?: ImportedTimelineEntry[];
  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }>;
  steerActiveTurn?(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult>;
  subscribe(callback: (event: AgentStreamEvent) => void): () => void;
  streamHistory(): AsyncGenerator<AgentStreamEvent>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo>;
  getAvailableModes(): Promise<AgentMode[]>;
  getCurrentMode(): Promise<string | null>;
  setMode(modeId: string): Promise<void | AgentProviderNotice>;
  getPendingPermissions(): AgentPermissionRequest[];
  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void>;
  /** Null until a new provider process could resume this session; see docs/providers.md. */
  describePersistence(): AgentPersistenceHandle | null;
  /** Read quota through this execution's own authenticated provider connection. */
  readQuotaObservation?(): Promise<import("@getpaseo/protocol/quota-governor").QuotaObservation>;
  /** Trusted coordinator hook; sticky for this session and absent from worker RPC inputs. */
  setQuotaAdmissionGuard?(guard: QuotaAdmissionGuard): void;
  /**
   * Resolve once every foreground turn that predates this call can no longer run or become active.
   * Calling while already idle is a successful no-op. Reject only when foreground ownership is
   * still uncertain.
   */
  interrupt(): Promise<void>;
  /** True only when releasing this runtime loses no background work or pending replies.
   * An optional additional veto: missing methods use daemon baseline eligibility;
   * implemented checks that reject or return false keep the runtime resident. */
  canStopRuntime?(): Promise<boolean>;
  /** Current runtime-owned background commands and monitors, when the provider tracks them. */
  getBackgroundWork?(): AgentBackgroundWorkItem[];
  /**
   * Runtime-only, optional: true while a just-started provider process may still be doing startup
   * work, such as refreshing its sign-in, that stopping it would lose. Idle release and session
   * host shutdown wait for it, within their bounds. Missing means never settling.
   */
  isProviderSettling?(): boolean;
  /** Release live runtime resources without archiving or deleting the durable native session. */
  close(): Promise<void>;
  /** Hosted-only automatic release; rejects unless the host atomically admits an idle close. */
  closeIfIdle?(): Promise<void>;
  /**
   * Runtime-only: true while the provider runs outside this worker, in the durable session host,
   * and this worker is attached. A worker restart then leaves its turn running.
   */
  isDurablyHosted?(): boolean;
  /**
   * Runtime-only: set on a session hosted by the durable session host, whatever its host's state,
   * including lost and fenced. Absent on a session that runs its provider in this worker.
   */
  readonly hostedStatus?: "attached" | "reattaching" | "fenced" | "lost" | "closed" | "detached";
  /**
   * Throws before anything is sent when this prompt cannot be delivered, as when it would exceed
   * the session host's frame limit. Callers check before they replace or steer a running turn.
   */
  assertPromptFits?(prompt: AgentPromptInput, options?: AgentRunOptions): void;
  /**
   * Runtime-only: release this worker's attachment and leave the provider running, for worker
   * shutdown. A later close() does nothing; the next worker takes the session over.
   */
  detach?(): Promise<void>;
  /**
   * Runtime-only: the manager has committed the rows read from streamHistory. A session that holds
   * live events until its history is in place, such as one taken over after a restart, may now
   * deliver them in order.
   */
  historyApplied?(): void;
  listCommands?(): Promise<AgentSlashCommand[]>;
  /** Skills the provider ships inside its own binary, by name, as labelled by the provider. */
  listBuiltinSkills?(): Promise<string[]>;
  setModel?(modelId: string | null): Promise<void>;
  setThinkingOption?(thinkingOptionId: string | null): Promise<void | AgentProviderNotice>;
  setFeature?(featureId: string, value: unknown): Promise<void>;
  /**
   * Called once the owner's lift of an import hold is saved, for a session that checks the hold
   * itself. The thread stays one brought in from a folder, so files are still never rewound.
   */
  liftImportHold?(lifted: ImportHoldLifted): void;
  /**
   * Turns the check for deletes in Bypass mode off (the owner's mark) or on (null). The session
   * holds it only in memory and only from this call, never from its configuration. Absent for a
   * provider without that check.
   */
  setDeleteCheckOff?(mark: DeleteCheckOff | null): Promise<void>;
  revertConversation?(input: { messageId: string }): Promise<void>;
  revertFiles?(input: { messageId: string }): Promise<void>;
  revertBoth?(input: { messageId: string }): Promise<void>;
  /**
   * Takes up changed skills from the next turn on; called only between turns. A selection replaces
   * the recorded one the thread launched with. Null means the thread has no recorded selection,
   * so the provider reads its skill folders again.
   */
  refreshSkills?(selection: SkillSnapshot | null): Promise<void>;
  /**
   * Out-of-band prompt handler. When non-null, the manager runs the returned
   * handler instead of allocating a turn. The handler emits stream events
   * directly via the provided `emit` callback, which routes through the
   * manager's persistence + broadcast pipeline. The active foreground turn
   * (if any) is left untouched, so this is how mid-turn side-effect commands
   * (e.g. /goal pause) reach the provider without canceling the running turn.
   */
  tryHandleOutOfBand?(prompt: AgentPromptInput): {
    intent?: "goal";
    run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void>;
  } | null;
}

export type FetchCatalogOptions = { providerOptions?: ProviderOptions } & (
  | {
      scope: "global";
      force: boolean;
    }
  | {
      scope: "workspace";
      cwd: string;
      force: boolean;
    }
);

export interface ProviderRefreshContext {
  readonly signal: AbortSignal;
  /** Track an upstream operation so timeout errors identify the work still pending. */
  runActivity<T>(name: string, operation: () => Promise<T>): Promise<T>;
}

export interface ProviderCatalog {
  cliUpdate?: ProviderCliUpdate;
  models: AgentModelDefinition[];
  modes: AgentMode[];
  defaultModeId?: string | null;
}

export interface ResolveAgentDefaultModeInput {
  config: AgentSessionConfig;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ProviderQuotaObservationSession {
  read(): Promise<import("@getpaseo/protocol/quota-governor").QuotaObservation>;
  dispose(): Promise<void>;
}

/** Providers may report this only after confirming disposal of a failed observer. */
export class QuotaObserverDisposedError extends Error {
  constructor() {
    super("Quota observer initialization failed after confirmed disposal.");
  }
}

/** What a spent reset credit clears, as far as the provider's own fields say. */
export type ResetClears =
  | { scope: "account" }
  /** Usage window IDs. Whether other used-up windows were cleared is not known. */
  | { scope: "windows"; windowIds: readonly string[] };

export interface ProviderResetCreditSession {
  readonly canRedeem: boolean;
  readonly canSelectCredit?: boolean;
  read(): Promise<ProviderResetSnapshot>;
  consume(attempt: ProviderResetAttempt): Promise<ProviderResetOutcome>;
  /**
   * Present when the provider can refuse a usage check right after a reset, so the reset itself
   * has to say what changed. Without it, usage is read again before the reset is reported.
   */
  clears?(credit: ProviderResetCredit | null): ResetClears;
  dispose(): Promise<void>;
}

export interface AgentClient {
  /** Can enforce the private Acceptance requirement at the Session Host connection. */
  readonly supportsHostedPrivateAcceptance?: true;
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession>;
  /** Claims a boot-proven Delivery attachment; may never open or resume a provider. */
  attachFactoryDeliverySession?(
    config: AgentSessionConfig,
    context: AgentLaunchContext,
  ): Promise<AgentSession | null>;
  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession>;
  /** Equal keys share availability and catalogue discovery within this configured client.
   * Include the execution environment and effective configuration; omit to use target identity.
   * force must not affect identity. Resolve before every cache lookup. */
  getCatalogCacheKey?(options: FetchCatalogOptions): Promise<string | undefined>;
  /**
   * Discover models and modes together. Implementations may use one upstream
   * process, separate upstream calls, static modes, or private helpers; callers
   * outside the provider do not get separate runtime model/mode probes.
   * The registry is responsible for merging configured model overrides.
   * ProviderSnapshotManager supplies a shared context. Providers must pass its
   * signal downstream and finish resource cleanup before rejecting on abort.
   */
  fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog>;
  /** Apply provider-owned defaults to a model supplied through provider configuration. */
  resolveConfiguredModel?(model: AgentModelDefinition): AgentModelDefinition;
  resolveDefaultModeId?(input: ResolveAgentDefaultModeInput): Promise<string | undefined>;
  resolveCreateConfig?(input: ResolveAgentCreateConfigInput): ResolveAgentCreateConfigResult;
  isCreateConfigUnattended?(input: AgentCreateConfigUnattendedInput): boolean;
  listCommands?(config: AgentSessionConfig): Promise<AgentSlashCommand[]>;
  listFeatures?(config: AgentSessionConfig): Promise<AgentFeature[]>;
  listImportableSessions?(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]>;
  importSession?(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession>;
  /**
   * Account switching. Names where this account keeps a native session. It never opens,
   * resumes or changes the session. Null when this account cannot locate it.
   */
  locateNativeSession?(
    handle: AgentPersistenceHandle,
    launchEnv?: Record<string, string>,
  ): Promise<NativeSessionLocation | null>;
  /**
   * Account switching. Makes a session held by another account of this provider's family
   * resumable by this account, leaving the source untouched, and returns the handle to resume.
   * Null when it cannot be carried; the switch then starts a new session with recorded context.
   */
  carryNativeSession?(
    source: NativeSessionLocation,
    launchEnv?: Record<string, string>,
  ): Promise<AgentPersistenceHandle | null>;
  /**
   * Account switching. True when a resumed session takes its instructions from the config it is
   * resumed with, so a carry can shorten them. Unset when the session may keep the instructions
   * it began with.
   */
  readonly resumeAppliesInstructions?: boolean;
  /** Read saved settings after verifying that the provider session is public. */
  readConversationSettings?(
    input: ImportProviderSessionInput,
    launchEnv?: Record<string, string>,
  ): Promise<ConversationSettingsReading | null>;
  /**
   * Names the service this account talks to, in the form `NativeSessionLocation.backend` uses.
   * Two accounts of one family with equal names reach the same vendor. `unsure` when the
   * account's own settings could not be read with certainty. Never a credential.
   */
  describeServiceBackend?(
    launchEnv?: Record<string, string>,
  ): Promise<{ backend: string; unsure?: boolean }>;
  assertPublicHistory?(
    input: Partial<Pick<ImportProviderSessionInput, "cwd">> &
      Pick<ImportProviderSessionInput, "providerHandleId">,
    launchEnv?: Record<string, string>,
  ): Promise<void>;
  /**
   * Check availability in the catalogue target when supplied (CLI binary is installed).
   * Returns true if available, false otherwise.
   */
  isAvailable(signal?: AbortSignal, options?: FetchCatalogOptions): Promise<boolean>;
  /**
   * Why an unavailable client is unavailable, as the error its snapshot entry should carry
   * (with its `errorCode`), or null for a plain "unavailable". Read only after `isAvailable`
   * answered false; it must start no process and make no network call.
   */
  unavailableReason?(): Promise<Error | null>;
  getDiagnostic?(): Promise<{ diagnostic: string }>;
  /** Account management only. Never attach this operation to the agent tool catalog. */
  openResetCreditSession?(): Promise<ProviderResetCreditSession>;
  /** Read-only account telemetry. This connection must never start inference. */
  openQuotaObservationSession?(): Promise<ProviderQuotaObservationSession>;
  /** Construct protection before native connection. Unsupported providers must not fall back. */
  openQuotaGovernedSession?(input: QuotaGovernedSessionInput): Promise<AgentSession>;
  openAccountLoginSession?(): Promise<ProviderLoginSession>;
  openDeviceLoginSession?(): Promise<ProviderLoginSession>;
  /**
   * The command an owner types to set a goal the provider keeps for itself and does not offer
   * as `AgentSession.goals`, such as Claude Code's `/goal`.
   */
  readonly nativeGoalCommand?: string;
  /**
   * The objective of an active goal kept inside a native session, for a provider that names a
   * `nativeGoalCommand`. Reads only. Null when none is active or known.
   */
  readNativeGoal?(
    handle: AgentPersistenceHandle,
    launchEnv?: Record<string, string>,
  ): Promise<string | null>;
  /**
   * Archive a durable native session (best-effort). Runtime release belongs to AgentSession.close().
   * Called when Paseo archives an agent so the provider's own UI reflects the same state.
   */
  archiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Unarchive a durable native session in the provider.
   * Called before Paseo clears its archived flag so provider resume can succeed.
   */
  unarchiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Copy a native session into a new one with its whole history, without taking the original
   * from whichever program writes it. Returns the copy's handle; it is resumed as usual.
   */
  forkNativeSession?(
    handle: AgentPersistenceHandle,
    options: { cwd: string; env?: Record<string, string> },
  ): Promise<AgentPersistenceHandle>;
  /**
   * Release any provider-owned resources held by this client (background
   * processes, sockets, cached subprocesses, etc.). Called when the daemon
   * shuts down. Must be idempotent.
   */
  shutdown?(): Promise<void>;
}

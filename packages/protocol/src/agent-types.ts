import type { CompactionInspection } from "./messages.js";
import type { AgentAttachment, AgentProfileLaunch, ProviderCliUpdate } from "./messages.js";
import type { ProviderAccountMetadata } from "./provider-login.js";
import type { QuotaReserveConfig, QuotaReserveLaunchPolicy } from "./quota-reserve.js";
import type { AgentMessage } from "./agent-message.js";

export type AgentProvider = string;

export interface AgentMetadata {
  [key: string]: unknown;
}

export type AgentProviderNotice =
  | { type: "info"; message: string }
  | { type: "warning"; message: string }
  | { type: "error"; message: string };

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

/** A provider addresses models by ID; repeated rows retain the first definition. */
export function normalizeAgentModelCatalog(models: AgentModelDefinition[]): AgentModelDefinition[] {
  const ids = new Set<string>();
  const unique = models.filter((model) => {
    if (ids.has(model.id)) return false;
    ids.add(model.id);
    return true;
  });
  return unique.length === models.length ? models : unique;
}

export interface ProviderSnapshotEntry {
  cliUpdate?: ProviderCliUpdate;
  provider: AgentProvider;
  status: ProviderStatus;
  enabled: boolean;
  source?: "builtin" | "custom";
  error?: string;
  /** The coordinator verified the sign-in but the Host cannot use its credential. */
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
  /**
   * Why a provider's own sign-in on this environment cannot be used: its program is missing,
   * signed out, or could not be asked. Sent only for a found sign-in, by daemons advertising
   * `foundAccounts`. A found sign-in nobody chose is then `unavailable` and `enabled: false`.
   */
  detected?: ProviderDetection;
  /** A stable code for `error`, such as gateway_key_rejected. */
  errorCode?: string;
  accounts?: ProviderAccountMetadata;
}

export const PROVIDER_DETECTIONS = ["missing", "signed-out", "check-failed"] as const;
export type ProviderDetection = (typeof PROVIDER_DETECTIONS)[number];

export interface AgentFeatureToggle {
  type: "toggle";
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  value: boolean;
}

export interface AgentFeatureSelect {
  type: "select";
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  /** Desktop toolbar presentation; omitted means labeled. Mobile selectors stay labeled. */
  desktopTrigger?: "icon" | "label";
  value: string | null;
  options: AgentSelectOption[];
}

export type AgentFeature = AgentFeatureToggle | AgentFeatureSelect;

export interface AgentCapabilityFlags {
  [capability: string]: boolean | undefined;
  supportsStreaming: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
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

export type AgentPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | AgentAttachment;

export type AgentPromptInput = string | AgentPromptContentBlock[];

export interface AgentRunOptions {
  outputSchema?: unknown;
  resumeFrom?: AgentPersistenceHandle;
  maxThinkingTokens?: number;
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
  agentMessage?: AgentMessage;
  [key: string]: unknown;
  type: "tool_call";
  callId: string;
  name: string;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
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

export interface ProfileSwitchEndpoint {
  provider: string;
  model?: string | null;
  profileId?: string;
  profileName?: string;
}

/** Marks where a thread moved to another account or profile. */
export interface ProfileSwitchTimelineItem {
  type: "profile_switch";
  switchId: string;
  reason: "manual" | "quota" | "auto";
  from: ProfileSwitchEndpoint;
  to: ProfileSwitchEndpoint;
  /** Characters of recorded conversation given to the new session as context. */
  carriedContextChars: number;
  /** True when the native session itself was carried to the target account and resumed. */
  nativeSession?: boolean;
  goalTransfer?: "paused" | "unavailable" | "existing";
  /**
   * True when the owner chose recorded context after a turn failed on the session an earlier
   * switch carried, and the thread continued in a new session. Older clients show a plain switch.
   */
  carryAbandoned?: boolean;
  /** What the recorded context held and left out. Absent when no recorded context was built. */
  handoff?: ProfileSwitchHandoffReport;
  /**
   * Settings the thread had that the account it moved to does not offer, so they went back to
   * that account's default. Absent when the thread kept them all. Older clients show nothing.
   */
  settingsNotKept?: ProfileSwitchSettingNotKept[];
}

/** One setting a switch could not keep: a permission mode, a thinking level or a feature. */
export interface ProfileSwitchSettingNotKept {
  kind: "mode" | "thinking" | "feature";
  id: string;
  /** The name the source account gave it, when known. */
  label?: string;
}

/** Timeline items of each kind a switch handoff can carry. */
export interface ProfileSwitchHandoffCounts {
  userMessages: number;
  assistantMessages: number;
  /** Messages and notifications delivered from other agents. */
  agentMessages: number;
  toolCalls: number;
  compactionSummaries: number;
}

export interface ProfileSwitchHandoffReport {
  /** Characters the recorded context could use. */
  budgetChars: number;
  /** Characters the recorded context used. */
  usedChars: number;
  included: ProfileSwitchHandoffCounts;
  omitted: ProfileSwitchHandoffCounts;
  /** Included items whose text was cut, with the cut marked in the text. */
  shortened: number;
}

export interface PluginTimelineItem {
  type: "plugin";
  id: string;
  pluginId: string;
  kind: string;
  version: number;
  data: JsonValue;
}

export interface AgentTaskItem {
  wakeCondition?: import("./task-checklist.js").ChecklistWakeCondition;
  text: string;
  completed: boolean;
  id?: string;
  status?: "pending" | "in_progress" | "review" | "blocked" | "completed";
  activeForm?: string;
  description?: string;
  owner?: string;
  /** Optional agent-curated workstream category (e.g. "Releases & Trains"). */
  category?: string;
  blockedBy?: string[];
  metadata?: Record<string, JsonValue>;
  source?: "vorteo" | "provider";
  /** 0 to 100. Derived from checks when present; otherwise a capped estimate. */
  progress?: number;
  checks?: { text: string; done: boolean }[];
  /** ISO-8601 lifecycle timestamps stamped by the checklist store. */
  createdAt?: string;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
  /** ISO-8601 timestamp recorded when the owner validates/clears a completed task into history. */
  validatedAt?: string;
  /** ISO-8601 timestamp recorded when the owner non-destructively archives a completed task. */
  archivedAt?: string;
  /** Compact check counts carried on lean directory summaries instead of raw checks[] prose. */
  checksSummary?: { passed: number; total: number };
  /** Wake condition kind projected on lean directory summaries without full wake payloads. */
  wakeConditionKind?: string;
  /** Linked child/worker thread UUID projected from metadata on lean directory summaries. */
  linkedAgentId?: string;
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
      queue?: import("./message-queue.js").QueuePresentation;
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
    }
  | { type: "turn_canceled"; provider: AgentProvider; reason: string; turnId?: string }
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

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ProviderOptions = Record<string, unknown>;

export interface McpToolRef {
  kind: "mcp";
  server: string;
  tool: string;
}

export interface ToolPolicy {
  preapproved: McpToolRef[];
}

export interface AgentSessionConfig {
  provider: AgentProvider;
  profileId?: string;
  quotaReservePolicy?: QuotaReserveLaunchPolicy;
  profileLaunch?: AgentProfileLaunch;
  quotaPausedAt?: string;
  quotaReserve?: QuotaReserveConfig;
  cwd: string;
  /**
   * Provider-agnostic system/developer instruction string.
   * Mapped by each provider to its native instruction field.
   */
  systemPrompt?: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  title?: string | null;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  mcpServers?: Record<string, McpServerConfig>;
  /** "none" launches a Claude-family agent that cannot call any tool. Owner-only, set at creation. */
  toolAccess?: AgentToolAccessSetting;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   * They are used for ephemeral system tasks like commit/PR generation.
   */
  internal?: boolean;
}

/** The only stored tool access setting; absence means the provider's default tools. */
export type AgentToolAccessSetting = "none";

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  extra?: AgentMetadata;
}

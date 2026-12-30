import {
  AUTO_ANSWER_TURN_LIMIT,
  AUTO_ANSWER_WINDOW_LIMIT,
  AUTO_ANSWER_WINDOW_MS,
  evaluateAutoAnswer,
  readAutoAnswerSetting,
  type AutoAnswerSetting,
  type AutoAnswerVerdict,
  removalCheckKind,
} from "./auto-answer.js";
import { HookAskReader, type HookAsk } from "./hook-ask-reader.js";
import { activeDeleteCheckOff, DELETE_CHECK_MODE } from "../../delete-check.js";
import { getProviderProbeCwd } from "../../../../utils/provider-probe-cwd.js";
import {
  isPrivateAcceptanceNativeSession,
  isPrivateAcceptanceWorkspace,
  privateAcceptanceLogger,
  protectAcceptanceNativeSession,
} from "../../private-acceptance-workspace.js";
import {
  replaceSessionSkillSnapshot,
  sessionSkillSnapshot,
  verifySkillSnapshot,
} from "../../../orchestration-skills/internal/policy.js";
import type { SkillSnapshot } from "@getpaseo/protocol/skill-library";
import { linkDaemonSkillsIntoClaudeAccount } from "../../../orchestration-skills/internal/account-links.js";
import { ClaudeSetupTokenLoginSession } from "./setup-token-login.js";
import { ClaudeLoginSession } from "./login.js";
import { assertImportHoldMode, ImportHoldError, importedFromFolder } from "../../import-hold.js";
import { isFolderImportFirstLine } from "../../host-source/claude-transcript-rebuild.js";
import { CLAUDE_SIGN_IN_ENV, claudeSignInMode } from "./sign-in-mode.js";
import {
  claudeGatewayEnvironment,
  claudeGatewayProcessEnvironment,
  ClaudeGatewayError,
  type ClaudeGatewayAccount,
} from "./gateway-auth.js";
import { GatewayCatalogError } from "../../../gateway/gateway-provider.js";
import { HostKeyStoreError } from "../../../host-keys/host-key-store.js";
import { ClaudeResetCreditSession, noteClaudeCodeVersion } from "./reset-credits.js";
import { claudeLimitFamily } from "./limit-observation.js";
import {
  claudeKeychainAccount,
  claudeKeychainServiceForConfigDir,
  readClaudeAccountKeychainCredentials,
} from "../../../../services/quota-fetcher/providers/claude.js";
import {
  claudeAccountUpgradedToFullSignIn,
  claudeSetupTokenStore,
  readClaudeSetupToken,
  claudeSetupTokenEnvironment,
} from "./setup-token-runtime.js";
import { requireClaudeAuthentication } from "./authentication.js";
import { setImmediate } from "node:timers/promises";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";
import { ClaudeBackgroundWork } from "./background-work.js";
import {
  factoryReviewOptions,
  verifyFactoryReviewCheckout,
  verifyFactoryReviewHandshake,
  verifyFactoryReviewInit,
} from "./factory-review.js";
import { validateProviderOptions } from "../../provider-options.js";
import { hasInternalPaseoMcpServer } from "../../runtime-mcp-config.js";
import { usageLimitStopRowText } from "../../quota-error.js";
import { SIGN_IN_REQUIRED_CODE } from "../../sign-in/signed-out-accounts.js";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises } from "node:fs";
import path from "node:path";
import { LRUCache } from "lru-cache";
import { createImportDescriptorScheduler } from "./import-descriptor-scheduler.js";
import {
  type AgentDefinition,
  type CanUseTool,
  type McpServerConfig as ClaudeSdkMcpServerConfig,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKPartialAssistantMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKSystemMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "pino";
import {
  mapClaudeCanceledToolCall,
  mapClaudeCompletedToolCall,
  mapClaudeFailedToolCall,
  mapClaudeRunningToolCall,
} from "./tool-call-mapper.js";
import {
  mapTaskNotificationSystemRecordToToolCall,
  mapTaskNotificationUserContentToToolCall,
  readTaskNotificationToolUseIdFromHistoryRecord,
  readTaskNotificationFromHistoryRecord,
} from "./task-notification-tool-call.js";
import { isClaudeInterruptPlaceholderText } from "./interrupt-placeholder.js";
import {
  getClaudeContextWindowMaxTokens,
  getClaudeModelsWithSettings,
  normalizeClaudeRuntimeModelId,
  resolveConfiguredClaudeModel,
  resolveObservedClaudeModelId,
} from "./models.js";
import {
  CLAUDE_DISABLED_THINKING_OPTION_ID,
  CLAUDE_ULTRACODE_THINKING_OPTION_ID,
  parseClaudeCodeVersion,
  resolveClaudeDisabledThinkingForModel,
} from "./model-manifest.js";
import {
  type ClaudeAdvertisedModel,
  getCachedDiscoveredClaudeModels,
  getDiscoveredClaudeModelInfo,
  loadClaudeDiscoveryCache,
  recordObservedClaudeContextWindow,
} from "./discovery-cache.js";
import { expandTilde } from "../../../../utils/path.js";
import { parsePartialJsonObject } from "./partial-json.js";
import { withClaudeReplayHistory, type ClaudeReplayHistory } from "./transcript-history.js";
import { ClaudeSidechainTracker } from "./sidechain-tracker.js";
import { readClaudeSubagentHandback } from "./subagent-handback.js";
// Keep profile delegation restrictions when adding provider-specific tool denials.
import { claudeHelperDenials } from "../../program-helpers.js";
import { ClaudeTaskState } from "./task-state.js";
import {
  ClaudeTaskProtocolSource,
  type ClaudeHookObservationInput,
} from "./subagents/live-source.js";
import { observeReplaySubagents, type ClaudeReplayParentFacts } from "./subagents/replay-source.js";
import { mapTaskStatus } from "./subagents/task-status.js";
import type { ProviderSubagentStatus } from "../../provider-subagents/store.js";
import { foldSubagentObservations, type SubagentObservation } from "./subagents/observation.js";
import { observeReplayWorkflows } from "./subagents/workflow-replay-source.js";
import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import { readClaudeWorkflowResultFile } from "./subagents/workflow-output.js";
import { isClaudeChromeBridgeInstalled } from "./chrome-integration.js";
import {
  buildClaudeFeatures,
  CLAUDE_CHROME_FEATURE_ID,
  claudeModelSupportsFastMode,
} from "./feature-definitions.js";
import {
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
} from "../diagnostic-utils.js";
import { appendOrReplaceGrowingAssistantMessage, runProviderTurn } from "../provider-runner.js";
import {
  applyClaudeToolPolicy,
  ClaudeProviderOptionsSchema,
  type ClaudeProviderOptions,
} from "./options.js";
import { renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import {
  claudeRenewalDue,
  discoverClaudeModels,
  settleClaudeIdleRenewals,
} from "./model-discovery.js";
import { claudeQuery, type ClaudeOptions, type ClaudeQueryFactory } from "./query.js";
import { PromptSnapshotArgProbe, withoutPromptSnapshot } from "./prompt-snapshot.js";
import {
  findSteeredMessageParent,
  realClaudeRewindSdk,
  revertClaudeConversation,
  revertClaudeFiles,
  type ClaudeRewindSdk,
} from "./rewind.js";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import { ClaudeMemoryPoolError, claudeMemoryPoolDirectory } from "./memory-pool.js";
import { claudeConfigDir, claudeProjectDirSync, claudeTranscriptPath } from "./project-dir.js";
import { readClaudeGoal } from "./goal.js";
import { carryClaudeSession, readClaudeSettingsEnv, sameFile } from "./session-carry.js";
import { readSessionFileSettings } from "../session-file-settings.js";
import { CLAUDE_SESSION_ID, lastClaudeReplySettings } from "./transcript-settings.js";
import {
  acquireClaudeStartSlot,
  claudeDebugLogFile,
  claudeProviderSettling,
  waitForClaudeRenewal,
} from "./account-starts.js";
import { THINKING_APPLIES_NEXT_TURN_NOTICE } from "../../provider-notices.js";
import {
  isProviderImageMarkdown,
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
  type ProviderImageOutput,
} from "../provider-image-output.js";

import {
  getAgentStreamEventTurnId,
  type AgentPermissionAction,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentCreateSessionOptions,
  type AgentFeature,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentModelDefinition,
  type AgentPermissionRequest,
  type AgentPermissionRequestKind,
  type AgentPermissionResponse,
  type AgentPermissionUpdate,
  type AgentPersistenceHandle,
  type AgentProviderNotice,
  type AgentPromptInput,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentSession,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type SteerActiveTurnOptions,
  type SteerResult,
  type AgentBackgroundWorkItem,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type AgentUsage,
  type AgentRuntimeInfo,
  type FetchCatalogOptions,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type DeleteCheckOff,
  type ImportHoldLifted,
  type ListImportableSessionsOptions,
  type NativeSessionLocation,
  type McpServerConfig,
  type ProviderCatalog,
  type ProviderRefreshContext,
  type ResolveAgentDefaultModeInput,
  type UsageLimitReport,
  type ToolCallDetail,
} from "../../agent-sdk-types.js";
import { importSessionFromPersistence } from "../../provider-session-import.js";
import { runProviderRefreshActivity } from "../../provider-refresh-deadline.js";
import {
  checkProviderLaunchAvailable,
  createProviderEnv,
  createProviderEnvSpec,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../../provider-launch-config.js";
import { withTimeout } from "../../../../utils/promise-timeout.js";
import type { AgentContextBreakdown } from "@getpaseo/protocol/agent-context";
import { toContextBreakdown } from "./context-breakdown.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";
import { execCommand } from "../../../../utils/spawn.js";
import { readVersionOutput } from "../../../../executable-resolution/executable-resolution.js";
import { composeSystemPromptParts } from "../../system-prompt.js";

/** How long reading a session's `/goal` from its transcript may take. */
const CLAUDE_GOAL_READ_TIMEOUT_MS = 10_000;

const fsPromises = promises;
const CLAUDE_SETTING_SOURCES: NonNullable<ClaudeOptions["settingSources"]> = [
  "user",
  "project",
  "local",
];

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function normalizeClaudeAskUserQuestionRequestInput(
  toolName: string,
  input: AgentMetadata,
): AgentMetadata {
  if (toolName !== "AskUserQuestion" || !Array.isArray(input.questions)) {
    return input;
  }

  // Claude Code's AskUserQuestion schema says "Other" is host-provided, not a
  // model-supplied option. Paseo's shared question UI uses allowOther for that
  // freeform answer path.
  return {
    ...input,
    questions: input.questions.map((item) => {
      if (!isMetadata(item)) {
        return item;
      }
      return {
        ...item,
        allowOther: true,
      };
    }),
  };
}

function stripClaudeAskUserQuestionUiMetadata(input: AgentMetadata): AgentMetadata {
  if (!Array.isArray(input.questions)) {
    return input;
  }

  return {
    ...input,
    questions: input.questions.map((item) => {
      if (!isMetadata(item) || !("allowOther" in item)) {
        return item;
      }
      const itemForClaude: AgentMetadata = { ...item };
      delete itemForClaude.allowOther;
      return itemForClaude;
    }),
  };
}

/**
 * The answers this response will actually deliver, keyed by full question text,
 * or null when there is no question list and answers map to work from.
 *
 * Shared by the normalizer and by the check that rejects an undeliverable
 * answer, so the two can never disagree about what "deliverable" means.
 */
function resolveClaudeAskUserQuestionAnswers(
  updatedInput: AgentMetadata | undefined,
  fallbackInput: AgentMetadata | undefined,
): Record<string, string> | null {
  const fallback = isMetadata(fallbackInput) ? fallbackInput : {};
  const base = isMetadata(updatedInput) ? updatedInput : {};
  const questions =
    (Array.isArray(base.questions) ? base.questions : null) ??
    (Array.isArray(fallback.questions) ? fallback.questions : null);
  const answers = isMetadata(base.answers) ? base.answers : null;

  if (!questions || !answers) {
    return null;
  }

  const normalizedAnswers: Record<string, string> = {};
  for (const item of questions) {
    const question = isMetadata(item) ? item : null;
    if (!question) {
      continue;
    }

    const questionText = readNonEmptyString(question.question);
    if (!questionText) {
      continue;
    }

    const header = readNonEmptyString(question.header);
    const answer =
      readNonEmptyString(answers[questionText]) ??
      (header ? readNonEmptyString(answers[header]) : null);
    if (answer) {
      normalizedAnswers[questionText] = answer;
    }
  }

  return normalizedAnswers;
}

export function normalizeClaudeAskUserQuestionUpdatedInput(
  updatedInput: AgentMetadata | undefined,
  fallbackInput: AgentMetadata | undefined,
): AgentMetadata {
  const fallback = isMetadata(fallbackInput) ? fallbackInput : {};
  const base = isMetadata(updatedInput) ? updatedInput : {};
  // Paseo's shared question UI serializes answers by question header, but Claude's
  // AskUserQuestion tool expects answer keys to match the full question text. Merge
  // the original request payload back in so provider callbacks that only return
  // `{ answers }` still satisfy Claude's full tool input schema.
  const merged = stripClaudeAskUserQuestionUiMetadata({ ...fallback, ...base });
  const normalizedAnswers = resolveClaudeAskUserQuestionAnswers(updatedInput, fallbackInput);

  if (!normalizedAnswers || Object.keys(normalizedAnswers).length === 0) {
    return merged;
  }

  return {
    ...merged,
    answers: normalizedAnswers,
  };
}

class ClaudeQuestionAnswerRequiredError extends Error {
  readonly code = "question_answer_required" as const;

  constructor(readonly requestId: string) {
    super(
      `Permission request '${requestId}' requires updatedInput.answers keyed by a ` +
        `question's full text or header, with a non-empty string value. ` +
        `The request is still pending; retry with that shape.`,
    );
    this.name = "ClaudeQuestionAnswerRequiredError";
  }
}

function assertClaudeQuestionAnswerDeliverable(
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): void {
  if (request.kind !== "question" || response.behavior !== "allow") {
    return;
  }
  const answers = resolveClaudeAskUserQuestionAnswers(response.updatedInput, request.input);
  if (!answers || Object.keys(answers).length === 0) {
    throw new ClaudeQuestionAnswerRequiredError(request.id);
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return isObjectRecord(value) ? value : undefined;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isImageMimeType(
  value: string,
): value is "image/jpeg" | "image/png" | "image/gif" | "image/webp" {
  return (
    value === "image/jpeg" ||
    value === "image/png" ||
    value === "image/gif" ||
    value === "image/webp"
  );
}

type TurnState = "idle" | "foreground" | "autonomous";

interface EventIdentifiers {
  taskId: string | null;
  parentMessageId: string | null;
  messageId: string | null;
}

interface AutonomousTurnState {
  id: string;
}

interface AsyncMessageInput<T> {
  push: (item: T) => void;
  end: () => void;
  iterable: AsyncIterable<T>;
}

interface ClaudeReplayOwnership {
  restoredIds: ReadonlySet<string>;
  toolOwners: ReadonlyMap<string, string>;
  /** The parent's Task calls, keyed by tool-call id, so their cards replay labeled as they were live. */
  subagentToolCalls: ReadonlyMap<string, ClaudeSubagentCardFacts>;
}

interface ClaudeSubagentCardFacts {
  title?: string;
  description?: string;
}

interface PersistedTimelineEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

interface ClaudeRewindTurnAnchor {
  userMessageId: string;
  assistantMessageId: string | null;
}

type ClaudeConversationRewindTarget =
  | { kind: "fresh-session" }
  | { kind: "fork"; messageId: string };

const CLAUDE_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: true,
};

const DEFAULT_MODES: AgentMode[] = [
  {
    id: "plan",
    label: "Plan Mode",
    description: "Analyze the codebase without executing tools or edits",
  },
  {
    id: "default",
    label: "Always Ask",
    description: "Prompts for permission the first time a tool is used",
  },
  {
    id: "acceptEdits",
    label: "Accept File Edits",
    description: "Automatically approves edit-focused tools without prompting",
  },
  {
    id: "auto",
    label: "Auto mode",
    description: "Uses a model classifier to review permission prompts automatically",
  },
  {
    id: "bypassPermissions",
    label: "Bypass",
    description: "Skip all permission prompts (use with caution)",
  },
];

const VALID_CLAUDE_MODES = new Set(DEFAULT_MODES.map((mode) => mode.id));

/** Modes that never approve a tool call without asking, which a tool-less thread always denies. */
const TOOL_LESS_PERMISSION_MODES: ReadonlySet<PermissionMode> = new Set(["default", "plan"]);

const TOOL_LESS_DENIAL = "This thread has no tool access. Reply in text only.";

/** canUseTool for a tool-less thread: every request is refused. */
const denyEveryTool: CanUseTool = async () => ({
  behavior: "deny",
  message: TOOL_LESS_DENIAL,
});

/** Claude settings a tool-less launch keeps; permissions and anything else are dropped. */
const TOOL_LESS_SETTING_KEYS = ["fastMode", "ultracode", "apiKeyHelper"] as const;

/**
 * Query options for a thread with `toolAccess: "none"`. Removes every route to a tool: built-in
 * tools, MCP servers from any source, plugins, skills, subagents, filesystem settings that can
 * load MCP servers, plugins or hooks, CLI flag passthrough, and permission-skipping modes.
 * canUseTool denies anything that still asks.
 */
export function applyToolLessClaudeOptions(options: ClaudeOptions): ClaudeOptions {
  const {
    allowedTools: _allowedTools,
    agents: _agents,
    agent: _agent,
    extraArgs: _extraArgs,
    toolAliases: _toolAliases,
    additionalDirectories: _additionalDirectories,
    managedSettings: _managedSettings,
    settings,
    ...rest
  } = options;
  const kept: Record<string, unknown> = {};
  if (settings && typeof settings === "object") {
    for (const key of TOOL_LESS_SETTING_KEYS) {
      if (key in settings) kept[key] = (settings as Record<string, unknown>)[key];
    }
  }
  const permissionMode: PermissionMode =
    rest.permissionMode && TOOL_LESS_PERMISSION_MODES.has(rest.permissionMode)
      ? rest.permissionMode
      : "default";
  return {
    ...rest,
    tools: [],
    mcpServers: {},
    strictMcpConfig: true,
    plugins: [],
    skills: [],
    settingSources: [],
    settings: { ...kept, disableAllHooks: true },
    permissionMode,
    allowDangerouslySkipPermissions: false,
    canUseTool: denyEveryTool,
    // claude.ai account connectors are MCP servers that do not come from mcpServers.
    env: { ...rest.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
  };
}

/** A provider command that adds CLI arguments could re-enable tools, so a tool-less launch refuses it. */
function claudeCommandAddsArguments(runtimeSettings: ProviderRuntimeSettings | undefined): boolean {
  const command = runtimeSettings?.command;
  return (
    (command?.mode === "append" && (command.args?.length ?? 0) > 0) ||
    (command?.mode === "replace" && command.argv.length > 1)
  );
}

function assertToolLessClaudeCommand(runtimeSettings: ProviderRuntimeSettings | undefined): void {
  if (claudeCommandAddsArguments(runtimeSettings)) {
    throw new Error(
      "A thread without tools cannot run on a Claude provider whose command adds arguments.",
    );
  }
}

const REWIND_COMMAND_NAME = "rewind";
const REWIND_COMMAND: AgentSlashCommand = {
  name: REWIND_COMMAND_NAME,
  description: "Rewind tracked files to a previous user message",
  argumentHint: "[user_message_uuid]",
};
const CLAUDE_ROOT_ONLY_COMMANDS = new Set([
  "clear",
  "compact",
  "context",
  "debug",
  "extra-usage",
  "heapdump",
  "init",
  "loop",
  "schedule",
  "usage",
]);
const INTERRUPT_TOOL_USE_PLACEHOLDER = "[Request interrupted by user for tool use]";
const NO_RESPONSE_REQUESTED_PLACEHOLDER = "No response requested.";
const STEER_SUPERSEDED_PERMISSION_MESSAGE =
  "The user answered with a message instead of approving. Their message follows.";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface SlashCommandInvocation {
  commandName: string;
  args?: string;
  rawInput: string;
}

function classifyClaudeSlashCommand(commandName: string): AgentSlashCommand["kind"] {
  // Claude exposes commands and skills as one flat SDK list, without structured source
  // metadata. Keep obvious root-only/session controls out of inline autocomplete and
  // treat the rest as skills. Restricted skill policies count every "skill" here as a
  // native default that needs an inspectable package, so a misread command blocks
  // launches. Names starting with "__" are Claude Code's hidden internal commands
  // (__remote-workflow since 2.1.285); skill names never start with underscores.
  if (commandName.startsWith("__")) return "command";
  return CLAUDE_ROOT_ONLY_COMMANDS.has(commandName) ? "command" : "skill";
}

type ClaudeAgentConfig = Omit<AgentSessionConfig, "providerOptions"> & {
  provider: "claude";
  providerOptions: ClaudeProviderOptions;
};

export interface ClaudeContentChunk {
  type: string;
  [key: string]: unknown;
}

interface ClaudeClosingRuntime {
  query: Query | null;
  input: AsyncMessageInput<SDKUserMessage> | null;
  child: ChildProcess | null;
}

class ClaudeProcessCleanupError extends Error {
  constructor(readonly pid: number | null) {
    super("Claude process cleanup remains unverified");
    this.name = "ClaudeProcessCleanupError";
  }
}

interface ClaudeAgentClientOptions {
  discoverModels?: typeof discoverClaudeModels;
  defaults?: { agents?: Record<string, AgentDefinition> };
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  /** The daemon's home folder, which holds the memory pools; required by a provider with a pool. */
  paseoHome?: string;
  queryFactory?: ClaudeQueryFactory;
  resolveBinary?: () => Promise<string>;
  resolveVersion?: (signal?: AbortSignal) => Promise<string>;
  /** Claude Code's version for the executable one launch uses; null when it cannot be told. */
  resolveBinaryVersion?: (executable: string) => Promise<string | null>;
  /** Whether the executable one launch uses accepts the argument that turns its prompt record off. */
  binaryAcceptsPromptSnapshotArg?: (executable: string) => Promise<boolean>;
  rewindSdk?: ClaudeRewindSdk;
  /** A model gateway account: its key comes only from the host key store. */
  gateway?: ClaudeGatewayAccount;
  /** The owner's setting for answering removal prompts in Bypass mode; absent means ask (#659). */
  autoAnswerSetting?: AutoAnswerSetting;
}

type ClaudeImportDescriptorResult =
  | { type: "parsed"; descriptor: ImportableProviderSession | null }
  | { type: "unreadable"; error: Error };

interface ClaudeAgentSessionOptions {
  defaults?: { agents?: Record<string, AgentDefinition> };
  runtimeSettings?: ProviderRuntimeSettings;
  paseoHome?: string;
  handle?: AgentPersistenceHandle;
  agentId?: string;
  launchEnv?: Record<string, string>;
  persistSession?: boolean;
  logger: Logger;
  queryFactory?: ClaudeQueryFactory;
  resolveBinary: () => Promise<string>;
  resolveBinaryVersion: (executable: string) => Promise<string | null>;
  binaryAcceptsPromptSnapshotArg: (executable: string) => Promise<boolean>;
  rewindSdk?: ClaudeRewindSdk;
  /** A model gateway account: its key comes only from the host key store. */
  gateway?: ClaudeGatewayAccount;
  autoAnswerSetting?: AutoAnswerSetting;
}

type ClaudeThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";
type ClaudeThinkingOption =
  | ClaudeThinkingEffort
  | typeof CLAUDE_DISABLED_THINKING_OPTION_ID
  | typeof CLAUDE_ULTRACODE_THINKING_OPTION_ID;

function resolvePathEnvKey(): "Path" | "PATH" | null {
  if (process.env["Path"] !== undefined) return "Path";
  if (process.env["PATH"] !== undefined) return "PATH";
  return null;
}

function errorToMessageString(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "";
}

/**
 * Claude opens every main-session turn with system/init and closes it with exactly one result:
 * a prompt, a wake-up after background work, a slash command, an API error. Background subagents
 * never emit either on the main stream.
 */
function isClaudeTurnInit(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

function firstStringField(
  input: Record<string, unknown>,
  primaryKey: string,
  secondaryKey: string,
): string | undefined {
  const primary = input[primaryKey];
  if (typeof primary === "string") return primary;
  const secondary = input[secondaryKey];
  if (typeof secondary === "string") return secondary;
  return undefined;
}

function extractSessionIdRaw(msg: {
  session_id?: unknown;
  sessionId?: unknown;
  session?: { id?: unknown } | null;
}): string {
  if (typeof msg.session_id === "string") return msg.session_id;
  if (typeof msg.sessionId === "string") return msg.sessionId;
  if (typeof msg.session?.id === "string") return msg.session.id;
  return "";
}

function isClaudeThinkingEffort(value: string | null | undefined): value is ClaudeThinkingEffort {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

function isClaudeThinkingOption(value: string | null | undefined): value is ClaudeThinkingOption {
  return (
    value === CLAUDE_DISABLED_THINKING_OPTION_ID ||
    value === CLAUDE_ULTRACODE_THINKING_OPTION_ID ||
    isClaudeThinkingEffort(value)
  );
}

function assertClaudeThinkingOptionSupported(
  modelId: string | null | undefined,
  thinkingOptionId: string | null | undefined,
): void {
  if (
    thinkingOptionId !== CLAUDE_DISABLED_THINKING_OPTION_ID ||
    resolveClaudeDisabledThinkingForModel(modelId).supported
  ) {
    return;
  }
  throw new Error(
    `Thinking option '${thinkingOptionId}' is not available for model '${modelId ?? "default"}'`,
  );
}

interface ClaudeOptionsLogSummary {
  cwd: string | null;
  permissionMode: string | null;
  model: string | null;
  includePartialMessages: boolean;
  settingSources: string[];
  enableFileCheckpointing: boolean;
  hasResume: boolean;
  maxThinkingTokens: number | null;
  hasEnv: boolean;
  envKeyCount: number;
  hasMcpServers: boolean;
  mcpServerNames: string[];
  systemPromptMode: "none" | "string" | "preset" | "custom";
  systemPromptPreset: string | null;
  hasCanUseTool: boolean;
  hasSpawnOverride: boolean;
  hasStderrHandler: boolean;
  pathToClaudeCodeExecutable: string | null;
  persistSession: boolean | null;
  fastMode: boolean | null;
}

const MAX_RECENT_STDERR_CHARS = 4000;
const STDERR_FLUSH_WAIT_MS = 150;
const STDERR_FLUSH_POLL_INTERVAL_MS = 10;

function summarizeClaudeOptionsForLog(options: ClaudeOptions): ClaudeOptionsLogSummary {
  const systemPromptRaw = options.systemPrompt;
  const systemPromptSummary = (() => {
    if (!systemPromptRaw) {
      return { mode: "none" as const, preset: null };
    }
    if (typeof systemPromptRaw === "string") {
      return { mode: "string" as const, preset: null };
    }
    const prompt = toObjectRecord(systemPromptRaw);
    const promptType = typeof prompt?.type === "string" ? prompt.type : "custom";
    return {
      mode: promptType === "preset" ? ("preset" as const) : ("custom" as const),
      preset: typeof prompt?.preset === "string" && prompt.preset.length > 0 ? prompt.preset : null,
    };
  })();
  const mcpServerNames = options.mcpServers ? Object.keys(options.mcpServers).sort() : [];

  return {
    cwd: typeof options.cwd === "string" ? options.cwd : null,
    permissionMode: typeof options.permissionMode === "string" ? options.permissionMode : null,
    model: typeof options.model === "string" ? options.model : null,
    includePartialMessages: options.includePartialMessages === true,
    settingSources: Array.isArray(options.settingSources) ? options.settingSources : [],
    enableFileCheckpointing: options.enableFileCheckpointing === true,
    hasResume: typeof options.resume === "string" && options.resume.length > 0,
    maxThinkingTokens:
      typeof options.maxThinkingTokens === "number" ? options.maxThinkingTokens : null,
    hasEnv: !!options.env,
    envKeyCount: Object.keys(options.env ?? {}).length,
    hasMcpServers: mcpServerNames.length > 0,
    mcpServerNames,
    systemPromptMode: systemPromptSummary.mode,
    systemPromptPreset: systemPromptSummary.preset,
    hasCanUseTool: typeof options.canUseTool === "function",
    hasSpawnOverride: typeof options.spawnClaudeCodeProcess === "function",
    hasStderrHandler: typeof options.stderr === "function",
    pathToClaudeCodeExecutable:
      typeof options.pathToClaudeCodeExecutable === "string"
        ? options.pathToClaudeCodeExecutable
        : null,
    persistSession: typeof options.persistSession === "boolean" ? options.persistSession : null,
    fastMode: readClaudeFastModeSetting(options.settings),
  };
}

function readClaudeFastModeSetting(settings: ClaudeOptions["settings"]): boolean | null {
  if (!settings || typeof settings === "string") {
    return null;
  }
  return typeof settings.fastMode === "boolean" ? settings.fastMode : null;
}

type ClaudeSettingsObject = NonNullable<Exclude<ClaudeOptions["settings"], string>>;

// Mirrors `claude --settings`: the value is inline JSON or a path to a JSON file,
// resolved against the session cwd like the Claude process would.
async function readClaudeCliSettings(value: string, cwd: string): Promise<ClaudeSettingsObject> {
  const trimmed = value.trim();
  const isInlineJson = trimmed.startsWith("{");
  const source = isInlineJson ? "--settings JSON" : path.resolve(cwd, expandTilde(trimmed));
  let raw = trimmed;
  if (!isInlineJson) {
    try {
      raw = await fsPromises.readFile(source, "utf8");
    } catch (error) {
      throw new Error(
        `Failed to read Claude settings file ${source}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Claude ${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Claude ${source} must contain a JSON object`);
  }
  return parsed as ClaudeSettingsObject;
}

function mergeClaudeSettings(
  settings: ClaudeOptions["settings"],
  updates: NonNullable<Exclude<ClaudeOptions["settings"], string>>,
): ClaudeOptions["settings"] {
  if (!settings || typeof settings === "string") {
    return settings ?? updates;
  }
  return { ...settings, ...updates };
}

function isToolResultTextBlock(value: unknown): value is { type: "text"; text: string } {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

function normalizeForDeterministicString(value: unknown, seen: WeakSet<object>): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "function") {
    return "[function]";
  }
  if (typeof value === "symbol") {
    return value.toString();
  }
  if (typeof value === "undefined") {
    return "[undefined]";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeForDeterministicString(entry, seen));
  }
  if (typeof value === "object") {
    const objectValue = value;
    if (seen.has(objectValue)) {
      return "[circular]";
    }
    seen.add(objectValue);
    const record = toObjectRecord(value);
    if (!record) {
      seen.delete(objectValue);
      return "[invalid]";
    }
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      normalized[key] = normalizeForDeterministicString(record[key], seen);
    }
    seen.delete(objectValue);
    return normalized;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "[unsupported]";
}

function deterministicStringify(value: unknown): string {
  if (typeof value === "undefined") {
    return "";
  }
  try {
    const normalized = normalizeForDeterministicString(value, new WeakSet<object>());
    if (typeof normalized === "string") {
      return normalized;
    }
    return JSON.stringify(normalized);
  } catch {
    if (typeof value === "string") {
      return value;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    return "[unserializable]";
  }
}

function coerceToolResultContentToString(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content) && content.every((block) => isToolResultTextBlock(block))) {
    return content.map((block) => block.text).join("");
  }
  return deterministicStringify(content);
}

function toBase64ImageOutput(block: unknown): ProviderImageOutput | null {
  const record = toObjectRecord(block);
  if (!record || record.type !== "image") {
    return null;
  }
  const source = toObjectRecord(record.source);
  if (!source || source.type !== "base64" || typeof source.data !== "string") {
    return null;
  }
  return {
    data: source.data,
    mimeType: typeof source.media_type === "string" ? source.media_type : null,
  };
}

// Claude returns images inside tool_result content as base64 Anthropic blocks. Left in place they
// reach coerceToolResultContentToString, which JSON.stringifies the whole array — dumping base64
// into the tool output. We pull those blocks out to render them as image markdown and leave a
// "[image]" placeholder so image-only results still produce non-empty output.
function splitClaudeToolResultImages(content: unknown): {
  images: ProviderImageOutput[];
  text: unknown;
} {
  if (!Array.isArray(content)) {
    return { images: [], text: content };
  }
  const images: ProviderImageOutput[] = [];
  const text = content.map((block) => {
    const image = toBase64ImageOutput(block);
    if (image) {
      images.push(image);
      return { type: "text", text: "[image]" };
    }
    return block;
  });
  return { images, text };
}

/** Whether a transcript's first line is a folder import's mark. A missing file is not. */
async function startsAsFolderImportCopy(transcript: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof promises.open>> | null = null;
  try {
    handle = await promises.open(transcript, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] ?? "";
    return isFolderImportFirstLine(first);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

function normalizeClaudeTranscriptText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function isClaudeNoResponsePlaceholderText(value: unknown): boolean {
  return normalizeClaudeTranscriptText(value) === NO_RESPONSE_REQUESTED_PLACEHOLDER;
}

const LOCAL_COMMAND_STDOUT_PATTERN =
  /^\s*<local-command-stdout>[\s\S]*<\/local-command-stdout>\s*$/;
const CLAUDE_COMMAND_MESSAGE_PATTERN = /<command-message>([\s\S]*?)<\/command-message>/;
const CLAUDE_COMMAND_ARGS_PATTERN = /<command-args>([\s\S]*?)<\/command-args>/;
const CLAUDE_COMMAND_NAME_PATTERN = /<command-name>([\s\S]*?)<\/command-name>/;

function isClaudeLocalCommandStdout(value: unknown): boolean {
  const normalized = normalizeClaudeTranscriptText(value);
  return normalized !== null && LOCAL_COMMAND_STDOUT_PATTERN.test(normalized);
}

function isClaudeTranscriptNoiseText(value: unknown): boolean {
  return (
    isClaudeInterruptPlaceholderText(value) ||
    isClaudeNoResponsePlaceholderText(value) ||
    isClaudeLocalCommandStdout(value)
  );
}

function collectClaudeTextContentParts(content: unknown): string[] {
  if (typeof content === "string") {
    const normalized = normalizeClaudeTranscriptText(content);
    return normalized ? [normalized] : [];
  }

  if (!isUnknownArray(content)) {
    return [];
  }

  const parts: string[] = [];
  for (const block of content) {
    const blockRecord = toObjectRecord(block);
    if (!blockRecord) {
      continue;
    }
    const text = normalizeClaudeTranscriptText(blockRecord.text);
    if (text) {
      parts.push(text);
      continue;
    }
    const input = normalizeClaudeTranscriptText(blockRecord.input);
    if (input) {
      parts.push(input);
    }
  }

  return parts;
}

function isClaudeTranscriptNoiseContent(content: unknown): boolean {
  const parts = collectClaudeTextContentParts(content);
  return parts.length > 0 && parts.every((part) => isClaudeTranscriptNoiseText(part));
}

export function extractUserMessageText(content: unknown): string | null {
  if (typeof content === "string") {
    const normalized = content.trim();
    if (!normalized || isClaudeTranscriptNoiseText(normalized)) {
      return null;
    }
    return normalizeClaudeUserPromptText(normalized);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const text = typeof block.text === "string" ? block.text : undefined;
    if (text && text.trim()) {
      const trimmed = text.trim();
      if (!isClaudeTranscriptNoiseText(trimmed)) {
        const normalized = normalizeClaudeUserPromptText(trimmed);
        if (normalized) {
          parts.push(normalized);
        }
      }
      continue;
    }
    const input = typeof block.input === "string" ? block.input : undefined;
    if (input && input.trim()) {
      const trimmed = input.trim();
      if (!isClaudeTranscriptNoiseText(trimmed)) {
        const normalized = normalizeClaudeUserPromptText(trimmed);
        if (normalized) {
          parts.push(normalized);
        }
      }
    }
  }

  if (parts.length === 0) {
    return null;
  }

  const combined = parts.join("\n\n").trim();
  return combined.length > 0 ? combined : null;
}

interface PendingPermission {
  request: AgentPermissionRequest;
  resolve: (result: PermissionResult) => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

type ToolUseClassification = "generic" | "command" | "file_change";
interface ToolUseCacheEntry {
  id: string;
  name: string;
  server: string;
  classification: ToolUseClassification;
  started: boolean;
  commandText?: string;
  files?: { path: string; kind: string }[];
  input?: AgentMetadata | null;
}
function isMetadata(value: unknown): value is AgentMetadata {
  return typeof value === "object" && value !== null;
}

function createDefaultToolUseCacheEntry(id: string, block: ClaudeContentChunk): ToolUseCacheEntry {
  const nameFromBlock =
    typeof block.name === "string" && block.name.length > 0 ? block.name : "tool";
  let server: string;
  if (typeof block.server === "string" && block.server.length > 0) {
    server = block.server;
  } else if (typeof block.name === "string" && block.name.length > 0) {
    server = block.name;
  } else {
    server = "tool";
  }
  return {
    id,
    name: nameFromBlock,
    server,
    classification: "generic",
    started: false,
  };
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isMcpServerConfig(value: unknown): value is McpServerConfig {
  if (!isMetadata(value)) {
    return false;
  }
  const type = value.type;
  if (type === "stdio") {
    return typeof value.command === "string";
  }
  if (type === "http" || type === "sse") {
    return typeof value.url === "string";
  }
  return false;
}

function isMcpServersRecord(value: unknown): value is Record<string, McpServerConfig> {
  if (!isMetadata(value)) {
    return false;
  }
  for (const config of Object.values(value)) {
    if (!isMcpServerConfig(config)) {
      return false;
    }
  }
  return true;
}

function isPermissionMode(value: string | undefined): value is PermissionMode {
  return typeof value === "string" && VALID_CLAUDE_MODES.has(value);
}

/**
 * The service a Claude Code process launched with `env` talks to. A session's signed thinking
 * and tool history come from that service, so only an account on the same one resumes it.
 */
function claudeBackend(env: NodeJS.ProcessEnv): string {
  const endpoint =
    env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "") || "https://api.anthropic.com";
  const transports = CLAUDE_TRANSPORTS.filter((name) =>
    isTruthyEnvValue(env[`CLAUDE_CODE_USE_${name}`]),
  );
  return [endpoint, ...transports].join(" ");
}

const CLAUDE_TRANSPORTS = ["BEDROCK", "VERTEX", "FOUNDRY"];
const CLAUDE_BACKEND_KEYS = [
  "ANTHROPIC_BASE_URL",
  ...CLAUDE_TRANSPORTS.map((name) => `CLAUDE_CODE_USE_${name}`),
];

/**
 * `claudeBackend` for an account, counting what its own `settings.json` declares: Claude Code
 * applies that file's `env` over the launch environment. Unsure when the file cannot be read.
 */
async function claudeAccountBackend(
  env: NodeJS.ProcessEnv,
): Promise<{ backend: string; unsure: boolean }> {
  const declared = await readClaudeSettingsEnv(claudeConfigDir(env), CLAUDE_BACKEND_KEYS);
  return { backend: claudeBackend({ ...env, ...declared }), unsure: declared === null };
}

function isTruthyEnvValue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized !== undefined &&
    normalized.length > 0 &&
    normalized !== "0" &&
    normalized !== "false" &&
    normalized !== "no" &&
    normalized !== "off"
  );
}

function claudeAutoModeUnavailableOn(env: NodeJS.ProcessEnv): "Bedrock" | "Vertex" | null {
  if (isTruthyEnvValue(env.CLAUDE_CODE_USE_BEDROCK)) {
    return "Bedrock";
  }
  if (isTruthyEnvValue(env.CLAUDE_CODE_USE_VERTEX)) {
    return "Vertex";
  }
  return null;
}

function assertClaudeModeCanRun(mode: PermissionMode, env: NodeJS.ProcessEnv): void {
  if (mode !== "auto") {
    return;
  }
  const transport = claudeAutoModeUnavailableOn(env);
  if (transport === null) {
    return;
  }
  throw new Error(
    `Claude Auto mode requires the Anthropic API and is not supported when Claude Code uses ${transport}. Select another permission mode or unset the ${transport === "Bedrock" ? "CLAUDE_CODE_USE_BEDROCK" : "CLAUDE_CODE_USE_VERTEX"} environment variable.`,
  );
}

function claudeModeCatalog(env: NodeJS.ProcessEnv): {
  modes: AgentMode[];
  defaultModeId: PermissionMode;
} {
  if (claudeAutoModeUnavailableOn(env)) {
    return { modes: DEFAULT_MODES.filter((mode) => mode.id !== "auto"), defaultModeId: "default" };
  }
  return { modes: DEFAULT_MODES, defaultModeId: "auto" };
}

function coerceSessionMetadata(metadata: AgentMetadata | undefined): Partial<AgentSessionConfig> {
  if (!isMetadata(metadata)) {
    return {};
  }

  const result: Partial<AgentSessionConfig> = {};
  if (metadata.provider === "claude" || metadata.provider === "codex") {
    result.provider = metadata.provider;
  }
  if (typeof metadata.cwd === "string") {
    result.cwd = metadata.cwd;
  }
  if (typeof metadata.modeId === "string") {
    result.modeId = metadata.modeId;
  }
  if (typeof metadata.model === "string") {
    result.model = metadata.model;
  }
  if (typeof metadata.title === "string" || metadata.title === null) {
    result.title = metadata.title;
  }
  const providerOptions = ClaudeProviderOptionsSchema.safeParse(metadata.providerOptions);
  if (providerOptions.success) {
    result.providerOptions = providerOptions.data;
  }
  if (typeof metadata.systemPrompt === "string") {
    result.systemPrompt = metadata.systemPrompt;
  }
  if (isMcpServersRecord(metadata.mcpServers)) {
    result.mcpServers = metadata.mcpServers;
  }

  return result;
}

export function toClaudeSdkMcpConfig(config: McpServerConfig): ClaudeSdkMcpServerConfig {
  const eagerTools = config.alwaysLoad === true ? { alwaysLoad: true } : {};
  switch (config.type) {
    case "stdio":
      return {
        type: "stdio",
        command: config.command,
        args: config.args,
        env: config.env,
        ...eagerTools,
      };
    case "http":
      return {
        type: "http",
        url: config.url,
        headers: config.headers,
        ...eagerTools,
      };
    case "sse":
      return {
        type: "sse",
        url: config.url,
        headers: config.headers,
        ...eagerTools,
      };
  }
  throw new Error("Unhandled MCP server config type");
}

function isClaudeContentChunk(value: unknown): value is ClaudeContentChunk {
  return isMetadata(value) && typeof value.type === "string";
}

function isPermissionUpdate(value: AgentPermissionUpdate): value is PermissionUpdate {
  if (!isMetadata(value)) {
    return false;
  }
  const type = value.type;
  if (type !== "addRules" && type !== "replaceRules" && type !== "removeRules") {
    return false;
  }
  const rules = value.rules;
  const behavior = value.behavior;
  const destination = value.destination;
  return Array.isArray(rules) && typeof behavior === "string" && typeof destination === "string";
}

function resolvePermissionKind(
  toolName: string,
  input: Record<string, unknown>,
): AgentPermissionRequestKind {
  if (toolName === "ExitPlanMode") return "plan";
  if (toolName === "AskUserQuestion" && Array.isArray(input.questions)) {
    return "question";
  }
  return "tool";
}

// Notification previews fall back to serializing the raw request input when a
// permission request carries no title. For AskUserQuestion that fallback is the
// whole question object, so the notification reads as JSON. Summarize the first
// question the same way the OMP and Pi providers do for their ask_user
// permissions.
// Claude Code's dangerous-removal safety check, which prompts even in Bypass mode, gives its
// reason in these forms (claude.exe 2.1.321, measured through the SDK's canUseTool options; no
// structured field names the check). This loose match only words the card. Never use it to
// decide a permission: a decision needs its own fully anchored, per-phrasing match.
// The check could not tell what the removal targets: an unresolvable target, a command it
// could not fully analyse, or a shell -c script it could not read.
const CLAUDE_REMOVAL_UNRESOLVED_DISPLAY_REASON =
  /^(?:Dangerous (?:rm|rmdir) operation (?:on statically-unresolvable target: |not ruled out \u2014 )|This shell -c script runs rm and could not be checked$)/;
// The check knows the target and it is dangerous: a critical path, the working directory or an
// ancestor, a variable that may be empty, a drive root, a mounted drive or an unplaceable path.
const CLAUDE_REMOVAL_KNOWN_TARGET_DISPLAY_REASON =
  /^Dangerous (?:rm|rmdir) operation on (?:critical path|working directory or its ancestor|possibly-empty variable path|drive root|mounted drive path|a Windows path this check cannot place)\b/;
const CLAUDE_SHELL_SCRIPT_DENY_REASON =
  /^A permission rule denies a command in this shell -c script$/;
const CLAUDE_REASON_TARGET = /\btarget: ([\s\S]+)$/;
// eslint-disable-next-line no-control-regex -- the CLI's reason may carry ANSI escapes
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MAX_REASON_LENGTH = 300;
const MAX_PATH_LENGTH = 200;

export const CLAUDE_DANGEROUS_REMOVAL_DESCRIPTION =
  "Claude Code's safety check stopped this command because it could not rule out that it deletes files. Bypass mode does not skip this check.";
export const CLAUDE_KNOWN_REMOVAL_DESCRIPTION =
  "Claude Code's safety check stopped this command because it would remove a dangerous target. Bypass mode does not skip this check.";
export const CLAUDE_ASK_RULE_DESCRIPTION =
  "One of your permission rules asks before this command runs.";
export const CLAUDE_SHELL_SCRIPT_DENY_DESCRIPTION =
  "One of your permission rules denies a command inside this script.";

/**
 * Agent-controlled text for the card: escapes removed, every whitespace run one space, and at
 * most `max` characters with an ellipsis.
 */
export function flattenPromptText(text: string, max: number): string {
  const flat = text.replace(ANSI_ESCAPE, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The owner-readable reason a Claude tool permission prompt appeared, or undefined. */
/** The card's text: the worded reason, after why an automatic answer stopped, if it did. */
function describePrompt(reason: string | undefined, stopped: unknown): { description?: string } {
  const parts = [typeof stopped === "string" ? stopped : undefined, reason].filter(Boolean);
  return parts.length ? { description: parts.join(" ") } : {};
}

/** Why a removal prompt was not answered automatically: a hook asked, or that is not known. */
function describeHookAsk(hook: HookAsk | null): string {
  if (!hook?.asked) return "Vorteo could not read whether a Claude Code hook asked for you.";
  const reason = hook.reason ? flattenPromptText(hook.reason, MAX_REASON_LENGTH) : "";
  return reason
    ? `A Claude Code hook asked for you: "${reason}".`
    : "A Claude Code hook asked for you.";
}

/** Why the prompt appeared, kept for the record. The card shows the worded reason. */
function recordPromptReason(
  metadata: AgentMetadata,
  options: { decisionReason?: string; blockedPath?: string; matchedAskRule?: object },
): void {
  if (options.decisionReason) metadata.decisionReason = options.decisionReason;
  if (options.blockedPath) metadata.blockedPath = options.blockedPath;
  if (options.matchedAskRule) metadata.matchedAskRule = { ...options.matchedAskRule };
}

export function describeClaudePermissionReason(options: {
  decisionReason?: string;
  blockedPath?: string;
  matchedAskRule?: unknown;
}): string | undefined {
  if (options.matchedAskRule) return CLAUDE_ASK_RULE_DESCRIPTION;
  const reason = options.decisionReason?.replace(ANSI_ESCAPE, "").trim();
  if (!reason) return undefined;
  if (CLAUDE_SHELL_SCRIPT_DENY_REASON.test(reason)) return CLAUDE_SHELL_SCRIPT_DENY_DESCRIPTION;
  // A known dangerous target is never softened: Claude Code's own words, path included.
  if (CLAUDE_REMOVAL_KNOWN_TARGET_DISPLAY_REASON.test(reason)) {
    return `${CLAUDE_KNOWN_REMOVAL_DESCRIPTION} ${flattenPromptText(reason, MAX_REASON_LENGTH)}`;
  }
  if (!CLAUDE_REMOVAL_UNRESOLVED_DISPLAY_REASON.test(reason)) {
    return flattenPromptText(reason, MAX_REASON_LENGTH);
  }
  // The path comes from the agent's command, so it is flattened and capped like the reason.
  const target = options.blockedPath ?? CLAUDE_REASON_TARGET.exec(reason)?.[1];
  const shown = target ? flattenPromptText(target, MAX_PATH_LENGTH) : "";
  return shown
    ? `${CLAUDE_DANGEROUS_REMOVAL_DESCRIPTION} Path: ${shown}`
    : CLAUDE_DANGEROUS_REMOVAL_DESCRIPTION;
}

function buildClaudeQuestionPermissionSummary(
  toolName: string,
  input: AgentMetadata,
): { title?: string; description?: string } {
  if (toolName !== "AskUserQuestion" || !Array.isArray(input.questions)) {
    return {};
  }

  const question = input.questions.find(isMetadata);
  const title = typeof question?.question === "string" ? question.question.trim() : "";
  if (!title) {
    return {};
  }

  const labels = Array.isArray(question?.options)
    ? question.options
        .map((option) => {
          if (typeof option === "string") return option.trim();
          return isMetadata(option) && typeof option.label === "string" ? option.label.trim() : "";
        })
        .filter((label) => label.length > 0)
    : [];

  return labels.length > 0 ? { title, description: labels.join(" / ") } : { title };
}

function getClaudeModeLabel(modeId: PermissionMode): string {
  return DEFAULT_MODES.find((mode) => mode.id === modeId)?.label ?? modeId;
}

function buildClaudePlanPermissionActions(
  resumeMode: PermissionMode | null,
): AgentPermissionAction[] {
  const actions: AgentPermissionAction[] = [
    {
      id: "reject",
      label: "Reject",
      behavior: "deny",
      variant: "danger",
      intent: "dismiss",
    },
    {
      id: "implement",
      label: "Implement",
      behavior: "allow",
      variant: "primary",
      intent: "implement",
    },
  ];

  if (resumeMode === "bypassPermissions" || resumeMode === "auto") {
    actions.push({
      id: "implement_resume",
      label: `Implement with ${getClaudeModeLabel(resumeMode)}`,
      behavior: "allow",
      variant: "secondary",
      intent: "implement_resume",
    });
  }

  return actions;
}

interface TimelineFragment {
  kind: "assistant" | "reasoning";
  text: string;
}

interface TimelineMessageState {
  id: string;
  /** The model Claude reported for this reply, from its first frame that names one. */
  model: string | null;
  assistantText: string;
  reasoningText: string;
  emittedAssistantLength: number;
  emittedReasoningLength: number;
  stopped: boolean;
}

class TimelineAssembler {
  private readonly messages = new Map<string, TimelineMessageState>();
  private readonly finalizedMessageIds = new Set<string>();
  private readonly activeMessageByRun = new Map<string, string>();
  private syntheticMessageCounter = 0;

  consume(input: {
    message: SDKMessage;
    runId: string | null;
    messageIdHint?: string | null;
  }): AgentTimelineItem[] {
    if (input.message.type === "assistant") {
      return this.consumeAssistantMessage(input.message, input.runId, input.messageIdHint ?? null);
    }
    if (input.message.type === "stream_event") {
      return this.consumeStreamEvent(input.message, input.runId, input.messageIdHint ?? null);
    }
    return [];
  }

  private consumeAssistantMessage(
    message: SDKMessage & { type: "assistant" },
    runId: string | null,
    messageIdHint: string | null,
  ): AgentTimelineItem[] {
    const messageId =
      this.readMessageIdFromAssistantMessage(message) ??
      messageIdHint ??
      this.resolveMessageId({ runId, createIfMissing: true, messageId: null });
    if (!messageId) {
      return [];
    }
    if (this.finalizedMessageIds.has(messageId)) {
      return [];
    }
    const state = this.ensureMessageState(messageId, runId);
    state.model ??= resolveObservedClaudeModelId(readTrimmedString(message.message?.model));
    const fragments = this.extractFragments(message.message?.content);
    return this.applyAbsoluteFragments(state, fragments);
  }

  private consumeStreamEvent(
    message: SDKMessage & { type: "stream_event" },
    runId: string | null,
    messageIdHint: string | null,
  ): AgentTimelineItem[] {
    const event = toObjectRecord(message.event) ?? {};
    const eventType = readTrimmedString(event.type);
    const streamEventMessageId = this.readMessageIdFromStreamEvent(event) ?? messageIdHint;

    if (eventType === "message_start") {
      const messageId = this.resolveMessageId({
        runId,
        createIfMissing: true,
        messageId: streamEventMessageId,
      });
      if (!messageId) {
        return [];
      }
      const state = this.ensureMessageState(messageId, runId);
      state.model ??= resolveObservedClaudeModelId(
        readTrimmedString(toObjectRecord(event.message)?.model),
      );
      return [];
    }

    if (eventType === "message_stop") {
      const messageId = this.resolveMessageId({
        runId,
        createIfMissing: false,
        messageId: streamEventMessageId,
      });
      if (!messageId) {
        return [];
      }
      return this.finalizeMessage(messageId, runId);
    }

    if (eventType === "content_block_start") {
      return this.consumeDeltaContent(event.content_block, runId, streamEventMessageId);
    }

    if (eventType === "content_block_delta") {
      return this.consumeDeltaContent(event.delta, runId, streamEventMessageId);
    }

    return [];
  }

  private consumeDeltaContent(
    content: unknown,
    runId: string | null,
    messageIdHint: string | null,
  ): AgentTimelineItem[] {
    const fragments = this.extractFragments(content);
    if (fragments.length === 0) {
      return [];
    }
    const messageId = this.resolveMessageId({
      runId,
      createIfMissing: true,
      messageId: messageIdHint,
    });
    if (!messageId) {
      return [];
    }
    const state = this.ensureMessageState(messageId, runId);
    return this.appendFragments(state, fragments);
  }

  private appendFragments(
    state: TimelineMessageState,
    fragments: TimelineFragment[],
  ): AgentTimelineItem[] {
    for (const fragment of fragments) {
      if (fragment.kind === "assistant") {
        state.assistantText += fragment.text;
      } else {
        state.reasoningText += fragment.text;
      }
    }
    return this.emitNewContent(state);
  }

  private applyAbsoluteFragments(
    state: TimelineMessageState,
    fragments: TimelineFragment[],
  ): AgentTimelineItem[] {
    const assistantText = fragments
      .filter((fragment) => fragment.kind === "assistant")
      .map((fragment) => fragment.text)
      .join("");
    const reasoningText = fragments
      .filter((fragment) => fragment.kind === "reasoning")
      .map((fragment) => fragment.text)
      .join("");

    if (assistantText.length > 0) {
      if (!assistantText.startsWith(state.assistantText)) {
        state.emittedAssistantLength = 0;
      }
      state.assistantText = assistantText;
    }
    if (reasoningText.length > 0) {
      if (!reasoningText.startsWith(state.reasoningText)) {
        state.emittedReasoningLength = 0;
      }
      state.reasoningText = reasoningText;
    }
    return this.emitNewContent(state);
  }

  private finalizeMessage(messageId: string, runId: string | null): AgentTimelineItem[] {
    const state = this.messages.get(messageId);
    if (!state) {
      return [];
    }
    state.stopped = true;
    const items = this.emitNewContent(state);
    if (runId && this.activeMessageByRun.get(runId) === messageId) {
      this.activeMessageByRun.delete(runId);
    }
    this.finalizedMessageIds.add(messageId);
    this.messages.delete(messageId);
    return items;
  }

  private emitNewContent(state: TimelineMessageState): AgentTimelineItem[] {
    const items: AgentTimelineItem[] = [];
    const nextAssistantText = state.assistantText.slice(state.emittedAssistantLength);
    if (
      nextAssistantText.length > 0 &&
      nextAssistantText !== INTERRUPT_TOOL_USE_PLACEHOLDER &&
      !isClaudeTranscriptNoiseText(nextAssistantText)
    ) {
      state.emittedAssistantLength = state.assistantText.length;
      items.push({
        type: "assistant_message",
        text: nextAssistantText,
        messageId: state.id,
        ...(state.model ? { model: state.model } : {}),
      });
    }

    const nextReasoningText = state.reasoningText.slice(state.emittedReasoningLength);
    if (nextReasoningText.length > 0) {
      state.emittedReasoningLength = state.reasoningText.length;
      items.push({ type: "reasoning", text: nextReasoningText });
    }
    return items;
  }

  private ensureMessageState(messageId: string, runId: string | null): TimelineMessageState {
    const existing = this.messages.get(messageId);
    if (existing) {
      existing.stopped = false;
      if (runId) {
        this.activeMessageByRun.set(runId, messageId);
      }
      return existing;
    }
    const created: TimelineMessageState = {
      id: messageId,
      model: null,
      assistantText: "",
      reasoningText: "",
      emittedAssistantLength: 0,
      emittedReasoningLength: 0,
      stopped: false,
    };
    this.messages.set(messageId, created);
    if (runId) {
      this.activeMessageByRun.set(runId, messageId);
    }
    return created;
  }

  private resolveMessageId(input: {
    runId: string | null;
    createIfMissing: boolean;
    messageId: string | null;
  }): string | null {
    if (input.messageId) {
      return input.messageId;
    }
    if (input.runId) {
      const active = this.activeMessageByRun.get(input.runId);
      if (active) {
        return active;
      }
    }
    if (!input.createIfMissing) {
      return null;
    }
    const synthetic = `synthetic-message-${++this.syntheticMessageCounter}`;
    if (input.runId) {
      this.activeMessageByRun.set(input.runId, synthetic);
    }
    return synthetic;
  }

  private extractFragments(content: unknown): TimelineFragment[] {
    if (typeof content === "string") {
      if (content.length === 0) {
        return [];
      }
      return [{ kind: "assistant", text: content }];
    }
    const blocks = Array.isArray(content) ? content : [content];
    const fragments: TimelineFragment[] = [];
    for (const rawBlock of blocks) {
      if (!isClaudeContentChunk(rawBlock)) {
        continue;
      }
      if (
        (rawBlock.type === "text" || rawBlock.type === "text_delta") &&
        typeof rawBlock.text === "string" &&
        rawBlock.text.length > 0
      ) {
        fragments.push({ kind: "assistant", text: rawBlock.text });
      }
      if (
        (rawBlock.type === "thinking" || rawBlock.type === "thinking_delta") &&
        typeof rawBlock.thinking === "string" &&
        rawBlock.thinking.length > 0
      ) {
        fragments.push({ kind: "reasoning", text: rawBlock.thinking });
      }
    }
    return fragments;
  }

  private readMessageIdFromAssistantMessage(
    message: SDKMessage & { type: "assistant" },
  ): string | null {
    const candidate = toObjectRecord(message);
    const messageContainer = toObjectRecord(candidate?.message);
    return (
      readTrimmedString(candidate?.message_id) ?? readTrimmedString(messageContainer?.id) ?? null
    );
  }

  private readMessageIdFromStreamEvent(event: Record<string, unknown>): string | null {
    const messageContainer = toObjectRecord(event.message);
    return readTrimmedString(event.message_id) ?? readTrimmedString(messageContainer?.id) ?? null;
  }
}

function isSyntheticUserEntry(entry: unknown): boolean {
  const candidate = toObjectRecord(entry);
  if (!candidate) {
    return false;
  }
  return (
    candidate.isSynthetic === true || candidate.isMeta === true || Boolean(candidate.toolUseResult)
  );
}

function isToolResultUserEntry(entry: unknown): boolean {
  const candidate = toObjectRecord(entry);
  if (!candidate) {
    return false;
  }
  const message = toObjectRecord(candidate.message);
  const content = message?.content;
  return (
    Array.isArray(content) && content.some((block) => toObjectRecord(block)?.type === "tool_result")
  );
}

function isSyntheticHistoryUserEntry(entry: Record<string, unknown>): boolean {
  return isSyntheticUserEntry(entry) && !isToolResultUserEntry(entry);
}

function firstTrimmedString(sources: readonly unknown[]): string | null {
  for (const source of sources) {
    const value = readTrimmedString(source);
    if (value) {
      return value;
    }
  }
  return null;
}

function readTranscriptUuid(message: SDKMessage): string | null {
  const root = toObjectRecord(message) ?? {};
  const messageType = readTrimmedString(root.type);
  if (messageType !== "user" && messageType !== "assistant") {
    return null;
  }
  return firstTrimmedString([root.uuid]);
}

export function readEventIdentifiers(message: SDKMessage): EventIdentifiers {
  const root = toObjectRecord(message) ?? {};
  const messageType = readTrimmedString(root.type);
  const streamEvent = toObjectRecord(root.event);
  const streamEventMessage = toObjectRecord(streamEvent?.message);
  const messageContainer = toObjectRecord(root.message);

  const messageIdFromUuid =
    messageType === "user" || messageType === "assistant" || messageType === "system"
      ? root.uuid
      : undefined;

  return {
    taskId: firstTrimmedString([
      root.task_id,
      streamEvent?.task_id,
      streamEventMessage?.task_id,
      messageContainer?.task_id,
    ]),
    parentMessageId: firstTrimmedString([
      root.parent_message_id,
      streamEvent?.parent_message_id,
      streamEventMessage?.parent_message_id,
      messageContainer?.parent_message_id,
    ]),
    messageId: firstTrimmedString([
      root.message_id,
      streamEvent?.message_id,
      streamEventMessage?.id,
      streamEventMessage?.message_id,
      messageContainer?.id,
      messageContainer?.message_id,
      messageIdFromUuid,
    ]),
  };
}

export class ClaudeAgentClient implements AgentClient {
  private readonly shutdownController = new AbortController();
  private readonly availabilityProbes = new Set<Promise<boolean>>();
  private readonly catalogRefreshes = new Set<Promise<ProviderCatalog>>();
  private readonly discoverModels: typeof discoverClaudeModels;
  readonly provider = "claude" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  /** Every query appends the instructions from the session's config; the transcript holds none. */
  readonly resumeAppliesInstructions = true;

  private readonly defaults?: { agents?: Record<string, AgentDefinition> };
  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly paseoHome?: string;
  private readonly queryFactory?: ClaudeQueryFactory;
  private readonly autoAnswerSetting?: AutoAnswerSetting;
  private readonly resolveBinary: () => Promise<string>;
  private readonly resolveVersion: (signal?: AbortSignal) => Promise<string>;
  private readonly resolveBinaryVersion: (executable: string) => Promise<string | null>;
  private readonly binaryAcceptsPromptSnapshotArg: (executable: string) => Promise<boolean>;
  private readonly promptSnapshotProbe = new PromptSnapshotArgProbe();
  private readonly rewindSdk: ClaudeRewindSdk;
  private readonly gateway?: ClaudeGatewayAccount;
  private readonly scheduleImportDescriptors = createImportDescriptorScheduler(
    (candidate: ClaudeSessionCandidate, signal) => this.readImportDescriptor(candidate, signal),
  );
  private readonly importDescriptorCache = new LRUCache<string, ImportableProviderSession>({
    max: 500,
    maxSize: 8 * 1024 * 1024,
    sizeCalculation: (descriptor, key) =>
      128 + 2 * (JSON.stringify(descriptor).length + key.length),
  });

  constructor(options: ClaudeAgentClientOptions) {
    this.discoverModels = options.discoverModels ?? discoverClaudeModels;
    this.defaults = options.defaults;
    this.logger = options.logger.child({ module: "agent", provider: "claude" });
    this.runtimeSettings = options.runtimeSettings;
    this.paseoHome = options.paseoHome;
    this.queryFactory = options.queryFactory;
    this.autoAnswerSetting = options.autoAnswerSetting;
    this.resolveBinary = options.resolveBinary ?? (() => resolveClaudeBinary(this.runtimeSettings));
    this.resolveVersion =
      options.resolveVersion ??
      ((signal) => resolveClaudeCodeVersion(this.runtimeSettings, signal));
    this.resolveBinaryVersion =
      options.resolveBinaryVersion ??
      ((executable) => claudeExecutableVersion(executable, this.runtimeSettings));
    this.binaryAcceptsPromptSnapshotArg =
      options.binaryAcceptsPromptSnapshotArg ??
      ((executable) =>
        this.promptSnapshotProbe.accepts(executable, { runtimeSettings: this.runtimeSettings }));
    this.rewindSdk = options.rewindSdk ?? realClaudeRewindSdk;
    this.gateway = options.gateway;
    if (this.paseoHome) {
      void loadClaudeDiscoveryCache(this.paseoHome);
    }
  }

  resolveConfiguredModel(model: AgentModelDefinition): AgentModelDefinition {
    return resolveConfiguredClaudeModel(model);
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    const claudeConfig = this.assertConfig(config);
    return new ClaudeAgentSession(claudeConfig, {
      defaults: this.defaults,
      runtimeSettings: this.runtimeSettings,
      paseoHome: this.paseoHome,
      agentId: launchContext?.agentId,
      launchEnv: launchContext?.env,
      persistSession: options?.persistSession,
      logger: this.logger,
      queryFactory: this.queryFactory,
      resolveBinary: this.resolveBinary,
      resolveBinaryVersion: this.resolveBinaryVersion,
      binaryAcceptsPromptSnapshotArg: this.binaryAcceptsPromptSnapshotArg,
      rewindSdk: this.rewindSdk,
      autoAnswerSetting: this.autoAnswerSetting,
      gateway: this.gateway,
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const metadata = coerceSessionMetadata(handle.metadata);
    const merged: Partial<AgentSessionConfig> = { ...metadata, ...overrides };
    if (!merged.cwd) {
      throw new Error("Claude resume requires the original working directory in metadata");
    }
    const mergedConfig: AgentSessionConfig = {
      ...merged,
      provider: "claude",
      cwd: merged.cwd,
    };
    if (!isPrivateAcceptanceWorkspace(mergedConfig.cwd)) {
      for (const id of new Set([handle.sessionId, handle.nativeHandle])) {
        if (id && (await isPrivateAcceptanceNativeSession("claude", id)))
          throw new Error("Private Factory Acceptance sessions cannot be imported.");
      }
    }
    const claudeConfig = this.assertConfig(mergedConfig);
    const session = new ClaudeAgentSession(claudeConfig, {
      defaults: this.defaults,
      runtimeSettings: this.runtimeSettings,
      paseoHome: this.paseoHome,
      handle,
      agentId: launchContext?.agentId,
      launchEnv: launchContext?.env,
      logger: this.logger,
      queryFactory: this.queryFactory,
      resolveBinary: this.resolveBinary,
      resolveBinaryVersion: this.resolveBinaryVersion,
      binaryAcceptsPromptSnapshotArg: this.binaryAcceptsPromptSnapshotArg,
      rewindSdk: this.rewindSdk,
      autoAnswerSetting: this.autoAnswerSetting,
      gateway: this.gateway,
    });
    await session.ensureHistoryReady();
    return session;
  }

  async getCatalogCacheKey(_options: FetchCatalogOptions): Promise<string> {
    // This client discovers through host configuration, independent of project cwd.
    return "host";
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    // A gateway's models come from the gateway, never from a Claude Code discovery probe.
    if (this.gateway) return this.gatewayCatalog(this.gateway, options.force === true);
    const lifetime = this.shutdownController.signal;
    const signal = context ? AbortSignal.any([context.signal, lifetime]) : lifetime;
    signal.throwIfAborted();
    const refresh = this.refreshCatalog(signal, context, options.force);
    this.catalogRefreshes.add(refresh);
    try {
      return await refresh;
    } finally {
      this.catalogRefreshes.delete(refresh);
    }
  }

  private async refreshCatalog(
    signal: AbortSignal,
    context?: ProviderRefreshContext,
    force = false,
  ): Promise<ProviderCatalog> {
    // Claude exposes a global catalog here; cwd is irrelevant, and force only skips the reuse of
    // a recent version check and discovery answer.
    let claudeCodeVersion: string | undefined;
    try {
      claudeCodeVersion = await runProviderRefreshActivity(context, "version", () =>
        this.resolveVersion(signal),
      );
    } catch (error) {
      signal.throwIfAborted();
      this.logger.warn({ err: error }, "Failed to resolve Claude Code version for model catalog");
    }
    signal.throwIfAborted();
    const env = this.buildProviderEnv();
    const discoveryAccountKey = JSON.stringify([
      claudeConfigDir(env),
      claudeSignInMode(env),
      env.ANTHROPIC_BASE_URL ?? "",
      this.runtimeSettings?.command ?? null,
    ]);
    let advertisedModels: ClaudeAdvertisedModel[] = [];
    try {
      advertisedModels = await runProviderRefreshActivity(context, "models", () =>
        this.discoverModels({
          resolveBinary: this.resolveBinary,
          runtimeSettings: this.runtimeSettings,
          env,
          cliVersion: claudeCodeVersion,
          paseoHome: this.paseoHome,
          signal,
          force,
          lifetime: this.shutdownController.signal,
          onIdleRenewal: (outcome, error) => {
            // The account had expired with nothing using it; see renewIdleClaudeAccount.
            const log = outcome === "renewed" ? "info" : "warn";
            this.logger[log]({ outcome, err: error }, "Idle Claude sign-in renewal finished");
          },
        }),
      );
    } catch (error) {
      signal.throwIfAborted();
      const cached = await getCachedDiscoveredClaudeModels(discoveryAccountKey, this.paseoHome);
      if (cached) {
        advertisedModels = cached;
        this.logger.warn(
          { err: error, cachedCount: cached.length },
          "Claude model discovery failed; serving persisted catalog cache",
        );
      } else {
        this.logger.warn(
          { err: error },
          "Claude model discovery failed with no cached catalog available",
        );
      }
    }
    signal.throwIfAborted();
    const models = await runProviderRefreshActivity(context, "settings", () =>
      getClaudeModelsWithSettings(this.logger, claudeConfigDir(env), advertisedModels),
    );
    signal.throwIfAborted();
    const modeCatalog = claudeModeCatalog(env);
    return {
      models,
      ...modeCatalog,
    };
  }

  async resolveDefaultModeId({ env: launchEnv }: ResolveAgentDefaultModeInput): Promise<string> {
    return claudeModeCatalog(this.buildProviderEnv(launchEnv)).defaultModeId;
  }

  private buildProviderEnv(launchEnv?: Record<string, string>): NodeJS.ProcessEnv {
    return createProviderEnv({
      baseEnv: process.env,
      runtimeSettings: this.runtimeSettings,
      overlays: [launchEnv],
    });
  }

  async listFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
    const claudeConfig = this.assertConfig(config);
    return buildClaudeFeatures({
      modelId: claudeConfig.model,
      fastModeEnabled: claudeConfig.featureValues?.fast_mode === true,
      chromeAvailable: isClaudeChromeBridgeInstalled(),
      chromeEnabled: claudeConfig.featureValues?.[CLAUDE_CHROME_FEATURE_ID] === true,
    });
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions & { signal?: AbortSignal },
  ): Promise<ImportableProviderSession[]> {
    // Leave time to deliver the provider error before the client RPC expires at 60 seconds.
    const deadline = AbortSignal.timeout(45_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    signal.throwIfAborted();
    const configDir = claudeConfigDir(this.buildProviderEnv());
    const sessionsRoot = options?.cwd
      ? claudeProjectDirSync(options.cwd, { configDir })
      : path.join(configDir, "projects");
    const rootExists = await pathExists(sessionsRoot);
    signal.throwIfAborted();
    if (!rootExists) return [];
    const limit = options?.limit ?? 20;
    const scanLimit = Math.min(options?.scanLimit ?? limit * 3, 500);
    const candidates = await collectRecentClaudeSessions(sessionsRoot, scanLimit, {
      rootIsProjectDir: Boolean(options?.cwd),
      logger: this.logger,
    });
    const results = await this.scheduleImportDescriptors(candidates, signal);
    const failures = results.filter((result) => result.type === "unreadable");
    if (failures.length > 0 && failures.length === results.length) {
      const errors = failures.map((result) => result.error);
      throw new AggregateError(
        errors,
        `Cannot list Claude sessions: all ${failures.length} candidate transcripts have unreadable import metadata. ${errors[0]!.message}`,
      );
    }
    const parsed = results.filter((result) => result.type === "parsed");
    return parsed
      .map((result) => result.descriptor)
      .filter((session): session is ImportableProviderSession => session !== null)
      .slice(0, limit)
      .map((session) => structuredClone(session));
  }

  private async readImportDescriptor(
    candidate: ClaudeSessionCandidate,
    signal: AbortSignal,
  ): Promise<ClaudeImportDescriptorResult> {
    signal.throwIfAborted();
    if (await isPrivateAcceptanceNativeSession("claude", path.basename(candidate.path, ".jsonl")))
      return { type: "parsed", descriptor: null };
    const cached = this.importDescriptorCache.get(candidate.cacheKey);
    if (cached) return { type: "parsed", descriptor: structuredClone(cached) };

    let descriptor: ImportableProviderSession | null;
    try {
      descriptor = await parseClaudeSessionDescriptor(candidate.path, candidate.mtime, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error) || !isExpectedClaudeImportFileError(error)) throw error;
      this.logger.warn(
        { err: error, path: candidate.path },
        "Skipping Claude transcript with unreadable import metadata",
      );
      return { type: "unreadable", error };
    }
    if (descriptor) {
      if (
        isPrivateAcceptanceWorkspace(descriptor.cwd) ||
        (await isPrivateAcceptanceNativeSession("claude", descriptor.providerHandleId))
      )
        return { type: "parsed", descriptor: null };
      const current = await fsPromises.stat(candidate.path).catch((error: unknown) => {
        if (!isExpectedClaudeImportFileError(error)) throw error;
        return null;
      });
      signal.throwIfAborted();
      if (current && claudeSessionCacheKey(candidate.path, current) === candidate.cacheKey) {
        this.importDescriptorCache.set(candidate.cacheKey, structuredClone(descriptor));
      }
    }
    return { type: "parsed", descriptor: descriptor ? structuredClone(descriptor) : null };
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    const configDir = claudeConfigDir(this.buildProviderEnv(context.launchContext?.env));
    await this.assertPublicHistory(input, context.launchContext?.env);
    // A copy a folder import wrote comes in only held, even when a run stopped before it did.
    if (!context.storedConfig.importHold) {
      const transcript = await claudeTranscriptPath({
        cwd: input.cwd,
        sessionId: input.providerHandleId,
        configDir,
      });
      if (await startsAsFolderImportCopy(transcript)) {
        throw new Error(
          "This conversation was copied in by a folder import; bring it in again from that folder, where it comes in held.",
        );
      }
    }
    // Carry a /rename onto the imported agent without leaking the import preview.
    const renamedTitle = await readClaudeRenamedSessionTitle({
      cwd: input.cwd,
      sessionId: input.providerHandleId,
      configDir,
    });
    return importSessionFromPersistence({
      provider: "claude",
      request: input,
      context,
      resumeSession: this.resumeSession.bind(this),
      // After the public-history check above, so a private transcript is never read for settings.
      readSettings: () => this.readTranscriptSettings(input, configDir),
      ...(renamedTitle ? { config: { title: renamedTitle } } : {}),
    });
  }

  async locateNativeSession(
    handle: AgentPersistenceHandle,
    launchEnv?: Record<string, string>,
  ): Promise<NativeSessionLocation | null> {
    if (!(handle.nativeHandle ?? handle.sessionId)) return null;
    const env = this.buildProviderEnv(launchEnv);
    const { backend, unsure } = await claudeAccountBackend(env);
    return {
      handle,
      home: claudeConfigDir(env),
      backend,
      ...(unsure ? { backendUnsure: true } : {}),
    };
  }

  async describeServiceBackend(
    launchEnv?: Record<string, string>,
  ): Promise<{ backend: string; unsure: boolean }> {
    return claudeAccountBackend(this.buildProviderEnv(launchEnv));
  }

  /** Copies another Claude account's session into this account's config directory. */
  async carryNativeSession(
    source: NativeSessionLocation,
    launchEnv?: Record<string, string>,
  ): Promise<AgentPersistenceHandle | null> {
    const sessionId = source.handle.nativeHandle ?? source.handle.sessionId;
    if (!sessionId || (await isPrivateAcceptanceNativeSession("claude", sessionId))) return null;
    const env = this.buildProviderEnv(launchEnv);
    const own = await claudeAccountBackend(env);
    if (source.backend !== own.backend) return null;
    // A profile change stays in one config directory, whose settings then cannot differ.
    if (
      (source.backendUnsure || own.unsure) &&
      !(await sameFile(source.home, claudeConfigDir(env)))
    )
      return null;
    const { cwd } = coerceSessionMetadata(source.handle.metadata);
    const carried = await carryClaudeSession({
      sessionId,
      cwd,
      sourceConfigDir: source.home,
      targetConfigDir: claudeConfigDir(env),
    });
    if (!carried) return null;
    // The target's own configuration applies; none of the source account's settings ride along.
    return {
      provider: "claude",
      sessionId,
      nativeHandle: sessionId,
      metadata: { provider: "claude", ...(cwd ? { cwd } : {}) },
    };
  }

  /** The transcript's last main-thread model and effort; null when it holds neither. */
  async readConversationSettings(
    input: ImportProviderSessionInput,
    launchEnv?: Record<string, string>,
  ) {
    if (!CLAUDE_SESSION_ID.test(input.providerHandleId)) return null;
    await this.assertPublicHistory(input, launchEnv);
    return this.readTranscriptSettings(input, claudeConfigDir(this.buildProviderEnv(launchEnv)));
  }

  private async readTranscriptSettings(input: ImportProviderSessionInput, configDir: string) {
    if (!CLAUDE_SESSION_ID.test(input.providerHandleId)) return null;
    const transcript = await claudeTranscriptPath({
      cwd: input.cwd,
      sessionId: input.providerHandleId,
      configDir,
    });
    return readSessionFileSettings(transcript, lastClaudeReplySettings);
  }

  async assertPublicHistory(
    input: { cwd?: string; providerHandleId: string },
    launchEnv?: Record<string, string>,
  ): Promise<void> {
    if (await isPrivateAcceptanceNativeSession("claude", input.providerHandleId))
      throw new Error("Private Factory Acceptance sessions cannot be imported.");
    const configDir = claudeConfigDir(this.buildProviderEnv(launchEnv));
    const transcript = await claudeTranscriptPath({
      cwd: input.cwd,
      sessionId: input.providerHandleId,
      configDir,
    });
    if (!(await transcriptExists(transcript))) return;
    const signal = AbortSignal.timeout(15_000);
    const descriptor = await parseClaudeSessionDescriptor(transcript, new Date(0), signal, {
      expectedSessionId: input.providerHandleId,
    }).catch((error: unknown) => {
      if (!signal.aborted && !isExpectedClaudeImportFileError(error)) throw error;
      return null;
    });
    if (descriptor && isPrivateAcceptanceWorkspace(descriptor.cwd))
      throw new Error("Private Factory Acceptance sessions cannot be imported.");
  }

  readonly nativeGoalCommand = "/goal";

  /** The active `/goal` of a session in this account's config directory, read from its transcript. */
  async readNativeGoal(
    handle: AgentPersistenceHandle,
    launchEnv?: Record<string, string>,
  ): Promise<string | null> {
    const sessionId = handle.nativeHandle ?? handle.sessionId;
    if (!sessionId) return null;
    const { cwd } = coerceSessionMetadata(handle.metadata);
    const configDir = claudeConfigDir(this.buildProviderEnv(launchEnv));
    // One time limit covers finding the transcript, which may walk every project of the
    // account, and reading it to the end, so a slow walk or a stuck disk ends in an error
    // instead of holding the caller. The signal stops the read stream at the same moment.
    const signal = AbortSignal.timeout(CLAUDE_GOAL_READ_TIMEOUT_MS);
    return withTimeout(
      (async () =>
        readClaudeGoal(await claudeTranscriptPath({ cwd, sessionId, configDir }), signal))(),
      CLAUDE_GOAL_READ_TIMEOUT_MS,
      "Reading the Claude goal from the session transcript timed out",
    );
  }

  /**
   * Claude limit resets for a full sign-in account. They use the account's own claude.ai grant,
   * read the same way its usage is; the CLI keeps refreshing that grant on each turn.
   */
  async openResetCreditSession(): Promise<ClaudeResetCreditSession> {
    const env = this.runtimeSettings?.env;
    // Untrimmed: the usage fetcher keys its shared reset reading on the exact configured value.
    const configDir = env?.CLAUDE_CONFIG_DIR;
    const full = claudeSignInMode(env) === "full" && Boolean(configDir?.trim());
    return new ClaudeResetCreditSession({
      configDir: full && configDir ? configDir : null,
      readAccessToken: () => readClaudeAccessToken(configDir ?? ""),
      logger: this.logger,
    });
  }

  async openAccountLoginSession() {
    if (this.gateway) {
      throw new ClaudeGatewayError(
        "A model gateway account uses its key and has no Claude sign-in.",
      );
    }
    if (process.env.VORTEO_INSTALLATION_CLIENT_CONFIG)
      throw new Error("Connect Claude through the installation subscription controls.");
    const launch = await resolveClaudeProviderLaunch(this.runtimeSettings);
    const available = await checkProviderLaunchAvailable(launch);
    if (!available.resolvedPath)
      throw new Error("Install Claude Code on this host before signing in.");
    const env = createProviderEnv({ baseEnv: process.env, runtimeSettings: this.runtimeSettings });
    const scope = claudeConfigDir(env);
    await promises.mkdir(scope, { recursive: true, mode: 0o700 });
    // Web sign-in: the CLI stores and refreshes the OAuth grant for this config directory.
    if (claudeSignInMode(env) === "full")
      return new ClaudeLoginSession({
        executable: available.resolvedPath,
        args: launch.args,
        scope,
        runtimeSettings: this.runtimeSettings,
      });
    return new ClaudeSetupTokenLoginSession({
      executable: available.resolvedPath,
      args: launch.args,
      scope,
      runtimeSettings: this.runtimeSettings,
      saveToken: (token, signal) => claudeSetupTokenStore(scope).write(token, signal),
    });
  }

  /** A gateway account's catalog: its gateway's own model list, without the hidden ones. */
  private async gatewayCatalog(
    gateway: ClaudeGatewayAccount,
    force: boolean,
  ): Promise<ProviderCatalog> {
    const modes = claudeModeCatalog(this.buildProviderEnv());
    const address = this.runtimeSettings?.env?.ANTHROPIC_BASE_URL;
    if (!address || !gateway.source) throw new GatewayCatalogError("unreachable", null);
    const listed = await gateway.source.list(
      { id: gateway.accountId, address, plainHttp: gateway.plainHttp === true },
      { force },
    );
    if (listed.outcome === "ok") {
      return { models: this.gatewayModels(gateway, listed.models), ...modes };
    }
    throw new GatewayCatalogError(
      listed.outcome,
      listed.lastModels
        ? { models: this.gatewayModels(gateway, listed.lastModels), modes: modes.modes }
        : null,
    );
  }

  private gatewayModels(gateway: ClaudeGatewayAccount, ids: readonly string[]) {
    const hidden = new Set(gateway.hiddenModels ?? []);
    return ids
      .filter((id) => !hidden.has(id))
      .map((id) => this.resolveConfiguredModel({ provider: "claude", id, label: id }));
  }

  /** A gateway account is ready when its key is on this host for its address. */
  private async gatewayKeyPresent(gateway: ClaudeGatewayAccount): Promise<boolean> {
    const address = this.runtimeSettings?.env?.ANTHROPIC_BASE_URL;
    if (!address || !gateway.keys) return false;
    try {
      return (await gateway.keys.keyFor(gateway.accountId, address)).outcome === "ok";
    } catch {
      return false;
    }
  }

  /**
   * A gateway whose key is not on this host for its address reports `gateway_key_missing`, the
   * signal the coordinator uses to deliver the key again after a restore.
   */
  // KNOWN-LIMITATION(gateway-missing-key-status): a gateway without its key shows status "error" with gateway_key_missing, not "unavailable"; accepted because the error code is what tells the owner and the coordinator what to do, and isAvailable stays false so no thread starts; to close: let a snapshot entry be "unavailable" and still carry an errorCode, then show that.
  async unavailableReason(): Promise<Error | null> {
    const gateway = this.gateway;
    const address = this.runtimeSettings?.env?.ANTHROPIC_BASE_URL;
    if (!gateway || !address) return null;
    try {
      const found = gateway.keys ? await gateway.keys.keyFor(gateway.accountId, address) : null;
      return found?.outcome === "ok" ? null : new GatewayCatalogError("key_missing", null);
    } catch (error) {
      // A folder with the wrong owner or permissions is not a missing key; delivery cannot fix it.
      return error instanceof HostKeyStoreError
        ? new GatewayCatalogError("key_store_unusable", null)
        : null;
    }
  }

  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    // No Claude sign-in probe for a gateway: it would start Claude Code at the gateway's
    // address with the daemon's own credentials.
    if (this.gateway) return this.gatewayKeyPresent(this.gateway);
    const lifetime = this.shutdownController.signal;
    const probeSignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    probeSignal.throwIfAborted();
    const probe = this.checkAvailability(probeSignal);
    this.availabilityProbes.add(probe);
    try {
      return await probe;
    } finally {
      this.availabilityProbes.delete(probe);
    }
  }

  async shutdown(): Promise<void> {
    this.shutdownController.abort();
    await Promise.allSettled([...this.availabilityProbes, ...this.catalogRefreshes]);
    // An idle renewal ends its CLI itself once the lifetime ends; leave only after it has.
    await settleClaudeIdleRenewals();
  }

  private async checkAvailability(signal: AbortSignal): Promise<boolean> {
    const launch = await resolveClaudeProviderLaunch(this.runtimeSettings);
    signal.throwIfAborted();
    const availability = await checkProviderLaunchAvailable(launch);
    // Executable resolution can still be running when shutdown starts.
    signal.throwIfAborted();
    if (!availability.available) return false;
    await requireClaudeAuthentication({
      executable: availability.resolvedPath ?? launch.command,
      args: launch.args,
      runtimeSettings: this.runtimeSettings,
      signal,
    });
    return true;
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    if (this.gateway) {
      return {
        diagnostic: (await this.gatewayKeyPresent(this.gateway))
          ? "Model gateway account: its key is on this host for its address."
          : "Model gateway account: no key on this host for its address.",
      };
    }
    try {
      const launch = await resolveClaudeProviderLaunch(this.runtimeSettings);
      const availability = await checkProviderLaunchAvailable(launch);
      const env = createProviderEnv({ runtimeSettings: this.runtimeSettings });
      const setupToken = await readClaudeSetupToken(env);
      let auth: string | null = null;
      if (setupToken)
        auth =
          "Installation subscription credential saved. Account email is not exposed by setup-token.";
      // `claude auth status` is stopped after five seconds. Near expiry it could begin the
      // sign-in renewal and be stopped midway, which loses the renewed sign-in.
      else if (await claudeRenewalDue(env))
        auth =
          "Not checked: this sign-in is due for renewal, which happens when its next session starts.";
      else if (availability.available)
        auth = await resolveClaudeAuth(launch, availability, this.runtimeSettings);

      return {
        diagnostic: formatProviderDiagnostic("Claude Code", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: ["claude"],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability)),
          ...(auth ? [{ label: "Auth", value: auth }] : []),
        ]),
      };
    } catch (error) {
      return {
        diagnostic: formatProviderDiagnosticError("Claude Code", error),
      };
    }
  }

  private assertConfig(config: AgentSessionConfig): ClaudeAgentConfig {
    if (config.provider !== "claude") {
      throw new Error(`ClaudeAgentClient received config for provider '${config.provider}'`);
    }
    const model = config.model?.trim();
    const providerOptions =
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, config.providerOptions) ?? {};
    return {
      ...config,
      provider: "claude",
      model: model || undefined,
      providerOptions,
    };
  }
}

/** Same store order as the CLI: the account's own Keychain item on macOS, then its file. */
async function readClaudeAccessToken(configDir: string): Promise<string | null> {
  if (!configDir) return null;
  const token = (value: unknown): string | null => {
    const oauth = (value as { claudeAiOauth?: { accessToken?: unknown } } | null)?.claudeAiOauth;
    return typeof oauth?.accessToken === "string" && oauth.accessToken ? oauth.accessToken : null;
  };
  if (process.platform === "darwin") {
    const item = await readClaudeAccountKeychainCredentials(
      claudeKeychainServiceForConfigDir(configDir),
      claudeKeychainAccount(),
    );
    if (item !== null && item !== undefined) return token(item);
  }
  try {
    return token(
      JSON.parse(await promises.readFile(path.join(configDir, ".credentials.json"), "utf8")),
    );
  } catch {
    return null;
  }
}

async function resolveClaudeProviderLaunch(
  runtimeSettings?: ProviderRuntimeSettings,
): Promise<ResolvedProviderLaunch> {
  return resolveProviderLaunch({
    commandConfig: runtimeSettings?.command,
    defaultBinary: "claude",
    env: createProviderEnv({ runtimeSettings }),
    includeFallbackDirs: runtimeSettings?.env?.PATH === undefined,
  });
}

export async function resolveClaudeBinary(
  runtimeSettings?: ProviderRuntimeSettings,
): Promise<string> {
  const launch = await resolveClaudeProviderLaunch(runtimeSettings);
  const availability = await checkProviderLaunchAvailable(launch);
  if (availability.available) {
    return availability.resolvedPath ?? launch.command;
  }
  throw new Error(
    "Claude binary not found. Install Claude Code (https://github.com/anthropics/claude-code) and ensure it is available in your shell PATH.",
  );
}

// Executables already reported as launching without the prompt-record argument.
const executablesWithoutPromptSnapshotArg = new Set<string>();

/**
 * Claude Code's version for one executable, which may differ from the one the catalog probed:
 * a session host or a provider command can launch another installation. Null when it cannot be
 * determined, such as a wrapper that prints its own version. Output is reused as the catalog's
 * is (readVersionOutput): a changed file is seen at once, a version a shim selects within a
 * minute, and a failed run is retried on the next call. A hanging wrapper can therefore spend
 * its timeout again on a later launch, but one failed check cannot block recovery.
 */
export async function claudeExecutableVersion(
  executable: string,
  runtimeSettings?: ProviderRuntimeSettings,
): Promise<string | null> {
  let output: string;
  try {
    const { stdout, stderr } = await readVersionOutput(executable, ["--version"], {
      cwd: await getProviderProbeCwd(),
      ...createProviderEnvSpec({ runtimeSettings }),
      timeout: 5_000,
    });
    output = `${stdout}\n${stderr}`;
  } catch {
    return null;
  }
  const parsed = /\d+\.\d+\.\d+\s+\(Claude Code\)/i.test(output)
    ? parseClaudeCodeVersion(output)
    : null;
  return parsed ? parsed.join(".") : null;
}

export interface ClaudeCliSelection {
  source: "path";
  executable: string | null;
  version: string | null;
}

/** Which Claude Code executable this process resolves from PATH by default. */
export async function describeDefaultClaudeCli(): Promise<ClaudeCliSelection> {
  const launch = await resolveClaudeProviderLaunch();
  const { resolvedPath } = await checkProviderLaunchAvailable(launch);
  return {
    source: "path",
    executable: resolvedPath,
    version: resolvedPath ? await claudeExecutableVersion(resolvedPath) : null,
  };
}

export async function resolveClaudeCodeVersion(
  runtimeSettings?: ProviderRuntimeSettings,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const launch = await resolveClaudeProviderLaunch(runtimeSettings);
  signal?.throwIfAborted();
  const availability = await checkProviderLaunchAvailable(launch);
  signal?.throwIfAborted();
  if (!availability.available) {
    throw new Error("Claude binary not found while resolving Claude Code version");
  }
  const executable = availability.resolvedPath ?? launch.command;
  const { stdout, stderr } = await readVersionOutput(executable, [...launch.args, "--version"], {
    cwd: await getProviderProbeCwd(),
    ...createProviderEnvSpec({ runtimeSettings }),
    timeout: 5_000,
    signal,
  });
  // A wrapper command (the `command` provider setting) prints its own version here
  // instead of Claude Code's. Only trust output that identifies itself as Claude Code,
  // so a wrapper's version can't mis-gate models behind a minimumClaudeCodeVersion.
  const rawVersionOutput = `${stdout}\n${stderr}`;
  const version = /\d+\.\d+\.\d+\s+\(Claude Code\)/i.test(rawVersionOutput)
    ? parseClaudeCodeVersion(rawVersionOutput)
    : null;
  if (!version) {
    throw new Error("Unable to parse Claude Code version from --version output");
  }
  noteClaudeCodeVersion(version.join("."));
  return version.join(".");
}

async function resolveClaudeAuth(
  launch: ResolvedProviderLaunch,
  availability: { resolvedPath: string | null },
  runtimeSettings?: ProviderRuntimeSettings,
): Promise<string | null> {
  const run = async (
    executable: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string }> => {
    try {
      return await execCommand(executable, args, {
        cwd: await getProviderProbeCwd(),
        ...createProviderEnvSpec({ runtimeSettings }),
        timeout: 5_000,
      });
    } catch (error) {
      const err = toObjectRecord(error);
      const stdout = typeof err?.stdout === "string" ? err.stdout : "";
      const stderr = typeof err?.stderr === "string" ? err.stderr : "";
      const fallbackMessage = typeof err?.message === "string" ? err.message : "";
      return { stdout, stderr: stderr || fallbackMessage };
    }
  };

  try {
    const executable = availability.resolvedPath ?? launch.command;
    const result = await run(executable, [...launch.args, "auth", "status"]);

    const combined = [result.stdout, result.stderr]
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join("\n");
    return combined || null;
  } catch {
    return null;
  }
}

function extractContextWindowSize(
  modelUsage: unknown,
  modelId: string | null | undefined,
): number | undefined {
  const usageRecord = toObjectRecord(modelUsage);
  if (!usageRecord) {
    return undefined;
  }

  // modelUsage accumulates every model used in the session, including earlier turns
  // and subagents. Only the active model describes this turn's context capacity.
  const modelUsageEntry = modelId ? usageRecord[modelId] : undefined;
  const contextWindow = toObjectRecord(modelUsageEntry)?.contextWindow;
  return typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : undefined;
}

interface StreamRequestInputUsage {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

function readUsageCount(usage: Record<string, unknown>, key: string): number | undefined {
  const value = usage[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function readStreamRequestInputUsage(
  event: Record<string, unknown>,
): StreamRequestInputUsage | undefined {
  const usage = toObjectRecord(toObjectRecord(event.message)?.usage);
  if (!usage) {
    return undefined;
  }
  const inputTokens = readUsageCount(usage, "input_tokens");
  if (inputTokens === undefined) {
    return undefined;
  }
  return {
    inputTokens,
    cacheCreationInputTokens: readUsageCount(usage, "cache_creation_input_tokens") ?? 0,
    cacheReadInputTokens: readUsageCount(usage, "cache_read_input_tokens") ?? 0,
  };
}

/**
 * The input counters on `message_delta.usage` are cumulative whole-request totals and are
 * optional. Mirror the Anthropic SDK's MessageStream: a counter present on the delta replaces
 * the `message_start` value, a missing counter keeps it. Translating gateways report
 * `input_tokens: 0` on `message_start` and only know the real count by `message_delta`.
 */
function mergeStreamDeltaInputUsage(
  current: StreamRequestInputUsage,
  event: Record<string, unknown>,
): StreamRequestInputUsage {
  const usage = toObjectRecord(event.usage);
  if (!usage) {
    return current;
  }
  return {
    inputTokens: readUsageCount(usage, "input_tokens") ?? current.inputTokens,
    cacheCreationInputTokens:
      readUsageCount(usage, "cache_creation_input_tokens") ?? current.cacheCreationInputTokens,
    cacheReadInputTokens:
      readUsageCount(usage, "cache_read_input_tokens") ?? current.cacheReadInputTokens,
  };
}

function readStreamRequestOutputTokens(event: Record<string, unknown>): number | undefined {
  const outputTokens = toObjectRecord(event.usage)?.output_tokens;
  if (typeof outputTokens !== "number" || !Number.isFinite(outputTokens) || outputTokens < 0) {
    return undefined;
  }
  return outputTokens;
}

function readLastUsageIteration(usage: unknown): Record<string, unknown> | undefined {
  const iterations = toObjectRecord(usage)?.iterations;
  if (!Array.isArray(iterations)) {
    return undefined;
  }
  for (let index = iterations.length - 1; index >= 0; index -= 1) {
    const candidate = toObjectRecord(iterations[index]);
    if (candidate) {
      return candidate;
    }
  }
  return undefined;
}

function readUsageTokenTotal(usage: Record<string, unknown>): number | undefined {
  const usageWithCacheCreation = usage as typeof usage & {
    cache_creation_input_tokens?: unknown;
  };
  const inputTokens =
    typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)
      ? usage.input_tokens
      : 0;
  const cacheCreationInputTokens =
    typeof usageWithCacheCreation.cache_creation_input_tokens === "number" &&
    Number.isFinite(usageWithCacheCreation.cache_creation_input_tokens)
      ? usageWithCacheCreation.cache_creation_input_tokens
      : 0;
  const cacheReadInputTokens =
    typeof usage.cache_read_input_tokens === "number" &&
    Number.isFinite(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : 0;
  const outputTokens =
    typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens)
      ? usage.output_tokens
      : 0;
  const total = inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens;
  return total > 0 ? total : undefined;
}

function readActiveUsageTokens(usage: unknown): number | undefined {
  const activeUsage = readLastUsageIteration(usage);
  return activeUsage ? readUsageTokenTotal(activeUsage) : undefined;
}

function readLegacyResultUsageTokens(usage: unknown): number | undefined {
  const usageRecord = toObjectRecord(usage);
  return usageRecord ? readUsageTokenTotal(usageRecord) : undefined;
}

function isClaudeSubagentToolName(name: string | undefined): boolean {
  return name === "Task" || name === "Agent" || name === "Workflow";
}

function readClaudeParentToolUseId(message: SDKMessage): string | null {
  if (!("parent_tool_use_id" in message)) {
    return null;
  }
  // Claude Code's liveness tick for a tool still running after 30 s names that tool as its
  // parent, so a long main-thread call would otherwise read as a subagent.
  if (message.type === "tool_progress" && message.heartbeat === true) {
    return null;
  }
  const parentToolUseId = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof parentToolUseId === "string" && parentToolUseId.length > 0 ? parentToolUseId : null;
}

class ClaudeContextUsageState {
  private contextWindowMaxTokens: number | undefined;
  private streamRequestInputUsage: StreamRequestInputUsage | undefined;
  private streamRequestOutputTokens: number | undefined;
  private compactedContextWindowUsedTokens: number | undefined;
  private completedResultTurns = 0;

  constructor(initialContextWindowMaxTokens?: number) {
    this.contextWindowMaxTokens = initialContextWindowMaxTokens;
  }

  beginTurn(): void {
    this.streamRequestInputUsage = undefined;
    this.streamRequestOutputTokens = undefined;
    this.compactedContextWindowUsedTokens = undefined;
  }

  setInitialContextWindowMaxTokens(contextWindowMaxTokens: number | undefined): void {
    this.contextWindowMaxTokens = contextWindowMaxTokens;
  }

  recordModelUsage(modelUsage: unknown, modelId: string | null | undefined): number | undefined {
    const contextWindowMaxTokens = extractContextWindowSize(modelUsage, modelId);
    if (contextWindowMaxTokens !== undefined) {
      this.contextWindowMaxTokens = contextWindowMaxTokens;
    }
    return this.contextWindowMaxTokens;
  }

  buildStreamUsageEvent(event: unknown): AgentStreamEvent | null {
    const streamEvent = toObjectRecord(event);
    if (!streamEvent) {
      return null;
    }
    const eventType = readTrimmedString(streamEvent.type);
    if (eventType === "message_start") {
      const inputUsage = readStreamRequestInputUsage(streamEvent);
      if (!inputUsage) {
        return null;
      }
      this.streamRequestInputUsage = inputUsage;
      this.streamRequestOutputTokens = 0;
    } else if (eventType === "message_delta") {
      const outputTokens = readStreamRequestOutputTokens(streamEvent);
      if (typeof outputTokens !== "number") {
        return null;
      }
      this.streamRequestOutputTokens = outputTokens;
      if (this.streamRequestInputUsage) {
        this.streamRequestInputUsage = mergeStreamDeltaInputUsage(
          this.streamRequestInputUsage,
          streamEvent,
        );
      }
    } else {
      return null;
    }

    const usedTokens = this.streamUsedTokens();
    if (usedTokens === undefined) {
      return null;
    }
    return this.createUsageUpdatedEvent(usedTokens);
  }

  buildResultUsage(
    message: SDKResultMessage,
    modelId: string | null | undefined,
  ): AgentUsage | undefined {
    try {
      if (!message.usage) {
        return undefined;
      }
      const usage: AgentUsage = {
        inputTokens: message.usage.input_tokens,
        cachedInputTokens: message.usage.cache_read_input_tokens,
        outputTokens: message.usage.output_tokens,
        totalCostUsd: message.total_cost_usd,
      };

      const modelContextWindowMaxTokens = this.recordModelUsage(message.modelUsage, modelId);
      if (this.contextWindowMaxTokens !== undefined) {
        usage.contextWindowMaxTokens = this.contextWindowMaxTokens;
      } else if (modelContextWindowMaxTokens !== undefined) {
        usage.contextWindowMaxTokens = modelContextWindowMaxTokens;
      }

      const activeResultUsageTokens =
        readActiveUsageTokens(message.usage) ??
        (this.completedResultTurns === 0 ? readLegacyResultUsageTokens(message.usage) : undefined);
      const usedTokens =
        this.streamUsedTokens() ?? activeResultUsageTokens ?? this.compactedContextWindowUsedTokens;
      if (usedTokens !== undefined) {
        usage.contextWindowUsedTokens = usedTokens;
      }
      return usage;
    } finally {
      this.compactedContextWindowUsedTokens = undefined;
      this.completedResultTurns += 1;
    }
  }

  private streamUsedTokens(): number | undefined {
    const inputUsage = this.streamRequestInputUsage;
    if (!inputUsage || typeof this.streamRequestOutputTokens !== "number") {
      return undefined;
    }
    const usedTokens =
      inputUsage.inputTokens +
      inputUsage.cacheCreationInputTokens +
      inputUsage.cacheReadInputTokens +
      this.streamRequestOutputTokens;
    return usedTokens > 0 ? usedTokens : undefined;
  }

  private createUsageUpdatedEvent(contextWindowUsedTokens: number): AgentStreamEvent {
    const usage: AgentUsage = {
      contextWindowUsedTokens,
    };
    if (this.contextWindowMaxTokens !== undefined) {
      usage.contextWindowMaxTokens = this.contextWindowMaxTokens;
    }
    return {
      type: "usage_updated",
      provider: "claude",
      usage,
    };
  }

  buildCompactionUsageEvent(postTokens: number | undefined): AgentStreamEvent {
    this.streamRequestInputUsage = undefined;
    this.streamRequestOutputTokens = undefined;
    this.compactedContextWindowUsedTokens = postTokens;
    const usage: AgentUsage = {};
    if (this.contextWindowMaxTokens !== undefined) {
      usage.contextWindowMaxTokens = this.contextWindowMaxTokens;
    }
    if (postTokens !== undefined) {
      usage.contextWindowUsedTokens = postTokens;
    }
    return {
      type: "usage_updated",
      provider: "claude",
      usage,
    };
  }
}

class ClaudeAgentSession implements AgentSession {
  readonly provider = "claude" as const;
  /** Claude reports each message it starts or cancels, so an accepted steer can be confirmed. */
  readonly reportsSteerSettlement = true;
  readonly capabilities = CLAUDE_CAPABILITIES;

  private readonly config: ClaudeAgentConfig;
  private readonly launchEnv?: Record<string, string>;
  private readonly agentId?: string;
  private readonly defaults?: { agents?: Record<string, AgentDefinition> };
  /** Changes only when the account is upgraded from a setup token to full sign-in. */
  private runtimeSettings?: ProviderRuntimeSettings;
  private readonly paseoHome?: string;
  private readonly persistSession?: boolean;
  private readonly logger: Logger;
  private readonly queryFactory?: ClaudeQueryFactory;
  private readonly autoAnswerSetting?: AutoAnswerSetting;
  private readonly resolveBinary: () => Promise<string>;
  private readonly binaryAcceptsPromptSnapshotArg: (executable: string) => Promise<boolean>;
  private query: Query | null = null;
  private reviewHandshake: Promise<void> | null = null;
  private readonly runtimeSafety = new ClaudeRuntimeSafety();
  private processingSdkMessages = 0;
  private readonly gateway?: ClaudeGatewayAccount;
  private harnessEnvironment: Record<string, string>;
  private readonly usageSessionKey = randomUUID();
  private childProcess: ChildProcess | null = null;
  /** When the current childProcess started; read only while that child is still current. */
  private childStartedAt: number | null = null;
  private closePromise: Promise<void> | null = null;
  private input: AsyncMessageInput<SDKUserMessage> | null = null;
  /** The exact SDK query/input pair that owns the current foreground turn. */
  private activeForegroundQuery: Query | null = null;
  private activeForegroundInput: AsyncMessageInput<SDKUserMessage> | null = null;
  /**
   * Messages pushed into the live SDK input (steers, and a foreground turn's own prompt) whose
   * command_lifecycle has not reached "started". Interrupting has to withdraw them, or the SDK
   * dequeues one and resumes the turn we just stopped. SDK user UUIDs are provider-private; never
   * let them escape the adapter boundary.
   */
  private readonly unstartedMessageUuids = new Set<string>();
  /**
   * Steers whose caller asked to hear what became of them, by SDK message UUID. The value is the
   * caller's own message ID, the only name that leaves the adapter.
   */
  private readonly settlementClientIds = new Map<string, string>();
  /** The owner's mark, as the manager last told this session. Never read from the configuration. */
  private deleteCheckOff: DeleteCheckOff | null = null;
  private readonly hookAsks = new HookAskReader();
  /** Set while a close asks Claude to give back the messages it has not read. */
  private takingBackUnread = false;
  /** Human steers whose text has not reached Claude yet and therefore supersede blocking cards. */
  private readonly permissionClearingSteerUuids = new Set<string>();
  private claudeSessionId: string | null;
  private persistence: AgentPersistenceHandle | null;
  private currentMode: PermissionMode;
  /** Automatic answers to removal prompts in the current turn, so a loop shows (#659). */
  private autoAnswersThisTurn = 0;
  // When this thread's automatic answers happened, for the rolling bound; survives turns.
  private autoAnswerTimes: number[] = [];
  private planResumeMode: PermissionMode | null = null;
  private availableModes: AgentMode[] = DEFAULT_MODES;
  private toolUseCache = new Map<string, ToolUseCacheEntry>();
  private toolUseIndexToId = new Map<number, string>();
  private toolUseInputBuffers = new Map<string, string>();
  private subagentHandbackIds = new Set<string>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private activeForegroundTurnId: string | null = null;
  private autonomousTurn: AutonomousTurnState | null = null;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly timelineAssembler = new TimelineAssembler();
  private readonly taskState = new ClaudeTaskState();
  private readonly taskProtocolSource = new ClaudeTaskProtocolSource({
    getToolInput: (toolUseId) => this.toolUseCache.get(toolUseId)?.input ?? null,
    readWorkflowResult: readClaudeWorkflowResultFile,
  });
  private readonly backgroundWork = new ClaudeBackgroundWork({
    getToolCall: (toolUseId) => {
      const call = this.toolUseCache.get(toolUseId);
      if (!call) return null;
      const input = call.input ?? (call.commandText ? { command: call.commandText } : null);
      return { name: call.name, input };
    },
    resolveOwnerSubagentId: (taskId, toolUseId) =>
      this.taskProtocolSource.resolveTaskOwner(taskId, toolUseId),
  });
  /**
   * Subagent tool calls Claude has already answered while the child still runs, with the input
   * they were launched with and the turn that answered them. A background child is answered at
   * launch and streams its frames afterwards.
   */
  private readonly settledSubagentToolCalls = new Map<
    string,
    {
      item: Extract<AgentTimelineItem, { type: "tool_call" }>;
      input: AgentMetadata | null;
      turnId: string | null;
    }
  >();
  private readonly sidechainTracker = new ClaudeSidechainTracker({
    getToolInput: (toolUseId) =>
      this.toolUseCache.get(toolUseId)?.input ??
      this.settledSubagentToolCalls.get(toolUseId)?.input ??
      null,
    // Releases that predate the task protocol announce nothing, so the tracker keeps deriving
    // identity and status from frames for them. Detecting the capability beats comparing version
    // strings: it reacts to what this session actually does.
    isDescriptorOwnedElsewhere: () => this.taskProtocolSource.isActive,
    // A background child streams its frames after Claude has already answered the call, so its
    // card is rebuilt from the settled call: a running one would replace the settled, labeled card.
    // Late card updates retain the turn that answered the call.
    needsSyntheticParentToolCard: (toolUseId) =>
      (this.toolUseCache.has(toolUseId) || this.settledSubagentToolCalls.has(toolUseId)) &&
      this.taskProtocolSource.needsSyntheticParentToolCard(toolUseId),
    getSettledParentToolCall: (toolUseId) => this.settledSubagentToolCalls.get(toolUseId)?.item,
  });
  private persistedHistory: PersistedTimelineEntry[] = [];
  private persistedProviderSubagentEvents: Extract<
    AgentStreamEvent,
    { type: "provider_subagent" }
  >[] = [];
  private historyPending = false;
  // Readiness never rejects; history/rebind failures are logged at their owning boundary.
  private historyReady: Promise<void> | null = null;
  private historySessionId: string | null = null;
  private replayingHistory = false;
  private turnState: TurnState = "idle";
  private nextTurnOrdinal = 1;
  private cancelCurrentTurn: (() => void) | null = null;
  private cachedRuntimeInfo: AgentRuntimeInfo | null = null;
  private lastOptionsModel: string | null = null;
  private lastRuntimeModel: string | null = null;
  private compacting = false;
  /** Claude reported the compaction finished; `compacting` stays set until its summary arrives. */
  private compactionFinished = false;
  private compactionMarkerOpen = false;
  private readonly pendingCompactionInspections = new Map<
    string,
    Extract<AgentTimelineItem, { type: "compaction" }>
  >();
  private queryPumpPromise: Promise<void> | null = null;
  private queryRestartNeeded = false;
  /** Skills changed; the CLI restarts at a turn start where that loses no background work. */
  private skillRestartPending = false;
  private querySkillSnapshot: ReturnType<typeof sessionSkillSnapshot>;
  private queryCredentialDigest: string | null = null;
  private pendingInterruptAbort = false;
  /**
   * Whether Claude's main session is inside one of its own turns: set by system/init and by a
   * pushed message's command_lifecycle "started" (/compact works for seconds before its init),
   * cleared by the turn's result or an idle session state. See observeMainTurnBracket.
   */
  private mainTurnInFlight = false;
  private foregroundHasVisibleActivity = false;
  private activeTurnHasAssistantText = false;
  private activeTurnToolCalls = 0;
  /** Set when Claude rejects this turn for a usage limit; consumed by the turn's result. */
  private activeTurnUsageLimit: (UsageLimitReport & { stopped?: boolean }) | null = null;
  /** Claude Code tagged a reply in the active turn as an authentication failure. */
  private activeTurnSignInRejected = false;
  /**
   * The reply Claude Code writes when a turn stops on an API error ("You've hit your session
   * limit", "API Error: 529 ..."), held back until the result says whether the turn failed: a
   * failed turn shows the same text as its error, so showing both would repeat it.
   */
  private withheldErrorReply: AgentTimelineItem[] = [];
  private readonly contextUsage: ClaudeContextUsageState;
  private userMessageIds: string[] = [];
  private readonly emittedUserMessageIds = new Set<string>();
  private readonly rewindTurnAnchors: ClaudeRewindTurnAnchor[] = [];
  private readonly rewindSdk: ClaudeRewindSdk;
  private pendingFreshSessionId: string | null = null;
  private readonly protectedNativeIds = new Set<string>();
  private recentStderr = "";
  private closed = false;

  constructor(config: ClaudeAgentConfig, options: ClaudeAgentSessionOptions) {
    this.config = config;
    // A saved thread opens even at a level its model has since lost; its next start replaces it.
    if (!options.handle) {
      assertClaudeThinkingOptionSupported(config.model, config.thinkingOptionId);
    }
    this.launchEnv = options.launchEnv;
    this.agentId = options.agentId;
    this.defaults = options.defaults;
    this.runtimeSettings = options.runtimeSettings;
    this.paseoHome = options.paseoHome;
    this.harnessEnvironment = this.buildSdkEnv();
    this.persistSession = options.persistSession;
    this.logger = privateAcceptanceLogger(options.logger, config.cwd, { agentId: this.agentId });
    this.queryFactory = options.queryFactory;
    this.autoAnswerSetting = options.autoAnswerSetting;
    this.resolveBinary = options.resolveBinary;
    this.binaryAcceptsPromptSnapshotArg = options.binaryAcceptsPromptSnapshotArg;
    this.gateway = options.gateway;
    this.rewindSdk = options.rewindSdk ?? realClaudeRewindSdk;
    this.contextUsage = new ClaudeContextUsageState(
      getClaudeContextWindowMaxTokens(this.config.model),
    );
    const handle = options.handle;

    if (handle) {
      if (!handle.sessionId) {
        throw new Error("Cannot resume: persistence handle has no sessionId");
      }
      this.claudeSessionId = handle.sessionId;
      this.persistence = handle;
      this.historySessionId = handle.sessionId;
    } else {
      this.claudeSessionId = null;
      this.persistence = null;
    }

    // Validate mode if provided
    if (config.modeId && !VALID_CLAUDE_MODES.has(config.modeId)) {
      const validModesList = Array.from(VALID_CLAUDE_MODES).join(", ");
      throw new Error(
        `Invalid mode '${config.modeId}' for Claude provider. Valid modes: ${validModesList}`,
      );
    }

    this.currentMode = isPermissionMode(config.modeId) ? config.modeId : "default";
    if (config.factoryReviewHead && this.currentMode !== "plan")
      throw new Error("The Factory Reviewer must start in Claude plan mode.");
    // A held thread always starts in the mode it was brought in with, whatever is stored or passed.
    if (config.importHold && isPermissionMode(config.importHold.modeId)) {
      this.currentMode = config.importHold.modeId;
    }
    if (config.toolAccess === "none" && !TOOL_LESS_PERMISSION_MODES.has(this.currentMode)) {
      this.currentMode = "default";
    }
    if (this.currentMode !== "plan") {
      this.planResumeMode = this.currentMode;
    }
  }

  liftImportHold(lifted: ImportHoldLifted): void {
    delete this.config.importHold;
    this.config.importHoldLifted = lifted;
  }

  async setDeleteCheckOff(mark: DeleteCheckOff | null): Promise<void> {
    if (mark && this.currentMode !== DELETE_CHECK_MODE)
      throw new Error("The delete check can be off only in Bypass mode.");
    this.deleteCheckOff = mark;
  }

  /** Any other mode ends the owner's mark; a later return to Bypass is the ordinary one. */
  private endDeleteCheckOffOutsideBypass(): void {
    if (this.currentMode !== DELETE_CHECK_MODE) this.deleteCheckOff = null;
  }

  get id(): string | null {
    return this.claudeSessionId;
  }

  get features(): AgentFeature[] {
    return buildClaudeFeatures({
      modelId: this.config.model,
      fastModeEnabled: this.config.featureValues?.fast_mode === true,
      chromeAvailable: isClaudeChromeBridgeInstalled(),
      chromeEnabled: this.chromeIntegrationEnabled(),
    });
  }

  /**
   * Claude's /context breakdown, read on demand. Upstream stopped reading it after every turn
   * because each read costs a request (#1701), so clients ask only while the details are open.
   * Null when no query is running yet.
   */
  async getContextBreakdown(): Promise<AgentContextBreakdown | null> {
    const activeQuery = this.query;
    if (!activeQuery) return null;
    const usage = await withTimeout(
      activeQuery.getContextUsage(),
      10_000,
      "Claude did not report its context usage in time",
    );
    return toContextBreakdown(usage, new Date());
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    if (this.cachedRuntimeInfo) {
      return { ...this.cachedRuntimeInfo };
    }
    const info: AgentRuntimeInfo = {
      provider: "claude",
      sessionId: this.claudeSessionId,
      model: this.lastOptionsModel ?? this.config.model ?? null,
      modeId: this.currentMode ?? null,
      ...(this.lastRuntimeModel
        ? {
            extra: {
              runtimeModel: this.lastRuntimeModel,
            },
          }
        : {}),
    };
    this.cachedRuntimeInfo = info;
    return { ...info };
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    const result = await runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.claudeSessionId ?? "",
      reduceFinalText: appendOrReplaceGrowingAssistantMessage,
    });

    this.cachedRuntimeInfo = {
      provider: "claude",
      sessionId: this.claudeSessionId,
      model: this.lastOptionsModel,
      modeId: this.currentMode ?? null,
    };

    if (!this.claudeSessionId) {
      throw new Error("Session ID not set after run completed");
    }

    return result;
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    this.autoAnswersThisTurn = 0;
    await this.ensureHistoryReady();
    if (this.closed) {
      throw new Error("Claude session is closed");
    }
    if (this.activeForegroundTurnId) {
      throw new Error("A foreground turn is already active");
    }

    await this.prepareSkillsForTurn();
    const slashCommand = this.resolveSlashCommandInvocation(prompt);
    if (this.config.factoryReviewHead) {
      if (slashCommand) throw new Error("The Factory Reviewer cannot use slash commands.");
      await verifyFactoryReviewCheckout(this.config.cwd, this.config.factoryReviewHead);
    }
    if (slashCommand?.commandName === REWIND_COMMAND_NAME) {
      const turnId = this.createTurnId("foreground");
      this.activeForegroundTurnId = turnId;
      this.transitionTurnState("foreground", "rewind command");
      void this.executeRewindTurn(turnId, slashCommand);
      return { turnId };
    }

    if (this.autonomousTurn) {
      this.completeAutonomousTurn();
    }

    const sdkMessage = this.toSdkUserMessage(prompt);
    const sdkUserMessageId =
      typeof sdkMessage.uuid === "string" && sdkMessage.uuid.length > 0 ? sdkMessage.uuid : null;
    this.rememberRewindUserAnchor(sdkUserMessageId);
    const turnId = this.createTurnId("foreground");
    this.activeForegroundTurnId = turnId;
    this.foregroundHasVisibleActivity = false;
    this.activeTurnHasAssistantText = false;
    this.activeTurnToolCalls = 0;
    this.activeTurnUsageLimit = null;
    this.activeTurnSignInRejected = false;
    this.withheldErrorReply = [];
    this.contextUsage.beginTurn();
    this.transitionTurnState("foreground", "foreground turn started");
    this.clearRecentStderr();
    if (sdkUserMessageId) this.unstartedMessageUuids.add(sdkUserMessageId);

    let cancelIssued = false;
    const requestCancel = () => {
      if (cancelIssued) {
        return;
      }
      cancelIssued = true;
      if (this.cancelCurrentTurn === requestCancel) {
        this.cancelCurrentTurn = null;
      }
      // Whether Claude has this message in hand. A late idle from the previous turn can clear
      // mainTurnInFlight after Claude started it, so the message's own lifecycle counts too.
      const claudeStartedTurn =
        this.mainTurnInFlight ||
        (sdkUserMessageId !== null && !this.unstartedMessageUuids.has(sdkUserMessageId));
      this.rejectAllPendingPermissions(new Error("Permission request canceled"));
      this.finishForegroundTurn({
        type: "turn_canceled",
        provider: "claude",
        reason: "Interrupted",
      });
      void this.interruptActiveTurn(claudeStartedTurn).catch((error) => {
        this.logger.warn({ err: error }, "Failed to interrupt during cancel");
      });
    };
    this.cancelCurrentTurn = requestCancel;

    this.notifySubscribers({ type: "turn_started", provider: "claude" });

    try {
      await this.ensureQuery();
      if (cancelIssued) {
        // Stopped while Claude was still starting up: withdrawn by never sending it.
        if (sdkUserMessageId) this.unstartedMessageUuids.delete(sdkUserMessageId);
        return { turnId };
      }
      if (!this.input) {
        throw new Error("Claude session input stream not initialized");
      }
      this.activeForegroundQuery = this.query;
      this.activeForegroundInput = this.input;
      this.startQueryPump();
      this.input.push(sdkMessage);
      setTimeout(() => {
        if (this.activeForegroundTurnId === turnId) {
          void this.emitSubmittedUserMessage(sdkMessage, turnId, options?.clientMessageId).catch(
            (error: unknown) => {
              this.logger.warn({ err: error }, "Failed to emit submitted Claude message");
            },
          );
        }
      }, 0);
    } catch (error) {
      if (sdkUserMessageId) this.unstartedMessageUuids.delete(sdkUserMessageId);
      this.finishForegroundTurn(
        this.buildTurnFailedEvent(error instanceof Error ? error.message : "Claude stream failed"),
      );
    }

    return { turnId };
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    if (this.resolveSlashCommandInvocation(prompt)) {
      return { status: "unavailable" };
    }
    const activeTurnId = this.activeForegroundTurnId ?? this.autonomousTurn?.id;
    if (
      // A close has already listed the unread messages it takes back; a later one would be missed.
      this.closed ||
      (this.compacting && !this.compactionFinished) ||
      activeTurnId !== options.expectedTurnId
    ) {
      return { status: "unavailable" };
    }

    // Capture both ends of the live SDK stream before creating or delivering the message. There
    // is deliberately no await below: a finished A cannot make this input point at a later B.
    const query = this.activeForegroundQuery;
    const input = this.activeForegroundInput;
    if (!query || !input || this.query !== query || this.input !== input) {
      return { status: "unavailable" };
    }
    const message = this.toSdkUserMessage(prompt);
    message.priority = "next";
    if (
      (this.activeForegroundTurnId ?? this.autonomousTurn?.id) !== options.expectedTurnId ||
      this.activeForegroundQuery !== query ||
      this.activeForegroundInput !== input ||
      this.query !== query ||
      this.input !== input
    ) {
      return { status: "unavailable" };
    }
    this.enqueueSteer(input, message, options.clearPendingPermissions === true);
    this.rememberSettlementRequest(message.uuid, options);
    return { status: "accepted", ...(message.uuid ? { providerMessageId: message.uuid } : {}) };
  }

  private rememberSettlementRequest(
    uuid: string | undefined,
    options: SteerActiveTurnOptions,
  ): void {
    if (uuid && options.reportSettlement && options.clientMessageId)
      this.settlementClientIds.set(uuid, options.clientMessageId);
  }

  private enqueueSteer(
    input: AsyncMessageInput<SDKUserMessage>,
    message: SDKUserMessage,
    clearPendingPermissions: boolean,
  ): void {
    const uuid = message.uuid;
    if (uuid) this.unstartedMessageUuids.add(uuid);
    if (uuid && clearPendingPermissions) {
      this.permissionClearingSteerUuids.add(uuid);
    }
    try {
      input.push(message);
      if (clearPendingPermissions) {
        this.denyPendingPermissionsSupersededBySteer();
      }
    } catch (error) {
      if (uuid) {
        this.unstartedMessageUuids.delete(uuid);
        this.permissionClearingSteerUuids.delete(uuid);
      }
      throw error;
    }
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async interrupt(): Promise<void> {
    if (this.cancelCurrentTurn) {
      this.cancelCurrentTurn();
      return;
    }

    if (this.autonomousTurn) {
      this.flushPendingToolCalls();
      this.completeAutonomousTurn();
    }

    await this.interruptActiveTurn();
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    await this.ensureHistoryReady();
    if (
      !this.historyPending ||
      (this.persistedHistory.length === 0 && this.persistedProviderSubagentEvents.length === 0)
    ) {
      return;
    }
    const history = this.persistedHistory;
    const providerSubagentEvents = this.persistedProviderSubagentEvents;
    this.persistedHistory = [];
    this.persistedProviderSubagentEvents = [];
    this.historyPending = false;
    let replayed = 0;
    for (const entry of history) {
      if (++replayed % 32 === 0) await setImmediate();
      yield {
        type: "timeline",
        item: entry.item,
        provider: "claude",
        timestamp: entry.timestamp,
      };
    }
    yield* providerSubagentEvents;
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return this.availableModes;
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentMode ?? null;
  }

  async setMode(modeId: string): Promise<void> {
    // Validate mode
    if (!VALID_CLAUDE_MODES.has(modeId)) {
      const validModesList = Array.from(VALID_CLAUDE_MODES).join(", ");
      throw new Error(
        `Invalid mode '${modeId}' for Claude provider. Valid modes: ${validModesList}`,
      );
    }

    const normalized = isPermissionMode(modeId) ? modeId : "default";
    if (this.config.factoryReviewHead && normalized !== "plan")
      throw new Error("The Factory Reviewer cannot leave Claude plan mode.");
    // Covers the provider's own mode changes too, such as approving a plan switching modes.
    assertImportHoldMode(this.config, normalized);
    if (this.config.toolAccess === "none" && !TOOL_LESS_PERMISSION_MODES.has(normalized)) {
      throw new Error(`A thread without tools cannot use the '${modeId}' mode.`);
    }
    assertClaudeModeCanRun(normalized, this.harnessEnvironment);
    const previousMode = this.currentMode;
    const previousQuery = this.query;
    const activeQuery = await this.ensureQuery(normalized);
    try {
      await activeQuery.setPermissionMode(normalized);
    } catch (error) {
      // The query was launched in the rejected mode; relaunch in the current mode next time.
      if (activeQuery !== previousQuery) this.queryRestartNeeded = true;
      throw error;
    }
    if (normalized === "plan") {
      if (previousMode !== "plan") {
        this.planResumeMode = previousMode;
      }
    } else {
      this.planResumeMode = normalized;
    }
    this.currentMode = normalized;
    this.endDeleteCheckOffOutsideBypass();
  }

  async setModel(modelId: string | null): Promise<void> {
    const normalizedModelId =
      typeof modelId === "string" && modelId.trim().length > 0 ? modelId.trim() : null;
    const activeQuery = await this.ensureQuery();
    await activeQuery.setModel(normalizedModelId ?? undefined);
    this.config.model = normalizedModelId ?? undefined;
    this.reconcileThinkingOptionForModel(normalizedModelId);
    if (!claudeModelSupportsFastMode(this.config.model) && this.config.featureValues?.fast_mode) {
      await this.applyFastModeFeature(false, activeQuery);
    }
    this.contextUsage.setInitialContextWindowMaxTokens(
      getClaudeContextWindowMaxTokens(this.config.model),
    );
    this.lastOptionsModel = normalizedModelId ?? this.lastOptionsModel;
    this.lastRuntimeModel = null;
    this.cachedRuntimeInfo = null;
    // Model change affects persistence metadata, so invalidate cached handle.
    this.persistence = null;
  }

  private reconcileThinkingOptionForModel(modelId: string | null): void {
    const thinkingOptionId = this.config.thinkingOptionId;
    if (thinkingOptionId !== CLAUDE_DISABLED_THINKING_OPTION_ID) {
      return;
    }

    const resolution = resolveClaudeDisabledThinkingForModel(modelId);
    if (resolution.supported) {
      return;
    }

    this.config.thinkingOptionId = resolution.fallbackThinkingOptionId;
    if (this.query) this.queryRestartNeeded = true;
    this.pushEvent({
      type: "thinking_option_changed",
      provider: "claude",
      thinkingOptionId: this.config.thinkingOptionId ?? null,
    });
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void | AgentProviderNotice> {
    const normalizedThinkingOptionId =
      typeof thinkingOptionId === "string" && thinkingOptionId.trim().length > 0
        ? thinkingOptionId
        : null;

    if (!normalizedThinkingOptionId || normalizedThinkingOptionId === "default") {
      this.config.thinkingOptionId = undefined;
    } else if (isClaudeThinkingOption(normalizedThinkingOptionId)) {
      assertClaudeThinkingOptionSupported(this.config.model, normalizedThinkingOptionId);
      this.config.thinkingOptionId = normalizedThinkingOptionId;
    } else {
      throw new Error(`Unknown thinking option: ${normalizedThinkingOptionId}`);
    }
    this.queryRestartNeeded = true;
    if (this.activeForegroundTurnId || this.autonomousTurn) {
      return THINKING_APPLIES_NEXT_TURN_NOTICE;
    }
  }

  async setFeature(featureId: string, value: unknown): Promise<void> {
    if (featureId === CLAUDE_CHROME_FEATURE_ID) {
      this.applyChromeFeature(Boolean(value));
      return;
    }
    if (featureId !== "fast_mode") {
      throw new Error(`Unknown Claude feature: ${featureId}`);
    }

    const enabled = Boolean(value);
    if (enabled && !claudeModelSupportsFastMode(this.config.model)) {
      throw new Error(
        `Claude fast mode is not available for model '${this.config.model ?? "default"}'`,
      );
    }

    await this.applyFastModeFeature(enabled);
  }

  // `--chrome` is a launch flag, so the change takes effect when the next turn starts a new CLI
  // process. The session ID is preserved, so the conversation continues.
  private applyChromeFeature(enabled: boolean): void {
    if (enabled && !isClaudeChromeBridgeInstalled()) {
      throw new Error(
        "Claude in Chrome is not set up on this machine. Install the extension and run `claude --chrome` once.",
      );
    }
    if (this.chromeIntegrationEnabled() === enabled) return;
    this.config.featureValues = {
      ...this.config.featureValues,
      [CLAUDE_CHROME_FEATURE_ID]: enabled,
    };
    this.queryRestartNeeded = true;
    this.cachedRuntimeInfo = null;
  }

  private chromeIntegrationEnabled(): boolean {
    return this.config.featureValues?.[CLAUDE_CHROME_FEATURE_ID] === true;
  }

  /**
   * Claude reads its skill folders and the skill allow-list, which the SDK passes as `Skill(name)`
   * launch rules, when its CLI starts. Changed skills therefore take effect in a new CLI process
   * with the same session ID, like the Chrome flag. The refreshed selection is checked from the
   * next turn on; the process restarts at the first turn start that stops no background work.
   */
  async refreshSkills(selection: SkillSnapshot | null): Promise<void> {
    this.assertOpen();
    if (this.config.toolAccess === "none") return;
    if (selection) replaceSessionSkillSnapshot(this.config, selection);
    this.skillRestartPending = true;
  }

  private async prepareSkillsForTurn(): Promise<void> {
    const beforeVerify = sessionSkillSnapshot(this.config);
    await this.verifySessionSkills();
    const afterVerify = sessionSkillSnapshot(this.config);
    if (
      this.query &&
      afterVerify !== this.querySkillSnapshot &&
      (afterVerify !== beforeVerify || !this.skillRestartPending)
    ) {
      this.queryRestartNeeded = true;
    }
    await this.restartForChangedSkills();
  }

  private async restartForChangedSkills(): Promise<void> {
    if (!this.skillRestartPending) return;
    if (!this.query) {
      // The next CLI starts with the current skills anyway.
      this.skillRestartPending = false;
      return;
    }
    if (!(await this.canStopRuntime())) return;
    this.skillRestartPending = false;
    this.queryRestartNeeded = true;
  }

  private applyChromeLaunchArg(options: ClaudeOptions): void {
    if (!this.chromeIntegrationEnabled() || !isClaudeChromeBridgeInstalled()) return;
    // A null value passes the bare `--chrome` flag to the Claude CLI.
    options.extraArgs = { ...options.extraArgs, chrome: null };
  }

  private async applyFastModeFeature(enabled: boolean, query?: Query): Promise<void> {
    this.config.featureValues = {
      ...this.config.featureValues,
      fast_mode: enabled,
    };
    const activeQuery = query ?? this.query;
    if (activeQuery) {
      await activeQuery.applyFlagSettings({ fastMode: enabled });
    }
    this.cachedRuntimeInfo = null;
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return Array.from(this.pendingPermissions.values()).map((entry) => entry.request);
  }

  /**
   * Settle the original call immediately, before waiting for the SDK tool result.
   * Plan resolution must use the native call ID so it cannot move past a follow-up.
   */
  private recordDeniedPermissionTimeline(
    request: AgentPermissionRequest,
    response: Extract<AgentPermissionResponse, { behavior: "deny" }>,
  ): void {
    if (request.kind === "tool") {
      this.pushToolCall(
        mapClaudeFailedToolCall({
          name: request.name,
          callId:
            (typeof request.metadata?.toolUseId === "string" ? request.metadata.toolUseId : null) ??
            request.id,
          input: request.input ?? null,
          output: null,
          error: { message: response.message ?? "Permission denied" },
        }),
      );
      return;
    }
    if (request.kind === "plan") {
      this.pushToolCall(
        mapClaudeFailedToolCall({
          name: "ExitPlanMode",
          callId: this.planToolCallId(request),
          input: request.input,
          error: response.message ?? "Permission denied",
          metadata: { actionId: response.selectedActionId ?? "reject" },
        }),
      );
    }
  }

  private planToolCallId(request: AgentPermissionRequest): string {
    return typeof request.metadata?.toolUseId === "string"
      ? request.metadata.toolUseId
      : request.id;
  }

  private resolveDeniedPermission(
    request: AgentPermissionRequest,
    response: Extract<AgentPermissionResponse, { behavior: "deny" }>,
  ): PermissionResult {
    this.recordDeniedPermissionTimeline(request, response);
    this.pushEvent({
      type: "permission_resolved",
      provider: "claude",
      requestId: request.id,
      resolution: response,
    });
    return {
      behavior: "deny",
      message: response.message ?? "Permission request denied",
      interrupt: response.interrupt,
    };
  }

  private denyPendingPermissionsSupersededBySteer(): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      pending.cleanup?.();
      pending.resolve(
        this.resolveDeniedPermission(pending.request, {
          behavior: "deny",
          message: STEER_SUPERSEDED_PERMISSION_MESSAGE,
        }),
      );
    }
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    // Before the delete below, so a rejected answer leaves the request pending
    // and answerable rather than consuming it for nothing. AgentManager only
    // drops its own copy once this resolves, so both maps survive the throw.
    assertClaudeQuestionAnswerDeliverable(pending.request, response);

    this.pendingPermissions.delete(requestId);
    pending.cleanup?.();

    if (response.behavior === "allow") {
      if (pending.request.kind === "plan") {
        const selectedActionId = response.selectedActionId;
        const resumeMode = this.planResumeMode;
        const shouldResumePriorMode =
          selectedActionId === "implement_resume" &&
          (resumeMode === "bypassPermissions" || resumeMode === "auto");
        const targetMode: PermissionMode = shouldResumePriorMode ? resumeMode : "acceptEdits";
        await this.setMode(targetMode);
        this.pushToolCall(
          mapClaudeCompletedToolCall({
            name: "ExitPlanMode",
            callId: this.planToolCallId(pending.request),
            input: pending.request.input ?? null,
            output: {
              approved: true,
              actionId: selectedActionId ?? "implement",
            },
          }),
        );
      }
      const updatedInput =
        pending.request.kind === "question"
          ? normalizeClaudeAskUserQuestionUpdatedInput(
              response.updatedInput,
              pending.request.input ?? undefined,
            )
          : (response.updatedInput ?? pending.request.input ?? {});
      const result: PermissionResult = {
        behavior: "allow",
        updatedInput,
        updatedPermissions: this.normalizePermissionUpdates(response.updatedPermissions),
      };
      pending.resolve(result);
    } else {
      pending.resolve(this.resolveDeniedPermission(pending.request, response));
      return;
    }

    this.pushEvent({
      type: "permission_resolved",
      provider: "claude",
      requestId,
      resolution: response,
    });
  }

  describePersistence(): AgentPersistenceHandle | null {
    if (this.persistence) {
      return this.persistence;
    }
    if (!this.claudeSessionId) {
      return null;
    }
    const { providerOptions: _providerOptions, ...persistedConfig } = this.config;
    this.persistence = {
      provider: "claude",
      sessionId: this.claudeSessionId,
      nativeHandle: this.claudeSessionId,
      metadata: { ...persistedConfig },
    };
    return this.persistence;
  }

  async canStopRuntime(): Promise<boolean> {
    return (
      !this.activeForegroundTurnId &&
      !this.autonomousTurn &&
      !this.mainTurnInFlight &&
      this.unstartedMessageUuids.size === 0 &&
      this.pendingPermissions.size === 0 &&
      this.processingSdkMessages === 0 &&
      !this.isProviderSettling() &&
      this.runtimeSafety.canStopRuntime()
    );
  }

  /**
   * True while the current CLI is young: it may be refreshing the sign-in, and stopping it then
   * can lose the rotated token.
   */
  isProviderSettling(): boolean {
    if (this.closed || !this.childProcess) return false;
    return claudeProviderSettling(this.childStartedAt);
  }

  /**
   * Holds a stop of this session's CLI, briefly, while its account is renewing the sign-in. Every
   * path that ends the CLI waits here first, including the query pump, whose exit makes the SDK
   * end the process.
   */
  private async waitForRenewalBeforeStop(): Promise<void> {
    const finished = await waitForClaudeRenewal(this.harnessEnvironment);
    if (!finished) {
      this.logger.warn(
        { agentId: this.agentId },
        "Stopping a Claude process while its account's sign-in renewal lock is still held",
      );
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const runtime: ClaudeClosingRuntime = {
      query: this.query,
      input: this.input,
      child: this.childProcess,
    };
    // Close admission and capture exact ownership before the query pump or SDK
    // callbacks can detach these handles during asynchronous cleanup.
    this.closed = true;
    this.takingBackUnread = runtime.query !== null && this.unstartedMessageUuids.size > 0;
    this.closePromise = Promise.resolve().then(() => this.closeSession(runtime));
    return this.closePromise;
  }

  private async closeSession(runtime: ClaudeClosingRuntime): Promise<void> {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: "claude",
        sessionId: this.claudeSessionId,
        turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
        turnState: this.turnState,
        hasQuery: Boolean(runtime.query),
        hasInput: Boolean(runtime.input),
        hasActiveForegroundTurnId: Boolean(this.activeForegroundTurnId),
      },
      "provider.claude.session_close.start",
    );
    this.closed = true;
    // Nothing below may end the CLI while its account is mid-renewal.
    await this.waitForRenewalBeforeStop();
    // Take back messages Claude has not read while it can still answer and the sender still
    // listens, so a queued answer returns to its queue instead of becoming unconfirmed.
    if (runtime.query)
      await this.awaitWithTimeout(
        this.withdrawUnstartedMessages(runtime.query),
        "close withdraw unread messages",
        1_000,
      );
    this.takingBackUnread = false;
    // Observe native failure immediately, even when history never settles. History
    // still gates replay-state cleanup, so close can remain pending after child exit.
    await Promise.all([
      this.closeChildProcess(runtime.child),
      (async () => {
        await this.ensureHistoryReady();
        this.rejectAllPendingPermissions(new Error("Claude session closed"));
        this.cancelCurrentTurn?.();
        this.subscribers.clear();
        this.activeForegroundTurnId = null;
        this.activeForegroundQuery = null;
        this.activeForegroundInput = null;
        this.autonomousTurn = null;
        this.cancelCurrentTurn = null;
        this.turnState = "idle";
        this.sidechainTracker.clear();
        this.settledSubagentToolCalls.clear();
        this.taskProtocolSource.reset();
        runtime.input?.end();
        await this.awaitWithTimeout(
          Promise.resolve().then(() => runtime.query?.close?.()),
          "close query close",
          1_000,
        );
        await this.awaitWithTimeout(
          Promise.resolve().then(() => runtime.query?.interrupt?.()),
          "close query interrupt",
          1_000,
        );
        await this.awaitWithTimeout(
          Promise.resolve().then(() => runtime.query?.return?.()),
          "close query return",
          1_000,
        );
        if (this.query === runtime.query) this.query = null;
        if (this.input === runtime.input) this.input = null;
      })(),
    ]);
    if (this.persistSession === false && this.claudeSessionId) {
      // Claude Code currently ignores --no-session-persistence outside --print mode
      // (see `claude --help`), so the SDK's persistSession=false is silently dropped
      // in stream-json mode. Sweep the transcript ourselves so ephemeral runs
      // (metadata generator, branch-name generator) don't show up as resumable.
      const historyPath = await this.resolveHistoryPath(this.claudeSessionId);
      if (historyPath) {
        try {
          await promises.rm(historyPath, { force: true });
        } catch (error) {
          this.logger.warn(
            { err: error, historyPath, claudeSessionId: this.claudeSessionId },
            "Failed to delete ephemeral Claude session transcript",
          );
        }
      }
    }
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: "claude",
        sessionId: this.claudeSessionId,
        turnState: this.turnState,
      },
      "provider.claude.session_close.complete",
    );
  }

  private async closeChildProcess(child: ChildProcess | null): Promise<void> {
    if (!child) return;
    // Tree termination is an attempt, not full descendant-exit proof. Keep the
    // owned child when its root exit cannot be confirmed by this attempt.
    const result = await terminateWithTreeKill(child, {
      gracefulTimeoutMs: 2_000,
      forceTimeoutMs: 2_000,
    });
    if (result === "kill-timeout") throw new ClaudeProcessCleanupError(child.pid ?? null);
    if (this.childProcess === child) this.childProcess = null;
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    const q = await this.ensureQuery();
    const commands = await q.supportedCommands();
    const commandMap = new Map<string, AgentSlashCommand>();
    for (const cmd of commands) {
      if (!commandMap.has(cmd.name)) {
        commandMap.set(cmd.name, {
          name: cmd.name,
          description: cmd.description,
          argumentHint: cmd.argumentHint,
          kind: classifyClaudeSlashCommand(cmd.name),
        });
      }
    }
    if (!commandMap.has(REWIND_COMMAND_NAME)) {
      commandMap.set(REWIND_COMMAND_NAME, REWIND_COMMAND);
    }
    return Array.from(commandMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Skills Claude labels "built-in" (bundled with the CLI). A name that any other source
   * also uses is left out, so a user, project, account or plugin skill cannot borrow it.
   * Claude's allowlist also matches the ":name" suffix of plugin skills, so a plugin
   * skill such as "code-review:code-review" claims the name too.
   */
  async listBuiltinSkills(): Promise<string[]> {
    try {
      const q = await this.ensureQuery();
      const usage = await withTimeout(
        q.getContextUsage(),
        10_000,
        "Claude did not report its skills in time",
      );
      const report = usage.skills;
      const skills = report?.skillFrontmatter ?? [];
      // A partial list could hide a skill that shares a built-in name, so keep none.
      if (!report || report.totalSkills !== skills.length) return [];
      const builtin = skills
        .filter((skill) => skill.source === "built-in")
        .map((skill) => skill.name);
      return [...new Set(builtin)].filter((name) =>
        skills.every(
          (skill) =>
            skill.source === "built-in" ||
            (skill.name !== name && !skill.name.endsWith(`:${name}`)),
        ),
      );
    } catch (error) {
      // Without the list, restricted sessions still launch; they just leave bundled skills out.
      this.logger.warn({ err: error }, "Could not read Claude's built-in skills");
      return [];
    }
  }

  async revertConversation(input: { messageId: string }): Promise<void> {
    await this.ensureHistoryReady();
    const target = await this.resolveConversationRewindTarget(input.messageId);
    if (target.kind === "fresh-session") {
      this.startFreshConversationSession();
      return;
    }
    const currentSessionId = this.claudeSessionId;
    await revertClaudeConversation({
      sdk: this.rewindSdk,
      sessionId: currentSessionId,
      transcriptPath: currentSessionId ? await this.resolveHistoryPath(currentSessionId) : null,
      messageId: target.messageId,
      resolveMessageId: (messageId) => this.resolveClaudeMessageId(messageId),
      setSessionId: (sessionId) => this.rebindConversationSession(sessionId),
    });
  }

  async revertFiles(input: { messageId: string }): Promise<void> {
    // Rewind checkpoints are never brought in, and a transcript names the paths a rewind writes.
    if (importedFromFolder(this.config)) {
      throw new ImportHoldError("Files cannot be rewound in a thread brought in from a folder.");
    }
    await this.ensureHistoryReady();
    const messageId = await this.resolveClaudeMessageId(input.messageId);
    await revertClaudeFiles({
      query: await this.ensureQuery(),
      messageId,
    });
  }

  async revertBoth(input: { messageId: string }): Promise<void> {
    await this.revertFiles(input);
    await this.revertConversation(input);
  }

  private resolveSlashCommandInvocation(prompt: AgentPromptInput): SlashCommandInvocation | null {
    if (typeof prompt !== "string") {
      return null;
    }
    const parsed = this.parseSlashCommandInput(prompt);
    if (!parsed) {
      return null;
    }
    return parsed.commandName === REWIND_COMMAND_NAME ||
      CLAUDE_ROOT_ONLY_COMMANDS.has(parsed.commandName)
      ? parsed
      : null;
  }

  private parseSlashCommandInput(text: string): SlashCommandInvocation | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") || trimmed.length <= 1) {
      return null;
    }
    const withoutPrefix = trimmed.slice(1);
    const firstWhitespaceIdx = withoutPrefix.search(/\s/);
    const commandName =
      firstWhitespaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, firstWhitespaceIdx);
    if (!commandName || commandName.includes("/")) {
      return null;
    }
    const rawArgs =
      firstWhitespaceIdx === -1 ? "" : withoutPrefix.slice(firstWhitespaceIdx + 1).trim();
    return rawArgs.length > 0
      ? { commandName, args: rawArgs, rawInput: trimmed }
      : { commandName, rawInput: trimmed };
  }

  private buildRewindSuccessMessage(
    targetUserMessageId: string,
    rewindResult: {
      filesChanged?: string[];
      insertions?: number;
      deletions?: number;
    },
  ): string {
    const fileCount = Array.isArray(rewindResult.filesChanged)
      ? rewindResult.filesChanged.length
      : undefined;
    const stats: string[] = [];
    if (typeof fileCount === "number") {
      stats.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
    }
    if (typeof rewindResult.insertions === "number") {
      stats.push(`${rewindResult.insertions} insertions`);
    }
    if (typeof rewindResult.deletions === "number") {
      stats.push(`${rewindResult.deletions} deletions`);
    }
    if (stats.length > 0) {
      return `Rewound tracked files to message ${targetUserMessageId} (${stats.join(", ")}).`;
    }
    return `Rewound tracked files to message ${targetUserMessageId}.`;
  }

  private async attemptRewind(args: string | undefined): Promise<{
    messageId: string | null;
    result?: {
      filesChanged?: string[];
      insertions?: number;
      deletions?: number;
    };
    error?: string;
  }> {
    if (typeof args === "string" && args.trim().length > 0) {
      const candidate = args.trim().split(/\s+/)[0] ?? "";
      if (!UUID_PATTERN.test(candidate)) {
        return {
          messageId: null,
          error: "Invalid message UUID. Usage: /rewind <user_message_uuid> or /rewind",
        };
      }
      const rewindResult = await this.rewindFilesOnce(candidate);
      if (rewindResult.canRewind) {
        return { messageId: candidate, result: rewindResult };
      }
      return {
        messageId: null,
        error: rewindResult.error ?? `No file checkpoint found for message ${candidate}.`,
      };
    }

    const candidates = this.getRewindCandidateUserMessageIds();
    if (candidates.length === 0) {
      return {
        messageId: null,
        error: "No prior user message available to rewind. Use /rewind <user_message_uuid>.",
      };
    }

    let lastError: string | undefined;
    for (const candidate of candidates) {
      try {
        const rewindResult = await this.rewindFilesOnce(candidate);
        if (rewindResult.canRewind) {
          return { messageId: candidate, result: rewindResult };
        }
        if (rewindResult.error) {
          lastError = rewindResult.error;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Failed to rewind tracked files.";
      }
    }

    return {
      messageId: null,
      error: lastError ?? "No rewind checkpoints are currently available for this session.",
    };
  }

  private async rewindFilesOnce(messageId: string): Promise<{
    canRewind: boolean;
    error?: string;
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
  }> {
    if (this.config.factoryReviewHead) throw new Error("The Factory Reviewer cannot rewind files.");
    // Rewind checkpoints are never brought in, and a transcript names the paths a rewind writes.
    if (importedFromFolder(this.config)) {
      throw new ImportHoldError("Files cannot be rewound in a thread brought in from a folder.");
    }
    try {
      const activeQuery = await this.ensureFreshQuery();
      return await activeQuery.rewindFiles(messageId, { dryRun: false });
    } catch (error) {
      // The Claude SDK transport can close after a rewind call.
      // If that happens, mark the query stale so a follow-up attempt uses a fresh query.
      this.queryRestartNeeded = true;
      throw error;
    }
  }

  private async ensureFreshQuery(): Promise<Query> {
    if (this.query) {
      this.queryRestartNeeded = true;
    }
    return this.ensureQuery();
  }

  private getRewindCandidateUserMessageIds(): string[] {
    const candidates: string[] = [];
    const pushUnique = (value: string | null | undefined) => {
      if (typeof value === "string" && value.length > 0 && !candidates.includes(value)) {
        candidates.push(value);
      }
    };

    for (let idx = this.persistedHistory.length - 1; idx >= 0; idx -= 1) {
      const entry = this.persistedHistory[idx];
      if (entry?.item.type === "user_message") {
        pushUnique(entry.item.messageId);
      }
    }
    for (let idx = this.userMessageIds.length - 1; idx >= 0; idx -= 1) {
      pushUnique(this.userMessageIds[idx]);
    }

    return candidates;
  }

  private rebindConversationSession(sessionId: string): Promise<void> {
    const previousReady = this.ensureHistoryReady();
    const rebind = (async () => {
      await previousReady;
      await this.retireQuery();
      if (this.closed) return;
      const oldSessionId = this.claudeSessionId;
      this.claudeSessionId = sessionId;
      this.pendingFreshSessionId = null;
      this.persistence = null;
      this.cachedRuntimeInfo = null;
      this.queryRestartNeeded = true;
      this.persistedHistory = [];
      this.persistedProviderSubagentEvents = [];
      this.historyPending = false;
      this.userMessageIds = [];
      this.emittedUserMessageIds.clear();
      this.rewindTurnAnchors.length = 0;
      this.taskState.reset();
      this.historySessionId = sessionId;
      await this.loadPersistedHistory(sessionId);
      if (this.closed) return;
      if (oldSessionId && oldSessionId !== sessionId) {
        this.dispatchEvents([
          {
            type: "timeline",
            provider: "claude",
            item: this.createClaudeSessionChangedNotice(oldSessionId, sessionId),
          },
          {
            type: "thread_started",
            provider: "claude",
            sessionId,
          },
        ]);
      }
    })();
    this.historyReady = rebind.catch((error) => {
      this.logger.warn({ err: error, sessionId }, "Failed to rebind Claude session");
    });
    return rebind;
  }

  private startFreshConversationSession(): void {
    this.historySessionId = null;
    this.historyReady = Promise.resolve();
    const sessionId = randomUUID();
    this.claudeSessionId = sessionId;
    this.pendingFreshSessionId = sessionId;
    this.persistence = null;
    this.cachedRuntimeInfo = null;
    this.queryRestartNeeded = true;
    this.persistedHistory = [];
    this.persistedProviderSubagentEvents = [];
    this.historyPending = false;
    this.userMessageIds = [];
    this.emittedUserMessageIds.clear();
    this.rewindTurnAnchors.length = 0;
    this.taskState.reset();
  }

  private rememberUserMessageId(messageId: string | null | undefined): void {
    if (typeof messageId !== "string" || messageId.length === 0) {
      return;
    }
    const last = this.userMessageIds[this.userMessageIds.length - 1];
    if (last === messageId) {
      return;
    }
    this.userMessageIds.push(messageId);
  }

  private rememberEmittedUserMessageId(messageId: string | null | undefined): void {
    if (typeof messageId !== "string" || messageId.length === 0) {
      return;
    }
    this.emittedUserMessageIds.add(messageId);
  }

  private rememberRewindUserAnchor(userMessageId: string | null | undefined): void {
    if (typeof userMessageId !== "string" || userMessageId.length === 0) {
      return;
    }
    if (this.rewindTurnAnchors.some((anchor) => anchor.userMessageId === userMessageId)) {
      return;
    }
    this.rewindTurnAnchors.push({
      userMessageId,
      assistantMessageId: null,
    });
  }

  private rememberRewindAssistantAnchor(assistantMessageId: string | null | undefined): void {
    if (typeof assistantMessageId !== "string" || assistantMessageId.length === 0) {
      return;
    }
    for (let index = this.rewindTurnAnchors.length - 1; index >= 0; index -= 1) {
      const anchor = this.rewindTurnAnchors[index];
      if (!anchor) {
        continue;
      }
      anchor.assistantMessageId = assistantMessageId;
      return;
    }
  }

  private rememberTranscriptProgress(message: SDKMessage, messageId: string | null): void {
    if (!messageId) {
      return;
    }
    // Subagent frames ride the same stream as the conversation, but their uuids live on the
    // subagent's sidechain, so forkSession cannot resolve one. Anchoring a turn on one leaves
    // rewind throwing "Message <uuid> not found in session". The persisted history path already
    // skips sidechain entries; the live stream has to skip them too.
    if (readClaudeParentToolUseId(message)) {
      return;
    }
    if (
      message.type === "user" &&
      !isSyntheticUserEntry(message) &&
      !isToolResultUserEntry(message)
    ) {
      this.rememberRewindUserAnchor(messageId);
      return;
    }
    if (message.type === "assistant") {
      this.rememberRewindAssistantAnchor(messageId);
      return;
    }
    if (message.type === "stream_event") {
      const event = toObjectRecord(message.event) ?? {};
      const eventType = readTrimmedString(event.type);
      if (eventType === "message_start") {
        this.rememberRewindAssistantAnchor(messageId);
      }
      return;
    }
  }

  private resolveClaudeMessageId(messageId: string): string {
    return messageId;
  }

  private async resolveConversationRewindTarget(
    messageId: string,
  ): Promise<ClaudeConversationRewindTarget> {
    const targetUserMessageId = this.resolveClaudeMessageId(messageId);
    const index = this.rewindTurnAnchors.findIndex(
      (anchor) => anchor.userMessageId === targetUserMessageId,
    );
    if (index < 0) {
      // A message steered into a running turn opens no turn of its own.
      const transcriptPath = this.claudeSessionId
        ? await this.resolveHistoryPath(this.claudeSessionId)
        : null;
      const steerParent = transcriptPath
        ? await findSteeredMessageParent(transcriptPath, targetUserMessageId)
        : null;
      if (steerParent) {
        return { kind: "fork", messageId: steerParent };
      }
      throw new Error(`Claude rewind target ${messageId} is not in the tracked conversation`);
    }

    // A turn the model never answered — an instant gateway error, or an abort before the first
    // token — leaves its anchor without an assistant id, and carries no conversation state worth
    // preserving. Fork at the most recent turn before the target that did answer. Reading only
    // the immediately preceding anchor let one such turn fail every later rewind in the
    // conversation.
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      const assistantMessageId = this.rewindTurnAnchors[previous]?.assistantMessageId;
      if (assistantMessageId) {
        return { kind: "fork", messageId: assistantMessageId };
      }
    }
    return { kind: "fresh-session" };
  }

  private async retireQuery(): Promise<void> {
    const oldQuery = this.query;
    if (!oldQuery) return;
    // Wait while everything is still attached, so no second CLI starts beside this one.
    await this.waitForRenewalBeforeStop();
    if (this.query !== oldQuery) return;
    const oldInput = this.input;
    // Null out query/input BEFORE awaiting the old iterator's return so the
    // old pump sees this.query !== activeQuery and skips failActiveTurns.
    this.query = null;
    this.reviewHandshake = null;
    this.input = null;
    this.forgetUnsettledSteers();
    this.queryPumpPromise = null;
    this.queryRestartNeeded = false;
    // Ending the input retires the process on purpose. Detach first so its
    // exit is not reported as a crash.
    const retiredChild = this.childProcess;
    this.childProcess = null;
    if (retiredChild) this.failRunningRuntimeTasks();
    oldInput?.end();
    oldQuery.close?.();
    try {
      await oldQuery.return?.();
    } catch {
      /* ignore */
    }
    // Tree-kill the old process tree now that the SDK has cleaned up.
    // If we skip this, MCP children of the previous claude process can
    // survive as orphans when the session spawns a replacement query.
    if (retiredChild) {
      await terminateWithTreeKill(retiredChild, {
        gracefulTimeoutMs: 2_000,
        forceTimeoutMs: 2_000,
      }).catch(() => {
        /* process may already be dead */
      });
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Claude session is closed");
  }

  /**
   * A session started on a setup token follows its account to full sign-in once the account is
   * upgraded. The changed credential digest below then recreates the CLI with the same session ID.
   */
  private adoptUpgradedSignIn(): void {
    if (claudeSignInMode(this.harnessEnvironment) === "full") return;
    if (!claudeAccountUpgradedToFullSignIn(claudeConfigDir(this.harnessEnvironment))) return;
    this.runtimeSettings = {
      ...this.runtimeSettings,
      env: { ...this.runtimeSettings?.env, [CLAUDE_SIGN_IN_ENV]: "full" },
    };
    this.harnessEnvironment = this.buildSdkEnv();
    this.logger.info("Claude account upgraded to full sign-in; the next query uses it");
  }

  private async ensureQuery(launchMode: PermissionMode = this.currentMode): Promise<Query> {
    this.assertOpen();
    await this.ensureHistoryReady();
    this.assertOpen();
    this.adoptUpgradedSignIn();
    // Until Claude Code has reported the model, its options are a guess: keep the saved level.
    if (getDiscoveredClaudeModelInfo(this.config.model))
      this.reconcileThinkingOptionForModel(this.config.model ?? null);
    const launchCredential = await this.resolveLaunchCredential();
    this.assertOpen();
    const credentialDigest = launchCredential.digest;
    // Setup tokens are process-scoped. Renew by recreating the CLI while preserving its session ID.
    if (this.query && credentialDigest !== this.queryCredentialDigest)
      this.queryRestartNeeded = true;
    if (this.query && (!this.queryRestartNeeded || this.activeForegroundQuery === this.query)) {
      return this.awaitVerifiedQuery(this.query);
    }

    if (this.queryRestartNeeded && this.query) {
      await this.retireQuery();
    }

    // Preserve claudeSessionId across query recreation so buildOptions() passes
    // resume: sessionId and the new query continues the existing conversation.
    this.persistence = null;

    const input = createAsyncMessageInput<SDKUserMessage>();
    await this.protectPrivateNativeQuery();
    const options = await this.buildOptions(launchMode);
    this.applyLaunchCredential(options, launchCredential);
    const skillSnapshot = sessionSkillSnapshot(this.config);
    const configDir = claudeConfigDir(this.harnessEnvironment);
    const debugFile = isPrivateAcceptanceWorkspace(this.config.cwd)
      ? undefined
      : await claudeDebugLogFile({ configDir });
    if (debugFile) options.debugFile = debugFile;
    this.logger.debug({ options: summarizeClaudeOptionsForLog(options) }, "claude query");
    // One CLI start at a time per account: a start may refresh the account's sign-in, and two
    // racing refreshes can revoke it. Other accounts never wait.
    const startSlot = await acquireClaudeStartSlot(configDir);
    try {
      this.assertOpen();
    } catch (error) {
      startSlot.release();
      throw error;
    }
    // Another call for this session may have started the CLI while this one waited for the slot.
    if (this.query) {
      startSlot.release();
      return this.awaitVerifiedQuery(this.query);
    }
    this.input = input;
    this.queryCredentialDigest = credentialDigest;
    this.runtimeSafety.reset();
    // A fresh process owns none of the previous one's background work. The exit handlers say so
    // only when they saw the old process end, which a query that was never tracked never shows.
    this.reportLostBackgroundWork();
    // A fresh Claude process has no turn of its own in flight.
    this.mainTurnInFlight = false;
    let startedQuery: Query;
    try {
      startedQuery = claudeQuery(
        { prompt: input.iterable, options },
        {
          runtimeSettings: this.runtimeSettings,
          launchEnv: this.launchEnv,
          ...(launchCredential.settingsEnv
            ? { gatewayAuthEnv: launchCredential.env }
            : { authEnv: launchCredential.env }),
          queryFactory: this.queryFactory,
          assertCanSpawn: () => this.assertOpen(),
          onChildProcess: (child) => {
            this.childProcess = child;
            this.childStartedAt = Date.now();
            if (child.stdout) this.hookAsks.watch(child.stdout);
            child.once("exit", (code, signal) => this.handleRuntimeExit(child, code, signal));
          },
        },
      );
    } catch (error) {
      startSlot.release();
      throw error;
    }
    this.query = startedQuery;
    this.querySkillSnapshot = skillSnapshot;
    // The CLI answers the SDK's initialize request once its startup, including any sign-in
    // refresh, is done; it fails if the CLI exits first. The slot bounds a CLI that does neither.
    startSlot.releaseWhen(
      typeof startedQuery.initializationResult === "function"
        ? startedQuery.initializationResult()
        : Promise.resolve(),
    );
    await this.configureStartedQuery(startedQuery);
    // Do not kick off background control-plane queries here. Methods like
    // supportedCommands()/setPermissionMode() may execute immediately after
    // ensureQuery() (for listCommands()/setMode()), and sharing the same query
    // control plane can cause those calls to wait behind supportedModels().
    return this.query;
  }

  private async configureStartedQuery(startedQuery: Query): Promise<void> {
    if (this.config.factoryReviewHead) {
      this.reviewHandshake = withTimeout(
        verifyFactoryReviewHandshake(startedQuery),
        8_000,
        "Claude did not verify the Factory Reviewer before the first prompt.",
      );
      try {
        await this.awaitVerifiedQuery(startedQuery);
        return;
      } catch (error) {
        if (this.query === startedQuery) await this.retireQuery();
        throw error;
      }
    }
    const fastMode = this.resolveFastModeSetting();
    if (fastMode !== null) {
      await startedQuery.applyFlagSettings({ fastMode });
    }
  }

  private async awaitVerifiedQuery(query: Query): Promise<Query> {
    if (this.config.factoryReviewHead) {
      if (!this.reviewHandshake) throw new Error("The Factory Reviewer tool guard is missing.");
      await this.reviewHandshake;
      if (this.query !== query)
        throw new Error("The verified Factory Reviewer query was replaced.");
    }
    return query;
  }

  private async awaitWithTimeout(
    promise: Promise<unknown> | undefined,
    label: string,
    timeoutMs = 3_000,
  ): Promise<void> {
    if (!promise) {
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
          label,
        },
        "provider.claude.query_operation.skip",
      );
      return;
    }
    const startedAt = Date.now();
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: "claude",
        sessionId: this.claudeSessionId,
        turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
        label,
      },
      "provider.claude.query_operation.start",
    );
    try {
      await withTimeout(promise, timeoutMs, "timeout");
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
          label,
          durationMs: Date.now() - startedAt,
        },
        "provider.claude.query_operation.settled",
      );
    } catch (error) {
      this.logger.warn({ err: error, label }, "Claude query operation did not settle cleanly");
    }
  }

  private resolveThinkingConfig(): {
    thinking: ClaudeOptions["thinking"];
    effort: ClaudeOptions["effort"];
    ultracode: boolean;
  } {
    const { thinkingOptionId: saved } = this.config;
    let thinkingOptionId = saved && saved !== "default" ? saved : undefined;
    // This start only: ensureQuery replaces the saved level once the model's options are known.
    if (thinkingOptionId === CLAUDE_DISABLED_THINKING_OPTION_ID) {
      const off = resolveClaudeDisabledThinkingForModel(this.config.model);
      if (!off.supported) thinkingOptionId = off.fallbackThinkingOptionId;
    }
    if (thinkingOptionId === CLAUDE_DISABLED_THINKING_OPTION_ID) {
      return { thinking: { type: "disabled" }, effort: undefined, ultracode: false };
    }
    if (thinkingOptionId === CLAUDE_ULTRACODE_THINKING_OPTION_ID) {
      return {
        thinking: { type: "adaptive", display: "summarized" },
        effort: "xhigh",
        ultracode: true,
      };
    }
    if (thinkingOptionId && isClaudeThinkingEffort(thinkingOptionId)) {
      return {
        thinking: { type: "adaptive", display: "summarized" },
        effort: thinkingOptionId,
        ultracode: false,
      };
    }
    return { thinking: undefined, effort: undefined, ultracode: false };
  }

  /**
   * Uses Claude Code's preset system prompt and appends provider-agnostic agent prompts. An
   * internal tool-less call, such as naming a thread, sends only its own prompt: the preset
   * describes tools and project instructions it does not have.
   */
  private buildSystemPromptOption(appendedSystemPrompt: string): ClaudeOptions["systemPrompt"] {
    if (this.isLeanInternalLaunch()) return this.config.systemPrompt ?? "";
    return { type: "preset", preset: "claude_code", append: appendedSystemPrompt };
  }

  /**
   * An internal call that asked for a lean launch, such as naming a thread. On a provider whose
   * command adds arguments it takes the ordinary launch instead, as it did before lean calls.
   */
  private isLeanInternalLaunch(): boolean {
    return (
      this.config.internal === true &&
      this.config.leanMetadata === true &&
      !claudeCommandAddsArguments(this.runtimeSettings)
    );
  }

  private applyToolAccess(base: ClaudeOptions): ClaudeOptions {
    if (this.config.toolAccess === "none") {
      assertToolLessClaudeCommand(this.runtimeSettings);
      return applyToolLessClaudeOptions(base);
    }
    if (this.isLeanInternalLaunch()) return applyToolLessClaudeOptions(base);
    if (this.config.internal && this.config.leanMetadata) this.logLeanFallbackOnce();
    return base;
  }

  private leanFallbackLogged = false;

  /** A lean call that takes the full launch costs as much as before lean calls; say so once. */
  private logLeanFallbackOnce(): void {
    if (this.leanFallbackLogged) return;
    this.leanFallbackLogged = true;
    this.logger.info(
      { title: this.config.title },
      "Lean metadata call takes the full Claude launch because the provider command adds arguments",
    );
  }

  private buildAppendedSystemPrompt(): string {
    return (
      composeSystemPromptParts(this.config.systemPrompt, this.config.daemonAppendSystemPrompt) ?? ""
    );
  }

  /**
   * The credential overlay for the next launch and its digest. A gateway account authenticates
   * with its own key only; a setup token in its folder never replaces the gateway.
   */
  private async resolveLaunchCredential(): Promise<{
    env: Record<string, string> | undefined;
    digest: string | null;
    /** A gateway's pinned flag settings environment; never the key. */
    settingsEnv?: Record<string, string>;
    /** A gateway's pinned key helper command; never the key. */
    apiKeyHelper?: string;
  }> {
    if (this.gateway) {
      const launch = await claudeGatewayEnvironment(this.gateway, this.runtimeSettings?.env);
      return {
        env: launch.env,
        settingsEnv: launch.settingsEnv,
        apiKeyHelper: launch.apiKeyHelper,
        digest: createHash("sha256").update(launch.key).digest("hex"),
      };
    }
    const setupToken = await readClaudeSetupToken(this.harnessEnvironment);
    if (!setupToken) return { env: undefined, digest: null };
    return {
      env: claudeSetupTokenEnvironment(setupToken, claudeConfigDir(this.harnessEnvironment)),
      digest: createHash("sha256").update(setupToken.accessToken).digest("hex"),
    };
  }

  /**
   * Puts the launch credential into the options, last. For a gateway account every inherited
   * credential is blanked too, and the address and blanks are pinned in the flag settings, which
   * rank above Claude Code's user, project and local settings files. The key stays out of them:
   * flag settings travel on the command line.
   */
  private applyLaunchCredential(
    options: ClaudeOptions,
    credential: {
      env: Record<string, string> | undefined;
      settingsEnv?: Record<string, string>;
      apiKeyHelper?: string;
    },
  ): void {
    if (!credential.env) return;
    if (typeof options.settings === "string")
      throw new Error("Claude subscription connection requires inline runtime settings.");
    if (credential.settingsEnv) {
      options.env = claudeGatewayProcessEnvironment(
        options.env,
        this.runtimeSettings?.env,
        credential.env,
      );
      options.settings = {
        ...options.settings,
        // The gateway key reaches Claude Code only through this helper (see gateway-auth.ts).
        apiKeyHelper: credential.apiKeyHelper ?? "",
        env: { ...options.settings?.env, ...credential.settingsEnv },
      };
      return;
    }
    options.env = { ...options.env, ...credential.env };
    options.settings = { ...options.settings, apiKeyHelper: "" };
  }

  usageSession() {
    // Nothing Anthropic-side applies to a gateway account, and the harness environment carries
    // the daemon's own variables unblanked.
    if (this.closed || this.gateway) return null;
    return {
      provider: "claude",
      model: this.config.model,
      env: this.harnessEnvironment,
      sessionKey: this.usageSessionKey,
    };
  }

  private buildSdkEnv() {
    return createProviderEnv({
      baseEnv: process.env,
      runtimeSettings: this.runtimeSettings,
      overlays: [
        this.launchEnv,
        // Makes the CLI announce session_state_changed, whose "idle" is the safety net that closes
        // an autonomous turn (see consumeSessionStateChange).
        { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" },
      ],
    });
  }

  private async protectPrivateNativeQuery(): Promise<void> {
    if (!isPrivateAcceptanceWorkspace(this.config.cwd)) return;
    if (!this.claudeSessionId && !this.pendingFreshSessionId)
      this.pendingFreshSessionId = randomUUID();
    const id = this.pendingFreshSessionId ?? this.claudeSessionId;
    if (!id) throw new Error("Claude private session requires verified native custody.");
    await this.protectPrivateNativeId(id);
  }

  private async protectPrivateNativeMessage(message: SDKMessage): Promise<void> {
    if (!isPrivateAcceptanceWorkspace(this.config.cwd)) return;
    const record = toObjectRecord(message);
    const id = extractSessionIdRaw({
      session_id: record?.session_id,
      sessionId: record?.sessionId,
      session: toObjectRecord(record?.session),
    }).trim();
    if (id) await this.protectPrivateNativeId(id);
  }

  private async protectPrivateNativeId(id: string): Promise<void> {
    if (this.protectedNativeIds.has(id)) return;
    await protectAcceptanceNativeSession("claude", id);
    this.protectedNativeIds.add(id);
  }

  /**
   * A thread on an account lists personal skills only from the account's Claude folder. Runs
   * before every query start, including the draft session that reads an account's default skills,
   * and skips chat-only (`toolAccess === "none"`) sessions.
   */
  private async linkDaemonSkills(): Promise<void> {
    if (this.config.toolAccess === "none") return;
    const configDir = claudeConfigDir(this.harnessEnvironment);
    const createIfMissing = Boolean(
      this.gateway?.folder && path.resolve(configDir) === path.resolve(this.gateway.folder),
    );
    try {
      await linkDaemonSkillsIntoClaudeAccount(configDir, { createIfMissing });
    } catch (error) {
      // Like a missing built-in skill list: the thread still starts, without the daemon's skills.
      this.logger.warn(
        { err: error, configDir },
        "Could not link the daemon's skills into the account's Claude folder",
      );
    }
  }

  private verifySessionSkills(): Promise<string[] | undefined> {
    return verifySkillSnapshot(this.config, {
      claudeConfigDir: claudeConfigDir(this.harnessEnvironment),
      logger: this.logger,
    });
  }

  private async buildOptions(permissionMode: PermissionMode): Promise<ClaudeOptions> {
    await this.linkDaemonSkills();
    const selectedSkills = await this.verifySessionSkills();
    const { thinking, effort, ultracode } = this.resolveThinkingConfig();
    const appendedSystemPrompt = this.buildAppendedSystemPrompt();
    const providerOptions = applyClaudeToolPolicy(
      this.config.providerOptions,
      this.config.toolPolicy,
    );
    const settingsOptions = await this.buildSettingsOptions(providerOptions, { ultracode });
    const sdkEnv = this.harnessEnvironment;
    assertClaudeModeCanRun(permissionMode, sdkEnv);

    const claudeBinary = await this.resolveBinary();
    this.logger.debug(
      {
        claudeBinary,
        pathEnvKey: resolvePathEnvKey(),
        pathIncludesClaudeLocalBin: (process.env["Path"] ?? process.env["PATH"] ?? "")
          .toLowerCase()
          .includes("\\.local\\bin"),
      },
      "Resolved Claude executable",
    );
    const sessionBinding: Pick<ClaudeOptions, "resume" | "sessionId"> = {};
    if (this.pendingFreshSessionId) {
      sessionBinding.sessionId = this.pendingFreshSessionId;
    } else if (this.claudeSessionId) {
      sessionBinding.resume = this.claudeSessionId;
    }

    const base: ClaudeOptions = {
      cwd: this.config.cwd,
      includePartialMessages: true,
      permissionMode,
      // Dynamic mode switching can recreate the underlying Claude query. Keep the
      // bypass launch capability available so later setPermissionMode("bypassPermissions")
      // calls do not fail after a model/thinking/rewind-driven restart.
      allowDangerouslySkipPermissions: true,
      agents: this.defaults?.agents,
      canUseTool: this.handlePermissionRequest,
      pathToClaudeCodeExecutable: claudeBinary,
      systemPrompt: this.buildSystemPromptOption(appendedSystemPrompt),
      settingSources: CLAUDE_SETTING_SOURCES,
      stderr: (data: string) => {
        this.captureStderr(data);
        this.logger.error({ stderr: data.trim() }, "Claude Agent SDK stderr");
      },
      // Required for provider-level /rewind support.
      enableFileCheckpointing: true,
      // If we have a session ID from a previous query (e.g., after interrupt),
      // resume that session to continue the conversation history.
      ...sessionBinding,
      ...(thinking ? { thinking } : {}),
      ...(effort ? { effort } : {}),
      ...providerOptions,
      ...settingsOptions,
      // Provider subagent panes render the child's nested transcript.
      forwardSubagentText: true,
      // Stop and replace abort only the main turn, like Esc in Claude Code, and background
      // subagents keep running. Without this declaration an interrupt kills every one of them.
      // Claude stops a helper itself with its TaskStop tool.
      perTaskStopAffordance: true,
      hooks: this.buildSubagentEffortHooks(),
      ...(this.persistSession === undefined ? {} : { persistSession: this.persistSession }),
      env: sdkEnv,
    };

    if (this.config.mcpServers) {
      base.mcpServers = this.normalizeMcpServers(this.config.mcpServers);
    }
    this.applyChromeLaunchArg(base);

    if (this.config.model) {
      base.model = this.config.model;
    }
    this.lastOptionsModel = base.model ?? null;
    if (this.claudeSessionId && !this.pendingFreshSessionId) {
      base.resume = this.claudeSessionId;
    }
    this.applyDisallowedTools(base);
    if (selectedSkills) base.skills = selectedSkills;
    const restricted = await this.restrictFactoryOptions(
      base,
      permissionMode,
      appendedSystemPrompt,
    );
    return this.renderPromptFromThisLaunch(restricted, claudeBinary);
  }

  /**
   * Applied last, after the restrictions that drop launch arguments, so every kind of thread
   * runs on the instructions this launch passes and not on those Claude Code recorded on the
   * thread's first turn. An executable that does not know the argument launches unchanged.
   */
  private async renderPromptFromThisLaunch(
    options: ClaudeOptions,
    claudeBinary: string,
  ): Promise<ClaudeOptions> {
    if (await this.binaryAcceptsPromptSnapshotArg(claudeBinary)) {
      return withoutPromptSnapshot(options);
    }
    if (!executablesWithoutPromptSnapshotArg.has(claudeBinary)) {
      executablesWithoutPromptSnapshotArg.add(claudeBinary);
      this.logger.info(
        { claudeBinary },
        "This Claude Code does not list --system-prompt-snapshot; if it records system prompts, a resumed thread keeps the instructions from its first turn",
      );
    }
    return options;
  }

  private applyDisallowedTools(base: ClaudeOptions): void {
    const extra = [
      ...(this.runtimeSettings?.disallowedTools ?? []),
      ...claudeHelperDenials(this.config),
    ];
    if (hasInternalPaseoMcpServer(this.config)) {
      extra.push("AskUserQuestion");
    }
    if (extra.length > 0) {
      base.disallowedTools = [...new Set([...(base.disallowedTools ?? []), ...extra])];
    }
  }

  private async restrictFactoryOptions(
    base: ClaudeOptions,
    permissionMode: PermissionMode,
    appendedSystemPrompt: string,
  ): Promise<ClaudeOptions> {
    if (this.config.factoryReviewHead) {
      assertToolLessClaudeCommand(this.runtimeSettings);
      if (permissionMode !== "plan" || this.runtimeSettings?.command?.mode === "replace")
        throw new Error("The Factory Reviewer requires the managed Claude command in plan mode.");
      await verifyFactoryReviewCheckout(this.config.cwd, this.config.factoryReviewHead);
      return factoryReviewOptions(base, appendedSystemPrompt);
    }
    return this.applyToolAccess(base);
  }

  private async buildSettingsOptions(
    providerOptions: ClaudeProviderOptions,
    input: { ultracode: boolean },
  ): Promise<Pick<ClaudeOptions, "settings" | "extraArgs"> | Record<string, never>> {
    const fastMode = this.resolveFastModeSetting();
    // Internal agents do daemon work such as naming a branch, so the user's and
    // project's hooks must not run for them.
    const disableAllHooks = this.config.internal === true;
    const memoryPool = await this.resolveMemoryPoolDirectory();
    const updates = {
      ...(fastMode === null ? {} : { fastMode }),
      ...(input.ultracode ? { ultracode: true } : {}),
      ...(disableAllHooks ? { disableAllHooks: true } : {}),
    };
    const hasUpdates = Object.keys(updates).length > 0;
    if (!hasUpdates && memoryPool === null) {
      return {};
    }
    // The SDK replaces extraArgs.settings with Options.settings, so a user's
    // `--settings` would be dropped whenever Paseo sets flag settings. Fold it in.
    const { settings: extraArgsSettings, ...extraArgs } = providerOptions.extraArgs ?? {};
    if (typeof extraArgsSettings !== "string") {
      const memory = await this.useMemoryPool(memoryPool);
      return { settings: mergeClaudeSettings(providerOptions.settings, { ...updates, ...memory }) };
    }
    const cliSettings = await readClaudeCliSettings(extraArgsSettings, this.config.cwd);
    // A memory folder in the user's own --settings is an explicit choice, so it wins over the pool.
    const memory =
      cliSettings.autoMemoryDirectory === undefined ? await this.useMemoryPool(memoryPool) : {};
    if (!hasUpdates && memory.autoMemoryDirectory === undefined) {
      return {};
    }
    return {
      extraArgs,
      settings: { ...cliSettings, ...providerOptions.settings, ...updates, ...memory },
    };
  }

  /**
   * The pool's folder for this project, or null when this launch shares no memory. Internal
   * agents do daemon work and stay out of the memory that the owner's threads share. The Factory
   * Reviewer and a thread without tools launch with their own fixed settings, which drop a memory
   * folder, so none is resolved or created for them.
   */
  private async resolveMemoryPoolDirectory(): Promise<string | null> {
    const pool = this.runtimeSettings?.memoryPool;
    if (pool === undefined || this.config.internal === true) return null;
    if (this.config.factoryReviewHead || this.config.toolAccess === "none") return null;
    if (this.paseoHome === undefined) {
      throw new ClaudeMemoryPoolError(pool, this.config.cwd, "no-daemon-home");
    }
    return await claudeMemoryPoolDirectory({
      paseoHome: this.paseoHome,
      pool,
      cwd: this.config.cwd,
    });
  }

  /** Creates the folder owner-only before launch. Nothing here removes, moves or copies memory. */
  private async useMemoryPool(
    directory: string | null,
  ): Promise<Pick<ClaudeSettingsObject, "autoMemoryDirectory">> {
    if (directory === null) return {};
    await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
    return { autoMemoryDirectory: directory };
  }

  private resolveFastModeSetting(): boolean | null {
    if (!claudeModelSupportsFastMode(this.config.model)) {
      return null;
    }
    return this.config.featureValues?.fast_mode === true;
  }

  private normalizeMcpServers(
    servers: Record<string, McpServerConfig>,
  ): Record<string, ClaudeSdkMcpServerConfig> {
    const result: Record<string, ClaudeSdkMcpServerConfig> = {};
    for (const [name, config] of Object.entries(servers)) {
      result[name] = toClaudeSdkMcpConfig(config);
    }
    return result;
  }

  private toSdkUserMessage(prompt: AgentPromptInput): SDKUserMessage {
    const content: Array<
      | { type: "text"; text: string }
      | {
          type: "image";
          source: {
            type: "base64";
            media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
            data: string;
          };
        }
    > = [];
    // Claude Code expands a slash command only when it is the last content block of the user
    // message. buildAgentPrompt places the typed text ahead of images and rendered attachments,
    // so a "/command" sent with a pasted link or a screenshot would otherwise reach the model as
    // literal text instead of the command it names.
    let typedSlashCommandIndex = -1;
    if (Array.isArray(prompt)) {
      for (const chunk of prompt) {
        if (chunk.type === "text") {
          // Attachments rendered as text always carry a mimeType; the composer's typed text does
          // not. Only the typed block can be a slash command the user meant to invoke.
          if (!("mimeType" in chunk) && this.parseSlashCommandInput(chunk.text)) {
            typedSlashCommandIndex = content.length;
          }
          content.push({ type: "text", text: chunk.text });
        } else if (chunk.type === "image") {
          if (isImageMimeType(chunk.mimeType)) {
            content.push({
              type: "image",
              source: {
                type: "base64",
                media_type: chunk.mimeType,
                data: chunk.data,
              },
            });
          }
        } else {
          content.push({ type: "text", text: renderPromptAttachmentAsText(chunk) });
        }
      }
    } else {
      content.push({ type: "text", text: prompt });
    }
    if (typedSlashCommandIndex >= 0 && typedSlashCommandIndex < content.length - 1) {
      const [slashCommand] = content.splice(typedSlashCommandIndex, 1);
      content.push(slashCommand);
    }

    const messageId = randomUUID();
    this.rememberUserMessageId(messageId);

    return {
      type: "user",
      message: {
        role: "user",
        content,
      },
      parent_tool_use_id: null,
      uuid: messageId,
      session_id: this.claudeSessionId ?? "",
    };
  }

  private transitionTurnState(next: TurnState, reason: string): void {
    if (this.turnState === next) {
      return;
    }
    this.logger.debug({ from: this.turnState, to: next, reason }, "Claude turn state transition");
    this.turnState = next;
  }

  private syncTurnState(reason: string): void {
    if (this.activeForegroundTurnId) {
      this.transitionTurnState("foreground", reason);
      return;
    }
    if (this.autonomousTurn) {
      this.transitionTurnState("autonomous", reason);
      return;
    }
    this.transitionTurnState("idle", reason);
  }

  private isAbortError(message: SDKMessage): boolean {
    const errors = "errors" in message && Array.isArray(message.errors) ? message.errors : [];
    return errors.some((e: string) => /\baborted\b/i.test(e));
  }

  /**
   * Remembers a usage stop for the active turn: a rejected usage window, or the synthetic,
   * zero-token reply Claude sends with a rate-limit error. Allowed and warning states carry
   * no stop, so they leave the turn alone.
   */
  private observeUsageLimit(message: SDKMessage): void {
    // Claude Code reports a dead or rejected sign-in as a synthetic reply with this tag. The tag
    // is the evidence; the reply's wording is never matched.
    if (message.type === "assistant" && message.error === "authentication_failed") {
      this.activeTurnSignInRejected = true;
      return;
    }
    if (message.type === "assistant" && message.error === "rate_limit") {
      this.activeTurnUsageLimit = { ...this.activeTurnUsageLimit, stopped: true };
      return;
    }
    if (message.type !== "rate_limit_event") return;
    const info: SDKRateLimitInfo | undefined = message.rate_limit_info;
    if (info?.status !== "rejected") return;
    const resetsAt = epochToIso(info.resetsAt);
    this.activeTurnUsageLimit = {
      ...this.activeTurnUsageLimit,
      ...(resetsAt ? { resetsAt } : {}),
      ...(info.rateLimitType ? { window: info.rateLimitType } : {}),
    };
  }

  /**
   * Ends a turn that a usage limit stopped as a limit failure, even when Claude reports the
   * result as a success, so the thread can wait for the reset. Returns false otherwise.
   */
  private appendUsageLimitStop(
    message: Extract<SDKMessage, { type: "result" }>,
    events: AgentStreamEvent[],
    usage: AgentUsage | undefined,
  ): boolean {
    const limit = this.activeTurnUsageLimit;
    this.activeTurnUsageLimit = null;
    if (!limit) return false;
    const unproductive =
      message.subtype !== "success" || message.is_error || message.usage?.output_tokens === 0;
    if (!limit.stopped && !unproductive) return false;
    // The stop reports Claude Code's limit sentence itself. Left held, the sentence would be
    // shown as an ordinary reply by the next turn Claude starts by itself.
    this.withheldErrorReply = [];
    const resultText =
      message.subtype === "success" && typeof message.result === "string"
        ? message.result.trim()
        : "";
    // Final accounting must precede the terminal event, including quota-stopped turns.
    if (usage) events.push({ type: "usage_updated", provider: "claude", usage });
    events.push(...this.sidechainTracker.finishAll("failed"));
    const claudeModelFamily = claudeLimitFamily(resultText, limit.window);
    events.push({
      ...this.buildTurnFailedEvent(resultText || "Claude usage limit reached"),
      code: "quota_exhausted",
      usageLimit: {
        ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
        ...(limit.window ? { window: limit.window } : {}),
        ...(claudeModelFamily ? { claudeModelFamily } : {}),
        ...(this.activeTurnToolCalls === 0 && (limit.stopped || unproductive)
          ? { unproductive: true }
          : {}),
      },
    });
    return true;
  }

  /**
   * A failed turn whose sign-in Claude Code rejected carries the sign-in code, so the daemon
   * holds the account instead of sending it the next queued message.
   */
  private buildResultFailedEvent(
    errorMessage: string,
    signInRejected: boolean,
  ): Extract<AgentStreamEvent, { type: "turn_failed" }> {
    const failure = this.buildTurnFailedEvent(errorMessage);
    return signInRejected ? { ...failure, code: SIGN_IN_REQUIRED_CODE } : failure;
  }

  private buildTurnFailedEvent(
    errorMessage: string,
  ): Extract<AgentStreamEvent, { type: "turn_failed" }> {
    const normalized = errorMessage.trim() || "Claude run failed";
    const exitCodeMatch = normalized.match(/\bcode\s+(\d+)\b/i);
    const code = exitCodeMatch ? exitCodeMatch[1] : undefined;
    const diagnostic = this.getRecentStderrDiagnostic();
    return {
      type: "turn_failed",
      provider: "claude",
      error: normalized,
      ...(code ? { code } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    };
  }

  private captureStderr(data: string): void {
    const text = data.trim();
    if (!text) {
      return;
    }
    const combined = this.recentStderr ? `${this.recentStderr}\n${text}` : text;
    this.recentStderr = combined.slice(-MAX_RECENT_STDERR_CHARS);
  }

  private clearRecentStderr(): void {
    this.recentStderr = "";
  }

  private getRecentStderrDiagnostic(): string | undefined {
    return this.recentStderr.trim() || undefined;
  }

  private async awaitRecentStderrAfterProcessExit(error: unknown): Promise<void> {
    if (this.getRecentStderrDiagnostic()) {
      return;
    }
    const message = errorToMessageString(error);
    if (
      !/\bprocess exited with code\b/i.test(message) &&
      !/\bterminated by signal\b/i.test(message)
    ) {
      return;
    }

    const startedAt = Date.now();
    while (!this.closed && !this.getRecentStderrDiagnostic()) {
      if (Date.now() - startedAt >= STDERR_FLUSH_WAIT_MS) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, STDERR_FLUSH_POLL_INTERVAL_MS));
    }
  }

  private createTurnId(owner: "foreground" | "autonomous"): string {
    return `${owner}-turn-${this.nextTurnOrdinal++}`;
  }

  private isTerminalTurnEvent(event: AgentStreamEvent): boolean {
    return (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    );
  }

  private async executeRewindTurn(
    _turnId: string,
    invocation: SlashCommandInvocation,
  ): Promise<void> {
    this.notifySubscribers({ type: "turn_started", provider: "claude" });
    try {
      const rewindAttempt = await this.attemptRewind(invocation.args);
      if (!rewindAttempt.messageId || !rewindAttempt.result) {
        this.finishForegroundTurn({
          type: "turn_failed",
          provider: "claude",
          error:
            rewindAttempt.error ??
            "No prior user message available to rewind. Use /rewind <user_message_uuid>.",
        });
        return;
      }
      this.notifySubscribers({
        type: "timeline",
        provider: "claude",
        item: {
          type: "assistant_message",
          text: this.buildRewindSuccessMessage(rewindAttempt.messageId, rewindAttempt.result),
        },
      });
      this.finishForegroundTurn({ type: "turn_completed", provider: "claude" });
    } catch (error) {
      this.finishForegroundTurn({
        type: "turn_failed",
        provider: "claude",
        error: error instanceof Error ? error.message : "Failed to rewind tracked files",
      });
    }
  }

  private shouldRecoverInterruptedQueryAbort(
    error: unknown,
    consecutiveRecoveries: number,
  ): boolean {
    if (consecutiveRecoveries >= 3) {
      return false;
    }
    let message: string;
    if (typeof error === "string") {
      message = error;
    } else if (error instanceof Error) {
      message = `${error.message}\n${error.stack ?? ""}`;
    } else {
      message = JSON.stringify(error);
    }
    return message.toLowerCase().includes("request was aborted");
  }

  private finishForegroundTurn(
    event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_failed" | "turn_canceled" }>,
  ): void {
    if (event.type === "turn_failed" || event.type === "turn_canceled") {
      this.flushPendingToolCalls();
    }
    this.notifySubscribers(event);
    this.activeForegroundTurnId = null;
    this.activeForegroundQuery = null;
    this.activeForegroundInput = null;
    this.cancelCurrentTurn = null;
    this.activeTurnHasAssistantText = false;
    this.compactionMarkerOpen = false;
    this.syncTurnState("foreground turn terminal");
  }

  private dispatchEvents(events: AgentStreamEvent[]): void {
    let terminalSeen = false;
    for (const event of events) {
      this.notifySubscribers(event);
      terminalSeen ||= this.isTerminalTurnEvent(event);
    }

    if (terminalSeen) {
      this.compactionMarkerOpen = false;
      if (this.activeForegroundTurnId) {
        this.activeForegroundTurnId = null;
        this.activeForegroundQuery = null;
        this.activeForegroundInput = null;
        this.cancelCurrentTurn = null;
        this.activeTurnHasAssistantText = false;
        this.syncTurnState("foreground turn terminal");
      } else if (this.autonomousTurn) {
        this.autonomousTurn = null;
        this.activeForegroundQuery = null;
        this.activeForegroundInput = null;
        this.activeTurnHasAssistantText = false;
        this.syncTurnState("autonomous turn terminal");
      }
    }
  }

  private startAutonomousTurn(): void {
    if (this.autonomousTurn) {
      return;
    }
    this.autonomousTurn = {
      id: this.createTurnId("autonomous"),
    };
    this.activeForegroundQuery = this.query;
    this.activeForegroundInput = this.input;
    this.activeTurnHasAssistantText = false;
    this.activeTurnToolCalls = 0;
    this.activeTurnUsageLimit = null;
    this.activeTurnSignInRejected = false;
    this.contextUsage.beginTurn();
    this.notifySubscribers({ type: "turn_started", provider: "claude" });
    this.syncTurnState("autonomous turn started");
  }

  private completeAutonomousTurn(): void {
    if (!this.autonomousTurn) {
      return;
    }
    this.notifySubscribers({ type: "turn_completed", provider: "claude" });
    this.autonomousTurn = null;
    this.activeForegroundQuery = null;
    this.activeForegroundInput = null;
    this.activeTurnHasAssistantText = false;
    this.compactionMarkerOpen = false;
    this.syncTurnState("autonomous turn completed");
  }

  private failActiveTurns(errorMessage: string): void {
    const failure = this.buildTurnFailedEvent(errorMessage);
    this.flushPendingToolCalls();
    if (this.activeForegroundTurnId) {
      this.finishForegroundTurn(failure);
      return;
    }
    if (this.autonomousTurn) {
      this.dispatchEvents([failure]);
    }
  }

  // Background Bash shells, Monitor watches and workflows live inside the Claude
  // Code process, so they die with it. When the process exits mid-turn the query
  // pump reports it, but when it exits between turns nothing observes the death:
  // the agent stays "idle" and the wake-back that would have continued the work
  // never arrives.
  private handleRuntimeExit(
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.closed || this.childProcess !== child) {
      return;
    }
    this.childProcess = null;
    this.logger.warn(
      { agentId: this.agentId, pid: child.pid, code, signal },
      "Claude runtime exited unexpectedly",
    );
    this.failRunningRuntimeTasks();
    if (this.activeForegroundTurnId || this.autonomousTurn) {
      // The pump is about to throw. It waits for stderr to flush and reports the
      // real cause; reporting here first would replace that with a bare exit code
      // and detach this.query, which is how the pump recognizes its own stream.
      return;
    }
    // Drop the dead handles so the next write spawns a fresh process instead of
    // failing against a dead transport forever.
    this.query = null;
    this.input = null;
    this.forgetUnsettledSteers();
    this.dispatchEvents([
      this.buildTurnFailedEvent(
        `Claude stopped unexpectedly (${signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`}). Any background shells, monitors or other work it had running were terminated with it.`,
      ),
    ]);
  }

  /**
   * The list is for display. Reading it shares the pump that drives the turn, so a failure here
   * is logged and dropped; it must never surface as a failed stream.
   */
  getBackgroundWork(): AgentBackgroundWorkItem[] {
    return this.backgroundWork.list();
  }

  private readBackgroundWork(
    read: (source: ClaudeBackgroundWork) => AgentBackgroundWorkItem[] | null,
  ): AgentStreamEvent[] {
    try {
      const items = read(this.backgroundWork);
      return items ? [{ type: "background_work", provider: "claude", items }] : [];
    } catch (error) {
      this.logger.warn({ err: error }, "Could not read Claude background work");
      return [];
    }
  }

  private reportLostBackgroundWork(): void {
    this.dispatchEvents(this.readBackgroundWork((source) => source.loseRunning()));
  }

  private failRunningRuntimeTasks(): void {
    this.dispatchEvents(
      foldSubagentObservations(this.taskProtocolSource.failRunningTasks()).map(
        (event): AgentStreamEvent => ({ type: "provider_subagent", provider: "claude", event }),
      ),
    );
    this.reportLostBackgroundWork();
  }

  private startQueryPump(): void {
    if (this.closed || this.queryPumpPromise) {
      return;
    }

    const pump = this.runQueryPump().catch((error) => {
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
          err: error,
        },
        "provider.claude.query_pump.exit_unexpected",
      );
    });

    this.queryPumpPromise = pump;
    void pump.finally(() => {
      if (this.queryPumpPromise === pump) {
        this.queryPumpPromise = null;
      }
    });
  }

  private async runQueryPump(): Promise<void> {
    let activeQuery: Query;
    try {
      activeQuery = await this.ensureQuery();
    } catch (error) {
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
          err: error,
        },
        "provider.claude.query_pump.init_failed",
      );
      this.failActiveTurns(error instanceof Error ? error.message : "Claude stream failed");
      return;
    }

    let consecutiveInterruptAbortRecoveries = 0;
    const logRawMessage = (message: SDKMessage): void => {
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
          messageType: message.type,
          messageSubtype: "subtype" in message ? message.subtype : undefined,
          messageUuid: "uuid" in message ? message.uuid : undefined,
          rawEvent: message,
        },
        "provider.claude.raw_event",
      );
    };
    // Leaving the pump makes the SDK end the CLI, so a closed or retired query waits here too.
    const leavePump = async (message: SDKMessage): Promise<boolean> => {
      // A close still waiting for Claude's answer about unread messages needs the connection, and
      // Claude's own report of what became of them may arrive first.
      if (this.takingBackUnread && this.query === activeQuery) {
        this.forgetStartedMessage(message);
        return false;
      }
      await this.waitForRenewalBeforeStop();
      return true;
    };
    const handlePumpedMessage = async (message: SDKMessage): Promise<boolean> => {
      if (!this.ownsQuery(activeQuery)) return leavePump(message);
      this.processingSdkMessages++;
      try {
        this.runtimeSafety.observe(message);
        logRawMessage(message);
        consecutiveInterruptAbortRecoveries = 0;
        if (await this.handleMissingResumedConversation(message, activeQuery)) return true;
        if (!this.ownsQuery(activeQuery)) return leavePump(message);
        await this.routeSdkMessageFromPump(message);
        return false;
      } finally {
        this.processingSdkMessages--;
      }
    };
    const drainActiveQuery = async (): Promise<boolean> => {
      for await (const message of activeQuery) {
        if (await handlePumpedMessage(message)) {
          return true;
        }
      }
      return false;
    };
    try {
      while (!this.closed && this.query === activeQuery) {
        try {
          if (await drainActiveQuery()) {
            return;
          }
          if (!this.closed && this.query === activeQuery) {
            this.failActiveTurns("Claude stream ended before terminal result");
          }
          return;
        } catch (error) {
          if (
            !this.closed &&
            this.query === activeQuery &&
            this.shouldRecoverInterruptedQueryAbort(error, consecutiveInterruptAbortRecoveries)
          ) {
            consecutiveInterruptAbortRecoveries += 1;
            this.logger.debug(
              { recoveries: consecutiveInterruptAbortRecoveries },
              "Recovering Claude query pump after interrupt abort",
            );
            continue;
          }
          if (!this.closed && this.query === activeQuery) {
            await this.awaitRecentStderrAfterProcessExit(error);
            this.failActiveTurns(error instanceof Error ? error.message : "Claude stream failed");
          }
          return;
        }
      }
    } finally {
      if (this.query === activeQuery) {
        this.query = null;
        this.input = null;
        this.forgetUnsettledSteers();
      }
    }
  }

  private shouldSuppressStaleResult(message: SDKMessage): boolean {
    // Suppress stale results from interrupted requests. The cancel path already
    // emitted the terminal event; this result is leftover from the killed API
    // request. Consume the flag on ANY result so it doesn't linger.
    if (message.type === "result" && this.pendingInterruptAbort) {
      this.pendingInterruptAbort = false;
      if (message.subtype !== "success") {
        this.logger.debug("Suppressing stale non-success result from interrupted request");
        return true;
      }
    }
    if (message.type === "result" && message.subtype !== "success" && this.isAbortError(message)) {
      this.logger.debug("Suppressing abort result by content");
      return true;
    }
    return false;
  }

  /**
   * Claude's account of whether anything in the session is working, which is not the same as the
   * main session working: Claude Code 2.1.280 stays "running" for as long as any background
   * subagent is alive. So "running" never opens a turn.
   *
   * "idle" means nothing at all is running, so it closes an autonomous turn whatever opened it.
   * It never closes a foreground turn: an idle can trail the previous turn and land just after a
   * new send, and it must not end that send.
   *
   * Returns true when the frame was a state change, which is bookkeeping and never reaches the
   * timeline.
   */
  private consumeSessionStateChange(message: SDKMessage): boolean {
    if (message.type !== "system" || message.subtype !== "session_state_changed") {
      return false;
    }
    if (message.state === "idle") {
      this.mainTurnInFlight = false;
      this.completeAutonomousTurn();
    }
    return true;
  }

  /** Tracks mainTurnInFlight from Claude's own turn brackets (isClaudeTurnInit). */
  private observeMainTurnBracket(message: SDKMessage): void {
    if (message.type === "result") {
      this.mainTurnInFlight = false;
      return;
    }
    if (isClaudeTurnInit(message)) {
      this.mainTurnInFlight = true;
      // A new turn has begun, so the interrupted one is over. An interrupt that landed after its
      // turn had already ended gets no result, and the leftover flag would swallow this turn's.
      this.pendingInterruptAbort = false;
      return;
    }
    if (readClaudeCommandLifecycle(message)?.state === "started") {
      this.mainTurnInFlight = true;
    }
  }

  /**
   * Only the main session's own turn start opens an autonomous turn. Everything a background
   * subagent emits (its task frames, its own background jobs' notifications, rate limit events)
   * arrives outside one, and no result would ever close a turn it opened.
   */
  private opensAutonomousTurn(message: SDKMessage): boolean {
    return isClaudeTurnInit(message) && !this.activeForegroundTurnId;
  }

  private ownsQuery(query: Query): boolean {
    return !this.closed && this.query === query;
  }

  private async routeSdkMessageFromPump(message: SDKMessage): Promise<void> {
    await this.protectPrivateNativeMessage(message);
    if (this.consumeSessionStateChange(message)) {
      return;
    }
    this.observeMainTurnBracket(message);
    if (this.shouldSuppressStaleResult(message)) {
      return;
    }

    const isForeground = Boolean(this.activeForegroundTurnId);
    if (this.opensAutonomousTurn(message)) {
      this.startAutonomousTurn();
    }
    if (!isForeground && !this.autonomousTurn && message.type === "result") {
      return;
    }

    const turnId = this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? null;
    const identifiers = readEventIdentifiers(message);
    this.rememberTranscriptProgress(message, readTranscriptUuid(message));

    this.logger.trace(
      {
        agentId: this.agentId,
        provider: "claude",
        sessionId: this.claudeSessionId,
        turnId: turnId ?? undefined,
        messageType: message.type,
        identifiers,
        rawEvent: message,
      },
      "provider.claude.parsed_event",
    );

    const events = await this.buildPumpedMessageEvents(message, identifiers.messageId, turnId);

    if (events.length === 0) {
      return;
    }
    if (
      this.pendingInterruptAbort &&
      message.type === "result" &&
      events.some((event) => event.type === "turn_completed" || event.type === "turn_failed") &&
      (!this.activeForegroundTurnId || !this.foregroundHasVisibleActivity)
    ) {
      this.pendingInterruptAbort = false;
      this.logger.debug("Suppressing stale Claude interrupt terminal result");
      return;
    }
    this.trackPumpTurnActivity(events);
    this.dispatchEvents(events);
  }

  private trackPumpTurnActivity(events: AgentStreamEvent[]): void {
    for (const event of events) {
      if (event.type === "timeline") {
        if (event.item.type === "assistant_message") this.activeTurnHasAssistantText = true;
        if (event.item.type === "tool_call") this.activeTurnToolCalls += 1;
        if (this.activeForegroundTurnId) this.foregroundHasVisibleActivity = true;
      } else if (
        this.activeForegroundTurnId &&
        (event.type === "permission_requested" || event.type === "permission_resolved")
      ) {
        this.foregroundHasVisibleActivity = true;
      }
    }
  }

  private async buildPumpedMessageEvents(
    message: SDKMessage,
    messageIdHint: string | null,
    turnId: string | null,
  ): Promise<AgentStreamEvent[]> {
    const query = this.query;
    const messageEvents = await this.translateMessageToEvents(message, {
      suppressAssistantText: true,
      suppressReasoning: true,
    });
    if (
      this.closed ||
      this.query !== query ||
      (this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? null) !== turnId
    )
      return [];
    const assistantTimelineEvents = readClaudeParentToolUseId(message)
      ? []
      : this.timelineAssembler
          .consume({
            message,
            runId: turnId,
            messageIdHint,
          })
          .map(
            (item) =>
              ({
                type: "timeline",
                item,
                provider: "claude",
              }) satisfies AgentStreamEvent,
          );

    if (!readClaudeParentToolUseId(message)) {
      if (message.type === "assistant" && message.error) {
        this.withheldErrorReply.push(...assistantTimelineEvents.map((event) => event.item));
        return messageEvents;
      }
      if (
        message.type === "assistant" ||
        message.type === "user" ||
        message.type === "stream_event"
      ) {
        const released: AgentStreamEvent[] = [];
        this.releaseWithheldErrorReply(released);
        return [...released, ...messageEvents, ...assistantTimelineEvents];
      }
    }
    return [...messageEvents, ...assistantTimelineEvents];
  }

  private async handleMissingResumedConversation(
    message: SDKMessage,
    activeQuery: Query,
  ): Promise<boolean> {
    const staleResumeError = this.readMissingResumedConversationError(message);
    if (!staleResumeError) {
      return false;
    }

    this.logger.warn(
      {
        error: staleResumeError,
      },
      "Claude resumed session no longer exists; invalidating persisted session",
    );

    this.failActiveTurns(staleResumeError);
    // Ending the input retires the process on purpose. Detach first so its exit
    // is not reported as a crash.
    const retiredChild = this.childProcess;
    const retiredInput = this.input;
    this.childProcess = null;
    // Wait detached, holding the handles: an exit during the wait is then not a crash, and
    // nothing started meanwhile is ended in its place.
    await this.waitForRenewalBeforeStop();
    retiredInput?.end();
    await this.awaitWithTimeout(
      activeQuery.return?.(),
      "query pump return on missing resumed conversation",
    );
    // Tree-kill for the same reason the restart path does: MCP children of the
    // retired claude process outlive it otherwise.
    if (retiredChild) {
      await terminateWithTreeKill(retiredChild, {
        gracefulTimeoutMs: 2_000,
        forceTimeoutMs: 2_000,
      }).catch(() => {
        /* process may already be dead */
      });
    }
    if (this.query === activeQuery) {
      this.query = null;
      this.input = null;
      this.forgetUnsettledSteers();
    }
    this.persistence = null;
    this.persistedHistory = [];
    this.persistedProviderSubagentEvents = [];
    this.historyPending = false;
    this.cachedRuntimeInfo = null;
    this.queryRestartNeeded = false;
    this.autonomousTurn = null;
    this.activeForegroundTurnId = null;
    this.activeForegroundQuery = null;
    this.activeForegroundInput = null;
    this.syncTurnState("missing resumed conversation");
    return true;
  }

  /**
   * Interrupts Claude only when a turn of its main session is running. With nothing running there
   * is nothing to stop but our own queued messages, so those are withdrawn instead: an interrupt
   * would reach only background helpers (and kill them on a CLI that ignores
   * perTaskStopAffordance), and no result would follow to consume pendingInterruptAbort.
   */
  private async interruptActiveTurn(claudeStartedTurn = this.mainTurnInFlight): Promise<void> {
    const queryToInterrupt = this.query;
    if (!queryToInterrupt || typeof queryToInterrupt.interrupt !== "function") {
      this.logger.trace(
        {
          agentId: this.agentId,
          provider: "claude",
          sessionId: this.claudeSessionId,
          turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? undefined,
        },
        "provider.claude.interrupt.no_query",
      );
      return;
    }
    if (claudeStartedTurn) {
      this.pendingInterruptAbort = true;
      await this.withdrawUnstartedMessages(queryToInterrupt);
    } else {
      // Claude can dequeue a message for its next turn before announcing it started; withdrawing
      // it is then a no-op, and only an interrupt stops it. Withdraw once: a prompt sent while
      // this withdrawal was in flight belongs to the next turn.
      if (await this.withdrawUnstartedMessages(queryToInterrupt)) return;
      this.pendingInterruptAbort = true;
    }
    try {
      await this.awaitWithTimeout(
        queryToInterrupt.interrupt(),
        "interruptActiveTurn query.interrupt()",
      );
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to interrupt active turn");
    }
  }

  /**
   * Interrupt means interrupt: a message Claude never started dies with the turn instead of
   * resuming it. One already dequeued cannot be recalled, and does not need to be, since the
   * interrupt kills it. Returns whether Claude confirmed every message withdrawn.
   */
  private async withdrawUnstartedMessages(query: Query): Promise<boolean> {
    const uuids = [...this.unstartedMessageUuids];
    this.unstartedMessageUuids.clear();
    this.permissionClearingSteerUuids.clear();
    if (uuids.length === 0) return true;
    // The SDK runtime supports this, but its public Query type has not caught up. Keep the
    // compatibility escape hatch inside the Claude adapter.
    const cancelAsyncMessage = (
      query as Query & {
        cancelAsyncMessage?: (uuid: string) => Promise<boolean>;
      }
    ).cancelAsyncMessage;
    if (!cancelAsyncMessage) return false;
    let withdrewAll = true;
    for (const uuid of uuids) {
      try {
        // A message Claude would not give back was already dequeued; its own lifecycle frame
        // says what became of it.
        if (await cancelAsyncMessage.call(query, uuid)) this.settleSteer(uuid, "withdrawn");
        else withdrewAll = false;
      } catch (error) {
        withdrewAll = false;
        this.logger.warn({ err: error }, "Failed to withdraw a queued Claude message");
      }
    }
    return withdrewAll;
  }

  private async translateMessageToEvents(
    message: SDKMessage,
    options?: {
      suppressAssistantText?: boolean;
      suppressReasoning?: boolean;
    },
  ): Promise<AgentStreamEvent[]> {
    const parentToolUseId = readClaudeParentToolUseId(message);
    if (parentToolUseId) {
      return this.translateSidechainFrameToEvents(message, parentToolUseId);
    }

    const events: AgentStreamEvent[] = [];
    this.appendTaskStateEvent(message, events);

    // Subagent identity and lifecycle are announced by Claude Code's task protocol, so they are
    // read rather than inferred from sidechain frames. `task_started` precedes the child's first
    // frame, so the descriptor exists before any timeline item lands on it.
    const subagentObservations = this.taskProtocolSource.observe(message);
    for (const event of foldSubagentObservations(subagentObservations)) {
      events.push({ type: "provider_subagent", provider: "claude", event });
    }
    this.releaseFinishedSubagentToolCalls(subagentObservations);
    // After the task protocol, which is what knows a subagent started the work.
    events.push(...this.readBackgroundWork((source) => source.observe(message)));
    for (const observation of subagentObservations) {
      if (observation.kind !== "declared") continue;
      if (!this.taskProtocolSource.needsSyntheticParentToolCard(observation.id)) continue;
      const card = this.buildSubagentToolCallCard(observation);
      if (card) events.push(card);
    }
    if (message.type !== "system") {
      const sessionCapture = this.captureSessionIdFromMessage(message);
      if (sessionCapture.notice) {
        events.push({
          type: "timeline",
          provider: "claude",
          item: sessionCapture.notice,
        });
      }
      if (sessionCapture.threadStartedSessionId) {
        events.push({
          type: "thread_started",
          provider: "claude",
          sessionId: sessionCapture.threadStartedSessionId,
        });
      }
    }

    this.observeUsageLimit(message);
    this.forgetStartedMessage(message);

    switch (message.type) {
      case "system":
        await this.appendSystemMessageEvents(message, events);
        break;
      case "user":
        await this.appendUserMessageEvents(message, events);
        this.appendSidechainResultEvents(message, events);
        break;
      case "assistant": {
        const timelineItems = await this.mapBlocksToTimeline(message.message.content, {
          suppressAssistantText: options?.suppressAssistantText ?? false,
          suppressReasoning: options?.suppressReasoning ?? false,
        });
        for (const item of timelineItems) {
          events.push({ type: "timeline", item, provider: "claude" });
        }
        this.appendSidechainResultEvents(message, events);
        break;
      }
      case "stream_event":
        await this.appendStreamEventEvents(message, events, options);
        break;
      case "result":
        await this.appendSavedCompactionInspections(events);
        this.pendingCompactionInspections.clear();
        this.appendResultEvents(message, events);
        break;
      default:
        break;
    }

    return events;
  }

  /**
   * Once Claude has started a message, or cancelled it, there is nothing left to withdraw on
   * interrupt.
   */
  private forgetStartedMessage(message: unknown): void {
    const lifecycle = readClaudeCommandLifecycle(message);
    if (!lifecycle || lifecycle.state === "queued") return;
    this.unstartedMessageUuids.delete(lifecycle.commandUuid);
    this.permissionClearingSteerUuids.delete(lifecycle.commandUuid);
    // "completed" without an earlier "started" still means Claude took the message.
    this.settleSteer(
      lifecycle.commandUuid,
      lifecycle.state === "cancelled" ? "withdrawn" : "started",
    );
  }

  /**
   * The CLI that held these steers is gone, so no report can come and nothing is left to
   * withdraw. Only steers: a new turn may already have added its own prompt.
   */
  private forgetUnsettledSteers(): void {
    for (const uuid of this.settlementClientIds.keys()) this.unstartedMessageUuids.delete(uuid);
    this.settlementClientIds.clear();
  }

  /** Tell the caller that asked what became of its steer, once. */
  private settleSteer(uuid: string, outcome: "started" | "withdrawn"): void {
    const clientMessageId = this.settlementClientIds.get(uuid);
    if (!clientMessageId) return;
    this.settlementClientIds.delete(uuid);
    this.pushEvent({ type: "steer_settled", provider: "claude", clientMessageId, outcome });
  }

  private appendTaskStateEvent(message: SDKMessage, events: AgentStreamEvent[]): void {
    const item = this.taskState.observe(message);
    if (item) events.push({ type: "timeline", provider: "claude", item });
  }

  /**
   * A frame from inside a subagent, routed to that child rather than the parent's transcript.
   */
  private translateSidechainFrameToEvents(
    message: SDKMessage,
    parentToolUseId: string,
  ): AgentStreamEvent[] {
    const canonicalSubagentId = this.taskProtocolSource.resolveSubagentId(parentToolUseId);
    // Once a CLI announces its tasks it announces all of them, so a frame for one that was never
    // declared is work the filter already rejected — a workflow child, ambient housekeeping, a
    // grandchild announced in someone else's session. Attributing it anyway materializes exactly
    // what the filter prevents: a nameless descriptor stuck running, plus a timeline no surface
    // can open, both held for the session's lifetime.
    if (this.taskProtocolSource.announcesTasks && !canonicalSubagentId) {
      return [];
    }
    // The child's own frames are the only place its model appears; the task protocol does not
    // announce it. Read per frame rather than snapshotting, since a provider can swap models
    // mid-flight on overload or refusal fallback.
    const runtimeEvents = foldSubagentObservations(
      this.taskProtocolSource.observeSidechainFrame(
        message,
        canonicalSubagentId ?? parentToolUseId,
      ),
    ).map((event): AgentStreamEvent => ({ type: "provider_subagent", provider: "claude", event }));
    const routedId = canonicalSubagentId ?? parentToolUseId;
    const settled = this.settledSubagentToolCalls.get(routedId);
    const sidechainEvents = this.sidechainTracker.handleMessage(message, routedId).map((event) => {
      if (event.type === "timeline" && settled?.turnId) event.turnId = settled.turnId;
      return event;
    });
    return [...runtimeEvents, ...sidechainEvents];
  }

  /**
   * The Task card in the parent transcript, built from the declaration.
   *
   * The sidechain tracker also emits this card when it first sees the child, and the two
   * collapse on the shared tool-call id. Emitting it at declaration matters because a
   * backgrounded subagent produces no sidechain frames at all — verified on the wire — so the
   * tracker never runs for one and its card would otherwise stay an unlabeled "Task".
   */
  private buildSubagentToolCallCard(
    declaration: Extract<SubagentObservation, { kind: "declared" }>,
  ): AgentStreamEvent | null {
    // The launching sidechain already owns and renders this tool call. Mirroring it into the
    // managed parent's transcript would flatten both the card and the child relationship.
    if (declaration.parentSubagentId) return null;
    const toolCall = mapClaudeRunningToolCall({
      name: "Task",
      callId: declaration.id,
      input: null,
      output: null,
    });
    if (!toolCall) return null;
    return {
      type: "timeline",
      provider: "claude",
      item: { ...toolCall, detail: buildClaudeSubagentCardDetail(declaration) },
    };
  }

  private appendSidechainResultEvents(message: SDKMessage, events: AgentStreamEvent[]): void {
    const content = toObjectRecord(toObjectRecord(message)?.message)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const chunk = toObjectRecord(block);
      if (chunk?.type !== "tool_result" || typeof chunk.tool_use_id !== "string") continue;
      events.push(
        ...this.sidechainTracker.finish(chunk.tool_use_id, chunk.is_error ? "failed" : "completed"),
      );
    }
  }

  private async emitSubmittedUserMessage(
    message: Extract<SDKMessage, { type: "user" }>,
    turnId: string,
    clientMessageId?: string,
  ): Promise<void> {
    const events: AgentStreamEvent[] = [];
    await this.appendUserMessageEvents(message, events);
    if (this.activeForegroundTurnId !== turnId) return;
    if (events.length === 0) {
      return;
    }
    this.foregroundHasVisibleActivity = true;
    for (const event of events) {
      if (event.type === "timeline") {
        const item =
          event.item.type === "user_message" && clientMessageId
            ? { ...event.item, clientMessageId }
            : event.item;
        this.notifySubscribers({ ...event, item, turnId });
      } else {
        this.notifySubscribers(event);
      }
    }
  }

  private async appendSystemMessageEvents(
    message: Extract<SDKMessage, { type: "system" }>,
    events: AgentStreamEvent[],
  ): Promise<void> {
    if (message.subtype === "init") {
      if (this.config.factoryReviewHead) {
        try {
          verifyFactoryReviewInit(message, this.config.cwd);
        } catch (error) {
          this.queryRestartNeeded = true;
          this.query?.close();
          throw error;
        }
      }
      const sessionUpdate = this.handleSystemMessage(message);
      if (sessionUpdate.notice) {
        events.push({
          type: "timeline",
          provider: "claude",
          item: sessionUpdate.notice,
        });
      }
      if (sessionUpdate.threadStartedSessionId) {
        events.push({
          type: "thread_started",
          provider: "claude",
          sessionId: sessionUpdate.threadStartedSessionId,
        });
      }
      return;
    }
    if (message.subtype === "status") {
      this.appendSystemStatusEvents(message, events);
      return;
    }
    if (message.subtype === "compact_boundary") {
      this.compactionFinished = true;
      this.compactionMarkerOpen = false;
      const compactMetadata = readCompactionMetadata(message);
      events.push({
        type: "timeline",
        item: {
          type: "compaction",
          status: "completed",
          trigger: compactMetadata?.trigger === "manual" ? "manual" : "auto",
          preTokens: compactMetadata?.preTokens,
        },
        provider: "claude",
      });
      const boundary = events.at(-1);
      if (boundary?.type === "timeline" && boundary.item.type === "compaction") {
        boundary.item.compactionId = message.uuid;
        boundary.item.inspection = {
          summary: { type: "unavailable", reason: "not_exposed" },
          ...(compactMetadata?.postTokens !== undefined
            ? { postTokens: compactMetadata.postTokens }
            : {}),
        };
        this.pendingCompactionInspections.set(message.uuid, boundary.item);
      }
      await this.appendSavedCompactionInspections(events);
      events.push(this.contextUsage.buildCompactionUsageEvent(compactMetadata?.postTokens));
      return;
    }
    if (message.subtype === "task_notification") {
      this.appendTaskNotificationEvents(message, events);
      return;
    }
    if (message.subtype === "task_progress") {
      return;
    }
  }

  private appendSystemStatusEvents(
    message: Extract<SDKMessage, { type: "system"; subtype: "status" }>,
    events: AgentStreamEvent[],
  ): void {
    // Claude Code reports a mode it switched to on its own, such as entering
    // plan mode with the EnterPlanMode tool, through the status message.
    if (
      isPermissionMode(message.permissionMode) &&
      this.observePermissionMode(message.permissionMode)
    ) {
      events.push({
        type: "mode_changed",
        provider: "claude",
        currentModeId: this.currentMode,
        availableModes: this.availableModes,
      });
    }
    const status = toObjectRecord(message)?.status;
    if (status === "compacting") {
      this.compacting = true;
      this.compactionFinished = false;
      // Claude Code repeats this status every 30 seconds until the compaction
      // finishes. Each repeat used to open its own marker, and the app only ever
      // resolves one of them, so the rest stayed on "Compacting..." forever.
      if (!this.compactionMarkerOpen) {
        this.compactionMarkerOpen = true;
        events.push({
          type: "timeline",
          item: { type: "compaction", status: "loading" },
          provider: "claude",
        });
      }
    }
  }

  private async appendSavedCompactionInspections(events: AgentStreamEvent[]): Promise<void> {
    if (this.pendingCompactionInspections.size === 0 || !this.claudeSessionId) return;
    const historyPath = await this.resolveHistoryPath(this.claudeSessionId);
    if (!historyPath) return;
    let summaries: Map<string, string>;
    try {
      summaries = readClaudeCompactionSummaries(await fs.promises.readFile(historyPath, "utf8"));
    } catch (error) {
      this.logger.warn({ err: error }, "Could not read saved compaction summaries");
      return;
    }
    for (const [id, item] of this.pendingCompactionInspections) {
      const text = summaries.get(id);
      if (text === undefined) continue;
      events.push({
        type: "timeline",
        provider: "claude",
        item: {
          ...item,
          inspection: { ...item.inspection, summary: { type: "text", text } },
        },
      });
      this.pendingCompactionInspections.delete(id);
    }
  }

  private appendTaskNotificationEvents(
    message: Extract<SDKMessage, { type: "system"; subtype: "task_notification" }>,
    events: AgentStreamEvent[],
  ): void {
    const taskUseId = message.tool_use_id;
    const cachedTool = taskUseId ? this.toolUseCache.get(taskUseId) : undefined;
    // The task protocol owns provider-subagent identity. Workflow launch results arrive before
    // their terminal notification and clear toolUseCache, so the cache is only a fallback for
    // older Claude streams which do not announce tasks.
    if (
      this.taskProtocolSource.isDeclaredTask(message.task_id) ||
      isClaudeSubagentToolName(cachedTool?.name)
    ) {
      return;
    }
    const taskNotificationItem = mapTaskNotificationSystemRecordToToolCall(message);
    const ownerSubagentId = this.taskProtocolSource.resolveTaskOwner(message.task_id, taskUseId);
    if (taskNotificationItem && ownerSubagentId) {
      events.push({
        type: "provider_subagent",
        provider: "claude",
        event: { type: "timeline", id: ownerSubagentId, item: taskNotificationItem },
      });
      return;
    }
    if (taskNotificationItem) {
      events.push({
        type: "timeline",
        item: taskNotificationItem,
        provider: "claude",
      });
    }
  }

  private async appendUserMessageEvents(
    message: Extract<SDKMessage, { type: "user" }>,
    events: AgentStreamEvent[],
  ): Promise<void> {
    if (isSyntheticUserEntry(message)) {
      return;
    }
    if (this.compacting) {
      this.compacting = false;
      return;
    }
    const messageId =
      typeof message.uuid === "string" && message.uuid.length > 0 ? message.uuid : undefined;
    if (messageId && this.emittedUserMessageIds.has(messageId)) {
      return;
    }
    this.rememberUserMessageId(messageId);
    this.rememberEmittedUserMessageId(messageId);
    const content = message.message?.content;
    const taskNotificationItem = mapTaskNotificationUserContentToToolCall({
      content,
      messageId,
    });
    if (taskNotificationItem) {
      this.appendUserTaskNotificationEvent(taskNotificationItem, events);
      return;
    }
    if (typeof content === "string" && content.length > 0) {
      if (!isClaudeTranscriptNoiseText(content)) {
        events.push({
          type: "timeline",
          item: {
            type: "user_message",
            text: content,
            ...(messageId ? { messageId } : {}),
          },
          provider: "claude",
        });
      }
      return;
    }
    if (Array.isArray(content)) {
      await this.appendUserContentArrayEvents(content, messageId, events);
    }
  }

  private appendUserTaskNotificationEvent(
    item: Extract<AgentTimelineItem, { type: "tool_call" }>,
    events: AgentStreamEvent[],
  ): void {
    const taskId = typeof item.metadata?.taskId === "string" ? item.metadata.taskId : undefined;
    const toolUseId =
      typeof item.metadata?.toolUseId === "string" ? item.metadata.toolUseId : undefined;
    if (taskId && this.taskProtocolSource.isDeclaredTask(taskId)) return;
    const ownerSubagentId = taskId
      ? this.taskProtocolSource.resolveTaskOwner(taskId, toolUseId)
      : undefined;
    if (ownerSubagentId) {
      events.push({
        type: "provider_subagent",
        provider: "claude",
        event: { type: "timeline", id: ownerSubagentId, item },
      });
      return;
    }
    events.push({ type: "timeline", item, provider: "claude" });
  }

  private async appendUserContentArrayEvents(
    content: ReadonlyArray<unknown>,
    messageId: string | undefined,
    events: AgentStreamEvent[],
  ): Promise<void> {
    const timelineItems = await this.mapBlocksToTimeline(content, {
      textMessageType: "user_message",
    });
    for (const item of timelineItems) {
      if (item.type === "user_message" && messageId && !item.messageId) {
        events.push({
          type: "timeline",
          item: { ...item, messageId },
          provider: "claude",
        });
        continue;
      }
      events.push({ type: "timeline", item, provider: "claude" });
    }
  }

  private async appendStreamEventEvents(
    message: Extract<SDKMessage, { type: "stream_event" }>,
    events: AgentStreamEvent[],
    options: { suppressAssistantText?: boolean; suppressReasoning?: boolean } | undefined,
  ): Promise<void> {
    const usageUpdatedEvent = this.contextUsage.buildStreamUsageEvent(message.event);
    if (usageUpdatedEvent) {
      events.push(usageUpdatedEvent);
    }
    const timelineItems = await this.mapPartialEvent(message.event, {
      suppressAssistantText: options?.suppressAssistantText ?? false,
      suppressReasoning: options?.suppressReasoning ?? false,
    });
    for (const item of timelineItems) {
      events.push({ type: "timeline", item, provider: "claude" });
    }
  }

  private appendResultEvents(
    message: Extract<SDKMessage, { type: "result" }>,
    events: AgentStreamEvent[],
  ): void {
    const usage = this.convertUsage(message);
    const signInRejected = this.activeTurnSignInRejected;
    this.activeTurnSignInRejected = false;
    if (this.appendUsageLimitStop(message, events, usage)) return;
    // Claude Code reports a turn that stopped on an API error (a usage limit, an overloaded or
    // rejected request) as `success` with `is_error`, carrying the error text in `result`.
    if (message.subtype === "success" && message.is_error) {
      const withheld = this.withheldErrorReply;
      this.withheldErrorReply = [];
      const resultText = typeof message.result === "string" ? message.result.trim() : "";
      const withheldText = withheld
        .map((item) => (item.type === "assistant_message" ? item.text : ""))
        .join("\n")
        .trim();
      if (usage) events.push({ type: "usage_updated", provider: "claude", usage });
      events.push(...this.sidechainTracker.finishAll("failed"));
      events.push(
        this.buildResultFailedEvent(
          resultText || withheldText || "Claude run failed",
          signInRejected,
        ),
      );
      return;
    }
    const releasedErrorReply = this.withheldErrorReply.length > 0;
    this.releaseWithheldErrorReply(events);
    if (message.subtype === "success") {
      events.push(...this.sidechainTracker.finishAll("completed"));
      // Built-in slash commands (e.g. /voice, /usage, "Unknown command: …")
      // run client-side in the Claude CLI with no model turn — output_tokens
      // is 0 and the user-visible text is carried in `result`. Surface it only
      // when the turn has not already emitted assistant text so zero-token
      // accounting from provider gateways does not duplicate streamed output.
      const resultText = typeof message.result === "string" ? message.result.trim() : "";
      const outputTokens = message.usage?.output_tokens;
      if (
        resultText.length > 0 &&
        outputTokens === 0 &&
        !this.activeTurnHasAssistantText &&
        !releasedErrorReply
      ) {
        events.push({
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            text: resultText,
            messageId: message.uuid,
          },
        });
      }
      events.push({ type: "turn_completed", provider: "claude", usage });
      return;
    }
    const errorMessage =
      "errors" in message && Array.isArray(message.errors) && message.errors.length > 0
        ? message.errors.join("\n")
        : "Claude run failed";
    if (usage) events.push({ type: "usage_updated", provider: "claude", usage });
    events.push(...this.sidechainTracker.finishAll("failed"));
    events.push(this.buildResultFailedEvent(errorMessage, signInRejected));
  }

  private releaseWithheldErrorReply(events: AgentStreamEvent[]): void {
    if (this.withheldErrorReply.length === 0) return;
    for (const item of this.withheldErrorReply) {
      events.push({ type: "timeline", item, provider: "claude" });
    }
    this.withheldErrorReply = [];
  }

  private createClaudeSessionChangedNotice(
    oldSessionId: string,
    newSessionId: string,
  ): AgentTimelineItem {
    return {
      type: "assistant_message",
      text: `Claude switched to a new session: ${oldSessionId} -> ${newSessionId}`,
    };
  }

  private captureSessionIdFromMessage(message: SDKMessage): {
    threadStartedSessionId: string | null;
    notice: AgentTimelineItem | null;
  } {
    const msgRecord = toObjectRecord(message) ?? {};
    const sessionId = extractSessionIdRaw({
      session_id: msgRecord.session_id,
      sessionId: msgRecord.sessionId,
      session: isObjectRecord(msgRecord.session) ? { id: msgRecord.session.id } : null,
    }).trim();
    if (!sessionId) {
      return { threadStartedSessionId: null, notice: null };
    }
    if (this.claudeSessionId === null) {
      this.claudeSessionId = sessionId;
      this.pendingFreshSessionId = null;
      this.persistence = null;
      return { threadStartedSessionId: sessionId, notice: null };
    }
    if (this.claudeSessionId === sessionId) {
      this.pendingFreshSessionId = null;
      return { threadStartedSessionId: null, notice: null };
    }
    const oldSessionId = this.claudeSessionId;
    // Session ID changed mid-stream (e.g. a hook caused Claude to restart
    // with a new session). Accept the new ID and continue — the turn should
    // not be failed just because the underlying subprocess cycled.
    this.logger.warn(
      { existingSessionId: this.claudeSessionId, newSessionId: sessionId },
      "Claude session ID changed in message; accepting new session",
    );
    this.claudeSessionId = sessionId;
    this.pendingFreshSessionId = null;
    this.persistence = null;
    return {
      threadStartedSessionId: sessionId,
      notice: this.createClaudeSessionChangedNotice(oldSessionId, sessionId),
    };
  }

  private handleSystemMessage(message: SDKSystemMessage): {
    threadStartedSessionId: string | null;
    notice: AgentTimelineItem | null;
  } {
    if (message.subtype !== "init") {
      return { threadStartedSessionId: null, notice: null };
    }

    const msgRecord = toObjectRecord(message) ?? {};
    const newSessionId = extractSessionIdRaw({
      session_id: msgRecord.session_id,
      sessionId: msgRecord.sessionId,
      session: isObjectRecord(msgRecord.session) ? { id: msgRecord.session.id } : null,
    }).trim();
    if (!newSessionId) {
      return { threadStartedSessionId: null, notice: null };
    }
    const existingSessionId = this.claudeSessionId;
    let threadStartedSessionId: string | null = null;
    let notice: AgentTimelineItem | null = null;

    if (existingSessionId === null) {
      this.claudeSessionId = newSessionId;
      this.pendingFreshSessionId = null;
      threadStartedSessionId = newSessionId;
      this.logger.debug({ sessionId: newSessionId }, "Claude session ID set for the first time");
    } else if (existingSessionId === newSessionId) {
      this.pendingFreshSessionId = null;
      this.logger.debug({ sessionId: newSessionId }, "Claude session ID unchanged (same value)");
    } else {
      // Session ID changed in an init message (e.g. a hook restarted Claude
      // with a new session mid-turn). Accept the new ID and continue.
      this.logger.warn(
        { existingSessionId, newSessionId },
        "Claude session ID changed in init message; accepting new session",
      );
      this.claudeSessionId = newSessionId;
      this.pendingFreshSessionId = null;
      threadStartedSessionId = newSessionId;
      notice = this.createClaudeSessionChangedNotice(existingSessionId, newSessionId);
    }
    this.availableModes = DEFAULT_MODES;
    this.observePermissionMode(message.permissionMode);
    this.persistence = null;
    if (message.model) {
      const runtimeContextWindowMaxTokens = getClaudeContextWindowMaxTokens(message.model);
      // Seed usage before the first result, including settings-resolved aliases.
      // A repeated init for the same model must retain the SDK's reported limit.
      if (message.model !== this.lastRuntimeModel && runtimeContextWindowMaxTokens !== undefined) {
        this.contextUsage.setInitialContextWindowMaxTokens(runtimeContextWindowMaxTokens);
      }
      const normalizedRuntimeModel = normalizeClaudeRuntimeModelId(message.model);
      this.logger.debug(
        { runtimeModel: message.model, normalizedRuntimeModel },
        "Captured runtime model from SDK init",
      );
      if (normalizedRuntimeModel) {
        this.lastOptionsModel = normalizedRuntimeModel;
      } else if (!this.lastOptionsModel) {
        this.lastOptionsModel = this.config.model ?? null;
      }
      this.lastRuntimeModel = message.model;
      this.cachedRuntimeInfo = null;
    }
    return { threadStartedSessionId, notice };
  }

  /** Records a mode Claude Code reports, returning whether it differs from the current one. */
  private observePermissionMode(mode: PermissionMode): boolean {
    if (this.config.factoryReviewHead && mode !== "plan") {
      this.queryRestartNeeded = true;
      this.query?.close();
      throw new Error("Claude attempted to change the Factory Reviewer permission mode.");
    }
    const changed = this.currentMode !== mode;
    this.currentMode = mode;
    this.endDeleteCheckOffOutsideBypass();
    if (mode !== "plan") {
      this.planResumeMode = mode;
    }
    return changed;
  }

  private readMissingResumedConversationError(message: SDKMessage): string | null {
    if (message.type !== "result" || message.subtype !== "error_during_execution") {
      return null;
    }
    if (!this.claudeSessionId) {
      return null;
    }
    const errors = "errors" in message && Array.isArray(message.errors) ? message.errors : [];
    for (const entry of errors) {
      if (typeof entry !== "string") {
        continue;
      }
      const match = entry.match(/^No conversation found with session ID:\s*(.+)$/);
      if (!match) {
        continue;
      }
      if (match[1]?.trim() === this.claudeSessionId) {
        return entry.trim();
      }
    }
    return null;
  }

  private convertUsage(message: SDKResultMessage): AgentUsage | undefined {
    const modelId = this.lastRuntimeModel ?? this.config.model;
    const usage = this.contextUsage.buildResultUsage(message, modelId);
    if (usage?.contextWindowMaxTokens !== undefined) {
      recordObservedClaudeContextWindow(modelId, usage.contextWindowMaxTokens, this.paseoHome);
    }
    return usage;
  }

  private handlePermissionRequest: CanUseTool = async (
    toolName,
    input,
    options,
  ): Promise<PermissionResult> => {
    if (toolName === "AskUserQuestion" && hasInternalPaseoMcpServer(this.config)) {
      return {
        behavior: "deny",
        message:
          "Use the Paseo update_questions MCP tool instead of AskUserQuestion so your question appears in Open questions.",
      };
    }
    const requestId = `permission-${randomUUID()}`;
    const kind = resolvePermissionKind(toolName, input);
    const requestInput = normalizeClaudeAskUserQuestionRequestInput(toolName, input);
    const metadata: AgentMetadata = {};
    if (options.toolUseID) {
      metadata.toolUseId = options.toolUseID;
    }
    // When it was asked, kept with the request: a hosted session outlives a daemon restart, and the
    // owner escalation is timed from this (#659).
    metadata.askedAt = new Date().toISOString();
    if (toolName === "ExitPlanMode" && typeof input.plan === "string") {
      metadata.planText = input.plan;
    }
    recordPromptReason(metadata, options);
    this.logger.debug(
      {
        requestId,
        toolName,
        optionKeys: Object.keys(options).filter((key) => key !== "signal"),
      },
      "Claude permission request options",
    );
    const reason = kind === "tool" ? describeClaudePermissionReason(options) : undefined;
    // Await only when an automatic answer may apply, so an ordinary request is raised at once.
    const pending =
      kind === "tool" ? this.answerToolPrompt(toolName, input, options, metadata) : null;
    if (pending) {
      const automatic = await pending;
      if (automatic) return automatic;
    }
    const toolDetail =
      kind === "tool"
        ? mapClaudeRunningToolCall({
            name: toolName,
            callId: options.toolUseID ?? requestId,
            input,
            output: null,
          })?.detail
        : undefined;

    const request: AgentPermissionRequest = {
      id: requestId,
      provider: "claude",
      name: toolName,
      kind,
      ...buildClaudeQuestionPermissionSummary(toolName, input),
      ...(kind === "tool" && options.title
        ? { title: flattenPromptText(options.title, MAX_REASON_LENGTH) }
        : {}),
      ...describePrompt(reason, metadata.autoAnswerStopped),
      input: requestInput,
      detail: toolDetail,
      suggestions: options.suggestions?.map((suggestion) => ({
        ...suggestion,
      })),
      actions: kind === "plan" ? buildClaudePlanPermissionActions(this.planResumeMode) : undefined,
      metadata: Object.keys(metadata).length ? metadata : undefined,
    };

    this.pushEvent({
      type: "permission_requested",
      provider: "claude",
      request,
    });

    if (this.permissionClearingSteerUuids.size > 0) {
      return this.resolveDeniedPermission(request, {
        behavior: "deny",
        message: STEER_SUPERSEDED_PERMISSION_MESSAGE,
      });
    }

    return await new Promise<PermissionResult>((resolve, reject) => {
      const cleanupFns: Array<() => void> = [];
      const cleanup = () => {
        while (cleanupFns.length) {
          const fn = cleanupFns.pop();
          try {
            fn?.();
          } catch {
            // ignore cleanup errors
          }
        }
      };

      const abortHandler = () => {
        this.pendingPermissions.delete(requestId);
        cleanup();
        this.pushEvent({
          type: "permission_resolved",
          provider: "claude",
          requestId,
          resolution: { behavior: "deny", message: "Permission request canceled" },
        });
        reject(new Error("Permission request aborted"));
      };

      if (options?.signal) {
        if (options.signal.aborted) {
          abortHandler();
          return;
        }
        options.signal.addEventListener("abort", abortHandler, { once: true });
        cleanupFns.push(() => options.signal?.removeEventListener("abort", abortHandler));
      }

      this.pendingPermissions.set(requestId, {
        request,
        resolve,
        reject,
        cleanup,
      });
    });
  };

  /** An automatic answer to a tool prompt, or null at once when none can apply. */
  private answerToolPrompt(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    metadata: AgentMetadata,
  ): PermissionResult | Promise<PermissionResult | null> | null {
    const hook = this.hookAsks.about(options.requestId);
    const unchecked =
      hook?.asked === false ? this.answerWithoutDeleteCheck(toolName, input, options) : null;
    if (unchecked) return unchecked;
    const verdict = this.scanForAutoAnswer(toolName, input, options, metadata);
    if (hook?.asked !== false) {
      // The prompt itself names only the removal check, so the card says what else is behind it.
      if (removalCheckKind(options) && (hook || verdict.answer || this.deleteCheckOff))
        metadata.autoAnswerStopped = describeHookAsk(hook);
      return null;
    }
    return verdict.answer ? this.answerOrNoteBound(verdict, input, options, metadata) : null;
  }

  /**
   * Answers the removal check's prompt in a thread whose delete check the owner turned off, whatever
   * the command deletes. Null to go on as usual: questions and plans never come here, and an ask
   * rule of the owner's, any prompt that does not say it is that check, a cancelled call or a newer
   * owner message still decide as they do without the mark. Each answer leaves a log line and a note
   * in the conversation.
   */
  private answerWithoutDeleteCheck(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): PermissionResult | null {
    const mark = activeDeleteCheckOff(
      { deleteCheckOff: this.deleteCheckOff ?? undefined },
      { id: this.agentId, modeId: this.currentMode },
    );
    const kind = mark ? removalCheckKind(options) : null;
    if (!mark || !kind || options.signal?.aborted) return null;
    if (this.permissionClearingSteerUuids.size > 0) return null;
    const command = typeof input.command === "string" ? input.command : JSON.stringify(input);
    const answeredAt = new Date().toISOString();
    // The command and Claude Code's reason may name private paths or hold secrets, so the log keeps
    // only the kind of reason and the command's digest and length.
    this.logger.info(
      {
        toolUseId: options.toolUseID,
        toolName,
        reason: kind,
        commandSha256: createHash("sha256").update(command).digest("hex"),
        commandLength: command.length,
        deleteCheckOffSince: mark.at,
        answeredAt,
      },
      "Approved without a delete check: the owner turned it off for this thread",
    );
    this.enqueueTimeline({
      type: "notification",
      level: "info",
      message: "Approved without a delete check: you turned it off for this thread.",
      details: [
        `Tool: ${toolName}`,
        `Reason from Claude Code: ${options.decisionReason}`,
        `Time: ${answeredAt}`,
        "Command:",
        command,
      ].join("\n"),
    });
    return { behavior: "allow", updatedInput: input };
  }

  /** Scans a tool request for the automatic answer, recording a delete it finds for the card. */
  private scanForAutoAnswer(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    metadata: AgentMetadata,
  ): AutoAnswerVerdict {
    const verdict = evaluateAutoAnswer({
      modeId: this.currentMode,
      toolName,
      toolInput: input,
      options,
    });
    // The owner's card shows what the scan found, beside the reason.
    if (verdict.scan?.deletes && verdict.scan.finding) {
      metadata.deleteFinding = flattenPromptText(verdict.scan.finding, MAX_PATH_LENGTH);
    }
    return verdict;
  }

  /**
   * Answers Claude Code's removal prompt in Bypass mode when the owner's setting reads a clear
   * "on" (#659). Allows this one call only: the SDK's suggestions are never applied, so no rule
   * is saved. The mode is read again after the setting, which the owner may change meanwhile.
   */
  private async answerAutomatically(
    verdict: Extract<AutoAnswerVerdict, { answer: true }>,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal; toolUseID?: string },
  ): Promise<PermissionResult | { stopped: string } | null> {
    if (!(await readAutoAnswerSetting(this.autoAnswerSetting))) return null;
    if (options.signal?.aborted || this.currentMode !== "bypassPermissions") return null;
    // A newer owner message replaces this work: the request below is then denied, not approved.
    if (this.permissionClearingSteerUuids.size > 0) return null;
    const stopped = this.autoAnswerBoundReached();
    if (stopped) {
      this.logger.info({ toolUseId: options.toolUseID, stopped }, "Automatic answers bounded");
      return { stopped };
    }
    this.autoAnswersThisTurn += 1;
    this.autoAnswerTimes.push(Date.now());
    const answeredAt = new Date().toISOString();
    // The command may hold secrets, so the log keeps only its digest and length.
    this.logger.info(
      {
        toolUseId: options.toolUseID,
        reason: verdict.reason,
        commandSha256: createHash("sha256").update(verdict.command).digest("hex"),
        commandLength: verdict.command.length,
        scan: "no delete",
        ruleVersion: verdict.ruleVersion,
        mode: this.currentMode,
        answeredAt,
        answersThisTurn: this.autoAnswersThisTurn,
      },
      "Answered Claude Code's removal prompt automatically",
    );
    this.enqueueTimeline({
      type: "notification",
      level: "info",
      message: "Approved automatically in Bypass mode: no delete command found.",
      details: [
        `Reason from Claude Code: ${verdict.reason}`,
        `Scan: no delete found (rules version ${verdict.ruleVersion})`,
        `Mode: ${this.currentMode}`,
        `Time: ${answeredAt}`,
        "Command:",
        verdict.command,
      ].join("\n"),
    });
    return { behavior: "allow", updatedInput: input };
  }

  /**
   * The automatic answer, or null to ask. Past a bound it records why in the request's metadata,
   * so the card can say so.
   */
  private async answerOrNoteBound(
    verdict: Extract<AutoAnswerVerdict, { answer: true }>,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal; toolUseID?: string },
    metadata: AgentMetadata,
  ): Promise<PermissionResult | null> {
    const automatic = await this.answerAutomatically(verdict, input, options);
    if (automatic && "stopped" in automatic) {
      metadata.autoAnswerStopped = automatic.stopped;
      return null;
    }
    return automatic;
  }

  /** Why the next automatic answer must ask instead, or null while within both bounds. */
  private autoAnswerBoundReached(): string | null {
    const now = Date.now();
    this.autoAnswerTimes = this.autoAnswerTimes.filter((at) => now - at < AUTO_ANSWER_WINDOW_MS);
    if (this.autoAnswersThisTurn >= AUTO_ANSWER_TURN_LIMIT) {
      return `Vorteo stopped answering automatically: ${AUTO_ANSWER_TURN_LIMIT} removal prompts were already answered in this turn.`;
    }
    if (this.autoAnswerTimes.length >= AUTO_ANSWER_WINDOW_LIMIT) {
      return `Vorteo stopped answering automatically: ${AUTO_ANSWER_WINDOW_LIMIT} removal prompts were already answered in this thread in the last ${AUTO_ANSWER_WINDOW_MS / 60_000} minutes.`;
    }
    return null;
  }

  private enqueueTimeline(item: AgentTimelineItem) {
    this.pushEvent({ type: "timeline", item, provider: "claude" });
  }

  private flushPendingToolCalls() {
    for (const [id, entry] of this.toolUseCache) {
      if (entry.started) {
        this.pushToolCall(
          mapClaudeCanceledToolCall({
            name: entry.name,
            callId: id,
            input: entry.input ?? null,
            output: null,
          }),
        );
      }
    }
    this.toolUseCache.clear();
    this.sidechainTracker.clear();
    // The task protocol's routing table is session-scoped, so it is deliberately NOT reset here:
    // the turn ended, the session did not. Wiping it would strand every task id the session still
    // holds — a backgrounded child that settles after the interrupt would find no descriptor to
    // land on, and ownership would flip back to the legacy tracker mid-session.
    for (const event of foldSubagentObservations(
      this.taskProtocolSource.cancelRunningForegroundTasks(),
    )) {
      this.pushEvent({ type: "provider_subagent", provider: "claude", event });
    }
  }

  private pushToolCall(
    item: Extract<AgentTimelineItem, { type: "tool_call" }> | null,
    target?: AgentTimelineItem[],
  ) {
    if (!item) {
      return;
    }
    if (target) {
      target.push(item);
      return;
    }
    this.enqueueTimeline(item);
  }

  private pushEvent(event: AgentStreamEvent) {
    this.notifySubscribers(event);
  }

  /**
   * Effort is reachable only through hooks.
   *
   * It appears nowhere on the message stream — verified by scanning every message type at depth
   * — and the level Paseo requests is not necessarily the level that runs, because a model that
   * does not support it is silently downgraded. A hook firing inside a subagent reports the
   * active post-downgrade level alongside the subagent's `agent_id`.
   *
   * These are observation-only: they record what they see and always return an empty result, so
   * they can never alter tool execution or turn control.
   */
  private buildSubagentEffortHooks(): NonNullable<ClaudeOptions["hooks"]> {
    const observe = async (input: unknown): Promise<Record<string, never>> => {
      try {
        for (const event of foldSubagentObservations(
          this.taskProtocolSource.observeHook(input as ClaudeHookObservationInput),
        )) {
          this.notifySubscribers({ type: "provider_subagent", provider: "claude", event });
        }
      } catch (error) {
        this.logger.debug({ err: error }, "Failed to read subagent effort from hook");
      }
      return {};
    };

    // SubagentStart carries no effort (documented as absent for lifecycle hooks), so the value
    // lands on the child's first tool use. SubagentStop covers a child that used no tools.
    return {
      PreToolUse: [{ hooks: [observe] }],
      PostToolUse: [{ hooks: [observe] }],
      SubagentStop: [{ hooks: [observe] }],
    };
  }

  private notifySubscribers(event: AgentStreamEvent): void {
    const turnId =
      getAgentStreamEventTurnId(event) ?? this.activeForegroundTurnId ?? this.autonomousTurn?.id;
    const tagged = turnId ? { ...event, turnId } : event;
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: "claude",
        sessionId: this.claudeSessionId,
        turnId: getAgentStreamEventTurnId(tagged),
        event: tagged,
      },
      "provider.claude.event_emit",
    );
    for (const callback of this.subscribers) {
      try {
        callback(tagged);
      } catch (error) {
        this.logger.warn({ err: error }, "Subscriber callback threw");
      }
    }
  }

  private normalizePermissionUpdates(
    updates?: AgentPermissionUpdate[],
  ): PermissionUpdate[] | undefined {
    if (!updates || updates.length === 0) {
      return undefined;
    }
    const normalized = updates.filter(isPermissionUpdate);
    return normalized.length > 0 ? normalized : undefined;
  }

  private rejectAllPendingPermissions(error: Error) {
    for (const [id, pending] of this.pendingPermissions) {
      pending.cleanup?.();
      pending.reject(error);
      this.pendingPermissions.delete(id);
      this.pushEvent({
        type: "permission_resolved",
        provider: "claude",
        requestId: id,
        resolution: { behavior: "deny", message: error.message },
      });
    }
  }

  ensureHistoryReady(): Promise<void> {
    if (!this.historyReady) {
      this.historyReady = this.historySessionId
        ? this.loadPersistedHistory(this.historySessionId)
        : Promise.resolve();
    }
    return this.historyReady;
  }

  private async loadPersistedHistory(sessionId: string): Promise<void> {
    let historyPath: string | null = null;
    this.replayingHistory = true;
    try {
      this.taskState.reset();
      historyPath = await this.resolveHistoryPath(sessionId);
      if (!historyPath || !(await transcriptExists(historyPath))) {
        this.logger.info(
          { sessionId, cwd: this.config.cwd, historyPath },
          "No Claude transcript to load history from",
        );
        return;
      }
      await withClaudeReplayHistory(historyPath, async (history) => {
        const replay = await this.ingestPersistedSidechains(history);
        await this.ingestPersistedHistory(history.parentEntries, replay);
      });
    } catch (error) {
      this.logger.warn(
        { err: error, sessionId, historyPath },
        "Failed to load Claude history from transcript",
      );
    } finally {
      this.replayingHistory = false;
    }
  }

  private async ingestPersistedHistory(
    entries: Iterable<ClaudeHistoryEntry> | AsyncIterable<ClaudeHistoryEntry>,
    replay: ClaudeReplayOwnership,
  ): Promise<void> {
    const timeline: PersistedTimelineEntry[] = [];
    const compactionRecords: ClaudeHistoryEntry[] = [];
    for await (const entry of entries) {
      if (entry.type === "system" || entry.isCompactSummary === true) compactionRecords.push(entry);
      await this.ingestPersistedHistoryEntry(entry, timeline, replay);
    }

    const summaries = readClaudeCompactionSummaries(
      compactionRecords.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    for (const entry of timeline) {
      if (entry.item.type !== "compaction" || !entry.item.compactionId) continue;
      const text = summaries.get(entry.item.compactionId);
      if (text !== undefined) {
        entry.item.inspection = { ...entry.item.inspection, summary: { type: "text", text } };
      }
    }

    if (timeline.length > 0) {
      this.persistedHistory = [...this.persistedHistory, ...timeline];
      this.historyPending = true;
    }
  }

  private async ingestPersistedSidechains(
    history: ClaudeReplayHistory,
  ): Promise<ClaudeReplayOwnership> {
    const parentFacts = await readClaudeReplayParentFacts(history.parentEntries);

    // Replay produces the same observations the live task protocol produces, then folds them
    // with the same function, so identity and status are derived once for both paths.
    const subagents = [];
    for (const subagent of history.subagents) {
      subagents.push({
        ...subagent,
        parentFacts: await readClaudeReplayParentFacts(subagent.entries),
      });
    }
    const subagentReplay = await observeReplaySubagents({
      subagents,
      parent: parentFacts,
      convertEntry: (entry) => this.convertHistoryEntry(entry),
    });
    const observations = [
      ...subagentReplay.observations,
      ...(await observeReplayWorkflows({
        workflows: history.workflows,
        parentEntries: history.parentEntries,
        entriesByRunId: history.workflowEntriesByRunId,
        convertEntry: (entry) => this.convertHistoryEntry(entry),
      })),
    ];
    this.taskProtocolSource.restore(subagentReplay.restored);
    const restoredProviderSubagentIds = new Set(
      observations
        .filter((observation) => observation.kind === "declared")
        .map((observation) => observation.id),
    );
    const replay = {
      restoredIds: restoredProviderSubagentIds,
      toolOwners: subagentReplay.toolOwners,
      subagentToolCalls: parentFacts.toolCalls,
    };
    if (observations.length === 0) return replay;

    for (const event of foldSubagentObservations(observations)) {
      this.persistedProviderSubagentEvents.push({
        type: "provider_subagent",
        provider: "claude",
        event,
      });
    }
    this.historyPending = true;
    return replay;
  }

  private async ingestPersistedHistoryEntry(
    entry: ClaudeHistoryEntry,
    timeline: PersistedTimelineEntry[],
    replay: ClaudeReplayOwnership,
  ): Promise<void> {
    if (entry.isSidechain) {
      return;
    }
    const notificationToolUseId = readTaskNotificationToolUseIdFromHistoryRecord(entry);
    if (notificationToolUseId && replay.restoredIds.has(notificationToolUseId)) {
      return;
    }

    const historyTimestamp = normalizeProviderReplayTimestamp(entry.timestamp);
    const notificationOwner = notificationToolUseId
      ? replay.toolOwners.get(notificationToolUseId)
      : undefined;
    if (notificationOwner) {
      for (const item of await this.convertHistoryEntry(entry)) {
        this.persistedProviderSubagentEvents.push({
          type: "provider_subagent",
          provider: "claude",
          event: {
            type: "timeline",
            id: notificationOwner,
            item,
            timestamp: historyTimestamp ?? undefined,
          },
        });
      }
      return;
    }
    const taskSnapshot = this.taskState.observe(entry);
    const items = [
      ...(taskSnapshot ? [taskSnapshot] : []),
      ...(await this.convertHistoryEntry(entry)).map((item) =>
        labelReplayedSubagentCard(item, replay.subagentToolCalls),
      ),
    ];
    const isVisibleUserEntry =
      entry.type === "user" &&
      typeof entry.uuid === "string" &&
      !isSyntheticHistoryUserEntry(entry) &&
      !isToolResultUserEntry(entry);
    if (isVisibleUserEntry && typeof entry.uuid === "string") {
      this.rememberUserMessageId(entry.uuid);
      this.rememberRewindUserAnchor(entry.uuid);
    }
    if (entry.type === "assistant" && typeof entry.uuid === "string") {
      this.rememberRewindAssistantAnchor(entry.uuid);
    }

    if (items.length > 0) {
      for (const item of items) {
        timeline.push({
          item,
          timestamp: historyTimestamp ?? undefined,
        });
      }
    }
  }

  private async resolveHistoryPath(sessionId: string): Promise<string | null> {
    const cwd = this.config.cwd;
    if (!cwd) return null;
    return claudeTranscriptPath({
      cwd,
      sessionId,
      configDir: claudeConfigDir(this.harnessEnvironment),
    });
  }

  private async convertHistoryEntry(entry: ClaudeHistoryEntry): Promise<AgentTimelineItem[]> {
    return (
      await convertClaudeHistoryEntry(entry, (content) => this.mapBlocksToTimeline(content))
    ).map(limitAgentTimelineItemContent);
  }

  // Maps Claude content blocks into AgentTimelineItems.
  //
  // textMessageType controls what type text blocks emit:
  //   - "assistant_message" (default): one item per text block (streaming granularity)
  //   - "user_message": coalesces all text blocks into a single user_message
  //     (matches extractUserMessageText semantics: trim each block, join with "\n\n")
  //
  // suppressAssistantText only applies when textMessageType is "assistant_message" — user text
  // must never be suppressed since the TimelineAssembler only handles assistant text.
  //
  // NOTE: convertClaudeHistoryEntry uses extractUserMessageText directly instead of this function
  // for user entries. Both paths must produce equivalent user_message items.
  private async mapBlocksToTimeline(
    content: string | ReadonlyArray<unknown>,
    options?: {
      textMessageType?: "assistant_message" | "user_message";
      suppressAssistantText?: boolean;
      suppressReasoning?: boolean;
    },
  ): Promise<AgentTimelineItem[]> {
    const textMessageType = options?.textMessageType ?? "assistant_message";
    const suppressText =
      textMessageType === "assistant_message" && (options?.suppressAssistantText ?? false);
    const suppressReasoning = options?.suppressReasoning ?? false;

    if (typeof content === "string") {
      if (
        !content ||
        content === INTERRUPT_TOOL_USE_PLACEHOLDER ||
        isClaudeTranscriptNoiseText(content)
      ) {
        return [];
      }
      if (suppressText) {
        return [];
      }
      return [{ type: textMessageType, text: content }];
    }

    const items: AgentTimelineItem[] = [];
    // User SDK entries can arrive as multiple text blocks, but Paseo treats them as one message.
    const userTextParts: string[] = [];
    for (const block of content) {
      if (!isClaudeContentChunk(block) || this.mapSubagentHandbackBlock(block, items)) {
        continue;
      }
      await this.mapBlockToTimeline(block, {
        items,
        userTextParts,
        textMessageType,
        suppressText,
        suppressReasoning,
      });
    }

    if (textMessageType === "user_message" && userTextParts.length > 0) {
      items.unshift({
        type: "user_message",
        text: userTextParts.join("\n\n"),
      });
    }

    return items;
  }

  private appendTextBlockToTimeline(
    block: ClaudeContentChunk,
    context: {
      items: AgentTimelineItem[];
      userTextParts: string[];
      textMessageType: "assistant_message" | "user_message";
      suppressText: boolean;
    },
  ): void {
    const { items, userTextParts, textMessageType, suppressText } = context;
    const text = typeof block.text === "string" ? block.text : "";
    if (!text || text === INTERRUPT_TOOL_USE_PLACEHOLDER || isClaudeTranscriptNoiseText(text)) {
      return;
    }
    if (textMessageType === "user_message") {
      const trimmed = text.trim();
      if (trimmed) {
        userTextParts.push(trimmed);
      }
      return;
    }
    if (!suppressText) {
      items.push({ type: "assistant_message", text });
    }
  }

  private async mapBlockToTimeline(
    block: ClaudeContentChunk,
    context: {
      items: AgentTimelineItem[];
      userTextParts: string[];
      textMessageType: "assistant_message" | "user_message";
      suppressText: boolean;
      suppressReasoning: boolean;
    },
  ): Promise<void> {
    switch (block.type) {
      case "text":
      case "text_delta":
        this.appendTextBlockToTimeline(block, context);
        break;
      case "thinking":
      case "thinking_delta":
        if (typeof block.thinking === "string" && block.thinking && !context.suppressReasoning) {
          context.items.push({ type: "reasoning", text: block.thinking });
        }
        break;
      case "tool_use":
      case "server_tool_use":
      case "mcp_tool_use":
        this.handleToolUseStart(block, context.items);
        break;
      case "tool_result":
      case "mcp_tool_result":
      case "web_fetch_tool_result":
      case "web_search_tool_result":
      case "code_execution_tool_result":
      case "bash_code_execution_tool_result":
      case "text_editor_code_execution_tool_result":
        await this.handleToolResult(block, context.items);
        break;
      default:
        break;
    }
  }

  // A subagent's handback call is its final message, and the call's result is only an
  // acknowledgement, so neither becomes a tool call.
  private mapSubagentHandbackBlock(block: ClaudeContentChunk, items: AgentTimelineItem[]): boolean {
    if (typeof block.tool_use_id === "string" && this.subagentHandbackIds.has(block.tool_use_id)) {
      this.subagentHandbackIds.delete(block.tool_use_id);
      return true;
    }
    const handback = readClaudeSubagentHandback(block);
    if (!handback) {
      return false;
    }
    this.subagentHandbackIds.add(handback.callId);
    if (handback.report) {
      items.push({ type: "assistant_message", text: handback.report });
    }
    return true;
  }

  private handleToolUseStart(block: ClaudeContentChunk, items: AgentTimelineItem[]): void {
    const entry = this.upsertToolUseEntry(block);
    if (!entry) {
      return;
    }
    if (entry.started) {
      return;
    }
    entry.started = true;
    this.toolUseCache.set(entry.id, entry);
    this.pushToolCall(
      mapClaudeRunningToolCall({
        name: entry.name,
        callId: entry.id,
        input: entry.input ?? this.normalizeToolInput(block.input) ?? null,
        output: null,
      }),
      items,
    );
  }

  private async handleToolResult(
    block: ClaudeContentChunk,
    items: AgentTimelineItem[],
  ): Promise<void> {
    const entry =
      typeof block.tool_use_id === "string" ? this.toolUseCache.get(block.tool_use_id) : undefined;
    const blockToolName = typeof block.tool_name === "string" ? block.tool_name : undefined;
    const toolName = entry?.name ?? blockToolName ?? "tool";
    const callId =
      typeof block.tool_use_id === "string" && block.tool_use_id.length > 0
        ? block.tool_use_id
        : (entry?.id ?? null);

    // Pull image blocks out of the result so base64 never reaches the tool output, and render each
    // one as an assistant_message markdown image after the tool_call (matching how Codex emits).
    const { images, text } = splitClaudeToolResultImages(block.content);
    const output = this.buildToolOutput(text, block, entry);

    const settledToolCall = block.is_error
      ? mapClaudeFailedToolCall({
          name: toolName,
          callId,
          input: entry?.input ?? null,
          output: output ?? null,
          error: { ...block, content: text },
        })
      : mapClaudeCompletedToolCall({
          name: toolName,
          callId,
          input: entry?.input ?? null,
          output: output ?? null,
        });
    this.pushToolCall(settledToolCall, items);
    this.rememberSettledSubagentToolCall(settledToolCall, entry);

    for (const image of images) {
      const imageItem = await renderProviderImageOutputAsAssistantMarkdown(image, {
        materialize: materializeProviderImage,
      });
      if (imageItem) {
        items.push(imageItem);
      }
    }

    if (typeof block.tool_use_id === "string") {
      this.toolUseCache.delete(block.tool_use_id);
    }
  }

  private rememberSettledSubagentToolCall(
    item: Extract<AgentTimelineItem, { type: "tool_call" }> | null,
    entry: ToolUseCacheEntry | undefined,
  ): void {
    const subagentId = item ? this.taskProtocolSource.resolveSubagentId(item.callId) : undefined;
    if (!item || !subagentId) return;
    this.settledSubagentToolCalls.set(subagentId, {
      item,
      input: entry?.input ?? null,
      turnId: this.activeForegroundTurnId ?? this.autonomousTurn?.id ?? null,
    });
  }

  /** A finished child streams no more frames, so its settled call has nothing left to update. */
  private releaseFinishedSubagentToolCalls(observations: SubagentObservation[]): void {
    for (const observation of observations) {
      if (observation.kind === "status" && observation.status !== "running") {
        this.settledSubagentToolCalls.delete(observation.id);
        this.sidechainTracker.delete(observation.id);
      }
    }
  }

  private buildToolOutput(
    content: unknown,
    block: ClaudeContentChunk,
    entry: ToolUseCacheEntry | undefined,
  ): AgentMetadata | undefined {
    if (block.is_error) {
      return undefined;
    }

    const blockServer = typeof block.server === "string" ? block.server : undefined;
    const blockToolName = typeof block.tool_name === "string" ? block.tool_name : undefined;
    const server = entry?.server ?? blockServer ?? "tool";
    const tool = entry?.name ?? blockToolName ?? "tool";
    const coercedContent = coerceToolResultContentToString(content);
    const input = entry?.input;

    // Build structured result based on tool type
    const structured = this.buildStructuredToolResult(server, tool, coercedContent, input);

    if (structured) {
      return structured;
    }

    // Fallback format - try to parse JSON first
    const result: AgentMetadata = {};

    if (coercedContent.length > 0) {
      try {
        // If content is a JSON string, parse it
        result.output = JSON.parse(coercedContent);
      } catch {
        // If not JSON, return unchanged (no extra wrapping)
        result.output = coercedContent;
      }
    }

    // Preserve file changes tracked during tool execution
    if (entry?.files?.length) {
      result.files = entry.files;
    }

    return Object.keys(result).length > 0 ? result : undefined;
  }

  private isCommandExecutionTool(
    normalizedServer: string,
    normalizedTool: string,
    input: AgentMetadata | null | undefined,
  ): boolean {
    if (
      normalizedServer.includes("bash") ||
      normalizedServer.includes("shell") ||
      normalizedServer.includes("command")
    ) {
      return true;
    }
    if (
      normalizedTool.includes("bash") ||
      normalizedTool.includes("shell") ||
      normalizedTool.includes("command")
    ) {
      return true;
    }
    return Boolean(input && (typeof input.command === "string" || Array.isArray(input.command)));
  }

  private static isFileWriteTool(normalizedTool: string): boolean {
    return (
      normalizedTool.includes("write") ||
      normalizedTool === "write_file" ||
      normalizedTool === "create_file"
    );
  }

  private static isFileEditTool(normalizedTool: string): boolean {
    return (
      normalizedTool.includes("edit") ||
      normalizedTool.includes("patch") ||
      normalizedTool === "apply_patch" ||
      normalizedTool === "apply_diff"
    );
  }

  private static isFileReadTool(normalizedTool: string): boolean {
    return (
      normalizedTool.includes("read") ||
      normalizedTool === "read_file" ||
      normalizedTool === "view_file"
    );
  }

  private buildStructuredToolResult(
    server: string,
    tool: string,
    output: string,
    input?: AgentMetadata | null,
  ): AgentMetadata | undefined {
    const normalizedServer = server.toLowerCase();
    const normalizedTool = tool.toLowerCase();

    if (this.isCommandExecutionTool(normalizedServer, normalizedTool, input)) {
      const command = this.extractCommandText(input ?? {}) ?? "command";
      return {
        type: "command",
        command,
        output,
        cwd: typeof input?.cwd === "string" ? input.cwd : undefined,
      };
    }

    if (
      ClaudeAgentSession.isFileWriteTool(normalizedTool) &&
      input &&
      typeof input.file_path === "string"
    ) {
      return {
        type: "file_write",
        filePath: input.file_path,
        oldContent: "",
        newContent: typeof input.content === "string" ? input.content : output,
      };
    }

    if (
      ClaudeAgentSession.isFileEditTool(normalizedTool) &&
      input &&
      typeof input.file_path === "string"
    ) {
      // Support both old_str/new_str and old_string/new_string parameter names
      const oldContent = firstStringField(input, "old_str", "old_string");
      const newContent = firstStringField(input, "new_str", "new_string");
      const diff = firstStringField(input, "patch", "diff");
      return {
        type: "file_edit",
        filePath: input.file_path,
        diff,
        oldContent,
        newContent,
      };
    }

    if (
      ClaudeAgentSession.isFileReadTool(normalizedTool) &&
      input &&
      typeof input.file_path === "string"
    ) {
      return {
        type: "file_read",
        filePath: input.file_path,
        content: output,
      };
    }

    return undefined;
  }

  private updatePartialEventToolState(event: SDKPartialAssistantMessage["event"]): boolean {
    if (event.type === "content_block_start") {
      const block = isClaudeContentChunk(event.content_block) ? event.content_block : null;
      if (
        block?.type === "tool_use" &&
        typeof event.index === "number" &&
        typeof block.id === "string"
      ) {
        this.toolUseIndexToId.set(event.index, block.id);
        this.toolUseInputBuffers.delete(block.id);
      }
      return false;
    }
    if (event.type === "content_block_delta") {
      const delta = isClaudeContentChunk(event.delta) ? event.delta : null;
      if (delta?.type === "input_json_delta") {
        const partialJson = typeof delta.partial_json === "string" ? delta.partial_json : undefined;
        this.handleToolInputDelta(event.index, partialJson);
        return true;
      }
      return false;
    }
    if (event.type === "content_block_stop" && typeof event.index === "number") {
      const toolId = this.toolUseIndexToId.get(event.index);
      if (toolId) {
        this.toolUseIndexToId.delete(event.index);
        this.toolUseInputBuffers.delete(toolId);
      }
    }
    return false;
  }

  private async mapPartialEvent(
    event: SDKPartialAssistantMessage["event"],
    options?: {
      suppressAssistantText?: boolean;
      suppressReasoning?: boolean;
    },
  ): Promise<AgentTimelineItem[]> {
    if (this.updatePartialEventToolState(event)) {
      return [];
    }

    switch (event.type) {
      case "content_block_start":
        return isClaudeContentChunk(event.content_block)
          ? await this.mapBlocksToTimeline([event.content_block], {
              suppressAssistantText: options?.suppressAssistantText,
              suppressReasoning: options?.suppressReasoning,
            })
          : [];
      case "content_block_delta":
        return isClaudeContentChunk(event.delta)
          ? await this.mapBlocksToTimeline([event.delta], {
              suppressAssistantText: options?.suppressAssistantText,
              suppressReasoning: options?.suppressReasoning,
            })
          : [];
      default:
        return [];
    }
  }

  private upsertToolUseEntry(block: ClaudeContentChunk): ToolUseCacheEntry | null {
    const id = typeof block.id === "string" ? block.id : undefined;
    if (!id) {
      return null;
    }
    const existing = this.toolUseCache.get(id) ?? createDefaultToolUseCacheEntry(id, block);

    if (typeof block.name === "string" && block.name.length > 0) {
      existing.name = block.name;
    }
    if (typeof block.server === "string" && block.server.length > 0) {
      existing.server = block.server;
    } else if (!existing.server) {
      existing.server = existing.name;
    }

    if (
      block.type === "tool_use" ||
      block.type === "mcp_tool_use" ||
      block.type === "server_tool_use"
    ) {
      const input = this.normalizeToolInput(block.input);
      if (input) {
        this.applyToolInput(existing, input);
      }
    }

    this.toolUseCache.set(id, existing);
    return existing;
  }

  private handleToolInputDelta(index: number | undefined, partialJson: string | undefined): void {
    if (typeof index !== "number" || typeof partialJson !== "string") {
      return;
    }
    const toolId = this.toolUseIndexToId.get(index);
    if (!toolId) {
      return;
    }
    const buffer = (this.toolUseInputBuffers.get(toolId) ?? "") + partialJson;
    this.toolUseInputBuffers.set(toolId, buffer);
    const entry = this.toolUseCache.get(toolId);
    const parsed = parsePartialJsonObject(buffer);
    if (!entry || !parsed) {
      return;
    }
    const normalized = this.normalizeToolInput(parsed.value);
    if (!normalized) {
      return;
    }
    if (!parsed.complete && Object.keys(normalized).length === 0) {
      return;
    }
    if (this.areToolInputsEqual(entry.input ?? undefined, normalized)) {
      return;
    }
    this.applyToolInput(entry, normalized);
    this.toolUseCache.set(toolId, entry);
    this.pushToolCall(
      mapClaudeRunningToolCall({
        name: entry.name,
        callId: toolId,
        input: normalized,
        output: null,
      }),
    );
  }

  private normalizeToolInput(input: unknown): AgentMetadata | null {
    if (!isMetadata(input)) {
      return null;
    }
    return input;
  }

  private areToolInputsEqual(left: AgentMetadata | undefined, right: AgentMetadata): boolean {
    if (!left) {
      return false;
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return rightKeys.every((key) => left[key] === right[key]);
  }

  private applyToolInput(entry: ToolUseCacheEntry, input: AgentMetadata): void {
    entry.input = input;
    if (this.isCommandTool(entry.name, input)) {
      entry.classification = "command";
      entry.commandText = this.extractCommandText(input) ?? entry.commandText;
    } else {
      const files = this.extractFileChanges(input);
      if (files?.length) {
        entry.classification = "file_change";
        entry.files = files;
      }
    }
  }

  private isCommandTool(name: string, input: AgentMetadata): boolean {
    const normalized = name.toLowerCase();
    if (
      normalized.includes("bash") ||
      normalized.includes("shell") ||
      normalized.includes("terminal") ||
      normalized.includes("command")
    ) {
      return true;
    }
    if (typeof input.command === "string" || Array.isArray(input.command)) {
      return true;
    }
    return false;
  }

  private extractCommandText(input: AgentMetadata): string | undefined {
    const command = input.command;
    if (typeof command === "string" && command.length > 0) {
      return command;
    }
    if (Array.isArray(command)) {
      const tokens = command.filter((value): value is string => typeof value === "string");
      if (tokens.length > 0) {
        return tokens.join(" ");
      }
    }
    if (typeof input.description === "string" && input.description.length > 0) {
      return input.description;
    }
    return undefined;
  }

  private extractFileChanges(input: AgentMetadata): { path: string; kind: string }[] | undefined {
    if (typeof input.file_path === "string" && input.file_path.length > 0) {
      const relative = this.relativizePath(input.file_path);
      if (relative) {
        return [{ path: relative, kind: this.detectFileKind(input.file_path) }];
      }
    }
    if (typeof input.patch === "string" && input.patch.length > 0) {
      const files = this.parsePatchFileList(input.patch);
      if (files.length > 0) {
        return files.map((entry) => ({
          path: this.relativizePath(entry.path) ?? entry.path,
          kind: entry.kind,
        }));
      }
    }
    if (Array.isArray(input.files)) {
      const files: { path: string; kind: string }[] = [];
      for (const value of input.files) {
        if (typeof value === "string" && value.length > 0) {
          files.push({
            path: this.relativizePath(value) ?? value,
            kind: this.detectFileKind(value),
          });
        }
      }
      if (files.length > 0) {
        return files;
      }
    }
    return undefined;
  }

  private detectFileKind(filePath: string): string {
    // A historical target may be on an unreachable mount; its current state says nothing
    // about whether the past operation created or updated it.
    if (this.replayingHistory) {
      return "update";
    }
    try {
      return fs.existsSync(filePath) ? "update" : "add";
    } catch {
      return "update";
    }
  }

  private relativizePath(target?: string): string | undefined {
    if (!target) {
      return undefined;
    }
    const cwd = this.config.cwd;
    if (cwd && target.startsWith(cwd)) {
      const relative = path.relative(cwd, target);
      return relative.length > 0 ? relative : path.basename(target);
    }
    return target;
  }

  private parsePatchFileList(patch: string): { path: string; kind: string }[] {
    const files: { path: string; kind: string }[] = [];
    const seen = new Set<string>();
    for (const line of patch.split(/\r?\n/)) {
      const trimmed = line.trim();
      let kind: string | null = null;
      let parsedPath: string | null = null;
      if (trimmed.startsWith("*** Add File:")) {
        kind = "add";
        parsedPath = trimmed.replace("*** Add File:", "").trim();
      } else if (trimmed.startsWith("*** Delete File:")) {
        kind = "delete";
        parsedPath = trimmed.replace("*** Delete File:", "").trim();
      } else if (trimmed.startsWith("*** Update File:")) {
        kind = "update";
        parsedPath = trimmed.replace("*** Update File:", "").trim();
      }
      if (kind && parsedPath && !seen.has(`${kind}:${parsedPath}`)) {
        seen.add(`${kind}:${parsedPath}`);
        files.push({ path: parsedPath, kind });
      }
    }
    return files;
  }
}

function hasToolLikeBlock(block?: ClaudeContentChunk | null): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = typeof block.type === "string" ? block.type.toLowerCase() : "";
  return type.includes("tool");
}

function readCompactionMetadata(
  source: unknown,
): { trigger?: string; preTokens?: number; postTokens?: number } | null {
  const sourceRecord = toObjectRecord(source);
  if (!sourceRecord) {
    return null;
  }
  const candidates = [
    sourceRecord.compact_metadata,
    sourceRecord.compactMetadata,
    sourceRecord.compactionMetadata,
  ];
  for (const candidate of candidates) {
    const metadata = toObjectRecord(candidate);
    if (!metadata) {
      continue;
    }
    const trigger = typeof metadata.trigger === "string" ? metadata.trigger : undefined;
    const preTokensRaw = metadata.preTokens ?? metadata.pre_tokens;
    const preTokens = typeof preTokensRaw === "number" ? preTokensRaw : undefined;
    const postTokensRaw = metadata.postTokens ?? metadata.post_tokens;
    const postTokens = typeof postTokensRaw === "number" ? postTokensRaw : undefined;
    return { trigger, preTokens, postTokens };
  }
  return null;
}

function normalizeHistoryBlocks(content: unknown): ClaudeContentChunk[] | null {
  if (Array.isArray(content)) {
    const blocks = content.filter((entry) => isClaudeContentChunk(entry));
    return blocks.length > 0 ? blocks : null;
  }
  if (isClaudeContentChunk(content)) {
    return [content];
  }
  return null;
}

/** The parent's card for a subagent, labeled with its type and task. */
function buildClaudeSubagentCardDetail(
  facts: ClaudeSubagentCardFacts,
): Extract<ToolCallDetail, { type: "sub_agent" }> {
  return {
    type: "sub_agent",
    ...(facts.title ? { subAgentType: facts.title } : {}),
    ...(facts.description ? { description: facts.description } : {}),
    // COMPAT(subagent-log): remove after 2027-04-30.
    log: "",
    actions: [],
  };
}

/**
 * Live, a Task call's card is built from the task protocol's declaration. Replay has no task
 * protocol, so the generic tool mapper leaves the card unlabeled; label it from the same facts.
 */
function labelReplayedSubagentCard(
  item: AgentTimelineItem,
  subagentToolCalls: ReadonlyMap<string, ClaudeSubagentCardFacts>,
): AgentTimelineItem {
  if (item.type !== "tool_call") return item;
  const facts = subagentToolCalls.get(item.callId);
  if (!facts) return item;
  return { ...item, detail: buildClaudeSubagentCardDetail(facts) };
}

/**
 * Collect what the parent transcript knows about its Task calls, in the shape the shared replay
 * source consumes. The agentId scrape is kept only as a fallback for sessions recorded before
 * Claude Code wrote the meta sidecar.
 */
async function readClaudeReplayParentFacts(
  entries: Iterable<ClaudeHistoryEntry> | AsyncIterable<ClaudeHistoryEntry>,
): Promise<ClaudeReplayParentFacts> {
  const toolCalls = new Map<string, { title?: string; description?: string }>();
  const linksByAgentId = new Map<string, { toolCallId: string }>();
  const outcomes: Map<string, { status: ProviderSubagentStatus }> = new Map();
  for await (const entry of entries) {
    const notification = readTaskNotificationFromHistoryRecord(entry);
    const status = mapTaskStatus(notification?.status ?? undefined);
    if (notification?.toolUseId && status) {
      outcomes.set(notification.toolUseId, { status });
    }
    const content = toObjectRecord(entry.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const value of content) {
      const block = toObjectRecord(value);
      const declaration = readClaudeReplayTaskDeclaration(entry.type, block);
      if (declaration) toolCalls.set(declaration.id, declaration.identity);
      if (
        entry.type !== "user" ||
        block?.type !== "tool_result" ||
        typeof block.tool_use_id !== "string"
      )
        continue;
      if (toObjectRecord(entry.toolUseResult)?.status !== "async_launched")
        outcomes.set(block.tool_use_id, {
          status: block.is_error === true ? "failed" : "completed",
        });
      const agentId = readLegacyClaudeSubagentId(block.content);
      if (agentId)
        linksByAgentId.set(agentId, {
          toolCallId: block.tool_use_id,
        });
    }
  }
  return {
    toolCalls,
    linksByAgentId,
    outcomesByToolCallId: new Map([...outcomes].filter(([id]) => toolCalls.has(id))),
  };
}

function readClaudeReplayTaskDeclaration(
  entryType: unknown,
  block: Record<string, unknown> | undefined,
): {
  id: string;
  identity: { title?: string; description?: string };
} | null {
  if (
    entryType !== "assistant" ||
    block?.type !== "tool_use" ||
    (block.name !== "Task" && block.name !== "Agent") ||
    typeof block.id !== "string"
  )
    return null;
  const input = toObjectRecord(block.input);
  const title = readNonEmptyString(input?.name) ?? readNonEmptyString(input?.subagent_type);
  const description = readNonEmptyString(input?.description);
  return {
    id: block.id,
    identity: { ...(title ? { title } : {}), ...(description ? { description } : {}) },
  };
}

/** Almost no tool result names a subagent; look before serializing all of them, images included. */
function mayNameSubagent(content: unknown): boolean {
  if (typeof content === "string") return content.includes("agentId:");
  if (!Array.isArray(content)) return true;
  return content.some((value) => {
    const block = toObjectRecord(value);
    if (block?.type === "text" && typeof block.text === "string") {
      return block.text.includes("agentId:");
    }
    return block?.type !== "image";
  });
}

function readLegacyClaudeSubagentId(content: unknown): string | undefined {
  if (!mayNameSubagent(content)) return undefined;
  return /agentId:\s*([\w-]+)/.exec(JSON.stringify(content))?.[1];
}

interface ClaudeHistoryEntry {
  type?: unknown;
  subtype?: unknown;
  isCompactSummary?: unknown;
  isSidechain?: unknown;
  agentId?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  message?: { content?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

async function mapAssistantHistoryBlocksWithMessageId(
  entry: ClaudeHistoryEntry,
  content: string | ClaudeContentChunk[],
  mapBlocks: (
    content: string | ClaudeContentChunk[],
  ) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>,
): Promise<AgentTimelineItem[]> {
  const items = await mapBlocks(content);
  const assistantMessageId =
    typeof entry.uuid === "string" && entry.uuid.length > 0 ? entry.uuid : null;
  const model = resolveObservedClaudeModelId(readTrimmedString(entry.message?.model));
  for (const item of items) {
    if (item.type !== "assistant_message") continue;
    if (assistantMessageId && !item.messageId) item.messageId = assistantMessageId;
    if (model && !item.model) item.model = model;
  }
  return items;
}

function projectHistoryCompaction(entry: ClaudeHistoryEntry): {
  shortCircuit: AgentTimelineItem[];
} {
  const compactMetadata = readCompactionMetadata(entry);
  return {
    shortCircuit: [
      {
        type: "compaction",
        status: "completed",
        trigger: compactMetadata?.trigger === "manual" ? "manual" : "auto",
        preTokens: compactMetadata?.preTokens,
        ...(typeof entry.uuid === "string" ? { compactionId: entry.uuid } : {}),
        ...(compactMetadata?.postTokens !== undefined
          ? {
              inspection: {
                summary: { type: "unavailable", reason: "not_exposed" },
                postTokens: compactMetadata.postTokens,
              },
            }
          : {}),
      },
    ],
  };
}

function convertClaudeHistoryEntryPreamble(
  entry: ClaudeHistoryEntry,
): { shortCircuit: AgentTimelineItem[] } | { proceed: { content: unknown } } {
  if (entry.type === "system" && entry.subtype === "compact_boundary") {
    return projectHistoryCompaction(entry);
  }

  const taskNotificationItem = mapTaskNotificationSystemRecordToToolCall(entry);
  if (taskNotificationItem) {
    return { shortCircuit: [taskNotificationItem] };
  }

  if (entry.isCompactSummary) {
    return { shortCircuit: [] };
  }
  const limitStop = readUsageLimitStopHistoryItem(entry);
  if (limitStop) {
    return { shortCircuit: [limitStop] };
  }
  if (entry.type === "user" && isSyntheticHistoryUserEntry(entry)) {
    return { shortCircuit: [] };
  }
  const steeredPrompt = readSteeredPromptHistoryItem(entry);
  if (steeredPrompt) {
    return { shortCircuit: [steeredPrompt] };
  }
  // Only user and assistant records are conversation turns. Claude Code 2.1.x also journals each
  // API request as `api-request-blob` records whose message replays the system context.
  if (entry.type !== "user" && entry.type !== "assistant") {
    return { shortCircuit: [] };
  }

  const message = entry?.message;
  if (!message || !("content" in message)) {
    return { shortCircuit: [] };
  }

  const content = message.content;
  if (
    (entry.type === "user" || entry.type === "assistant") &&
    isClaudeTranscriptNoiseContent(content)
  ) {
    return { shortCircuit: [] };
  }

  return { proceed: { content } };
}

/**
 * Claude Code stores a usage-limit stop as a synthetic, zero-token assistant reply flagged as a
 * rate-limit API error. Use the live quota stop format when converting that record from the
 * transcript. The provider flags distinguish a stop from a reply quoting the same words.
 */
function readUsageLimitStopHistoryItem(entry: ClaudeHistoryEntry): AgentTimelineItem | null {
  if (entry.type !== "assistant" || entry.isApiErrorMessage !== true) return null;
  if (entry.error !== "rate_limit") return null;
  const content = entry.message?.content;
  const blocks = Array.isArray(content) ? content : [content];
  const text = blocks
    .map((block) =>
      typeof block === "string" ? block : readTrimmedString(toObjectRecord(block)?.text),
    )
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) return null;
  const messageId = readTrimmedString(entry.uuid);
  return {
    type: "assistant_message",
    text: usageLimitStopRowText(text),
    ...(messageId ? { messageId } : {}),
  };
}

function isProviderImageMessage(item: AgentTimelineItem): boolean {
  return item.type === "assistant_message" && isProviderImageMarkdown(item.text);
}

/**
 * A message steered into a running turn. Claude Code gives it no user entry: it records a
 * queued_command attachment in prompt mode, under the uuid Paseo minted for the message, which is
 * also what a rewind to it resolves. The other modes carry task notifications, not user messages.
 */
function readSteeredPromptHistoryItem(entry: ClaudeHistoryEntry): AgentTimelineItem | null {
  if (entry.type !== "attachment") return null;
  const attachment = toObjectRecord(entry.attachment);
  if (attachment?.type !== "queued_command" || attachment.commandMode !== "prompt") return null;
  const text = extractUserMessageText(attachment.prompt);
  if (!text) return null;
  const messageId = readTrimmedString(attachment.source_uuid);
  return { type: "user_message", text, ...(messageId ? { messageId } : {}) };
}

export async function convertClaudeHistoryEntry(
  entry: ClaudeHistoryEntry,
  mapBlocks: (
    content: string | ClaudeContentChunk[],
  ) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>,
): Promise<AgentTimelineItem[]> {
  const preamble = convertClaudeHistoryEntryPreamble(entry);
  if ("shortCircuit" in preamble) {
    return preamble.shortCircuit;
  }
  const { content } = preamble.proceed;
  const normalizedBlocks = normalizeHistoryBlocks(content);
  const contentValue = typeof content === "string" ? content : normalizedBlocks;
  const hasToolBlock = normalizedBlocks?.some((block) => hasToolLikeBlock(block)) ?? false;
  const userMessageId =
    entry.type === "user" && typeof entry.uuid === "string" && entry.uuid.length > 0
      ? entry.uuid
      : null;

  if (entry.type === "user") {
    const userTaskNotificationItem = mapTaskNotificationUserContentToToolCall({
      content,
      messageId: userMessageId,
      notificationId: typeof entry.notificationId === "string" ? entry.notificationId : undefined,
    });
    if (userTaskNotificationItem) {
      return [userTaskNotificationItem];
    }
  }

  const timeline: AgentTimelineItem[] = [];

  if (entry.type === "user") {
    const text = extractUserMessageText(content);
    if (text) {
      timeline.push({
        type: "user_message",
        text,
        ...(userMessageId ? { messageId: userMessageId } : {}),
      });
    }
  }

  if (hasToolBlock && normalizedBlocks) {
    const mapped = await mapBlocks(normalizedBlocks);
    if (entry.type === "user") {
      // tool_result handling (handleToolResult) emits image markdown as an assistant_message
      // alongside the tool_call. User-entry text blocks also map to assistant_message in this path
      // and must stay suppressed, so keep tool_calls plus only the image assistant_messages.
      const toolItems = mapped.filter(
        (item) => item.type === "tool_call" || isProviderImageMessage(item),
      );
      return timeline.length ? [...timeline, ...toolItems] : toolItems;
    }
    return mapped;
  }

  if (entry.type === "assistant" && contentValue) {
    return await mapAssistantHistoryBlocksWithMessageId(entry, contentValue, mapBlocks);
  }

  return timeline;
}

function createAsyncMessageInput<T>(): AsyncMessageInput<T> {
  const queue: T[] = [];
  const resolvers: Array<(value: IteratorResult<T, void>) => void> = [];
  let closed = false;

  return {
    push(item: T) {
      if (closed) {
        return;
      }
      const resolve = resolvers.shift();
      if (resolve) {
        resolve({ value: item, done: false });
        return;
      }
      queue.push(item);
    },
    end() {
      closed = true;
      while (resolvers.length > 0) {
        const resolve = resolvers.shift();
        resolve?.({ value: undefined, done: true });
      }
    },
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<T, void> {
        return {
          next: (): Promise<IteratorResult<T, void>> => {
            if (queue.length > 0) {
              const value = queue.shift();
              if (value !== undefined) {
                return Promise.resolve({ value, done: false });
              }
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise<IteratorResult<T, void>>((resolve) => {
              resolvers.push(resolve);
            });
          },
        };
      },
    },
  };
}

interface ClaudeSessionCandidate {
  path: string;
  mtime: Date;
  cacheKey: string;
}

function claudeSessionCacheKey(filePath: string, stats: fs.Stats): string {
  return `${filePath}\0${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

function isMissingClaudeImportFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function isExpectedClaudeImportFileError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return (
    error.code === "ENOENT" ||
    error.code === "ENOTDIR" ||
    error.code === "EACCES" ||
    error.code === "EPERM"
  );
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsPromises.access(target);
    return true;
  } catch (error) {
    if (!isMissingClaudeImportFile(error)) throw error;
    return false;
  }
}

interface ClaudeSessionDiscoveryOptions {
  rootIsProjectDir: boolean;
  logger: Logger;
}

async function collectRecentClaudeSessions(
  root: string,
  limit: number,
  options: ClaudeSessionDiscoveryOptions,
): Promise<ClaudeSessionCandidate[]> {
  const permissionErrors: Error[] = [];
  function recordDiscoveryFailure(error: unknown, targetPath: string): void {
    if (isMissingClaudeImportFile(error)) return;
    if (!(error instanceof Error) || !isExpectedClaudeImportFileError(error)) throw error;
    permissionErrors.push(error);
    options.logger.warn(
      { err: error, path: targetPath },
      "Skipping Claude session discovery path with denied access",
    );
  }
  let rootEntries: string[];
  try {
    rootEntries = await fsPromises.readdir(root);
  } catch (error) {
    if (!isMissingClaudeImportFile(error)) throw error;
    return [];
  }
  const fileEntries = options.rootIsProjectDir
    ? rootEntries.filter((file) => file.endsWith(".jsonl")).map((file) => path.join(root, file))
    : (
        await Promise.all(
          rootEntries.map(async (dirName) => {
            const projectPath = path.join(root, dirName);
            try {
              const stats = await fsPromises.stat(projectPath);
              if (!stats.isDirectory()) return [] as string[];
              const files = await fsPromises.readdir(projectPath);
              return files
                .filter((file) => file.endsWith(".jsonl"))
                .map((file) => path.join(projectPath, file));
            } catch (error) {
              recordDiscoveryFailure(error, projectPath);
              return [] as string[];
            }
          }),
        )
      ).flat();
  const statResults = await Promise.all(
    fileEntries.map(async (fullPath) => {
      try {
        const fileStats = await fsPromises.stat(fullPath);
        if (!fileStats.isFile()) return null;
        return {
          path: fullPath,
          mtime: fileStats.mtime,
          cacheKey: claudeSessionCacheKey(fullPath, fileStats),
        };
      } catch (error) {
        recordDiscoveryFailure(error, fullPath);
        return null;
      }
    }),
  );
  const candidates: ClaudeSessionCandidate[] = statResults.filter(
    (entry): entry is ClaudeSessionCandidate => entry !== null,
  );
  if (candidates.length === 0 && permissionErrors.length > 0) {
    throw new AggregateError(
      permissionErrors,
      `Cannot discover Claude sessions: access was denied to ${permissionErrors.length} paths and no transcripts could be discovered. ${permissionErrors[0]!.message}`,
    );
  }
  return candidates.sort((a, b) => b.mtime.getTime() - a.mtime.getTime()).slice(0, limit);
}

interface ClaudeSessionDescriptorAccumulator {
  sessionId: string | null;
  cwd: string | null;
  customTitle: string | null;
  aiTitle: string | null;
  firstPromptTitle: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
}

const CLAUDE_IMPORT_DESCRIPTOR_RECORD_PATTERN = /"type"\s*:\s*"(?:user|custom-title|ai-title)"/;
const CLAUDE_SESSION_ID_KEY_PATTERN = /"sessionId"\s*:/;
const CLAUDE_CWD_KEY_PATTERN = /"cwd"\s*:/;

function shouldParseClaudeSessionDescriptorLine(
  line: string,
  acc: ClaudeSessionDescriptorAccumulator,
): boolean {
  return (
    CLAUDE_IMPORT_DESCRIPTOR_RECORD_PATTERN.test(line) ||
    (!acc.sessionId && CLAUDE_SESSION_ID_KEY_PATTERN.test(line)) ||
    (!acc.cwd && CLAUDE_CWD_KEY_PATTERN.test(line))
  );
}

function applyClaudeSessionEntryToAccumulator(
  entryRaw: unknown,
  acc: ClaudeSessionDescriptorAccumulator,
): void {
  const entry = toObjectRecord(entryRaw);
  if (!entry) {
    return;
  }
  if (entry.isSidechain) {
    return;
  }
  if (entry.type === "user" && isSyntheticUserEntry(entry)) {
    return;
  }
  if (!acc.sessionId && typeof entry.sessionId === "string") {
    acc.sessionId = entry.sessionId;
  }
  if (!acc.cwd && typeof entry.cwd === "string") {
    acc.cwd = entry.cwd;
  }
  if (entry.type === "custom-title" && typeof entry.customTitle === "string") {
    acc.customTitle = normalizeClaudeSessionTitle(entry.customTitle);
    return;
  }
  if (entry.type === "ai-title" && typeof entry.aiTitle === "string") {
    acc.aiTitle = normalizeClaudeSessionTitle(entry.aiTitle);
    return;
  }
  if (entry.type === "user" && entry.message) {
    const text = extractClaudeUserText(entry.message);
    if (text) {
      acc.firstPromptTitle ??= text;
      const preview = normalizeImportablePromptPreview(text);
      acc.firstPromptPreview ??= preview;
      acc.lastPromptPreview = preview;
    }
    return;
  }
}

async function parseClaudeSessionDescriptor(
  filePath: string,
  mtime: Date,
  signal: AbortSignal,
  options?: { expectedSessionId: string },
): Promise<ImportableProviderSession | null> {
  const acc: ClaudeSessionDescriptorAccumulator = {
    sessionId: null,
    cwd: null,
    customTitle: null,
    aiTitle: null,
    firstPromptTitle: null,
    firstPromptPreview: null,
    lastPromptPreview: null,
  };

  // Keep only the current record, including image records larger than a read chunk.
  const record: Buffer[] = [];
  const maxIdentityRecordBytes = 4 * 1024 * 1024;
  let retainedBytes = 0;
  function retain(piece: Buffer): void {
    retainedBytes += piece.byteLength;
    if (options && retainedBytes > maxIdentityRecordBytes) {
      record.length = 0;
      return;
    }
    record.push(piece);
  }
  const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024, signal });
  function applyRecord(): void {
    const line = Buffer.concat(record).toString("utf8");
    if (!line || !shouldParseClaudeSessionDescriptorLine(line, acc)) return;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (options) {
      if (
        isObjectRecord(entry) &&
        entry.sessionId === options.expectedSessionId &&
        entry.isSidechain !== true &&
        typeof entry.cwd === "string" &&
        path.isAbsolute(entry.cwd)
      ) {
        acc.sessionId = options.expectedSessionId;
        acc.cwd = entry.cwd;
      }
      return;
    }
    applyClaudeSessionEntryToAccumulator(entry, acc);
  }
  try {
    scan: for await (const chunk of stream) {
      signal.throwIfAborted();
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        retain(chunk.subarray(start, end));
        if (newline === -1) break;
        applyRecord();
        record.length = 0;
        retainedBytes = 0;
        if (options && acc.cwd) break scan;
        start = newline + 1;
      }
    }
    if (record.length > 0) applyRecord();
  } finally {
    stream.destroy();
  }

  const { sessionId, cwd } = acc;

  if (!sessionId || !cwd) {
    return null;
  }

  return {
    providerHandleId: sessionId,
    cwd,
    title:
      acc.customTitle ??
      acc.aiTitle ??
      normalizeClaudeSessionTitle(acc.firstPromptTitle) ??
      `Claude session ${sessionId.slice(0, 8)}`,
    firstPromptPreview: acc.firstPromptPreview,
    lastPromptPreview: acc.lastPromptPreview,
    lastActivityAt: mtime,
  };
}

function normalizeClaudeSessionTitle(title: string | null): string | null {
  const normalized = title?.trim();
  return normalized ? normalized : null;
}

const CLAUDE_CUSTOM_TITLE_TYPE = "custom-title";
const CLAUDE_CUSTOM_TITLE_NEEDLE = Buffer.from(`"${CLAUDE_CUSTOM_TITLE_TYPE}"`);
const CLAUDE_TITLE_SCAN_CHUNK_BYTES = 64 * 1024;

function readClaudeCustomTitleFromRecord(record: Buffer): string | null {
  // The needle also matches a prompt that quotes it, so a record still has to
  // parse as a `custom-title` entry carrying a usable name. Records without the
  // needle are never decoded, so a long one costs a byte search and nothing more.
  if (!record.includes(CLAUDE_CUSTOM_TITLE_NEEDLE)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.toString("utf8").trim());
  } catch {
    return null;
  }
  const entry = toObjectRecord(parsed);
  if (!entry || entry.isSidechain || entry.type !== CLAUDE_CUSTOM_TITLE_TYPE) {
    return null;
  }
  return normalizeClaudeSessionTitle(
    typeof entry.customTitle === "string" ? entry.customTitle : null,
  );
}

/**
 * The `custom-title` record is re-emitted every time the session is saved, so
 * the current name is the last usable one in the file. Reading backwards a chunk
 * at a time finds it without walking the transcript, which matters because
 * sessions reach tens of megabytes, and never holds the file as one string, so a
 * transcript past V8's maximum string length still imports.
 */
async function readLastClaudeCustomTitle(filePath: string): Promise<string | null> {
  const handle = await fsPromises.open(filePath, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      // Opening a directory succeeds on Windows even though reading it does not,
      // so reject the way reading the transcript as a file would.
      throw Object.assign(
        new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`),
        { code: "EISDIR", path: filePath },
      );
    }
    let end = stats.size;
    // Retain unfinished record pieces in reverse file order. Assemble each
    // complete record once, so a large tool/image record costs linear work.
    let pieces: Buffer[] = [];
    while (end > 0) {
      const length = Math.min(CLAUDE_TITLE_SCAN_CHUNK_BYTES, end);
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, end - length);
      let recordEnd = chunk.length;
      for (
        let at = chunk.lastIndexOf(10);
        at >= 0;
        at = at === 0 ? -1 : chunk.lastIndexOf(10, at - 1)
      ) {
        pieces.push(chunk.subarray(at + 1, recordEnd));
        const record = Buffer.concat(pieces.toReversed());
        const title = readClaudeCustomTitleFromRecord(record);
        if (title) return title;
        pieces = [];
        recordEnd = at;
      }
      if (recordEnd > 0) pieces.push(chunk.subarray(0, recordEnd));
      end -= length;
    }
    // The first record in the file has no newline in front of it.
    return readClaudeCustomTitleFromRecord(Buffer.concat(pieces.toReversed()));
  } finally {
    await handle.close();
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function readClaudeRenamedSessionTitle(input: {
  cwd: string;
  sessionId: string;
  configDir: string;
}): Promise<string | null> {
  try {
    return await readLastClaudeCustomTitle(await claudeTranscriptPath(input));
  } catch (error) {
    // A session with no transcript on disk has no rename to carry over. Every
    // other read failure is a real fault and stays explicit.
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function normalizeImportablePromptPreview(text: string): string | null {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized) return null;
  return normalized.length > 160 ? normalized.slice(0, 160) : normalized;
}

function normalizeClaudeUserPromptText(text: string): string | null {
  const normalized = text.trim();
  if (!CLAUDE_COMMAND_MESSAGE_PATTERN.test(normalized)) {
    return normalized || null;
  }

  const command = readClaudeCommandPromptName(normalized);
  if (!command) {
    return null;
  }

  const commandArgs = normalized.match(CLAUDE_COMMAND_ARGS_PATTERN)?.[1]?.trim();
  if (commandArgs) {
    return `${command} ${commandArgs}`;
  }

  return command;
}

function readClaudeCommandPromptName(text: string): string | null {
  const commandName = text.match(CLAUDE_COMMAND_NAME_PATTERN)?.[1]?.trim();
  if (commandName) {
    return commandName.startsWith("/") ? commandName : `/${commandName}`;
  }

  const commandMessage = text.match(CLAUDE_COMMAND_MESSAGE_PATTERN)?.[1]?.trim();
  if (!commandMessage) {
    return null;
  }
  return commandMessage.startsWith("/") ? commandMessage : `/${commandMessage}`;
}

function extractClaudeUserText(messageRaw: unknown): string | null {
  const message = toObjectRecord(messageRaw);
  if (!message) {
    return null;
  }
  if (typeof message.content === "string") {
    const normalized = message.content.trim();
    if (!normalized || isClaudeTranscriptNoiseText(normalized)) return null;
    return normalizeClaudeUserPromptText(normalized);
  }
  if (typeof message.text === "string") {
    const normalized = message.text.trim();
    if (!normalized || isClaudeTranscriptNoiseText(normalized)) return null;
    return normalizeClaudeUserPromptText(normalized);
  }
  if (isUnknownArray(message.content)) {
    for (const block of message.content) {
      const blockRecord = toObjectRecord(block);
      if (blockRecord && typeof blockRecord.text === "string") {
        const normalized = blockRecord.text.trim();
        if (normalized && !isClaudeTranscriptNoiseText(normalized)) {
          return normalizeClaudeUserPromptText(normalized);
        }
      }
    }
  }
  return null;
}

interface ClaudeCommandLifecycle {
  commandUuid: string;
  /** "cancelled" is terminal too: API errors, interrupts and "now" pre-emption end a message. */
  state: "queued" | "started" | "completed" | "cancelled";
}

/** Runtime-only Claude frames are validated here because the SDK's public union omits them. */
function readClaudeCommandLifecycle(message: unknown): ClaudeCommandLifecycle | null {
  const record = toObjectRecord(message);
  if (record?.type !== "command_lifecycle") return null;
  if (
    typeof record.command_uuid !== "string" ||
    !["queued", "started", "completed", "cancelled"].includes(String(record.state))
  ) {
    return null;
  }
  return {
    commandUuid: record.command_uuid,
    state: record.state as ClaudeCommandLifecycle["state"],
  };
}

/** Pair saved summaries with their own boundary, never with a later compaction. */
/** Claude reports reset times in epoch seconds; accept milliseconds defensively. */
function epochToIso(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}

function parseClaudeHistoryRecords(content: string): ClaudeHistoryEntry[] {
  const entries: ClaudeHistoryEntry[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = toObjectRecord(JSON.parse(trimmed));
      if (entry) entries.push(entry);
    } catch {
      // Ignore individual corrupt history rows, matching the parent history replay behavior.
    }
  }
  return entries;
}

export function readClaudeCompactionSummaries(content: string): Map<string, string> {
  const summaries = new Map<string, string>();
  let boundaryId: string | null = null;
  for (const entry of parseClaudeHistoryRecords(content)) {
    if (entry.isSidechain === true) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      boundaryId = typeof entry.uuid === "string" ? entry.uuid : null;
      continue;
    }
    if (entry.isCompactSummary !== true || boundaryId === null) continue;
    const message = toObjectRecord(entry.message);
    const text = message?.content;
    if (typeof text === "string") summaries.set(boundaryId, text);
    else if (Array.isArray(text)) {
      const parts = text.flatMap((part) => {
        const block = toObjectRecord(part);
        return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
      });
      if (parts.length > 0) summaries.set(boundaryId, parts.join("\n\n"));
    }
    boundaryId = null;
  }
  return summaries;
}

async function transcriptExists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

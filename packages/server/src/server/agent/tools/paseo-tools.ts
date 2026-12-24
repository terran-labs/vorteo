import { questionsForAgent } from "../questions/model.js";
import { sharedProfileDefinitions } from "@getpaseo/protocol/provider-preferences";
import { effectiveTimeZone } from "@getpaseo/protocol/installation-settings";
import { registerPluginTools } from "./plugin-tools.js";
import type { FinishSubscriptions, FinishRegistration } from "../finish-subscriptions/index.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import {
  createHostResolver,
  HostOperationRejectedError,
  type HostOperation,
  type HostOperations,
  type ToolHosts,
} from "../host-operations/index.js";
import { AgentDirectory } from "../directory.js";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { AgentProfile as LeadLaunchProfile } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { TaskOwnerEvidenceStore } from "../../authorization/task-owner-evidence.js";
import { ensureValidJson } from "../../json-utils.js";
import type { Logger } from "pino";

import type { AgentMode, AgentProvider, AgentSessionConfig } from "../agent-sdk-types.js";
import type { AgentManager } from "../agent-manager.js";
import { delegationDisabled } from "../program-helpers.js";
import {
  type AgentProfileSwitchResult,
  ActiveTurnBehaviorSchema,
  AgentProfileSchema,
} from "@getpaseo/protocol/messages";
import type { DaemonConfigStore } from "../../daemon-config-store.js";
import {
  AgentFeatureSchema,
  AgentPermissionRequestPayloadSchema,
  AgentListItemPayloadSchema,
  AgentPermissionResponseSchema,
  type AgentSnapshotPayload,
  AgentSnapshotPayloadSchema,
  WorkspaceScriptPayloadSchema,
} from "../../messages.js";
import {
  buildStoredAgentPayload,
  selectAgentListItems,
  toAgentPayload,
} from "../agent-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import type { AgentStorage } from "../agent-storage.js";
import { reopenWorkerAfterUsageLimit } from "../usage-limit/worker-recovery.js";
import { AgentNotFoundError, ensureAgentLoaded } from "../agent-loading.js";
import { isStoredAgentProviderAvailable } from "../../persistence-hooks.js";
import {
  AgentArchivedError,
  WorkspaceArchivedError,
  type WorkspaceLifecycleLock,
} from "../../workspace-lifecycle/lock.js";
import {
  archiveByScope,
  killTerminalsForWorkspace,
  listWorkspaceContents,
  requireActiveWorkspaceForArchive,
  type ArchiveDependencies,
} from "../../workspace-archive-service.js";
import {
  profileSwitchRefusalCode,
  ProfileSwitchToolResultSchema,
  selectProfileSwitchCandidates,
  switchAgentProfileCommand,
  type ProfileSwitchToolResult,
} from "../profile-switch/command.js";
import {
  checkAgentLaunch,
  createAgentCommand,
  leadLaunchCreateInput,
  logRefusal,
  prepareLeadLaunch,
  type CreateAgentCommandDependencies,
  type CreateAgentFromMcpInput,
} from "../create-agent/create.js";
import {
  launchFailureStageOf,
  logLaunchFailure,
  noteLaunchFailureStage,
  type LaunchPath,
} from "../create-agent/launch-log.js";
import {
  leadLaunchQuestion,
  type LeadLaunchBinding,
  type LeadLaunchOption,
  type LeadLaunchRecord,
} from "../lead-launch/model.js";
import { assertFolderIdStaysLocal } from "../thread-folder-filing.js";
import {
  assertNoReservedLabels,
  checkPresetFence,
  governanceToForward,
  type PresetFencePath,
  type PresetFenceRequest,
} from "../lead-launch/fence.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "../../voice-types.js";
import type { FirstAgentContext } from "../../messages.js";
import { everyMsToFiveFieldCron } from "@getpaseo/protocol/schedule/cadence";
import { expandUserPath, isSameOrDescendantPath, resolvePathFromBase } from "../../path-utils.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import { TerminalInputModeTracker } from "@getpaseo/protocol/terminal-input-mode";
import type { CreatePaseoWorktreeWorkflowFn } from "../../worktree-session.js";
import { computeNextRunAt, validateScheduleCadence } from "../../schedule/cron.js";
import {
  ScheduleNotFoundError,
  ScheduleStateConflictError,
  type ScheduleService,
} from "../../schedule/service.js";
import {
  ScheduleRunSchema,
  ScheduleSummarySchema,
  StoredScheduleSchema,
  type ScheduleCadence,
  type UpdateScheduleInput,
} from "@getpaseo/protocol/schedule/types";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import {
  AgentModelSchema,
  AgentProviderEnum,
  AgentStatusEnum,
  ProviderModeSchema,
  ProviderSummarySchema,
  parseDurationString,
  resolveRequiredProviderModel,
  sanitizePermissionRequest,
  serializeSnapshotWithMetadata,
  toScheduleSummary,
} from "../mcp-shared.js";
import {
  type PromptDispatchDisposition,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "../agent-prompt.js";
import { respondToAgentPermission } from "../permission-response.js";
import { ImportHoldError } from "../import-hold.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
} from "../lifecycle-command.js";
import {
  moveAgentCommand,
  type AgentMoveDependencies,
  type AgentMoveRequest,
  type AgentMoveRequester,
} from "../move/command.js";
import { AgentMoveRefusal } from "../move/refusal.js";
import type { ForgeService } from "../../../services/forge-service.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../../workspace-registry.js";
import { resolveWorktreeSourceCwd } from "../../workspace-source.js";
import { findArchivedProjectAt, resolveLocalWorkspaceOwner } from "./workspace-ownership.js";
import { ProjectsFolderError } from "../../projects-folder.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import {
  type ArchiveCommandDependencies,
  type CreatePaseoWorktreeCommandInput,
  createPaseoWorktreeCommand,
} from "../../worktree/commands.js";
import { registerBrowserTools } from "../../browser-tools/tools.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolConfig,
  type PaseoToolDefinition,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "./types.js";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { summarizeAccountUsage } from "../account-pool/account-usage.js";
import type { ProviderUsageService } from "../../../services/quota-fetcher/service.js";
import { isPaseoToolEnabled } from "../paseo-tool-policy.js";
import { createThreadGoalTools } from "./thread-goal.js";
import {
  beginCeilingReport,
  guardCeiling,
  NOOP_CEILING_EVALUATION,
  reportIfSwitched,
  reportRemoteOperation,
  reportSchedule,
  reportSessionMode,
  type CeilingOperation,
} from "../access-ceiling/admit.js";
import { createPauseGoalTool } from "./pause-goal.js";
import { createJournalTools } from "../journal/tools.js";
import { runsCommandsFreely } from "../../runs/daemon/command-authority.js";
import { createGraphRunTools } from "../../runs/daemon/tools.js";
import type { RunService } from "../../runs/service.js";
import { createThreadHistoryTools } from "../history/tools.js";
import { createChecklistTools } from "../task-checklist/tools.js";
import { createQuestionTools } from "../questions/tools.js";
import { createPreviewTools } from "../../previews/tools.js";
import type { ExecutionNodeRegistry } from "../../nodes/registry.js";
import { registerExecutionNodeTools } from "../../nodes/agent-tools.js";
import { ComputerUseBroker } from "../../computer-use/broker.js";
import { COMPUTER_USE_FEATURE_ID } from "../../computer-use/feature.js";
import { registerComputerUseTools } from "../../computer-use/tools.js";
import { isLeanFactoryMethod, type LeanHandlers } from "../../factory/lean/handlers.js";

export interface PaseoToolHostDependencies {
  agentMessages?: () => AgentMessageDelivery;
  pickTeamWorkerAccount?: CreateAgentCommandDependencies["pickTeamWorkerAccount"];
  /** Routes a helper launched on a saved profile by the owner's account order. */
  readProfileRouteFacts?: CreateAgentCommandDependencies["readProfileRouteFacts"];
  finishSubscriptions?: () => FinishSubscriptions;
  serverId?: string;
  hosts?: () => ToolHosts;
  executionNodes?: () => ExecutionNodeRegistry | undefined;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager?: TerminalManager | null;
  getDaemonTcpPort?: () => number | null;
  scheduleService?: ScheduleService | null;
  /** Null when this Host does not run saved graphs. Its tools are then not offered. */
  graphRuns?: RunService | null;
  providerSnapshotManager: ProviderSnapshotManager;
  daemonConfigStore?: Pick<DaemonConfigStore, "get">;
  github?: ForgeService;
  workspaceGitService?: Pick<
    WorkspaceGitService,
    "getSnapshot" | "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees"
  >;
  findWorkspaceIdForCwd?: ArchiveDependencies["findWorkspaceIdForCwd"];
  listActiveWorkspaces?: ArchiveDependencies["listActiveWorkspaces"];
  listRetainedFactoryWorkspaces?: ArchiveDependencies["listRetainedFactoryWorkspaces"];
  archiveWorkspaceRecord?: ArchiveDependencies["archiveWorkspaceRecord"];
  workspaceLock?: WorkspaceLifecycleLock;
  emitWorkspaceUpdatesForWorkspaceIds?: ArchiveDependencies["emitWorkspaceUpdatesForWorkspaceIds"];
  workspaceRegistry?: Pick<WorkspaceRegistry, "get" | "list" | "upsert">;
  projectRegistry?: Pick<ProjectRegistry, "get" | "list">;
  createDirectoryWorkspace?: (
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: {
      projectMembership?: PersistedWorkspaceRecord["projectMembership"];
      background?: boolean;
      callerWorkspaceId?: string;
    },
  ) => Promise<PersistedWorkspaceRecord>;
  /**
   * Registers a directory as its own project, or returns the project already rooted there.
   * Applies the Projects folder rule, exactly as adding a project from the interface does.
   */
  registerProjectForDirectory?: (cwd: string) => Promise<PersistedProjectRecord>;
  workspaceScripts?: Pick<WorkspaceScriptsService, "list" | "launch" | "stop">;
  markWorkspaceArchiving?: ArchiveDependencies["markWorkspaceArchiving"];
  clearWorkspaceArchiving?: ArchiveDependencies["clearWorkspaceArchiving"];
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { callerWorkspaceId?: string },
  ) => Promise<string>;
  browserToolsEnabled?: boolean;
  browserToolsBroker?: BrowserToolsBroker | null;
  computerUseBroker?: ComputerUseBroker | null;
  paseoToolPolicy?: ProviderPaseoToolsPolicy;
  paseoHome?: string;
  worktreesRoot?: string;
  /**
   * ID of the agent that is using this tool catalog.
   * Used for cwd/mode inheritance when agents spawn child agents.
   */
  callerAgentId?: string;
  /** Set only by the daemon's native catalog, never for the shared-token HTTP MCP route. */
  /**
   * Optional resolver for session-bound speak handlers.
   * Used by hidden voice agents to narrate through daemon-managed TTS.
   */
  resolveSpeakHandler?: (callerAgentId: string) => VoiceSpeakHandler | null;
  resolveCallerContext?: (callerAgentId: string) => VoiceCallerContext | null;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
  accountUsage?: Pick<ProviderUsageService, "peekCachedUsage">;
  logger: Logger;
}

// Features that hand an agent the owner's logged-in browser or desktop. Owner decision: only the
// owner's thread controls may turn them on, so agent tools refuse enabling them and scheduled runs
// never inherit them from the thread that created the schedule. Turning them off stays allowed.
const OWNER_ONLY_FEATURE_IDS = ["chrome", COMPUTER_USE_FEATURE_ID] as const;

const fallbackComputerUseBrokers = new WeakMap<AgentManager, ComputerUseBroker>();

function getFallbackComputerUseBroker(
  agentManager: AgentManager,
  logger: Logger,
): ComputerUseBroker {
  let broker = fallbackComputerUseBrokers.get(agentManager);
  if (!broker) {
    broker = new ComputerUseBroker({ logger });
    fallbackComputerUseBrokers.set(agentManager, broker);
  }
  return broker;
}

function withoutOwnerOnlyFeatures(featureValues: Record<string, unknown>): Record<string, unknown> {
  const filtered = { ...featureValues };
  for (const featureId of OWNER_ONLY_FEATURE_IDS) delete filtered[featureId];
  return filtered;
}

interface ProviderSummary {
  id: AgentProvider;
  label: string;
  description: string;
  enabled: boolean;
  modes: AgentMode[];
  status: string;
  error?: string;
}

const WorkspaceAutomationSummarySchema = z.object({
  workspaceId: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  isolation: z.enum(["local", "worktree"]),
  kind: z.enum(["directory", "local_checkout", "worktree"]),
  title: z.string().nullable(),
  background: z.boolean().optional(),
});

// Flat MCP input schema without discriminated unions so providers such as Antigravity
// register typed response fields instead of stripping oneOf to an empty object.
const PERMISSION_RESPONSE_VARIANT_KEYS: Record<string, readonly string[]> = {
  allow: ["behavior", "selectedActionId", "updatedInput", "updatedPermissions"],
  deny: ["behavior", "selectedActionId", "message", "interrupt"],
};

function stripIrrelevantPermissionResponseFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const allowedKeys =
    typeof record.behavior === "string" &&
    Object.hasOwn(PERMISSION_RESPONSE_VARIANT_KEYS, record.behavior)
      ? PERMISSION_RESPONSE_VARIANT_KEYS[record.behavior]
      : undefined;
  if (!allowedKeys) return value;
  const filtered: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (Object.hasOwn(record, key)) filtered[key] = record[key];
  }
  return filtered;
}

const PermissionResponseToolSchema = z.preprocess(
  stripIrrelevantPermissionResponseFields,
  z.object({
    behavior: z.enum(["allow", "deny"]),
    selectedActionId: z.string().optional().describe("Action ID from request."),
    updatedInput: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Allow: replacement input."),
    updatedPermissions: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Allow: rule updates."),
    message: z.string().optional().describe("Deny: reason shown to agent."),
    interrupt: z.boolean().optional().describe("Deny: stop the turn."),
  }),
);

function toWorkspaceAutomationSummary(workspace: PersistedWorkspaceRecord) {
  return {
    workspaceId: workspace.workspaceId,
    projectId: workspace.projectId,
    cwd: workspace.cwd,
    isolation: workspace.kind === "worktree" ? ("worktree" as const) : ("local" as const),
    kind: workspace.kind,
    title: workspace.title,
    background: workspace.background,
  };
}

type WorkspaceWorktreeMode = "branch-off" | "checkout-branch" | "checkout-pr";

interface WorkspaceWorktreeOptions {
  mode?: WorkspaceWorktreeMode;
  worktreeSlug?: string;
  branchName?: string;
  baseBranch?: string;
  branch?: string;
  prNumber?: number;
  forge?: string;
}

type WorkspaceWorktreeTarget = Pick<
  CreatePaseoWorktreeCommandInput,
  "action" | "branchName" | "refName" | "checkoutSource"
>;

/** One at a time and in order, so a refusal for one thread never hides which others moved. */
function moveEachForTool(
  dependencies: AgentMoveDependencies,
  agentIds: readonly string[],
  destination: Pick<AgentMoveRequest, "workspaceId" | "requester">,
): Promise<MoveAgentToolResult[]> {
  return agentIds.reduce<Promise<MoveAgentToolResult[]>>(
    async (previous, agentId) => [
      ...(await previous),
      await moveForTool(dependencies, { agentId, ...destination }),
    ],
    Promise.resolve([]),
  );
}

interface MoveAgentToolResult {
  agentId: string;
  moved: boolean;
  /** Why the daemon refused, when it did. */
  refusal?: string;
  error?: string;
  /** How many artifact versions went with the thread, and how many stayed in the old workspace. */
  artifacts?: { moved: number; stayed: number };
  /** The thread moved but its artifacts did not; calling again for the same thread retries them. */
  artifactsError?: string;
}

/**
 * Every outcome of one thread's move is a result. A call that threw part-way would not say
 * which of the earlier threads had already moved.
 */
async function moveForTool(
  dependencies: AgentMoveDependencies,
  request: AgentMoveRequest,
): Promise<MoveAgentToolResult> {
  const { agentId } = request;
  try {
    const { artifacts } = await moveAgentCommand(dependencies, request);
    return "failed" in artifacts
      ? { agentId, moved: true, artifactsError: artifacts.failed }
      : { agentId, moved: true, artifacts };
  } catch (error) {
    return {
      agentId,
      moved: false,
      ...(error instanceof AgentMoveRefusal ? { refusal: error.code } : {}),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function assertOptionsAbsent(
  options: Array<[name: string, value: unknown]>,
  message: string,
): void {
  if (options.some(([, value]) => value !== undefined)) {
    throw new PaseoToolInputError(message);
  }
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function resolveWorkspaceWorktreeTarget(input: WorkspaceWorktreeOptions): WorkspaceWorktreeTarget {
  switch (input.mode ?? "branch-off") {
    case "branch-off":
      assertOptionsAbsent(
        [
          ["branch", input.branch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branch, prNumber, and forge require a checkout mode",
      );
      return {
        action: "branch-off",
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(input.baseBranch ? { refName: input.baseBranch } : {}),
      };
    case "checkout-branch":
      if (!input.branch) {
        throw new PaseoToolInputError("branch is required for checkout-branch mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branchName, baseBranch, prNumber, and forge are not valid for checkout-branch mode",
      );
      return { action: "checkout", refName: input.branch };
    case "checkout-pr":
      if (input.prNumber === undefined) {
        throw new PaseoToolInputError("prNumber is required for checkout-pr mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["branch", input.branch],
        ],
        "branchName, baseBranch, and branch are not valid for checkout-pr mode",
      );
      return {
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          ...(input.forge ? { forge: input.forge } : {}),
          number: input.prNumber,
        },
      };
  }
}

function toProviderSummary(entry: {
  provider: AgentProvider;
  label?: string;
  description?: string;
  enabled: boolean;
  modes?: AgentMode[];
  status: string;
  error?: string;
}): ProviderSummary {
  return {
    id: entry.provider,
    label: entry.label ?? entry.provider,
    description: entry.description ?? "",
    enabled: entry.enabled,
    modes: entry.modes ?? [],
    status: entry.status === "ready" ? "available" : entry.status,
    ...(entry.error ? { error: entry.error } : {}),
  };
}

function resolveScheduleProviderAndModel(params: {
  provider?: string;
  defaultProvider: AgentProvider;
}): { provider: AgentProvider; model?: string } {
  const providerInput = params.provider?.trim() || params.defaultProvider;
  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return { provider: providerInput };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const model = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !model) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }

  return {
    provider: provider,
    model,
  };
}

function resolveScheduleUpdateProviderAndModel(params: {
  provider?: string;
  model?: string | null;
}): { provider?: string; model?: string | null } {
  const providerInput = params.provider?.trim();
  const modelInput = typeof params.model === "string" ? params.model.trim() : params.model;

  if (params.model !== undefined && modelInput === "") {
    throw new PaseoToolInputError("model cannot be empty");
  }

  if (!providerInput) {
    return params.model !== undefined ? { model: modelInput } : {};
  }

  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return {
      provider: providerInput,
      ...(params.model !== undefined ? { model: modelInput } : {}),
    };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const modelFromProvider = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !modelFromProvider) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }
  if (params.model === null) {
    throw new PaseoToolInputError("provider specifies a model but model is null");
  }
  if (typeof modelInput === "string" && modelInput !== modelFromProvider) {
    throw new PaseoToolInputError("Conflicting model values provided");
  }

  return {
    provider,
    model: modelInput ?? modelFromProvider,
  };
}

interface ScheduleUpdateToolInput {
  id: string;
  every?: string;
  cron?: string;
  timezone?: string;
  name?: string | null;
  prompt?: string;
  maxRuns?: number | null;
  provider?: string;
  model?: string | null;
  mode?: string | null;
  cwd?: string;
  expiresIn?: string;
  clearExpires?: boolean;
}

function normalizeScheduleCadenceArg(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed;
}

function normalizeScheduleTimeZoneArg(value: string | undefined): string | undefined {
  return normalizeScheduleCadenceArg(value);
}

function addScheduleCadenceIssue(
  input: { cron?: string; timezone?: string },
  context: z.RefinementCtx,
): void {
  const expression = input.cron?.trim();
  if (!expression) {
    return;
  }
  const cadence: ScheduleCadence = {
    type: "cron",
    expression,
    ...(input.timezone !== undefined ? { timezone: input.timezone.trim() } : {}),
  };
  try {
    validateScheduleCadence(cadence);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.addIssue({
      code: "custom",
      path: [message.startsWith("Invalid cron time zone:") ? "timezone" : "cron"],
      message,
    });
    return;
  }
  try {
    computeNextRunAt(cadence, new Date());
  } catch (error) {
    context.addIssue({
      code: "custom",
      path: ["cron"],
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseToolArguments<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new PaseoToolInputError(result.error.message, result.error.issues);
  }
  return result.data;
}

function addScheduleDurationIssue(value: string, context: z.RefinementCtx): void {
  try {
    parseDurationString(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

const scheduleDurationInputSchema = z.string().superRefine(addScheduleDurationIssue);

function resolveScheduleUpdateCadence(input: ScheduleUpdateToolInput): ScheduleCadence | undefined {
  const every = normalizeScheduleCadenceArg(input.every);
  const cron = normalizeScheduleCadenceArg(input.cron);
  const timeZone = normalizeScheduleTimeZoneArg(input.timezone);

  if (every !== undefined && cron !== undefined) {
    throw new PaseoToolInputError("Specify at most one of every or cron");
  }
  if (timeZone !== undefined && cron === undefined) {
    throw new PaseoToolInputError("timezone can only be used with cron");
  }
  if (every !== undefined) {
    // COMPAT(scheduleEveryInput): accept the old hidden field and canonicalize it before write.
    // Added in v0.2.0; remove after 2027-01-17.
    const everyMs = parseDurationString(parseToolArguments(scheduleDurationInputSchema, every));
    const expression = everyMsToFiveFieldCron(everyMs);
    if (expression) {
      return { type: "cron", expression };
    }
    throw new PaseoToolInputError(`${every} cannot be represented faithfully by five-field cron`);
  }
  if (cron !== undefined) {
    return {
      type: "cron",
      expression: cron,
      ...(timeZone !== undefined ? { timezone: timeZone } : {}),
    };
  }
  return undefined;
}

function resolveScheduleUpdateExpiresAt(input: ScheduleUpdateToolInput): string | null | undefined {
  if (input.expiresIn !== undefined && input.clearExpires) {
    throw new PaseoToolInputError("Specify at most one of expiresIn or clearExpires");
  }
  if (input.expiresIn !== undefined) {
    return new Date(Date.now() + parseDurationString(input.expiresIn)).toISOString();
  }
  if (input.clearExpires) {
    return null;
  }
  return undefined;
}

function buildScheduleUpdateInput(input: ScheduleUpdateToolInput): UpdateScheduleInput {
  const cadence = resolveScheduleUpdateCadence(input);
  const expiresAt = resolveScheduleUpdateExpiresAt(input);
  const providerModelPatch = resolveScheduleUpdateProviderAndModel({
    provider: input.provider,
    model: input.model,
  });
  const newAgentConfig = {
    ...(providerModelPatch.provider !== undefined ? { provider: providerModelPatch.provider } : {}),
    ...(providerModelPatch.model !== undefined ? { model: providerModelPatch.model } : {}),
    ...(input.mode !== undefined ? { modeId: input.mode } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  };

  return {
    id: input.id,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(cadence !== undefined ? { cadence } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(Object.keys(newAgentConfig).length > 0 ? { newAgentConfig } : {}),
  };
}

function resolveChildAgentCwd(params: {
  parentCwd: string;
  requestedCwd?: string;
  lockedCwd?: string;
  allowCustomCwd: boolean;
}): string {
  const lockedCwd = params.lockedCwd?.trim();
  if (lockedCwd) {
    return expandUserPath(lockedCwd);
  }

  const requestedCwd = params.requestedCwd?.trim();
  if (!requestedCwd || !params.allowCustomCwd) {
    return params.parentCwd;
  }

  return resolvePathFromBase(params.parentCwd, requestedCwd);
}

const TerminalSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
});

interface TerminalKeyTokenInput {
  key: string;
  literal: boolean;
  preamble: string;
}

function resolveTerminalKeyToken({ key, literal, preamble }: TerminalKeyTokenInput): string {
  if (literal) {
    return key;
  }

  const match = /^((?:[CMS]-)*)(.+)$/.exec(key);
  if (!match) {
    return key;
  }
  const [, modifiers, token] = match;
  const aliases: Record<string, string> = {
    Up: "ArrowUp",
    Down: "ArrowDown",
    Left: "ArrowLeft",
    Right: "ArrowRight",
    BSpace: "Backspace",
    Space: " ",
  };
  const inputMode = new TerminalInputModeTracker();
  inputMode.feed(preamble);
  const encodedKey = Object.hasOwn(aliases, token) ? aliases[token] : token;
  return (
    encodeTerminalKeyInput(
      {
        key: encodedKey,
        ctrl: modifiers.includes("C-"),
        alt: modifiers.includes("M-"),
        shift: modifiers.includes("S-"),
      },
      { inputMode: inputMode.getState() },
    ) || key
  );
}

function statusForAgent(snapshot: AgentSnapshotPayload) {
  if (!snapshot.questions) return snapshot;
  return { ...snapshot, questions: questionsForAgent(snapshot.questions) };
}

export function createPaseoToolCatalog(options: PaseoToolHostDependencies): PaseoToolCatalog {
  return createToolCatalog(options, options.callerAgentId ? "agent" : "top-level");
}

export async function createNativePaseoToolCatalog(
  options: PaseoToolHostDependencies,
  factoryLean: Pick<LeanHandlers, "invokeAgent">,
): Promise<PaseoToolCatalog> {
  const { callerAgentId, agentManager } = options;
  if (!callerAgentId) return createPaseoToolCatalog(options);
  const eligible = await agentManager.hasFactoryOperationalRole(callerAgentId);
  return createToolCatalog(options, "agent", eligible ? factoryLean : undefined);
}

export function createPaseoAgentToolManifest(
  options: PaseoToolHostDependencies,
): Pick<PaseoToolCatalog, "tools"> {
  // Plugins register before a caller exists, but every execution uses an agent-bound catalog.
  return { tools: createToolCatalog(options, "agent").tools };
}

function resolveToolCallerContext(
  callerAgentId: PaseoToolHostDependencies["callerAgentId"],
  resolveCallerContext: PaseoToolHostDependencies["resolveCallerContext"],
) {
  return callerAgentId ? (resolveCallerContext?.(callerAgentId) ?? null) : null;
}

/** Account ids and model names are short; anything longer is not a target. */
const SWITCH_PROVIDER_MAX_LENGTH = 256;

/** The account a create_agent call names; an agent's bare provider (with a profile) has no model. */
function createAgentAccount(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  return provider.includes("/") ? resolveRequiredProviderModel(provider).provider : provider;
}

/** create_agent names targets as account/model; an unsplit value matches no account. */
function parseSwitchTarget(provider: string): { provider: string; model?: string } {
  return provider.includes("/") ? resolveRequiredProviderModel(provider) : { provider };
}

/** A tool-side refusal; scope failures found by the tool itself report `out-of-scope`. */
function toolSwitchRefusal(
  agentId: string,
  error: unknown,
  dryRun: boolean,
): AgentProfileSwitchResult {
  const result: AgentProfileSwitchResult = {
    agentId,
    outcome: "refused",
    error: error instanceof Error ? error.message : String(error),
    refusalCode:
      error instanceof PaseoToolInputError ? "out-of-scope" : profileSwitchRefusalCode(error),
  };
  if (dryRun) result.preview = { sourceEligible: false, targetChecked: false };
  return result;
}

/**
 * How each agent tool treats a held thread. Refuse by default: a held
 * thread may use only `read` and `self` tools, a tool that names a held thread may only `read` it,
 * and a tool in no list, such as a plugin's, is refused for both. A test fails on any tool in the
 * catalog that is in no list.
 * - `read`: reads threads, schedules, terminals, accounts or hosts.
 * - `self`: writes only the calling thread's own journal, checklist or questions to the owner, or
 *   ends its own desktop session.
 * - `acting`: makes, prompts, steers, answers, stops, moves or archives a thread, or drives a
 *   terminal, schedule, workspace, goal or desktop.
 */
export const HELD_TOOL_CLASSES = {
  read: new Set([
    "list_agents",
    "get_agent_status",
    "get_agent_activity",
    "get_thread_history",
    "list_pending_permissions",
    "get_journal",
    "get_checklist",
    "get_questions",
    "get_thread_goal",
    "list_hosts",
    "list_workspaces",
    "list_workspace_scripts",
    "list_terminals",
    "capture_terminal",
    "list_schedules",
    "inspect_schedule",
    "schedule_logs",
    "list_providers",
    "list_models",
    "list_profiles",
    "inspect_provider",
    "read_task_owner_evidence",
    "get_graph_run",
    "computer_targets",
  ]),
  self: new Set([
    "append_journal",
    "update_checklist",
    "update_questions",
    // Only ends this thread's own desktop session; the broker refuses another thread's.
    "computer_stop",
  ]),
  acting: new Set([
    "send_agent_prompt",
    "update_agent",
    "set_agent_mode",
    "respond_to_permission",
    "switch_agent_profile",
    "reopen_worker_after_usage_limit",
    "create_agent",
    "move_agent",
    "cancel_agent",
    "kill_agent",
    "archive_agent",
    "request_lead_launch",
    "create_schedule",
    "update_schedule",
    "run_schedule_once",
    "resume_schedule",
    "pause_schedule",
    "delete_schedule",
    "create_heartbeat",
    "delete_heartbeat",
    "create_terminal",
    "send_terminal_keys",
    "kill_terminal",
    "start_workspace_script",
    "stop_workspace_script",
    "create_workspace",
    "rename_workspace",
    "archive_workspace",
    "factory_lean_call",
    "save_graph",
    "start_graph_run",
    "stop_graph_run",
    "finish_step",
    "update_thread_goal",
    "pause_goal",
    "speak",
    "computer_call",
  ]),
} satisfies Record<string, ReadonlySet<string>>;

/**
 * Tools that report per thread check each thread's hold there: a held thread, or one whose hold
 * cannot be read, is refused on its own line while the others go ahead.
 */
const HELD_PER_TARGET_TOOLS: ReadonlySet<string> = new Set(["move_agent"]);

/** Tool input fields that name a thread, checked for the hold. */
export const HELD_TARGET_FIELDS: readonly string[] = ["agentId", "agentIds"];

/** Every thread a tool's raw input names, from each field in HELD_TARGET_FIELDS. */
function heldTargetsOf(input: unknown): string[] {
  if (typeof input !== "object" || input === null) return [];
  const targets: string[] = [];
  for (const field of HELD_TARGET_FIELDS) {
    const value: unknown = Reflect.get(input, field);
    if (typeof value === "string") targets.push(value);
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") targets.push(item);
    }
  }
  return targets;
}

function createToolCatalog(
  options: PaseoToolHostDependencies,
  scope: "agent" | "top-level",
  factoryLean?: Pick<LeanHandlers, "invokeAgent">,
): PaseoToolCatalog {
  const {
    agentManager,
    agentStorage,
    terminalManager,
    workspaceScripts,
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    callerAgentId,
    resolveSpeakHandler,
    resolveCallerContext,
    logger,
  } = options;
  const childLogger = logger.child({
    module: "agent",
    component: "paseo-tool-catalog",
  });
  const callerContext = resolveToolCallerContext(callerAgentId, resolveCallerContext);
  /**
   * Records a launch tool's failure in the daemon log. The create command records its own with
   * the stage; this adds what fails before it, such as a provider that is switched off.
   */
  const loggingLaunchFailures =
    <Input, Context, Result>(
      path: LaunchPath,
      handler: (input: Input, context: Context) => Promise<Result>,
    ) =>
    async (input: Input, context: Context): Promise<Result> => {
      try {
        return await handler(input, context);
      } catch (error) {
        const requested = (input ?? {}) as { profileId?: unknown; provider?: unknown };
        logLaunchFailure(
          childLogger,
          {
            path,
            callerAgentId,
            profileId: typeof requested.profileId === "string" ? requested.profileId : null,
            provider: typeof requested.provider === "string" ? requested.provider : null,
            stage: "request",
          },
          error,
        );
        throw error;
      }
    };
  // Report-only access ceiling (#530): logs, never refuses, never awaited. See admit.ts.
  // Every hook below runs inside guardCeiling, including reading its own arguments.
  const ceilingReport = (operation: CeilingOperation) =>
    guardCeiling(NOOP_CEILING_EVALUATION, () =>
      beginCeilingReport(
        {
          getAgent: (id) => agentManager.getAgent(id),
          logger: childLogger,
          serverId: options.serverId,
          paseoHome: options.paseoHome,
          worktreesRoot: options.worktreesRoot,
        },
        callerAgentId,
        operation,
      ),
    );

  /**
   * The trust hold on a thread brought in from a folder, as agent tools see it. While a thread is held, a tool that names it may only read it, and the held
   * thread itself may only read and write its own records (HELD_TOOL_CLASSES). Only the owner's own
   * app reaches a held thread, never through tools.
   */
  const importHoldOf = async (agentId: string) =>
    (agentManager.getAgent(agentId)?.config ?? (await agentStorage.get(agentId))?.config)
      ?.importHold;
  /** The held thread's owner sees who was refused and how often; the message is not kept. */
  const noteRefusedMessage = async (heldAgentId: string, senderId: string): Promise<void> => {
    const title =
      agentManager.getAgent(senderId)?.config.title ??
      (await agentStorage.get(senderId))?.title ??
      null;
    await agentManager
      .noteHeldRefusal(heldAgentId, { kind: "thread", id: senderId, from: title ?? "" })
      .catch((error: unknown) => {
        childLogger.warn(
          { err: error, agentId: heldAgentId },
          "A held thread's refusal was not counted",
        );
      });
  };
  const assertImportHoldAllows = async (name: string, input: unknown): Promise<void> => {
    const heldCallerMayUse = HELD_TOOL_CLASSES.read.has(name) || HELD_TOOL_CLASSES.self.has(name);
    if (callerAgentId && !heldCallerMayUse && (await importHoldOf(callerAgentId))) {
      throw new ImportHoldError(
        `This thread was brought in from outside Vorteo and is held; it cannot use ${name} until the owner lifts the hold.`,
      );
    }
    const targets = heldTargetsOf(input);
    if (!HELD_TOOL_CLASSES.read.has(name) && !HELD_PER_TARGET_TOOLS.has(name)) {
      for (const target of targets) {
        if (await importHoldOf(target)) {
          if (name === "send_agent_prompt" && callerAgentId) {
            await noteRefusedMessage(target, callerAgentId);
          }
          throw new ImportHoldError(
            "That thread was brought in from outside Vorteo and is held; until the owner lifts the hold, tools can only read it and only the owner's own app can send it messages or change it.",
          );
        }
      }
    }
  };

  // Preset fence (#360): the presetFence setting decides report or enforce; see lead-launch/fence.ts.
  const presetFence = (path: PresetFencePath, request: PresetFenceRequest) =>
    checkPresetFence(
      {
        logger: childLogger,
        getAgent: (id) => agentManager.getAgent(id),
        getCached: (id) => agentStorage.getLoadedRecord?.(id),
        getStored: (id) => agentStorage.get(id),
        serverId: options.serverId,
      },
      path,
      callerAgentId,
      request,
    );

  /** The destination daemon does not know this caller's worker preset; check it here. */
  const fenceRemoteCreate = async (
    name: string,
    destination: string | undefined,
    input: Record<string, unknown>,
  ): Promise<void> => {
    if (name !== "create_agent" || destination === options.serverId) return;
    assertFolderIdStaysLocal(input.folderId);
    if (callerAgentId) assertNoReservedLabels(input.labels as Record<string, unknown> | undefined);
    await presetFence("remote_create_agent", {
      kind: "launch",
      profileId: typeof input.profileId === "string" ? input.profileId : null,
      detached:
        input.detached === true ||
        (input.relationship as { kind?: unknown } | undefined)?.kind === "detached",
    });
  };

  /** A dry run changes nothing, so only a real switch is checked. */
  const fenceProfileSwitch = async (agentId: string, dryRun: boolean): Promise<void> => {
    if (!dryRun)
      await presetFence("switch_agent_profile", {
        kind: "change",
        targetAgentId: agentId,
        settings: true,
      });
  };

  /**
   * Switches a thread now or, when it is in a turn and the caller may wait, once that turn ends.
   * The waiting switch passes every check again when it runs.
   */
  const switchOrQueue = async (
    request: { agentId: string; provider: string; profileId?: string; mayWait: boolean },
    attempt: () => Promise<AgentProfileSwitchResult>,
  ): Promise<ProfileSwitchToolResult> => {
    const result = await attempt();
    if (!request.mayWait || result.refusalCode !== "busy") return result;
    const { agentId, provider, profileId } = request;
    await agentManager.queueProfileSwitch(agentId, { provider, profileId }, async () => {
      try {
        await fenceProfileSwitch(agentId, false);
        return await attempt();
      } catch (error) {
        return toolSwitchRefusal(agentId, error, false);
      }
    });
    return { agentId, outcome: "queued" };
  };

  /** Scheduled runs launch without a preset unless their stored target names one. */
  const scheduleProfileId = (schedule: { target: object }): string | null => {
    const config =
      "config" in schedule.target ? (schedule.target.config as { profileId?: unknown }) : null;
    return typeof config?.profileId === "string" ? config.profileId : null;
  };

  const parseToolInput = async (tool: PaseoToolDefinition, input: unknown): Promise<unknown> => {
    const inputSchema = tool.inputSchema;
    if (!inputSchema) {
      return input;
    }
    const schema =
      typeof inputSchema === "object" &&
      inputSchema !== null &&
      typeof (inputSchema as { safeParseAsync?: unknown }).safeParseAsync === "function"
        ? (inputSchema as z.ZodType)
        : z.object(inputSchema as z.ZodRawShape).passthrough();
    const result = await schema.safeParseAsync(input);
    if (!result.success) {
      throw new PaseoToolInputError(result.error.message, result.error.issues);
    }
    return result.data;
  };

  function agentMessages(): AgentMessageDelivery {
    if (!options.agentMessages) throw new Error("Agent message delivery is not configured");
    return options.agentMessages();
  }
  function finishSubscriptions(): FinishSubscriptions {
    if (!options.finishSubscriptions) throw new Error("Finish subscriptions are not configured");
    return options.finishSubscriptions();
  }
  async function prepareRemoteNotification(
    name: string,
    destination: string | undefined,
    input: Record<string, unknown>,
  ): Promise<FinishRegistration | undefined> {
    if (
      name !== "send_agent_prompt" ||
      destination === options.serverId ||
      !callerAgentId ||
      input.notifyOnFinish === false
    )
      return undefined;
    return finishSubscriptions().register(
      { childAgentId: input.agentId as string, callerAgentId, serverId: destination },
      true,
    );
  }
  async function registerRemoteCreation(
    name: string,
    destination: string | undefined,
    input: Record<string, unknown>,
    response: PaseoToolResult,
  ): Promise<void> {
    if (
      name !== "create_agent" ||
      destination === options.serverId ||
      !callerAgentId ||
      input.notifyOnFinish === false ||
      response.isError
    )
      return;
    const childAgentId = (response.structuredContent as { agentId: string }).agentId;
    await finishSubscriptions().register({
      childAgentId,
      callerAgentId,
      serverId: destination,
      requireParentOwnership: true,
    });
  }
  const localHostOperations = new Map<string, HostOperation>();
  const tools = new Map<string, PaseoToolDefinition>();
  const builtinNames = new Set<string>();
  const hostTools = new Map([
    ["create_agent", "createAgent"],
    ["create_workspace", "createWorkspace"],
    ["list_workspaces", "listWorkspaces"],
    ["send_agent_prompt", "sendPrompt"],
    ["get_agent_status", "getStatus"],
    ["get_agent_activity", "getActivity"],
    ["list_agents", "listAgents"],
  ] as const satisfies ReadonlyArray<readonly [string, keyof HostOperations]>);
  const hostResolver = createHostResolver({
    serverId: options.serverId ?? "self",
    callerAgentId,
    lockedCwd: callerContext?.lockedCwd,
    governance: () =>
      governanceToForward(callerAgentId, {
        getAgent: (id) => agentManager.getAgent(id),
        getStored: (id) => agentStorage.get(id),
        serverId: options.serverId,
      }),
    hosts: () => {
      if (!options.hosts) throw new Error("Connected hosts are not configured");
      return options.hosts();
    },
    local: {
      createAgent: (args, context) => localHostOperations.get("create_agent")!(args, context),
      createWorkspace: (args, context) =>
        localHostOperations.get("create_workspace")!(args, context),
      listWorkspaces: (args, context) => localHostOperations.get("list_workspaces")!(args, context),
      sendPrompt: (args, context) => localHostOperations.get("send_agent_prompt")!(args, context),
      getStatus: (args, context) => localHostOperations.get("get_agent_status")!(args, context),
      getActivity: (args, context) => localHostOperations.get("get_agent_activity")!(args, context),
      listAgents: (args, context) => localHostOperations.get("list_agents")!(args, context),
    },
  });
  const registerTool = (
    name: string,
    config: PaseoToolConfig,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool handlers are schema-validated at registration boundaries.
    handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
  ) => {
    builtinNames.add(name);
    if (!isPaseoToolEnabled(options.paseoToolPolicy, name)) {
      return;
    }
    const operation = hostTools.get(name as Parameters<typeof hostTools.get>[0]);
    if (operation) {
      localHostOperations.set(name, handler);
      const original = config.inputSchema;
      const selector = {
        serverId: z.string().min(1).optional().describe("Remote ID from list_hosts."),
      };
      config = {
        ...config,
        inputSchema:
          original instanceof z.ZodObject
            ? original.extend(selector)
            : { ...(original as z.ZodRawShape), ...selector },
      };
      handler = async ({ serverId, ...input }, context) => {
        const destination = serverId ?? options.serverId;
        await fenceRemoteCreate(name, destination, input);
        const remoteNotification = await prepareRemoteNotification(name, destination, input);
        try {
          const response = await hostResolver.use(serverId, (host) =>
            host[operation](input, context),
          );
          if (response.isError) await remoteNotification?.reject();
          else remoteNotification?.accept();
          await registerRemoteCreation(name, destination, input, response);
          guardCeiling(undefined, () =>
            reportRemoteOperation(
              ceilingReport,
              name,
              destination,
              options.serverId,
              input,
              response.isError,
            ),
          );
          return {
            ...response,
            structuredContent: {
              ...(response.structuredContent as object),
              ...(destination ? { serverId: destination } : {}),
            },
          };
        } catch (error) {
          // A lost response does not establish whether the remote daemon admitted the prompt.
          // Reconcile the child rather than silently dropping notification intent.
          if (error instanceof PaseoToolInputError || error instanceof HostOperationRejectedError)
            await remoteNotification?.reject();
          else remoteNotification?.accept();
          if (!options.serverId) throw error;
          const failure = {
            serverId: destination,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof Error && "code" in error ? { code: error.code } : {}),
            ...(error instanceof Error && "outcome" in error ? { outcome: error.outcome } : {}),
          };
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(failure) }],
            structuredContent: failure,
          };
        }
      };
    }
    tools.set(name, {
      name,
      title: config.title,
      description: config.description ?? name,
      inputSchema: config.inputSchema,
      outputSchema: config.outputSchema,
      readOnlyHint: config.readOnlyHint,
      handler: handler as PaseoToolDefinition["handler"],
    });
  };
  const toCatalog = (): PaseoToolCatalog => ({
    tools,
    getTool(name: string): PaseoToolDefinition | undefined {
      return tools.get(name);
    },
    async executeTool(
      name: string,
      input: unknown,
      context: PaseoToolExecutionContext = {},
    ): Promise<PaseoToolResult> {
      if (callerAgentId && (await agentManager.getToolAccess(callerAgentId)) === "none") {
        throw new PaseoToolInputError("Daemon tools are unavailable for this agent.");
      }
      await assertImportHoldAllows(name, input);
      const tool = tools.get(name);
      if (!tool) {
        throw new PaseoToolInputError(`Vorteo tool not found: ${name}`);
      }
      return tool.handler(await parseToolInput(tool, input), context);
    },
    async checkCreateAgent(input: unknown): Promise<void> {
      // The same gates executeTool applies, then the tool's own preparation, then the create
      // command's admission. Nothing is registered or started.
      try {
        if (callerAgentId && (await agentManager.getToolAccess(callerAgentId)) === "none") {
          throw new PaseoToolInputError("Daemon tools are unavailable for this agent.");
        }
        await assertImportHoldAllows("create_agent", input);
        const tool = tools.get("create_agent");
        if (!tool) throw new PaseoToolInputError("Vorteo tool not found: create_agent");
        const { launch } = await createAgentLaunchInput(await parseToolInput(tool, input));
        await checkAgentLaunch(createAgentDependencies(), launch);
      } catch (error) {
        // A check is not a launch: it is reported to the owner, not written as a refusal.
        noteLaunchFailureStage(error, launchFailureStageOf(error) ?? "request");
        throw error;
      }
    },
  });

  const buildCronScheduleCadence = (input: {
    cron: string | undefined;
    timezone?: string;
  }): ScheduleCadence => {
    const expression = input.cron?.trim() ?? "";
    if (!expression) {
      throw new PaseoToolInputError("cron is required");
    }
    const timezone = normalizeScheduleTimeZoneArg(input.timezone);
    return {
      type: "cron",
      expression,
      ...(timezone !== undefined ? { timezone } : {}),
    };
  };

  const buildScheduleExpiry = (expiresIn: string | undefined): string | undefined => {
    return expiresIn === undefined
      ? undefined
      : new Date(Date.now() + parseDurationString(expiresIn)).toISOString();
  };

  const assertAgentCanSetFeatures = (features: Record<string, unknown> | undefined): void => {
    for (const featureId of OWNER_ONLY_FEATURE_IDS) {
      if (features?.[featureId]) {
        throw new Error(
          `Agents cannot turn on ${featureId}. Only the owner can, from the thread's controls.`,
        );
      }
    }
  };

  const threadRunsCommandsFreely = (agentId: string): boolean => {
    const thread = agentManager.getAgent(agentId);
    const providers = daemonConfigStore?.get().providers ?? null;
    return thread ? runsCommandsFreely(thread, providers) : false;
  };
  const resolveCallerAgent = () => {
    if (!callerAgentId) {
      return null;
    }
    const parentAgent = agentManager.getAgent(callerAgentId);
    if (!parentAgent) {
      throw new PaseoToolInputError(`Parent agent ${callerAgentId} not found`);
    }
    return parentAgent;
  };

  const resolveInheritedProviderConfig = (
    selectedProvider: string,
  ): Pick<AgentSessionConfig, "providerOptions"> | undefined => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent?.provider !== selectedProvider || !callerAgent.config?.providerOptions) {
      return undefined;
    }
    return { providerOptions: callerAgent.config.providerOptions };
  };

  const resolveScopedCwd = (requestedCwd?: string, opts?: { required?: boolean }): string => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return resolveChildAgentCwd({
        parentCwd: callerAgent.cwd,
        requestedCwd,
        lockedCwd: callerContext?.lockedCwd,
        allowCustomCwd: callerContext?.allowCustomCwd ?? true,
      });
    }

    const trimmedCwd = requestedCwd?.trim();
    if (!trimmedCwd) {
      if (opts?.required) {
        throw new PaseoToolInputError("cwd is required");
      }
      throw new PaseoToolInputError("cwd is required outside an agent-scoped session");
    }

    return expandUserPath(trimmedCwd);
  };

  async function resolveTerminalWorkspaceId(resolvedCwd: string): Promise<string> {
    // An agent-spawned terminal belongs to the caller agent's workspace. Only if
    // the caller has no workspace do we mint one for the cwd.
    const callerAgent = callerAgentId ? agentManager.getAgent(callerAgentId) : null;
    if (callerAgent?.workspaceId) {
      return callerAgent.workspaceId;
    }

    if (!options.ensureWorkspaceForCreate) {
      if (callerAgentId) {
        throw new Error(
          `Caller agent ${callerAgentId} has no workspace and workspace minting is not configured`,
        );
      }
      throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
    }

    return options.ensureWorkspaceForCreate(resolvedCwd);
  }

  function resolveWorkspaceIdForRename(requestedWorkspaceId?: string): string {
    const explicitWorkspaceId = requestedWorkspaceId?.trim();
    if (explicitWorkspaceId) {
      return explicitWorkspaceId;
    }

    if (callerAgentId) {
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      return callerAgent.workspaceId;
    }
    throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
  }

  const buildCallerAgentScheduleConfigExtras = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    resolvedProvider: string,
  ): Record<string, unknown> => {
    return {
      ...(callerAgent.config.thinkingOptionId
        ? { thinkingOptionId: callerAgent.config.thinkingOptionId }
        : {}),
      ...(callerAgent.provider === resolvedProvider && callerAgent.config.providerOptions
        ? { providerOptions: callerAgent.config.providerOptions }
        : {}),
      ...(callerAgent.config.featureValues
        ? { featureValues: withoutOwnerOnlyFeatures(callerAgent.config.featureValues) }
        : {}),
      ...(callerAgent.config.systemPrompt ? { systemPrompt: callerAgent.config.systemPrompt } : {}),
      ...(callerAgent.config.mcpServers ? { mcpServers: callerAgent.config.mcpServers } : {}),
    };
  };

  const buildCallerAgentScheduleConfig = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    params?: { provider?: string; cwd?: string },
  ) => {
    const hasProviderOverride = params?.provider !== undefined;
    const resolvedProviderModel = hasProviderOverride
      ? resolveScheduleProviderAndModel({
          provider: params?.provider,
          defaultProvider: callerAgent.provider,
        })
      : null;
    const resolvedProvider = resolvedProviderModel?.provider ?? callerAgent.provider;
    let resolvedModel: string | undefined;
    if (resolvedProviderModel?.model) {
      resolvedModel = resolvedProviderModel.model;
    } else if (!hasProviderOverride && callerAgent.config.model) {
      resolvedModel = callerAgent.config.model;
    }
    return {
      provider: resolvedProvider,
      cwd: params?.cwd?.trim() ? expandUserPath(params.cwd) : callerAgent.cwd,
      ...(callerAgent.currentModeId && callerAgent.provider === resolvedProvider
        ? {
            modeId: callerAgent.currentModeId,
          }
        : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...buildCallerAgentScheduleConfigExtras(callerAgent, resolvedProvider),
    };
  };

  const resolveNewAgentScheduleTarget = (params?: {
    provider?: string;
    cwd?: string;
    isolation?: "local" | "worktree";
  }) => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return {
        type: "new-agent" as const,
        config: {
          ...buildCallerAgentScheduleConfig(callerAgent, params),
          ...(params?.isolation ? { isolation: params.isolation } : {}),
        },
      };
    }

    if (!params?.provider?.trim()) {
      throw new PaseoToolInputError("provider is required when target is new-agent");
    }

    const resolvedProviderModel = resolveScheduleProviderAndModel({
      provider: params?.provider,
      defaultProvider: params.provider,
    });
    return {
      type: "new-agent" as const,
      config: {
        provider: resolvedProviderModel.provider,
        cwd: params?.cwd?.trim() ? expandUserPath(params.cwd) : process.cwd(),
        ...(resolvedProviderModel.model ? { model: resolvedProviderModel.model } : {}),
        ...(params?.isolation ? { isolation: params.isolation } : {}),
      },
    };
  };

  async function requireScheduleTarget(id: string, type: "agent" | "new-agent") {
    if (!scheduleService) {
      throw new Error("Schedule service is not configured");
    }
    let schedule: Awaited<ReturnType<ScheduleService["inspect"]>>;
    try {
      schedule = await scheduleService.inspect(id);
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
    if (schedule.target.type !== type) {
      throw new PaseoToolInputError(
        type === "agent" ? `Heartbeat not found: ${id}` : `Schedule not found: ${id}`,
      );
    }
    return schedule;
  }

  async function runScheduleAction<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ScheduleStateConflictError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
  }

  async function requireCallerHeartbeat(id: string) {
    if (!callerAgentId) {
      throw new PaseoToolInputError("Heartbeat operations require an agent-scoped session");
    }
    const schedule = await requireScheduleTarget(id, "agent");
    if (schedule.target.type !== "agent" || schedule.target.agentId !== callerAgentId) {
      throw new PaseoToolInputError(`Heartbeat ${id} does not belong to caller ${callerAgentId}`);
    }
    return schedule;
  }
  const ProviderModelInputSchema = AgentProviderEnum.trim()
    .refine((value) => value.includes("/"), {
      message: "provider must be provider/model, for example codex/gpt-5.4",
    })
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: "provider must be provider/model, for example codex/gpt-5.4" },
    );
  const ProviderOrProviderModelInputSchema = AgentProviderEnum.trim()
    .min(1, "provider is required")
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      {
        message: "provider must be provider or provider/model, for example codex/gpt-5.4",
      },
    );
  const CreateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Mode for the first run."),
      thinkingOptionId: z.string().optional(),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider flags (e.g. fast_mode). Chrome requires the owner."),
    })
    .strict();
  const UpdateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional(),
      model: z.string().nullable().optional().describe("Model ID. Pass null to clear."),
      thinkingOptionId: z
        .string()
        .nullable()
        .optional()
        .describe("Thinking option ID. Pass null to clear."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider flags (e.g. fast_mode). Chrome requires the owner."),
    })
    .strict();
  const InspectProviderSettingsInputSchema = z
    .object({
      modeId: z.string().optional(),
      model: z.string().optional(),
      thinkingOptionId: z.string().optional(),
      features: z.record(z.string(), z.unknown()).optional(),
    })
    .strict();
  const AgentRelationshipInputSchema = z.discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("subagent") })
      .strict()
      .describe("Create a child agent under this agent's subagent track."),
    z
      .object({ kind: z.literal("detached") })
      .strict()
      .describe("Create a root agent that does not appear in this agent's subagent track."),
  ]);

  const AgentCreateWorktreeTargetInputSchema = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("branch-off"),
        worktreeSlug: z
          .string()
          .min(1)
          .optional()
          .describe("Optional worktree slug/path label. Omit to let Vorteo generate one."),
        branchName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional git branch name. Defaults to the worktree slug."),
        baseBranch: z
          .string()
          .min(1)
          .optional()
          .describe("Optional base branch. Defaults to the repository default branch."),
      })
      .strict()
      .describe("Create a new branch in a new Vorteo worktree."),
    z
      .object({
        kind: z.literal("checkout-branch"),
        branch: z.string().min(1).describe("Existing branch to check out."),
      })
      .strict()
      .describe("Check out an existing branch in a new Vorteo worktree."),
    z
      .object({
        kind: z.literal("checkout-pr"),
        githubPrNumber: z.number().int().positive().describe("GitHub pull request number."),
      })
      .strict()
      .describe("Check out a GitHub pull request in a new Vorteo worktree."),
  ]);
  const AgentWorkspaceInputSchema = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("current"),
        cwd: z.string().optional().describe("Optional runtime cwd. Defaults to the caller's cwd."),
      })
      .strict()
      .describe("Use the caller's current workspace."),
    z
      .object({
        kind: z.literal("existing"),
        workspaceId: z.string().min(1).describe("Existing workspace id to attach the agent to."),
        cwd: z
          .string()
          .optional()
          .describe("Optional runtime cwd. Defaults to the existing workspace cwd."),
      })
      .strict()
      .describe("Attach the agent to an existing workspace."),
    z
      .object({
        kind: z.literal("create"),
        source: z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("directory"),
              path: z
                .string()
                .optional()
                .describe("Optional directory path. Defaults to the caller's cwd."),
            })
            .strict(),
          z
            .object({
              kind: z.literal("worktree"),
              cwd: z
                .string()
                .optional()
                .describe("Optional source repository. Defaults to the caller's cwd."),
              target: AgentCreateWorktreeTargetInputSchema,
            })
            .strict(),
        ]),
      })
      .strict()
      .describe("Create a new workspace for the agent."),
  ]);
  const commonCreateAgentFields = {
    profileId: z
      .string()
      .optional()
      .describe("Saved profile ID, or a frozen worker preset. Preferred; omit provider."),
    title: z
      .string()
      .trim()
      .min(1, "Title is required")
      .max(60, "Title must be 60 characters or fewer")
      .describe("Short task title."),
    provider: ProviderModelInputSchema.describe(
      "Required provider/model pair, for example codex/gpt-5.4.",
    ),
    labels: z.record(z.string(), z.string()).optional(),
    // No description and no schema limit: the tool catalog's size limit leaves no room. The
    // filing table (thread-folder-filing.ts) checks the value.
    folderId: z.string().optional(),
    settings: CreateAgentSettingsInputSchema.optional(),
    initialPrompt: z.string().trim().min(1, "initialPrompt is required"),
  };
  const legacyCreateAgentPlacementFields = {
    relationship: AgentRelationshipInputSchema.describe(
      "Whether the created agent is a subagent under you or a detached root agent.",
    ),
    workspace: AgentWorkspaceInputSchema.describe(
      "Workspace ownership/location for the created agent.",
    ),
  };
  const canonicalCreateAgentFields = {
    ...commonCreateAgentFields,
    workspaceId: z
      .string()
      .min(1)
      .optional()
      .describe("Defaults to your workspace, or a new one for top-level calls."),
  };
  const agentToAgentInputSchema = {
    ...canonicalCreateAgentFields,
    provider: ProviderOrProviderModelInputSchema.optional().describe(
      "Omit to follow the profile, or your default profile when you name neither. provider/model only for a manual choice.",
    ),
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(true)
      .describe("Notify on finish, error or permission request."),
  };
  const canonicalTopLevelInputSchema = {
    ...canonicalCreateAgentFields,
    provider: ProviderOrProviderModelInputSchema.optional().describe(
      "provider/model pair, for example codex/gpt-5.4. Optional with profileId, which then decides; a bare provider may repeat the profile's.",
    ),
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Agent-scoped only: get notified when the created agent finishes, errors, or needs permission.",
      ),
  };
  const legacyAgentToAgentInputSchema = {
    ...commonCreateAgentFields,
    ...legacyCreateAgentPlacementFields,
    provider: agentToAgentInputSchema.provider,
    notifyOnFinish: agentToAgentInputSchema.notifyOnFinish,
  };
  const legacyTopLevelCreateAgentInputSchema = {
    ...commonCreateAgentFields,
    provider: canonicalTopLevelInputSchema.provider,
    relationship: legacyCreateAgentPlacementFields.relationship.optional(),
    workspace: legacyCreateAgentPlacementFields.workspace.optional(),
    notifyOnFinish: canonicalTopLevelInputSchema.notifyOnFinish,
    cwd: z
      .string()
      .optional()
      .describe("Legacy top-level working directory. Prefer workspace.source.path."),
    mode: z.string().optional().describe("Legacy session mode ID. Prefer settings.modeId."),
    thinking: z
      .string()
      .optional()
      .describe("Legacy thinking option ID. Prefer settings.thinkingOptionId."),
    features: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Legacy feature values. Prefer settings.features."),
    background: z.boolean().optional(),
    worktreeName: z
      .string()
      .min(1)
      .optional()
      .describe("Legacy worktree slug. Prefer workspace.source.target.worktreeSlug."),
    branchName: z
      .string()
      .min(1)
      .optional()
      .describe("Legacy branch name. Prefer workspace.source.target.branchName."),
    baseBranch: z
      .string()
      .min(1)
      .optional()
      .describe("Legacy base branch. Prefer workspace.source.target.baseBranch."),
    refName: z
      .string()
      .min(1)
      .optional()
      .describe("Legacy branch/ref to check out. Prefer workspace.source.target.branch."),
    githubPrNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Legacy GitHub PR number. Prefer workspace.source.target.githubPrNumber."),
  };
  // An agent's bare provider repeats its profile's own (the owner's order picks the account); with
  // no profile it still needs a model (rows D4, 50b).
  function requireModelWithoutProfile(
    value: { profileId?: string; provider?: string },
    ctx: z.RefinementCtx,
  ): void {
    if (value.provider && !value.provider.includes("/") && !value.profileId)
      ctx.addIssue({
        code: "custom",
        path: ["provider"],
        message:
          "provider must be provider/model, for example codex/gpt-5.4, unless you pass profileId",
      });
  }
  // A top-level call names a saved profile, or a provider/model pair; a bare provider is accepted
  // only beside a profile, as for an agent.
  function requireProviderWithoutProfile(
    value: { profileId?: string; provider?: string },
    ctx: z.RefinementCtx,
  ): void {
    if (!value.provider && !value.profileId)
      ctx.addIssue({
        code: "custom",
        path: ["provider"],
        message:
          "provider is required as provider/model, for example codex/gpt-5.4, unless you pass profileId",
      });
    requireModelWithoutProfile(value, ctx);
  }
  const createAgentInputSchema =
    scope === "agent"
      ? z.object(agentToAgentInputSchema).passthrough().superRefine(requireModelWithoutProfile)
      : z
          .object(canonicalTopLevelInputSchema)
          .passthrough()
          .superRefine(requireProviderWithoutProfile);
  const agentToAgentCreateAgentArgsSchema = z
    .object(agentToAgentInputSchema)
    .strict()
    .superRefine(requireModelWithoutProfile);
  const legacyAgentToAgentCreateAgentArgsSchema = z
    .object(legacyAgentToAgentInputSchema)
    .strict()
    .superRefine(requireModelWithoutProfile);
  const canonicalTopLevelCreateAgentArgsSchema = z
    .object(canonicalTopLevelInputSchema)
    .strict()
    .superRefine(requireProviderWithoutProfile);
  const legacyTopLevelCreateAgentArgsSchema = z
    .object(legacyTopLevelCreateAgentInputSchema)
    .strict()
    .superRefine(requireProviderWithoutProfile);
  const commonSendAgentPromptInputSchema = {
    activeTurnBehavior: ActiveTurnBehaviorSchema.optional().describe(
      "Steer joins the turn and may queue for agents. Interrupt replaces it. Agents default to steer, others to interrupt.",
    ),
    agentId: z.string(),
    prompt: z.string(),
    sessionMode: z.string().optional().describe("Mode for this prompt."),
  };
  const agentToAgentSendAgentPromptInputSchema = {
    ...commonSendAgentPromptInputSchema,
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(true)
      .describe("Notify on finish, error or permission request."),
  };
  const topLevelSendAgentPromptInputSchema = {
    ...commonSendAgentPromptInputSchema,
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Agent-scoped only: get notified when the prompted agent finishes, errors, or needs permission.",
      ),
  };
  const sendAgentPromptInputSchema =
    scope === "agent" ? agentToAgentSendAgentPromptInputSchema : topLevelSendAgentPromptInputSchema;
  const inspectProviderInputSchema = {
    provider: ProviderOrProviderModelInputSchema.describe(
      "Account ID, optionally followed by /model.",
    ),
    cwd: z.string().optional().describe("Directory for feature discovery."),
    settings: InspectProviderSettingsInputSchema.optional().describe(
      "Draft settings for feature discovery.",
    ),
  };
  type AgentToAgentCreateAgentArgs = z.infer<typeof agentToAgentCreateAgentArgsSchema>;
  type LegacyAgentToAgentCreateAgentArgs = z.infer<typeof legacyAgentToAgentCreateAgentArgsSchema>;
  type TopLevelCreateAgentArgs = z.infer<typeof canonicalTopLevelCreateAgentArgsSchema>;
  type LegacyTopLevelCreateAgentArgs = z.infer<typeof legacyTopLevelCreateAgentArgsSchema>;

  if (options.voiceOnly || options.enableVoiceTools || callerContext?.enableVoiceTools) {
    registerTool(
      "speak",
      {
        title: "Speak",
        description:
          "Speak text to the user via daemon-managed voice output. Blocks until playback completes.",
        inputSchema: {
          text: z
            .string()
            .trim()
            .min(1, "text is required")
            .max(4000, "text must be 4000 characters or fewer"),
        },
        outputSchema: {
          ok: z.boolean(),
        },
      },
      async (args, context) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError("speak is only available to agent-scoped tool sessions");
        }
        const handler = resolveSpeakHandler?.(callerAgentId) ?? null;
        if (!handler) {
          throw new PaseoToolInputError(
            `No speak handler registered for your session '${callerAgentId}'`,
          );
        }
        await handler({
          text: args.text,
          callerAgentId,
          signal: context?.signal,
        });
        return {
          content: [],
          structuredContent: ensureValidJson({ ok: true }),
        };
      },
    );
  }

  if (options.voiceOnly) {
    return toCatalog();
  }

  if (scope === "agent") {
    if (factoryLean) {
      registerTool(
        "factory_lean_call",
        {
          title: "Call Lean Factory",
          description:
            "Read lean Factory status or activity, or decide an event assigned to this Lead session.",
          inputSchema: {
            method: z.string().refine(isLeanFactoryMethod),
            input: z.record(z.string(), z.unknown()),
          },
        },
        async ({ method, input }) => {
          if (!callerAgentId)
            throw new PaseoToolInputError("Factory calls require an agent session.");
          const output = await factoryLean.invokeAgent(callerAgentId, method, input);
          return {
            content: [],
            structuredContent: ensureValidJson(output as Record<string, unknown>),
          };
        },
      );
    }
    for (const tool of [
      ...createJournalTools(agentManager, callerAgentId),
      ...createThreadHistoryTools(agentManager, callerAgentId),
      ...createChecklistTools(agentManager, callerAgentId),
      ...createQuestionTools(agentManager, callerAgentId),
      ...createGraphRunTools({
        runs: options.graphRuns,
        agents: agentManager,
        callerAgentId,
        runsCommandsFreely: (agentId) => threadRunsCommandsFreely(agentId),
      }),
      ...(agentManager.previews ? createPreviewTools(agentManager.previews, callerAgentId) : []),
    ]) {
      registerTool(tool.name, tool, tool.handler);
    }
    for (const tool of createThreadGoalTools(agentManager, callerAgentId)) {
      registerTool(tool.name, tool, tool.handler);
    }
    const pauseGoal = createPauseGoalTool(agentManager, callerAgentId);
    registerTool(pauseGoal.name, pauseGoal, pauseGoal.handler);
  }

  if (options.browserToolsEnabled && options.browserToolsBroker) {
    registerBrowserTools({
      registerTool,
      broker: options.browserToolsBroker,
      callerAgentId,
      resolveCallerAgent,
    });
  }

  interface WorkspaceOwnership {
    ownerProjectId: string | undefined;
    inheritedMembership: PersistedWorkspaceRecord["projectMembership"] | undefined;
  }

  // An explicit projectId wins. Otherwise a worktree inherits the caller's project, which
  // provisioning corrects to the repository's own project, and a local workspace inherits it
  // only when its folder belongs to the caller's project. See workspace-ownership.ts.
  async function resolveWorkspaceOwnership(input: {
    projectId: string | undefined;
    isolation: "local" | "worktree";
    cwd: string | null;
  }): Promise<WorkspaceOwnership> {
    const { projectId } = input;
    if (projectId || !callerAgentId)
      return { ownerProjectId: projectId, inheritedMembership: undefined };
    const caller = resolveCallerAgent();
    const parentWorkspace = caller?.workspaceId
      ? await options.workspaceRegistry?.get(caller.workspaceId)
      : null;
    if (!parentWorkspace || parentWorkspace.archivedAt) {
      throw new Error(
        "An active caller workspace is required to inherit project ownership. Supply projectId explicitly.",
      );
    }
    const inherited: WorkspaceOwnership = {
      ownerProjectId: parentWorkspace.projectId,
      inheritedMembership: parentWorkspace.projectMembership,
    };
    if (input.isolation !== "local" || !input.cwd) return inherited;
    const callerProject = await options.projectRegistry?.get(parentWorkspace.projectId);
    // COMPAT(createWorkspaceUnknownCallerProject): added 2026-11-14, remove after 2027-05-14.
    // Hosts without a project registry, or with a dangling caller project, keep inheriting.
    if (!callerProject || !options.projectRegistry || !options.workspaceRegistry) return inherited;

    const [projects, workspaces, checkoutRepoRoot] = await Promise.all([
      options.projectRegistry.list(),
      options.workspaceRegistry.list(),
      readCheckoutRepoRoot(input.cwd),
    ]);
    const owner = resolveLocalWorkspaceOwner({
      cwd: input.cwd,
      callerProject,
      projects,
      workspaces,
      checkoutRepoRoot,
    });
    if (owner.kind === "caller") return inherited;
    if (owner.kind === "existing") {
      return { ownerProjectId: owner.project.projectId, inheritedMembership: undefined };
    }
    const registered = await registerNewProject(input.cwd);
    return { ownerProjectId: registered.projectId, inheritedMembership: undefined };
  }

  async function registerNewProject(cwd: string): Promise<PersistedProjectRecord> {
    if (!options.registerProjectForDirectory) {
      throw new Error(
        `${cwd} is outside every registered project, and project registration is not configured. Pass projectId to file it under an existing project.`,
      );
    }
    // Registering an archived project's root would create a new active project there and
    // return what the owner archived to the sidebar. Session settings sync refuses the same.
    const archived = findArchivedProjectAt((await options.projectRegistry?.list()) ?? [], cwd);
    if (archived) {
      throw new PaseoToolInputError(
        `${cwd} belongs to a project the owner archived (${archived.projectId}). Pass projectId to file it under an existing project, or ask the owner to restore the archived one.`,
      );
    }
    try {
      return await options.registerProjectForDirectory(cwd);
    } catch (error) {
      // The Projects folder rule and the daemon's own state refuse some folders; say the way out.
      if (error instanceof ProjectsFolderError) {
        throw new ProjectsFolderError(
          error.code,
          `${error.message} Pass projectId to file it under an existing project.`,
        );
      }
      throw error;
    }
  }

  /** Main repository root of a git checkout, so a manual worktree stays with its repository. */
  async function readCheckoutRepoRoot(cwd: string): Promise<string | null> {
    if (!options.workspaceGitService) return null;
    try {
      const snapshot = await options.workspaceGitService.getSnapshot(cwd);
      if (!snapshot?.git.isGit) return null;
      return snapshot.git.mainRepoRoot ?? snapshot.git.repoRoot ?? null;
    } catch (error) {
      childLogger.debug({ err: error, cwd }, "Could not read checkout for workspace ownership");
      return null;
    }
  }

  registerTool(
    "list_hosts",
    {
      title: "List hosts",
      description:
        "Discover this host and registered destination hosts for fleet tools, and the owner's local time zone for owner-facing times.",
      inputSchema: {},
    },
    async () => {
      const directory = await hostResolver.directory();
      const timeZone = effectiveTimeZone(daemonConfigStore?.get().timeZone);
      return {
        content: [],
        structuredContent: ensureValidJson({
          ...directory,
          // Null when no owner client has reported a zone and none was chosen.
          ownerTimeZone: timeZone,
        }),
      };
    },
  );

  maybeRegisterExecutionNodeTools(registerTool, options, agentManager, callerAgentId);
  maybeRegisterComputerUseTools(registerTool, options, agentManager, callerAgentId);

  registerTool(
    "create_workspace",
    {
      title: "Create workspace",
      description:
        "Open an existing directory or provision a worktree. Use projectId to override inferred ownership. Archived roots require an explicit projectId.",
      inputSchema: {
        isolation: z.enum(["local", "worktree"]),
        path: z
          .string()
          .optional()
          .describe("Existing directory or source checkout. Defaults to current workspace."),
        projectId: z.string().optional().describe("Override project ownership."),
        newProject: z
          .boolean()
          .optional()
          .describe("Register a local folder as its own project. Excludes projectId and serverId."),
        title: z.string().trim().min(1).optional(),
        background: z
          .boolean()
          .optional()
          .describe("Hide from lists and sidebar. Inherits current workspace."),
        mode: z
          .enum(["branch-off", "checkout-branch", "checkout-pr"])
          .optional()
          .describe("Defaults to branch-off."),
        worktreeSlug: z.string().trim().min(1).optional(),
        branchName: z.string().trim().min(1).optional().describe("branch-off: new branch."),
        baseBranch: z.string().trim().min(1).optional().describe("branch-off: base ref."),
        branch: z.string().trim().min(1).optional().describe("checkout-branch: existing branch."),
        prNumber: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("checkout-pr: PR or change request number."),
        forge: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("checkout-pr: defaults to the source forge."),
      },
      outputSchema: WorkspaceAutomationSummarySchema.shape,
    },
    async ({
      isolation,
      path,
      projectId,
      newProject,
      title,
      background,
      mode,
      worktreeSlug,
      branchName,
      baseBranch,
      branch,
      prNumber,
      forge,
    }) => {
      if (newProject && projectId) {
        throw new PaseoToolInputError("newProject cannot be combined with projectId");
      }
      if (newProject && isolation !== "local") {
        throw new PaseoToolInputError("newProject requires isolation local");
      }
      let workspace: PersistedWorkspaceRecord;
      if (isolation === "local") {
        const cwd = resolveScopedCwd(path, { required: true });
        if (!(await isExistingDirectory(cwd))) {
          throw new PaseoToolInputError(`Directory not found: ${cwd}`);
        }
        const { ownerProjectId, inheritedMembership } = newProject
          ? {
              ownerProjectId: (await registerNewProject(cwd)).projectId,
              inheritedMembership: undefined,
            }
          : await resolveWorkspaceOwnership({ projectId, isolation, cwd });
        assertOptionsAbsent(
          [
            ["mode", mode],
            ["worktreeSlug", worktreeSlug],
            ["branchName", branchName],
            ["baseBranch", baseBranch],
            ["branch", branch],
            ["prNumber", prNumber],
            ["forge", forge],
          ],
          "Worktree options require isolation worktree",
        );
        if (!options.createDirectoryWorkspace) {
          throw new Error("Workspace provisioning is not configured");
        }
        workspace = await options.createDirectoryWorkspace(cwd, title, ownerProjectId, {
          projectMembership: inheritedMembership,
          background,
          callerWorkspaceId: resolveCallerAgent()?.workspaceId,
        });
      } else {
        const { ownerProjectId, inheritedMembership } = await resolveWorkspaceOwnership({
          projectId,
          isolation,
          cwd: null,
        });
        let cwd =
          path !== undefined || !projectId ? resolveScopedCwd(path, { required: true }) : null;
        if (!cwd) {
          if (!options.projectRegistry) {
            throw new Error("Project registry is not configured");
          }
          cwd = await resolveWorktreeSourceCwd({ projectId }, options.projectRegistry);
        }
        const worktreeTarget = resolveWorkspaceWorktreeTarget({
          mode,
          worktreeSlug,
          branchName,
          baseBranch,
          branch,
          prNumber,
          forge,
        });
        const result = await createPaseoWorktreeCommand(
          {
            paseoHome: options.paseoHome,
            worktreesRoot: options.worktreesRoot,
            createPaseoWorktreeWorkflow: options.createPaseoWorktree,
          },
          {
            cwd,
            ...(ownerProjectId ? { projectId: ownerProjectId } : {}),
            projectMembership: inheritedMembership,
            ...(worktreeSlug ? { worktreeSlug } : {}),
            ...worktreeTarget,
            ...(title ? { title } : {}),
            background,
            callerWorkspaceId: resolveCallerAgent()?.workspaceId,
          },
        );
        if (!result.ok) {
          throw result.cause;
        }
        workspace = result.createdWorktree.workspace;
      }

      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceAutomationSummary(workspace)),
      };
    },
  );

  registerTool(
    "list_workspaces",
    {
      title: "List workspaces",
      description: "List active workspaces.",
      inputSchema: { includeBackground: z.boolean().optional().default(false) },
      outputSchema: { workspaces: z.array(WorkspaceAutomationSummarySchema) },
    },
    async ({ includeBackground = false }) => {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is not configured");
      }
      const workspaces = (await options.workspaceRegistry.list())
        .filter(
          (workspace) => !workspace.archivedAt && (includeBackground || !workspace.background),
        )
        .map(toWorkspaceAutomationSummary);
      return {
        content: [],
        structuredContent: ensureValidJson({ workspaces }),
      };
    },
  );

  registerTool(
    "archive_workspace",
    {
      title: "Archive workspace",
      description:
        "Archive a workspace and its threads (and stop its terminals); may remove its managed worktree. Refuses, naming the files, if that would lose work that exists nowhere else. Pass onlyIfEmpty to refuse if any thread or terminal remains.",
      inputSchema: {
        workspaceId: z.string().min(1),
        onlyIfEmpty: z.boolean().optional().describe("Refuse if any thread or terminal remains."),
        discardFiles: z
          .boolean()
          .optional()
          .describe("Delete the named files for good. Ask the user first."),
      },
      outputSchema: {
        workspaceId: z.string(),
        archivedAgentIds: z.array(z.string()),
        removedDirectory: z.boolean(),
        directoryLeftBehind: z
          .object({ path: z.string(), reason: z.string() })
          .optional()
          .describe("Set when the workspace archived but its worktree directory was kept on disk."),
      },
    },
    async ({ workspaceId, onlyIfEmpty, discardFiles }) => {
      if (!options.listActiveWorkspaces) {
        throw new Error("Active workspace lister is required to archive workspaces");
      }
      const workspace = await requireActiveWorkspaceForArchive(
        { listActiveWorkspaces: options.listActiveWorkspaces },
        workspaceId,
      );
      const readContents = () =>
        listWorkspaceContents(
          { agentManager, agentStorage, terminalManager: terminalManager ?? null },
          workspace.workspaceId,
        );
      const assertEmpty = (contents: Awaited<ReturnType<typeof readContents>>) => {
        if (contents.agentIds.length > 0 || contents.terminalIds.length > 0)
          throw new PaseoToolInputError(
            `Workspace ${workspaceId} is not empty, so nothing was archived. Threads still in it: ${contents.agentIds.join(", ") || "none"}. Terminals still in it: ${contents.terminalIds.length}.`,
          );
      };
      const contents = await readContents();
      if (onlyIfEmpty) assertEmpty(contents);
      // No tool archives a held thread, also not through its workspace.
      for (const agentId of contents.agentIds) {
        if (await importHoldOf(agentId)) {
          throw new ImportHoldError(
            `Workspace ${workspaceId} holds a thread brought in from outside Vorteo that is held; only the owner's own app can archive it until the owner lifts the hold.`,
          );
        }
      }
      const result = await agentManager.guardQuestionArchive(contents.agentIds, () =>
        archiveByScope(
          archiveWorktreeDependencies(options, {
            agentManager,
            agentStorage,
            terminalManager: terminalManager ?? null,
            logger: childLogger,
          }),
          {
            requestId: "mcp:archive_workspace",
            scope: { kind: "workspace", workspaceId: workspace.workspaceId },
            worktreeFiles: discardFiles === true ? "discard" : "require_safe",
            ...(onlyIfEmpty ? { assertEmpty: async () => assertEmpty(await readContents()) } : {}),
          },
        ),
      );
      return {
        content: [],
        structuredContent: ensureValidJson({
          workspaceId,
          archivedAgentIds: result.archivedAgentIds,
          removedDirectory: result.removedDirectory,
          ...(result.directoryLeftBehind
            ? { directoryLeftBehind: result.directoryLeftBehind }
            : {}),
        }),
      };
    },
  );

  registerTool(
    "switch_agent_profile",
    {
      title: "Switch thread account",
      description:
        "Switch one thread or workspace/project threads on sourceProvider to accountId[/model]. A thread switching itself moves when its turn ends; whenIdle does that for other busy threads. dryRun checks source eligibility only. A feature that is on but not offered by the target is turned off and listed in droppedFeatures; strictFeatures refuses instead.",
      inputSchema: {
        agentId: z.string().min(1).optional(),
        workspaceId: z.string().min(1).optional(),
        projectId: z.string().min(1).optional(),
        sourceProvider: z.string().min(1).optional(),
        provider: z.string().min(1).max(SWITCH_PROVIDER_MAX_LENGTH),
        profileId: z.string().min(1).optional(),
        reason: z.string().trim().min(1),
        dryRun: z.boolean().optional().default(false),
        whenIdle: z.boolean().optional().default(false),
        strictFeatures: z.boolean().optional(),
      },
      outputSchema: { results: z.array(ProfileSwitchToolResultSchema) },
    },
    async ({
      agentId,
      workspaceId,
      projectId,
      sourceProvider,
      provider,
      profileId,
      reason,
      dryRun,
      whenIdle,
      strictFeatures,
    }) => {
      const caller = resolveCallerAgent();
      if (!caller)
        throw new PaseoToolInputError("Account switches require an agent-scoped session");
      if (agentId && (workspaceId || projectId || sourceProvider)) {
        throw new PaseoToolInputError("Select a thread or a workspace/project and source account");
      }
      const selection = { workspaceId, projectId, sourceProvider: sourceProvider ?? "" };
      const target = parseSwitchTarget(provider);
      const workspaces = (await options.workspaceRegistry?.list()) ?? [];
      const candidates = agentId
        ? [agentId]
        : selectProfileSwitchCandidates({
            agents: await agentStorage.list(),
            workspaces,
            selection,
          });
      const results: ProfileSwitchToolResult[] = [];
      const ceiling = ceilingReport("switch_agent_profile");
      for (const id of candidates) {
        try {
          await fenceProfileSwitch(id, dryRun);
          const record = await agentStorage.get(id);
          if (!record) {
            results.push({ agentId: id, outcome: "skipped", error: "Thread no longer exists" });
            continue;
          }
          if (
            !agentId &&
            !selectProfileSwitchCandidates({
              agents: [record],
              workspaces: (await options.workspaceRegistry?.list()) ?? [],
              selection,
            }).includes(id)
          ) {
            results.push({
              agentId: id,
              outcome: "skipped",
              error: "Thread no longer matches the selection",
            });
            continue;
          }
          if (!isSameOrDescendantPath(resolveScopedCwd(record.cwd), expandUserPath(record.cwd))) {
            throw new PaseoToolInputError("Thread is outside the caller's directory scope");
          }
          const attempt = async () => {
            const result = await switchAgentProfileCommand(
              {
                agentManager,
                agentStorage,
                providerSnapshotManager,
                logger: childLogger,
                getAgentProfiles: () => daemonConfigStore?.get().agentProfiles ?? [],
                ...(daemonConfigStore
                  ? { getSharedProviderConfig: () => daemonConfigStore.get() }
                  : {}),
                validateSharedConfiguration: (selected) =>
                  providerSnapshotManager.validateAgentConfiguration(selected),
              },
              {
                agentId: id,
                provider: target.provider,
                ...(target.model ? { model: target.model } : {}),
                profileId,
                explanation: reason,
                dryRun,
                strictFeatures,
              },
              {
                includeResult: true,
                actor: { kind: "agent", id: caller.id },
                serverId: options.serverId,
                validateScope: async (source) => {
                  if (
                    source.cwd !== record.cwd ||
                    source.provider !== record.provider ||
                    source.workspaceId !== record.workspaceId
                  ) {
                    throw new PaseoToolInputError(
                      "Thread moved outside the checked selection. Retry the switch.",
                    );
                  }
                  if (
                    !agentId &&
                    !selectProfileSwitchCandidates({
                      agents: [{ id, ...source }],
                      workspaces: (await options.workspaceRegistry?.list()) ?? [],
                      selection,
                    }).includes(id)
                  ) {
                    throw new PaseoToolInputError("Thread no longer matches the selection");
                  }
                  if (
                    !isSameOrDescendantPath(
                      resolveScopedCwd(source.cwd),
                      expandUserPath(source.cwd),
                    )
                  ) {
                    throw new PaseoToolInputError("Thread is outside the caller's directory scope");
                  }
                },
              },
            );
            guardCeiling(undefined, () => reportIfSwitched(ceiling, result));
            return result;
          };
          // A thread's own switch always finds it in a turn, so refusing it would leave no way out.
          const mayWait = !dryRun && (whenIdle || id === caller.id);
          const request = { agentId: id, provider: target.provider, profileId, mayWait };
          results.push(await switchOrQueue(request, attempt));
        } catch (error) {
          const refusal = toolSwitchRefusal(id, error, dryRun);
          logRefusal(childLogger, "Profile switch refused", {
            agentId: id,
            callerAgentId: caller.id,
            requestedProvider: provider,
            requestedProfileId: profileId,
            dryRun,
            refusalCode: refusal.refusalCode,
          });
          results.push(refusal);
        }
      }
      return { content: [], structuredContent: ensureValidJson({ results }) };
    },
  );

  registerTool(
    "reopen_worker_after_usage_limit",
    {
      title: "Reopen a worker after a usage limit",
      description:
        "Reopen one of your team workers on another eligible account after a recorded usage stop. Keeps the worker's thread, saved context, and workspace. Does not send a prompt. A waiting result includes the earliest known reset.",
      inputSchema: { agentId: z.string().min(1) },
    },
    async ({ agentId }) => {
      const caller = resolveCallerAgent();
      if (!caller) throw new PaseoToolInputError("Reopening requires an agent-scoped session");
      const dependencies = { ...createAgentDependencies(), providerSnapshotManager };
      const result = await reopenWorkerAfterUsageLimit(
        {
          agentStorage,
          getLiveAgent: (id) => agentManager.getAgent(id),
          getSharedProviderConfig: dependencies.getSharedProviderConfig,
          pickTeamWorkerAccount: dependencies.pickTeamWorkerAccount,
          switchProfile: (target, settings) =>
            switchAgentProfileCommand(dependencies, target, settings),
        },
        {
          agentId,
          supervisorId: caller.id,
          serverId: options.serverId,
          inScope: (cwd) => isSameOrDescendantPath(resolveScopedCwd(cwd), expandUserPath(cwd)),
        },
      );
      return { content: [], structuredContent: ensureValidJson(result) };
    },
  );

  registerTool(
    "create_agent",
    {
      title: "Create agent",
      description:
        "Launch a subagent from a thread or a root agent from the top level. Unless your profile links worker profiles, choose the worker yourself for each task: pass profileId for any saved profile (list_profiles gives each one's notes on when to use it), or pass provider as account/model to name a model directly. Match the model to how hard the task is. Inspect unfamiliar providers for required modeId.",
      inputSchema: createAgentInputSchema,
      outputSchema: {
        agentId: z.string(),
        type: AgentProviderEnum,
        status: AgentStatusEnum,
        cwd: z.string(),
        workspaceId: z.string().optional(),
        currentModeId: z.string().nullable(),
        availableModes: z.array(ProviderModeSchema),
        guidance: z.string().optional(),
        accountChoiceReason: z.string().optional(),
        accountChoiceCode: z.string().optional(),
      },
    },
    loggingLaunchFailures("create_agent", async (args: unknown) => {
      const { resolvedArgs, notifyOnFinish, launch } = await createAgentLaunchInput(args);
      const { snapshot, initialPromptStarted, accountChoiceReason, accountChoiceCode } =
        await createAgentCommand(createAgentDependencies(), launch);

      // Return immediately for async creation.
      const currentSnapshot = agentManager.getAgent(snapshot.id) ?? snapshot;
      guardCeiling(undefined, () =>
        ceilingReport("create_agent").report(snapshot.id, { detached: resolvedArgs.detached }),
      );
      const guidance =
        callerAgentId && notifyOnFinish && initialPromptStarted
          ? "You will get notified when the created agent finishes, errors, or needs permission. Do not poll for status; continue with other work until the notification arrives."
          : "Creation acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.";
      const response = {
        content: [],
        structuredContent: ensureValidJson({
          agentId: currentSnapshot.id,
          type: snapshot.provider,
          status: currentSnapshot.lifecycle,
          cwd: currentSnapshot.cwd,
          ...(currentSnapshot.workspaceId ? { workspaceId: currentSnapshot.workspaceId } : {}),
          currentModeId: currentSnapshot.currentModeId,
          availableModes: currentSnapshot.availableModes,
          guidance,
          ...(accountChoiceReason ? { accountChoiceReason } : {}),
          ...(accountChoiceCode ? { accountChoiceCode } : {}),
        }),
      };
      return response;
    }),
  );

  registerTool(
    "request_lead_launch",
    {
      title: "Request a lead launch",
      description:
        "Worker presets only: ask to launch a peer lead on another preset in an existing workspace. No default or timeout. Withdraw to cancel. Approval returns the new thread ID.",
      inputSchema: {
        workspaceId: z.string().min(1).describe("Existing workspace ID."),
        profileId: z.string().min(1).describe("ID from list_profiles."),
        provider: z.string().min(1).describe("Account from list_providers."),
        title: z.string().trim().min(1).max(60),
        initialPrompt: z.string().trim().min(1),
        reason: z
          .string()
          .trim()
          .min(1)
          .max(400)
          .describe("Owner-facing reason for using another preset."),
      },
      outputSchema: {
        status: z.literal("awaiting_owner"),
        questionId: z.string(),
        options: z.array(z.object({ optionId: z.string(), label: z.string() })),
      },
    },
    loggingLaunchFailures<
      {
        workspaceId: string;
        profileId: string;
        provider: string;
        title: string;
        initialPrompt: string;
        reason: string;
      },
      PaseoToolExecutionContext,
      PaseoToolResult
    >(
      "request_lead_launch",
      async ({ workspaceId, profileId, provider, title, initialPrompt, reason }) => {
        if (!callerAgentId)
          throw new PaseoToolInputError("request_lead_launch requires an agent-scoped session");
        const caller = resolveCallerAgent()!;
        if ((await agentStorage.get(callerAgentId))?.workerGovernance)
          throw new PaseoToolInputError(
            "Team workers cannot request lead launches. Ask your supervisor.",
          );
        const launch = caller.config.profileLaunch;
        if (delegationDisabled(caller.config))
          throw new PaseoToolInputError("This profile has delegation turned off.");
        const worker = launch?.workers?.[0] ?? launch?.worker;
        if (!worker)
          throw new PaseoToolInputError(
            "Your profile links no worker profiles, so create_agent already accepts any profile or provider/model.",
          );
        const placement = await resolveCreateAgentWorkspace(
          { kind: "existing", workspaceId },
          undefined,
        );
        if (!placement.cwd || !placement.workspaceId)
          throw new PaseoToolInputError(`Workspace ${workspaceId} has no directory`);
        const launchId = randomUUID();
        const dependencies = createAgentDependencies();
        const prepare = (candidateProfileId: string, account: string) =>
          prepareLeadLaunch(
            dependencies,
            leadLaunchCreateInput({
              callerAgentId,
              launchId,
              profileId: candidateProfileId,
              provider: account,
              title,
              initialPrompt,
              cwd: placement.cwd!,
              workspaceId: placement.workspaceId!,
              leadLaunch: { phase: "prepare" },
            }),
          );
        const { launchOptions, workerBinding } = await buildLeadLaunchOptions({
          worker,
          profileId,
          provider,
          prepare,
        });
        const now = new Date().toISOString();
        const record: LeadLaunchRecord = {
          id: launchId,
          callerAgentId,
          requestedAt: now,
          title,
          reason,
          initialPrompt,
          options: launchOptions,
          status: "pending",
        };
        await agentManager.requestLeadLaunch(
          callerAgentId,
          record,
          leadLaunchQuestion({
            record,
            callerTitle: caller.config.title ?? "A coordinator",
            workerBinding,
            workspaceLabel: basename(placement.cwd) || placement.workspaceId,
            now,
          }),
        );
        return {
          content: [],
          structuredContent: ensureValidJson({
            status: "awaiting_owner",
            questionId: launchId,
            options: launchOptions.map(({ optionId, label }) => ({ optionId, label })),
          }),
        };
      },
    ),
  );

  /**
   * The requested launch first (its refusal reaches the agent unchanged), then up to three other
   * presets that resolve on the same account (owner decision, 22 November), then the worker preset.
   */
  async function buildLeadLaunchOptions(params: {
    worker: LeadLaunchProfile;
    profileId: string;
    provider: string;
    prepare: (profileId: string, account: string) => Promise<LeadLaunchBinding>;
  }): Promise<{ launchOptions: LeadLaunchOption[]; workerBinding: LeadLaunchBinding | null }> {
    const { worker, profileId, prepare } = params;
    const tryPrepare = (id: string, account: string) => prepare(id, account).catch(() => null);
    const requested = await prepare(profileId, params.provider);
    const config = daemonConfigStore?.get();
    const profiles =
      config?.sharedProviderPreferences && config
        ? sharedProfileDefinitions(config.sharedProviderPreferences, config.providers)
        : (config?.agentProfiles ?? []);
    const name = profiles.find((profile) => profile.id === profileId)?.name ?? profileId;
    const launchOptions: LeadLaunchOption[] = [
      { optionId: "requested", profileId, label: `Start on ${name}`, binding: requested },
    ];
    const candidates = profiles
      .filter((profile) => profile.id !== profileId && profile.id !== worker.id)
      .slice(0, 8);
    for (const profile of candidates) {
      if (launchOptions.length >= 4) break;
      const binding = await tryPrepare(profile.id, requested.provider);
      if (binding)
        launchOptions.push({
          optionId: `alternative-${launchOptions.length}`,
          profileId: profile.id,
          label: `Start on ${profile.name}`,
          binding,
        });
    }
    if (profileId === worker.id) return { launchOptions, workerBinding: requested };
    const workerBinding = await tryPrepare(worker.id, worker.provider);
    if (workerBinding)
      launchOptions.push({
        optionId: "worker",
        profileId: worker.id,
        label: `Start on the worker preset (${worker.name})`,
        binding: workerBinding,
      });
    return { launchOptions, workerBinding };
  }

  function createAgentDependencies(): CreateAgentCommandDependencies {
    return {
      agentManager,
      agentStorage,
      pickTeamWorkerAccount: options.pickTeamWorkerAccount,
      readProfileRouteFacts: options.readProfileRouteFacts,
      // Read on each call: the registry belongs to the websocket server, which starts after
      // these tools are registered. A worker on a profile with Nodes cannot start without it.
      executionNodes: options.executionNodes?.(),
      finishSubscriptions: options.finishSubscriptions?.(),
      logger: childLogger,
      paseoHome: options.paseoHome,
      worktreesRoot: options.worktreesRoot,
      terminalManager,
      providerSnapshotManager,
      createPaseoWorktree: options.createPaseoWorktree,
      getAgentProfiles: () => daemonConfigStore?.get().agentProfiles ?? [],
      ...(daemonConfigStore ? { getSharedProviderConfig: () => daemonConfigStore.get() } : {}),
      validateSharedConfiguration: (selection) =>
        providerSnapshotManager.validateAgentConfiguration(selection),
      ...(options.ensureWorkspaceForCreate
        ? { ensureWorkspaceForCreate: options.ensureWorkspaceForCreate }
        : {}),
      ...(options.workspaceRegistry
        ? { getWorkspace: (workspaceId) => options.workspaceRegistry!.get(workspaceId) }
        : {}),
      ...(options.serverId ? { serverId: options.serverId } : {}),
    };
  }

  type ResolvedCreateAgentToolArgs =
    | {
        kind: "agent-scoped";
        parsedArgs: AgentToAgentCreateAgentArgs | LegacyAgentToAgentCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
        worktree?: CreateAgentFromMcpInput["worktree"];
      }
    | {
        kind: "top-level";
        parsedArgs: TopLevelCreateAgentArgs | LegacyTopLevelCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
        worktree?: CreateAgentFromMcpInput["worktree"];
      };

  /**
   * Everything the create_agent tool does before the create command: its arguments, placement
   * and the launch it asks for. The launch check runs the same code, so the two cannot differ.
   */
  async function createAgentLaunchInput(args: unknown): Promise<{
    resolvedArgs: ResolvedCreateAgentToolArgs;
    notifyOnFinish: boolean;
    launch: CreateAgentFromMcpInput;
  }> {
    const resolvedArgs = await resolveCreateAgentToolArgs(args);
    const { parsedArgs } = resolvedArgs;
    // Agent-scoped calls always carry a value; top-level calls default to no notification.
    const notifyOnFinish =
      resolvedArgs.kind === "agent-scoped"
        ? resolvedArgs.parsedArgs.notifyOnFinish
        : (resolvedArgs.parsedArgs.notifyOnFinish ?? false);
    assertAgentCanSetFeatures(parsedArgs.settings?.features);
    if (callerAgentId) assertNoReservedLabels(parsedArgs.labels);
    const selectedProvider = createAgentAccount(parsedArgs.provider);
    const inheritedConfig = selectedProvider
      ? resolveInheritedProviderConfig(selectedProvider)
      : undefined;
    return {
      resolvedArgs,
      notifyOnFinish,
      launch: {
        kind: "mcp",
        profileId: parsedArgs.profileId,
        provider: parsedArgs.provider,
        title: parsedArgs.title,
        initialPrompt: parsedArgs.initialPrompt,
        config: inheritedConfig,
        cwd: resolvedArgs.cwd,
        workspaceId: resolvedArgs.workspaceId,
        worktree: resolvedArgs.worktree,
        ...(resolvedArgs.kind === "top-level" && "background" in parsedArgs
          ? { background: parsedArgs.background }
          : {}),
        thinking: parsedArgs.settings?.thinkingOptionId,
        features: parsedArgs.settings?.features,
        labels: {
          ...parsedArgs.labels,
          ...(callerAgentId && !resolvedArgs.detached && options.serverId
            ? { "paseo.parent-server-id": options.serverId }
            : {}),
        },
        folderId: parsedArgs.folderId,
        mode: parsedArgs.settings?.modeId,
        promptFailure: "throw",
        notifyOnFinish,
        detached: resolvedArgs.detached,
        callerAgentId,
        callerContext,
      },
    };
  }

  async function resolveCreateAgentToolArgs(args: unknown): Promise<ResolvedCreateAgentToolArgs> {
    if (
      args !== null &&
      typeof args === "object" &&
      "workspaceId" in args &&
      args.workspaceId !== undefined &&
      hasLegacyCreateAgentPlacement(args)
    ) {
      throw new PaseoToolInputError("workspaceId cannot be combined with legacy placement fields");
    }
    if (callerAgentId) {
      // An agent may name a saved profile with no provider (routed by the owner's account
      // order), or neither (the owner's default profile); the create command decides and refuses.
      if (hasLegacyCreateAgentPlacement(args)) {
        // COMPAT(nestedCreateAgentPlacement): accept the old relationship/workspace shape without
        // advertising it to models. Added in v0.2.0; remove after 2027-01-17.
        const parsed = parseToolArguments(legacyAgentToAgentCreateAgentArgsSchema, args);
        const { cwd, workspaceId, worktree } = await resolveCreateAgentWorkspace(parsed.workspace, {
          prompt: parsed.initialPrompt,
        });
        return {
          kind: "agent-scoped",
          parsedArgs: parsed,
          detached: parsed.relationship.kind === "detached",
          cwd,
          workspaceId,
          worktree,
        };
      }
      const parsed = parseToolArguments(agentToAgentCreateAgentArgsSchema, args);
      const { cwd, workspaceId } = await resolveCanonicalCreateAgentWorkspace(parsed.workspaceId, {
        prompt: parsed.initialPrompt,
      });
      return {
        kind: "agent-scoped",
        parsedArgs: parsed,
        detached: false,
        cwd,
        workspaceId,
      };
    }
    if (hasLegacyCreateAgentPlacement(args)) {
      // COMPAT(nestedCreateAgentPlacement): see the agent-scoped branch above.
      const parsedArgs = normalizeTopLevelCreateAgentArgs(
        parseToolArguments(legacyTopLevelCreateAgentArgsSchema, args),
      );
      if (parsedArgs.relationship?.kind === "subagent") {
        throw new PaseoToolInputError(
          "relationship subagent requires an agent-scoped tool session",
        );
      }
      if (!parsedArgs.workspace) {
        throw new PaseoToolInputError("Legacy create_agent placement could not be resolved");
      }
      const { cwd, workspaceId, worktree } = await resolveCreateAgentWorkspace(
        parsedArgs.workspace,
        {
          prompt: parsedArgs.initialPrompt,
        },
      );
      return {
        kind: "top-level",
        parsedArgs,
        detached: true,
        cwd,
        workspaceId,
        worktree,
      };
    }
    const parsedArgs = parseToolArguments(canonicalTopLevelCreateAgentArgsSchema, args);
    const { cwd, workspaceId } = await resolveCanonicalCreateAgentWorkspace(
      parsedArgs.workspaceId,
      { prompt: parsedArgs.initialPrompt },
    );
    return {
      kind: "top-level",
      parsedArgs,
      detached: false,
      cwd,
      workspaceId,
    };
  }

  function hasLegacyCreateAgentPlacement(args: unknown): boolean {
    if (!args || typeof args !== "object") {
      return false;
    }
    const input = args as Record<string, unknown>;
    return [
      "relationship",
      "workspace",
      "cwd",
      "worktreeName",
      "branchName",
      "baseBranch",
      "refName",
      "githubPrNumber",
    ].some((key) => input[key] !== undefined);
  }

  async function resolveCanonicalCreateAgentWorkspace(
    workspaceId?: string,
    firstAgentContext?: FirstAgentContext,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string;
  }> {
    if (workspaceId) {
      const resolved = await resolveCreateAgentWorkspace(
        { kind: "existing", workspaceId },
        undefined,
      );
      return { cwd: resolved.cwd, workspaceId };
    }
    if (!callerAgentId) {
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      const cwd = process.cwd();
      return {
        cwd,
        workspaceId: await options.ensureWorkspaceForCreate(cwd, firstAgentContext, {
          callerWorkspaceId: resolveCallerAgent()?.workspaceId,
        }),
      };
    }
    const caller = resolveCallerAgent();
    if (!caller?.workspaceId) {
      throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
    }
    if (options.workspaceRegistry) {
      const workspace = await options.workspaceRegistry.get(caller.workspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new WorkspaceArchivedError(caller.workspaceId);
      }
    }
    return { cwd: undefined, workspaceId: caller.workspaceId };
  }

  function normalizeTopLevelCreateAgentArgs(
    args: LegacyTopLevelCreateAgentArgs,
  ): LegacyTopLevelCreateAgentArgs {
    const {
      cwd,
      mode,
      thinking,
      features,
      worktreeName,
      branchName,
      baseBranch,
      refName,
      githubPrNumber,
      ...canonicalCandidate
    } = args;
    const settings = {
      ...canonicalCandidate.settings,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(features ? { features } : {}),
    };

    if (canonicalCandidate.relationship && canonicalCandidate.workspace) {
      return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
        ...canonicalCandidate,
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
      });
    }

    if (canonicalCandidate.relationship || canonicalCandidate.workspace) {
      throw new PaseoToolInputError("relationship and workspace must be provided together");
    }

    if (!cwd?.trim()) {
      throw new PaseoToolInputError("cwd is required for legacy top-level create_agent calls");
    }

    const legacyWorktreeTarget = resolveLegacyCreateAgentWorktreeTarget({
      worktreeName,
      branchName,
      baseBranch,
      refName,
      githubPrNumber,
    });
    const workspace = legacyWorktreeTarget
      ? {
          kind: "create" as const,
          source: {
            kind: "worktree" as const,
            cwd,
            target: legacyWorktreeTarget,
          },
        }
      : {
          kind: "create" as const,
          source: {
            kind: "directory" as const,
            path: cwd,
          },
        };

    return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
      ...canonicalCandidate,
      relationship: { kind: "detached" },
      workspace,
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
    });
  }

  function resolveLegacyCreateAgentWorktreeTarget(input: {
    worktreeName?: string;
    branchName?: string;
    baseBranch?: string;
    refName?: string;
    githubPrNumber?: number;
  }): z.infer<typeof AgentCreateWorktreeTargetInputSchema> | null {
    if (input.githubPrNumber !== undefined) {
      return {
        kind: "checkout-pr",
        githubPrNumber: input.githubPrNumber,
      };
    }

    if (input.refName) {
      return {
        kind: "checkout-branch",
        branch: input.refName,
      };
    }

    if (input.worktreeName || input.branchName || input.baseBranch) {
      return {
        kind: "branch-off",
        worktreeSlug: input.worktreeName,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
      };
    }

    return null;
  }

  async function resolveCreateAgentWorkspace(
    workspace:
      | LegacyAgentToAgentCreateAgentArgs["workspace"]
      | NonNullable<LegacyTopLevelCreateAgentArgs["workspace"]>,
    firstAgentContext: FirstAgentContext | undefined,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string | undefined;
    worktree?: CreateAgentFromMcpInput["worktree"];
  }> {
    if (workspace.kind === "current") {
      if (!callerAgentId) {
        throw new PaseoToolInputError("workspace current requires an agent-scoped tool session");
      }
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      if (options.workspaceRegistry) {
        const currentWorkspace = await options.workspaceRegistry.get(callerAgent.workspaceId);
        if (!currentWorkspace || currentWorkspace.archivedAt) {
          throw new WorkspaceArchivedError(callerAgent.workspaceId);
        }
      }
      return {
        cwd: workspace.cwd,
        workspaceId: callerAgent.workspaceId,
      };
    }

    if (workspace.kind === "existing") {
      if (!options.listActiveWorkspaces) {
        throw new Error("Workspace lookup is not configured");
      }
      const existingWorkspace = (await options.listActiveWorkspaces()).find(
        (candidate) => candidate.workspaceId === workspace.workspaceId,
      );
      if (!existingWorkspace) {
        throw new PaseoToolInputError(`Workspace ${workspace.workspaceId} not found`);
      }
      const cwd = workspace.cwd
        ? resolveScopedCwd(workspace.cwd, { required: true })
        : existingWorkspace.cwd;
      const lockedCwd = callerContext?.lockedCwd?.trim();
      if (lockedCwd && !isSameOrDescendantPath(expandUserPath(lockedCwd), cwd)) {
        throw new PaseoToolInputError(
          `Workspace ${workspace.workspaceId} is outside the allowed cwd`,
        );
      }
      return {
        cwd,
        workspaceId: workspace.workspaceId,
      };
    }

    if (workspace.source.kind === "directory") {
      const cwd = resolveScopedCwd(workspace.source.path, { required: true });
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      return {
        cwd,
        workspaceId: await options.ensureWorkspaceForCreate(cwd, firstAgentContext, {
          callerWorkspaceId: resolveCallerAgent()?.workspaceId,
        }),
      };
    }

    const cwd = resolveScopedCwd(workspace.source.cwd, { required: true });
    return {
      cwd,
      workspaceId: undefined,
      worktree: resolveCreateAgentWorktree(workspace.source.target),
    };
  }

  function resolveCreateAgentWorktree(
    target: z.infer<typeof AgentCreateWorktreeTargetInputSchema>,
  ): NonNullable<CreateAgentFromMcpInput["worktree"]> {
    switch (target.kind) {
      case "branch-off":
        return {
          action: "branch-off",
          worktreeName: target.worktreeSlug,
          branchName: target.branchName,
          baseBranch: target.baseBranch,
        };
      case "checkout-branch":
        return {
          action: "checkout",
          refName: target.branch,
        };
      case "checkout-pr":
        return {
          action: "checkout",
          githubPrNumber: target.githubPrNumber,
        };
      default:
        throw new Error("unreachable");
    }
  }

  const PROMPTED_AGENT_NOTIFICATION_GUIDANCE =
    "You will get notified when the prompted agent finishes, errors, or needs permission. Do not poll for status; continue with other work until the notification arrives.";

  async function assertCallerPromptTargetAvailable(agentId: string): Promise<void> {
    if (!callerAgentId) return;
    const liveTarget = agentManager.getAgent(agentId);
    const storedTarget = liveTarget ? null : await agentStorage.get(agentId);
    if (!liveTarget && !storedTarget) {
      throw new PaseoToolInputError(`Agent ${agentId} not found`);
    }
    if (storedTarget?.archivedAt) {
      if (storedTarget.workspaceId && options.workspaceRegistry) {
        const targetWorkspace = await options.workspaceRegistry.get(storedTarget.workspaceId);
        if (!targetWorkspace || targetWorkspace.archivedAt) {
          throw new WorkspaceArchivedError(storedTarget.workspaceId, agentId);
        }
      }
      throw new AgentArchivedError(agentId);
    }
  }

  registerTool(
    "send_agent_prompt",
    {
      title: "Send agent prompt",
      description:
        "Send a task. Agent calls return a queued receipt. Completion reports include the final reply by default.",
      inputSchema: sendAgentPromptInputSchema,
      outputSchema: {
        success: z.boolean(),
        disposition: z.enum(["turn_started", "out_of_band", "steered"]).optional(),
        deliveryStatus: z.literal("queued").optional(),
        messageId: z.string().optional(),
        status: AgentStatusEnum,
        guidance: z.string().optional(),
      },
    },
    async ({
      agentId,
      prompt,
      sessionMode,
      notifyOnFinish = Boolean(callerAgentId),
      activeTurnBehavior = callerAgentId ? "steer" : "interrupt",
    }) => {
      await assertCallerPromptTargetAvailable(agentId);
      if (sessionMode)
        await presetFence("send_agent_prompt", {
          kind: "change",
          targetAgentId: agentId,
          mode: true,
        });
      const notifying = Boolean(callerAgentId && notifyOnFinish);
      const notification =
        notifying && callerAgentId
          ? await (() => {
              if (!options.finishSubscriptions)
                throw new Error("Finish subscriptions are not configured");
              return options
                .finishSubscriptions()
                .register({ childAgentId: agentId, callerAgentId }, true);
            })()
          : undefined;
      function confirmDispatch(_disposition: PromptDispatchDisposition): void {
        notification?.accept();
      }
      function rejectNotification(): void {
        void notification
          ?.reject()
          .catch((error) =>
            childLogger.error(
              { err: error, agentId },
              "Failed to remove rejected finish subscription",
            ),
          );
      }

      if (callerAgentId) {
        const receipt = (() => {
          try {
            return agentMessages().enqueue({
              recipientId: agentId,
              prompt,
              source: {
                kind: "agent-message",
                agentId: callerAgentId,
                title: resolveCallerAgent()?.config.title ?? undefined,
              },
              sessionMode,
              activeTurnBehavior,
              onDispatch: confirmDispatch,
            });
          } catch (error) {
            rejectNotification();
            throw error;
          }
        })();
        void receipt.dispatched.catch(() => {
          rejectNotification();
        });
        guardCeiling(undefined, () =>
          reportSessionMode(
            () => ceilingReport("send_agent_prompt"),
            (id) => agentManager.getAgent(id),
            agentId,
            sessionMode,
            receipt.dispatched,
          ),
        );
        return {
          content: [],
          structuredContent: {
            success: true,
            deliveryStatus: receipt.status,
            messageId: receipt.messageId,
            status: agentManager.getAgent(agentId)?.lifecycle ?? "idle",
            guidance: notifying
              ? `Queued for delivery after two quiet seconds. ${PROMPTED_AGENT_NOTIFICATION_GUIDANCE}`
              : "Queued for delivery after two quiet seconds; provider dispatch has not occurred.",
          },
        };
      }

      const { disposition } = await sendPromptToAgent({
        agentManager,
        agentStorage,
        agentId,
        prompt,
        source: callerAgentId ? { kind: "agent-message", agentId: callerAgentId } : undefined,
        sessionMode,
        // MCP submissions are agent-mediated even without a caller thread.
        messageId: randomUUID(),
        runOptions: { origin: "agent" },
        activeTurnBehavior,
        onDispatch: confirmDispatch,
        logger: childLogger,
      }).catch((error) => {
        rejectNotification();
        if (error instanceof AgentNotFoundError) {
          throw new PaseoToolInputError(error.message);
        }
        throw error;
      });

      // Return once the provider has accepted the turn, so the status reports it running.
      if (disposition === "turn_started") {
        await waitForAgentRunStartWithTimeout(agentManager, agentId).catch((error) => {
          rejectNotification();
          throw error;
        });
      }
      const currentSnapshot = agentManager.getAgent(agentId);

      const responseData = {
        success: true,
        disposition,
        status: currentSnapshot?.lifecycle ?? "idle",
        guidance: notifying
          ? PROMPTED_AGENT_NOTIFICATION_GUIDANCE
          : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.",
      };
      const validJson = ensureValidJson(responseData);

      const response = {
        content: [],
        structuredContent: validJson,
      };
      return response;
    },
  );

  if (callerAgentId && options.paseoHome) {
    const evidence = new TaskOwnerEvidenceStore(options.paseoHome);
    registerTool(
      "read_task_owner_evidence",
      {
        title: "Read task owner evidence",
        description:
          'Read this task\'s owner messages through latestSequence. Later messages supersede only their scope. Queued intent is distinct from delivery. Receipts grant no authority or transfer to other agents. A receipt starting with "! " or "[Ran from the agent\'s reply] ! " may be a pre-run shell command request (the second from an agent reply block); when it is, its command and comments are not owner statements, while ordinary owner messages starting the same way remain messages.',
        inputSchema: {
          afterSequence: z.number().int().nonnegative().default(0),
          limit: z.number().int().min(1).max(20).default(10),
        },
      },
      async ({ afterSequence, limit }) => {
        const all = await evidence.list(callerAgentId);
        const receipts = all.filter((receipt) => receipt.sequence > afterSequence).slice(0, limit);
        const lastSequence = receipts.at(-1)?.sequence ?? afterSequence;
        return {
          content: [],
          structuredContent: ensureValidJson({
            kind: "owner_message_evidence",
            taskId: callerAgentId,
            receipts,
            latestSequence: all.at(-1)?.sequence ?? 0,
            nextAfterSequence: all.some((receipt) => receipt.sequence > lastSequence)
              ? lastSequence
              : null,
          }),
        };
      },
    );
  }

  registerTool(
    "get_agent_status",
    {
      title: "Get agent status",
      description:
        "Return the latest snapshot for an agent, including lifecycle state, capabilities, and pending permissions.",
      inputSchema: {
        agentId: z.string(),
      },
      outputSchema: {
        status: AgentStatusEnum,
        snapshot: AgentSnapshotPayloadSchema,
      },
    },
    async ({ agentId }) => {
      const snapshot = agentManager.getAgent(agentId);
      if (snapshot) {
        const structuredSnapshot = await serializeSnapshotWithMetadata(
          agentStorage,
          snapshot,
          childLogger,
        );
        return {
          content: [],
          structuredContent: ensureValidJson({
            status: snapshot.lifecycle,
            snapshot: statusForAgent(structuredSnapshot),
          }),
        };
      }

      const record = await agentStorage.get(agentId);
      if (!record || record.internal) {
        throw new PaseoToolInputError(`Agent ${agentId} not found`);
      }

      // A stored thread whose account is turned off reports providerUnavailable, as it does in
      // the app.
      const structuredSnapshot = buildStoredAgentPayload(
        record,
        new Set(providerSnapshotManager.listRegisteredProviderIds({ enabledOnly: true })),
      );
      return {
        content: [],
        structuredContent: ensureValidJson({
          status: structuredSnapshot.status,
          snapshot: statusForAgent(structuredSnapshot),
        }),
      };
    },
  );

  registerTool(
    "list_agents",
    {
      title: "List agents",
      description: "List recent agents as compact metadata.",
      inputSchema: {
        includeBackground: z.boolean().optional().default(false),
        includeArchived: z.boolean().optional().default(false),
        cwd: z.string().optional(),
        sinceHours: z
          .number()
          .int()
          .positive()
          .max(24 * 30)
          .optional()
          .default(48),
        statuses: z.array(AgentStatusEnum).optional(),
        limit: z.number().int().positive().max(200).optional().default(50),
      },
      outputSchema: {
        agents: z.array(AgentListItemPayloadSchema),
      },
    },
    async ({
      includeBackground = false,
      includeArchived = false,
      cwd,
      sinceHours = 48,
      statuses,
      limit = 50,
    }) => {
      const callerCwd = callerAgentId ? resolveCallerAgent()?.cwd : undefined;
      const requestedCwd = cwd?.trim() ? expandUserPath(cwd) : callerCwd;
      if (!options.workspaceRegistry) throw new Error("Workspace registry is not configured");
      const directory = new AgentDirectory({
        manager: agentManager,
        storage: agentStorage,
        workspaces: options.workspaceRegistry,
        projectLive: (snapshot) =>
          serializeSnapshotWithMetadata(agentStorage, snapshot, childLogger),
        projectStored: (record) =>
          buildStoredAgentPayload(
            record,
            new Set(providerSnapshotManager.listRegisteredProviderIds({ enabledOnly: true })),
          ),
        isProviderVisible: () => true,
        // Every registered provider, enabled or not: a thread on a turned-off account stays
        // listed and carries providerUnavailable instead of disappearing.
        isStoredProviderAvailable: (record) =>
          isStoredAgentProviderAvailable(
            record,
            new Set(providerSnapshotManager.listRegisteredProviderIds()),
          ),
      });
      const agents = selectAgentListItems(
        await directory.list({ includeBackground, includeArchived }),
        { cwd: requestedCwd, statuses, sinceHours, limit },
      );

      return {
        content: [],
        structuredContent: ensureValidJson({ agents }),
      };
    },
  );

  registerTool(
    "cancel_agent",
    {
      title: "Cancel agent run",
      description: "Abort the agent's current run but keep the agent alive for future tasks.",
      inputSchema: {
        agentId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId }) => {
      const { cancelled } = await cancelAgentRunCommand(
        { agentManager, logger: childLogger },
        agentId,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: cancelled }),
      };
    },
  );

  registerTool(
    "archive_agent",
    {
      title: "Archive agent",
      description:
        "Archive an agent (soft-delete). The agent is interrupted if running and removed from the active list.",
      inputSchema: {
        agentId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId }) => {
      await archiveAgentCommand(
        {
          agentManager,
          agentStorage,
          logger: childLogger,
        },
        agentId,
        { guardOpenQuestions: true },
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "kill_agent",
    {
      title: "Kill agent",
      description: "Terminate an agent session permanently.",
      inputSchema: {
        agentId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId }) => {
      await closeAgentCommand({ agentManager }, agentId);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "update_agent",
    {
      title: "Update agent",
      description: "Update an agent name, labels, and/or runtime settings.",
      inputSchema: {
        agentId: z.string(),
        name: z.string().optional(),
        labels: z.record(z.string(), z.string()).optional(),
        settings: UpdateAgentSettingsInputSchema.optional(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId, name, labels, settings }) => {
      assertAgentCanSetFeatures(settings?.features);
      if (callerAgentId) assertNoReservedLabels(labels);
      await presetFence("update_agent", {
        kind: "change",
        targetAgentId: agentId,
        settings:
          settings?.model !== undefined ||
          settings?.thinkingOptionId !== undefined ||
          settings?.features !== undefined,
        mode: settings?.modeId !== undefined,
        labels: labels ?? null,
      });
      const ceiling = ceilingReport("update_agent");
      if (settings?.modeId !== undefined) {
        await agentManager.setAgentMode(agentId, settings.modeId);
        guardCeiling(undefined, () => ceiling.report(agentId, { change: "mode" }));
      }
      if (settings?.model !== undefined) {
        await agentManager.setAgentModel(agentId, settings.model);
      }
      if (settings?.thinkingOptionId !== undefined) {
        await agentManager.setAgentThinkingOption(agentId, settings.thinkingOptionId);
      }
      if (settings?.features) {
        for (const [featureId, value] of Object.entries(settings.features)) {
          await agentManager.setAgentFeature(agentId, featureId, value);
          guardCeiling(undefined, () => ceiling.report(agentId, { change: "feature" }));
        }
      }

      await updateAgentCommand({ agentManager }, { agentId, name, labels });

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "move_agent",
    {
      title: "Move threads",
      description:
        "Move threads to another workspace of your project that uses the same folder. Each stays the same thread: its conversation, checklist, questions, journal and artifacts go with it, and a running turn is not interrupted. Nothing else follows: its sub-agents, the terminals and scripts it started and its browser tabs stay with the OLD workspace, and archiving that workspace later archives or stops them. Check each result: artifacts.stayed counts versions left in the old workspace, and artifactsError means the thread moved but its artifacts did not (call again for that thread to retry).",
      inputSchema: {
        agentIds: z.array(z.string()).min(1).max(50).describe("Threads to move."),
        workspaceId: z.string().min(1).describe("Workspace the threads should live in."),
      },
      outputSchema: {
        results: z.array(
          z.object({
            agentId: z.string(),
            moved: z.boolean(),
            refusal: z.string().optional(),
            error: z.string().optional(),
            artifacts: z.object({ moved: z.number(), stayed: z.number() }).optional(),
            artifactsError: z.string().optional(),
          }),
        ),
      },
    },
    async ({ agentIds, workspaceId }) => {
      const workspaceRegistry = options.workspaceRegistry;
      if (!workspaceRegistry) throw new PaseoToolInputError("Workspaces are not configured");
      const dependencies = {
        agentManager,
        agentStorage,
        workspaceRegistry,
        workspaceLock: options.workspaceLock,
        artifacts: agentManager.previews,
      };
      const requester: AgentMoveRequester = callerAgentId
        ? { kind: "agent", agentId: callerAgentId }
        : { kind: "owner" };
      const checked = await Promise.all(
        agentIds.map(async (agentId: string) => {
          try {
            return { agentId, held: Boolean(await importHoldOf(agentId)), error: null };
          } catch (error) {
            return {
              agentId,
              held: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
      const movable = checked
        .filter((item) => !item.held && !item.error)
        .map((item) => item.agentId);
      const moved = new Map(
        (movable.length > 0
          ? await moveEachForTool(dependencies, movable, { workspaceId, requester })
          : []
        ).map((result) => [result.agentId, result]),
      );
      const results = checked.map((item) => {
        if (item.error) return { agentId: item.agentId, moved: false, error: item.error };
        if (item.held) {
          return {
            agentId: item.agentId,
            moved: false,
            refusal: "held",
            error:
              "That thread was brought in from outside Vorteo and is held; only the owner's own app can move it until the owner lifts the hold.",
          };
        }
        return moved.get(item.agentId) ?? { agentId: item.agentId, moved: false };
      });
      return {
        content: [],
        structuredContent: ensureValidJson({ results }),
      };
    },
  );

  registerTool(
    "rename_workspace",
    {
      title: "Rename workspace",
      description: "Rename a workspace by setting its user-visible title.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Defaults to your current workspace."),
        title: z.string().trim().min(1, "title is required").describe("New title."),
      },
      outputSchema: {
        success: z.boolean(),
        workspaceId: z.string(),
        title: z.string(),
      },
    },
    async ({ workspaceId: requestedWorkspaceId, title }) => {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is required to rename workspaces");
      }
      if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
        throw new Error("Workspace update emitter is required to rename workspaces");
      }

      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const existing = await options.workspaceRegistry.get(workspaceId);
      if (!existing) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      if (existing.archivedAt) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} is archived`);
      }

      await options.workspaceRegistry.upsert({
        ...existing,
        title,
        updatedAt: new Date().toISOString(),
      });
      await options.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);

      return {
        content: [],
        structuredContent: ensureValidJson({
          success: true,
          workspaceId,
          title,
        }),
      };
    },
  );

  registerTool(
    "list_workspace_scripts",
    {
      title: "List workspace scripts",
      description:
        "List configured workspace scripts and their lifecycle, service port, proxy URL, health, and terminal ID.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID whose configured scripts to list."),
      },
      outputSchema: {
        scripts: z.array(WorkspaceScriptPayloadSchema),
      },
    },
    async ({ workspaceId }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          scripts: await workspaceScripts.list(workspaceId),
        }),
      };
    },
  );

  registerTool(
    "start_workspace_script",
    {
      title: "Start workspace script",
      description:
        "Start one configured workspace script through Vorteo's managed workspace-script launcher.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID of the script."),
        scriptName: z.string().min(1).describe("Script name in paseo.json."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.launch({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "stop_workspace_script",
    {
      title: "Stop workspace script",
      description: "Stop a running workspace script through its supervised terminal lifecycle.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID of the script."),
        scriptName: z.string().min(1).describe("Script name in paseo.json."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.stop({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "list_terminals",
    {
      title: "List terminals",
      description: "List terminals for a working directory or across all working directories.",
      inputSchema: {
        cwd: z.string().optional().describe("Defaults to your current working directory."),
        all: z.boolean().optional().describe("List terminals across all working directories."),
      },
      outputSchema: {
        terminals: z.array(TerminalSummarySchema),
      },
    },
    async ({ cwd, all }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminals = all
        ? (
            await Promise.all(
              terminalManager.listDirectories().map(async (directory) =>
                (await terminalManager.getTerminals(directory)).map((terminal) => ({
                  id: terminal.id,
                  name: terminal.name,
                  cwd: terminal.cwd,
                })),
              ),
            )
          ).flat()
        : (await terminalManager.getTerminals(resolveScopedCwd(cwd, { required: true }))).map(
            (terminal) => ({
              id: terminal.id,
              name: terminal.name,
              cwd: terminal.cwd,
            }),
          );

      return {
        content: [],
        structuredContent: ensureValidJson({ terminals }),
      };
    },
  );

  registerTool(
    "create_terminal",
    {
      title: "Create terminal",
      description: "Create a terminal session for a working directory.",
      inputSchema: {
        cwd: z.string().optional().describe("Defaults to your current working directory."),
        name: z.string().optional().describe("Terminal name."),
      },
      outputSchema: TerminalSummarySchema.shape,
    },
    async ({ cwd, name }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const workspaceId = await resolveTerminalWorkspaceId(resolvedCwd);

      const terminal = await terminalManager.createTerminal({
        cwd: resolvedCwd,
        workspaceId,
        ...(name?.trim() ? { name: name.trim() } : {}),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          id: terminal.id,
          name: terminal.name,
          cwd: terminal.cwd,
        }),
      };
    },
  );

  registerTool(
    "kill_terminal",
    {
      title: "Kill terminal",
      description: "Kill an existing terminal session.",
      inputSchema: {
        terminalId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.kill();

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "capture_terminal",
    {
      title: "Capture terminal",
      description: "Capture plain-text terminal output lines from a terminal session.",
      inputSchema: {
        terminalId: z.string(),
        start: z.number().optional(),
        end: z.number().optional(),
        scrollback: z.boolean().optional(),
        stripAnsi: z.boolean().optional().default(true),
      },
      outputSchema: {
        terminalId: z.string(),
        lines: z.array(z.string()),
        totalLines: z.number().int().nonnegative(),
      },
    },
    async ({ terminalId, start, end, scrollback, stripAnsi = true }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      if (!terminalManager.getTerminal(terminalId)) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      const capture = await terminalManager.captureTerminal(terminalId, {
        start: scrollback ? 0 : start,
        end,
        stripAnsi,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          terminalId,
          lines: capture.lines,
          totalLines: capture.totalLines,
        }),
      };
    },
  );

  registerTool(
    "send_terminal_keys",
    {
      title: "Send terminal keys",
      description:
        "Send text or a key token: Enter, Tab, Escape, Space, BSpace, Up, Down, Left, Right, Home, End, Insert, Delete, PageUp, PageDown, or F1-F12. Combine C- (Ctrl), M- (Alt), and S- (Shift) prefixes, e.g. C-r, S-Tab, or C-M-Left. Set literal=true to send the text unchanged.",
      inputSchema: {
        terminalId: z.string(),
        keys: z.string(),
        literal: z.boolean().optional(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId, keys, literal = false }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.send({
        type: "input",
        data: resolveTerminalKeyToken({
          key: keys,
          literal,
          preamble: terminal.getReplayPreamble(),
        }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "create_schedule",
    {
      title: "Create schedule",
      description: "Create a recurring schedule that starts a new agent on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          provider: (scope === "agent" ? AgentProviderEnum.optional() : AgentProviderEnum).describe(
            "Provider, or provider/model (for example: codex or codex/gpt-5.4). Defaults to the caller's provider in an agent-scoped session.",
          ),
          profileId: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe(
              "Saved profile ID: each run follows its models and the owner's account order.",
            ),
          cwd: z.string().optional(),
          isolation: z.enum(["local", "worktree"]).optional(),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({
      prompt,
      cron,
      timezone,
      name,
      provider,
      profileId,
      cwd,
      isolation,
      maxRuns,
      expiresIn,
    }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const expiresAt = buildScheduleExpiry(expiresIn);
      // Each run starts with no supervisor, so it would leave the worker preset even when the
      // schedule names one: the fence judges it as a launch without a preset.
      await presetFence("create_schedule", { kind: "launch", profileId: null });
      const target = resolveNewAgentScheduleTarget({ provider, cwd, isolation });
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: profileId ? { ...target, config: { ...target.config, profileId } } : target,
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      guardCeiling(undefined, () => reportSchedule(ceilingReport("create_schedule"), schedule));

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  registerTool(
    "create_heartbeat",
    {
      title: "Create heartbeat",
      description: "Create a recurring heartbeat that sends you a prompt on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({ prompt, cron, timezone, name, maxRuns, expiresIn }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      if (!callerAgentId) {
        throw new PaseoToolInputError("create_heartbeat requires an agent-scoped session");
      }
      resolveCallerAgent();

      const expiresAt = buildScheduleExpiry(expiresIn);
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: { type: "agent", agentId: callerAgentId },
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  registerTool(
    "delete_heartbeat",
    {
      title: "Delete heartbeat",
      description: "Delete one of your heartbeats.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: { success: z.boolean() },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      await requireCallerHeartbeat(id);
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "list_schedules",
    {
      title: "List schedules",
      description: "List all schedules managed by the daemon.",
      inputSchema: {},
      outputSchema: {
        schedules: z.array(ScheduleSummarySchema),
      },
    },
    async () => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedules = (await scheduleService.list())
        .filter((schedule) => schedule.target.type === "new-agent")
        .map((schedule) => toScheduleSummary(schedule));
      return {
        content: [],
        structuredContent: ensureValidJson({ schedules }),
      };
    },
  );

  registerTool(
    "inspect_schedule",
    {
      title: "Inspect schedule",
      description: "Inspect a schedule and its run history.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedule = await requireScheduleTarget(id, "new-agent");
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "pause_schedule",
    {
      title: "Pause schedule",
      description: "Pause an active schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      // Not reported to the access ceiling: pausing only stops future agents.
      await runScheduleAction(() => scheduleService.pause(id));
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "resume_schedule",
    {
      title: "Resume schedule",
      description: "Resume a paused schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedule = await requireScheduleTarget(id, "new-agent");
      await presetFence("resume_schedule", {
        kind: "launch",
        profileId: scheduleProfileId(schedule),
      });
      await runScheduleAction(() => scheduleService.resume(id));
      guardCeiling(undefined, () =>
        reportSchedule(ceilingReport("resume_schedule"), schedule, { triggered: true }),
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "delete_schedule",
    {
      title: "Delete schedule",
      description: "Delete a schedule permanently.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "update_schedule",
    {
      title: "Update schedule",
      description: "Update the provided fields of a schedule.",
      inputSchema: z
        .object({
          id: z.string(),
          cron: z.string().optional(),
          timezone: z.string().trim().min(1).optional().describe("IANA zone. Requires cron."),
          name: z.string().nullable().optional().describe("Null clears."),
          prompt: z.string().trim().min(1).optional(),
          maxRuns: z.number().int().positive().nullable().optional().describe("Null clears."),
          provider: z.string().trim().min(1).optional().describe("New-agent schedules only."),
          model: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New-agent only. Null clears."),
          mode: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New-agent only. Null clears."),
          cwd: z.string().trim().min(1).optional().describe("New-agent schedules only."),
          expiresIn: scheduleDurationInputSchema
            .optional()
            .describe("Relative duration, e.g. 1h or 2d."),
          clearExpires: z.boolean().optional(),
        })
        .passthrough()
        .superRefine(addScheduleCadenceIssue),
      outputSchema: StoredScheduleSchema.shape,
    },
    async (input) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const previous = await requireScheduleTarget(input.id, "new-agent");
      await presetFence("update_schedule", {
        kind: "launch",
        profileId: scheduleProfileId(previous),
      });
      const schedule = await scheduleService.update(buildScheduleUpdateInput(input));
      guardCeiling(undefined, () =>
        reportSchedule(ceilingReport("update_schedule"), schedule, { previous }),
      );

      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "schedule_logs",
    {
      title: "Schedule logs",
      description: "Get the run history (logs) for a schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        runs: z.array(ScheduleRunSchema),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      const runs = await scheduleService.logs(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ runs }),
      };
    },
  );

  registerTool(
    "run_schedule_once",
    {
      title: "Run schedule once",
      description: "Run a schedule immediately without changing its cron cadence.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      const target = await requireScheduleTarget(id, "new-agent");
      await presetFence("run_schedule_once", {
        kind: "launch",
        profileId: scheduleProfileId(target),
      });
      const schedule = await runScheduleAction(() => scheduleService.runOnce(id));
      guardCeiling(undefined, () =>
        reportSchedule(ceilingReport("run_schedule_once"), schedule, { triggered: true }),
      );
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "list_providers",
    {
      title: "List providers",
      description: "List configured agent providers, availability, and their modes.",
      inputSchema: {},
      outputSchema: {
        providers: z.array(ProviderSummarySchema),
      },
    },
    async () => {
      const providers = (await providerSnapshotManager.listProviders({ wait: true })).map(
        toProviderSummary,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ providers }),
      };
    },
  );

  maybeRegisterAccountUsage(registerTool, options);

  registerTool(
    "list_models",
    {
      title: "List models",
      description: "List models for an agent provider.",
      inputSchema: {
        provider: AgentProviderEnum,
      },
      outputSchema: {
        provider: z.string(),
        models: z.array(AgentModelSchema),
      },
    },
    async ({ provider }) => {
      const models = await providerSnapshotManager.listModels({
        provider,
        wait: true,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider,
          models,
        }),
      };
    },
  );

  registerTool(
    "list_profiles",
    {
      title: "List agent profiles",
      description:
        "List saved profiles with their notes on when to use each. Pass a profileId to create_agent; provider is optional and must be compatible when given. A thread whose profile links worker profiles uses only those.",
      inputSchema: {},
      outputSchema: {
        profiles: z.array(AgentProfileSchema),
      },
    },
    async () => {
      const config = daemonConfigStore?.get();
      const preferences = config?.sharedProviderPreferences;
      const profiles =
        config && preferences
          ? sharedProfileDefinitions(preferences, config.providers)
          : (config?.agentProfiles ?? []);
      return {
        content: [],
        structuredContent: ensureValidJson({ profiles }),
      };
    },
  );

  registerTool(
    "inspect_provider",
    {
      title: "Inspect provider",
      description:
        "Inspect provider modes and draft features. Use list_models for model discovery.",
      inputSchema: inspectProviderInputSchema,
      outputSchema: {
        provider: AgentProviderEnum,
        label: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        enabled: z.boolean(),
        status: z.string(),
        modes: z.array(ProviderModeSchema).nullish(),
        selectedModel: z.string().nullable(),
        features: z.array(AgentFeatureSchema),
      },
    },
    async ({ provider, cwd, settings }) => {
      const resolvedProviderModel = resolveScheduleProviderAndModel({
        provider,
        defaultProvider: provider,
      });
      const providerId = resolvedProviderModel.provider;
      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const entry = await providerSnapshotManager.getProvider({
        cwd: resolvedCwd,
        provider: providerId,
        wait: true,
      });
      const summary = toProviderSummary(entry);
      if (!entry.enabled) {
        throw new PaseoToolInputError(`Provider '${providerId}' is disabled`);
      }
      if (entry.status !== "ready") {
        throw new PaseoToolInputError(entry.error ?? `Provider '${providerId}' is unavailable`);
      }
      const selectedModel = settings?.model ?? resolvedProviderModel.model;
      const features = await agentManager.listDraftFeatures({
        provider: providerId,
        cwd: resolvedCwd,
        ...(settings?.modeId ? { modeId: settings.modeId } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(settings?.thinkingOptionId ? { thinkingOptionId: settings.thinkingOptionId } : {}),
        ...(settings?.features ? { featureValues: settings.features } : {}),
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider: providerId,
          label: summary.label,
          description: summary.description,
          enabled: summary.enabled,
          status: summary.status,
          modes: summary.modes,
          selectedModel: selectedModel ?? null,
          features,
        }),
      };
    },
  );

  registerTool(
    "get_agent_activity",
    {
      title: "Get agent activity",
      description: "Return recent agent timeline entries as a curated summary.",
      inputSchema: {
        agentId: z.string(),
        limit: z.number().optional().describe("Maximum activities, most recent first."),
      },
      outputSchema: {
        agentId: z.string(),
        updateCount: z.number(),
        currentModeId: z.string().nullable(),
        content: z.string(),
      },
    },
    async ({ agentId, limit }) => {
      await ensureAgentLoaded(agentId, {
        agentManager,
        agentStorage,
        logger: childLogger,
      });
      const timeline = agentManager.getTimeline(agentId);
      const snapshot = agentManager.getAgent(agentId);

      return {
        content: [],
        structuredContent: ensureValidJson({
          agentId,
          ...summarizeAgentActivity(timeline, limit),
          currentModeId: snapshot?.currentModeId ?? null,
        }),
      };
    },
  );

  registerTool(
    "set_agent_mode",
    {
      title: "Set agent session mode",
      description:
        "Switch the agent's session mode (plan, bypassPermissions, read-only, auto, etc.).",
      inputSchema: {
        agentId: z.string(),
        modeId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
        newMode: z.string(),
      },
    },
    async ({ agentId, modeId }) => {
      await presetFence("set_agent_mode", {
        kind: "change",
        targetAgentId: agentId,
        mode: true,
      });
      const ceiling = ceilingReport("set_agent_mode");
      const result = await setAgentModeCommand({ agentManager }, { agentId, modeId });
      guardCeiling(undefined, () => ceiling.report(agentId));
      return {
        content: [],
        structuredContent: ensureValidJson({
          success: true,
          newMode: result.modeId,
        }),
      };
    },
  );

  registerTool(
    "list_pending_permissions",
    {
      title: "List pending permissions",
      description:
        "Return all pending permission requests across all agents with the normalized payloads.",
      inputSchema: {},
      outputSchema: {
        permissions: z.array(
          z.object({
            agentId: z.string(),
            status: AgentStatusEnum,
            request: AgentPermissionRequestPayloadSchema,
          }),
        ),
      },
    },
    async () => {
      const permissions = agentManager.listAgents().flatMap((agent) => {
        const payload = toAgentPayload(agent);
        return payload.pendingPermissions.map((request) => ({
          agentId: agent.id,
          status: payload.status,
          request: sanitizePermissionRequest(request),
        }));
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ permissions }),
      };
    },
  );

  registerTool(
    "respond_to_permission",
    {
      title: "Respond to permission",
      description: "Answer a pending permission request.",
      inputSchema: {
        agentId: z.string(),
        requestId: z.string(),
        response: PermissionResponseToolSchema,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId, requestId, response }) => {
      const parsed = AgentPermissionResponseSchema.safeParse(response);
      if (!parsed.success) {
        throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
      }
      const validatedResponse = parsed.data;
      const ceiling = ceilingReport("respond_to_permission");
      guardCeiling(undefined, () => ceiling.noteTarget(agentId));
      await respondToAgentPermission({
        agentManager,
        agentId,
        requestId,
        response: validatedResponse,
        // An agent is never the owner's app, so a held thread refuses its answers.
        ownerAdmitted: false,
        logger: childLogger,
      });
      // Who answered whose prompt is the fact the ceiling depends on.
      guardCeiling(undefined, () =>
        callerAgentId && callerAgentId !== agentId
          ? ceiling.reportPermissionAnswer(agentId, validatedResponse)
          : undefined,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerPluginTools({
    agentManager,
    callerAgentId,
    scope,
    tools,
    builtinNames,
    policy: options.paseoToolPolicy,
  });
  return toCatalog();
}

interface ArchiveWorktreeCommandContext {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager | null;
  logger: Logger;
}

function archiveWorktreeDependencies(
  options: PaseoToolHostDependencies,
  context: ArchiveWorktreeCommandContext,
): ArchiveCommandDependencies {
  if (!options.github) {
    throw new Error("GitHub service is required to archive worktrees");
  }
  if (!options.workspaceGitService) {
    throw new Error("WorkspaceGitService is required to archive worktrees");
  }
  if (!options.archiveWorkspaceRecord) {
    throw new Error("Workspace registry archiver is required to archive worktrees");
  }
  if (!options.findWorkspaceIdForCwd) {
    throw new Error("Workspace resolver is required to archive worktrees");
  }
  if (!options.listActiveWorkspaces) {
    throw new Error("Active workspace lister is required to archive worktrees");
  }
  if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
    throw new Error("Workspace update emitter is required to archive worktrees");
  }
  if (!options.markWorkspaceArchiving) {
    throw new Error("Workspace archiving marker is required to archive worktrees");
  }
  if (!options.clearWorkspaceArchiving) {
    throw new Error("Workspace archiving clearer is required to archive worktrees");
  }
  return {
    paseoHome: options.paseoHome,
    paseoWorktreesBaseRoot: options.worktreesRoot,
    github: options.github,
    workspaceGitService: options.workspaceGitService,
    agentManager: context.agentManager,
    agentStorage: context.agentStorage,
    findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
    listActiveWorkspaces: options.listActiveWorkspaces,
    listRetainedFactoryWorkspaces: options.listRetainedFactoryWorkspaces,
    archiveWorkspaceRecord: options.archiveWorkspaceRecord,
    emitWorkspaceUpdatesForWorkspaceIds: options.emitWorkspaceUpdatesForWorkspaceIds,
    markWorkspaceArchiving: options.markWorkspaceArchiving,
    clearWorkspaceArchiving: options.clearWorkspaceArchiving,
    workspaceLock: options.workspaceLock,
    killTerminalsForWorkspace: (workspaceId: string) =>
      killTerminalsForWorkspace(
        {
          terminalManager: context.terminalManager,
          sessionLogger: context.logger,
        },
        workspaceId,
      ),
    sessionLogger: context.logger,
  };
}

function maybeRegisterAccountUsage(
  registerTool: (
    name: string,
    config: PaseoToolConfig,
    handler: (filter: { provider?: string; accountId?: string }) => Promise<PaseoToolResult>,
  ) => void,
  options: PaseoToolHostDependencies,
): void {
  const { accountUsage, daemonConfigStore, providerSnapshotManager } = options;
  if (!accountUsage || !daemonConfigStore) return;
  registerTool(
    "get_account_usage",
    {
      title: "Get account usage",
      description:
        "Read cached usage for enabled accounts. Pools are authoritative across aliases. Google has separate rows for gemini and third_party (Claude and GPT via Google). status is out or waiting for an exhausted window or an active hold, and unknown for signed-out accounts or missing or stale weekly data, with the reason. There is no threshold below 100 percent. Check modelCaps separately.",
      readOnlyHint: true,
      inputSchema: {
        provider: z.string().min(1).optional().describe("Provider family."),
        accountId: z.string().min(1).optional().describe("Account ID from list_providers."),
      },
    },
    async ({ provider, accountId }) => {
      const limits = await options.agentManager.usageLimitsByProvider();
      const usage = summarizeAccountUsage({
        limits,
        accountIds: providerSnapshotManager.listRegisteredProviderIds({ enabledOnly: true }),
        settings: daemonConfigStore.get(),
        snapshot: accountUsage.peekCachedUsage(),
        nowMs: Date.now(),
        provider,
        accountId,
      });
      return { content: [], structuredContent: ensureValidJson(usage) };
    },
  );
}

function maybeRegisterExecutionNodeTools(
  registerTool: Parameters<typeof registerExecutionNodeTools>[0],
  options: PaseoToolHostDependencies,
  agentManager: AgentManager,
  callerAgentId: string | undefined,
): void {
  const nodeRegistry = options.executionNodes?.();
  if (!nodeRegistry) return;
  registerExecutionNodeTools(registerTool, nodeRegistry, {
    hostId: options.serverId ?? "local",
    paseoHome: options.paseoHome,
    callerAgentId,
    resolveScope: () => {
      if (!callerAgentId) return {};
      const managed = agentManager.getAgent(callerAgentId);
      if (!managed) {
        return { attachedNodeIds: [] };
      }
      return {
        workspaceId: managed.workspaceId,
        workspaceCwd: managed.cwd,
        workspaceRootIdentity: managed.workspaceRootIdentity,
        attachedNodeIds: managed.config.attachedNodeIds,
        attachedNodeFingerprints: managed.config.attachedNodeFingerprints,
        primaryNodeId: managed.config.primaryNodeId,
      };
    },
    // A thread's own Node tools may pin its unpinned attachment on first use. A caller that is
    // not a managed thread has no binding to pin, and is refused.
    ...(callerAgentId
      ? {
          pinNodeOnFirstUse: (nodeId: string, readFingerprint: () => Promise<string | null>) =>
            agentManager.pinAttachedNodeOnFirstUse(callerAgentId, nodeId, readFingerprint),
        }
      : {}),
  });
}

function maybeRegisterComputerUseTools(
  registerTool: Parameters<typeof registerExecutionNodeTools>[0],
  options: PaseoToolHostDependencies,
  agentManager: AgentManager,
  callerAgentId: string | undefined,
): void {
  const broker =
    options.computerUseBroker ?? getFallbackComputerUseBroker(agentManager, options.logger);
  registerComputerUseTools({
    registerTool,
    broker,
    resolveRegistry: () => options.executionNodes?.() ?? null,
    resolveScope: () => {
      if (!callerAgentId) return null;
      const managed = agentManager.getAgent(callerAgentId);
      if (!managed) return null;
      return {
        agentId: callerAgentId,
        workspaceId: managed.workspaceId,
        computerUseEnabled: managed.config.featureValues?.[COMPUTER_USE_FEATURE_ID] === true,
        attachedNodeIds: managed.config.attachedNodeIds ?? [],
        attachedNodeFingerprints: managed.config.attachedNodeFingerprints,
        primaryNodeId: managed.config.primaryNodeId,
      };
    },
    ...(callerAgentId
      ? {
          pinNodeOnFirstUse: (nodeId: string, readFingerprint: () => Promise<string | null>) =>
            agentManager.pinAttachedNodeOnFirstUse(callerAgentId, nodeId, readFingerprint),
        }
      : {}),
  });
}

import { AgentJournalEntrySchema } from "@getpaseo/protocol/agent-journal";
import { AgentQuestionSchema } from "@getpaseo/protocol/agent-questions";
import { AgentGoalStateSchema } from "@getpaseo/protocol/agent-goals";
import { findMountedWindowStart } from "@/agent-stream/history-window";
import { z } from "zod";
import { AgentTaskItemSchema } from "@getpaseo/protocol/task-checklist";
import { UsageLimitHoldSchema, WorkspaceQuotaHoldSchema } from "@getpaseo/protocol/usage-limit";
import {
  AgentStatusSchema,
  CompactionInspectionSchema,
  AgentTimelineItemPayloadSchema,
  WorkspaceGitHubRuntimePayloadSchema,
  WorkspaceProjectMembershipSchema,
  WorkspaceFactoryMembershipSchema,
  ProjectSystemMarkerSchema,
  WorkspaceSystemMembershipSchema,
} from "@getpaseo/protocol/validation/embedded";
import { AgentProviderSchema } from "@getpaseo/protocol/provider-manifest";
import type { PluginTimelineData } from "@getpaseo/plugin";
import { hostQuestionLists } from "@/open-questions/held-answers";
import {
  normalizeWorkspaceDescriptor,
  type Agent,
  type AgentTimelineCursorState,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import {
  isUnreconciledLocalUserMessage,
  type AgentToolCallData,
  type AssistantMessageItem,
  type StreamItem,
} from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";

export const REPLICA_ROW_SCHEMA_VERSION = 1;
const MAX_TIMELINE_ITEMS = 50;

export interface DirectoryCursor {
  generation: string;
  afterSeq: number;
}

export interface DirectoryCheckpoint {
  projects?: DirectoryCursor;
  workspaces?: DirectoryCursor;
  agents?: DirectoryCursor;
}

export interface CachedTimeline {
  agentId: string;
  items: StreamItem[];
  range: AgentTimelineCursorState | null;
  hasOlder: boolean;
}

const IsoDateSchema = z.iso.datetime();
const RowSchemaVersionField = z.number().int().positive().optional();

const TimelinePositionSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
});
const PluginTimelineDataSchema: z.ZodType<PluginTimelineData> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(PluginTimelineDataSchema),
    z.record(z.string(), PluginTimelineDataSchema),
  ]),
);

const TimelineItemBaseShape = {
  id: z.string(),
  timelineCursor: TimelinePositionSchema.optional(),
  // COMPAT(active-turn-membership): absent on caches written before turn membership.
  turnId: z.string().optional(),
  timestamp: IsoDateSchema,
};

const TodoEntrySchema = z.strictObject({
  text: z.string(),
  completed: z.boolean(),
  id: z.string().optional(),
  status: z.enum(["pending", "in_progress", "review", "blocked", "completed"]).optional(),
  activeForm: z.string().optional(),
});

const TaskActivitySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("created"), count: z.number().int().nonnegative() }),
  z.strictObject({
    type: z.enum(["added", "started", "completed"]),
    task: z.string(),
  }),
]);

const ProfileSwitchEndpointSchema = z.strictObject({
  provider: z.string(),
  model: z.string().nullable().optional(),
  profileId: z.string().optional(),
  profileName: z.string().optional(),
});

export const StoredTimelineItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("user_message"),
    intent: z.literal("goal").optional(),
    clientMessageId: z.string().optional(),
    messageId: z.string().optional(),
    text: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("assistant_message"),
    messageId: z.string().optional(),
    model: z.string().optional(),
    text: z.string(),
    // Reject old caches containing display fragments; refetch the complete source text.
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("thought"),
    text: z.string(),
    status: z.enum(["loading", "ready"]),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("todo_list"),
    provider: AgentProviderSchema,
    items: z.array(TodoEntrySchema),
    activity: TaskActivitySchema,
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("notification"),
    sourceType: z.enum(["error", "notification"]),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("compaction"),
    status: z.enum(["loading", "completed"]),
    trigger: z.enum(["auto", "manual"]).optional(),
    preTokens: z.number().nonnegative().optional(),
    compactionId: z.string().optional(),
    inspection: CompactionInspectionSchema.optional(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("profile_switch"),
    switchId: z.string(),
    reason: z.enum(["manual", "quota", "auto"]),
    from: ProfileSwitchEndpointSchema,
    to: ProfileSwitchEndpointSchema,
    carriedContextChars: z.number().nonnegative(),
    nativeSession: z.boolean().optional(),
    carryAbandoned: z.boolean().optional(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("tool_call"),
    provider: AgentProviderSchema,
    item: AgentTimelineItemPayloadSchema.refine((item) => item.type === "tool_call"),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("plugin"),
    pluginId: z.string(),
    pluginItemId: z.string(),
    itemKind: z.string(),
    version: z.number().int().positive(),
    data: PluginTimelineDataSchema,
  }),
]);

const AgentCapabilitiesSchema = z.strictObject({
  supportsGoals: z.boolean().optional(),
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsSessionListing: z.boolean().optional(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
  supportsRewindConversation: z.boolean().optional(),
  supportsRewindFiles: z.boolean().optional(),
  supportsRewindBoth: z.boolean().optional(),
});

const StoredProjectCheckoutSchema = z.union([
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(false),
    currentBranch: z.null(),
    remoteUrl: z.null(),
    worktreeRoot: z.null(),
    isPaseoOwnedWorktree: z.literal(false),
    mainRepoRoot: z.null(),
  }),
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(true),
    currentBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
    worktreeRoot: z.string(),
    isPaseoOwnedWorktree: z.literal(false),
    mainRepoRoot: z.string().nullable(),
  }),
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(true),
    currentBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
    worktreeRoot: z.string(),
    isPaseoOwnedWorktree: z.literal(true),
    mainRepoRoot: z.string(),
  }),
]);

const StoredProjectPlacementSchema = z.strictObject({
  projectKey: z.string(),
  projectName: z.string(),
  workspaceName: z.string().nullable().optional(),
  checkout: StoredProjectCheckoutSchema,
});

const StoredAgentUsageSchema = z.object({
  sessionTokens: z.number().optional(),
  inputTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalCostUsd: z.number().optional(),
  estimatedCostUsd: z.number().optional(),
  contextWindowMaxTokens: z.number().optional(),
  contextWindowUsedTokens: z.number().optional(),
});

const StoredRuntimeInfoSchema = z.object({
  provider: AgentProviderSchema,
  sessionId: z.string().nullable(),
  model: z.string().nullable().optional(),
  modeId: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
});

// Every field serializeAgent writes must be listed here. A field that is written but not listed
// rejects the row on the next load, and one rejected row makes the app fetch the whole thread list
// again. The serializers assign each field by name so the compiler rejects one missing here.
const StoredAgentSnapshotSchema = z.strictObject({
  tasks: z.array(AgentTaskItemSchema).optional(),
  journal: z.array(AgentJournalEntrySchema).optional(),
  questions: z.array(AgentQuestionSchema).optional(),
  triageQuestions: z.array(AgentQuestionSchema).optional(),
  goalState: AgentGoalStateSchema.optional(),
  id: z.string(),
  provider: AgentProviderSchema,
  providerUnavailable: z.boolean().optional(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable().optional(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema,
  lastUserMessageAt: IsoDateSchema.nullable(),
  status: AgentStatusSchema,
  activeTurn: z
    .strictObject({
      turnId: z.string(),
      startedAt: IsoDateSchema.nullable(),
    })
    .nullable()
    .optional(),
  capabilities: AgentCapabilitiesSchema,
  currentModeId: z.string().nullable(),
  availableModes: z.array(z.never()).max(0),
  pendingPermissions: z.array(z.never()).max(0),
  persistence: z.null(),
  lastError: z.string().optional(),
  lastUsage: StoredAgentUsageSchema.optional(),
  runtimeInfo: StoredRuntimeInfoSchema.optional(),
  profile: z.object({ id: z.string(), name: z.string() }).optional(),
  quotaPausedAt: z.string().optional(),
  usageLimitHold: UsageLimitHoldSchema.optional(),
  importHold: z
    .object({
      since: z.string(),
      liftedAt: z.string().optional(),
      source: z.string().optional(),
    })
    .optional(),
  deleteCheckOff: z.boolean().optional(),
  failedCarrySwitchId: z.string().optional(),
  historyLookup: z
    .object({
      switchId: z.string(),
      scope: z.string(),
      declinedBefore: z.boolean().optional(),
      crossedVendor: z.boolean().optional(),
      boundarySwitchId: z.string().optional(),
      withheldReason: z.string().optional(),
    })
    .optional(),
  hosted: z.boolean().optional(),
  // Require the creator so older rows, which lost it, are fetched once more. Without it a worker's
  // approval would be shown as one the owner has to answer.
  createdByAgentId: z.string().nullable(),
  permissionWatchedByCreator: z.boolean().optional(),
  // `quietSince` is left out: by the time a cache is read, the thread may be working again. See
  // `wasQuiet`.
  stopSeenByParentAt: z.string().optional(),
  stopHandledByParentAt: z.string().optional(),
  resultSummary: z.string().optional(),
  nodePolicy: z.object({ independent: z.boolean(), shareWithWorkers: z.boolean() }).optional(),
  attachedNodeIds: z.array(z.string()).optional(),
  primaryNodeId: z.string().optional(),
  hostExcluded: z.boolean().optional(),
  mismatchedNodeIds: z.array(z.string()).optional(),
  title: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  attentionTimestamp: IsoDateSchema.nullable().optional(),
  archivedAt: IsoDateSchema.nullable().optional(),
  finishedHelperSince: z.string().optional(),
  queuedMessageCount: z.number().int().nonnegative().optional(),
  activeProviderSubagentCount: z.number().int().nonnegative().optional(),
});

export const StoredAgentSchema = z.strictObject({
  v: RowSchemaVersionField,
  snapshot: StoredAgentSnapshotSchema,
  turn: z
    .discriminatedUnion("phase", [
      z.strictObject({ phase: z.literal("idle") }),
      z.strictObject({
        phase: z.literal("open"),
        turnId: z.string().nullable(),
        startedAt: IsoDateSchema.nullable(),
      }),
    ])
    .optional(),
  projectPlacement: StoredProjectPlacementSchema.nullable(),
  lastActivityAt: IsoDateSchema,
  isSummary: z.boolean().optional(),
  // The requests themselves are not saved: they hold whole commands, and an answered one could be
  // shown again. A thread that had one makes the next load fetch the full list, see readDirectory.
  hasOpenApproval: z.boolean().optional(),
  // Saved instead of `quietSince`, and leads to a full fetch in the same way. Required so older rows,
  // which lost what the Host says for a thread's starter, are fetched once more.
  wasQuiet: z.boolean(),
});

const WorkspaceScriptSchema = z.strictObject({
  scriptName: z.string(),
  type: z.enum(["script", "service"]),
  hostname: z.string(),
  port: z.number().int().positive().nullable(),
  localProxyUrl: z.string().nullable().optional(),
  publicProxyUrl: z.string().nullable().optional(),
  proxyUrl: z.string().nullable(),
  lifecycle: z.enum(["running", "stopped"]),
  health: z.enum(["healthy", "unhealthy"]).nullable(),
  exitCode: z.number().nullable(),
  terminalId: z.string().nullable(),
});

const WorkspaceGitRuntimeSchema = z
  .strictObject({
    currentBranch: z.string().nullable().optional(),
    remoteUrl: z.string().nullable().optional(),
    isPaseoOwnedWorktree: z.boolean().optional(),
    isDirty: z.boolean().nullable().optional(),
    aheadBehind: z.strictObject({ ahead: z.number(), behind: z.number() }).nullable().optional(),
    aheadOfOrigin: z.number().nullable().optional(),
    behindOfOrigin: z.number().nullable().optional(),
  })
  .nullable()
  .optional();

const StoredProjectColorSchema = z.strictObject({
  name: z.string().nullable(),
  chosen: z.boolean(),
});

export const StoredWorkspaceSchema = z.strictObject({
  v: RowSchemaVersionField,
  // Require both keys: a cursor without these values would preserve the wrong sort on reconnect.
  createdAt: IsoDateSchema.nullable(),
  lastUserMessageAt: IsoDateSchema.nullable(),
  id: z.string(),
  projectId: z.string(),
  projectMembership: WorkspaceProjectMembershipSchema.nullable().optional(),
  factoryMembership: WorkspaceFactoryMembershipSchema.optional(),
  projectSystem: ProjectSystemMarkerSchema.optional(),
  systemMembership: WorkspaceSystemMembershipSchema.optional(),
  // COMPAT(workspaceStanding): rows cached before 2026-12-23 carry it. Accept and ignore it so an app
  // update keeps the cached sidebar; remove after 2027-06-23.
  standing: z.boolean().optional(),
  // Require protection so older lossy rows invalidate only the workspace cursor.
  protected: z.boolean(),
  projectDisplayName: z.string(),
  projectCustomName: z.string().nullable(),
  projectCustomIconRevision: z.string().nullable(),
  // Require persisted badge colour so older lossy rows that dropped it invalidate only the
  // workspace cursor once and refetch daemon colours instead of staying stuck on fallback hashes.
  projectColor: StoredProjectColorSchema.nullable(),
  projectRootPath: z.string(),
  workspaceDirectory: z.string(),
  worktreeSlug: z.string().optional(),
  projectKind: z.enum(["git", "non_git", "directory"]),
  workspaceKind: z.enum(["directory", "local_checkout", "checkout", "worktree"]),
  // Require the flag so older rows that lost background visibility invalidate the workspace cursor.
  background: z.boolean(),
  name: z.string(),
  title: z.string().nullable(),
  pinnedAt: z.string().nullable(),
  // Optional because entries written before labels existed have none. A cached workspace that
  // dropped them painted its row without its chips and stayed that way: the directory cursor is
  // current on reconnect, so the daemon has nothing newer to send back.
  labels: z.array(z.string()).optional(),
  quotaHold: WorkspaceQuotaHoldSchema.nullable().optional(),
  // Require the flag so older rows, which lost it, are fetched once more. Without it a workspace with
  // a finished terminal could read Idle.
  terminalFinished: z.boolean(),
  status: z.enum(["needs_input", "failed", "running", "attention", "done"]),
  statusEnteredAt: IsoDateSchema.nullable(),
  activityAt: z.null(),
  archivingAt: z.string().nullable(),
  diffStat: z.strictObject({ additions: z.number(), deletions: z.number() }).nullable(),
  scripts: z.array(WorkspaceScriptSchema),
  gitRuntime: WorkspaceGitRuntimeSchema,
  githubRuntime: WorkspaceGitHubRuntimePayloadSchema,
  forge: z.string().optional(),
});

export const StoredProjectSchema = z.strictObject({
  v: RowSchemaVersionField,
  projectId: z.string(),
  projectKey: z.string().optional(),
  projectDisplayName: z.string(),
  projectCustomName: z.string().nullable(),
  projectCustomIconRevision: z.string().nullable(),
  // Require persisted badge colour so older lossy project rows invalidate only the project cursor.
  projectColor: StoredProjectColorSchema.nullable(),
  projectIconRevision: z.string().optional(),
  projectRootPath: z.string(),
  projectKind: z.enum(["git", "non_git", "directory"]),
});

export const StoredTimelineSchema = z.strictObject({
  v: RowSchemaVersionField,
  agentId: z.string(),
  items: z.array(StoredTimelineItemSchema),
  range: z
    .strictObject({
      epoch: z.string(),
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
    })
    .nullable(),
  hasOlder: z.boolean(),
});

const DirectoryCursorSchema = z.strictObject({
  generation: z.string(),
  afterSeq: z.number().int().nonnegative(),
});

const DirectoryCheckpointSchema = z.strictObject({
  projects: DirectoryCursorSchema.optional(),
  workspaces: DirectoryCursorSchema.optional(),
  agents: DirectoryCursorSchema.optional(),
});

// Old checkpoints could describe a baseline that an overlapping refresh had discarded.
// Revalidate directory contents once without evicting cached rows or timelines.
export const StoredDirectoryCheckpointSchema = z.strictObject({
  v: RowSchemaVersionField,
  version: z.literal(1),
  cursors: DirectoryCheckpointSchema,
});

export const replicaRowSchemasForTest = {
  agent: StoredAgentSchema,
  workspace: StoredWorkspaceSchema,
  project: StoredProjectSchema,
  timeline: StoredTimelineSchema,
  checkpoint: StoredDirectoryCheckpointSchema,
};

export type StoredAgent = z.infer<typeof StoredAgentSchema>;
export type StoredTimeline = z.infer<typeof StoredTimelineSchema>;
export type StoredTimelineItem = z.infer<typeof StoredTimelineItemSchema>;
export type StoredToolCall = Extract<StoredTimelineItem, { kind: "tool_call" }>["item"];
export type StoredWorkspace = z.infer<typeof StoredWorkspaceSchema>;
export type StoredProject = z.infer<typeof StoredProjectSchema>;
export type StoredDirectoryCheckpoint = z.infer<typeof StoredDirectoryCheckpointSchema>;

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isIsoDateString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 20 &&
    value.charCodeAt(4) === 45 &&
    value.charCodeAt(10) === 84 &&
    !Number.isNaN(Date.parse(value))
  );
}

function isNullableIsoDateString(value: unknown): value is string | null {
  return value === null || isIsoDateString(value);
}

function isStoredProjectColor(value: unknown): boolean {
  return (
    value === null ||
    (isPlainObject(value) && isNullableString(value.name) && typeof value.chosen === "boolean")
  );
}

function isDirectoryCursor(value: unknown): value is DirectoryCursor {
  return (
    isPlainObject(value) &&
    typeof value.generation === "string" &&
    typeof value.afterSeq === "number" &&
    Number.isInteger(value.afterSeq) &&
    value.afterSeq >= 0
  );
}

const PROJECT_KINDS = new Set(["git", "non_git", "directory"]);
const WORKSPACE_KINDS = new Set(["directory", "local_checkout", "checkout", "worktree"]);
const WORKSPACE_STATUSES = new Set(["needs_input", "failed", "running", "attention", "done"]);
const NOTIFICATION_SOURCES = new Set(["error", "notification"]);
const NOTIFICATION_LEVELS = new Set(["info", "warning", "error"]);
const PROFILE_SWITCH_REASONS = new Set(["manual", "quota", "auto"]);
const AGENT_REQUIRED_STRINGS = ["id", "provider", "cwd", "status"] as const;
const AGENT_NULLABLE_STRINGS = ["model", "currentModeId", "title", "createdByAgentId"] as const;
const AGENT_OPTIONAL_ARRAYS = ["tasks", "journal", "questions", "triageQuestions"] as const;
const AGENT_REQUIRED_CAPABILITIES = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
] as const;
const WORKSPACE_REQUIRED_STRINGS = [
  "id",
  "projectId",
  "projectDisplayName",
  "projectRootPath",
  "workspaceDirectory",
  "name",
] as const;
const WORKSPACE_REQUIRED_BOOLEANS = ["protected", "background", "terminalFinished"] as const;
const WORKSPACE_NULLABLE_DATES = ["createdAt", "lastUserMessageAt", "statusEnteredAt"] as const;
const WORKSPACE_NULLABLE_STRINGS = [
  "title",
  "pinnedAt",
  "archivingAt",
  "projectCustomName",
  "projectCustomIconRevision",
] as const;

function hasAllStrings(record: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (typeof record[key] !== "string") return false;
  }
  return true;
}

function hasAllBooleans(record: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (typeof record[key] !== "boolean") return false;
  }
  return true;
}

function hasAllNullableStrings(record: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (!isNullableString(record[key])) return false;
  }
  return true;
}

function hasAllNullableIsoDates(record: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (!isNullableIsoDateString(record[key])) return false;
  }
  return true;
}

function hasOptionalArrays(record: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (record[key] !== undefined && !Array.isArray(record[key])) return false;
  }
  return true;
}

function isValidTimelineCursor(value: unknown): boolean {
  return (
    value === undefined ||
    (isPlainObject(value) &&
      typeof value.epoch === "string" &&
      typeof value.seq === "number" &&
      Number.isInteger(value.seq) &&
      value.seq >= 0)
  );
}

const TIMELINE_KIND_GUARDS: Record<string, (value: Record<string, unknown>) => boolean> = {
  user_message: (value) => typeof value.text === "string",
  assistant_message: (value) =>
    typeof value.text === "string" && !("blockGroupId" in value) && !("blockIndex" in value),
  thought: (value) =>
    typeof value.text === "string" && (value.status === "loading" || value.status === "ready"),
  todo_list: (value) =>
    typeof value.provider === "string" &&
    Array.isArray(value.items) &&
    isPlainObject(value.activity),
  notification: (value) =>
    typeof value.message === "string" &&
    typeof value.sourceType === "string" &&
    NOTIFICATION_SOURCES.has(value.sourceType) &&
    typeof value.level === "string" &&
    NOTIFICATION_LEVELS.has(value.level),
  compaction: (value) => value.status === "loading" || value.status === "completed",
  profile_switch: (value) =>
    typeof value.switchId === "string" &&
    typeof value.reason === "string" &&
    PROFILE_SWITCH_REASONS.has(value.reason) &&
    isPlainObject(value.from) &&
    isPlainObject(value.to) &&
    typeof value.carriedContextChars === "number" &&
    value.carriedContextChars >= 0,
  tool_call: (value) =>
    typeof value.provider === "string" &&
    isPlainObject(value.item) &&
    value.item.type === "tool_call" &&
    typeof value.item.callId === "string" &&
    typeof value.item.name === "string" &&
    typeof value.item.status === "string",
  plugin: (value) =>
    typeof value.pluginId === "string" &&
    typeof value.pluginItemId === "string" &&
    typeof value.itemKind === "string" &&
    typeof value.version === "number" &&
    Number.isInteger(value.version) &&
    value.version > 0 &&
    "data" in value,
};

export function isTrustedStoredTimelineItem(value: unknown): value is StoredTimelineItem {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !isIsoDateString(value.timestamp)) return false;
  if (value.turnId !== undefined && typeof value.turnId !== "string") return false;
  if (!isValidTimelineCursor(value.timelineCursor)) return false;
  if (typeof value.kind !== "string") return false;
  const guard = Object.hasOwn(TIMELINE_KIND_GUARDS, value.kind)
    ? TIMELINE_KIND_GUARDS[value.kind]
    : undefined;
  return guard ? guard(value) : false;
}

function isValidProjectPlacement(value: unknown): boolean {
  if (value === null) return true;
  return (
    isPlainObject(value) &&
    typeof value.projectKey === "string" &&
    typeof value.projectName === "string" &&
    isPlainObject(value.checkout) &&
    typeof value.checkout.cwd === "string" &&
    typeof value.checkout.isGit === "boolean"
  );
}

function isValidStoredTurn(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  if (value.phase === "idle") return true;
  return (
    value.phase === "open" &&
    isNullableString(value.turnId) &&
    isNullableIsoDateString(value.startedAt)
  );
}

function isValidActiveTurn(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    isPlainObject(value) &&
    typeof value.turnId === "string" &&
    isNullableIsoDateString(value.startedAt)
  );
}

function isValidStoredAgentSnapshot(snapshot: unknown): boolean {
  if (!isPlainObject(snapshot)) return false;
  if (
    !hasAllStrings(snapshot, AGENT_REQUIRED_STRINGS) ||
    !hasAllNullableStrings(snapshot, AGENT_NULLABLE_STRINGS) ||
    !isIsoDateString(snapshot.createdAt) ||
    !isIsoDateString(snapshot.updatedAt) ||
    !isNullableIsoDateString(snapshot.lastUserMessageAt) ||
    snapshot.persistence !== null ||
    !Array.isArray(snapshot.availableModes) ||
    snapshot.availableModes.length !== 0 ||
    !Array.isArray(snapshot.pendingPermissions) ||
    snapshot.pendingPermissions.length !== 0 ||
    !isPlainObject(snapshot.labels)
  ) {
    return false;
  }
  if (
    !isPlainObject(snapshot.capabilities) ||
    !hasAllBooleans(snapshot.capabilities, AGENT_REQUIRED_CAPABILITIES)
  ) {
    return false;
  }
  if (!hasOptionalArrays(snapshot, AGENT_OPTIONAL_ARRAYS)) return false;
  if (snapshot.archivedAt !== undefined && !isNullableIsoDateString(snapshot.archivedAt)) {
    return false;
  }
  if (
    snapshot.attentionTimestamp !== undefined &&
    !isNullableIsoDateString(snapshot.attentionTimestamp)
  ) {
    return false;
  }
  return isValidActiveTurn(snapshot.activeTurn);
}

export function isTrustedStoredAgent(value: unknown): value is StoredAgent {
  if (!isPlainObject(value) || value.v !== REPLICA_ROW_SCHEMA_VERSION) return false;
  if (!isIsoDateString(value.lastActivityAt) || typeof value.wasQuiet !== "boolean") return false;
  if (value.hasOpenApproval !== undefined && typeof value.hasOpenApproval !== "boolean") {
    return false;
  }
  if (value.isSummary !== undefined && typeof value.isSummary !== "boolean") return false;
  return (
    isValidProjectPlacement(value.projectPlacement) &&
    isValidStoredTurn(value.turn) &&
    isValidStoredAgentSnapshot(value.snapshot)
  );
}

function isValidDiffStat(value: unknown): boolean {
  if (value === null) return true;
  return (
    isPlainObject(value) &&
    typeof value.additions === "number" &&
    typeof value.deletions === "number"
  );
}

export function isTrustedStoredWorkspace(value: unknown): value is StoredWorkspace {
  if (!isPlainObject(value) || value.v !== REPLICA_ROW_SCHEMA_VERSION) return false;
  if (
    !hasAllStrings(value, WORKSPACE_REQUIRED_STRINGS) ||
    !hasAllBooleans(value, WORKSPACE_REQUIRED_BOOLEANS) ||
    !hasAllNullableIsoDates(value, WORKSPACE_NULLABLE_DATES) ||
    !hasAllNullableStrings(value, WORKSPACE_NULLABLE_STRINGS) ||
    value.activityAt !== null ||
    !Array.isArray(value.scripts) ||
    !isStoredProjectColor(value.projectColor)
  ) {
    return false;
  }
  if (
    typeof value.projectKind !== "string" ||
    !PROJECT_KINDS.has(value.projectKind) ||
    typeof value.workspaceKind !== "string" ||
    !WORKSPACE_KINDS.has(value.workspaceKind) ||
    typeof value.status !== "string" ||
    !WORKSPACE_STATUSES.has(value.status)
  ) {
    return false;
  }
  if (!isValidDiffStat(value.diffStat)) return false;
  return value.labels === undefined || Array.isArray(value.labels);
}

export function isTrustedStoredProject(value: unknown): value is StoredProject {
  if (!isPlainObject(value) || value.v !== REPLICA_ROW_SCHEMA_VERSION) return false;
  return (
    typeof value.projectId === "string" &&
    typeof value.projectDisplayName === "string" &&
    typeof value.projectRootPath === "string" &&
    (value.projectKind === "git" ||
      value.projectKind === "non_git" ||
      value.projectKind === "directory") &&
    isNullableString(value.projectCustomName) &&
    isNullableString(value.projectCustomIconRevision) &&
    isStoredProjectColor(value.projectColor)
  );
}

export function isTrustedStoredTimeline(value: unknown): value is StoredTimeline {
  if (!isPlainObject(value) || value.v !== REPLICA_ROW_SCHEMA_VERSION) return false;
  if (typeof value.agentId !== "string" || typeof value.hasOlder !== "boolean") return false;
  if (value.range !== null) {
    if (
      !isPlainObject(value.range) ||
      typeof value.range.epoch !== "string" ||
      typeof value.range.startSeq !== "number" ||
      !Number.isInteger(value.range.startSeq) ||
      value.range.startSeq < 0 ||
      typeof value.range.endSeq !== "number" ||
      !Number.isInteger(value.range.endSeq) ||
      value.range.endSeq < 0
    ) {
      return false;
    }
  }
  return Array.isArray(value.items) && value.items.every(isTrustedStoredTimelineItem);
}

export function isTrustedStoredDirectoryCheckpoint(
  value: unknown,
): value is StoredDirectoryCheckpoint {
  if (
    !isPlainObject(value) ||
    value.v !== REPLICA_ROW_SCHEMA_VERSION ||
    value.version !== 1 ||
    !isPlainObject(value.cursors)
  ) {
    return false;
  }
  for (const [key, cursor] of Object.entries(value.cursors)) {
    if (key !== "projects" && key !== "workspaces" && key !== "agents") return false;
    if (cursor !== undefined && !isDirectoryCursor(cursor)) return false;
  }
  return true;
}

export function parseJsonPayload(payload: string): unknown {
  return JSON.parse(payload);
}

/**
 * Parses a persisted JSON payload, skipping deep Zod validation on current-version rows that pass
 * a cheap structural check. Falls back seamlessly to full Zod validation when the version is
 * missing/mismatched, the structural check fails, or hydration throws.
 */
export function parseAndHydrateRow<Stored, Out>(
  schema: z.ZodType<Stored>,
  payload: string,
  fastCheck: (value: unknown) => value is Stored,
  hydrate: (stored: Stored) => Out,
): Out {
  const raw = parseJsonPayload(payload);
  if (fastCheck(raw)) {
    try {
      return hydrate(raw);
    } catch {
      // Fall through to full Zod validation if trusted-path hydration throws.
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid replica row payload");
  return hydrate(parsed.data);
}

export function serializeDirectoryCheckpoint(
  cursors: DirectoryCheckpoint,
): StoredDirectoryCheckpoint {
  return { v: REPLICA_ROW_SCHEMA_VERSION, version: 1 as const, cursors };
}

export function deserializeDirectoryCheckpoint(payload: string): DirectoryCheckpoint {
  return parseAndHydrateRow(
    StoredDirectoryCheckpointSchema,
    payload,
    isTrustedStoredDirectoryCheckpoint,
    (stored) => stored.cursors,
  );
}

export function deserializeTimeline(stored: StoredTimeline | null): CachedTimeline | null {
  if (!stored) {
    return null;
  }
  return {
    agentId: stored.agentId,
    items: stored.items.map(deserializeTimelineItem),
    range: stored.range,
    hasOlder: stored.hasOlder,
  };
}

function timelineBase(item: StreamItem) {
  return {
    id: item.id,
    ...(item.timelineCursor ? { timelineCursor: item.timelineCursor } : {}),
    ...(item.turnId ? { turnId: item.turnId } : {}),
    timestamp: item.timestamp.toISOString(),
  };
}

function serializeAgentToolCall(data: AgentToolCallData): StoredToolCall {
  const base = {
    type: "tool_call" as const,
    callId: data.callId,
    name: data.name,
    detail: data.detail,
    ...(data.metadata ? { metadata: data.metadata } : {}),
    ...(data.agentMessage ? { agentMessage: data.agentMessage } : {}),
  };
  switch (data.status) {
    case "running":
    case "completed":
    case "canceled":
      return { ...base, status: data.status, error: null };
    case "failed":
      return { ...base, status: data.status, error: data.error };
  }
}

function assistantMessageMetadata(item: Pick<AssistantMessageItem, "messageId" | "model">) {
  return {
    ...(item.messageId ? { messageId: item.messageId } : {}),
    ...(item.model ? { model: item.model } : {}),
  };
}

export function serializeTimelineItem(item: StreamItem): StoredTimelineItem | null {
  const base = timelineBase(item);
  switch (item.kind) {
    case "user_message":
      return {
        ...base,
        kind: item.kind,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.intent ? { intent: item.intent } : {}),
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
      };
    case "assistant_message":
      return {
        ...base,
        kind: item.kind,
        ...assistantMessageMetadata(item),
        text: item.text,
      };
    case "thought":
      return { ...base, kind: item.kind, text: item.text, status: item.status };
    case "todo_list":
      return {
        ...base,
        kind: item.kind,
        provider: item.provider,
        items: item.items,
        activity: item.activity,
      };
    case "notification":
      return {
        ...base,
        kind: item.kind,
        sourceType: item.sourceType,
        level: item.level,
        message: item.message,
      };
    case "compaction":
      return {
        ...base,
        kind: item.kind,
        status: item.status,
        ...(item.trigger ? { trigger: item.trigger } : {}),
        ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
        ...(item.compactionId !== undefined ? { compactionId: item.compactionId } : {}),
        ...(item.inspection !== undefined ? { inspection: item.inspection } : {}),
      };
    case "profile_switch":
      return {
        ...base,
        kind: item.kind,
        switchId: item.switchId,
        reason: item.reason,
        from: item.from,
        to: item.to,
        carriedContextChars: item.carriedContextChars,
        ...(item.nativeSession ? { nativeSession: true } : {}),
        carryAbandoned: item.carryAbandoned,
      };
    case "tool_call":
      if (item.payload.source !== "agent") return null;
      return {
        ...base,
        kind: item.kind,
        provider: item.payload.data.provider,
        item: serializeAgentToolCall(item.payload.data),
      };
    case "plugin":
      return {
        ...base,
        kind: item.kind,
        pluginId: item.pluginId,
        pluginItemId: item.pluginItemId,
        itemKind: item.itemKind,
        version: item.version,
        data: item.data,
      };
  }
}

export function deserializeTimelineItem(item: StoredTimelineItem): StreamItem {
  if (item.kind === "plugin") {
    return {
      id: item.id,
      ...(item.timelineCursor ? { timelineCursor: item.timelineCursor } : {}),
      ...(item.turnId ? { turnId: item.turnId } : {}),
      timestamp: new Date(item.timestamp),
      kind: item.kind,
      pluginId: item.pluginId,
      pluginItemId: item.pluginItemId,
      itemKind: item.itemKind,
      version: item.version,
      data: item.data,
    };
  }
  if (item.kind === "profile_switch") {
    return {
      id: item.id,
      ...(item.timelineCursor ? { timelineCursor: item.timelineCursor } : {}),
      ...(item.turnId ? { turnId: item.turnId } : {}),
      timestamp: new Date(item.timestamp),
      kind: item.kind,
      switchId: item.switchId,
      reason: item.reason,
      from: item.from,
      to: item.to,
      carriedContextChars: item.carriedContextChars,
      ...(item.nativeSession ? { nativeSession: true } : {}),
      carryAbandoned: item.carryAbandoned,
    };
  }
  return deserializeBuiltinTimelineItem(item);
}

function builtinTimelineBase(item: StoredTimelineItem) {
  return {
    id: item.id,
    ...(item.timelineCursor ? { timelineCursor: item.timelineCursor } : {}),
    ...(item.turnId ? { turnId: item.turnId } : {}),
    timestamp: new Date(item.timestamp),
  };
}

function deserializeBuiltinTimelineItem(
  item: Exclude<StoredTimelineItem, { kind: "plugin" | "profile_switch" }>,
): StreamItem {
  const base = builtinTimelineBase(item);
  switch (item.kind) {
    case "user_message":
      return {
        ...base,
        kind: item.kind,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.intent ? { intent: item.intent } : {}),
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
      };
    case "assistant_message":
      return {
        ...base,
        kind: item.kind,
        ...assistantMessageMetadata(item),
        text: item.text,
      };
    case "thought":
      return { ...base, kind: item.kind, text: item.text, status: item.status };
    case "todo_list":
      return {
        ...base,
        kind: item.kind,
        provider: item.provider,
        items: item.items,
        activity: item.activity,
      };
    case "notification":
      return {
        ...base,
        kind: item.kind,
        sourceType: item.sourceType,
        level: item.level,
        message: item.message,
      };
    case "compaction":
      return {
        ...base,
        kind: item.kind,
        status: item.status,
        ...(item.trigger ? { trigger: item.trigger } : {}),
        ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
        ...(item.compactionId !== undefined ? { compactionId: item.compactionId } : {}),
        ...(item.inspection !== undefined ? { inspection: item.inspection } : {}),
      };
    case "tool_call": {
      const tool = item.item;
      if (tool.type !== "tool_call") {
        throw new Error("Stored tool call contains a non-tool timeline item");
      }
      return {
        ...base,
        kind: item.kind,
        payload: {
          source: "agent",
          data: {
            provider: item.provider,
            callId: tool.callId,
            name: tool.name,
            status: tool.status,
            error: tool.error,
            detail: tool.detail,
            ...(tool.metadata ? { metadata: tool.metadata } : {}),
            ...(tool.agentMessage ? { agentMessage: tool.agentMessage } : {}),
          },
        },
      };
    }
  }
}

function serializeProjectPlacement(agent: Agent): StoredAgent["projectPlacement"] {
  return agent.projectPlacement ?? null;
}

function cachedGoalState(state: Agent["goalState"]): Agent["goalState"] {
  return state ? { status: "loading", goal: state.goal } : undefined;
}

function serializeAgentTurn(agent: Agent): NonNullable<StoredAgent["turn"]> {
  if (agent.turn.phase === "idle") return { phase: "idle" };
  return {
    phase: "open",
    turnId: agent.turn.turnId,
    startedAt: agent.turn.startedAt?.toISOString() ?? null,
  };
}

function serializeAgentCapabilities(capabilities: Agent["capabilities"]) {
  return {
    supportsGoals: capabilities.supportsGoals,
    supportsStreaming: capabilities.supportsStreaming,
    supportsSessionPersistence: capabilities.supportsSessionPersistence,
    ...(capabilities.supportsSessionListing !== undefined
      ? { supportsSessionListing: capabilities.supportsSessionListing }
      : {}),
    supportsDynamicModes: capabilities.supportsDynamicModes,
    supportsMcpServers: capabilities.supportsMcpServers,
    supportsReasoningStream: capabilities.supportsReasoningStream,
    supportsToolInvocations: capabilities.supportsToolInvocations,
    ...(capabilities.supportsRewindConversation !== undefined
      ? { supportsRewindConversation: capabilities.supportsRewindConversation }
      : {}),
    ...(capabilities.supportsRewindFiles !== undefined
      ? { supportsRewindFiles: capabilities.supportsRewindFiles }
      : {}),
    ...(capabilities.supportsRewindBoth !== undefined
      ? { supportsRewindBoth: capabilities.supportsRewindBoth }
      : {}),
  };
}

function serializeActiveTurn(turn: Agent["turn"]): StoredAgent["snapshot"]["activeTurn"] {
  if (turn.phase !== "open" || !turn.turnId) return undefined;
  return { turnId: turn.turnId, startedAt: turn.startedAt?.toISOString() ?? null };
}

function serializeRuntimeInfo(info: Agent["runtimeInfo"]): StoredAgent["snapshot"]["runtimeInfo"] {
  if (!info) return undefined;
  const { provider, sessionId, model, modeId, thinkingOptionId } = info;
  return { provider, sessionId, model, modeId, thinkingOptionId };
}

/** An empty text, an empty list and false are saved as an absent field. */
function presentOrAbsent<T extends string | boolean | readonly unknown[]>(
  value: T | null | undefined,
): T | undefined {
  if (!value || (Array.isArray(value) && value.length === 0)) return undefined;
  return value;
}

export function serializeAgent(agent: Agent): StoredAgent {
  // An answer still on its way is not saved: reopening the app must not show it as if it were.
  const { questions, triageQuestions } = hostQuestionLists(agent.serverId, agent.id, agent);
  const snapshot: StoredAgent["snapshot"] = {
    id: agent.id,
    provider: agent.provider,
    providerUnavailable: agent.providerUnavailable,
    cwd: agent.cwd,
    workspaceId: presentOrAbsent(agent.workspaceId),
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
    activeTurn: serializeActiveTurn(agent.turn),
    capabilities: serializeAgentCapabilities(agent.capabilities),
    currentModeId: agent.currentModeId,
    availableModes: [],
    pendingPermissions: [],
    goalState: cachedGoalState(agent.goalState),
    tasks: agent.tasks,
    ...(agent.taskHistoryCounts ? { taskHistoryCounts: agent.taskHistoryCounts } : {}),
    journal: agent.journal,
    questions,
    triageQuestions: presentOrAbsent(triageQuestions),
    persistence: null,
    lastError: presentOrAbsent(agent.lastError),
    lastUsage: agent.lastUsage,
    runtimeInfo: serializeRuntimeInfo(agent.runtimeInfo),
    profile: agent.profile,
    quotaPausedAt: agent.quotaPausedAt,
    usageLimitHold: agent.usageLimitHold,
    nodePolicy: agent.nodePolicy,
    attachedNodeIds: agent.attachedNodeIds,
    primaryNodeId: presentOrAbsent(agent.primaryNodeId),
    hostExcluded: presentOrAbsent(agent.hostExcluded),
    mismatchedNodeIds: presentOrAbsent(agent.mismatchedNodeIds),
    importHold: agent.importHold,
    deleteCheckOff: agent.deleteCheckOff,
    failedCarrySwitchId: agent.failedCarrySwitchId,
    historyLookup: agent.historyLookup,
    hosted: agent.hosted,
    createdByAgentId: agent.createdByAgentId ?? null,
    permissionWatchedByCreator: agent.permissionWatchedByCreator,
    stopSeenByParentAt: agent.stopSeenByParentAt,
    stopHandledByParentAt: agent.stopHandledByParentAt,
    resultSummary: agent.resultSummary,
    title: agent.title,
    labels: agent.labels,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
    archivedAt: agent.archivedAt?.toISOString() ?? null,
    finishedHelperSince: agent.finishedHelperSince,
    queuedMessageCount: agent.queuedMessageCount,
    activeProviderSubagentCount: agent.activeProviderSubagentCount,
  };
  return {
    v: REPLICA_ROW_SCHEMA_VERSION,
    snapshot,
    turn: serializeAgentTurn(agent),
    projectPlacement: serializeProjectPlacement(agent),
    lastActivityAt: agent.lastActivityAt.toISOString(),
    isSummary: presentOrAbsent(agent.isSummary),
    hasOpenApproval: (agent.pendingPermissions.length > 0 && !agent.archivedAt) || undefined,
    wasQuiet: Boolean(agent.quietSince) && !agent.archivedAt,
  };
}

export function deserializeAgent(serverId: string, stored: StoredAgent): Agent {
  const normalized = normalizeAgentSnapshot(stored.snapshot, serverId, {
    summary: stored.isSummary === true,
  });
  let turn = normalized.turn;
  if (stored.turn?.phase === "idle") turn = { phase: "idle", cancellationRequestId: null };
  if (stored.turn?.phase === "open") {
    turn = {
      phase: "open",
      turnId: stored.turn.turnId,
      startedAt: stored.turn.startedAt ? new Date(stored.turn.startedAt) : null,
      cancellationRequestId: null,
    };
  }
  return {
    ...normalized,
    turn,
    lastActivityAt: new Date(stored.lastActivityAt),
    projectPlacement: stored.projectPlacement,
  };
}

export function restoreWorkspace(stored: StoredWorkspace): WorkspaceDescriptor {
  return normalizeWorkspaceDescriptor({ ...stored, createdAt: stored.createdAt ?? undefined });
}

export function serializeWorkspace(workspace: WorkspaceDescriptor): StoredWorkspace {
  return {
    v: REPLICA_ROW_SCHEMA_VERSION,
    createdAt: workspace.createdAt?.toISOString() ?? null,
    lastUserMessageAt: workspace.lastUserMessageAt?.toISOString() ?? null,
    id: workspace.id,
    projectId: workspace.projectId,
    projectMembership: workspace.projectMembership,
    factoryMembership: workspace.factoryMembership,
    projectSystem: workspace.projectSystem,
    systemMembership: workspace.systemMembership,
    protected: workspace.protected ?? false,
    projectDisplayName: workspace.projectDisplayName,
    projectCustomName: workspace.projectCustomName ?? null,
    projectCustomIconRevision: workspace.projectCustomIconRevision ?? null,
    projectColor: workspace.projectColor
      ? { name: workspace.projectColor.name ?? null, chosen: workspace.projectColor.chosen }
      : null,
    projectRootPath: workspace.projectRootPath,
    workspaceDirectory: workspace.workspaceDirectory,
    worktreeSlug: workspace.worktreeSlug,
    projectKind: workspace.projectKind,
    workspaceKind: workspace.workspaceKind,
    background: workspace.background ?? false,
    name: workspace.name,
    title: workspace.title ?? null,
    pinnedAt: workspace.pinnedAt ?? null,
    labels: workspace.labels,
    quotaHold: workspace.quotaHold ?? undefined,
    terminalFinished: workspace.terminalFinished ?? false,
    status: workspace.status,
    statusEnteredAt: workspace.statusEnteredAt?.toISOString() ?? null,
    activityAt: null,
    archivingAt: workspace.archivingAt,
    diffStat: workspace.diffStat,
    scripts: workspace.scripts.map((script) => ({
      scriptName: script.scriptName,
      type: script.type,
      hostname: script.hostname,
      port: script.port,
      ...(script.localProxyUrl !== undefined ? { localProxyUrl: script.localProxyUrl } : {}),
      ...(script.publicProxyUrl !== undefined ? { publicProxyUrl: script.publicProxyUrl } : {}),
      proxyUrl: script.proxyUrl,
      lifecycle: script.lifecycle,
      health: script.health,
      exitCode: script.exitCode,
      terminalId: script.terminalId,
    })),
    gitRuntime: workspace.gitRuntime,
    githubRuntime: workspace.githubRuntime,
    forge: workspace.forge,
  };
}

export function serializeProject(project: ProjectDescriptor): StoredProject {
  return {
    v: REPLICA_ROW_SCHEMA_VERSION,
    projectId: project.projectId,
    ...(project.projectKey ? { projectKey: project.projectKey } : {}),
    projectDisplayName: project.projectDisplayName,
    projectCustomName: project.projectCustomName,
    projectCustomIconRevision: project.projectCustomIconRevision ?? null,
    projectColor: project.projectColor
      ? { name: project.projectColor.name ?? null, chosen: project.projectColor.chosen }
      : null,
    projectIconRevision: project.projectIconRevision,
    projectRootPath: project.projectRootPath,
    projectKind: project.projectKind,
  };
}

function isTimelineItemStoredLosslessly(item: StreamItem): boolean {
  switch (item.kind) {
    case "user_message":
      return (item.images?.length ?? 0) === 0 && (item.attachments?.length ?? 0) === 0;
    case "tool_call":
      return item.payload.source === "agent";
    default:
      return true;
  }
}

export function serializeTimeline(timeline: CachedTimeline): StoredTimeline | null {
  const canonicalItems = timeline.items.filter(
    (item) => item.kind !== "user_message" || !isUnreconciledLocalUserMessage(item),
  );
  const start = findMountedWindowStart({
    items: canonicalItems,
    minMountedCount: MAX_TIMELINE_ITEMS,
  });
  const items = canonicalItems
    .slice(start)
    .map(serializeTimelineItem)
    .filter((item) => item !== null);
  const range = timeline.range;
  const canPersistCoverage =
    range !== null &&
    range.retainedRanges === undefined &&
    canonicalItems.length <= MAX_TIMELINE_ITEMS &&
    items.length === canonicalItems.length &&
    canonicalItems.every(
      (item) =>
        isTimelineItemStoredLosslessly(item) &&
        item.timelineCursor?.epoch === range.epoch &&
        item.timelineCursor.seq >= range.startSeq &&
        item.timelineCursor.seq <= range.endSeq,
    ) &&
    canonicalItems.some((item) => item.timelineCursor?.seq === range.endSeq);
  return {
    v: REPLICA_ROW_SCHEMA_VERSION,
    agentId: timeline.agentId,
    items,
    range: canPersistCoverage
      ? { epoch: range.epoch, startSeq: range.startSeq, endSeq: range.endSeq }
      : null,
    hasOlder: canPersistCoverage ? timeline.hasOlder : false,
  };
}

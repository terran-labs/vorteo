import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { activeDeleteCheckOff } from "./delete-check.js";
import { resolveHistoryLookupAccess } from "./history/access.js";
import { pendingCodexAsyncQuestions } from "./providers/codex/async-questions.js";
import { projectQueueGoalState } from "../message-queue/goal-hold.js";
import { snapshotQuestions, snapshotTriageQuestions } from "./questions/model.js";
import { isSameOrDescendantPath } from "../path-utils.js";
import type {
  AgentListItemPayload,
  AgentSnapshotPayload,
  RecentProviderSessionDescriptorPayload,
} from "../messages.js";
import type { SerializableAgentConfig, StoredAgentRecord } from "./agent-storage.js";
import type {
  AgentCapabilityFlags,
  AgentFeature,
  AgentMetadata,
  AgentMode,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentProvider,
  AgentSessionConfig,
  AgentRuntimeInfo,
  AgentUsage,
  ImportableProviderSession,
  ImportHoldRefusal,
} from "./agent-sdk-types.js";
import type { ManagedAgent } from "./agent-manager.js";
import type { JsonValue } from "../json-utils.js";
import { stripInternalPaseoMcpServer } from "./runtime-mcp-config.js";
import {
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";
export type { ManagedAgent };

interface ProjectionOptions {
  title?: string | null;
  createdAt?: string;
  internal?: boolean;
  /**
   * Archive timestamp, supplied by a caller holding the stored record. A live
   * managed agent cannot know this: an archived agent is resumed back into
   * memory to serve a history read, so being in the manager is not evidence
   * that it is active. Storage stays the single owner.
   */
  archivedAt?: string | null;
}

interface RecentProviderSessionProjectionOptions {
  providerLabel: string;
}

function normalizeThinkingOptionId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeLabels(labels: Record<string, unknown> | undefined): Record<string, string> {
  if (!labels) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(labels).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function resolveEffectiveThinkingOptionId(options: {
  runtimeInfo?: AgentRuntimeInfo | null;
  configuredThinkingOptionId?: string | null;
}): string | null {
  const runtimeInfo = options.runtimeInfo;
  if (runtimeInfo && "thinkingOptionId" in runtimeInfo) {
    return normalizeThinkingOptionId(runtimeInfo.thinkingOptionId);
  }
  return normalizeThinkingOptionId(options.configuredThinkingOptionId);
}

/** What is not known is left out, so the record goes on saying nothing about it. */
function storedAttention(
  attention: ManagedAgent["attention"],
): Pick<
  StoredAgentRecord,
  "requiresAttention" | "attentionReason" | "attentionTimestamp" | "markedUnread"
> {
  if (attention.requiresAttention)
    return {
      requiresAttention: true,
      attentionReason: attention.attentionReason,
      attentionTimestamp: attention.attentionTimestamp.toISOString(),
      markedUnread: attention.markedUnread,
    };
  return {
    requiresAttention: attention.unknown ? undefined : false,
    attentionReason: null,
    attentionTimestamp: null,
  };
}

export function toStoredAgentRecord(
  agent: ManagedAgent,
  options?: ProjectionOptions,
): StoredAgentRecord {
  const createdAt = options?.createdAt ?? agent.createdAt.toISOString();
  const config = buildSerializableConfig(agent.config);
  const persistence = withoutInternalToolServer(sanitizePersistenceHandle(agent.persistence));
  const runtimeInfo = sanitizeRuntimeInfo(agent.runtimeInfo);

  return {
    ...(agent.tasks === undefined ? {} : { tasks: agent.tasks }),
    ...(agent.journal === undefined ? {} : { journal: agent.journal }),
    ...(agent.questions === undefined ? {} : { questions: agent.questions }),
    goalSubmissions: agent.goalSubmissions,
    ownerAnsweredPermissionAt: agent.ownerAnsweredPermissionAt,
    profileSwitches: agent.profileSwitches,
    blockedGoalReviewNeeded: agent.blockedGoalReviewNeeded,
    queueGoalHold: agent.queueGoalHold,
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    createdAt,
    updatedAt: agent.updatedAt.toISOString(),
    lastActivityAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt ? agent.lastUserMessageAt.toISOString() : null,
    title: options?.title ?? null,
    labels: agent.labels,
    lastStatus: agent.lifecycle,
    lastModeId: agent.currentModeId ?? config?.modeId ?? null,
    config: config ?? null,
    launchEnv: agent.launchEnv ? { ...agent.launchEnv } : undefined,
    runtimeInfo,
    features: normalizeFeatures(agent.features),
    persistence,
    lastError: agent.lastError ?? undefined,
    ...(agent.lastUsage ? { lastUsage: storedUsage(agent.lastUsage) } : {}),
    ...storedAttention(agent.attention),
    internal: options?.internal,
    owner: agent.owner,
    ...(agent.createdByAgentId !== undefined ? { createdByAgentId: agent.createdByAgentId } : {}),
  } satisfies StoredAgentRecord;
}

function projectNodeBinding(
  config: StoredAgentRecord["config"],
): Pick<AgentSnapshotPayload, "nodePolicy" | "attachedNodeIds" | "primaryNodeId" | "hostExcluded"> {
  return {
    ...(config?.nodePolicy ? { nodePolicy: { ...config.nodePolicy } } : {}),
    ...(config?.attachedNodeIds !== undefined
      ? { attachedNodeIds: [...config.attachedNodeIds] }
      : {}),
    ...(config?.primaryNodeId ? { primaryNodeId: config.primaryNodeId } : {}),
    ...(config?.hostExcluded ? { hostExcluded: true } : {}),
  };
}

function projectLaunchMetadata(
  config: StoredAgentRecord["config"],
): Pick<
  AgentSnapshotPayload,
  | "profile"
  | "quotaPausedAt"
  | "usageLimitHold"
  | "toolAccess"
  | "nodePolicy"
  | "attachedNodeIds"
  | "primaryNodeId"
  | "hostExcluded"
> {
  const profile = config?.profileLaunch?.profile;
  const quota = {
    ...(config?.quotaPausedAt ? { quotaPausedAt: config.quotaPausedAt } : {}),
    ...(config?.usageLimitHold ? { usageLimitHold: config.usageLimitHold } : {}),
    ...(config?.toolAccess === "none" ? { toolAccess: "none" as const } : {}),
    ...projectNodeBinding(config),
  };
  if (!profile) return quota;
  const modelChanged = Boolean(profile.model && profile.model !== config?.model);
  const thinkingChanged = Boolean(
    profile.thinkingOptionId && profile.thinkingOptionId !== config?.thinkingOptionId,
  );
  const name = modelChanged || thinkingChanged ? `${profile.name} (modified)` : profile.name;
  return {
    profile: { id: profile.id, name },
    ...quota,
  };
}

/** Only a session the durable session host runs reports this; local sessions leave it out. */
function hostedFlag(agent: ManagedAgent): Pick<AgentSnapshotPayload, "hosted"> {
  return agent.session?.isDurablyHosted?.() === true ? { hosted: true } : {};
}

function projectRewind(agent: ManagedAgent) {
  return { rewind: agent.rewind ?? null, rewindNotice: agent.rewindNotice ?? null };
}

function projectActiveTurn(agent: ManagedAgent): AgentSnapshotPayload["activeTurn"] {
  return agent.activeTurnId
    ? { turnId: agent.activeTurnId, startedAt: agent.activeTurnStartedAt?.toISOString() ?? null }
    : null;
}

/** Who created the thread and whether it still watches it (#659), when known. */
function creatorFields(agent: ManagedAgent) {
  return {
    ...(agent.createdByAgentId !== undefined ? { createdByAgentId: agent.createdByAgentId } : {}),
    ...(agent.createdByAgentId && agent.permissionWatchedByCreator !== undefined
      ? { permissionWatchedByCreator: agent.permissionWatchedByCreator }
      : {}),
  };
}

/** The carried switch whose session failed before any turn completed on it, while that holds. */
function projectFailedCarry(
  switches: StoredAgentRecord["profileSwitches"],
): Pick<AgentSnapshotPayload, "failedCarrySwitchId"> {
  const latest = switches?.at(-1);
  return latest?.unconfirmedCarry?.failed ? { failedCarrySwitchId: latest.marker.switchId } : {};
}

/** What the session started by the latest switch may look up, for that switch's marker. */
function projectHistoryLookup(
  switches: StoredAgentRecord["profileSwitches"],
): Pick<AgentSnapshotPayload, "historyLookup"> {
  const access = resolveHistoryLookupAccess(switches);
  const { latestSwitchId, scope, declinedBefore, crossedVendor, boundary } = access;
  if (!latestSwitchId) return {};
  return {
    historyLookup: {
      switchId: latestSwitchId,
      scope,
      ...(declinedBefore ? { declinedBefore } : {}),
      ...(crossedVendor ? { crossedVendor } : {}),
      ...(boundary ? { boundarySwitchId: boundary.switchId, withheldReason: boundary.reason } : {}),
    },
  };
}

function projectQuestionsPayload(
  questions: ManagedAgent["questions"],
  includeUndefined: boolean,
): Pick<AgentSnapshotPayload, "questions" | "triageQuestions"> {
  const triageQuestions = snapshotTriageQuestions(questions);
  return {
    ...(questions === undefined && !includeUndefined
      ? {}
      : { questions: snapshotQuestions(questions) }),
    ...(triageQuestions ? { triageQuestions } : {}),
  };
}

export function toAgentPayload(
  agent: ManagedAgent,
  options?: ProjectionOptions,
): AgentSnapshotPayload {
  const runtimeInfo = sanitizeRuntimeInfo(agent.runtimeInfo);
  const thinkingOptionId = agent.config.thinkingOptionId ?? null;
  const effectiveThinkingOptionId = resolveEffectiveThinkingOptionId({
    runtimeInfo,
    configuredThinkingOptionId: thinkingOptionId,
  });

  const payload: AgentSnapshotPayload = {
    ...(agent.tasks === undefined ? {} : { tasks: agent.tasks }),
    ...(agent.backgroundWork === undefined ? {} : { backgroundWork: agent.backgroundWork }),
    ...(agent.journal === undefined ? {} : { journal: agent.journal }),
    ...projectQuestionsPayload(agent.questions, false),
    id: agent.id,
    ...projectLaunchMetadata(agent.config),
    ...projectFailedCarry(agent.profileSwitches),
    ...projectHistoryLookup(agent.profileSwitches),
    provider: agent.provider,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.config.model ?? null,
    ...defaultModelField(agent.config),
    ...importHoldField(agent.config),
    ...deleteCheckField(agent.config, { id: agent.id, modeId: agent.currentModeId }),
    thinkingOptionId,
    effectiveThinkingOptionId,
    ...(runtimeInfo ? { runtimeInfo } : {}),
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt ? agent.lastUserMessageAt.toISOString() : null,
    status: agent.lifecycle,
    activeTurn: projectActiveTurn(agent),
    ...projectRewind(agent),
    capabilities: cloneCapabilities(agent.capabilities),
    ...(agent.goalState
      ? { goalState: projectQueueGoalState(agent.goalState, agent.queueGoalHold) }
      : {}),
    ...hostedFlag(agent),
    currentModeId: agent.currentModeId,
    availableModes: cloneAvailableModes(agent.availableModes),
    features: normalizeFeatures(agent.features),
    pendingPermissions: sanitizePendingPermissions(agent.pendingPermissions),
    persistence: projectPersistenceHandleForWire(agent.persistence),
    title: options?.title ?? null,
    labels: agent.labels,
    archivedAt: options?.archivedAt ?? null,
    ...(agent.internal ? { internal: true } : {}),
    ...creatorFields(agent),
    ...(agent.quietSince && agent.activeTurnId ? { quietSince: agent.quietSince } : {}),
  };

  const usage = sanitizeUsage(agent.lastUsage);
  if (usage !== undefined) {
    payload.lastUsage = usage;
  }

  if (agent.lastError !== undefined) {
    payload.lastError = agent.lastError;
  }

  // Handle attention state
  payload.requiresAttention = agent.attention.requiresAttention;
  if (agent.attention.requiresAttention) {
    payload.attentionReason = agent.attention.attentionReason;
    payload.attentionTimestamp = agent.attention.attentionTimestamp.toISOString();
  } else {
    payload.attentionReason = null;
    payload.attentionTimestamp = null;
  }

  return payload;
}

function buildStoredRuntimeInfo(record: StoredAgentRecord): AgentRuntimeInfo | undefined {
  if (!record.runtimeInfo) return undefined;
  const ri = record.runtimeInfo;
  const runtimeInfo: AgentRuntimeInfo = {
    provider: ri.provider,
    sessionId: ri.sessionId,
  };
  if (Object.prototype.hasOwnProperty.call(ri, "model")) {
    runtimeInfo.model = ri.model ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(ri, "thinkingOptionId")) {
    runtimeInfo.thinkingOptionId = ri.thinkingOptionId ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(ri, "modeId")) {
    runtimeInfo.modeId = ri.modeId ?? null;
  }
  if (ri.extra) {
    runtimeInfo.extra = ri.extra;
  }
  return runtimeInfo;
}

function buildStoredPersistenceHandle(
  record: StoredAgentRecord,
  validProviders: Iterable<AgentProvider>,
): AgentPersistenceHandle | null {
  if (!isStoredAgentProviderAvailable(record, validProviders)) {
    return null;
  }
  return toAgentPersistenceHandle(validProviders, record.persistence);
}

function projectStoredAttention(record: StoredAgentRecord) {
  return {
    requiresAttention: record.requiresAttention ?? false,
    attentionReason: record.attentionReason ?? null,
    attentionTimestamp: record.attentionTimestamp ?? null,
  };
}

type StopFacts = Pick<
  AgentSnapshotPayload,
  "stopSeenByParentAt" | "stopHandledByParentAt" | "resultSummary"
>;

/**
 * What the thread list says about a thread's latest stop, read from its stored record. Left out
 * while a turn is open: they describe a stop the thread has since moved past.
 */
export function storedStopFacts(
  record:
    | Pick<StoredAgentRecord, keyof StopFacts | "stopSeenByParentId" | "labels">
    | null
    | undefined,
  turnOpen: boolean,
): StopFacts {
  if (!record || turnOpen) return {};
  // The two times are about one starter; they say nothing once the thread has another or none.
  const seenAt =
    record.stopSeenByParentId &&
    record.stopSeenByParentId === getParentAgentIdFromLabels(record.labels)
      ? record.stopSeenByParentAt
      : undefined;
  return {
    ...(seenAt ? { stopSeenByParentAt: seenAt } : {}),
    ...(seenAt && record.stopHandledByParentAt
      ? { stopHandledByParentAt: record.stopHandledByParentAt }
      : {}),
    ...(record.resultSummary ? { resultSummary: record.resultSummary } : {}),
  };
}

function storedDeleteCheckField(record: StoredAgentRecord) {
  return deleteCheckField(record.config, {
    id: record.id,
    modeId: record.lastModeId ?? record.config?.modeId,
  });
}

export function buildStoredAgentPayload(
  record: StoredAgentRecord,
  validProviders: Iterable<AgentProvider>,
): AgentSnapshotPayload {
  const defaultCapabilities = {
    supportsStreaming: false,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  } as const;

  const createdAt = new Date(record.createdAt);
  const updatedAt = new Date(resolveStoredAgentUpdatedAt(record));
  const lastUserMessageAt = record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null;

  const runtimeInfo = buildStoredRuntimeInfo(record);
  const providerAvailable = isStoredAgentProviderAvailable(record, validProviders);
  const persistence = projectPersistenceHandleForWire(
    buildStoredPersistenceHandle(record, validProviders),
  );

  return {
    ...(record.tasks === undefined ? {} : { tasks: record.tasks }),
    ...(record.journal === undefined ? {} : { journal: record.journal }),
    ...projectQuestionsPayload(record.questions, true),
    id: record.id,
    ...projectLaunchMetadata(record.config),
    ...projectFailedCarry(record.profileSwitches),
    ...projectHistoryLookup(record.profileSwitches),
    provider: record.provider,
    cwd: record.cwd,
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    model: record.config?.model ?? null,
    ...defaultModelField(record.config),
    ...importHoldField(record.config),
    ...storedDeleteCheckField(record),
    thinkingOptionId: record.config?.thinkingOptionId ?? null,
    effectiveThinkingOptionId: resolveEffectiveThinkingOptionId({
      runtimeInfo,
      configuredThinkingOptionId: record.config?.thinkingOptionId ?? null,
    }),
    ...(runtimeInfo ? { runtimeInfo } : {}),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    lastUserMessageAt: lastUserMessageAt ? lastUserMessageAt.toISOString() : null,
    status: record.lastStatus,
    capabilities: defaultCapabilities,
    currentModeId: record.lastModeId ?? null,
    availableModes: [],
    pendingPermissions: pendingCodexAsyncQuestions(record.persistence),
    persistence,
    title: record.title ?? null,
    ...projectStoredAttention(record),
    archivedAt: record.archivedAt ?? null,
    ...(record.internal ? { internal: true } : {}),
    ...(record.createdByAgentId !== undefined ? { createdByAgentId: record.createdByAgentId } : {}),
    ...storedStopFacts(record, record.lastStatus === "running"),
    labels: normalizeLabels(record.labels),
    ...(typeof record.lastError === "string" ? { lastError: record.lastError } : {}),
    ...storedUsagePayload(record.lastUsage),
    ...(providerAvailable ? {} : { providerUnavailable: true }),
  };
}

const SUMMARY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractSummaryLinkedAgentId(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) return undefined;
  const direct = metadata.agentId;
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const legacy = metadata.agent;
  if (typeof legacy === "string" && SUMMARY_UUID_RE.test(legacy.trim())) return legacy.trim();
  return undefined;
}

function pickTaskTimestamps(
  task: NonNullable<AgentSnapshotPayload["tasks"]>[number],
): Partial<NonNullable<AgentSnapshotPayload["tasks"]>[number]> {
  const out: Partial<NonNullable<AgentSnapshotPayload["tasks"]>[number]> = {};
  if (task.createdAt !== undefined) out.createdAt = task.createdAt;
  if (task.startedAt !== undefined) out.startedAt = task.startedAt;
  if (task.updatedAt !== undefined) out.updatedAt = task.updatedAt;
  if (task.completedAt !== undefined) out.completedAt = task.completedAt;
  if (task.validatedAt !== undefined) out.validatedAt = task.validatedAt;
  if (task.archivedAt !== undefined) out.archivedAt = task.archivedAt;
  return out;
}

function compactSummaryTask(
  task: NonNullable<AgentSnapshotPayload["tasks"]>[number],
): NonNullable<AgentSnapshotPayload["tasks"]>[number] {
  const checksSummary =
    task.checks && task.checks.length > 0
      ? { passed: task.checks.filter((check) => check.done).length, total: task.checks.length }
      : task.checksSummary;
  const linkedAgentId = task.linkedAgentId ?? extractSummaryLinkedAgentId(task.metadata);
  const wakeConditionKind = task.wakeConditionKind ?? task.wakeCondition?.kind;
  return {
    text: task.text,
    completed: task.completed,
    ...(task.id !== undefined ? { id: task.id } : {}),
    ...(task.status !== undefined ? { status: task.status } : {}),
    ...(task.owner !== undefined ? { owner: task.owner } : {}),
    ...(task.progress !== undefined ? { progress: task.progress } : {}),
    ...(task.source !== undefined ? { source: task.source } : {}),
    ...(task.category !== undefined ? { category: task.category } : {}),
    ...(task.blockedBy && task.blockedBy.length > 0 ? { blockedBy: task.blockedBy } : {}),
    ...pickTaskTimestamps(task),
    ...(checksSummary !== undefined ? { checksSummary } : {}),
    ...(wakeConditionKind !== undefined ? { wakeConditionKind } : {}),
    ...(linkedAgentId !== undefined ? { linkedAgentId } : {}),
  };
}

function isHistoricalCompletedSummaryTask(
  task: NonNullable<AgentSnapshotPayload["tasks"]>[number],
): boolean {
  const done = task.completed || task.status === "completed";
  if (!done) return false;
  // Ready-to-validate tasks (completed with a completedAt timestamp and not yet validated)
  // stay in the lean summary so /tasks and Ready-to-Validate badges render immediately.
  return !task.completedAt || Boolean(task.validatedAt);
}

function compactSummaryPersistence(
  persistence: AgentSnapshotPayload["persistence"],
): AgentSnapshotPayload["persistence"] {
  if (!persistence?.metadata) {
    return persistence;
  }
  const {
    systemPrompt: _systemPrompt,
    daemonAppendSystemPrompt: _daemonAppendSystemPrompt,
    ...remainingMetadata
  } = persistence.metadata;
  const next: NonNullable<AgentSnapshotPayload["persistence"]> = {
    provider: persistence.provider,
    sessionId: persistence.sessionId,
    ...(persistence.nativeHandle !== undefined ? { nativeHandle: persistence.nativeHandle } : {}),
  };
  if (Object.keys(remainingMetadata).length > 0) {
    next.metadata = remainingMetadata;
  }
  return next;
}

/**
 * Lightweight directory projection for sidebar and global-badge consumers.
 * Omits thread journals, closed question history, heavy task prose/metadata,
 * and large prompt strings stored in persistence metadata.
 */
export function projectAgentSnapshotSummary(
  snapshot: AgentSnapshotPayload,
  /** `waitingAnswers`: also list answers still queued, for a client that drops them afterwards. */
  options?: { waitingAnswers?: boolean },
): AgentSnapshotPayload {
  const { journal: _journal, ...projected } = snapshot;
  projected.persistence = compactSummaryPersistence(snapshot.persistence);
  if (snapshot.questions !== undefined) {
    projected.questions = snapshot.questions.filter(
      (question) =>
        question.status === "open" ||
        (options?.waitingAnswers === true && question.answerDelivery !== undefined),
    );
  }
  if (snapshot.tasks !== undefined) {
    let completedHistory = 0;
    let archivedHistory = 0;
    const summaryTasks: NonNullable<AgentSnapshotPayload["tasks"]> = [];
    for (const task of snapshot.tasks) {
      if (task.archivedAt) {
        archivedHistory += 1;
        continue;
      }
      if (isHistoricalCompletedSummaryTask(task)) {
        completedHistory += 1;
        continue;
      }
      summaryTasks.push(compactSummaryTask(task));
    }
    projected.tasks = summaryTasks;
    if (completedHistory > 0 || archivedHistory > 0) {
      projected.taskHistoryCounts = {
        completed: completedHistory,
        archived: archivedHistory,
      };
    }
  }
  return projected;
}

export function toAgentListItemPayload(agent: AgentSnapshotPayload): AgentListItemPayload {
  return {
    id: agent.id,
    shortId: agent.id.slice(0, 7),
    title: agent.title,
    provider: agent.provider,
    model: agent.runtimeInfo?.model ?? agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    effectiveThinkingOptionId: agent.effectiveThinkingOptionId,
    status: agent.status,
    cwd: agent.cwd,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp ?? null,
    labels: agent.labels,
    ...(agent.providerUnavailable ? { providerUnavailable: true } : {}),
  };
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function resolveAgentListActivityTime(agent: AgentListItemPayload): number {
  return Math.max(
    parseTimestamp(agent.updatedAt),
    parseTimestamp(agent.lastUserMessageAt),
    parseTimestamp(agent.attentionTimestamp),
    parseTimestamp(agent.archivedAt),
    parseTimestamp(agent.createdAt),
  );
}

function compareAgentListItems(a: AgentListItemPayload, b: AgentListItemPayload): number {
  const attentionDelta =
    Number(b.requiresAttention ?? false) - Number(a.requiresAttention ?? false);
  if (attentionDelta !== 0) {
    return attentionDelta;
  }

  const statusOrder = {
    running: 0,
    initializing: 1,
    idle: 2,
    error: 3,
    closed: 4,
  } as Record<string, number>;
  const statusDelta = (statusOrder[a.status] ?? 999) - (statusOrder[b.status] ?? 999);
  if (statusDelta !== 0) {
    return statusDelta;
  }

  return resolveAgentListActivityTime(b) - resolveAgentListActivityTime(a);
}

export function selectAgentListItems(
  agents: readonly AgentSnapshotPayload[],
  options: {
    cwd?: string;
    statuses?: AgentSnapshotPayload["status"][];
    sinceHours?: number;
    limit?: number;
  } = {},
): AgentListItemPayload[] {
  const statusFilter = options.statuses?.length ? new Set(options.statuses) : null;
  const sinceMs = Date.now() - (options.sinceHours ?? 48) * 60 * 60 * 1000;
  return agents
    .map(toAgentListItemPayload)
    .filter((agent) => !options.cwd || isSameOrDescendantPath(options.cwd, agent.cwd))
    .filter((agent) => !statusFilter || statusFilter.has(agent.status))
    .filter((agent) => !agent.archivedAt || resolveAgentListActivityTime(agent) >= sinceMs)
    .sort(compareAgentListItems)
    .slice(0, options.limit ?? 50);
}

export function toRecentProviderSessionDescriptorPayload(
  session: ImportableProviderSession & { provider: string },
  options: RecentProviderSessionProjectionOptions,
): RecentProviderSessionDescriptorPayload {
  return {
    providerId: session.provider,
    providerLabel: options.providerLabel,
    providerHandleId: session.providerHandleId,
    cwd: session.cwd,
    title: session.title,
    firstPromptPreview: session.firstPromptPreview,
    lastPromptPreview: session.lastPromptPreview,
    lastActivityAt: session.lastActivityAt.toISOString(),
  };
}

function buildSerializableConfig(config: AgentSessionConfig): SerializableAgentConfig | null {
  const serializable: SerializableAgentConfig = {};
  if (config.modeId) {
    serializable.modeId = config.modeId;
  }
  if (config.model) {
    serializable.model = config.model;
  }
  if (config.thinkingOptionId) {
    serializable.thinkingOptionId = config.thinkingOptionId;
  }
  if (Object.prototype.hasOwnProperty.call(config, "featureValues")) {
    const featureValues = sanitizeMetadata(config.featureValues);
    if (featureValues !== undefined) {
      serializable.featureValues = featureValues;
    }
  }
  if (config.providerOptions !== undefined) {
    const providerOptions = sanitizeOptionalJson(config.providerOptions);
    if (providerOptions && isJsonObject(providerOptions)) {
      serializable.providerOptions = providerOptions;
    }
  }
  if (config.toolPolicy) {
    serializable.toolPolicy = {
      preapproved: config.toolPolicy.preapproved.map((grant) => ({ ...grant })),
    };
  }
  if (config.systemPrompt) {
    serializable.systemPrompt = config.systemPrompt;
  }
  copyLaunchState(config, serializable);
  if (config.importHold) serializable.importHold = { ...config.importHold };
  if (config.importHoldLifted) serializable.importHoldLifted = { ...config.importHoldLifted };
  if (config.deleteCheckOff) serializable.deleteCheckOff = { ...config.deleteCheckOff };
  if (config.mcpServers) {
    serializable.mcpServers = config.mcpServers;
  }
  return Object.keys(serializable).length ? serializable : null;
}

/** The default an imported thread was given, sent only when there is one. */
function defaultModelField(config: { defaultModelId?: string } | null | undefined) {
  return config?.defaultModelId ? { defaultModelId: config.defaultModelId } : {};
}

/** One line per sender, then one for any senders beyond the listed ones. */
function refusalLines(
  refused: ImportHoldRefusal[] | undefined,
  others: number | undefined,
): Array<{ kind: string; from: string; count: number }> {
  const lines = (refused ?? []).map(({ kind, from, count }) => ({ kind, from, count }));
  return others ? [...lines, { kind: "others", from: "", count: others }] : lines;
}

/**
 * Sent for a thread brought in from a folder: when, for its marker, and once the owner lifts the
 * hold, when he did. Held while `liftedAt` is absent.
 */
function importHoldField(
  config: Pick<AgentSessionConfig, "importHold" | "importHoldLifted"> | null | undefined,
) {
  const source = (origin: { source: string } | undefined) =>
    origin ? { source: origin.source } : {};
  if (config?.importHold) {
    const { since, origin, refused, refusedOthers } = config.importHold;
    return {
      importHold: {
        since,
        ...source(origin),
        // Who and how many, never the text; the sender's id stays on the daemon.
        ...(refused?.length || refusedOthers
          ? { refused: refusalLines(refused, refusedOthers) }
          : {}),
      },
    };
  }
  const lifted = config?.importHoldLifted;
  return lifted
    ? { importHold: { since: lifted.since, liftedAt: lifted.at, ...source(lifted.origin) } }
    : {};
}

/** Sent only while the thread runs without the delete check. */
function deleteCheckField(
  config: Pick<AgentSessionConfig, "deleteCheckOff"> | null | undefined,
  thread: { id: string; modeId: string | null | undefined },
) {
  return activeDeleteCheckOff(config, thread) ? { deleteCheckOff: true } : {};
}

/** Launch and quota state set by the daemon rather than by the agent's provider settings. */
function copyLaunchState(config: AgentSessionConfig, serializable: SerializableAgentConfig): void {
  if (config.profileLaunch) serializable.profileLaunch = config.profileLaunch;
  if (config.skillSnapshot) serializable.skillSnapshot = config.skillSnapshot;
  if (config.controllerExecutionId)
    serializable.controllerExecutionId = config.controllerExecutionId;
  if (config.quotaPausedAt) serializable.quotaPausedAt = config.quotaPausedAt;
  if (config.quotaResetAt) serializable.quotaResetAt = config.quotaResetAt;
  if (config.usageLimitHold) serializable.usageLimitHold = config.usageLimitHold;
  if (config.quotaReserve) serializable.quotaReserve = config.quotaReserve;
  if (config.toolAccess === "none") serializable.toolAccess = "none";
  if (config.factoryCodexBoundary) serializable.factoryCodexBoundary = config.factoryCodexBoundary;
  if (config.factoryReviewHead) serializable.factoryReviewHead = config.factoryReviewHead;
  if (config.defaultModelId) serializable.defaultModelId = config.defaultModelId;
  if (config.nodePolicy) serializable.nodePolicy = { ...config.nodePolicy };
  if (config.nodeSelectionAtCreate) serializable.nodeSelectionAtCreate = true;
  if (config.attachedNodeIds !== undefined) {
    serializable.attachedNodeIds = [...config.attachedNodeIds];
  }
  if (config.attachedNodeFingerprints && Object.keys(config.attachedNodeFingerprints).length > 0) {
    serializable.attachedNodeFingerprints = { ...config.attachedNodeFingerprints };
  }
  if (config.primaryNodeId) serializable.primaryNodeId = config.primaryNodeId;
  if (config.hostExcluded) serializable.hostExcluded = true;
}

function sanitizePendingPermissions(
  pending: Map<string, AgentPermissionRequest>,
): AgentPermissionRequest[] {
  return Array.from(pending.values()).map((request) =>
    Object.assign({}, request, {
      input: sanitizeMetadata(request.input),
      suggestions: sanitizeMetadataArray(request.suggestions),
      actions: request.actions?.map((action) => Object.assign({}, action)),
      metadata: sanitizeMetadata(request.metadata),
    }),
  );
}

function sanitizePersistenceHandle(
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const sanitized: AgentPersistenceHandle = {
    provider: handle.provider,
    sessionId: handle.sessionId,
  };
  if (handle.nativeHandle !== undefined) {
    sanitized.nativeHandle = handle.nativeHandle;
  }
  const metadata = sanitizeMetadata(handle.metadata);
  if (metadata !== undefined) {
    sanitized.metadata = metadata;
  }
  return sanitized;
}

/**
 * The injected Vorteo tool server authenticates with a token for one daemon run, or for the life of
 * a session host. Every launch and resume injects it again, so stored handles never need it.
 */
function withoutInternalToolServer(
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle?.metadata) return handle;
  const metadata = stripInternalPaseoMcpServer(handle.metadata as unknown as AgentSessionConfig);
  return { ...handle, metadata: metadata as unknown as AgentMetadata };
}

function projectPersistenceHandleForWire(
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  const projected = sanitizePersistenceHandle(handle);
  if (!projected?.metadata) {
    return projected;
  }
  delete projected.metadata.mcpServers;
  delete projected.metadata.systemPrompt;
  delete projected.metadata.daemonAppendSystemPrompt;
  if (Object.keys(projected.metadata).length === 0) {
    delete projected.metadata;
  }
  return projected;
}

function cloneCapabilities(capabilities: AgentCapabilityFlags): AgentCapabilityFlags {
  return { ...capabilities };
}

function cloneAvailableModes(modes: AgentMode[]): AgentMode[] {
  return modes.map((mode) => ({ ...mode }));
}

function normalizeFeatures(features: AgentFeature[] | null | undefined): AgentFeature[] {
  return Array.isArray(features) ? features.map((feature) => ({ ...feature })) : [];
}

function sanitizeOptionalJson(value: unknown): JsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    const sanitized = value
      .map((item) => sanitizeOptionalJson(item))
      .filter((item) => item !== undefined);
    return sanitized;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    const result: { [key: string]: JsonValue } = {};
    for (const [key, val] of Object.entries(value)) {
      const sanitized = sanitizeOptionalJson(val);
      if (sanitized !== undefined) {
        result[key] = sanitized;
      }
    }
    return Object.keys(result).length ? result : undefined;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return undefined;
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeMetadata(value: unknown): AgentMetadata | undefined {
  const sanitized = sanitizeOptionalJson(value);
  if (!sanitized || !isJsonObject(sanitized)) {
    return undefined;
  }
  return sanitized;
}

function sanitizeMetadataArray(value: unknown): AgentMetadata[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const sanitized = value
    .map((entry) => sanitizeMetadata(entry))
    .filter((entry): entry is AgentMetadata => entry !== undefined);
  return sanitized.length > 0 ? sanitized : undefined;
}

type UsageNumericField = Exclude<keyof AgentUsage, never>;

function assignFiniteNumber(
  source: { [key: string]: JsonValue },
  target: AgentUsage,
  field: UsageNumericField,
): boolean {
  const raw = source[field];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    target[field] = raw;
    return true;
  }
  return raw === undefined || raw === null;
}

function sanitizeUsage(value: unknown): AgentUsage | undefined {
  const sanitized = sanitizeOptionalJson(value);
  if (!sanitized || !isJsonObject(sanitized)) {
    return undefined;
  }
  const result: AgentUsage = {};
  const fields: UsageNumericField[] = [
    "sessionTokens",
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "totalCostUsd",
    "estimatedCostUsd",
    "contextWindowMaxTokens",
    "contextWindowUsedTokens",
  ];
  for (const field of fields) {
    if (!assignFiniteNumber(sanitized, result, field)) {
      return undefined;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

function sanitizeRuntimeInfo(
  runtimeInfo: AgentRuntimeInfo | undefined,
): AgentRuntimeInfo | undefined {
  if (!runtimeInfo) {
    return undefined;
  }
  const sanitized: AgentRuntimeInfo = {
    provider: runtimeInfo.provider,
    sessionId: runtimeInfo.sessionId,
  };
  if (runtimeInfo.model !== undefined) {
    sanitized.model = runtimeInfo.model;
  }
  if (runtimeInfo.thinkingOptionId !== undefined) {
    sanitized.thinkingOptionId = runtimeInfo.thinkingOptionId;
  }
  if (runtimeInfo.modeId !== undefined) {
    sanitized.modeId = runtimeInfo.modeId;
  }
  const extra = sanitizeMetadata(runtimeInfo.extra);
  if (extra !== undefined) {
    sanitized.extra = extra;
  }
  return sanitized;
}

/** Usage keeps only its finite numbers on disk. */
function storedUsage(usage: AgentUsage): Record<string, number> {
  return Object.fromEntries(
    Object.entries(usage).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === "number" && Number.isFinite(entry[1]),
    ),
  );
}

function storedUsagePayload(
  usage: StoredAgentRecord["lastUsage"],
): Pick<AgentSnapshotPayload, "lastUsage"> {
  const sanitized = sanitizeUsage(usage);
  return sanitized ? { lastUsage: sanitized } : {};
}

/** The usage a stored record carries, for an agent the daemon brings back. */
export function restoreStoredUsage(record: StoredAgentRecord): AgentUsage | undefined {
  return sanitizeUsage(record.lastUsage);
}

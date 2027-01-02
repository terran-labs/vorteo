import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  TURN_LIVENESS_IDLE,
  type ActiveTurnIdentity,
  type TurnLiveness,
} from "@/timeline/turn-liveness";
import { hostQuestionLists } from "@/open-questions/held-answers";
import type { Agent } from "@/stores/session-store";

function normalizeActiveTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): ActiveTurnIdentity | null {
  if (snapshot.activeTurn === null) return null;
  if (snapshot.activeTurn) {
    return {
      turnId: snapshot.activeTurn.turnId,
      startedAt: snapshot.activeTurn.startedAt ? new Date(snapshot.activeTurn.startedAt) : null,
    };
  }
  return snapshot.status === "running" ? { turnId: null, startedAt: lastUserMessageAt } : null;
}

function normalizeTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): TurnLiveness {
  const activeTurn = normalizeActiveTurn(snapshot, lastUserMessageAt);
  return activeTurn
    ? { phase: "open", ...activeTurn, cancellationRequestId: null }
    : TURN_LIVENESS_IDLE;
}

function projectActiveTurn(agent: Agent): Pick<AgentSnapshotPayload, "activeTurn"> {
  if (agent.turn.phase === "idle") return { activeTurn: null };
  if (agent.turn.turnId === null) return {};
  return {
    activeTurn: {
      turnId: agent.turn.turnId,
      startedAt: agent.turn.startedAt?.toISOString() ?? null,
    },
  };
}

/** The carried switch the host offers to replace with recorded context, while it does. */
function failedCarryField(agent: { failedCarrySwitchId?: string }) {
  return agent.failedCarrySwitchId ? { failedCarrySwitchId: agent.failedCarrySwitchId } : {};
}

/** What the session started by the latest switch may look up, when the host reports it. */
function historyLookupField(agent: Pick<Agent, "historyLookup">) {
  return agent.historyLookup ? { historyLookup: agent.historyLookup } : {};
}

/** Brought in from a folder outside Vorteo, when the host reports it. */
/** A thread brought in from a folder never rewinds files, held or lifted: never offer it. */
function rewindableCapabilities(
  snapshot: Pick<AgentSnapshotPayload, "capabilities" | "importHold">,
): AgentSnapshotPayload["capabilities"] {
  if (!snapshot.importHold) return snapshot.capabilities;
  return { ...snapshot.capabilities, supportsRewindFiles: false };
}

function importHoldField(agent: { importHold?: Agent["importHold"] }) {
  return agent.importHold ? { importHold: agent.importHold } : {};
}

/** The daemon-recorded creator, when the host reports one. */
function creatorField(agent: {
  createdByAgentId?: string | null;
  permissionWatchedByCreator?: boolean;
}) {
  return {
    ...(agent.createdByAgentId !== undefined ? { createdByAgentId: agent.createdByAgentId } : {}),
    ...(agent.permissionWatchedByCreator !== undefined
      ? { permissionWatchedByCreator: agent.permissionWatchedByCreator }
      : {}),
  };
}

export function derivePendingPermissionKey(
  agentId: string,
  request: AgentPermissionRequest,
): string {
  const fallbackId =
    request.id ||
    (typeof request.metadata?.id === "string" ? request.metadata.id : undefined) ||
    request.name ||
    request.title ||
    `${request.kind}:${JSON.stringify(request.input ?? request.metadata ?? {})}`;

  return `${agentId}:${fallbackId}`;
}

function projectAgentNodeFields(
  agent: Pick<
    Agent,
    "nodePolicy" | "attachedNodeIds" | "primaryNodeId" | "hostExcluded" | "mismatchedNodeIds"
  >,
): Pick<
  AgentSnapshotPayload,
  "nodePolicy" | "attachedNodeIds" | "primaryNodeId" | "hostExcluded" | "mismatchedNodeIds"
> {
  return {
    ...(agent.nodePolicy ? { nodePolicy: { ...agent.nodePolicy } } : {}),
    ...(agent.attachedNodeIds !== undefined ? { attachedNodeIds: [...agent.attachedNodeIds] } : {}),
    ...(agent.primaryNodeId ? { primaryNodeId: agent.primaryNodeId } : {}),
    ...(agent.hostExcluded ? { hostExcluded: true } : {}),
    ...(agent.mismatchedNodeIds?.length ? { mismatchedNodeIds: [...agent.mismatchedNodeIds] } : {}),
  };
}

function projectOptionalModelFields(
  agent: Agent,
): Pick<AgentSnapshotPayload, "defaultModelId" | "features"> {
  return {
    ...(agent.defaultModelId ? { defaultModelId: agent.defaultModelId } : {}),
    ...(agent.features ? { features: agent.features } : {}),
  };
}

function projectBadgeCountFields(
  agent: Pick<Agent, "queuedMessageCount" | "activeProviderSubagentCount">,
): Pick<AgentSnapshotPayload, "queuedMessageCount" | "activeProviderSubagentCount"> {
  return {
    ...(agent.queuedMessageCount !== undefined
      ? { queuedMessageCount: agent.queuedMessageCount }
      : {}),
    ...(agent.activeProviderSubagentCount !== undefined
      ? { activeProviderSubagentCount: agent.activeProviderSubagentCount }
      : {}),
  };
}

function projectAgentQuestionFields(
  agent: Pick<Agent, "serverId" | "id" | "questions" | "triageQuestions">,
): Pick<AgentSnapshotPayload, "questions" | "triageQuestions"> {
  const { questions, triageQuestions } = hostQuestionLists(agent.serverId, agent.id, agent);
  return {
    questions,
    ...(triageQuestions?.length ? { triageQuestions } : {}),
  };
}

/**
 * What the Host says about a thread for the one that started it. It can change without a new
 * activity time.
 */
export function starterFacts(
  agent: Pick<
    AgentSnapshotPayload,
    "stopSeenByParentAt" | "stopHandledByParentAt" | "resultSummary" | "quietSince"
  >,
) {
  const { stopSeenByParentAt, stopHandledByParentAt, resultSummary, quietSince } = agent;
  return { stopSeenByParentAt, stopHandledByParentAt, resultSummary, quietSince };
}

function projectTaskFields(
  agent: Agent,
): Pick<AgentSnapshotPayload, "tasks" | "taskHistoryCounts"> {
  return {
    tasks: agent.tasks,
    ...(agent.taskHistoryCounts ? { taskHistoryCounts: agent.taskHistoryCounts } : {}),
  };
}

export function projectAgentSnapshot(agent: Agent): AgentSnapshotPayload {
  return {
    id: agent.id,
    ...projectTaskFields(agent),
    journal: agent.journal,
    ...projectAgentQuestionFields(agent),
    backgroundWork: agent.backgroundWork,
    ...projectBadgeCountFields(agent),
    ...(agent.goalState ? { goalState: agent.goalState } : {}),
    provider: agent.provider,
    providerUnavailable: agent.providerUnavailable,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.model,
    ...projectOptionalModelFields(agent),
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
    rewind: agent.rewind,
    rewindNotice: agent.rewindNotice,
    ...projectActiveTurn(agent),
    capabilities: agent.capabilities,
    currentModeId: agent.currentModeId,
    availableModes: agent.availableModes,
    pendingPermissions: agent.pendingPermissions,
    persistence: agent.persistence,
    ...(agent.runtimeInfo ? { runtimeInfo: agent.runtimeInfo } : {}),
    ...(agent.lastUsage ? { lastUsage: agent.lastUsage } : {}),
    ...(agent.lastError ? { lastError: agent.lastError } : {}),
    ...(agent.profile ? { profile: agent.profile } : {}),
    ...(agent.quotaPausedAt ? { quotaPausedAt: agent.quotaPausedAt } : {}),
    ...(agent.usageLimitHold ? { usageLimitHold: agent.usageLimitHold } : {}),
    ...importHoldField(agent),
    ...(agent.deleteCheckOff ? { deleteCheckOff: true } : {}),
    ...(agent.hosted ? { hosted: true } : {}),
    ...projectAgentNodeFields(agent),
    ...creatorField(agent),
    ...failedCarryField(agent),
    ...historyLookupField(agent),
    ...starterFacts(agent),
    title: agent.title,
    labels: agent.labels,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
    archivedAt: agent.archivedAt?.toISOString() ?? null,
    finishedHelperSince: agent.finishedHelperSince,
  };
}

export function normalizeAgentSnapshot(
  snapshot: AgentSnapshotPayload,
  serverId: string,
  options?: { summary?: boolean },
) {
  const createdAt = new Date(snapshot.createdAt);
  const updatedAt = new Date(snapshot.updatedAt);
  const lastUserMessageAt = snapshot.lastUserMessageAt
    ? new Date(snapshot.lastUserMessageAt)
    : null;
  const attentionTimestamp = snapshot.attentionTimestamp
    ? new Date(snapshot.attentionTimestamp)
    : null;
  const archivedAt = snapshot.archivedAt ? new Date(snapshot.archivedAt) : null;
  const parent = getParentAddressFromLabels(snapshot.labels, serverId);
  const parentAgentId = parent?.serverId === serverId ? parent.agentId : null;
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  // Old daemons expose only status. Normalize that legacy signal once so the rest
  // of the app consumes one activity shape.
  const turn = normalizeTurn(snapshot, lastUserMessageAt);

  return {
    serverId,
    id: snapshot.id,
    tasks: snapshot.tasks,
    taskHistoryCounts: snapshot.taskHistoryCounts,
    journal: snapshot.journal,
    questions: snapshot.questions,
    triageQuestions: snapshot.triageQuestions,
    backgroundWork: snapshot.backgroundWork,
    ...(snapshot.queuedMessageCount !== undefined
      ? { queuedMessageCount: snapshot.queuedMessageCount }
      : {}),
    ...(snapshot.activeProviderSubagentCount !== undefined
      ? { activeProviderSubagentCount: snapshot.activeProviderSubagentCount }
      : {}),
    goalState: snapshot.goalState,
    provider: snapshot.provider,
    providerUnavailable: snapshot.providerUnavailable,
    status: snapshot.status,
    rewind: snapshot.rewind,
    rewindNotice: snapshot.rewindNotice,
    turn,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    lastActivityAt: updatedAt,
    capabilities: rewindableCapabilities(snapshot),
    currentModeId: snapshot.currentModeId,
    availableModes: snapshot.availableModes ?? [],
    pendingPermissions: snapshot.pendingPermissions ?? [],
    persistence: snapshot.persistence ?? null,
    runtimeInfo: snapshot.runtimeInfo,
    lastUsage: snapshot.lastUsage,
    lastError: snapshot.lastError ?? null,
    profile: snapshot.profile,
    quotaPausedAt: snapshot.quotaPausedAt,
    usageLimitHold: snapshot.usageLimitHold,
    importHold: snapshot.importHold,
    deleteCheckOff: snapshot.deleteCheckOff,
    failedCarrySwitchId: snapshot.failedCarrySwitchId,
    historyLookup: snapshot.historyLookup,
    hosted: snapshot.hosted,
    createdByAgentId: snapshot.createdByAgentId,
    permissionWatchedByCreator: snapshot.permissionWatchedByCreator,
    // Always set, so a value the Host has cleared does not outlive the update that cleared it.
    ...starterFacts(snapshot),
    nodePolicy: snapshot.nodePolicy,
    attachedNodeIds: snapshot.attachedNodeIds,
    primaryNodeId: snapshot.primaryNodeId,
    hostExcluded: snapshot.hostExcluded,
    mismatchedNodeIds: snapshot.mismatchedNodeIds,
    title: snapshot.title ?? null,
    cwd: snapshot.cwd,
    workspaceId: snapshot.workspaceId,
    model: snapshot.model ?? null,
    ...(snapshot.defaultModelId ? { defaultModelId: snapshot.defaultModelId } : {}),
    features: snapshot.features,
    thinkingOptionId: snapshot.thinkingOptionId ?? null,
    requiresAttention: snapshot.requiresAttention ?? false,
    attentionReason: snapshot.attentionReason ?? null,
    attentionTimestamp,
    archivedAt,
    // COMPAT(finishedHelpers): added 2026-12-24; older daemons omit it, which lists the thread.
    finishedHelperSince: snapshot.finishedHelperSince,
    parentAgentId,
    labels: snapshot.labels,
    ...(options?.summary ? { isSummary: true } : {}),
  };
}

function mergeSummaryQuestions(
  existingQuestions: Agent["questions"],
  incomingQuestions: Agent["questions"],
  listsWaitingAnswers: boolean,
): Agent["questions"] {
  if (!existingQuestions) return incomingQuestions;
  const incomingList = incomingQuestions ?? [];
  const incomingIds = new Set(incomingList.map((question) => question.id));
  const preservedClosed = existingQuestions
    .filter((question) => question.status !== "open" && !incomingIds.has(question.id))
    .map((question) => {
      // Omitted by a Host that lists waiting answers: this one no longer waits. The row stays.
      if (!listsWaitingAnswers || !question.answerDelivery) return question;
      const { answerDelivery: _waited, ...settled } = question;
      return settled;
    });
  if (preservedClosed.length === 0) return incomingQuestions;
  return [...incomingList, ...preservedClosed];
}

function mergeSummaryTasks(
  existingTasks: Agent["tasks"],
  incomingTasks: Agent["tasks"],
): Agent["tasks"] {
  if (!existingTasks || !incomingTasks) return incomingTasks;
  const existingById = new Map<string, NonNullable<Agent["tasks"]>[number]>();
  for (const task of existingTasks) {
    if (task.id) existingById.set(task.id, task);
  }
  if (existingById.size === 0) return incomingTasks;
  return incomingTasks.map((task) => {
    if (!task.id) return task;
    const previous = existingById.get(task.id);
    if (!previous) return task;
    return {
      ...task,
      ...(task.checks === undefined && previous.checks !== undefined
        ? { checks: previous.checks }
        : {}),
      ...(task.description === undefined && previous.description !== undefined
        ? { description: previous.description }
        : {}),
      ...(task.metadata === undefined && previous.metadata !== undefined
        ? { metadata: previous.metadata }
        : {}),
      ...(task.activeForm === undefined && previous.activeForm !== undefined
        ? { activeForm: previous.activeForm }
        : {}),
      ...(task.owner === undefined && previous.owner !== undefined
        ? { owner: previous.owner }
        : {}),
      ...(task.blockedBy === undefined && previous.blockedBy !== undefined
        ? { blockedBy: previous.blockedBy }
        : {}),
      ...(task.wakeCondition === undefined && previous.wakeCondition !== undefined
        ? { wakeCondition: previous.wakeCondition }
        : {}),
    };
  });
}

/**
 * Preserves previously hydrated detail (journal, closed questions, heavy task
 * fields) when a lightweight directory summary snapshot or update merges into
 * an existing store record, while keeping isSummary=true and bumping
 * summaryRevision because server journal and question mutations do not always
 * advance agent.updatedAt.
 */
export function mergeSummaryAgentDetail(
  existing: Agent | undefined,
  incoming: Agent,
  /** The Host advertises agentQuestionDelivery, so its summaries list every answer still queued. */
  listsWaitingAnswers: boolean,
): Agent {
  if (!incoming.isSummary || !existing) {
    return incoming;
  }
  const journal =
    incoming.journal === undefined && existing.journal !== undefined
      ? existing.journal
      : incoming.journal;
  const questions = mergeSummaryQuestions(
    existing.questions,
    incoming.questions,
    listsWaitingAnswers,
  );
  const tasks = mergeSummaryTasks(existing.tasks, incoming.tasks);

  return {
    ...incoming,
    journal,
    questions,
    triageQuestions: incoming.triageQuestions,
    tasks,
    isSummary: true,
    summaryRevision: (existing.summaryRevision ?? 0) + 1,
  };
}

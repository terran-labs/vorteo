import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  TURN_LIVENESS_IDLE,
  type ActiveTurnIdentity,
  type TurnLiveness,
} from "@/timeline/turn-liveness";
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

export function projectAgentSnapshot(agent: Agent): AgentSnapshotPayload {
  return {
    id: agent.id,
    tasks: agent.tasks,
    journal: agent.journal,
    questions: agent.questions,
    backgroundWork: agent.backgroundWork,
    ...(agent.goalState ? { goalState: agent.goalState } : {}),
    provider: agent.provider,
    providerUnavailable: agent.providerUnavailable,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.model,
    ...(agent.features ? { features: agent.features } : {}),
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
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
    ...(agent.hosted ? { hosted: true } : {}),
    ...creatorField(agent),
    ...failedCarryField(agent),
    title: agent.title,
    labels: agent.labels,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
    archivedAt: agent.archivedAt?.toISOString() ?? null,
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
    journal: snapshot.journal,
    questions: snapshot.questions,
    backgroundWork: snapshot.backgroundWork,
    goalState: snapshot.goalState,
    provider: snapshot.provider,
    providerUnavailable: snapshot.providerUnavailable,
    status: snapshot.status,
    turn,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    lastActivityAt: updatedAt,
    capabilities: snapshot.capabilities,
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
    failedCarrySwitchId: snapshot.failedCarrySwitchId,
    hosted: snapshot.hosted,
    createdByAgentId: snapshot.createdByAgentId,
    permissionWatchedByCreator: snapshot.permissionWatchedByCreator,
    title: snapshot.title ?? null,
    cwd: snapshot.cwd,
    workspaceId: snapshot.workspaceId,
    model: snapshot.model ?? null,
    features: snapshot.features,
    thinkingOptionId: snapshot.thinkingOptionId ?? null,
    requiresAttention: snapshot.requiresAttention ?? false,
    attentionReason: snapshot.attentionReason ?? null,
    attentionTimestamp,
    archivedAt,
    parentAgentId,
    labels: snapshot.labels,
    ...(options?.summary ? { isSummary: true } : {}),
  };
}

function mergeSummaryQuestions(
  existingQuestions: Agent["questions"],
  incomingQuestions: Agent["questions"],
): Agent["questions"] {
  if (!existingQuestions) return incomingQuestions;
  const incomingList = incomingQuestions ?? [];
  const incomingIds = new Set(incomingList.map((question) => question.id));
  const preservedClosed = existingQuestions.filter(
    (question) => question.status !== "open" && !incomingIds.has(question.id),
  );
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
export function mergeSummaryAgentDetail(existing: Agent | undefined, incoming: Agent): Agent {
  if (!incoming.isSummary || !existing) {
    return incoming;
  }
  const journal =
    incoming.journal === undefined && existing.journal !== undefined
      ? existing.journal
      : incoming.journal;
  const questions = mergeSummaryQuestions(existing.questions, incoming.questions);
  const tasks = mergeSummaryTasks(existing.tasks, incoming.tasks);

  return {
    ...incoming,
    journal,
    questions,
    tasks,
    isSummary: true,
    summaryRevision: (existing.summaryRevision ?? 0) + 1,
  };
}

import { nodeParent } from "./node-sharing.js";
import type { Logger } from "pino";
import {
  getParentAddressFromLabels,
  getParentAgentIdFromLabels,
} from "@getpaseo/protocol/agent-labels";

import { AgentAttachRefusal } from "./agent-attach-refusal.js";

import {
  AgentRunCancellationError,
  type AgentConfigEditOptions,
  type AgentMetadataUpdate,
  type AgentRunCancellationResult,
  type ManagedAgent,
} from "./agent-manager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentProviderNotice } from "./agent-sdk-types.js";
import { notifyThreadArchived } from "../thread-worktree-release/listener.js";

export type LifecycleAgentSnapshot = Pick<ManagedAgent, "id" | "cwd" | "lifecycle" | "internal"> & {
  createdByAgentId?: string | null;
  labels?: Record<string, string>;
  config?: Pick<
    ManagedAgent["config"],
    "nodePolicy" | "attachedNodeIds" | "attachedNodeFingerprints" | "toolAccess"
  >;
};

export interface ArchiveAgentOptions {
  /** Refuse when the thread or a cascaded child has an open question or undelivered answer. */
  guardOpenQuestions?: boolean;
}

export interface LifecycleAgentManager {
  getAgent(agentId: string): LifecycleAgentSnapshot | null;
  hasInFlightRun(agentId: string): boolean;
  cancelAgentRun(
    agentId: string,
    options?: { reason: "manual" },
  ): Promise<AgentRunCancellationResult>;
  clearAgentAttention(agentId: string): Promise<void>;
  assertAgentArchiveAllowed(agentId: string, options?: ArchiveAgentOptions): Promise<void>;
  /** Keeps idle release off the agent until the returned function is called. */
  beginArchive(agentId: string): () => void;
  archiveAgent(agentId: string, options?: ArchiveAgentOptions): Promise<{ archivedAt: string }>;
  archiveSnapshot(
    agentId: string,
    archivedAt: string,
    options?: ArchiveAgentOptions,
  ): Promise<StoredAgentRecord>;
  closeAgent(agentId: string): Promise<void>;
  setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
  detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }>;
  attachAgent(
    agentId: string,
    parent: { agentId: string; serverId?: string },
  ): Promise<{ record: StoredAgentRecord; live: boolean; attached: boolean }>;
  removeParentWatch(childAgentId: string): Promise<boolean>;
  restoreParentWatch(parentAgentId: string, childAgentId: string): Promise<boolean>;
  notifyAgentState(agentId: string): void;
  setAgentMode(
    agentId: string,
    modeId: string,
    options?: AgentConfigEditOptions,
  ): Promise<AgentProviderNotice | null>;
  updateAgentMetadata(
    agentId: string,
    change: AgentMetadataUpdate | (() => Promise<AgentMetadataUpdate>),
  ): Promise<{ labelWriteSkipped: boolean } | void>;
}

export interface LifecycleAgentStorage {
  get(agentId: string): Promise<StoredAgentRecord | null>;
  upsert(record: StoredAgentRecord): Promise<void>;
}

export interface AgentLifecycleCommandDependencies {
  agentManager: LifecycleAgentManager;
  agentStorage: LifecycleAgentStorage;
  logger: Logger;
}

export interface CancelAgentRunResult {
  agent: LifecycleAgentSnapshot;
  cancelled: boolean;
}

interface RequestedAgentRunCancellation extends CancelAgentRunResult {
  cancellation: AgentRunCancellationResult;
}

async function requestAgentRunCancellation(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "logger">,
  agentId: string,
  manualStop = false,
): Promise<RequestedAgentRunCancellation> {
  const { agentManager, logger } = dependencies;
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    logger.trace({ agentId }, "cancelAgentRunCommand: agent not found");
    throw new Error(`Agent ${agentId} not found`);
  }

  const hasInFlightRun = agentManager.hasInFlightRun(agentId);
  if (!hasInFlightRun && !manualStop) {
    logger.trace(
      { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
      "cancelAgentRunCommand: skipping because agent is not running",
    );
    return { agent, cancelled: false, cancellation: { status: "not_running" } };
  }

  logger.debug(
    { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
    "cancelAgentRunCommand: interrupting",
  );
  const startedAt = Date.now();
  const cancellation = manualStop
    ? await agentManager.cancelAgentRun(agentId, { reason: "manual" })
    : await agentManager.cancelAgentRun(agentId);
  logger.debug(
    { agentId, cancellation: cancellation.status, durationMs: Date.now() - startedAt },
    "cancelAgentRunCommand: cancelAgentRun completed",
  );

  return {
    agent,
    cancelled: cancellation.status === "settled",
    cancellation,
  };
}

export async function cancelAgentRunCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "logger">,
  agentId: string,
): Promise<CancelAgentRunResult> {
  const result = await requestAgentRunCancellation(dependencies, agentId, true);
  if (result.cancellation.status === "refused") {
    dependencies.logger.warn(
      { agentId },
      "cancelAgentRunCommand: reported running but no active run was cancelled",
    );
    throw new AgentRunCancellationError(agentId, "stop");
  }

  return { agent: result.agent, cancelled: result.cancelled };
}

export interface ArchiveAgentResult {
  agentId: string;
  archivedAt: string;
  /** Null for an internal agent, which is closed and leaves no record behind. */
  record: StoredAgentRecord | null;
}

export async function archiveAgentCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  options?: ArchiveAgentOptions,
): Promise<ArchiveAgentResult> {
  // Before the first wait, so idle release cannot close the thread while archive is under way.
  const endArchive = dependencies.agentManager.beginArchive(agentId);
  try {
    return await archiveAgentUnderGuard(dependencies, agentId, options);
  } finally {
    endArchive();
  }
}

async function archiveAgentUnderGuard(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  options?: ArchiveAgentOptions,
): Promise<ArchiveAgentResult> {
  // Refuse before cancellation so a protected caller can receive the guardian response.
  await dependencies.agentManager.assertAgentArchiveAllowed(agentId, options);
  const liveAgent = dependencies.agentManager.getAgent(agentId);
  let record: StoredAgentRecord | null;
  let archivedNow = true;
  if (liveAgent) {
    await requestAgentRunCancellation(dependencies, agentId);
    await dependencies.agentManager.clearAgentAttention(agentId).catch(() => undefined);
    const archived = await dependencies.agentManager.archiveAgent(agentId, options);
    if (liveAgent.internal) {
      return { agentId, archivedAt: archived.archivedAt, record: null };
    }
    record = await dependencies.agentStorage.get(agentId);
  } else {
    ({ record, archivedNow } = await archiveStoredAgent(dependencies, agentId, options));
  }

  if (!record) {
    throw new Error(`Agent not found in storage after archive: ${agentId}`);
  }
  if (!record.archivedAt) {
    throw new Error(`Agent missing archivedAt after archive: ${agentId}`);
  }

  // Only a thread this call archived, and never an internal one.
  if (archivedNow && record.internal !== true) {
    notifyThreadArchived(dependencies.agentStorage, record);
  }
  return {
    agentId,
    archivedAt: record.archivedAt,
    record,
  };
}

export async function closeAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<void> {
  await dependencies.agentManager.closeAgent(agentId);
}

export interface ExecutionNodePinEvent {
  kind: "attach_pin" | "repin";
  nodeId: string;
  previousFingerprintPrefix?: string;
  newFingerprintPrefix: string;
}

export interface UpdateAgentResult {
  accepted: boolean;
  error: string | null;
  /** A live thread already had the labels, so no other view was updated. */
  labelWriteSkipped?: boolean;
  pinEvents?: ExecutionNodePinEvent[];
  droppedUnknownNodeIds?: string[];
}

function normalizeNodeUpdateFields(input: {
  nodePolicy?: ManagedAgent["config"]["nodePolicy"];
  attachedNodeIds?: string[];
  primaryNodeId?: string | null;
  hostExcluded?: boolean;
  repinNodeIds?: string[];
}): {
  hasNodeUpdates: boolean;
  nodePolicy?: ManagedAgent["config"]["nodePolicy"];
  attachedNodeIds?: string[];
  primaryNodeId?: string | null;
  hostExcluded?: boolean;
  repinNodeIds?: string[];
} {
  const repinNodeIds = input.repinNodeIds
    ? Array.from(new Set(input.repinNodeIds.map((id) => id.trim()).filter(Boolean)))
    : undefined;
  const hasRepin = Boolean(repinNodeIds && repinNodeIds.length > 0);
  const hasNodeUpdates =
    input.nodePolicy !== undefined ||
    input.attachedNodeIds !== undefined ||
    input.primaryNodeId !== undefined ||
    input.hostExcluded !== undefined ||
    hasRepin;
  if (!hasNodeUpdates) return { hasNodeUpdates: false };

  const attachedNodeIds = input.attachedNodeIds
    ? Array.from(new Set(input.attachedNodeIds.map((id) => id.trim()).filter(Boolean)))
    : undefined;
  const primaryNodeId =
    input.primaryNodeId === undefined ? undefined : input.primaryNodeId?.trim() || null;

  return {
    hasNodeUpdates: true,
    ...(input.nodePolicy ? { nodePolicy: input.nodePolicy } : {}),
    ...(attachedNodeIds !== undefined ? { attachedNodeIds } : {}),
    ...(primaryNodeId !== undefined ? { primaryNodeId } : {}),
    ...(input.hostExcluded !== undefined ? { hostExcluded: input.hostExcluded } : {}),
    ...(hasRepin ? { repinNodeIds } : {}),
  };
}

interface NodeValidationResult {
  error?: string;
  attachedNodeIds?: string[];
  primaryNodeId?: string | null;
  attachedNodeFingerprints?: Record<string, string>;
  repinnedNodeIds?: string[];
  pinEvents?: ExecutionNodePinEvent[];
  droppedUnknownNodeIds?: string[];
}

interface AgentNodeScope {
  attachedNodeIds: string[];
  attachedNodeFingerprints: Record<string, string>;
  parentAgentId: string | null;
  detached?: boolean;
  creatorId?: string | null;
  /** Has no tools, so it may let go of Nodes but not take one. */
  chatOnly?: boolean;
}

async function loadAgentNodeScope(
  agentManager: AgentLifecycleCommandDependencies["agentManager"],
  agentStorage: Pick<LifecycleAgentStorage, "get"> | undefined,
  agentId: string,
): Promise<AgentNodeScope | null> {
  const liveAgent =
    typeof agentManager.getAgent === "function" ? agentManager.getAgent(agentId) : undefined;
  if (liveAgent?.config) {
    return {
      attachedNodeIds: [...(liveAgent.config.attachedNodeIds ?? [])],
      attachedNodeFingerprints: { ...liveAgent.config.attachedNodeFingerprints },
      parentAgentId: nodeParent(liveAgent),
      creatorId: liveAgent.createdByAgentId,
      detached: Boolean(
        liveAgent.createdByAgentId && !getParentAgentIdFromLabels(liveAgent.labels),
      ),
      chatOnly: liveAgent.config.toolAccess === "none",
    };
  }
  const stored = agentStorage ? await agentStorage.get(agentId) : null;
  if (!stored) return null;
  return {
    attachedNodeIds: [...(stored.config?.attachedNodeIds ?? [])],
    attachedNodeFingerprints: { ...stored.config?.attachedNodeFingerprints },
    parentAgentId: nodeParent(stored),
    creatorId: stored.createdByAgentId,
    detached: Boolean(stored.createdByAgentId && !getParentAgentIdFromLabels(stored.labels)),
    chatOnly: stored.config?.toolAccess === "none",
  };
}

async function loadAncestorAllowedNodeIds(
  agentManager: AgentLifecycleCommandDependencies["agentManager"],
  agentStorage: Pick<LifecycleAgentStorage, "get"> | undefined,
  agentId: string,
  initialParentId: string | null,
): Promise<Set<string> | null> {
  if (!initialParentId) return null;
  const visited = new Set<string>([agentId]);
  let cursor: string | null = initialParentId;
  let allowed: Set<string> | null = null;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = await loadAgentNodeScope(agentManager, agentStorage, cursor);
    if (!parent) break;
    const parentSet = new Set(parent.attachedNodeIds);
    if (allowed === null) {
      allowed = parentSet;
    } else {
      const next = new Set<string>();
      for (const id of allowed) {
        if (parentSet.has(id)) next.add(id);
      }
      allowed = next;
    }
    cursor = parent.parentAgentId;
  }
  return allowed;
}

function buildUpdatedFingerprintsAndEvents(
  survivingAttached: readonly string[],
  existingAttachedSet: ReadonlySet<string>,
  existingFingerprints: Record<string, string>,
  repinSet: ReadonlySet<string>,
  byId: ReadonlyMap<string, string>,
): { fingerprints: Record<string, string>; pinEvents: ExecutionNodePinEvent[] } {
  // S-d: Preserve existing pinned fingerprints for nodes already attached so toggling
  // another node never silently accepts a replaced certificate. Only newly attached nodes
  // or nodes explicitly listed in repinNodeIds take the current registry fingerprint.
  const fingerprints: Record<string, string> = {};
  const pinEvents: ExecutionNodePinEvent[] = [];
  for (const id of survivingAttached) {
    const existingPin = existingFingerprints[id];
    const isExisting = existingAttachedSet.has(id);
    if (isExisting && existingPin && !repinSet.has(id)) {
      fingerprints[id] = existingPin;
      continue;
    }
    const fp = byId.get(id);
    if (!fp) continue;
    fingerprints[id] = fp;
    if (repinSet.has(id)) {
      pinEvents.push({
        kind: "repin",
        nodeId: id,
        ...(existingPin ? { previousFingerprintPrefix: existingPin.slice(0, 12) } : {}),
        newFingerprintPrefix: fp.slice(0, 12),
      });
    } else {
      pinEvents.push({
        kind: "attach_pin",
        nodeId: id,
        newFingerprintPrefix: fp.slice(0, 12),
      });
    }
  }
  return { fingerprints, pinEvents };
}

function checkPrimaryAndRepinMembership(
  effectiveAttached: readonly string[],
  primaryNodeId: string | null | undefined,
  repinSet: ReadonlySet<string>,
): string | null {
  if (primaryNodeId && !effectiveAttached.includes(primaryNodeId)) {
    return `Primary node "${primaryNodeId}" must be one of the attached execution nodes.`;
  }
  for (const repinId of repinSet) {
    if (!effectiveAttached.includes(repinId)) {
      return `Cannot re-pin "${repinId}": node is not attached to this thread.`;
    }
  }
  return null;
}

function resolveNodeAccess(
  existing: AgentNodeScope,
  nodeFields: Pick<
    ReturnType<typeof normalizeNodeUpdateFields>,
    "nodePolicy" | "attachedNodeIds" | "primaryNodeId" | "repinNodeIds"
  >,
): { error: string } | { parentId: string | null } {
  const asksForNode =
    Boolean(nodeFields.attachedNodeIds?.length) ||
    Boolean(nodeFields.repinNodeIds?.length) ||
    Boolean(nodeFields.primaryNodeId);
  if (existing.chatOnly && asksForNode)
    return { error: "Execution nodes cannot be attached to a chat-only thread." };
  if (nodeFields.nodePolicy && !nodeFields.attachedNodeIds)
    return { error: "Apply Node access with an explicit selection." };
  if (nodeFields.nodePolicy?.independent && !existing.detached)
    return { error: "Only a detached thread can manage Nodes independently." };
  if (nodeFields.nodePolicy?.independent) return { parentId: null };
  if (nodeFields.nodePolicy && existing.detached) return { parentId: existing.creatorId ?? null };
  return { parentId: existing.parentAgentId };
}

async function validateNodeUpdateTargets(
  agentManager: AgentLifecycleCommandDependencies["agentManager"],
  agentStorage: Pick<LifecycleAgentStorage, "get"> | undefined,
  agentId: string,
  nodeFields: {
    nodePolicy?: ManagedAgent["config"]["nodePolicy"];
    attachedNodeIds?: string[];
    primaryNodeId?: string | null;
    repinNodeIds?: string[];
  },
  executionNodes?: {
    listNodes(): Promise<readonly { nodeId: string; fingerprint: string }[]>;
  },
): Promise<NodeValidationResult> {
  const existing: AgentNodeScope = (await loadAgentNodeScope(
    agentManager,
    agentStorage,
    agentId,
  )) ?? {
    attachedNodeIds: [],
    attachedNodeFingerprints: {},
    parentAgentId: null,
  };
  const access = resolveNodeAccess(existing, nodeFields);
  if ("error" in access) return access;
  const existingAttachedSet = new Set(existing.attachedNodeIds);
  const effectiveAttached =
    nodeFields.attachedNodeIds !== undefined
      ? nodeFields.attachedNodeIds
      : existing.attachedNodeIds;
  const repinSet = new Set(nodeFields.repinNodeIds ?? []);

  const membershipError = checkPrimaryAndRepinMembership(
    effectiveAttached,
    nodeFields.primaryNodeId,
    repinSet,
  );
  if (membershipError) return { error: membershipError };
  if (nodeFields.attachedNodeIds === undefined && repinSet.size === 0) return {};
  if (effectiveAttached.length === 0) return { attachedNodeFingerprints: {} };
  if (!executionNodes) {
    return { error: "Execution node registry is unavailable on this daemon." };
  }

  const registered = await executionNodes.listNodes();
  const byId = new Map(registered.map((node) => [node.nodeId, node.fingerprint]));

  // F3: Reject newly requested unknown IDs; silently drop stale IDs that were already attached
  // to this thread before the Worker was removed from the registry so the thread stays editable.
  const newlyRequestedUnknown = effectiveAttached.filter(
    (id) => !byId.has(id) && !existingAttachedSet.has(id),
  );
  if (newlyRequestedUnknown.length > 0) {
    return { error: `Unknown execution node(s): ${newlyRequestedUnknown.join(", ")}` };
  }
  const repinUnknown = Array.from(repinSet).filter((id) => !byId.has(id));
  if (repinUnknown.length > 0) {
    return {
      error: `Cannot re-pin "${repinUnknown[0]}": execution node is no longer registered.`,
    };
  }

  const droppedUnknownNodeIds = effectiveAttached.filter(
    (id) => !byId.has(id) && existingAttachedSet.has(id),
  );
  const survivingAttached = effectiveAttached.filter((id) => byId.has(id));

  // F2: Refuse attaching a Node that an ancestor thread does not hold so resume-time
  // narrowing cannot silently undo an owner attach later.
  const allowedByAncestors = await loadAncestorAllowedNodeIds(
    agentManager,
    agentStorage,
    agentId,
    access.parentId,
  );
  if (allowedByAncestors !== null) {
    const disallowed = survivingAttached.filter((id) => !allowedByAncestors.has(id));
    if (disallowed.length > 0) {
      return {
        error: `Cannot attach Node(s) ${disallowed.join(", ")}: the parent thread does not have this Node. Grant access on the parent first or manage a detached thread independently.`,
      };
    }
  }

  const primaryDropped = Boolean(
    nodeFields.primaryNodeId && droppedUnknownNodeIds.includes(nodeFields.primaryNodeId),
  );
  const { fingerprints, pinEvents } = buildUpdatedFingerprintsAndEvents(
    survivingAttached,
    existingAttachedSet,
    existing.attachedNodeFingerprints,
    repinSet,
    byId,
  );
  return {
    ...(droppedUnknownNodeIds.length > 0 ? { attachedNodeIds: survivingAttached } : {}),
    ...(primaryDropped ? { primaryNodeId: null } : {}),
    attachedNodeFingerprints: fingerprints,
    ...(repinSet.size > 0 ? { repinnedNodeIds: Array.from(repinSet) } : {}),
    ...(pinEvents.length > 0 ? { pinEvents } : {}),
    ...(droppedUnknownNodeIds.length > 0 ? { droppedUnknownNodeIds } : {}),
  };
}

function buildMetadataUpdatePayload(
  title: string | undefined,
  labels: Record<string, string> | undefined,
  nodeFields: ReturnType<typeof normalizeNodeUpdateFields>,
  validation: NodeValidationResult,
) {
  const {
    hasNodeUpdates: _hasNodeUpdates,
    repinNodeIds: _repinNodeIds,
    ...nodeUpdates
  } = nodeFields;
  return {
    ...(title ? { title } : {}),
    ...(labels ? { labels } : {}),
    ...nodeUpdates,
    ...(validation.attachedNodeIds !== undefined
      ? { attachedNodeIds: validation.attachedNodeIds }
      : {}),
    ...(validation.primaryNodeId !== undefined ? { primaryNodeId: validation.primaryNodeId } : {}),
    ...(validation.attachedNodeFingerprints !== undefined
      ? { attachedNodeFingerprints: validation.attachedNodeFingerprints }
      : {}),
    ...(validation.repinnedNodeIds?.length ? { repinnedNodeIds: validation.repinnedNodeIds } : {}),
  };
}

/** A Node change the thread may not make. The message is written for the person who asked. */
class NodeUpdateRefusedError extends Error {
  override readonly name = "NodeUpdateRefusedError";
}

export async function updateAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager"> & {
    agentStorage?: Pick<LifecycleAgentStorage, "get">;
    executionNodes?: {
      listNodes(): Promise<readonly { nodeId: string; fingerprint: string }[]>;
    };
  },
  input: {
    agentId: string;
    name?: string;
    labels?: Record<string, string>;
    nodePolicy?: ManagedAgent["config"]["nodePolicy"];
    attachedNodeIds?: string[];
    primaryNodeId?: string | null;
    hostExcluded?: boolean;
    repinNodeIds?: string[];
  },
): Promise<UpdateAgentResult> {
  const title = input.name?.trim();
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;
  const nodeFields = normalizeNodeUpdateFields(input);

  if (!title && !labels && !nodeFields.hasNodeUpdates) {
    return {
      accepted: false,
      error: "Nothing to update (provide name, labels, or execution node settings)",
    };
  }

  let validation: NodeValidationResult = {};
  // Runs at this change's turn in the thread's queue, so a parent that has lost a Node since the
  // request, or another change to this thread, is taken into account before anything is saved.
  async function planNodeUpdate() {
    validation = await validateNodeUpdateTargets(
      dependencies.agentManager,
      dependencies.agentStorage,
      input.agentId,
      nodeFields,
      dependencies.executionNodes,
    );
    if (validation.error) throw new NodeUpdateRefusedError(validation.error);
    return buildMetadataUpdatePayload(title, labels, nodeFields, validation);
  }

  let outcome: { labelWriteSkipped: boolean } | void;
  try {
    outcome = await dependencies.agentManager.updateAgentMetadata(
      input.agentId,
      nodeFields.hasNodeUpdates
        ? planNodeUpdate
        : buildMetadataUpdatePayload(title, labels, nodeFields, validation),
    );
  } catch (error) {
    if (error instanceof NodeUpdateRefusedError) {
      return { accepted: false, error: error.message };
    }
    throw error;
  }

  return {
    accepted: true,
    error: null,
    ...(outcome?.labelWriteSkipped ? { labelWriteSkipped: true } : {}),
    ...(validation.pinEvents?.length ? { pinEvents: validation.pinEvents } : {}),
    ...(validation.droppedUnknownNodeIds?.length
      ? { droppedUnknownNodeIds: validation.droppedUnknownNodeIds }
      : {}),
  };
}

export interface DetachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
  /** The former parent's finish watch on this thread was removed with the detach. */
  removedParentSubscription: boolean;
}

export async function detachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<DetachAgentResult> {
  const result = await dependencies.agentManager.detachAgent(agentId);
  // The watch reported to a parent that no longer has this thread; end it now, not at the
  // thread's next outcome.
  const removedParentSubscription = result.previousParentAgentId
    ? await dependencies.agentManager.removeParentWatch(agentId)
    : false;
  return {
    agentId,
    ...result,
    removedParentSubscription,
  };
}

export interface AttachAgentInput {
  agentId: string;
  parentAgentId: string;
  /** Register the parent's finish watch again, as the create that made the thread did. */
  subscribe?: boolean;
  /** This daemon's id, written as the parent's server as create writes it. */
  serverId?: string;
}

export interface AttachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  /** False when the thread was already under this parent. */
  attached: boolean;
  /** The parent's finish watch was registered again. */
  subscribed: boolean;
}

/** Parent links followed upward from the new parent before the chain is refused as a loop. */
const MAX_ATTACH_ANCESTORS = 32;

interface AttachThread {
  labels: Record<string, string>;
  createdByAgentId: string | null;
  archived: boolean;
}

/** A thread this daemon holds, loaded or stored. Internal helpers are not threads. */
async function loadAttachThread(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "agentStorage">,
  agentId: string,
): Promise<AttachThread | null> {
  const live = dependencies.agentManager.getAgent(agentId);
  const stored = await dependencies.agentStorage.get(agentId);
  if (!live && !stored) return null;
  if (live?.internal || stored?.internal) return null;
  return {
    labels: live?.labels ?? stored?.labels ?? {},
    createdByAgentId: live?.createdByAgentId ?? stored?.createdByAgentId ?? null,
    archived: Boolean(stored?.archivedAt),
  };
}

/** Whether the proposed parent already sits under the thread, at any depth. */
async function parentIsBelowThread(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "agentStorage">,
  input: AttachAgentInput,
  parent: AttachThread,
): Promise<boolean> {
  const serverId = input.serverId ?? "";
  let current: AttachThread | null = parent;
  for (let depth = 0; depth < MAX_ATTACH_ANCESTORS; depth += 1) {
    const above = current ? getParentAddressFromLabels(current.labels, serverId) : null;
    // An ancestor on another daemon cannot be this thread.
    if (!above || above.serverId !== serverId) return false;
    if (above.agentId === input.agentId) return true;
    current = await loadAttachThread(dependencies, above.agentId);
    if (!current) return false;
  }
  // A chain this long is not followed further; it is refused as unsafe.
  return true;
}

/**
 * Puts a detached thread back under the thread that created it, on this daemon: the same parent
 * labels a create writes, and on request the parent's finish watch. Only the recorded creator
 * may be the parent, so this restores what a detach removed and grants nothing new.
 */
export async function attachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "agentStorage">,
  input: AttachAgentInput,
): Promise<AttachAgentResult> {
  const { agentId, parentAgentId } = input;
  const thread = await loadAttachThread(dependencies, agentId);
  if (!thread) throw new AgentAttachRefusal("not-found", "This thread no longer exists.");
  if (thread.archived)
    throw new AgentAttachRefusal("archived", "Restore this thread before putting it back.");
  if (agentId === parentAgentId)
    throw new AgentAttachRefusal("self", "A thread cannot be placed under itself.");
  if (thread.createdByAgentId !== parentAgentId)
    throw new AgentAttachRefusal(
      "not-creator",
      "Only the thread that started this one can take it back.",
    );
  const parent = await loadAttachThread(dependencies, parentAgentId);
  if (!parent)
    throw new AgentAttachRefusal(
      "remote-parent",
      "The thread that started this one is not on this host.",
    );
  if (parent.archived)
    throw new AgentAttachRefusal("archived", "The thread that started this one is archived.");
  const currentParentAgentId = getParentAgentIdFromLabels(thread.labels);
  if (currentParentAgentId && currentParentAgentId !== parentAgentId)
    throw new AgentAttachRefusal("already-attached", "This thread is already under another one.");
  if (await parentIsBelowThread(dependencies, input, parent))
    throw new AgentAttachRefusal(
      "loop",
      "That would place a thread under one of its own sub-threads.",
    );

  const result = await dependencies.agentManager.attachAgent(agentId, {
    agentId: parentAgentId,
    serverId: input.serverId,
  });
  // The parent may have been archived while the attach ran; its sweep of threads under it may
  // have passed this one already, so the attach is taken back.
  if (
    result.attached &&
    (await loadAttachThread(dependencies, parentAgentId))?.archived !== false
  ) {
    // The sweep may have archived this thread already; then it stays as the sweep left it.
    const swept = (await loadAttachThread(dependencies, agentId))?.archived !== false;
    if (!swept) await dependencies.agentManager.detachAgent(agentId);
    throw new AgentAttachRefusal(
      "changed",
      swept
        ? "The thread that started this one was archived meanwhile, and this thread with it."
        : "The thread that started this one was archived meanwhile. This thread was not put back.",
    );
  }
  // Also for a thread found already attached: a retry after a stop between the label and the
  // watch, or a second request that adds the watch. A watch already held is left as it is.
  const subscribed =
    input.subscribe === true
      ? await dependencies.agentManager.restoreParentWatch(parentAgentId, agentId)
      : false;
  return { agentId, ...result, subscribed };
}

export async function setAgentModeCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    modeId: string;
  },
  options?: AgentConfigEditOptions,
): Promise<{ modeId: string; notice: AgentProviderNotice | null }> {
  const notice = await dependencies.agentManager.setAgentMode(input.agentId, input.modeId, options);
  return { modeId: input.modeId, notice };
}

async function archiveStoredAgent(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "agentStorage">,
  agentId: string,
  options?: ArchiveAgentOptions,
): Promise<{ record: StoredAgentRecord; archivedNow: boolean }> {
  const existing = await dependencies.agentStorage.get(agentId);
  if (!existing) {
    throw new Error(`Agent not found: ${agentId}`);
  }

  if (existing.archivedAt) {
    return { record: existing, archivedNow: false };
  }

  const archivedAt = new Date().toISOString();
  return {
    record: await dependencies.agentManager.archiveSnapshot(agentId, archivedAt, options),
    archivedNow: true,
  };
}

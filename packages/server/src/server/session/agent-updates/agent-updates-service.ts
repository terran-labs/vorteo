import type pino from "pino";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../../messages.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { StoredAgentRecord } from "../../agent/agent-storage.js";
import {
  projectAgentSnapshotSummary,
  resolveEffectiveThinkingOptionId,
  toAgentPayload,
} from "../../agent/agent-projections.js";

type AgentUpdatePayload = Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"];
type AgentUpdatesFilter = NonNullable<
  Extract<SessionInboundMessage, { type: "fetch_agents_request" }>["filter"]
>;
type AgentDirectoryProjection = "full" | "summary";
type SnapshotEntries = ReadonlyArray<{ agent: Pick<AgentSnapshotPayload, "id" | "updatedAt"> }>;

interface AgentUpdatesSubscriptionState {
  subscriptionId: string;
  emit: (message: SessionOutboundMessage) => void;
  syncEnabled: boolean;
  projection: AgentDirectoryProjection;
  filter?: AgentUpdatesFilter;
  isProviderVisible: (provider: string) => boolean;
  /** Whether this observer's client wants answers that are still queued in its summaries. */
  waitingAnswers?: () => boolean;
  isBootstrapping: boolean;
  pendingUpdatesByAgentId: Map<string, AgentUpdatePayload>;
}

function summaryFor(
  sub: AgentUpdatesSubscriptionState,
  payload: AgentSnapshotPayload,
): AgentSnapshotPayload {
  return projectAgentSnapshotSummary(payload, { waitingAnswers: sub.waitingAnswers?.() === true });
}

/** Owns filtered agent snapshots and live updates for independent observers. */
export interface AgentUpdatesService {
  beginSubscription(input: {
    subscriptionId: string;
    isProviderVisible?: (provider: string) => boolean;
    emit?: (message: SessionOutboundMessage) => void;
    filter?: AgentUpdatesFilter;
    syncEnabled?: boolean;
    projection?: AgentDirectoryProjection;
    waitingAnswers?: () => boolean;
  }): void;
  flushBootstrapped(subscriptionId: string, entries?: SnapshotEntries): void;
  clearSubscription(subscriptionId: string): void;
  hasSubscription(): boolean;
  includesLiveAgent(agent: ManagedAgent, subscriptionIds?: ReadonlySet<string>): Promise<boolean>;
  forwardLiveAgent(agent: ManagedAgent): Promise<void>;
  /**
   * Sends a live agent to the given subscriptions only, without workspace updates and without a
   * directory sequence number.
   */
  refreshLiveAgent(agent: ManagedAgent, subscriptionIds: ReadonlySet<string>): Promise<void>;
  emitStoredRecord(record: StoredAgentRecord): Promise<AgentSnapshotPayload>;
  /**
   * Re-sends a stored thread after its provider was turned on or off, queued behind the thread's
   * other updates. Resolves false when sending failed, true when it was sent or skipped.
   */
  emitStoredAvailability(input: StoredAvailabilityUpdate): Promise<boolean>;
  removeAgent(agentId: string): Promise<void>;
  dispose(): void;
}

export interface StoredAvailabilityUpdate {
  agentId: string;
  /** The providers turned on for this refresh; every subscription sees the same projection. */
  validProviders: ReadonlySet<string>;
  /**
   * The thread as stored now, or null when it should no longer be sent: loaded, archived,
   * removed, internal or on another provider. Read synchronously just before sending.
   */
  current(): StoredAgentRecord | null;
  /**
   * The workspace as stored now, read synchronously, or null when it is gone or archived: its
   * threads are not sent as active. Each change returns a different object, so a change made
   * while placement was looked up is detected and the update is derived again.
   */
  currentWorkspace(workspaceId: string): object | null;
  signal: AbortSignal;
}

export interface AgentUpdatesServiceDeps {
  includesWorkspace?(agent: AgentSnapshotPayload, includeBackground?: boolean): Promise<boolean>;
  emit(message: SessionOutboundMessage): void;
  enrichAgentPayload(payload: AgentSnapshotPayload): Promise<AgentSnapshotPayload>;
  buildStoredAgentPayload(
    record: StoredAgentRecord,
    validProviders?: ReadonlySet<string>,
  ): AgentSnapshotPayload;
  /** Re-reads current authoritative badge counts at the ordered publication boundary. */
  refreshPayloadCounts?(payload: AgentSnapshotPayload): void;
  isProviderVisibleToClient(provider: string): boolean;
  buildProjectPlacementForWorkspaceId(workspaceId: string): Promise<ProjectPlacementPayload | null>;
  emitWorkspaceUpdateForWorkspaceId(workspaceId: string): Promise<void>;
  sequenceAgentUpdate<T extends AgentUpdatePayload>(
    payload: T,
    agent: AgentSnapshotPayload | null,
    project: ProjectPlacementPayload | null,
    agentId: string,
    includeSequence: boolean,
    includeBackground?: boolean,
  ): T;
  logger: pino.Logger;
}

function agentThinkingOptionMatchesFilter(
  agent: AgentSnapshotPayload,
  filter: AgentUpdatesFilter,
): boolean {
  if (filter.thinkingOptionId === undefined) {
    return true;
  }
  const expectedThinkingOptionId = resolveEffectiveThinkingOptionId({
    configuredThinkingOptionId: filter.thinkingOptionId ?? null,
  });
  const resolvedThinkingOptionId =
    agent.effectiveThinkingOptionId ??
    resolveEffectiveThinkingOptionId({
      runtimeInfo: agent.runtimeInfo,
      configuredThinkingOptionId: agent.thinkingOptionId ?? null,
    });
  return resolvedThinkingOptionId === expectedThinkingOptionId;
}

function matchesAgentStructuralFilter(
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload,
  filter: AgentUpdatesFilter,
): boolean {
  if (filter.statuses && filter.statuses.length > 0) {
    const statuses = new Set(filter.statuses);
    if (!statuses.has(agent.status)) {
      return false;
    }
  }

  if (typeof filter.requiresAttention === "boolean") {
    const requiresAttention = agent.requiresAttention ?? false;
    if (requiresAttention !== filter.requiresAttention) {
      return false;
    }
  }

  if (filter.projectKeys && filter.projectKeys.length > 0) {
    const projectKeys = new Set(filter.projectKeys.filter((item) => item.trim().length > 0));
    if (projectKeys.size > 0 && !projectKeys.has(project.projectKey)) {
      return false;
    }
  }
  return true;
}

/**
 * Pure predicate shared by the live subscription stream and the snapshot listing
 * pager: does an agent (with its resolved project placement) satisfy a
 * `fetch_agents` filter?
 */
export function matchesAgentUpdatesFilter(input: {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload;
  filter?: AgentUpdatesFilter;
}): boolean {
  const { agent, project, filter } = input;

  if (filter?.labels) {
    const matchesLabels = Object.entries(filter.labels).every(
      ([key, value]) => agent.labels[key] === value,
    );
    if (!matchesLabels) {
      return false;
    }
  }

  const includeArchived = filter?.includeArchived ?? false;
  if (!includeArchived && agent.archivedAt) {
    return false;
  }

  if (agent.internal && filter?.includeInternal !== true) {
    return false;
  }

  if (filter && !agentThinkingOptionMatchesFilter(agent, filter)) {
    return false;
  }

  if (filter && !matchesAgentStructuralFilter(agent, project, filter)) {
    return false;
  }

  return true;
}

/** How often a stored thread's availability is derived again when its workspace changes meanwhile. */
const STORED_AVAILABILITY_ATTEMPTS = 3;

function agentUpdateTargetId(update: AgentUpdatePayload): string {
  return update.kind === "remove" ? update.agentId : update.agent.id;
}

export function createAgentUpdatesService(deps: AgentUpdatesServiceDeps): AgentUpdatesService {
  const subscriptions = new Map<string, AgentUpdatesSubscriptionState>();
  const liveAgentUpdateTails = new Map<string, Promise<void>>();
  const sequence = <T extends AgentUpdatePayload>(
    sub: AgentUpdatesSubscriptionState,
    payload: T,
    agent: AgentSnapshotPayload | null,
    project: ProjectPlacementPayload | null,
    agentId: string,
  ) =>
    deps.sequenceAgentUpdate(
      payload,
      agent,
      project,
      agentId,
      sub.syncEnabled === true,
      sub.filter?.includeBackground,
    );

  function bufferOrEmit(sub: AgentUpdatesSubscriptionState, payload: AgentUpdatePayload): void {
    if (subscriptions.get(sub.subscriptionId) !== sub) return;
    if (payload.kind === "upsert" && !sub.isProviderVisible(payload.agent.provider)) {
      return;
    }
    if (sub.isBootstrapping) {
      sub.pendingUpdatesByAgentId.set(agentUpdateTargetId(payload), payload);
      return;
    }

    sub.emit({ type: "agent_update", payload });
  }

  function beginSubscription(input: {
    subscriptionId: string;
    isProviderVisible?: (provider: string) => boolean;
    emit?: (message: SessionOutboundMessage) => void;
    filter?: AgentUpdatesFilter;
    syncEnabled?: boolean;
    projection?: AgentDirectoryProjection;
    waitingAnswers?: () => boolean;
  }): void {
    subscriptions.set(input.subscriptionId, {
      ...input,
      emit: input.emit ?? deps.emit,
      syncEnabled: input.syncEnabled ?? false,
      projection: input.projection ?? "full",
      isProviderVisible: input.isProviderVisible ?? deps.isProviderVisibleToClient,
      isBootstrapping: true,
      pendingUpdatesByAgentId: new Map(),
    });
  }

  function flushBootstrapped(subscriptionId: string, entries?: SnapshotEntries): void {
    const sub = subscriptions.get(subscriptionId);
    if (!sub?.isBootstrapping) return;
    sub.isBootstrapping = false;
    if (sub.pendingUpdatesByAgentId.size === 0) return;
    // Only buffered upserts can be older than the page we just sent.
    const revisions = new Map<string, number>();
    for (const { agent } of entries ?? []) {
      if (sub.pendingUpdatesByAgentId.get(agent.id)?.kind !== "upsert") continue;
      const updatedAt = Date.parse(agent.updatedAt);
      if (!Number.isNaN(updatedAt)) revisions.set(agent.id, updatedAt);
    }
    const pending = Array.from(sub.pendingUpdatesByAgentId.values());
    sub.pendingUpdatesByAgentId.clear();
    for (const payload of pending) {
      if (payload.kind === "upsert") {
        const snapshotUpdatedAt = revisions.get(payload.agent.id);
        if (
          snapshotUpdatedAt !== undefined &&
          Date.parse(payload.agent.updatedAt) < snapshotUpdatedAt
        )
          continue;
      }
      bufferOrEmit(sub, payload);
    }
  }

  function clearSubscription(subscriptionId: string): void {
    subscriptions.delete(subscriptionId);
  }

  function hasSubscription(): boolean {
    return subscriptions.size > 0;
  }

  async function includesLiveAgent(
    agent: ManagedAgent,
    subscriptionIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    const observers = [...subscriptions.values()].filter(
      (sub) => !subscriptionIds || subscriptionIds.has(sub.subscriptionId),
    );
    if (observers.length === 0) return false;
    const payload = await deps.enrichAgentPayload(toAgentPayload(agent));
    const project = payload.workspaceId
      ? await deps.buildProjectPlacementForWorkspaceId(payload.workspaceId)
      : null;
    const backgroundVisible = await Promise.all(
      observers.map(
        (sub) => deps.includesWorkspace?.(payload, sub.filter?.includeBackground) ?? true,
      ),
    );
    return (
      project !== null &&
      observers.some(
        (sub, index) =>
          backgroundVisible[index] &&
          sub.isProviderVisible(payload.provider) &&
          matchesAgentUpdatesFilter({ agent: payload, project, filter: sub.filter }),
      )
    );
  }

  async function publishPayload(payload: AgentSnapshotPayload): Promise<AgentSnapshotPayload> {
    const observers = [...subscriptions.values()];
    if (observers.length === 0) {
      deps.refreshPayloadCounts?.(payload);
      return payload;
    }
    const project = payload.workspaceId
      ? await deps.buildProjectPlacementForWorkspaceId(payload.workspaceId)
      : null;
    let latestPayload = payload;
    for (const sub of observers) {
      const matches =
        project &&
        ((await deps.includesWorkspace?.(payload, sub.filter?.includeBackground)) ?? true) &&
        matchesAgentUpdatesFilter({ agent: payload, project, filter: sub.filter });
      const currentPayload = deps.refreshPayloadCounts ? { ...payload } : payload;
      deps.refreshPayloadCounts?.(currentPayload);
      latestPayload = currentPayload;
      const projectedAgent =
        matches && sub.projection === "summary" ? summaryFor(sub, currentPayload) : currentPayload;
      bufferOrEmit(
        sub,
        sequence(
          sub,
          matches
            ? { kind: "upsert", agent: projectedAgent, project }
            : { kind: "remove", agentId: currentPayload.id },
          currentPayload,
          project,
          currentPayload.id,
        ),
      );
    }
    return latestPayload;
  }

  async function emitStoredRecord(record: StoredAgentRecord): Promise<AgentSnapshotPayload> {
    let published: AgentSnapshotPayload | null = null;
    await enqueueAgentUpdate(record.id, async () => {
      const payload = deps.buildStoredAgentPayload(record);
      published = await publishPayload(payload);
    });
    return published ?? deps.buildStoredAgentPayload(record);
  }

  async function sendStoredAvailability(input: StoredAvailabilityUpdate): Promise<void> {
    for (let attempt = 0; attempt < STORED_AVAILABILITY_ATTEMPTS; attempt += 1) {
      if (input.signal.aborted) return;
      const first = input.current();
      const workspaceId = first?.workspaceId;
      if (!first || !workspaceId) return;
      const workspace = input.currentWorkspace(workspaceId);
      if (!workspace) return;
      const project = await deps.buildProjectPlacementForWorkspaceId(workspaceId);
      if (input.signal.aborted) return;
      // A lookup answered from an older workspace, even with no placement, is looked up again.
      const placedWorkspace = input.currentWorkspace(workspaceId);
      if (!placedWorkspace) return;
      if (placedWorkspace !== workspace) continue;
      if (!project) return;
      const draft = deps.buildStoredAgentPayload(first, input.validProviders);
      const observers = [...subscriptions.values()];
      const visible = await Promise.all(
        observers.map(
          (sub) => deps.includesWorkspace?.(draft, sub.filter?.includeBackground) ?? true,
        ),
      );
      // Nothing is awaited from here on, so what is sent is the thread and its workspace as
      // stored now. An archive, reload or move that finished during the lookups above skips the
      // thread instead of reinserting it.
      if (input.signal.aborted) return;
      const record = input.current();
      if (!record || record.workspaceId !== workspaceId) return;
      const latestWorkspace = input.currentWorkspace(workspaceId);
      if (!latestWorkspace) return;
      if (latestWorkspace !== workspace) continue;
      const payload = deps.buildStoredAgentPayload(record, input.validProviders);
      deps.refreshPayloadCounts?.(payload);
      // Only observers still subscribed that can see the provider; with none, the shared
      // directory sequence is left untouched.
      const targets = observers.filter(
        (sub, index) =>
          visible[index] &&
          subscriptions.get(sub.subscriptionId) === sub &&
          sub.isProviderVisible(payload.provider) &&
          // Availability changes no filter field, so a thread a filter excludes stays as it was.
          matchesAgentUpdatesFilter({ agent: payload, project, filter: sub.filter }),
      );
      for (const sub of targets) {
        const projected = sub.projection === "summary" ? summaryFor(sub, payload) : payload;
        bufferOrEmit(
          sub,
          sequence(
            sub,
            { kind: "upsert", agent: projected, project },
            payload,
            project,
            payload.id,
          ),
        );
      }
      return;
    }
    throw new Error("The thread's workspace kept changing while its availability was refreshed");
  }

  async function emitStoredAvailability(input: StoredAvailabilityUpdate): Promise<boolean> {
    if (!hasSubscription() || input.signal.aborted) return true;
    let delivered = true;
    await enqueueAgentUpdate(input.agentId, async () => {
      try {
        await sendStoredAvailability(input);
      } catch (error) {
        delivered = false;
        deps.logger.error(
          { err: error, agentId: input.agentId },
          "Failed to refresh a stored thread's availability",
        );
      }
    });
    return delivered;
  }

  async function emitLiveAgentUpdate(payload: AgentSnapshotPayload): Promise<void> {
    try {
      if (hasSubscription()) await publishPayload(await deps.enrichAgentPayload(payload));
      if (payload.workspaceId) await deps.emitWorkspaceUpdateForWorkspaceId(payload.workspaceId);
    } catch (error) {
      deps.logger.error({ err: error }, "Failed to emit agent update");
    }
  }

  function enqueueAgentUpdate(
    agentId: string,
    emitUpdate: () => void | Promise<void>,
  ): Promise<void> {
    const previous = liveAgentUpdateTails.get(agentId) ?? Promise.resolve();
    const next = previous.then(emitUpdate);
    let settled: Promise<void>;
    const cleanup = () => {
      if (liveAgentUpdateTails.get(agentId) === settled) {
        liveAgentUpdateTails.delete(agentId);
      }
    };
    settled = next.then(cleanup, cleanup);
    liveAgentUpdateTails.set(agentId, settled);
    return next;
  }

  function forwardLiveAgent(agent: ManagedAgent): Promise<void> {
    if (!hasSubscription()) {
      const workspaceId = agent.workspaceId;
      return workspaceId
        ? enqueueAgentUpdate(agent.id, async () => {
            try {
              await deps.emitWorkspaceUpdateForWorkspaceId(workspaceId);
            } catch (error) {
              deps.logger.error({ err: error }, "Failed to emit workspace update");
            }
          })
        : Promise.resolve();
    }
    const payload = toAgentPayload(agent);
    return enqueueAgentUpdate(payload.id, () => emitLiveAgentUpdate(payload));
  }

  function refreshLiveAgent(
    agent: ManagedAgent,
    subscriptionIds: ReadonlySet<string>,
  ): Promise<void> {
    if (subscriptionIds.size === 0) return Promise.resolve();
    const payload = toAgentPayload(agent);
    return enqueueAgentUpdate(payload.id, async () => {
      try {
        const enriched = await deps.enrichAgentPayload(payload);
        const project = enriched.workspaceId
          ? await deps.buildProjectPlacementForWorkspaceId(enriched.workspaceId)
          : null;
        if (!project) return;
        for (const sub of subscriptions.values()) {
          if (!subscriptionIds.has(sub.subscriptionId)) continue;
          const matches =
            ((await deps.includesWorkspace?.(enriched, sub.filter?.includeBackground)) ?? true) &&
            matchesAgentUpdatesFilter({ agent: enriched, project, filter: sub.filter });
          if (!matches) continue;
          // Not sequenced: the agent directory is shared with every subscription, and a sequence
          // number only these subscriptions saw would let another one's sync cursor skip over it.
          // Clients apply an update without a sequence and leave their cursor where it is.
          const currentEnriched = deps.refreshPayloadCounts ? { ...enriched } : enriched;
          deps.refreshPayloadCounts?.(currentEnriched);
          const projected =
            sub.projection === "summary" ? summaryFor(sub, currentEnriched) : currentEnriched;
          bufferOrEmit(sub, { kind: "upsert", agent: projected, project });
        }
      } catch (error) {
        deps.logger.error({ err: error }, "Failed to refresh agent");
      }
    });
  }

  function removeAgent(agentId: string): Promise<void> {
    return enqueueAgentUpdate(agentId, () => {
      for (const sub of subscriptions.values()) {
        bufferOrEmit(sub, sequence(sub, { kind: "remove", agentId }, null, null, agentId));
      }
    });
  }

  function dispose(): void {
    subscriptions.clear();
  }

  return {
    beginSubscription,
    flushBootstrapped,
    clearSubscription,
    hasSubscription,
    includesLiveAgent,
    forwardLiveAgent,
    refreshLiveAgent,
    emitStoredRecord,
    emitStoredAvailability,
    removeAgent,
    dispose,
  };
}

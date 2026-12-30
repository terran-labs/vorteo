import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { clearArchiveAgentPending } from "@/hooks/use-archive-agent";
import { queryClient } from "@/data/query-client";
import type { Agent } from "@/stores/session-store";
import {
  normalizeAgentSnapshot,
  projectAgentSnapshot,
  starterFacts,
} from "@/utils/agent-snapshots";
import { type AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { reconcileAgentDirectory } from "@/utils/agent-directory-reconciliation";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { AgentStoreProjection } from "./internal/agent-store";

// A member hydrated from its timeline or restored from the replica cache carries
// no placement. Every other path in this flow derives one from the working
// directory, so this one does too; returning nothing here would drop the member
// from the merged directory and delete the conversation on the next catch-up.
function projectAgentDirectoryEntry(agent: Agent): FetchAgentsEntry {
  return {
    agent: projectAgentSnapshot(agent),
    project: resolveProjectPlacement({ projectPlacement: agent.projectPlacement, cwd: agent.cwd }),
  };
}

export interface AgentLifecycleToken {
  readonly agentId: string;
  readonly version: number;
  readonly directoryRevision: symbol | undefined;
}

export class AgentDirectoryReplica {
  private readonly lifecycleVersions = new Map<string, number>();
  private readonly directoryRevisions = new Map<string, symbol>();
  private readonly members = new Set<string>();
  private readonly pendingCacheReads = new Set<string>();
  private readonly hotStartIds = new Set<string>();
  private readonly liveRemovedIds = new Set<string>();
  private readonly storeProjection: AgentStoreProjection;

  constructor(
    private readonly serverId: string,
    private readonly onStoppedRunning: (agentId: string) => void,
    private readonly persist: (mutations: readonly DirectoryReplicaMutation[]) => void,
  ) {
    this.storeProjection = new AgentStoreProjection(serverId);
  }

  captureTimeline(agentId: string): AgentLifecycleToken {
    return {
      agentId,
      version: this.lifecycleVersions.get(agentId) ?? 0,
      directoryRevision: this.directoryRevisions.get(agentId),
    };
  }

  snapshot(): Map<string, Agent> {
    return this.storeProjection.snapshot();
  }

  captureCache(agentId: string): AgentLifecycleToken {
    this.pendingCacheReads.add(agentId);
    return this.captureTimeline(agentId);
  }

  commitHotStart(agents: Map<string, Agent>): void {
    if (agents.size === 0) return;
    const existing = this.storeProjection.snapshot();
    for (const agentId of agents.keys()) {
      if (!existing.has(agentId) && !this.liveRemovedIds.has(agentId)) {
        this.hotStartIds.add(agentId);
      }
    }
    const merged = this.storeProjection.commitCached(agents, {
      excludedIds: this.liveRemovedIds,
    });
    this.members.clear();
    for (const agentId of merged.keys()) {
      this.members.add(agentId);
    }
  }

  /** Returns whether threads that only the startup copy listed are still shown. */
  commitCached(agents: Map<string, Agent>): boolean {
    const merged = this.storeProjection.commitCached(agents, {
      replaceableIds: this.hotStartIds,
      excludedIds: this.liveRemovedIds,
    });
    const startupOnly = [...this.hotStartIds].some((id) => merged.has(id) && !agents.has(id));
    this.hotStartIds.clear();
    this.liveRemovedIds.clear();
    this.members.clear();
    for (const agentId of merged.keys()) {
      this.members.add(agentId);
    }
    return startupOnly;
  }

  commitCachedAgent(token: AgentLifecycleToken, agent: Agent): boolean {
    this.pendingCacheReads.delete(token.agentId);
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) return false;
    if (this.members.has(agent.id) && !this.hotStartIds.has(agent.id)) return false;
    this.hotStartIds.delete(agent.id);
    this.liveRemovedIds.delete(agent.id);
    this.members.add(agent.id);
    this.storeProjection.accept(agent);
    this.storeProjection.publishActivity(agent);
    return true;
  }

  submitTimelineAgent(token: AgentLifecycleToken, payload: AgentSnapshotPayload): boolean {
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) {
      return false;
    }
    const existing = this.storeProjection.get(token.agentId);
    const timelineAgent = applyLegacyDaemonWorkspaceOwnership({
      serverId: this.serverId,
      agent: normalizeAgentSnapshot(payload, this.serverId),
    });
    // Adoption, reopen, queued messages, provider subagent counts, what the Host says for the
    // thread's starter and leaving the live list can change without changing the activity time.
    // Keep the newer directory fields and still apply timeline details.
    const preserveLiveDirectoryFields =
      existing?.updatedAt.getTime() === timelineAgent.updatedAt.getTime() &&
      token.directoryRevision !== this.directoryRevisions.get(token.agentId);
    const normalized: Agent = {
      ...timelineAgent,
      projectPlacement: timelineAgent.projectPlacement ?? existing?.projectPlacement,
      backgroundWork: preserveLiveDirectoryFields
        ? existing?.backgroundWork
        : timelineAgent.backgroundWork,
      queuedMessageCount: preserveLiveDirectoryFields
        ? existing?.queuedMessageCount
        : timelineAgent.queuedMessageCount,
      activeProviderSubagentCount: preserveLiveDirectoryFields
        ? existing?.activeProviderSubagentCount
        : timelineAgent.activeProviderSubagentCount,
      ...starterFacts((preserveLiveDirectoryFields && existing) || timelineAgent),
      finishedHelperSince: preserveLiveDirectoryFields
        ? existing?.finishedHelperSince
        : timelineAgent.finishedHelperSince,
    };
    const accepted = this.storeProjection.accept(normalized);
    this.hotStartIds.delete(accepted.id);
    this.liveRemovedIds.delete(accepted.id);
    this.members.add(accepted.id);
    this.storeProjection.replacePendingPermissions(accepted);
    this.storeProjection.publishActivity(accepted);
    if (accepted.archivedAt) {
      clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId: accepted.id });
    }
    this.persist([this.agentUpsert(accepted)]);
    return true;
  }

  applyDelta(delta: AgentDirectoryDelta, options?: { summary?: boolean }): void {
    const before = this.members.has(delta.kind === "remove" ? delta.agentId : delta.agent.id);
    const result = this.storeProjection.applyDelta(delta, options);
    if (delta.kind === "remove") {
      this.hotStartIds.delete(delta.agentId);
      this.liveRemovedIds.add(delta.agentId);
      this.members.delete(delta.agentId);
      this.advance(delta.agentId);
    } else {
      this.hotStartIds.delete(delta.agent.id);
      this.liveRemovedIds.delete(delta.agent.id);
      this.members.add(delta.agent.id);
      if (!before) this.advance(delta.agent.id);
      if (Date.parse(delta.agent.updatedAt) === result.agent?.updatedAt.getTime()) {
        this.directoryRevisions.set(delta.agent.id, Symbol());
      }
    }
    if (result.stoppedRunning) this.onStoppedRunning(result.agentId);
    this.persist(
      result.agent
        ? [this.agentUpsert(result.agent)]
        : [{ kind: "agent", type: "delete", id: result.agentId }],
    );
  }

  accept(agent: Agent): Agent {
    const accepted = this.storeProjection.accept(agent);
    if (agent.updatedAt.getTime() === accepted.updatedAt.getTime()) {
      this.directoryRevisions.set(accepted.id, Symbol());
    }
    this.hotStartIds.delete(accepted.id);
    this.liveRemovedIds.delete(accepted.id);
    this.members.add(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    return accepted;
  }

  acceptFetchedAgentDetail(payload: AgentSnapshotPayload): Agent {
    const normalized = applyLegacyDaemonWorkspaceOwnership({
      serverId: this.serverId,
      agent: normalizeAgentSnapshot(payload, this.serverId),
    });
    const accepted = this.storeProjection.accept(normalized);
    this.hotStartIds.delete(accepted.id);
    this.liveRemovedIds.delete(accepted.id);
    this.members.add(accepted.id);
    this.directoryRevisions.set(accepted.id, Symbol());
    this.storeProjection.replacePendingPermissions(accepted);
    this.storeProjection.publishActivity(accepted);
    if (accepted.archivedAt) {
      clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId: accepted.id });
    }
    this.persist([this.agentUpsert(accepted)]);
    return accepted;
  }

  commitSnapshot(
    entries: FetchAgentsEntry[],
    deltas: readonly AgentDirectoryDelta[],
    persist = true,
    {
      summary,
      observedAgentIds,
    }: { summary?: boolean; observedAgentIds?: ReadonlySet<string> } = {},
  ): Map<string, Agent> {
    const previous = this.storeProjection.snapshot();
    const reconciled = reconcileAgentDirectory({ snapshot: entries, deltas });
    const nextIds = new Set(reconciled.map((entry) => entry.agent.id));
    for (const agentId of this.pendingCacheReads) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of this.members) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of nextIds) {
      if (!this.members.has(agentId)) this.advance(agentId);
    }
    for (const agentId of previous.keys()) {
      if (!nextIds.has(agentId)) this.storeProjection.removeFromDirectory(agentId);
    }
    this.members.clear();
    this.pendingCacheReads.clear();
    this.hotStartIds.clear();
    this.liveRemovedIds.clear();
    // A cursor refresh carries untouched cached rows forward without confirming their lists.
    for (const agentId of nextIds) {
      this.members.add(agentId);
      if (!observedAgentIds || observedAgentIds.has(agentId)) {
        this.directoryRevisions.set(agentId, Symbol());
      }
    }
    const agents = this.storeProjection.replaceFetched(reconciled, {
      summary,
      summaryAgentIds: observedAgentIds,
    });
    for (const [agentId, previousAgent] of previous) {
      if (previousAgent.turn.phase === "open" && agents.get(agentId)?.turn.phase === "idle") {
        this.onStoppedRunning(agentId);
      }
    }
    if (persist) {
      this.persist([
        ...Array.from(previous.keys())
          .filter((agentId) => !agents.has(agentId))
          .map((id): DirectoryReplicaMutation => ({ kind: "agent", type: "delete", id })),
        ...Array.from(agents.values(), (value) => this.agentUpsert(value)),
      ]);
    }
    return agents;
  }

  commitChanges(
    entries: FetchAgentsEntry[],
    removals: readonly { id: string }[],
    deltas: readonly AgentDirectoryDelta[],
    options?: { summary?: boolean },
  ): Map<string, Agent> {
    const previous = this.storeProjection.snapshot();
    const merged = new Map<string, FetchAgentsEntry>();
    for (const agent of previous.values()) {
      merged.set(agent.id, projectAgentDirectoryEntry(agent));
    }
    for (const entry of entries) merged.set(entry.agent.id, entry);
    const removalsAsDeltas: AgentDirectoryDelta[] = removals.map(({ id }) => ({
      kind: "remove",
      agentId: id,
    }));
    const touchedIds = new Set([
      ...entries.map((entry) => entry.agent.id),
      ...removals.map(({ id }) => id),
      ...deltas.map((delta) => (delta.kind === "remove" ? delta.agentId : delta.agent.id)),
    ]);
    const agents = this.commitSnapshot(
      Array.from(merged.values()),
      [...removalsAsDeltas, ...deltas],
      false,
      { summary: options?.summary, observedAgentIds: touchedIds },
    );
    this.persist(
      Array.from(touchedIds, (id): DirectoryReplicaMutation => {
        const value = agents.get(id);
        return value ? this.agentUpsert(value) : { kind: "agent", type: "delete", id };
      }),
    );
    return agents;
  }

  archive(agentId: string, archivedAt: string): void {
    this.hotStartIds.delete(agentId);
    this.advance(agentId);
    const archived = this.storeProjection.archive(agentId, archivedAt);
    if (archived) this.persist([this.agentUpsert(archived)]);
    clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId });
  }

  remove(agentId: string): void {
    this.hotStartIds.delete(agentId);
    this.liveRemovedIds.add(agentId);
    this.members.delete(agentId);
    this.advance(agentId);
    this.storeProjection.remove(agentId);
    this.persist([{ kind: "agent", type: "delete", id: agentId }]);
  }

  applyTurnLiveness(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    const wasRunning = this.storeProjection.get(agentId)?.turn.phase === "open";
    const accepted = this.storeProjection.applyTurn(agentId, transition);
    if (!accepted) return;
    this.hotStartIds.delete(agentId);
    this.persist([this.agentUpsert(accepted)]);
    if (wasRunning && accepted.turn.phase === "idle") this.onStoppedRunning(agentId);
  }

  private agentUpsert(agent: Agent): DirectoryReplicaMutation {
    return {
      kind: "agent",
      type: "upsert",
      id: agent.id,
      value: agent,
    };
  }

  private advance(agentId: string): void {
    this.lifecycleVersions.set(agentId, (this.lifecycleVersions.get(agentId) ?? 0) + 1);
    this.directoryRevisions.delete(agentId);
  }
}

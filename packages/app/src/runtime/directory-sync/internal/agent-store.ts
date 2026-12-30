import equal from "fast-deep-equal";
import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { acceptAgentDirectoryUpdate } from "@/utils/agent-directory-update-policy";
import { buildAgentDirectoryState, type AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import {
  derivePendingPermissionKey,
  mergeSummaryAgentDetail,
  normalizeAgentSnapshot,
} from "@/utils/agent-snapshots";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { clearArchiveAgentPending, isAgentArchiving } from "@/hooks/use-archive-agent";
import { queryClient } from "@/data/query-client";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { isAgentOpenInTab } from "@/stores/workspace-layout-store";
import type { PendingPermission } from "@/types/shared";
import { getInitDeferred, getInitKey, rejectInitDeferred } from "@/utils/agent-initialization";
import { reduceTurnLiveness, type TurnLivenessTransition } from "@/timeline/turn-liveness";

function withoutAgent(agentId: string) {
  return <T>(current: Map<string, T>): Map<string, T> => {
    if (!current.has(agentId)) return current;
    const next = new Map(current);
    next.delete(agentId);
    return next;
  };
}

function mergeSnapshotTurn(previous: Agent | undefined, incoming: Agent): Agent {
  if (!previous) return incoming;
  const activeTurn =
    incoming.turn.phase === "open"
      ? { turnId: incoming.turn.turnId, startedAt: incoming.turn.startedAt }
      : null;
  const turn = reduceTurnLiveness(previous.turn, { type: "snapshot", activeTurn });
  return turn === incoming.turn ? incoming : { ...incoming, turn };
}

export class AgentStoreProjection {
  constructor(private readonly serverId: string) {}

  // COMPAT(agentQuestionDelivery): added December 2026; older Hosts omit every answered question.
  private listsWaitingAnswers(): boolean {
    const session = useSessionStore.getState().sessions[this.serverId];
    return session?.serverInfo?.features?.agentQuestionDelivery === true;
  }

  snapshot(): Map<string, Agent> {
    return useSessionStore.getState().sessions[this.serverId]?.agents ?? new Map();
  }

  get(agentId: string): Agent | undefined {
    const session = useSessionStore.getState().sessions[this.serverId];
    return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  }

  commitCached(
    agents: Map<string, Agent>,
    options?: {
      replaceableIds?: ReadonlySet<string>;
      excludedIds?: ReadonlySet<string>;
    },
  ): Map<string, Agent> {
    const merged = new Map<string, Agent>();
    const excluded = options?.excludedIds;
    for (const [agentId, agent] of agents) {
      if (excluded?.has(agentId)) continue;
      merged.set(agentId, agent);
    }
    const replaceable = options?.replaceableIds;
    const incomingNonEmpty = merged.size > 0;
    for (const [agentId, agent] of this.snapshot()) {
      // Allow a fuller IndexedDB baseline to replace/enrich hot-start-only entries that no live
      // update has touched, while always preserving live entries.
      if (incomingNonEmpty && replaceable?.has(agentId)) continue;
      merged.set(agentId, agent);
    }
    for (const agent of merged.values()) this.publishActivity(agent);
    const store = useSessionStore.getState();
    store.setAgents(this.serverId, merged);
    if (merged.size > 0) store.setHasAgentDirectorySnapshot(this.serverId, true);
    return merged;
  }

  publishActivity(agent: Agent): void {
    useSessionStore.getState().setAgentLastActivity(agent.id, agent.lastActivityAt);
  }

  accept(agent: Agent): Agent {
    let accepted = agent;
    const store = useSessionStore.getState();
    // A thread opened before it was listed has a copy of its own, which nothing updates again.
    const detail = store.sessions[this.serverId]?.agentDetails.get(agent.id);
    store.setAgents(this.serverId, (current) => {
      const previous = current.get(agent.id);
      const known = previous ?? detail;
      const merged = mergeSummaryAgentDetail(
        known,
        mergeSnapshotTurn(known, agent),
        this.listsWaitingAnswers(),
      );
      accepted = acceptAgentDirectoryUpdate(previous, merged);
      if (accepted === previous) return current;
      const next = new Map(current);
      next.set(agent.id, accepted);
      return next;
    });
    // Views that read that copy first would go on showing its old questions.
    if (detail && accepted.updatedAt >= detail.updatedAt) {
      store.setAgentDetails(this.serverId, withoutAgent(agent.id));
    }
    return accepted;
  }

  applyDelta(
    delta: AgentDirectoryDelta,
    options?: { summary?: boolean },
  ): {
    agentId: string;
    stoppedRunning: boolean;
    agent?: Agent;
  } {
    if (delta.kind === "remove") {
      this.removeFromDirectory(delta.agentId);
      return { agentId: delta.agentId, stoppedRunning: false };
    }
    const normalized = normalizeAgentSnapshot(delta.agent, this.serverId, {
      summary: options?.summary,
    });
    const session = useSessionStore.getState().sessions[this.serverId];
    const previous = session?.agents.get(normalized.id) ?? session?.agentDetails.get(normalized.id);
    const legacyWorkspaceId =
      previous?.workspaceId ??
      Array.from(session?.workspaces.values() ?? []).find(
        (workspace) =>
          session?.serverInfo?.features?.workspaceMultiplicity !== true &&
          workspace.workspaceDirectory === normalized.cwd,
      )?.id;
    const accepted = this.accept({
      ...normalized,
      workspaceId: normalized.workspaceId ?? legacyWorkspaceId,
      projectPlacement:
        resolveProjectPlacement({ projectPlacement: delta.project, cwd: normalized.cwd }) ??
        previous?.projectPlacement,
    });
    if (accepted.archivedAt) {
      clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId: accepted.id });
    }
    this.replacePendingPermissions(accepted);
    useSessionStore.getState().setAgentLastActivity(accepted.id, accepted.lastActivityAt);
    return {
      agentId: accepted.id,
      stoppedRunning: previous?.turn.phase === "open" && accepted.turn.phase === "idle",
      agent: accepted,
    };
  }

  replaceFetched(
    entries: FetchAgentsEntry[],
    options?: { summary?: boolean; summaryAgentIds?: ReadonlySet<string> },
  ): Map<string, Agent> {
    const { agents: fetched, pendingPermissions } = buildAgentDirectoryState({
      serverId: this.serverId,
      entries,
      summary: options?.summary,
      summaryAgentIds: options?.summaryAgentIds,
    });
    const store = useSessionStore.getState();
    const current = store.sessions[this.serverId]?.agents ?? new Map<string, Agent>();
    const agents = new Map<string, Agent>();
    const listsWaitingAnswers = this.listsWaitingAnswers();
    for (const [agentId, fetchedAgent] of fetched) {
      const existing = current.get(agentId);
      const carriedForwardUntouched =
        options?.summary === true &&
        options.summaryAgentIds !== undefined &&
        !options.summaryAgentIds.has(agentId) &&
        existing !== undefined;
      const merged = carriedForwardUntouched
        ? {
            ...mergeSnapshotTurn(existing, fetchedAgent),
            ...(existing.isSummary ? { isSummary: true } : {}),
            ...(existing.summaryRevision !== undefined
              ? { summaryRevision: existing.summaryRevision }
              : {}),
          }
        : mergeSummaryAgentDetail(
            existing,
            mergeSnapshotTurn(existing, fetchedAgent),
            listsWaitingAnswers,
          );
      agents.set(agentId, existing && equal(existing, merged) ? existing : merged);
      if (fetchedAgent.archivedAt) {
        clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId });
      }
    }
    store.setAgents(this.serverId, agents);
    store.setAgentDetails(this.serverId, (previous) => {
      let next: Map<string, Agent> | null = null;
      for (const agentId of agents.keys()) {
        if (!previous.has(agentId)) continue;
        next ??= new Map(previous);
        next.delete(agentId);
      }
      return next ?? previous;
    });
    store.setAgentLastActivityBatch(
      new Map(Array.from(agents.values(), (agent) => [agent.id, agent.lastActivityAt])),
    );
    store.setPendingPermissions(this.serverId, new Map(pendingPermissions));
    store.setHasHydratedAgents(this.serverId, true);
    return agents;
  }

  replacePendingPermissions(agent: Agent): void {
    const current = useSessionStore.getState().sessions[this.serverId]?.pendingPermissions;
    if (!current || (current.size === 0 && agent.pendingPermissions.length === 0)) return;

    const replacement = new Map<string, PendingPermission>();
    for (const request of agent.pendingPermissions) {
      const key = derivePendingPermissionKey(agent.id, request);
      replacement.set(key, { key, agentId: agent.id, request });
    }
    const previous: PendingPermission[] = [];
    let replacesOtherAgent = false;
    for (const [key, entry] of current) {
      if (entry.agentId === agent.id) previous.push(entry);
      else if (replacement.has(key)) replacesOtherAgent = true;
    }

    // Wire requests are JSON data, including arbitrary input and metadata keys. Comparing their
    // serialized entries also preserves order without calling methods defined by request data.
    if (
      !replacesOtherAgent &&
      previous.length === replacement.size &&
      JSON.stringify(previous) === JSON.stringify([...replacement.values()])
    ) {
      return;
    }

    const pending = new Map(current);
    for (const entry of previous) pending.delete(entry.key);
    for (const [key, entry] of replacement) pending.set(key, entry);
    useSessionStore.getState().setPendingPermissions(this.serverId, pending);
  }

  /**
   * A sub-agent that is open here can leave with its parent, before the server heard of the tab.
   * Nobody here chose that, so what was typed is kept for when the thread is opened again. The
   * server may say more than once that a thread left. Only the first time decides about its draft.
   */
  private keepsDraftOnLeaving(agentId: string): boolean {
    const agent = this.get(agentId);
    if (!agent) return true;
    return (
      Boolean(agent.parentAgentId) &&
      !isAgentArchiving({ queryClient, serverId: this.serverId, agentId }) &&
      isAgentOpenInTab(this.serverId, agentId)
    );
  }

  removeFromDirectory(agentId: string, keepsDraft = this.keepsDraftOnLeaving(agentId)): void {
    const store = useSessionStore.getState();
    const removeKey = withoutAgent(agentId);
    clearArchiveAgentPending({ queryClient, serverId: this.serverId, agentId });
    store.setAgents(this.serverId, removeKey);
    store.setAgentDetails(this.serverId, removeKey);
    store.setQueuedMessages(this.serverId, removeKey);
    store.setInitializingAgents(this.serverId, removeKey);
    store.setPendingPermissions(this.serverId, (current) => {
      const next = new Map(current);
      for (const [key, pending] of next) if (pending.agentId === agentId) next.delete(key);
      return next.size === current.size ? current : next;
    });
    useSessionStore.setState((state) => {
      if (!state.agentLastActivity.has(agentId)) return state;
      const agentLastActivity = new Map(state.agentLastActivity);
      agentLastActivity.delete(agentId);
      return { ...state, agentLastActivity };
    });
    if (!keepsDraft) {
      useDraftStore.getState().clearDraftInput({
        draftKey: buildDraftStoreKey({ serverId: this.serverId, agentId }),
      });
    }
    const initKey = getInitKey(this.serverId, agentId);
    if (getInitDeferred(initKey)) {
      rejectInitDeferred(initKey, new Error("Agent was removed during initialization"));
    }
  }

  remove(agentId: string): void {
    this.removeFromDirectory(agentId, false);
    // Only entity deletion destroys the transcript. A filtered active-list
    // response can arrive after a fresh history response for an archived agent.
    const store = useSessionStore.getState();
    const removeKey = withoutAgent(agentId);
    store.setAgentTimelineCursor(this.serverId, removeKey);
    store.setAgentAuthoritativeHistoryApplied(this.serverId, agentId, false);
    store.setAgentStreamTail(this.serverId, removeKey);
    store.clearAgentStreamHead(this.serverId, agentId);
  }

  archive(agentId: string, archivedAt: string): Agent | null {
    let archived: Agent | null = null;
    useSessionStore.getState().setAgents(this.serverId, (current) => {
      const agent = current.get(agentId);
      if (!agent) return current;
      archived = {
        ...agent,
        turn: { phase: "idle", cancellationRequestId: null },
        archivedAt: new Date(archivedAt),
      };
      const next = new Map(current);
      next.set(agentId, archived);
      return next;
    });
    return archived;
  }

  applyTurn(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): Agent | null {
    const transitions = Array.isArray(transition) ? transition : [transition];
    let accepted: Agent | null = null;
    useSessionStore.getState().setAgents(this.serverId, (current) => {
      const agent = current.get(agentId);
      if (!agent) return current;
      const turn = transitions.reduce(reduceTurnLiveness, agent.turn);
      if (turn === agent.turn) return current;
      accepted = { ...agent, turn };
      const next = new Map(current);
      next.set(agentId, accepted);
      return next;
    });
    return accepted;
  }
}

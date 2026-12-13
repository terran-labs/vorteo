import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo } from "react";
import { usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import equal from "fast-deep-equal";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { refreshProviderSubagents, useProviderSubagentStore } from "./provider-store";
import type { AgentProfile, ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";
import { presetNickname } from "@/agent-profiles/nickname";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";

export interface PaseoSubagentRow {
  kind: "paseo";
  address: AgentAddress;
  id: Agent["id"];
  provider: Agent["provider"];
  title: Agent["title"];
  /** Managed agents have a real title, so the union's task line is always absent for them. */
  description: null;
  subtitle: string | null;
  /** Latest reported token and cost usage, shown in the row's details tooltip. */
  usage?: Agent["lastUsage"] | null;
  status: Agent["status"];
  turn: Agent["turn"];
  requiresAttention: Agent["requiresAttention"];
  /** Permission prompts the worker is stopped on; its turn stays open while it waits. */
  pendingPermissionCount?: number;
  createdAt: Agent["createdAt"];
}

export interface ProviderSubagentRow {
  kind: "provider";
  id: string;
  parentAgentId: string;
  provider: ProviderSubagentDescriptorPayload["provider"];
  // `title` is the subagent type ("Explore", "general-purpose") and repeats across a fan-out;
  // `description` is the task it was given. Both are carried so presentation can choose which
  // one names the row — collapsing them here is what makes every row read alike.
  title: string | null;
  description: string | null;
  /** Compact provider-owned context. The app displays it without interpreting its contents. */
  subtitle: string | null;
  status: ProviderSubagentDescriptorPayload["status"];
  requiresAttention: boolean;
  createdAt: Date;
}

export type SubagentRow = PaseoSubagentRow | ProviderSubagentRow;

/** Open turns are authoritative for managed workers, including turns waiting for input. */
export function isActiveSubagent(row: SubagentRow): boolean {
  return row.kind === "paseo" ? row.turn.phase === "open" : row.status === "running";
}

type SessionStoreSnapshot = ReturnType<typeof useSessionStore.getState>;
type ProviderSubagentStoreSnapshot = ReturnType<typeof useProviderSubagentStore.getState>;

interface SelectSubagentsParams {
  serverId: string;
  parentAgentId: string;
  /** Select children of this provider subagent instead of children of the managed agent. */
  providerParentSubagentId?: string;
}

const EMPTY_SUBAGENT_ROWS: SubagentRow[] = [];
const EMPTY_PROVIDER_SUBAGENT_ROWS: ProviderSubagentRow[] = [];

function toSubagentRow(agent: Agent, profiles: readonly AgentProfile[]): SubagentRow {
  const definition = profiles.find((profile) => profile.id === agent.profile?.id);
  const profileCode = agent.profile
    ? presetNickname({ name: agent.profile.name, nickname: definition?.nickname })
    : "No profile";
  const model = agent.runtimeInfo?.model ?? agent.model ?? "Model not reported";
  const effort = agent.runtimeInfo?.thinkingOptionId ?? agent.thinkingOptionId;
  const subtitle = [profileCode, model, effort].filter(Boolean).join(" · ");
  return {
    kind: "paseo",
    address: { serverId: agent.serverId, agentId: agent.id },
    id: agent.id,
    provider: agent.provider,
    title: agent.title,
    description: null,
    subtitle,
    usage: agent.lastUsage ?? null,
    status: agent.status,
    turn: agent.turn,
    requiresAttention: agent.requiresAttention,
    pendingPermissionCount: agent.pendingPermissions.length,
    createdAt: agent.createdAt,
  };
}

type ChildrenByParent = ReadonlyMap<string, ReadonlyMap<string, readonly Agent[]>>;

const EMPTY_CHILD_AGENTS: readonly Agent[] = [];
const childIndexes = new WeakMap<
  ReadonlyMap<string, Agent>,
  { serverId: string; byParent: ChildrenByParent }
>();

// Parent server → parent agent → unarchived children, built once per agents map. The store
// replaces the map whenever an agent changes, so every lookup until then skips the label parse.
function getChildIndex(agents: ReadonlyMap<string, Agent>, serverId: string): ChildrenByParent {
  const cached = childIndexes.get(agents);
  if (cached?.serverId === serverId) return cached.byParent;
  const byParent = new Map<string, Map<string, Agent[]>>();
  for (const agent of agents.values()) {
    if (agent.archivedAt) continue;
    const parent = getParentAddressFromLabels(agent.labels, serverId);
    if (!parent) continue;
    let byAgent = byParent.get(parent.serverId);
    if (!byAgent) {
      byAgent = new Map();
      byParent.set(parent.serverId, byAgent);
    }
    const children = byAgent.get(parent.agentId);
    if (children) children.push(agent);
    else byAgent.set(parent.agentId, [agent]);
  }
  childIndexes.set(agents, { serverId, byParent });
  return byParent;
}

function childAgentsInSession(
  agents: ReadonlyMap<string, Agent>,
  serverId: string,
  params: SelectSubagentsParams,
): readonly Agent[] {
  return (
    getChildIndex(agents, serverId).get(params.serverId)?.get(params.parentAgentId) ??
    EMPTY_CHILD_AGENTS
  );
}

export function selectSubagentsForParent(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
  profiles: readonly AgentProfile[] = [],
): SubagentRow[] {
  const rows: SubagentRow[] = [];
  for (const serverId in state.sessions) {
    for (const agent of childAgentsInSession(state.sessions[serverId].agents, serverId, params)) {
      if (pendingArchiveIds.has(`${serverId}:${agent.id}`)) continue;
      rows.push(toSubagentRow(agent, profiles));
    }
  }

  if (rows.length === 0) {
    return EMPTY_SUBAGENT_ROWS;
  }

  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

/** Managed children of the parent that `isActiveSubagent` would count, without building rows. */
export function countActiveSubagentsForParent(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const serverId in state.sessions) {
    for (const agent of childAgentsInSession(state.sessions[serverId].agents, serverId, params)) {
      if (agent.turn.phase !== "open") continue;
      if (pendingArchiveIds.size > 0 && pendingArchiveIds.has(`${serverId}:${agent.id}`)) continue;
      count += 1;
    }
  }
  return count;
}

// Session-store selectors run on every store update, including every stream tick, which
// leaves the agent map untouched. Reuse the previous rows until the map changes, and keep
// them when a recompute yields equal rows so the hook's equality check stays O(1).
export function createSubagentsForParentSelector(
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
  profiles: readonly AgentProfile[] = [],
): (state: SessionStoreSnapshot) => SubagentRow[] {
  let previousAgents: Array<[string, Map<string, Agent>]> = [];
  let previousRows: SubagentRow[] | null = null;

  return (state) => {
    const agents = Object.entries(state.sessions).map(
      ([serverId, session]) => [serverId, session.agents] as [string, Map<string, Agent>],
    );
    if (
      previousRows &&
      agents.length === previousAgents.length &&
      agents.every(
        ([serverId, map], index) =>
          previousAgents[index]?.[0] === serverId && previousAgents[index]?.[1] === map,
      )
    ) {
      return previousRows;
    }

    const rows = selectSubagentsForParent(state, params, pendingArchiveIds, profiles);
    previousAgents = agents;
    if (!previousRows || !equal(previousRows, rows)) {
      previousRows = rows;
    }
    return previousRows;
  };
}

export function selectProviderSubagentsForParent(
  state: ProviderSubagentStoreSnapshot,
  params: SelectSubagentsParams,
  supported: boolean,
  nestingSupported = false,
): ProviderSubagentRow[] {
  if (!supported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  if (params.providerParentSubagentId && !nestingSupported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  const rows: ProviderSubagentRow[] = [];
  const prefix = `${params.serverId}\0${params.parentAgentId}\0`;
  for (const [key, subagent] of state.descriptors) {
    if (!key.startsWith(prefix) || state.hiddenFromTrack.has(key)) continue;
    if (
      nestingSupported &&
      (subagent.parentSubagentId ?? null) !== (params.providerParentSubagentId ?? null)
    ) {
      continue;
    }
    rows.push({
      kind: "provider",
      id: subagent.id,
      parentAgentId: subagent.parentAgentId,
      provider: subagent.provider,
      title: subagent.title,
      description: subagent.description,
      subtitle: subagent.subtitle ?? "Model not reported",
      status: subagent.status,
      requiresAttention: subagent.status === "failed",
      createdAt: new Date(subagent.createdAt),
    });
  }
  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

export function useSubagentsForParent(params: SelectSubagentsParams): SubagentRow[] {
  const { profiles, legacyProfiles } = useAgentProfiles(params.serverId);
  const profileDefinitions = useMemo(
    () => [...(profiles ?? []), ...legacyProfiles],
    [profiles, legacyProfiles],
  );
  const { serverId, parentAgentId } = params;
  const pendingArchiveIds = usePendingArchiveAgentKeys();
  const selectPaseoRows = useMemo(
    () =>
      createSubagentsForParentSelector(
        { serverId, parentAgentId },
        pendingArchiveIds,
        profileDefinitions,
      ),
    [serverId, parentAgentId, pendingArchiveIds, profileDefinitions],
  );
  const paseoRows = useStoreWithEqualityFn(useSessionStore, selectPaseoRows, equal);
  const supported = useSessionStore(
    (state) => state.sessions[params.serverId]?.serverInfo?.features?.providerSubagents === true,
  );
  const nestingSupported = useSessionStore(
    (state) =>
      state.sessions[params.serverId]?.serverInfo?.features?.providerSubagentNesting === true,
  );
  const providerRows = useStoreWithEqualityFn(
    useProviderSubagentStore,
    (state) => selectProviderSubagentsForParent(state, params, supported, nestingSupported),
    equal,
  );
  const client = useSessionStore((state) => state.sessions[params.serverId]?.client ?? null);

  useEffect(() => {
    if (!client || !supported) return;
    void refreshProviderSubagents(client, params.serverId, params.parentAgentId).catch(
      () => undefined,
    );
  }, [client, params.parentAgentId, params.serverId, supported]);

  return useMemo(() => {
    if (params.providerParentSubagentId) return providerRows;
    if (providerRows.length === 0) return paseoRows;
    const rows = [...paseoRows, ...providerRows];
    rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    return rows;
  }, [params.providerParentSubagentId, paseoRows, providerRows]);
}

import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import {
  getAgentPresentationIndex,
  type AgentPresentation,
} from "@/subagents/workspace-root-policy";

type MembershipAgent = Pick<Agent, "id" | "workspaceId" | "parentAgentId" | "archivedAt">;
type AgentIdsByWorkspace = ReadonlyMap<string, readonly string[]>;

const NO_AGENT_IDS: readonly string[] = [];

/*
 * Every sidebar workspace row and hover card asks which unarchived threads belong to its
 * workspace, from a store selector that runs on each session-store write, including every
 * stream tick. Answering per row copied, filtered and sorted the host's whole agent map once
 * per row per write. Group the host once per source map and hand each row its own sorted list;
 * the store replaces these maps when an agent changes, so a list never goes stale, and the
 * weak keys drop a replaced host's lists with its maps.
 *
 * The two memberships stay separate. A queue belongs to the workspace its thread is recorded
 * in. A sub-agent count follows the workspace a thread is shown under, which for a child is
 * its root's. Using one for the other would move a child's queue badge to its parent's row.
 */
const recordedIndexes = new WeakMap<ReadonlyMap<string, MembershipAgent>, AgentIdsByWorkspace>();
const presentedIndexes = new WeakMap<ReadonlyMap<string, AgentPresentation>, AgentIdsByWorkspace>();

function groupUnarchivedAgentIds(
  agents: ReadonlyMap<string, MembershipAgent>,
  workspaceIdOf: (agent: MembershipAgent) => string | null | undefined,
): AgentIdsByWorkspace {
  const byWorkspace = new Map<string, string[]>();
  for (const agent of agents.values()) {
    if (agent.archivedAt) continue;
    const workspaceId = workspaceIdOf(agent);
    if (!workspaceId) continue;
    const ids = byWorkspace.get(workspaceId);
    if (ids) ids.push(agent.id);
    else byWorkspace.set(workspaceId, [agent.id]);
  }
  for (const ids of byWorkspace.values()) ids.sort();
  return byWorkspace;
}

/** Sorted ids of the unarchived threads recorded in the workspace. */
export function recordedWorkspaceAgentIds(
  agents: ReadonlyMap<string, MembershipAgent>,
  workspaceId: string,
): readonly string[] {
  let index = recordedIndexes.get(agents);
  if (!index) {
    index = groupUnarchivedAgentIds(agents, (agent) => agent.workspaceId);
    recordedIndexes.set(agents, index);
  }
  return index.get(workspaceId) ?? NO_AGENT_IDS;
}

/**
 * Sorted ids of the unarchived threads shown under the workspace. Pass the host's workspaces
 * once they have hydrated, as for `getAgentPresentationIndex`, which owns the placement rule.
 */
export function presentedWorkspaceAgentIds(
  agents: ReadonlyMap<string, MembershipAgent>,
  workspaces: Map<string, WorkspaceDescriptor> | undefined,
  workspaceId: string,
): readonly string[] {
  // One presentation index exists per agents and workspaces pair, so it identifies both.
  const presentations = getAgentPresentationIndex(agents, workspaces);
  let index = presentedIndexes.get(presentations);
  if (!index) {
    index = groupUnarchivedAgentIds(agents, (agent) => presentations.get(agent.id)?.workspaceId);
    presentedIndexes.set(presentations, index);
  }
  return index.get(workspaceId) ?? NO_AGENT_IDS;
}

const recordedAgentLists = new WeakMap<
  ReadonlyMap<string, MembershipAgent>,
  ReadonlyMap<string, readonly MembershipAgent[]>
>();
const NO_AGENTS: readonly never[] = [];

/**
 * The unarchived threads recorded in the workspace, in the host map's own order. Row badges
 * (checklist progress, review items, open questions) read this instead of scanning the host's
 * whole agent map once per row on every store write.
 */
export function recordedWorkspaceAgents<A extends MembershipAgent>(
  agents: ReadonlyMap<string, A>,
  workspaceId: string,
): readonly A[] {
  let index = recordedAgentLists.get(agents);
  if (!index) {
    const byWorkspace = new Map<string, MembershipAgent[]>();
    for (const agent of agents.values()) {
      if (agent.archivedAt || !agent.workspaceId) continue;
      const list = byWorkspace.get(agent.workspaceId);
      if (list) list.push(agent);
      else byWorkspace.set(agent.workspaceId, [agent]);
    }
    index = byWorkspace;
    recordedAgentLists.set(agents, index);
  }
  // The index was built from this same map, so each list holds its element type.
  return (index.get(workspaceId) as readonly A[] | undefined) ?? NO_AGENTS;
}

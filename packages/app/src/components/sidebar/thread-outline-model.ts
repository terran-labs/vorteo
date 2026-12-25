import { create } from "zustand";
import type { Agent } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { openQuestionCount } from "@/open-questions/model";
import { isInLiveList } from "@/utils/live-list";
import { STATUS_KEY_ORDER, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { createThreadStateEntryTracker } from "@/utils/thread-state-entry";
import { threadStatusState } from "@/utils/workspace-agent-activity";

/**
 * The helpers a thread started, as an outline under its sidebar line: each helper in its own
 * state, nested under the helper that started it, most urgent first. Built once for all of a
 * host's agents and shared by every thread line.
 */

const MAX_SUBAGENT_TREE_DEPTH = 6;

export interface SubagentTreeNode {
  readonly agentId: string;
  readonly parentAgentId: string;
  readonly title: string | null;
  readonly state: SidebarStatusKeyState;
  readonly openQuestions: number;
  readonly enteredAt: Date;
  readonly children: readonly SubagentTreeNode[];
}

export interface RootSubagentSummary {
  readonly totalCount: number;
  readonly highestUrgency: SidebarStatusKeyState | null;
  readonly children: readonly SubagentTreeNode[];
}

export const EMPTY_ROOT_SUBAGENT_SUMMARY: RootSubagentSummary = {
  totalCount: 0,
  highestUrgency: null,
  children: [],
};

const NO_PENDING_ARCHIVE: ReadonlySet<string> = new Set();

/** Holds each helper in its place within its state while it works. */
const outlineEntries = createThreadStateEntryTracker();

function compareSubagentNodes(left: SubagentTreeNode, right: SubagentTreeNode): number {
  return (
    STATUS_KEY_ORDER.indexOf(left.state) - STATUS_KEY_ORDER.indexOf(right.state) ||
    right.enteredAt.getTime() - left.enteredAt.getTime() ||
    left.agentId.localeCompare(right.agentId)
  );
}

function moreUrgentState(
  current: SidebarStatusKeyState | null,
  candidate: SidebarStatusKeyState,
): SidebarStatusKeyState {
  if (current === null) return candidate;
  // The hover key's order lists what needs the owner first.
  return STATUS_KEY_ORDER.indexOf(candidate) < STATUS_KEY_ORDER.indexOf(current)
    ? candidate
    : current;
}

type WorkspaceSubagentMap = ReadonlyMap<string, RootSubagentSummary>;
type SubagentsByWorkspace = ReadonlyMap<string, WorkspaceSubagentMap>;

const subagentTreeIndexes = new WeakMap<ReadonlyMap<string, Agent>, SubagentsByWorkspace>();

function buildChildrenByParent(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string | null,
  pendingArchive: ReadonlySet<string>,
): Map<string, Map<string, Agent[]>> {
  const byWorkspace = new Map<string, Map<string, Agent[]>>();
  for (const agent of agents.values()) {
    if (!isInLiveList(agent) || !agent.workspaceId) continue;
    if (workspaceId !== null && agent.workspaceId !== workspaceId) continue;
    if (pendingArchive.has(agent.id)) continue;
    const parentAgent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
    if (isWorkspaceRootAgent(agent, parentAgent)) continue;
    if (!agent.parentAgentId || !parentAgent || parentAgent.archivedAt) continue;
    if (pendingArchive.has(parentAgent.id)) continue;

    let parentsMap = byWorkspace.get(agent.workspaceId);
    if (!parentsMap) {
      parentsMap = new Map();
      byWorkspace.set(agent.workspaceId, parentsMap);
    }
    const siblings = parentsMap.get(agent.parentAgentId);
    if (siblings) siblings.push(agent);
    else parentsMap.set(agent.parentAgentId, [agent]);
  }
  return byWorkspace;
}

function buildSubtree(
  agents: ReadonlyMap<string, Agent>,
  parentAgentId: string,
  childrenByParent: ReadonlyMap<string, Agent[]>,
  visited: Set<string>,
  depth: number,
): { nodes: SubagentTreeNode[]; totalCount: number; highestUrgency: SidebarStatusKeyState | null } {
  if (depth >= MAX_SUBAGENT_TREE_DEPTH) {
    return { nodes: [], totalCount: 0, highestUrgency: null };
  }
  const directChildren = childrenByParent.get(parentAgentId);
  if (!directChildren || directChildren.length === 0) {
    return { nodes: [], totalCount: 0, highestUrgency: null };
  }

  const nodes: SubagentTreeNode[] = [];
  let totalCount = 0;
  let highestUrgency: SidebarStatusKeyState | null = null;

  for (const child of directChildren) {
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    const state = threadStatusState(agents, child);
    const nested = buildSubtree(agents, child.id, childrenByParent, visited, depth + 1);
    const node: SubagentTreeNode = {
      agentId: child.id,
      parentAgentId,
      title: child.title ?? null,
      state,
      openQuestions: openQuestionCount(child.questions),
      enteredAt: outlineEntries.enteredAt(child.id, state, child),
      children: nested.nodes,
    };
    nodes.push(node);
    totalCount += 1 + nested.totalCount;
    highestUrgency = moreUrgentState(highestUrgency, state);
    if (nested.highestUrgency !== null) {
      highestUrgency = moreUrgentState(highestUrgency, nested.highestUrgency);
    }
    visited.delete(child.id);
  }

  nodes.sort(compareSubagentNodes);
  return { nodes, totalCount, highestUrgency };
}

function summarizeWorkspaceSubagents(
  agents: ReadonlyMap<string, Agent>,
  childrenByParent: ReadonlyMap<string, Agent[]>,
): WorkspaceSubagentMap {
  const summaries = new Map<string, RootSubagentSummary>();
  for (const parentAgentId of childrenByParent.keys()) {
    const visited = new Set<string>([parentAgentId]);
    const built = buildSubtree(agents, parentAgentId, childrenByParent, visited, 0);
    if (built.totalCount > 0) {
      summaries.set(parentAgentId, {
        totalCount: built.totalCount,
        highestUrgency: built.highestUrgency,
        children: built.nodes,
      });
    }
  }
  return summaries;
}

function subagentIndexForAgents(agents: ReadonlyMap<string, Agent>): SubagentsByWorkspace {
  const cached = subagentTreeIndexes.get(agents);
  if (cached) return cached;
  const byWorkspace = buildChildrenByParent(agents, null, NO_PENDING_ARCHIVE);
  const index = new Map<string, WorkspaceSubagentMap>();
  for (const [wsId, childrenByParent] of byWorkspace) {
    index.set(wsId, summarizeWorkspaceSubagents(agents, childrenByParent));
  }
  subagentTreeIndexes.set(agents, index);
  return index;
}

export function buildWorkspaceSubagentTree(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
  rootAgentId: string,
  pendingArchive: ReadonlySet<string> = NO_PENDING_ARCHIVE,
): RootSubagentSummary {
  if (pendingArchive.size === 0) {
    return (
      subagentIndexForAgents(agents).get(workspaceId)?.get(rootAgentId) ??
      EMPTY_ROOT_SUBAGENT_SUMMARY
    );
  }
  if (pendingArchive.has(rootAgentId)) return EMPTY_ROOT_SUBAGENT_SUMMARY;
  const childrenByParent = buildChildrenByParent(agents, workspaceId, pendingArchive).get(
    workspaceId,
  );
  if (!childrenByParent) return EMPTY_ROOT_SUBAGENT_SUMMARY;
  const visited = new Set<string>([rootAgentId]);
  const built = buildSubtree(agents, rootAgentId, childrenByParent, visited, 0);
  if (built.totalCount === 0) return EMPTY_ROOT_SUBAGENT_SUMMARY;
  return {
    totalCount: built.totalCount,
    highestUrgency: built.highestUrgency,
    children: built.nodes,
  };
}

function sameSubagentTreeNodes(
  left: readonly SubagentTreeNode[],
  right: readonly SubagentTreeNode[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((node, index) => {
    const other = right[index];
    return (
      node.agentId === other.agentId &&
      node.parentAgentId === other.parentAgentId &&
      node.title === other.title &&
      node.state === other.state &&
      node.openQuestions === other.openQuestions &&
      node.enteredAt.getTime() === other.enteredAt.getTime() &&
      sameSubagentTreeNodes(node.children, other.children)
    );
  });
}

export function sameRootSubagentSummary(
  left: RootSubagentSummary,
  right: RootSubagentSummary,
): boolean {
  if (left === right) return true;
  return (
    left.totalCount === right.totalCount &&
    left.highestUrgency === right.highestUrgency &&
    sameSubagentTreeNodes(left.children, right.children)
  );
}

interface SidebarSubagentFoldState {
  overridesByParent: ReadonlyMap<string, boolean>;
  setParentExpanded: (parentAgentId: string, expanded: boolean) => void;
  setAllOverrides: (expanded: boolean) => void;
}

export const useSidebarSubagentFoldStore = create<SidebarSubagentFoldState>((set) => ({
  overridesByParent: new Map(),
  setParentExpanded: (parentAgentId, expanded) =>
    set((state) => {
      const overridesByParent = new Map(state.overridesByParent);
      overridesByParent.set(parentAgentId, expanded);
      return { overridesByParent };
    }),
  setAllOverrides: (expanded) =>
    set((state) => {
      if (state.overridesByParent.size === 0) return state;
      const overridesByParent = new Map<string, boolean>();
      for (const parentId of state.overridesByParent.keys()) {
        overridesByParent.set(parentId, expanded);
      }
      return { overridesByParent };
    }),
}));

/** A state that asks something of the owner; its line reads lit instead of calm. */
export function threadWantsYou(state: SidebarStatusKeyState): boolean {
  return (
    state === "needs_input" || state === "failed" || state === "stalled" || state === "attention"
  );
}

/** The thread open on screen, for the lines of one workspace. */
export interface OpenThread {
  /** The thread or helper on screen, when this workspace is the one open. */
  agentId: string | null;
  /** Threads and helpers above it in this workspace. */
  ancestorIds: ReadonlySet<string>;
}

export const NO_OPEN_THREAD: OpenThread = { agentId: null, ancestorIds: new Set() };

/**
 * How a thread line draws against the open thread. A line is lit when its thread is on screen, or
 * when a helper below it is on screen while that helper's own line is not offered. A thread that
 * holds the open helper unfolds by default. A manual fold takes precedence.
 */
export function resolveThreadLineOutline(input: {
  agentId: string;
  open: OpenThread;
  /** Helper outlines are offered: the sidebar is focused on one project. */
  outlines: boolean;
  /** The explicit choice, or null to follow the open helper. */
  unfolded: boolean | null;
  helperCount: number;
}): { lit: boolean; pill: boolean; expanded: boolean } {
  const holdsOpen = input.open.ancestorIds.has(input.agentId);
  const pill = input.outlines && input.helperCount > 0;
  const expanded = pill && (input.unfolded ?? holdsOpen);
  return {
    lit: input.open.agentId === input.agentId || (holdsOpen && !expanded),
    pill,
    expanded,
  };
}

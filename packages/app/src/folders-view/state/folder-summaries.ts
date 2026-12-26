import { useMemo, useState } from "react";
import { shallow } from "zustand/shallow";
import { useIsDockedChrome } from "@/appearance/shape";
import { sumFoldedFolders } from "@/folders-view/model/rollup";
import { foldersTopDown, threadWithHelpers, type FolderTree } from "@/folders-view/model/rows";
import { treeFolderIdForSpace } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { openQuestionCount } from "@/open-questions/model";
import type { Agent } from "@/stores/session-store";
import { checklistProgress, type ChecklistProgress } from "@/task-checklist/progress";
import { threadWorkedForBy } from "@/utils/workspace-agent-activity";
import { isSystemManagedWorkspace } from "@/workspace/lifecycle/system-workspace";
import type { FolderSidebarThread } from "./folder-view-threads";
import { createUnchangedKeeper } from "./keep-unchanged";

/**
 * What a folded folder's row says for everything in it; its checklist is every thread's, summed. A
 * Space's folder also says when its Space last changed and what changed there while it is open, for
 * no row in it does.
 */
export interface FolderSummary extends ChecklistProgress {
  openQuestions: number;
  queuedMessages: number;
  workingHelpers: number;
  /** When a Space in it, or with a thread in it, last changed state. */
  changedAt: number | null;
  /** Lines changed in the Spaces in it, or in its own Space, each directory counted once. */
  additions: number;
  deletions: number;
  /** A Space's own folder. */
  ofSpace: boolean;
}

const NOTHING: FolderSummary = {
  openQuestions: 0,
  queuedMessages: 0,
  workingHelpers: 0,
  changedAt: null,
  additions: 0,
  deletions: 0,
  ofSpace: false,
  completed: 0,
  total: 0,
  active: 0,
  blocked: 0,
  credit: 0,
};

/** What one agent adds to its folder's summary, and what says whose folder that is. */
interface AgentShare
  extends
    ChecklistProgress,
    Pick<Agent, "id" | "serverId" | "workspaceId" | "parentAgentId" | "archivedAt"> {
  openQuestions: number;
  queuedMessages: number;
  /** Helpers its provider runs inside it. */
  ownHelpers: number;
  working: boolean;
}

function shareOf(agent: Agent): AgentShare {
  const { id, serverId, workspaceId, parentAgentId, archivedAt } = agent;
  return {
    id,
    serverId,
    workspaceId,
    parentAgentId,
    archivedAt,
    openQuestions: openQuestionCount(agent.questions),
    queuedMessages: agent.queuedMessageCount ?? 0,
    ownHelpers: agent.activeProviderSubagentCount ?? 0,
    working: agent.turn.phase === "open",
    ...checklistProgress(agent.tasks ?? []),
  };
}

type AgentsByServer = ReadonlyMap<string, ReadonlyMap<string, Agent>>;

/**
 * Every agent's share, and the same list while no share changed. The agent map is replaced by every
 * update of any thread, so an agent is read only when it is new, and most updates end here.
 */
export function createShareReader() {
  const read = new WeakMap<Agent, AgentShare>();
  let shares: readonly AgentShare[] = [];
  function shareFor(agent: Agent): AgentShare {
    const known = read.get(agent);
    if (known) return known;
    const share = shareOf(agent);
    read.set(agent, share);
    return share;
  }
  return (agentsByServer: AgentsByServer): readonly AgentShare[] => {
    const next = Array.from(agentsByServer.values(), (agents) =>
      Array.from(agents.values(), shareFor),
    ).flat();
    const unchanged =
      next.length === shares.length &&
      next.every((share, index) => share === shares[index] || shallow(share, shares[index]));
    if (!unchanged) shares = next;
    return shares;
  };
}

interface FolderSummariesInput {
  tree: FolderTree<FolderSidebarThread>;
  shares: readonly AgentShare[];
  pendingArchiveByServer: ReadonlyMap<string, ReadonlySet<string>>;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
}

/** Each thread with the helpers that have no row of their own, which its folder speaks for too. */
function agentsByThread(
  agents: ReadonlyMap<string, AgentShare>,
  pendingArchive: ReadonlySet<string> | undefined,
): { own: Map<string, AgentShare[]>; workingHelpers: Map<string, number> } {
  const own = new Map<string, AgentShare[]>();
  const workingHelpers = new Map<string, number>();
  const threadOf = (agent: AgentShare) => threadWorkedForBy(agent, agents) ?? agent;
  for (const agent of agents.values()) {
    if (agent.archivedAt || pendingArchive?.has(agent.id)) continue;
    const thread = threadOf(agent);
    const members = own.get(thread.id);
    if (members) members.push(agent);
    else own.set(thread.id, [agent]);
    const parent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
    // A helper that runs in another Space still works for the thread that started it.
    if (parent && !parent.archivedAt && agent.working) {
      const starter = threadOf(parent).id;
      workingHelpers.set(starter, (workingHelpers.get(starter) ?? 0) + 1);
    }
  }
  return { own, workingHelpers };
}

export function summarizeFoldedFolders({
  tree,
  shares,
  pendingArchiveByServer,
  workspaceEntries,
}: FolderSummariesInput): Map<string, FolderSummary> {
  const agentsByServer = new Map<string, Map<string, AgentShare>>();
  for (const share of shares) {
    const agents = agentsByServer.get(share.serverId);
    if (agents) agents.set(share.id, share);
    else agentsByServer.set(share.serverId, new Map([[share.id, share]]));
  }
  const byServer = new Map<string, ReturnType<typeof agentsByThread>>();
  function membersOf(serverId: string) {
    const known = byServer.get(serverId);
    if (known) return known;
    const agents = agentsByServer.get(serverId) ?? new Map<string, AgentShare>();
    const members = agentsByThread(agents, pendingArchiveByServer.get(serverId));
    byServer.set(serverId, members);
    return members;
  }
  const sums = sumFoldedFolders(tree, NOTHING, (sum, thread) => {
    const members = membersOf(thread.serverId);
    const space = workspaceEntries.get(`${thread.serverId}:${thread.spaceId}`);
    const next = {
      ...sum,
      workingHelpers: sum.workingHelpers + (members.workingHelpers.get(thread.id) ?? 0),
    };
    // Workspaces the system runs stay out of completion progress, as on a thread's own row.
    const counted = !isSystemManagedWorkspace(space, true);
    for (const agent of members.own.get(thread.id) ?? []) {
      next.openQuestions += agent.openQuestions;
      next.queuedMessages += agent.queuedMessages;
      next.workingHelpers += agent.ownHelpers;
      if (!counted) continue;
      next.completed += agent.completed;
      next.total += agent.total;
      next.active += agent.active;
      next.blocked += agent.blocked;
      next.credit += agent.credit;
    }
    return next;
  });
  return withSpaceFacts({ tree, workspaceEntries, sums });
}

type SpaceFacts = Pick<FolderSummary, "changedAt" | "additions" | "deletions">;

function factsOf(spaces: Iterable<SidebarWorkspaceEntry>): SpaceFacts {
  let changedAt: number | null = null;
  // Spaces that share a directory show the same changes.
  const diffs = new Map<string, NonNullable<SidebarWorkspaceEntry["diffStat"]>>();
  for (const { serverId, workspaceDirectory, workspaceKey, statusEnteredAt, diffStat } of spaces) {
    if (statusEnteredAt) changedAt = Math.max(changedAt ?? 0, statusEnteredAt.getTime());
    if (diffStat) {
      diffs.set(workspaceDirectory ? `${serverId}:${workspaceDirectory}` : workspaceKey, diffStat);
    }
  }
  let additions = 0;
  let deletions = 0;
  for (const diff of diffs.values()) {
    additions += diff.additions;
    deletions += diff.deletions;
  }
  return { changedAt, additions, deletions };
}

/** Adds what the Spaces say: to each folded folder those in it, and to a Space's folder its own. */
function withSpaceFacts({
  tree,
  workspaceEntries,
  sums,
}: Pick<FolderSummariesInput, "tree" | "workspaceEntries"> & {
  sums: Map<string, FolderSummary>;
}): Map<string, FolderSummary> {
  const spaceOfFolder = new Map<string, SidebarWorkspaceEntry>();
  for (const space of workspaceEntries.values()) {
    spaceOfFolder.set(treeFolderIdForSpace(space.serverId, space.workspaceId), space);
  }
  const below = new Map<string, Set<SidebarWorkspaceEntry>>();
  // Innermost first, so each folder finds the Spaces of the folders inside it.
  for (const node of foldersTopDown(tree).toReversed()) {
    const { id } = node.folder;
    const own = spaceOfFolder.get(id);
    const spaces = new Set<SidebarWorkspaceEntry>(own ? [own] : []);
    for (const child of node.children) {
      if (child.kind === "folder") {
        for (const space of below.get(child.folder.id) ?? []) spaces.add(space);
        continue;
      }
      for (const { thread } of threadWithHelpers(child)) {
        const space = workspaceEntries.get(`${thread.serverId}:${thread.spaceId}`);
        if (space) spaces.add(space);
      }
    }
    below.set(id, spaces);
    const sum = sums.get(id);
    if (own) sums.set(id, { ...(sum ?? NOTHING), ...factsOf([own]), ofSpace: true });
    // Pinned draws an open folder folded; what its threads add up to stays with their own rows.
    else if (sum || node.pinned) sums.set(id, { ...(sum ?? NOTHING), ...factsOf(spaces) });
  }
  return sums;
}

export type FolderSummaries = ReadonlyMap<string, FolderSummary>;

const NO_SHARES: readonly AgentShare[] = [];

export function createSummaryKeeper() {
  const keep = createUnchangedKeeper<readonly [string, FolderSummary]>({
    keyOf: ([folderId]) => folderId,
    same: ([, previous], [, next]) => shallow(previous, next),
  });
  let shown: readonly (readonly [string, FolderSummary])[] | null = null;
  let summaries: FolderSummaries = new Map();
  return (next: FolderSummaries): FolderSummaries => {
    const kept = keep([...next]);
    if (kept !== shown) summaries = new Map(kept);
    shown = kept;
    return summaries;
  };
}

/**
 * The folders' summaries, beside the tree and not in it: a checklist tick or a queued message
 * changes one folder's summary, and neither the tree nor any other row. Only the docked look draws
 * what the threads add up to, so without it no thread is read.
 */
export function useFolderSummaries({
  tree,
  agentsByServer,
  pendingArchiveByServer,
  workspaceEntries,
}: Omit<FolderSummariesInput, "shares"> & { agentsByServer: AgentsByServer }): FolderSummaries {
  const [readShares] = useState(createShareReader);
  const [keepUnchangedSummaries] = useState(createSummaryKeeper);
  const docked = useIsDockedChrome();
  const shares = useMemo(
    () => (docked ? readShares(agentsByServer) : NO_SHARES),
    [agentsByServer, docked, readShares],
  );
  return useMemo(
    () =>
      keepUnchangedSummaries(
        summarizeFoldedFolders({ tree, shares, pendingArchiveByServer, workspaceEntries }),
      ),
    [keepUnchangedSummaries, pendingArchiveByServer, shares, tree, workspaceEntries],
  );
}

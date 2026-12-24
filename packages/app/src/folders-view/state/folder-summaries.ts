import { useMemo, useState } from "react";
import { shallow } from "zustand/shallow";
import { useIsDockedChrome } from "@/appearance/shape";
import { sumFoldedFolders } from "@/folders-view/model/rollup";
import type { FolderTree } from "@/folders-view/model/rows";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { openQuestionCount } from "@/open-questions/model";
import type { Agent } from "@/stores/session-store";
import { checklistProgress, type ChecklistProgress } from "@/task-checklist/progress";
import { threadWorkedForBy } from "@/utils/workspace-agent-activity";
import { isSystemManagedWorkspace } from "@/workspace/lifecycle/system-workspace";
import type { FolderSidebarThread } from "./folder-view-threads";
import { createUnchangedKeeper } from "./keep-unchanged";

/** What a folded folder's row says for everything in it; its checklist is every thread's, summed. */
export interface FolderSummary extends ChecklistProgress {
  openQuestions: number;
  queuedMessages: number;
  workingHelpers: number;
  /** When a Space with a thread in it last changed state, as the Space's own row dates it. */
  changedAt: number | null;
}

const NOTHING: FolderSummary = {
  openQuestions: 0,
  queuedMessages: 0,
  workingHelpers: 0,
  changedAt: null,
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
  return sumFoldedFolders(tree, NOTHING, (sum, thread) => {
    const members = membersOf(thread.serverId);
    const space = workspaceEntries.get(`${thread.serverId}:${thread.spaceId}`);
    const changedAt = space?.statusEnteredAt?.getTime() ?? null;
    const next = {
      ...sum,
      workingHelpers: sum.workingHelpers + (members.workingHelpers.get(thread.id) ?? 0),
      changedAt: changedAt === null ? sum.changedAt : Math.max(changedAt, sum.changedAt ?? 0),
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
}

export type FolderSummaries = ReadonlyMap<string, FolderSummary>;

const NO_SHARES: readonly AgentShare[] = [];
const NO_SUMMARIES: FolderSummaries = new Map();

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
 * The folded folders' summaries, beside the tree and not in it: a checklist tick or a queued message
 * changes one folder's summary, and neither the tree nor any other row. Only the docked look draws
 * them, so nothing is added up without it.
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
      docked
        ? keepUnchangedSummaries(
            summarizeFoldedFolders({ tree, shares, pendingArchiveByServer, workspaceEntries }),
          )
        : NO_SUMMARIES,
    [docked, keepUnchangedSummaries, pendingArchiveByServer, shares, tree, workspaceEntries],
  );
}

import { shallow } from "zustand/shallow";
import {
  folderViewThreadKey,
  type FolderViewThread,
  type FolderViewThreadKey,
} from "@/folders-view/model/rows";
import {
  readThreadPinnedAtLabel,
  resolveEffectiveThreadPinnedAt,
  THREAD_PINNED_AT_LABEL,
  type PinnedThreadOptimisticEntry,
} from "@/hooks/use-sidebar-thread-pins";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { Agent } from "@/stores/session-store";
import {
  buildOwnerWaitIndex,
  ownerWaitTotal,
  type ThreadOwnerWait,
} from "@/open-questions/owner-wait";
import {
  buildWorkspaceHelperRows,
  buildWorkspaceThreadRows,
  type WorkspaceThreadRow,
} from "@/utils/workspace-agent-activity";

export interface FolderSidebarThread extends FolderViewThread {
  /** The workspace the thread runs in: its Space's, or one that Space's row also lists. */
  workspaceId: string;
  row: WorkspaceThreadRow;
  /** What waits for the owner in this thread and in every thread under it. */
  ownerWait?: number;
  /** Since when the oldest question among them has waited; null when only approvals wait. */
  ownerWaitSince?: string | null;
}

interface FolderSidebarThreadsInput {
  agentsByServer: ReadonlyMap<string, ReadonlyMap<string, Agent>>;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  managedWorkspaceIdsByKey?: ReadonlyMap<string, readonly string[]>;
  /** Each daemon's threads whose archive Undo is still pending; they are not drawn, as today. */
  pendingArchiveByServer?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * A thread another thread started reads Done once it finished: its starter reads the result,
   * not the owner. Off, it reads Ready to review as a thread of its own does.
   */
  startedThreadsReadDone?: boolean;
}

/** One host's index of what waits for the owner, kept while its threads and pending archives stay. */
const ownerWaitsByAgents = new WeakMap<
  ReadonlyMap<string, Agent>,
  { pending: ReadonlySet<string> | undefined; waits: ReadonlyMap<string, ThreadOwnerWait> }
>();

function ownerWaitsOf(
  agents: ReadonlyMap<string, Agent>,
  pending: ReadonlySet<string> | undefined,
): ReadonlyMap<string, ThreadOwnerWait> {
  const kept = ownerWaitsByAgents.get(agents);
  if (kept && kept.pending === pending) return kept.waits;
  const waits = buildOwnerWaitIndex({ agents: agents.values(), pendingArchive: pending });
  ownerWaitsByAgents.set(agents, { pending, waits });
  return waits;
}

/** A finished thread whose starter is still there to read it has nothing for the owner to review. */
function rowForStarted(
  row: WorkspaceThreadRow,
  agent: Agent,
  agents: ReadonlyMap<string, Agent>,
): WorkspaceThreadRow {
  if ((row.state !== "attention" && row.state !== "done") || !agent.parentAgentId) return row;
  const starter = agents.get(agent.parentAgentId);
  return starter && !starter.archivedAt ? { ...row, state: "done", finishedForStarter: true } : row;
}

export function toFolderSidebarThreads({
  agentsByServer,
  workspaceEntries,
  managedWorkspaceIdsByKey,
  pendingArchiveByServer,
  startedThreadsReadDone = false,
}: FolderSidebarThreadsInput): FolderSidebarThread[] {
  const threads: FolderSidebarThread[] = [];
  for (const entry of workspaceEntries.values()) {
    const agents = agentsByServer.get(entry.serverId);
    if (!agents) continue;

    const workspaceIds = [
      entry.workspaceId,
      ...(managedWorkspaceIdsByKey?.get(entry.workspaceKey) ?? []),
    ];
    const pending = pendingArchiveByServer?.get(entry.serverId);
    const waits = ownerWaitsOf(agents, pending);
    const rowsBy = (build: typeof buildWorkspaceThreadRows) =>
      workspaceIds.flatMap((workspaceId) =>
        build(agents, workspaceId, pending).map((row) => ({ workspaceId, row })),
      );
    const own = rowsBy(buildWorkspaceThreadRows);
    // Threads started by another thread of the same Space: drawn only under that thread.
    const helpers = new Set(rowsBy(buildWorkspaceHelperRows));
    for (const item of [...own, ...helpers]) {
      const { workspaceId, row } = item;
      const agent = agents.get(row.agentId);
      if (!agent) continue;
      threads.push({
        serverId: entry.serverId,
        id: agent.id,
        title: row.title,
        labels: agent.labels,
        spaceId: entry.workspaceId,
        projectKey: entry.projectViewKey,
        directoryKey: entry.projectViewKey,
        worktree: entry.workspaceKind === "worktree",
        starterId: agent.parentAgentId,
        helperOnly: helpers.has(item),
        archived: false,
        workspaceId,
        row: startedThreadsReadDone ? rowForStarted(row, agent, agents) : row,
        ownerWait: ownerWaitTotal(waits.get(agent.id)?.withDescendants),
        ownerWaitSince: waits.get(agent.id)?.withDescendants.oldestAskedAt ?? null,
      });
    }
  }
  return threads;
}

/** Whether a thread is filed, ordered and drawn the same. */
export function sameFolderSidebarThread(
  { row, labels, ...thread }: FolderSidebarThread,
  { row: otherRow, labels: otherLabels, ...other }: FolderSidebarThread,
): boolean {
  return shallow(thread, other) && shallow(labels, otherLabels) && shallow(row, otherRow);
}

/**
 * The threads the owner pinned, by the sidebar's own pin (the thread's pinned-at label, with a pin
 * or unpin still in flight shown as it will be). The folder sidebar draws them first within the
 * folder each shows in; the Pinned section stays as it is.
 */
export function folderPinnedThreads(
  threads: readonly FolderViewThread[],
  overrides: Readonly<Record<string, PinnedThreadOptimisticEntry>>,
): ReadonlySet<FolderViewThreadKey> {
  const pinned = new Set<FolderViewThreadKey>();
  for (const thread of threads) {
    const pinnedAt = resolveEffectiveThreadPinnedAt({
      serverId: thread.serverId,
      agentId: thread.id,
      serverPinnedAt: pinnedAtLabel(thread.labels),
      overrides,
    });
    if (pinnedAt !== null) pinned.add(folderViewThreadKey(thread));
  }
  return pinned;
}

/** The sidebar's pin label, read from a thread's labels, whose values are not all text. */
function pinnedAtLabel(labels: FolderViewThread["labels"]): string | null {
  const raw = labels?.[THREAD_PINNED_AT_LABEL];
  return typeof raw === "string"
    ? readThreadPinnedAtLabel({ [THREAD_PINNED_AT_LABEL]: raw })
    : null;
}

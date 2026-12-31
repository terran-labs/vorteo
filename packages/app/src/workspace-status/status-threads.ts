import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { Agent } from "@/stores/session-store";
import {
  sameWorkspaceThreadRows,
  threadRowBuilder,
  type WorkspaceThreadRow,
} from "@/utils/workspace-agent-activity";

/** A thread as the status and recent views list it: its line, and the times that order it. */
export interface StatusThread {
  row: WorkspaceThreadRow;
  /** Orders it in its status group. */
  recentAt: Date;
  /** When the owner last wrote in it, or its start where they never did. */
  writtenAt: Date;
}

interface StatusThreadsInput {
  workspace: Pick<SidebarWorkspaceEntry, "workspaceId" | "factoryIssue">;
  agents: ReadonlyMap<string, Agent>;
  pendingArchive?: ReadonlySet<string>;
  /** See `deriveEffectiveWorkspaceStatus`. */
  startedThreadsReadDone?: boolean;
  /** A terminal here finished and nobody has looked at it. */
  terminalFinished?: boolean;
}

/**
 * When something last happened in a thread. `updatedAt` is left out, because the Host also moves
 * it for upkeep of its own. A working thread is dated by its turn and the owner's last message:
 * its activity moves with every line it writes, which would reshuffle the group as it is read.
 */
function threadRecentAt(row: WorkspaceThreadRow, agent: Agent): Date {
  const working = row.state === "running";
  const times = working
    ? [row.enteredAt, agent.lastUserMessageAt]
    : [agent.lastActivityAt, agent.attentionTimestamp, agent.lastUserMessageAt];
  return new Date(Math.max(...times.map((time) => time?.getTime() ?? 0)));
}

export function compareRecentFirst(left: StatusThread, right: StatusThread): number {
  return (
    right.recentAt.getTime() - left.recentAt.getTime() ||
    left.row.agentId.localeCompare(right.row.agentId)
  );
}

/** A workspace's own threads, newest first. A thread it started inside itself shows on its starter. */
export function workspaceStatusThreads({
  workspace,
  agents,
  pendingArchive,
  startedThreadsReadDone,
  terminalFinished,
}: StatusThreadsInput): StatusThread[] {
  const rows = threadRowBuilder(startedThreadsReadDone)(
    agents,
    workspace.workspaceId,
    pendingArchive,
  );
  const threads = rows
    .flatMap((row) => {
      const agent = agents.get(row.agentId);
      if (!agent) return [];
      // A Factory issue worker's finished turn is not news for the owner.
      const quiet = workspace.factoryIssue !== undefined && row.state === "attention";
      const shown: WorkspaceThreadRow = quiet ? { ...row, state: "done" } : row;
      return [
        {
          row: shown,
          recentAt: threadRecentAt(shown, agent),
          writtenAt: agent.lastUserMessageAt ?? agent.createdAt,
        },
      ];
    })
    .sort(compareRecentFirst);
  // A terminal has no row, so the newest thread beside it carries its result while it is idle.
  const newest = threads[0];
  const listed = threads.some(({ row }) => row.state === "attention");
  if (terminalFinished && !listed && newest?.row.state === "done") {
    threads[0] = { ...newest, row: { ...newest.row, state: "attention" } };
  }
  return threads;
}

export function sameStatusThreads(
  left: readonly StatusThread[],
  right: readonly StatusThread[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      ({ recentAt, writtenAt }, index) =>
        recentAt.getTime() === right[index]?.recentAt.getTime() &&
        writtenAt.getTime() === right[index]?.writtenAt.getTime(),
    ) &&
    sameWorkspaceThreadRows(
      left.map(({ row }) => row),
      right.map(({ row }) => row),
    )
  );
}

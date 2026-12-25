import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import { runRowState, seenRunKey } from "@/graph-runs/model";
import { i18n } from "@/i18n/i18next";
import { earlierWait } from "@/open-questions/long-wait";
import type { FolderSidebarThread } from "./folder-view-threads";

/** One Date for as long as a run is unchanged: rows are compared by it, and a new one redraws. */
const enteredAtOf = new WeakMap<GraphRunSummary, Date>();

function enteredAt(run: GraphRunSummary): Date {
  const known = enteredAtOf.get(run);
  if (known) return known;
  const at = new Date(run.endedAt ?? run.startedAt ?? 0);
  enteredAtOf.set(run, at);
  return at;
}

interface PlacedRun {
  serverId: string;
  run: GraphRunSummary;
  /** The thread that started it, when it is drawn. */
  starter: FolderSidebarThread | undefined;
  /** The threads doing its steps that are drawn. */
  steps: readonly FolderSidebarThread[];
  /** It went wrong, and its page was opened since. */
  wasSeen: boolean;
}

function runRow({ serverId, run, starter, steps, wasSeen }: PlacedRun): FolderSidebarThread {
  const { runId } = run;
  const title = run.name?.trim() || i18n.t("graphRuns.untitled");
  const near = starter ?? steps[0];
  const { spaceId, projectKey, directoryKey, workspaceId } = near ?? NOWHERE;
  return {
    serverId,
    id: runId,
    title,
    labels: null,
    spaceId,
    projectKey,
    directoryKey,
    worktree: false,
    starterId: starter ? starter.id : null,
    helperOnly: run.state === "ended",
    archived: false,
    isRun: true,
    // What its steps ask counts for the run, as what a thread's helpers ask counts for it.
    ownerWait: steps.reduce((sum, step) => sum + (step.ownerWait ?? 0), 0),
    ownerWaitSince: steps.reduce<string | null>(
      (oldest, step) => earlierWait(oldest, step.ownerWaitSince ?? null),
      null,
    ),
    workspaceId,
    row: {
      agentId: runId,
      title,
      state: runRowState(run, wasSeen),
      openQuestions: 0,
      enteredAt: enteredAt(run),
      run,
    },
  };
}

/** The place of a run with none of its threads in the sidebar. */
const NOWHERE = { spaceId: null, projectKey: null, directoryKey: null, workspaceId: "" };

/**
 * Puts the runs of graphs in the sidebar's one list. A run stands under the thread that started it,
 * and the threads doing its steps stand under the run, so nesting, folds, counts and the most
 * urgent state are the tree's own and need no second rule.
 *
 * A run whose starting thread is not drawn keeps a row of its own while it is going or damaged. An
 * ended one leaves the sidebar with that thread, because runs cannot be archived yet.
 */
export function withGraphRuns({
  threads,
  runsByServer,
  seen,
}: {
  threads: FolderSidebarThread[];
  runsByServer: ReadonlyMap<string, readonly GraphRunSummary[]>;
  /** Runs that went wrong and were looked at, by `seenRunKey`. */
  seen: ReadonlySet<string>;
}): FolderSidebarThread[] {
  if (runsByServer.size === 0) return threads;
  const keyOf = (serverId: string, id: string) => `${serverId}:${id}`;
  const drawn = new Map(threads.map((thread) => [keyOf(thread.serverId, thread.id), thread]));
  const runOfThread = new Map<string, string>();
  const rows: FolderSidebarThread[] = [];
  for (const [serverId, runs] of runsByServer) {
    for (const run of runs) {
      const { runId, startedByAgentId, threadIds = [] } = run;
      const starter = drawn.get(keyOf(serverId, startedByAgentId ?? ""));
      if (!starter && run.state === "ended") continue;
      const steps = threadIds.flatMap((id) => {
        const thread = drawn.get(keyOf(serverId, id));
        // A thread the run only borrowed keeps its place.
        return thread && thread.starterId === startedByAgentId ? [thread] : [];
      });
      for (const step of steps) runOfThread.set(keyOf(serverId, step.id), runId);
      const wasSeen = seen.has(seenRunKey(serverId, runId));
      rows.push(runRow({ serverId, run, starter, steps, wasSeen }));
    }
  }
  if (rows.length === 0) return threads;
  const placed = threads.map((thread) => {
    const runId = runOfThread.get(keyOf(thread.serverId, thread.id));
    return runId === undefined ? thread : { ...thread, starterId: runId };
  });
  return [...placed, ...rows];
}

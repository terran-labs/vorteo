import type { GraphRunDetail, GraphRunNode, GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";

/**
 * How a run and its steps are shown. The daemon says every state as plain text, so a word this app
 * does not know, from a newer daemon, is shown as nothing special instead of failing.
 */

const GOING_STATES: ReadonlySet<string> = new Set(["working", "needs-input", "paused"]);

/** Stop is offered while there is something left to stop. */
export function canStopRun(state: string): boolean {
  return GOING_STATES.has(state);
}

/** The run went wrong and stays that way, so it asks for a look until it had one. */
export function runWentWrong(run: Pick<GraphRunSummary, "state" | "endKind">): boolean {
  return run.state === "damaged" || (run.state === "ended" && run.endKind === "failed");
}

/** The key a run that was looked at is remembered by. */
export function seenRunKey(serverId: string, runId: string): string {
  return `${serverId}:${runId}`;
}

/** A run's state in the words and marks a thread has. */
export function runRowState(
  run: Pick<GraphRunSummary, "state" | "endKind">,
  seen: boolean,
): SidebarStatusKeyState {
  if (runWentWrong(run)) return seen ? "done" : "failed";
  switch (run.state) {
    case "needs-input":
      return "needs_input";
    case "working":
    case "stopping":
      return "running";
    case "ended":
      return "done";
    // Paused, or a word from a newer daemon: not over, so it is never folded away as done.
    default:
      return "waiting";
  }
}

/** The mark beside a step, or null for a step the run has not come to. */
export function stepMark(node: Pick<GraphRunNode, "state" | "needsInput">) {
  if (node.needsInput) return "needs_input";
  switch (node.state) {
    case "needs-input":
      return "needs_input";
    case "at-work":
      return "running";
    case "waiting-for-room":
      return "waiting";
    case "failed":
      return "failed";
    case "done":
    case "stopped":
      return "done";
    default:
      return null;
  }
}

export interface GraphRunTreeNode {
  node: GraphRunNode;
  children: GraphRunTreeNode[];
}

/**
 * The drawing's groups, from the flat list the daemon sends. An item whose group is not in the
 * list is drawn at the top, so nothing the daemon sent goes missing.
 */
export function runTree(nodes: readonly GraphRunNode[]): GraphRunTreeNode[] {
  const byId = new Map<string, GraphRunTreeNode>();
  const top: GraphRunTreeNode[] = [];
  for (const node of nodes) {
    const item: GraphRunTreeNode = { node, children: [] };
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    (parent?.children ?? top).push(item);
    byId.set(node.id, item);
  }
  return top;
}

/** Whether a place is on a path that was not taken, or in a side or entry the run went on without. */
export function passedByOf(nodes: readonly GraphRunNode[]): (place: string) => boolean {
  const branches = nodes.filter((node) => node.taken === false || node.state === "skipped");
  return (place) => branches.some(({ id }) => place === id || place.startsWith(`${id}.`));
}

/** The place of the end a finished run came to, or null when more than one could be it. */
export function endReached(
  run: Pick<GraphRunDetail, "state" | "end" | "endKind" | "nodes">,
  passedBy: (place: string) => boolean,
): string | null {
  if (run.state !== "ended" || run.endKind === "stopped") return null;
  const ends = run.nodes.filter(
    ({ kind, name, id }) => kind === "end" && name === run.end && !passedBy(id),
  );
  return ends.length === 1 ? (ends[0]?.id ?? null) : null;
}

/**
 * The place to have in view at first: the one that waits for You, which can also be a group or a
 * step that failed. Else the step going on now, or the last one that was started.
 */
export function placeInView(nodes: readonly GraphRunNode[]): string | undefined {
  const asking = nodes.find((node) => stepMark(node) === "needs_input");
  if (asking) return asking.id;
  const steps = nodes.filter(({ kind }) => kind === "step");
  const now = steps.find(({ state }) => NOW_STATES.has(state ?? ""));
  const last = steps.findLast(({ state }) => state !== undefined && state !== "not-started");
  return (now ?? last ?? steps[0])?.id;
}

const NOW_STATES: ReadonlySet<string> = new Set(["at-work", "waiting-for-room"]);

/** The list with one run as it is now. A run the list does not have is the newest one. */
export function withChangedRun(
  runs: readonly GraphRunSummary[],
  changed: GraphRunSummary,
): GraphRunSummary[] {
  return runs.some(({ runId }) => runId === changed.runId)
    ? runs.map((run) => (run.runId === changed.runId ? changed : run))
    : [changed, ...runs];
}

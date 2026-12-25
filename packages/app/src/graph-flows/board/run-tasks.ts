import type { GraphRunDetail, GraphRunNode, GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { FlowTask, TaskPlace, TaskReason } from "./tasks";

const FINISHED_LIMIT = 20;

/** States in which a run is going on, so one with no step at work is between two of them. */
const GOING_STATES = new Set(["working", "paused", "stopping"]);

/** The runs of one flow, split by whether they can still move. */
export function runsOfFlow(runs: readonly GraphRunSummary[], flowId: string) {
  const own = runs.filter((run) => run.graphId === flowId);
  return {
    open: own.filter((run) => run.state !== "ended"),
    ended: own.filter((run) => run.state === "ended"),
  };
}

/** A damaged run has no steps to read. */
export function hasSteps(run: GraphRunSummary): boolean {
  return run.state !== "damaged";
}

/** A run numbers the entries of a For each, `3.e:0.0`, where a flow has only its step, `3.0`. */
function placeInFlow(nodeId: string): string {
  return nodeId.replace(/\.e:[^.]+/g, "");
}

/** Where a run is and why it stands there. `nodes` is null when its steps could not be read. */
export function placeRun(
  run: Pick<GraphRunSummary, "state">,
  nodes: readonly GraphRunNode[] | null,
): { at: TaskPlace; reason: TaskReason | null } {
  if (run.state === "ended") return { at: "finished", reason: null };
  if (run.state === "damaged") return { at: "unknown", reason: { kind: "damaged" } };
  const asking = nodes?.find((node) => node.needsInput);
  if (asking || run.state === "needs-input") {
    const reason: TaskReason = {
      kind: "asks",
      // Trouble in a repeat is asked about at the repeat, which has no name.
      step: asking?.name ?? null,
      questionId: asking?.questionId ?? null,
    };
    return { at: "needs-input", reason };
  }
  if (!nodes) return { at: "unknown", reason: { kind: "unread" } };
  const steps = nodes.filter((node) => node.kind === "step");
  const atWork = steps.filter((node) => node.state === "at-work");
  const first = atWork.at(0);
  if (first) {
    const name = first.name ?? "";
    const also = new Set(atWork.map((node) => node.name ?? ""));
    also.delete(name);
    return {
      at: { step: name, place: placeInFlow(first.id) },
      reason: also.size > 0 ? { kind: "also", steps: [...also] } : null,
    };
  }
  const queued = steps.find((node) => node.state === "waiting-for-room");
  if (queued) return { at: "waiting", reason: { kind: "room", step: queued.name ?? "" } };
  return GOING_STATES.has(run.state)
    ? { at: "waiting", reason: null }
    : { at: "unknown", reason: { kind: "unread" } };
}

function runTask(run: GraphRunSummary, detail: GraphRunDetail | null): FlowTask {
  // The steps and the state they were read with belong together.
  const shown = detail ?? run;
  return {
    key: run.runId,
    label: null,
    title: detail?.request?.trim() || run.name?.trim() || null,
    ...placeRun(shown, detail?.nodes ?? null),
    machine: null,
    threads: [],
    pull: null,
    url: null,
    run: shown,
  };
}

function endedAt(run: GraphRunSummary): number {
  const time = Date.parse(run.endedAt ?? run.startedAt ?? "");
  return Number.isFinite(time) ? time : 0;
}

/**
 * The runs of a flow as tasks. `details` holds the steps of the open runs: undefined while they
 * are on their way, when the run is left out, and null when they could not be read.
 */
export function runTasks(input: {
  open: readonly GraphRunSummary[];
  ended: readonly GraphRunSummary[];
  details: ReadonlyMap<string, GraphRunDetail | null | undefined>;
  truncated: boolean;
}): { tasks: FlowTask[]; reading: boolean; moreFinished: boolean } {
  const { open, ended, details, truncated } = input;
  const read = open.filter((run) => !hasSteps(run) || details.get(run.runId) !== undefined);
  const newest = ended.toSorted((left, right) => endedAt(right) - endedAt(left));
  const finished = newest.slice(0, FINISHED_LIMIT);
  return {
    tasks: [
      ...read.map((run) => runTask(run, details.get(run.runId) ?? null)),
      ...finished.map((run) => runTask(run, null)),
    ],
    reading: read.length < open.length,
    moreFinished: truncated || finished.length < ended.length,
  };
}

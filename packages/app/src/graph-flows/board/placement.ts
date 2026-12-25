import type { FlowTask, FlowTaskList, TaskPlace } from "./tasks";

/** One step of a flow, as the board needs it: an id that is stable within the flow and a name. */
export interface FlowStep {
  id: string;
  name: string;
}

export type BoardColumnKind = "needs-input" | "waiting" | "step" | "elsewhere" | "finished";

export interface BoardColumn {
  id: string;
  kind: BoardColumnKind;
  /** Set for steps only; the other columns have fixed words. */
  name: string | null;
  tasks: FlowTask[];
  /** False when there may be tasks nobody has read, so their number is unknown. */
  known: boolean;
  /** Older tasks belong here too and are not shown. */
  more: boolean;
}

const PLAN = { step: "Plan" };
const BUILD = { step: "Build" };

/**
 * Factory's stages against the steps of the "Factory: one issue" flow. The Lean stages and the
 * shorter list the GitHub queue uses agree on every word they share, so one table serves both.
 */
const FACTORY_STAGE_PLACES = new Map<string, TaskPlace>([
  ["queued", "waiting"],
  ["deferred", "waiting"],
  ["claimed", PLAN],
  ["planning", PLAN],
  ["plan-ready", PLAN],
  ["building", BUILD],
  ["repair", BUILD],
  ["sent-back", BUILD],
  ["checks", { step: "Checks" }],
  ["review", { step: "Review" }],
  ["accepting", { step: "Accept" }],
  ["approved", { step: "Merge" }],
  ["merging", { step: "Merge" }],
  ["merged", "finished"],
  ["parked", "needs-input"],
  ["blocked", "needs-input"],
]);

const REPORTED_STEPS: ReadonlySet<string> = new Set(
  [...FACTORY_STAGE_PLACES.values()].flatMap((at) => (typeof at === "string" ? [] : [at.step])),
);

/**
 * The steps Factory can say an issue is at. A column for any other would always be empty, as if
 * no issue ever got there.
 */
export function reportedSteps(steps: readonly FlowStep[]): FlowStep[] {
  return steps.filter(({ name }) => REPORTED_STEPS.has(name));
}

/** Null for a stage this app does not know, or one that says only who holds the issue. */
export function placeFactoryStage(stage: string): TaskPlace | null {
  return FACTORY_STAGE_PLACES.get(stage) ?? null;
}

/**
 * The board of a flow: what needs you, what waits, one column per step, what is finished. A task
 * at a step this flow does not have, or whose step nobody knows, gets a column of its own, so no
 * task ever disappears.
 */
export function boardColumns(
  steps: readonly FlowStep[],
  {
    tasks,
    waitingKnown,
    moreFinished,
  }: Pick<FlowTaskList, "tasks" | "waitingKnown" | "moreFinished">,
): BoardColumn[] {
  const fixed = (kind: "needs-input" | "waiting" | "finished"): BoardColumn => ({
    id: kind,
    kind,
    name: null,
    tasks: tasks.filter((task) => task.at === kind),
    known: kind !== "waiting" || waitingKnown,
    more: kind === "finished" && moreFinished,
  });
  const byStep = new Map<string, BoardColumn>();
  const stepColumns = steps.map(({ id, name }): BoardColumn => {
    const column: BoardColumn = {
      id: `step:${id}`,
      kind: "step",
      name,
      tasks: [],
      known: true,
      more: false,
    };
    if (!byStep.has(name)) byStep.set(name, column);
    return column;
  });
  const elsewhere: BoardColumn = {
    id: "elsewhere",
    kind: "elsewhere",
    name: null,
    tasks: [],
    known: true,
    more: false,
  };
  const columnOf = (at: TaskPlace): BoardColumn | null => {
    if (at === "unknown") return elsewhere;
    if (typeof at === "string") return null;
    const exact = stepColumns.find(({ id, name }) => id === `step:${at.place}` && name === at.step);
    return exact ?? byStep.get(at.step) ?? elsewhere;
  };
  for (const task of tasks) columnOf(task.at)?.tasks.push(task);
  return [
    fixed("needs-input"),
    fixed("waiting"),
    ...stepColumns,
    ...(elsewhere.tasks.length ? [elsewhere] : []),
    fixed("finished"),
  ];
}

import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";

export function isDoneTask(task: AgentTaskItem): boolean {
  return task.completed || task.status === "completed";
}

/** The steps an open question says it is holding up: their next move is the owner's. */
export function stepsAwaitingAnswers(
  questions: readonly AgentQuestion[] | null | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const question of questions ?? []) {
    if (question.status !== "open") continue;
    for (const id of question.blocks ?? []) ids.add(id);
  }
  return ids;
}

export interface ArrangedChecklist {
  /** Unfinished steps an open question is holding up, in the plan's order. */
  needsYou: AgentTaskItem[];
  /** The rest of the plan still to do, in the plan's order. */
  ahead: AgentTaskItem[];
  /** Finished steps, in the plan's order. */
  done: AgentTaskItem[];
}

/**
 * The checklist as a plan read from the top: a step waiting on the owner's answer first, then
 * the steps still to do in the order the plan (or the owner's drag) gave them, then what is
 * done. Nothing is reordered while the owner edits; the card shows the plain order then.
 */
export function arrangeChecklist(
  tasks: readonly AgentTaskItem[],
  awaitingAnswer: ReadonlySet<string>,
): ArrangedChecklist {
  const arranged: ArrangedChecklist = { needsYou: [], ahead: [], done: [] };
  for (const task of tasks) {
    if (isDoneTask(task)) arranged.done.push(task);
    else if (task.source === "vorteo" && task.id && awaitingAnswer.has(task.id))
      arranged.needsYou.push(task);
    else arranged.ahead.push(task);
  }
  return arranged;
}

/**
 * Done steps fold behind one line once there are at least this many and something is still to
 * do. A single done step costs no more room than the line that would fold it.
 */
export const DONE_FOLD_THRESHOLD = 2;

export function foldsDoneSteps(arranged: ArrangedChecklist): boolean {
  const unfinished = arranged.needsYou.length + arranged.ahead.length;
  return unfinished > 0 && arranged.done.length >= DONE_FOLD_THRESHOLD;
}

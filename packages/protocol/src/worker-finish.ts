import type { AgentGoalState } from "./agent-goals.js";
import type { AgentLifecycleStatus } from "./agent-lifecycle.js";
import type { AgentQuestion } from "./agent-questions.js";
import type { UsageLimitHold } from "./usage-limit.js";
import { hasActiveUsageLimitHold } from "./usage-limit-hold.js";

/**
 * Why a managed worker is not finished, in the order checked. Clear finished archives exactly
 * the workers with no hold, and the daemon's guarded archive refuses a worker with one. The app
 * and the daemon both decide with `workerHold`, so the card's count and the daemon's answer use
 * one rule.
 */
export type WorkerHold = "needs_you" | "failed" | "working" | "waiting";

/** The bulk archive's choice: only failed workers, or finished and failed ones. */
export type WorkerArchiveMode = "failed" | "stopped";

interface WaitTask {
  completed: boolean;
  status?: string;
}

/** What a thread's own record says about it, read the same way by the app and the daemon. */
export interface WorkerFinishFacts {
  status: AgentLifecycleStatus;
  /** A turn is open or about to start. */
  turnOpen: boolean;
  /** Set when its last turn failed; any later completed, started or cancelled turn clears it. */
  lastError?: string | null;
  /** Provider permission prompts and retained async questions waiting for an answer. */
  pendingPermissionCount: number;
  /**
   * The question box: open owner questions need the owner unless postponed; answered ones
   * wait to be delivered.
   */
  questions?:
    | readonly Pick<AgentQuestion, "status" | "answerDeliveredAt" | "audience" | "postponedAt">[]
    | null;
  /** Open questions under quiet supervisor review; the supervisor's reply or promotion will wake the thread. */
  triageQuestions?: readonly Pick<AgentQuestion, "status">[] | null;
  /** Checklist items: a blocked or review item waits on something that will wake the thread. */
  tasks?: readonly WaitTask[] | null;
  usageLimitHold?: Pick<UsageLimitHold, "releasedAt" | "optOut" | "gaveUp"> | null;
  quotaPausedAt?: string | null;
  goalState?: AgentGoalState | null;
}

/** Open questions that ask for the owner now. One the owner postponed is open but not counted. */
export function countOpenQuestions(
  questions:
    | readonly Pick<AgentQuestion, "status" | "audience" | "postponedAt">[]
    | null
    | undefined,
): number {
  return (questions ?? []).filter(
    (question) =>
      question.status === "open" && question.audience !== "supervisor" && !question.postponedAt,
  ).length;
}

/** Something on the thread's record that will wake it. */
export function hasRecordedWait(facts: WorkerFinishFacts): boolean {
  const waitingTask = (facts.tasks ?? []).some(
    (task) => !task.completed && (task.status === "blocked" || task.status === "review"),
  );
  const undeliveredAnswer = (facts.questions ?? []).some(
    (question) => question.status === "answered" && !question.answerDeliveredAt,
  );
  const supervisorQuestion =
    (facts.questions ?? []).some(
      (question) => question.status === "open" && question.audience === "supervisor",
    ) || (facts.triageQuestions ?? []).some((question) => question.status === "open");
  // The owner's later answer wakes the thread, so a postponed question keeps it from being cleared.
  const postponedQuestion = (facts.questions ?? []).some(
    (question) => question.status === "open" && Boolean(question.postponedAt),
  );
  const usageHeld = hasActiveUsageLimitHold(facts);
  const goal = facts.goalState?.goal?.status;
  return (
    waitingTask ||
    undeliveredAnswer ||
    supervisorQuestion ||
    postponedQuestion ||
    usageHeld ||
    goal === "active" ||
    goal === "usageLimited"
  );
}

/** The facts the rule decides on, with the question box and the record already summarised. */
export interface WorkerHoldInput {
  status: AgentLifecycleStatus;
  turnOpen: boolean;
  lastError?: string | null;
  pendingPermissionCount: number;
  openQuestionCount: number;
  recordedWait: boolean;
  /** Active usage-limit hold (not released, opted out, or gave up) or team quota pause. */
  usageLimitHeld?: boolean;
}

/**
 * A worker's own hold, not counting the workers it started; null when it is finished. It is
 * finished when it stopped (`idle`, or `closed` once its idle session was released) without an
 * error, nothing asks for the owner, and nothing on its record will wake it.
 */
export function workerHoldOf(input: WorkerHoldInput): WorkerHold | null {
  if (input.pendingPermissionCount > 0 || input.openQuestionCount > 0) return "needs_you";
  if (input.usageLimitHeld) {
    return input.turnOpen || input.status === "running" || input.status === "initializing"
      ? "working"
      : "waiting";
  }
  if (input.status === "error") return "failed";
  const stopped = input.status === "idle" || input.status === "closed";
  if (!stopped || input.turnOpen) return "working";
  if (input.lastError) return "failed";
  return input.recordedWait ? "waiting" : null;
}

export function workerHold(facts: WorkerFinishFacts): WorkerHold | null {
  return workerHoldOf({
    status: facts.status,
    turnOpen: facts.turnOpen,
    lastError: facts.lastError,
    pendingPermissionCount: facts.pendingPermissionCount,
    openQuestionCount: countOpenQuestions(facts.questions),
    recordedWait: hasRecordedWait(facts),
    usageLimitHeld: hasActiveUsageLimitHold(facts),
  });
}

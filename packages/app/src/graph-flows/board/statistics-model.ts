import type { FactoryLeanView } from "../../../../../plugins/factory/shared/lean";
import type { FactoryReads } from "./factory-tasks";
import type { FlowTask } from "./tasks";

export const STATISTICS_DAYS = 14;

/** What a flow did and is doing. Null stands for a figure nobody records, never for zero. */
export interface FlowStatistics {
  needsInput: number;
  /** Null while the queue has not been read. */
  waiting: number | null;
  inProgress: number;
  repairing: number;
  /** Tasks finished on each of the last days, oldest first, ending today. */
  finishedPerDay: readonly number[] | null;
  /** Hours each finished task took. */
  hoursPerTask: readonly number[] | null;
  /** Pull requests whose checks have finished, and how many of those pass. */
  checks: { finished: number; passing: number };
}

const REPAIR_STAGES = new Set(["repair", "sent-back"]);

export function flowStatistics(input: {
  tasks: readonly FlowTask[];
  waitingKnown: boolean;
  repairing: number;
  finishedPerDay: FlowStatistics["finishedPerDay"];
  hoursPerTask: FlowStatistics["hoursPerTask"];
}): FlowStatistics {
  const { tasks, waitingKnown, repairing, finishedPerDay, hoursPerTask } = input;
  const open = tasks.filter((task) => task.at !== "finished");
  const checks = open.map((task) => task.pull?.checks);
  const passing = checks.filter((state) => state === "passing").length;
  return {
    needsInput: open.filter((task) => task.at === "needs-input").length,
    waiting: waitingKnown ? open.filter((task) => task.at === "waiting").length : null,
    inProgress: open.filter((task) => typeof task.at === "object").length,
    repairing,
    finishedPerDay,
    hoursPerTask,
    checks: { passing, finished: passing + checks.filter((state) => state === "failing").length },
  };
}

/** Issues in repair now: by Factory's own stage, or by the queue's on a host without one. */
export function issuesInRepair({ status, view, queue }: FactoryReads): number {
  const lines = status?.issues ?? view?.inFlight ?? queue?.issues ?? [];
  return lines.filter((line) => REPAIR_STAGES.has(line.stage)).length;
}

const DAY_MS = 86_400_000;

function dayNumber(time: number): number {
  const date = new Date(time);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

/**
 * Issues finished per day, from the betas that carried them. An issue counts once, on the day of
 * its first beta. Null when the host keeps no release history.
 */
export function countFinishedPerDay(
  betas: FactoryLeanView["betas"] | undefined,
  now: number,
): number[] | null {
  if (!betas) return null;
  const first = new Map<number, number>();
  for (const beta of betas) {
    const day = dayNumber(Date.parse(beta.at));
    for (const { issue } of beta.contents) {
      if (issue !== null) first.set(issue, Math.min(day, first.get(issue) ?? day));
    }
  }
  return countDays(first.values(), now);
}

/** How many of these moments fall on each of the last days, oldest first, ending today. */
export function countPerDay(times: readonly number[], now: number): number[] {
  return countDays(times.map(dayNumber), now);
}

function countDays(days: Iterable<number>, now: number): number[] {
  const perDay = Array.from({ length: STATISTICS_DAYS }, () => 0);
  const today = dayNumber(now);
  for (const day of days) {
    const index = STATISTICS_DAYS - 1 - (today - day);
    if (index >= 0 && index < STATISTICS_DAYS) perDay[index]! += 1;
  }
  return perDay;
}

export function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

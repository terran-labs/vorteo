import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { GraphStatistics } from "@getpaseo/protocol/graphs";
import { median } from "@/screens/factory/overview-model";
import { countPerDay } from "./statistics-model";

/** Runs by how they ended. A word from a newer host is in none of the three. */
export function countEnds(ended: GraphStatistics["runs"]["ended"]) {
  const of = (kind: string) =>
    ended.reduce((total, end) => (end.kind === kind ? total + end.runs : total), 0);
  return { done: of("done"), failed: of("failed"), stopped: of("stopped") };
}

/** What the host counts nowhere, from the finished runs it listed. */
export function listedRunFigures(ended: readonly GraphRunSummary[], now: number) {
  const finished = ended.filter((run) => run.endKind === "done");
  const ends = finished.map((run) => Date.parse(run.endedAt ?? ""));
  const took = finished
    .map((run, index) => ends[index]! - Date.parse(run.startedAt ?? ""))
    .filter((ms) => ms >= 0);
  return {
    middleMs: median(took),
    timed: took.length,
    perDay: countPerDay(
      ends.filter((time) => Number.isFinite(time)),
      now,
    ),
  };
}

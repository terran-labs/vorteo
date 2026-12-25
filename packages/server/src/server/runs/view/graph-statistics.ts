import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { GraphStatistics } from "@getpaseo/protocol/graphs";

import { stepAt } from "../engine/decide.js";
import { stepsOf, type SavedGraph } from "../graph/schema.js";
import { ticketLabel } from "../daemon/labels.js";
import { summaryOfRun, type RunToShow } from "./run-view.js";

interface StepCount {
  ran: number;
  ranAgain: number;
  mostTries: number;
  tookMs: number[];
}

export interface RunCount {
  /** Counts a run, or the summary that stands for one whose record cannot be read. */
  add(run: RunToShow | GraphRunSummary): void;
  total(): GraphStatistics;
}

function middleOf(sorted: number[]): number {
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : Math.round((sorted[half - 1] + sorted[half]) / 2);
}

/** When it started and when each move was written. One unreadable time would spoil a whole total. */
function hasReadableTimes({ start, moves }: RunToShow): boolean {
  const times = [start.startedAt, ...moves.map((move) => move.at)];
  return times.every((time) => Number.isFinite(Date.parse(time)));
}

/** How the runs of one graph have gone. `newest` gives the steps their order. */
export function countRuns(newest: SavedGraph | null): RunCount {
  const runs = { started: 0, underWay: 0, needsInput: 0, damaged: 0 };
  const ends = new Map<string, GraphStatistics["runs"]["ended"][number]>();
  const steps = new Map<string, StepCount>();
  let questionsAsked = 0;

  function countOf(name: string): StepCount {
    const known = steps.get(name);
    if (known) return known;
    const count = { ran: 0, ranAgain: 0, mostTries: 0, tookMs: [] };
    steps.set(name, count);
    return count;
  }
  for (const { name } of newest ? stepsOf(newest.items) : []) countOf(name);

  function countState(run: RunToShow): void {
    const { state, end, endKind } = summaryOfRun(run);
    if (end === undefined) {
      runs.underWay += 1;
      if (state === "needs-input") runs.needsInput += 1;
      return;
    }
    const known = ends.get(end) ?? { end, kind: endKind ?? "", runs: 0 };
    ends.set(end, { ...known, runs: known.runs + 1 });
  }

  function countSteps({ graph, moves }: RunToShow): void {
    const triesAt = new Map<string, number>();
    /** Null once it finished. The record may hold the same start or finish twice. */
    const beganAt = new Map<string, number | null>();
    for (const move of moves) {
      if (move.move === "asked-you") questionsAsked += 1;
      if (move.move !== "started" && move.move !== "finished") continue;
      const { place } = move.ticket;
      const step = stepAt(graph, place);
      if (!step) continue;
      const count = countOf(step.name);
      const ticket = ticketLabel(move.ticket);
      if (move.move === "finished") {
        // A step that could not begin finishes too, and took no time.
        const began = beganAt.get(ticket) ?? null;
        if (began !== null) count.tookMs.push(Math.max(0, Date.parse(move.at) - began));
        beganAt.set(ticket, null);
        continue;
      }
      if (beganAt.has(ticket)) continue;
      if (move.link.kind === "question") questionsAsked += 1;
      const tries = (triesAt.get(place) ?? 0) + 1;
      triesAt.set(place, tries);
      beganAt.set(ticket, Date.parse(move.at));
      count.ran += 1;
      if (tries > 1) count.ranAgain += 1;
      count.mostTries = Math.max(count.mostTries, tries);
    }
  }

  return {
    add(run) {
      runs.started += 1;
      if ("state" in run || !hasReadableTimes(run)) {
        runs.damaged += 1;
        return;
      }
      countState(run);
      countSteps(run);
    },
    total() {
      return {
        runs: {
          ...runs,
          ended: [...ends.values()].toSorted((left, right) => right.runs - left.runs),
        },
        steps: Array.from(steps, ([name, { tookMs, ...count }]) => {
          const sorted = tookMs.toSorted((left, right) => left - right);
          const slowestMs = sorted.at(-1);
          if (slowestMs === undefined) return { name, ...count };
          return { name, ...count, took: { middleMs: middleOf(sorted), slowestMs } };
        }),
        questionsAsked,
      };
    },
  };
}

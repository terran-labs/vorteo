import { decide, judgeFinish, stepAt, type NamedValues } from "../engine/decide.js";
import { isTrouble, type GraphStep, type SavedGraph } from "../graph/schema.js";
import type { Move, MoveBody, StepLink, Ticket } from "../record/moves.js";

/**
 * Follows work that something else does through a graph. It writes the moves a run would make and
 * makes none of them: no thread starts, no command runs and nobody is asked. Whether the graph
 * would have gone the same way is all it finds out.
 */

/** One thing that was done outside the run, in the words of the graph. */
export interface Deed {
  /** The step it finished. Null when it cut short whatever step was open. */
  step: string | null;
  /** The outcome of the step, or the reason a step was cut short. */
  outcome: string;
  /** The commit or the plan it was done on. */
  on: string | null;
  /** The thread that did it, when one did and it is known. */
  thread: string | null;
  values: NamedValues;
  /**
   * How far it was seen. "inferred" follows from something later that needs it. "graph-only" is a
   * step nobody but the graph has. "carried-over" was approved on the commit before.
   */
  basis: "seen" | "inferred" | "graph-only" | "carried-over";
}

/** Why a step may be cut short, and the outcome each step of the graph has for it. */
export type CutShortOutcomes = Record<string, Record<string, string>>;

export type Standing =
  | { kind: "at"; steps: string[] }
  | { kind: "asks-you"; outcome: string }
  | { kind: "ended"; end: string };

/** Where a run is after every move that was due is written. */
export interface Followed {
  moves: Move[];
  standing: Standing;
}

export type FollowVerdict =
  | ({ kind: "followed" } & Followed)
  | { kind: "different"; standing: Standing; reason: string };

interface OpenStep {
  ticket: Ticket;
  step: GraphStep;
}

/** The record with one more move at its end. The store gives a move its number the same way. */
function withMove(moves: Move[], at: string, body: MoveBody): Move[] {
  return [...moves, { n: moves.length + 1, at, ...body }];
}

function openSteps(graph: SavedGraph, open: Ticket[]): OpenStep[] {
  return open.flatMap((ticket) => {
    const step = stepAt(graph, ticket.place);
    return step ? [{ ticket, step }] : [];
  });
}

/** Writes every move that is due, up to where the run waits for a step, for You or has ended. */
export function advance(graph: SavedGraph, before: Move[], at: string): Followed {
  let moves = before;
  for (;;) {
    const { ended, actions, open } = decide(graph, moves);
    if (ended !== null) return { moves, standing: { kind: "ended", end: ended } };
    if (!actions.length) {
      const steps = openSteps(graph, open).map(({ step }) => step.name);
      return { moves, standing: { kind: "at", steps } };
    }
    for (const action of actions) {
      switch (action.kind) {
        case "record":
          moves = withMove(moves, at, action.body);
          break;
        case "start-step":
          moves = withMove(moves, at, { move: "about-to-start", ticket: action.ticket });
          break;
        case "stop-step":
          moves = withMove(moves, at, { move: "closed", ticket: action.ticket, why: action.why });
          break;
        case "ask-you":
          // Nobody is asked, so nobody can answer: the run is followed no further than this.
          return {
            moves: withMove(moves, at, { move: "asked-you", place: action.place }),
            standing: { kind: "asks-you", outcome: action.outcome },
          };
      }
    }
  }
}

/** Takes one deed into the run, or says how the graph would have gone another way. */
export function follow(
  graph: SavedGraph,
  { moves, standing }: Followed,
  { deed, cutShort, at }: { deed: Deed; cutShort: CutShortOutcomes; at: string },
): FollowVerdict {
  const different = (reason: string): FollowVerdict => ({ kind: "different", standing, reason });
  const waiting = openSteps(graph, decide(graph, moves).open);
  const wanted = deed.step;
  const found =
    wanted === null
      ? waiting.find(({ step }) => Object.hasOwn(cutShort[deed.outcome] ?? {}, step.name))
      : waiting.find(({ step }) => step.name === wanted);
  if (!found) return different(`${wanted ?? "A step that was cut short"} is not open.`);

  const outcome = wanted === null ? cutShort[deed.outcome][found.step.name] : deed.outcome;
  const { ticket } = found;
  const result = { summary: deed.basis, values: deed.values, commit: deed.on, attachments: [] };
  let finished: MoveBody = { move: "finished", ticket, outcome, result };
  // Trouble is written down by whoever runs a step, never reported as its finish.
  if (!isTrouble(outcome)) {
    const verdict = judgeFinish(graph, moves, { ticket, outcome, result });
    if (verdict.kind !== "accepted")
      return different(verdict.kind === "refused" ? verdict.reason : "It already has a result.");
    finished = verdict.body;
  }
  const link: StepLink = deed.thread
    ? { kind: "thread", agentId: deed.thread }
    : { kind: "command" };
  const started = withMove(moves, at, { move: "started", ticket, link });
  return { kind: "followed", ...advance(graph, withMove(started, at, finished), at) };
}

import type { GraphRunDetail, GraphRunNode, GraphRunSummary } from "@getpaseo/protocol/graph-runs";

import {
  decide,
  LOST_CLAIM_END,
  stepAt,
  STOPPED_END,
  traceRun,
  type Decision,
} from "../engine/decide.js";
import { openQuestions } from "../engine/driver.js";
import {
  isTrouble,
  type GraphItem,
  type GraphStep,
  type SavedGraph,
  type StepDoer,
} from "../graph/schema.js";
import {
  isPaused,
  starterAgentIdOf,
  threadOfLink,
  type Move,
  type RunStart,
  type StepLink,
  type Ticket,
} from "../record/moves.js";
import type { RunRecordProblem } from "../record/store.js";

/**
 * A run as an app shows it, worked out from its record each time. Nothing here is stored, and
 * nothing is decided from it.
 */

/** What only the ports know. Shown, never written down or decided from. */
export interface RunLive {
  /** The step was told to begin and the daemon has no room for its thread yet. */
  isWaitingForRoom(run: RunStart, ticket: Ticket): boolean;
  /** The id of the question open now for a step of Yours. A long one is asked in pages. */
  openStepQuestion(run: RunStart, ticket: Ticket): string | null;
  /** The same for a question about trouble, named by the move that asked it. */
  openTroubleQuestion(run: RunStart, askedN: number): string | null;
}

export const NOTHING_LIVE: RunLive = {
  isWaitingForRoom: () => false,
  openStepQuestion: () => null,
  openTroubleQuestion: () => null,
};

export interface RunToShow {
  graph: SavedGraph;
  start: RunStart;
  moves: Move[];
  live: RunLive;
}

/** The end of what a step said is what tells the most. */
const MAX_RESULT_TEXT = 4000;

function sameTicket(left: Ticket, right: Ticket): boolean {
  return left.place === right.place && left.try === right.try && left.attempt === right.attempt;
}

function linkOf(moves: Move[], ticket: Ticket): StepLink | null {
  for (const move of moves) {
    if (move.move === "started" && sameTicket(move.ticket, ticket)) return move.link;
  }
  return null;
}

function endKindOf(end: string): "done" | "failed" | "stopped" {
  if (end === STOPPED_END) return "stopped";
  return end === LOST_CLAIM_END || end === "Failed" ? "failed" : "done";
}

function isStopping(moves: Move[]): boolean {
  return moves.some((move) => move.move === "stop-pressed" || move.move === "claim-lost");
}

/** Not one the run borrowed: an app puts these under the run, and that one keeps its place. */
function threadsOf(moves: Move[]): string[] {
  const threads = new Set<string>();
  for (const move of moves) {
    if (move.move === "started" && move.link.kind === "thread") threads.add(move.link.agentId);
  }
  return [...threads];
}

function stateOf({ graph, moves }: RunToShow, { ended, open }: Decision): string {
  if (ended !== null) return "ended";
  if (isStopping(moves)) return "stopping";
  const waitsForYou =
    openQuestions(moves).length > 0 ||
    open.some((ticket) => stepAt(graph, ticket.place)?.doer.by === "you");
  if (waitsForYou) return "needs-input";
  return isPaused(moves) ? "paused" : "working";
}

function summarize(run: RunToShow, decision: Decision): GraphRunSummary {
  const { graph, start, moves } = run;
  const { ended } = decision;
  const endedAt = moves.findLast((move) => move.move === "ended")?.at;
  const stop = moves.find((move) => move.move === "stop-pressed");
  const stoppedBy = stop?.move === "stop-pressed" ? stop.by?.kind : undefined;
  const startedByAgentId = starterAgentIdOf(start);
  return {
    runId: start.runId,
    name: graph.name,
    graphId: start.graph.id,
    graphVersion: start.graph.version,
    startedAt: start.startedAt,
    ...(startedByAgentId ? { startedByAgentId } : {}),
    state: stateOf(run, decision),
    ...(ended === null ? {} : { end: ended, endKind: endKindOf(ended) }),
    ...(endedAt ? { endedAt } : {}),
    ...(stoppedBy ? { stoppedBy } : {}),
    threadIds: threadsOf(moves),
  };
}

export function summaryOfRun(run: RunToShow): GraphRunSummary {
  return summarize(run, decide(run.graph, run.moves));
}

/** What can still be said about a run that cannot be read whole. It is listed, never left out. */
export function damagedRun(
  run: { runId: string; start: RunStart | null },
  damage: RunRecordProblem | "graph-unreadable",
): GraphRunSummary {
  const { runId, start } = run;
  const startedByAgentId = start ? starterAgentIdOf(start) : null;
  return {
    runId,
    state: "damaged",
    damage,
    ...(start
      ? {
          graphId: start.graph.id,
          graphVersion: start.graph.version,
          startedAt: start.startedAt,
          ...(startedByAgentId ? { startedByAgentId } : {}),
        }
      : {}),
  };
}

function doerOf(doer: StepDoer): GraphRunNode["doer"] {
  switch (doer.by) {
    case "agent-profile":
      return { by: "profile", name: doer.profile };
    case "existing-thread":
      return { by: "thread", name: doer.thread };
    case "you":
      return { by: "you" };
    case "graph":
      return { by: "graph", name: doer.graph };
    case "command": {
      const { command } = doer;
      if (command.kind === "action") return { by: "command", name: command.action };
      if (command.kind === "wait") return { by: "command", name: command.signal };
      return { by: "command", name: command.text };
    }
  }
}

export function detailOfRun(run: RunToShow): GraphRunDetail {
  const { graph, start, moves, live } = run;
  const decision = decide(graph, moves);
  const isOver = decision.ended !== null || isStopping(moves);
  const trace = traceRun(graph, moves);
  // Once the run is over nobody waits for an answer, whatever was still open.
  const asked = new Map(isOver ? [] : openQuestions(moves).map((move) => [move.place, move.n]));
  const nodes: GraphRunNode[] = [];

  /** The run waits here for You to say what to do about trouble. */
  function troubleAt(place: string): Pick<GraphRunNode, "needsInput" | "questionId"> {
    const askedN = asked.get(place);
    if (askedN === undefined) return {};
    const questionId = live.openTroubleQuestion(start, askedN);
    return { needsInput: true, ...(questionId ? { questionId } : {}) };
  }

  function stepNode(step: GraphStep, place: string): Partial<GraphRunNode> {
    const shown = { name: step.name, doer: doerOf(step.doer) };
    const current = trace.steps.get(place);
    if (!current) return { ...shown, state: "not-started" };
    const { ticket, finished, closed } = current;
    const link = linkOf(moves, ticket);
    const threadId = threadOfLink(link);
    const started = {
      ...shown,
      try: ticket.try,
      attempt: ticket.attempt,
      ...(threadId ? { threadId } : {}),
    };
    if (finished) {
      const failed = isTrouble(finished.outcome);
      const isCheck = step.doer.by === "command" && step.doer.command.kind === "check";
      const text = failed || isCheck ? finished.result.summary.slice(-MAX_RESULT_TEXT) : "";
      return {
        ...started,
        state: failed ? "failed" : "done",
        outcome: finished.outcome,
        ...(text ? { resultText: text } : {}),
        ...troubleAt(place),
      };
    }
    if (closed) return { ...started, state: "stopped" };
    if (step.doer.by === "you" && !isOver) {
      const questionId =
        live.openStepQuestion(start, ticket) ??
        (link?.kind === "question" ? link.questionId : null);
      return {
        ...started,
        state: "needs-input",
        needsInput: true,
        ...(questionId ? { questionId } : {}),
      };
    }
    const waits = !link && live.isWaitingForRoom(start, ticket);
    return { ...started, state: waits ? "waiting-for-room" : "at-work" };
  }

  function add(node: GraphRunNode): string {
    nodes.push(node);
    return node.id;
  }

  function addSide(node: GraphRunNode, items: GraphItem[]): void {
    const state = trace.sidesWithout.get(node.id);
    addItems(items, add(state ? { ...node, state } : node));
  }

  /** The place of an item is the place of the list it is in, then its position there. */
  function addItems(items: GraphItem[], parentId: string | null): void {
    items.forEach((item, at) => {
      const id = parentId === null ? `${at}` : `${parentId}.${at}`;
      const node: GraphRunNode = { id, parentId, kind: item.kind };
      switch (item.kind) {
        case "step":
          add({ ...node, ...stepNode(item, id) });
          return;
        case "end":
          add({ ...node, name: item.name });
          return;
        case "choose": {
          add(node);
          const taken = trace.paths.get(id);
          item.paths.forEach((path, pathAt) => {
            const chosen = taken === undefined ? {} : { taken: taken === pathAt };
            const name = path.outcome;
            addSide(
              { id: `${id}.p:${pathAt}`, parentId: id, kind: "path", name, ...chosen },
              path.items,
            );
          });
          return;
        }
        case "repeat": {
          const { tryLimit } = item;
          addItems(
            item.items,
            add({ ...node, tryLimit, ...trace.repeats.get(id), ...troubleAt(id) }),
          );
          return;
        }
        case "together":
          add(node);
          item.sides.forEach((side, sideAt) =>
            addSide(
              { id: `${id}.s:${sideAt}`, parentId: id, kind: "side", name: side.name },
              side.items,
            ),
          );
          return;
        case "for-each": {
          add({ ...node, name: item.over });
          const entries = trace.entries.get(id);
          // Until the list is known there is one entry with no name, to show what each will do.
          if (!entries) addSide({ id: `${id}.e:?`, parentId: id, kind: "entry" }, item.items);
          entries?.forEach((entry, entryAt) =>
            addSide(
              { id: `${id}.e:${entryAt}`, parentId: id, kind: "entry", name: entry },
              item.items,
            ),
          );
        }
      }
    });
  }
  addItems(graph.items, null);

  return {
    ...summarize(run, decision),
    request: start.request,
    // Nothing adds up what the threads of a run spend yet, so only the limit is known.
    ...(start.spendingLimitTokens === null
      ? {}
      : { spending: { limitTokens: start.spendingLimitTokens } }),
    nodes,
  };
}

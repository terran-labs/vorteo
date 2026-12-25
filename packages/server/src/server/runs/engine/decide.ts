import {
  DONE_END,
  isTrouble,
  normalOutcomes,
  type GraphChoose,
  type GraphForEach,
  type GraphItem,
  type GraphRepeat,
  type GraphSide,
  type GraphStep,
  type GraphTogether,
  type SavedGraph,
  type StopOthers,
} from "../graph/schema.js";
import {
  isPaused,
  type Move,
  type MoveBody,
  type StepResult,
  type Ticket,
  type TroubleAnswer,
} from "../record/moves.js";

/**
 * Where a run stands is never stored. It is worked out each time by walking the graph from the
 * top and asking the record what happened at each place. A Repeat that starts again makes every
 * move inside it before that point stale, so the same walk finds the steps not yet started.
 */

export type FinishedMove = Extract<Move, { move: "finished" }>;
type AgainMove = Extract<Move, { move: "again" }>;
type ClosedMove = Extract<Move, { move: "closed" }>;

export type NamedValues = Record<string, string | string[]>;

/** What the doer of a step is given beyond the brief and the request of the run. */
export interface StepGiven {
  /** The last result before the step: one, one from every side of a Together, or none. */
  lastResults: FinishedMove[];
  /** Sides of the Together just above that handed on no result (rule B1). */
  sidesWithout: SideWithoutResult[];
  /** The result that carried "again", for the first step of a Repeat that started again. */
  againResult: FinishedMove | null;
  values: NamedValues;
  outcomes: string[];
}

export interface SideWithoutResult {
  side: string;
  /** "skipped" by You, or "stopped" because another side settled first. */
  why: "skipped" | "stopped";
}

export type TroubleOption = "redo" | "carry-on" | "more-tries" | "skip-side";

export type Action =
  | { kind: "start-step"; ticket: Ticket; step: GraphStep; given: StepGiven }
  | { kind: "stop-step"; ticket: Ticket; why: ClosedMove["why"] }
  | {
      kind: "ask-you";
      place: string;
      outcome: string;
      options: TroubleOption[];
      /** The paths You may pick when "carry on" meets a Choose. */
      paths: string[];
    }
  | { kind: "record"; body: MoveBody };

export interface Decision {
  /** Null while the run is at work or waiting. */
  ended: string | null;
  actions: Action[];
  /** Starts with no result yet. */
  open: Ticket[];
}

/** What the walk found where it passed, for showing a run. A place it did not reach is absent. */
export interface RunTrace {
  /** The start that counts now at each step. Starts from before a Repeat started again do not. */
  steps: Map<string, { ticket: Ticket; finished: FinishedMove | null; closed: boolean }>;
  repeats: Map<string, { try: number; tryLimit: number }>;
  /** The position of the path taken at each Choose. */
  paths: Map<string, number>;
  /** What each For each runs over, once that is fixed. */
  entries: Map<string, string[]>;
  sidesWithout: Map<string, SideWithoutResult["why"]>;
}

interface StartRecord {
  ticket: Ticket;
  n: number;
  finished: FinishedMove | null;
  closed: ClosedMove | null;
}

interface Answer {
  n: number;
  answer: TroubleAnswer;
}

interface RecordIndex {
  moves: Move[];
  starts: Map<string, StartRecord[]>;
  again: Map<string, AgainMove[]>;
  asked: Map<string, number[]>;
  answers: Map<string, Answer[]>;
  entries: Map<string, Extract<Move, { move: "entries-fixed" }>[]>;
  sideStopped: Map<string, number[]>;
  stopPressed: boolean;
  claimLost: boolean;
  ended: string | null;
}

function pushTo<Value>(map: Map<string, Value[]>, key: string, value: Value): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function sameTicket(left: Ticket, right: Ticket): boolean {
  return left.place === right.place && left.try === right.try && left.attempt === right.attempt;
}

function indexRecord(moves: Move[]): RecordIndex {
  const index: RecordIndex = {
    moves,
    starts: new Map(),
    again: new Map(),
    asked: new Map(),
    answers: new Map(),
    entries: new Map(),
    sideStopped: new Map(),
    stopPressed: false,
    claimLost: false,
    ended: null,
  };
  const startOf = (ticket: Ticket) =>
    index.starts.get(ticket.place)?.find((start) => sameTicket(start.ticket, ticket));
  for (const move of moves) {
    switch (move.move) {
      case "about-to-start":
        pushTo(index.starts, move.ticket.place, {
          ticket: move.ticket,
          n: move.n,
          finished: null,
          closed: null,
        });
        break;
      case "finished": {
        const start = startOf(move.ticket);
        if (start) start.finished = move;
        break;
      }
      case "closed": {
        const start = startOf(move.ticket);
        if (start) start.closed = move;
        break;
      }
      case "again":
        pushTo(index.again, move.repeat, move);
        break;
      case "entries-fixed":
        pushTo(index.entries, move.forEach, move);
        break;
      case "side-stopped":
        pushTo(index.sideStopped, move.side, move.n);
        break;
      case "asked-you":
        pushTo(index.asked, move.place, move.n);
        break;
      case "you-answered":
        pushTo(index.answers, move.place, { n: move.n, answer: move.answer });
        break;
      case "stop-pressed":
        index.stopPressed = true;
        break;
      case "claim-lost":
        index.claimLost = true;
        break;
      case "ended":
        index.ended = move.end;
        break;
      case "started":
      case "brief-received":
      case "stop-made":
      case "paused":
      case "resumed":
        break;
    }
  }
  return index;
}

function openTickets(index: RecordIndex): Ticket[] {
  const open: Ticket[] = [];
  for (const starts of index.starts.values()) {
    for (const start of starts) {
      if (!start.finished && !start.closed) open.push(start.ticket);
    }
  }
  return open;
}

function childPlace(prefix: string, segment: string | number): string {
  return prefix ? `${prefix}.${segment}` : `${segment}`;
}

function isInside(place: string, around: string): boolean {
  return place.startsWith(`${around}.`);
}

/** An outcome that carries trouble for this step: Vorteo's own, or an inner run's other end. */
function isTroubleFor(step: GraphStep, outcome: string): boolean {
  if (isTrouble(outcome)) return true;
  return step.doer.by === "graph" && outcome !== DONE_END;
}

function isMerge(item: GraphItem): boolean {
  if (item.kind === "step") {
    return (
      item.doer.by === "command" &&
      item.doer.command.kind === "action" &&
      item.doer.command.action === "merge"
    );
  }
  if (item.kind === "end") return false;
  if (item.kind === "choose") return item.paths.some((path) => path.items.some(isMerge));
  if (item.kind === "together") return item.sides.some((side) => side.items.some(isMerge));
  return item.items.some(isMerge);
}

/**
 * What flows down the graph from the items already walked. Values travel with the walk, not with
 * the run, so a side never sees a value its neighbour gave, and a new try of a Repeat never sees
 * a value from the try before.
 */
interface Carried {
  lastResults: FinishedMove[];
  sidesWithout: SideWithoutResult[];
  values: NamedValues;
}

const NOTHING_CARRIED: Carried = { lastResults: [], sidesWithout: [], values: {} };

function afterStep(before: Carried, finished: FinishedMove): Carried {
  return {
    lastResults: [finished],
    sidesWithout: [],
    values: { ...before.values, ...finished.result.values },
  };
}

interface RepeatAround {
  place: string;
  try: number;
}

interface WalkContext {
  /** Moves numbered at or below this are stale here. */
  epoch: number;
  repeat: RepeatAround | null;
  /** Trouble inside a side is not asked about until every other side has settled. */
  inSide: boolean;
  bound: Record<string, string>;
  carried: Carried;
  /** Given to the first step started after a Repeat starts again, and to no other. */
  againResult: FinishedMove | null;
}

/** An outcome waiting for rule M3 (b), (c) and (d): of a step, or handed on by a Repeat. */
interface Handed {
  outcome: string;
  trouble: boolean;
  /** The move that produced the outcome. An answer from You counts only when written after it. */
  n: number;
  /** Where the question about this trouble is asked and answered. */
  askPlace: string;
  about: "step" | "repeat";
  carryOnAllowed: boolean;
}

interface Trouble {
  handed: Handed;
  paths: string[];
}

interface Onward {
  next: number;
  carried: Carried;
}

type Settled = Onward | { flow: Flow };

type Flow =
  | { kind: "working"; actions: Action[] }
  | { kind: "through"; carried: Carried; handed: Handed | null }
  | { kind: "ended"; end: string }
  | { kind: "again"; carrier: FinishedMove; carried: Carried }
  | { kind: "troubled"; trouble: Trouble }
  | { kind: "skipped"; why: SideWithoutResult["why"] };

const WAITING: Flow = { kind: "working", actions: [] };

function latest<Value extends { n: number }>(
  list: Value[] | undefined,
  after: number,
): Value | null {
  if (!list) return null;
  for (let at = list.length - 1; at >= 0; at -= 1) {
    if (list[at].n > after) return list[at];
  }
  return null;
}

function latestNumber(list: number[] | undefined, after: number): number | null {
  if (!list) return null;
  for (let at = list.length - 1; at >= 0; at -= 1) {
    if (list[at] > after) return list[at];
  }
  return null;
}

function walk(graph: SavedGraph, index: RecordIndex, seen?: RunTrace): Flow {
  return walkList(graph.items, "", {
    epoch: 0,
    repeat: null,
    inSide: false,
    bound: {},
    carried: NOTHING_CARRIED,
    againResult: null,
  });

  function walkList(
    items: GraphItem[],
    prefix: string,
    entered: WalkContext,
    repeatBody = false,
  ): Flow {
    // Only these two change while walking down a list; the rest is fixed on entry.
    let carried = entered.carried;
    let againResult = entered.againResult;
    let at = 0;
    while (at < items.length) {
      const item = items[at];
      const place = childPlace(prefix, at);
      if (item.kind === "end") return { kind: "ended", end: item.name };
      if (item.kind === "choose") {
        at += 1;
        continue;
      }
      const isLast = at === items.length - 1;
      const context: WalkContext = { ...entered, carried, againResult };
      const flow =
        item.kind === "step" ? walkStep(item, place, context) : walkShape(item, place, context);
      if (flow.kind !== "through") return flow;
      carried = flow.carried;
      againResult = null;
      if (!flow.handed || (repeatBody && isLast && item.kind === "step")) {
        if (isLast) return flow;
        at += 1;
        continue;
      }
      const after: WalkContext = { ...entered, carried, againResult };
      const settled = settle(flow.handed, items, at, prefix, after);
      if ("flow" in settled) return settled.flow;
      carried = settled.carried;
      at = settled.next;
    }
    return { kind: "through", carried, handed: null };
  }

  /** Rule M3 (b), (c) and (d): the next item to walk, or where the run stands. */
  function settle(
    handed: Handed,
    items: GraphItem[],
    at: number,
    prefix: string,
    context: WalkContext,
  ): Settled {
    const below = items[at + 1];
    const choose = below?.kind === "choose" ? below : null;
    const carryOn: Onward = {
      next: choose ? at + 2 : at + 1,
      carried: context.carried,
    };
    function takePath(outcome: string): Settled | null {
      const pathAt = choose ? choose.paths.findIndex((path) => path.outcome === outcome) : -1;
      if (!choose || pathAt < 0) return null;
      const choosePlace = childPlace(prefix, at + 1);
      seen?.paths.set(choosePlace, pathAt);
      const place = childPlace(choosePlace, `p:${pathAt}`);
      const flow = walkList(choose.paths[pathAt].items, place, context);
      if (flow.kind !== "through") return { flow };
      return { next: carryOn.next, carried: flow.carried };
    }

    const taken = takePath(handed.outcome);
    if (taken !== null) return taken;
    if (!handed.trouble) return carryOn;

    const trouble: Trouble = { handed, paths: choosePaths(choose) };
    const answer = latest(index.answers.get(handed.askPlace), handed.n);
    if (!answer) return { flow: unanswered(trouble, context) };
    // An answer the question did not offer changes nothing: the run goes on waiting.
    if (answer.answer.choice === "skip-side") {
      return { flow: context.inSide ? { kind: "skipped", why: "skipped" } : WAITING };
    }
    if (answer.answer.choice === "carry-on") {
      if (context.inSide || !handed.carryOnAllowed) return { flow: WAITING };
      if (!trouble.paths.length) return carryOn;
      // With a Choose below, "carry on" means that You pick the path (rule M8).
      const picked = answer.answer.path === null ? null : takePath(answer.answer.path);
      return picked ?? { flow: WAITING };
    }
    return { flow: WAITING };
  }

  function unanswered(trouble: Trouble, context: WalkContext): Flow {
    if (context.inSide) return { kind: "troubled", trouble };
    return ask(trouble, false);
  }

  function ask(trouble: Trouble, inSide: boolean): Flow {
    const { handed } = trouble;
    if (isAsked(trouble)) return WAITING;
    const options: TroubleOption[] = [handed.about === "repeat" ? "more-tries" : "redo"];
    if (inSide) options.push("skip-side");
    else if (handed.carryOnAllowed) options.push("carry-on");
    return {
      kind: "working",
      actions: [
        {
          kind: "ask-you",
          place: handed.askPlace,
          outcome: handed.outcome,
          options,
          paths: inSide ? [] : trouble.paths,
        },
      ],
    };
  }

  function walkStep(step: GraphStep, place: string, context: WalkContext): Flow {
    const redo = latest(
      index.answers.get(place)?.filter((answer) => answer.answer.choice === "redo"),
      context.epoch,
    );
    const epoch = Math.max(context.epoch, redo?.n ?? 0);
    const starts = (index.starts.get(place) ?? []).filter((start) => start.n > epoch);
    const current = starts.at(-1);
    if (!current) return startStep(step, place, context);
    seen?.steps.set(place, {
      ticket: current.ticket,
      finished: current.finished,
      closed: current.closed !== null,
    });
    if (current.closed) return { kind: "skipped", why: "stopped" };
    if (!current.finished) return WAITING;

    const finished = current.finished;
    const mayRetry = step.doer.by === "command" && starts.length <= step.doer.retries;
    if (finished.outcome === "failed" && mayRetry) return startStep(step, place, context);
    const carried = afterStep(context.carried, finished);
    if (step.again.includes(finished.outcome)) return { kind: "again", carrier: finished, carried };
    return {
      kind: "through",
      carried,
      handed: {
        outcome: finished.outcome,
        trouble: isTroubleFor(step, finished.outcome),
        n: finished.n,
        askPlace: place,
        about: "step",
        carryOnAllowed: !isMerge(step),
      },
    };
  }

  function startStep(step: GraphStep, place: string, context: WalkContext): Flow {
    const attempt = (index.starts.get(place)?.length ?? 0) + 1;
    return {
      kind: "working",
      actions: [
        {
          kind: "start-step",
          ticket: { place, try: context.repeat?.try ?? 1, attempt },
          step,
          given: {
            lastResults: context.carried.lastResults,
            sidesWithout: context.carried.sidesWithout,
            againResult: context.againResult,
            values: { ...context.carried.values, ...context.bound },
            outcomes: normalOutcomes(step),
          },
        },
      ],
    };
  }

  function walkShape(
    shape: GraphRepeat | GraphTogether | GraphForEach,
    place: string,
    context: WalkContext,
  ): Flow {
    if (shape.kind === "repeat") return walkRepeat(shape, place, context);
    if (shape.kind === "together") {
      return walkSides(
        shape.sides.map((side, at) => ({ side, bound: {}, segment: `s:${at}` })),
        shape.stopOthers,
        place,
        context,
      );
    }
    return walkForEach(shape, place, context);
  }

  function walkRepeat(repeat: GraphRepeat, place: string, context: WalkContext): Flow {
    const again = latest(index.again.get(place), context.epoch);
    const count = tryCount(place, context.epoch);
    const limit = repeat.tryLimit + moreTries(place);
    seen?.repeats.set(place, { try: Math.max(count, 1), tryLimit: limit });
    const carrier = again ? finishedOf(again.from) : null;
    const epoch = Math.max(context.epoch, again?.n ?? 0);
    const flow = walkList(
      repeat.items,
      place,
      {
        ...context,
        epoch,
        repeat: { place, try: Math.max(count, 1) },
        // An inner Repeat entered afresh passes on what the Repeat around it was given (rule B2).
        againResult: carrier ?? context.againResult,
      },
      true,
    );
    if (flow.kind === "through") {
      if (!flow.handed) return flow;
      const handed = { ...flow.handed, carryOnAllowed: mayCarryOnPast(repeat, place, epoch) };
      return { ...flow, handed };
    }
    if (flow.kind !== "again") return flow;
    if (count < limit) {
      const body: MoveBody = {
        move: "again",
        repeat: place,
        try: count + 1,
        from: flow.carrier.ticket,
      };
      return { kind: "working", actions: [{ kind: "record", body }] };
    }
    return {
      kind: "through",
      carried: flow.carried,
      handed: {
        outcome: "out of tries",
        trouble: true,
        n: flow.carrier.n,
        askPlace: place,
        about: "repeat",
        carryOnAllowed: mayCarryOnPast(repeat, place, epoch),
      },
    };
  }

  /**
   * Rule W8: "carry on below" is not offered past a Repeat with a Merge inside, unless every
   * Merge reached in the last try gave "merged".
   */
  function mayCarryOnPast(repeat: GraphRepeat, place: string, epoch: number): boolean {
    if (!isMerge(repeat)) return true;
    let merged = false;
    for (const [stepPlace, starts] of index.starts) {
      if (!isInside(stepPlace, place)) continue;
      const stepThere = stepAt(graph, stepPlace);
      if (!stepThere || !isMerge(stepThere)) continue;
      const last = starts.findLast((candidate) => candidate.n > epoch);
      if (!last) continue;
      if (last.finished?.outcome !== "merged") return false;
      merged = true;
    }
    return merged;
  }

  /**
   * 1 on entering from above, then whatever the last "again" said. An answer from You inside the
   * Repeat sets the count to 0 first, so an "again" from You always starts try 1 (rule M7).
   */
  function tryCount(place: string, epoch: number): number {
    let count = 1;
    for (const move of index.moves) {
      if (move.n <= epoch) continue;
      if (move.move === "again" && move.repeat === place) count = move.try;
      if (move.move === "finished" && isInside(move.ticket.place, place)) {
        if (stepAt(graph, move.ticket.place)?.doer.by === "you") count = 0;
      }
    }
    return count;
  }

  function moreTries(place: string): number {
    let added = 0;
    for (const { answer } of index.answers.get(place) ?? []) {
      if (answer.choice === "more-tries") added += answer.added;
    }
    return added;
  }

  function finishedOf(ticket: Ticket): FinishedMove | null {
    const start = index.starts
      .get(ticket.place)
      ?.find((candidate) => sameTicket(candidate.ticket, ticket));
    return start?.finished ?? null;
  }

  function walkForEach(shape: GraphForEach, place: string, context: WalkContext): Flow {
    const fixed = latest(index.entries.get(place), context.epoch);
    if (!fixed) {
      // A list nobody gave on the way here is an empty list: no entry runs, and the record says so.
      const { values } = context.carried;
      const value = Object.hasOwn(values, shape.over) ? values[shape.over] : [];
      const entries = typeof value === "string" ? [value] : value;
      const body: MoveBody = { move: "entries-fixed", forEach: place, entries };
      return { kind: "working", actions: [{ kind: "record", body }] };
    }
    seen?.entries.set(place, fixed.entries);
    return walkSides(
      fixed.entries.map((entry, at) => ({
        side: { name: entry, items: shape.items },
        bound: { [shape.as]: entry },
        segment: `e:${at}`,
      })),
      shape.stopOthers,
      place,
      context,
    );
  }

  function walkSides(
    sides: SideToWalk[],
    stopOthers: StopOthers,
    place: string,
    context: WalkContext,
  ): Flow {
    const walked = sides.map(({ side, bound, segment }) => {
      const sidePlace = childPlace(place, segment);
      const inside: WalkContext = {
        ...context,
        inSide: true,
        bound: { ...context.bound, ...bound },
        carried: { ...context.carried, sidesWithout: [] },
      };
      if (latestNumber(index.sideStopped.get(sidePlace), context.epoch) !== null) {
        // Walked only to see how far it got. Nothing follows from what it says.
        if (seen) walkList(side.items, sidePlace, inside);
        return { sidePlace, flow: STOPPED_SIDE };
      }
      return { sidePlace, flow: walkList(side.items, sidePlace, inside) };
    });
    for (const { sidePlace, flow } of walked) {
      if (flow.kind === "skipped") seen?.sidesWithout.set(sidePlace, flow.why);
    }

    const working = walked.filter(({ flow }) => flow.kind === "working");
    const troubled = walked.flatMap(({ flow }) => (flow.kind === "troubled" ? [flow.trouble] : []));
    const finished = walked.filter(({ flow }) => flow.kind === "through");

    if (working.length) {
      // Trouble You were already asked about stopped the others before the question went out.
      // A side at work after that is there because You said so, and is left alone.
      const freshTrouble = troubled.some((trouble) => !isAsked(trouble));
      const settledFirst =
        (stopOthers === "on-trouble" && freshTrouble) ||
        (stopOthers === "on-first-finish" && finished.length > 0);
      if (settledFirst) {
        return {
          kind: "working",
          actions: working.map(({ sidePlace }) => ({
            kind: "record",
            body: { move: "side-stopped", side: sidePlace },
          })),
        };
      }
      return { kind: "working", actions: working.flatMap(({ flow }) => actionsOf(flow)) };
    }

    const stopping = stopSides(
      walked.map(({ sidePlace }) => sidePlace),
      context.epoch,
    );
    if (stopping.length) return { kind: "working", actions: stopping };
    if (troubled.length) {
      const asks = troubled.flatMap((trouble) => actionsOf(ask(trouble, true)));
      return { kind: "working", actions: asks };
    }
    const base = context.carried.values;
    const values: NamedValues = { ...base };
    const lastResults: FinishedMove[] = [];
    const sidesWithout: SideWithoutResult[] = [];
    for (const { sidePlace, flow } of walked) {
      if (flow.kind === "skipped") sidesWithout.push({ side: sidePlace, why: flow.why });
      if (flow.kind !== "through") continue;
      lastResults.push(...flow.carried.lastResults);
      // Only what the side itself gave: a value the side left alone must not undo a neighbour's.
      for (const [name, value] of Object.entries(flow.carried.values)) {
        if (!Object.hasOwn(base, name) || base[name] !== value) values[name] = value;
      }
    }
    return { kind: "through", carried: { lastResults, sidesWithout, values }, handed: null };
  }

  function isAsked({ handed }: Trouble): boolean {
    return latestNumber(index.asked.get(handed.askPlace), handed.n) !== null;
  }

  /** Starts still open inside sides that were told to go no further. */
  function stopSides(sidePlaces: string[], epoch: number): Action[] {
    const actions: Action[] = [];
    for (const sidePlace of sidePlaces) {
      if (latestNumber(index.sideStopped.get(sidePlace), epoch) === null) continue;
      for (const [place, starts] of index.starts) {
        if (!isInside(place, sidePlace)) continue;
        for (const start of starts) {
          if (start.n <= epoch || start.finished || start.closed) continue;
          actions.push({ kind: "stop-step", ticket: start.ticket, why: "stop-others" });
        }
      }
    }
    return actions;
  }
}

interface SideToWalk {
  side: GraphSide;
  bound: Record<string, string>;
  segment: string;
}

const STOPPED_SIDE: Flow = { kind: "skipped", why: "stopped" };

function actionsOf(flow: Flow): Action[] {
  return flow.kind === "working" ? flow.actions : [];
}

function choosePaths(choose: GraphChoose | null): string[] {
  return choose ? choose.paths.map((path) => path.outcome) : [];
}

/** The step a place names, or null when the place names a shape, an end or nothing. */
export function stepAt(graph: SavedGraph, place: string): GraphStep | null {
  let items: GraphItem[] = graph.items;
  let item: GraphItem | undefined;
  for (const segment of place.split(".")) {
    if (/^\d+$/u.test(segment)) {
      item = items[Number(segment)];
      if (!item) return null;
      if (item.kind === "repeat" || item.kind === "for-each") items = item.items;
      continue;
    }
    if (!item) return null;
    const [kind, key] = [segment.slice(0, 1), segment.slice(2)];
    if (kind === "p" && item.kind === "choose") {
      const path = item.paths[Number(key)];
      if (!path) return null;
      items = path.items;
    } else if (kind === "s" && item.kind === "together") {
      const side = item.sides[Number(key)];
      if (!side) return null;
      items = side.items;
    } else if (kind !== "e" || item.kind !== "for-each") {
      return null;
    }
  }
  return item?.kind === "step" ? item : null;
}

/** What is due now. Asking twice with the same record gives the same answer. */
export function decide(graph: SavedGraph, moves: Move[]): Decision {
  const index = indexRecord(moves);
  const open = openTickets(index);
  if (index.ended !== null) return { ended: index.ended, actions: [], open };
  if (index.stopPressed || index.claimLost) {
    if (open.length) {
      const stops: Action[] = open.map((ticket) => ({ kind: "stop-step", ticket, why: "stop" }));
      return { ended: null, actions: stops, open };
    }
    // A run that lost its lock says so, also when Stop was pressed as well.
    return {
      ended: null,
      actions: [recordEnd(index.claimLost ? LOST_CLAIM_END : STOPPED_END)],
      open,
    };
  }
  // Nothing at all follows while paused: no start, no question, no new try and no end. The walk
  // finds the same things due once the run goes on.
  if (isPaused(moves)) return { ended: null, actions: [], open };
  const flow = walk(graph, index);
  if (flow.kind === "ended") return { ended: null, actions: [recordEnd(flow.end)], open };
  if (flow.kind === "through") return { ended: null, actions: [recordEnd(DONE_END)], open };
  return { ended: null, actions: actionsOf(flow), open };
}

/**
 * How far the run got at each place, by the same walk `decide` makes. It holds no opinion of its
 * own, so what is shown can never differ from what the driver acts on.
 */
export function traceRun(graph: SavedGraph, moves: Move[]): RunTrace {
  const seen: RunTrace = {
    steps: new Map(),
    repeats: new Map(),
    paths: new Map(),
    entries: new Map(),
    sidesWithout: new Map(),
  };
  walk(graph, indexRecord(moves), seen);
  return seen;
}

/** How a run ends when it no longer holds its lock. */
export const LOST_CLAIM_END = "Lost the claim";
/** How a run ends when somebody pressed Stop. */
export const STOPPED_END = "Stopped";

function recordEnd(end: string): Action {
  return { kind: "record", body: { move: "ended", end } };
}

export type FinishVerdict =
  | { kind: "accepted"; body: Extract<MoveBody, { move: "finished" }> }
  | { kind: "already"; finished: FinishedMove }
  | { kind: "refused"; reason: string };

export interface FinishCall {
  ticket: Ticket;
  outcome: string;
  result: StepResult;
}

/**
 * Rule S4, and the part of S5 the record can answer. A ticket that already has a result returns
 * that result and changes nothing. A ticket that was closed, or was never open, is refused.
 */
export function judgeFinish(graph: SavedGraph, moves: Move[], call: FinishCall): FinishVerdict {
  const index = indexRecord(moves);
  const start = index.starts
    .get(call.ticket.place)
    ?.find((candidate) => sameTicket(candidate.ticket, call.ticket));
  if (!start) return { kind: "refused", reason: "This ticket was never open." };
  if (start.finished) return { kind: "already", finished: start.finished };
  if (start.closed) return { kind: "refused", reason: "This ticket is closed." };
  const step = stepAt(graph, call.ticket.place);
  if (!step) return { kind: "refused", reason: "This ticket names no step of the graph." };
  const allowed = normalOutcomes(step);
  if (!allowed.includes(call.outcome)) {
    return {
      kind: "refused",
      reason: `"${call.outcome}" is not an outcome of this step. Choose one of: ${allowed.join(", ")}.`,
    };
  }
  const missing = step.gives.filter((name) => !Object.hasOwn(call.result.values, name));
  if (missing.length) {
    return { kind: "refused", reason: `The result must carry: ${missing.join(", ")}.` };
  }
  return {
    kind: "accepted",
    body: { move: "finished", ticket: call.ticket, outcome: call.outcome, result: call.result },
  };
}

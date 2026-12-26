import type { GraphStep, SavedGraph } from "../graph/schema.js";
import {
  isPaused,
  type Move,
  type MoveBody,
  type PressedBy,
  type RunStart,
  type StepLink,
  type Ticket,
  type TroubleAnswer,
} from "../record/moves.js";
import type { RunRecord, RunRecordStore } from "../record/store.js";
import {
  decide,
  judgeFinish,
  stepAt,
  type Action,
  type Decision,
  type FinishCall,
  type FinishVerdict,
  type StepGiven,
  type TroubleOption,
} from "./decide.js";

/**
 * Carries out what `decide` says is due. Every move is written to the record, and on disk, before
 * anything outside the record happens. A crash between the two leaves a move with no effect, and
 * `recover` makes that effect again. So every port must be safe to call twice with the same ticket.
 */

export interface StepToStart {
  run: RunStart;
  ticket: Ticket;
  step: GraphStep;
  given: StepGiven;
}

export type StopReason = "stop" | "stop-others" | "timed out";

/**
 * The ticket is already closed in the record. A command that changes something outside the
 * worktree is never cut off half way (rule K3): the port lets it end and drops its result.
 */
export interface StepToStop {
  run: RunStart;
  ticket: Ticket;
  step: GraphStep | null;
  /** Null when the step was never tied to anything, or the tie was not written down in time. */
  link: StepLink | null;
  why: StopReason;
}

export interface QuestionToAsk {
  run: RunStart;
  /** The number of the move that asked. With the run, it names this question and no other. */
  askedN: number;
  place: string;
  outcome: string;
  /** What the step that met the trouble said about it. Null when no step did. */
  summary: string | null;
  options: TroubleOption[];
  paths: string[];
}

export interface StepToCheck {
  run: RunStart;
  ticket: Ticket;
  step: GraphStep;
  given: StepGiven;
  link: StepLink;
}

/** The outside of a run: threads, commands, questions and saved graphs. */
export interface RunPorts {
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  /**
   * Begins the step. Called again with the same ticket after a crash, and must not begin it twice.
   * It must not wait for `finish` on the same ticket: that finish waits for this start to be
   * written down, so each would wait for the other.
   */
  startStep(start: StepToStart): Promise<StepLink>;
  /**
   * May come while `startStep` for the same ticket is still being made, and must then give that
   * start up if it can. It is called a second time, with the link, when the start got through.
   */
  stopStep(stop: StepToStop): Promise<void>;
  askYou(question: QuestionToAsk): Promise<void>;
  /** After a restart: a step that was at work. The port looks at it and gets it going again. */
  checkStep(check: StepToCheck): Promise<void>;
  /** The run reached an end. The port closes what the run left open, such as its questions. */
  runEnded(run: RunStart, end: string): Promise<void>;
}

export type AnswerVerdict = { kind: "accepted" } | { kind: "refused"; reason: string };

/** "already" when the run stood that way before the call. Nothing is written then. */
export type PauseVerdict =
  | { kind: "done" }
  | { kind: "already" }
  | { kind: "refused"; reason: string };

/**
 * `start`, `finish`, `trouble`, `answer`, `pause`, `resume` and `stop` return once their own move
 * is on disk. What follows from the move is made afterwards, and `settled` waits for it. A caller is
 * often the step that just finished, and the next step may need the room that caller still holds,
 * so waiting for the next step inside the call would wait for ever.
 */
export interface RunDriver {
  start(run: RunStart): Promise<void>;
  /** Makes every move that is due. Safe to call at any time, and more than once. */
  advance(runId: string): Promise<Decision>;
  finish(runId: string, call: FinishCall): Promise<FinishVerdict>;
  /** Trouble only Vorteo gives: the doer failed, or ran out of time. */
  trouble(
    runId: string,
    ticket: Ticket,
    outcome: "failed" | "timed out",
    summary: string,
    attachments?: string[],
  ): Promise<void>;
  /** An existing thread has taken the step's brief out of its queue. Written once. */
  briefReceived(runId: string, ticket: Ticket): Promise<void>;
  answer(runId: string, place: string, answer: TroubleAnswer): Promise<AnswerVerdict>;
  /**
   * Nothing new begins and nothing follows from a result until `resume`. Steps at work go on, and
   * what they and You answer is written down.
   */
  pause(runId: string, by: PressedBy): Promise<PauseVerdict>;
  resume(runId: string, by: PressedBy): Promise<PauseVerdict>;
  /** `by` is left out when no one pressed Stop and Vorteo itself gives the run up. */
  stop(runId: string, by?: PressedBy): Promise<void>;
  /** The run no longer holds its lock: its steps are stopped and it ends. */
  loseClaim(runId: string): Promise<void>;
  /** After a restart: makes again every effect whose move is in the record, then carries on. */
  recover(runId: string): Promise<Decision>;
  /** Waits until nothing more is being made for the run. */
  settled(runId: string): Promise<void>;
}

export interface RunDriverOptions {
  store: RunRecordStore;
  ports: RunPorts;
  /**
   * Told when what follows from a move could not be made. The move is on disk, so `recover` or
   * the next `advance` makes it again. Without this, `settled` throws the failure.
   */
  onError?: (runId: string, error: unknown) => void;
  /**
   * Whether the run may begin steps and look at steps at work now. Asked each time, and never
   * remembered. While it says no, as when a run is not known to hold its lock, nothing is begun
   * and no step at work is looked at; stops, questions and ends are made as ever. Call `recover`
   * once it says yes again. Left out, every run may.
   */
  mayWork?: (run: RunStart) => boolean;
  /**
   * Told what the record says: after each Pause and Resume, in the order they were written, and
   * at every recovery before anything of the run is made again.
   */
  onPauseChange?: (runId: string, paused: boolean) => void;
}

type StartAction = Extract<Action, { kind: "start-step" }>;
type AskAction = Extract<Action, { kind: "ask-you" }>;

type Effect =
  | { kind: "start"; action: StartAction }
  | { kind: "stop"; ticket: Ticket; why: StopReason }
  | { kind: "ask"; action: AskAction; askedN: number }
  | { kind: "end"; end: string };

interface Due {
  decision: Decision;
  effects: Effect[];
}

/** A decision whose moves change nothing would be written for ever. */
const MOST_ROUNDS = 1000;

function sameTicket(left: Ticket, right: Ticket): boolean {
  return left.place === right.place && left.try === right.try && left.attempt === right.attempt;
}

function linkOf(moves: Move[], ticket: Ticket): StepLink | null {
  for (const move of moves) {
    if (move.move === "started" && sameTicket(move.ticket, ticket)) return move.link;
  }
  return null;
}

function startKey(runId: string, ticket: Ticket): string {
  return JSON.stringify([runId, ticket.place, ticket.try, ticket.attempt]);
}

function noop(): void {}

interface PendingStart {
  /** Lets the start be made. Calling it again does nothing. */
  go(): void;
  work: Promise<void>;
  /** `work` that never throws. */
  done: Promise<void>;
}

function stopMade(moves: Move[], ticket: Ticket): boolean {
  return moves.some((move) => move.move === "stop-made" && sameTicket(move.ticket, ticket));
}

/**
 * Whether the run is being stopped, by Stop or by losing its lock: its open steps are about to be
 * closed, and none may begin.
 */
function isStopping(moves: Move[]): boolean {
  return moves.some((move) => move.move === "stop-pressed" || move.move === "claim-lost");
}

/** Tickets whose stop is in the record and has not been made: closed, or out of time. */
export function stopsOwed(moves: Move[]): { ticket: Ticket; why: StopReason }[] {
  const owed: { ticket: Ticket; why: StopReason }[] = [];
  for (const move of moves) {
    if (move.move === "closed") owed.push({ ticket: move.ticket, why: move.why });
    if (move.move === "finished" && move.outcome === "timed out") {
      owed.push({ ticket: move.ticket, why: "timed out" });
    }
  }
  return owed.filter(({ ticket }) => !stopMade(moves, ticket));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The questions still open: asked, with no answer written after them at that place. */
export function openQuestions(moves: Move[]): Extract<Move, { move: "asked-you" }>[] {
  const open = new Map<string, Extract<Move, { move: "asked-you" }>>();
  for (const move of moves) {
    if (move.move === "asked-you") open.set(move.place, move);
    if (move.move === "you-answered") open.delete(move.place);
  }
  return [...open.values()];
}

/**
 * What `decide` said just before a move was written. The record up to that move gives the same
 * answer as it did then, so nothing about a start or a question needs storing twice.
 */
function actionsBefore(graph: SavedGraph, moves: Move[], n: number): Action[] {
  return decide(
    graph,
    moves.filter((move) => move.n < n),
  ).actions;
}

export function createRunDriver({
  store,
  ports,
  onError,
  mayWork = () => true,
  onPauseChange = noop,
}: RunDriverOptions): RunDriver {
  const turns = new Map<string, Promise<void>>();
  const following = new Map<string, Set<Promise<void>>>();
  /**
   * Starts owed or being made now, by run and ticket. One is set down in the same turn that finds
   * it is owed, so a finish or a stop that comes next in turn always sees it. A finish waits for
   * its own, so the link is known. A stop waits for its own, so no step begins after its stop.
   */
  const starting = new Map<string, PendingStart>();
  /** Stops being made now, by run and ticket, so two recoveries make one stop. */
  const stopping = new Map<string, Promise<void>>();
  const failures = new Map<string, unknown>();

  function fail(runId: string, error: unknown): void {
    if (onError) onError(runId, error);
    else failures.set(runId, error);
  }

  /**
   * Call in turn, with nothing awaited between finding the start is owed and this. Gives the one
   * start for the ticket: a second recovery shares the first's instead of making its own.
   */
  function reserveStart(runId: string, action: StartAction): PendingStart {
    const key = startKey(runId, action.ticket);
    const existing = starting.get(key);
    if (existing) return existing;
    let go: () => void = noop;
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    const work = gate.then(() => makeStart(runId, action));
    const pending: PendingStart = { go, work, done: work.then(noop, noop) };
    starting.set(key, pending);
    void pending.done.then(() => {
      if (starting.get(key) === pending) starting.delete(key);
      return undefined;
    });
    return pending;
  }

  function reserveStarts(runId: string, effects: Effect[]): void {
    for (const effect of effects) {
      if (effect.kind === "start") reserveStart(runId, effect.action);
    }
  }

  /** One reader-then-writer of a run's record at a time, so no two decide from the same record. */
  function inTurn<T>(runId: string, action: () => Promise<T>): Promise<T> {
    const result = (turns.get(runId) ?? Promise.resolve()).then(action);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    turns.set(runId, settled);
    void settled.then(() => {
      if (turns.get(runId) === settled) turns.delete(runId);
      return undefined;
    });
    return result;
  }

  function graphOf(record: RunRecord): Promise<SavedGraph> {
    return ports.loadGraph(record.start.graph.id, record.start.graph.version);
  }

  /** Writes the moves of one action and names the effect to make once they are on disk. */
  async function write(runId: string, action: Action): Promise<Effect | null> {
    switch (action.kind) {
      case "record":
        await store.append(runId, action.body);
        return action.body.move === "ended" ? { kind: "end", end: action.body.end } : null;
      case "start-step":
        await store.append(runId, { move: "about-to-start", ticket: action.ticket });
        return { kind: "start", action };
      case "stop-step":
        await store.append(runId, { move: "closed", ticket: action.ticket, why: action.why });
        return { kind: "stop", ticket: action.ticket, why: action.why };
      case "ask-you": {
        const asked = await store.append(runId, { move: "asked-you", place: action.place });
        return { kind: "ask", action, askedN: asked.n };
      }
    }
  }

  /** Call in turn. Writes what is due until an effect is owed or nothing is left to write. */
  async function writeDue(runId: string): Promise<Due> {
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const record = await store.read(runId);
      const decision = decide(await graphOf(record), record.moves);
      const due = mayWork(record.start)
        ? decision.actions
        : decision.actions.filter((action) => action.kind !== "start-step");
      const effects: Effect[] = [];
      for (const action of due) {
        const effect = await write(runId, action);
        if (effect) effects.push(effect);
      }
      if (effects.length || !due.length) {
        reserveStarts(runId, effects);
        return { decision, effects };
      }
    }
    throw new Error(`Run ${runId} kept writing moves without getting anywhere.`);
  }

  /** Call in turn. Writes the trouble only while the ticket is still open. */
  async function writeTrouble(
    runId: string,
    ticket: Ticket,
    outcome: "failed" | "timed out",
    summary: string,
    attachments: string[] = [],
  ): Promise<boolean> {
    const record = await store.read(runId);
    const { open } = decide(await graphOf(record), record.moves);
    if (!open.some((candidate) => sameTicket(candidate, ticket))) return false;
    await store.append(runId, {
      move: "finished",
      ticket,
      outcome,
      result: { summary, values: {}, commit: null, attachments },
    });
    return true;
  }

  async function perform(runId: string, effect: Effect): Promise<void> {
    if (effect.kind === "start") {
      // Nothing may be awaited before `go`, or a start set down in turn could be left for ever.
      const pending = reserveStart(runId, effect.action);
      pending.go();
      await pending.work;
      return;
    }
    const record = await store.read(runId);
    const run = record.start;
    if (effect.kind === "end") {
      await ports.runEnded(run, effect.end);
      return;
    }
    if (effect.kind === "ask") {
      const { place, outcome, options, paths } = effect.action;
      const failed = record.moves.findLast(
        (move): move is Extract<Move, { move: "finished" }> =>
          move.move === "finished" && move.ticket.place === place && move.n < effect.askedN,
      );
      const summary = failed?.result.summary || null;
      await ports.askYou({ run, askedN: effect.askedN, place, outcome, summary, options, paths });
      return;
    }
    await makeStop(runId, effect.ticket, effect.why);
  }

  async function makeStart(runId: string, action: StartAction): Promise<void> {
    const { ticket, step, given } = action;
    // The last look and the call to the port are in one turn. A stop written after this turn
    // finds the port already asked, and waits for the link before it says the stop was made.
    const begun = await inTurn(runId, async () => {
      const record = await store.read(runId);
      // Another start may have tied the ticket since this one was found to be owed.
      if (linkOf(record.moves, ticket)) return null;
      // Stop may have been pressed, or the ticket closed, since the start was written. A ticket
      // stays open after Stop until its own stop is written, so Stop is looked for by itself.
      const { open, ended } = decide(await graphOf(record), record.moves);
      if (ended !== null || isStopping(record.moves)) return null;
      // Not while its lock is in doubt. The start stays owed, and recovery makes it later.
      if (!mayWork(record.start)) return null;
      // Paused since the start was written. It stays owed too, and `resume` makes it.
      if (isPaused(record.moves)) return null;
      if (!open.some((candidate) => sameTicket(candidate, ticket))) return null;
      let link: Promise<StepLink>;
      try {
        link = ports.startStep({ run: record.start, ticket, step, given });
      } catch (error) {
        link = Promise.reject(error);
      }
      link.catch(noop);
      // In an object, so the turn does not wait for the step to begin.
      return { link };
    });
    if (!begun) return;
    let link: StepLink;
    try {
      link = await begun.link;
    } catch (error) {
      // A step that could not begin is trouble like any other, so the graph or You decide.
      await inTurn(runId, () =>
        writeTrouble(runId, ticket, "failed", `The step could not start: ${messageOf(error)}`),
      );
      return;
    }
    // Written even when the ticket has closed meanwhile, so its stop knows what to stop.
    await inTurn(runId, async () => {
      const latest = await store.read(runId);
      if (linkOf(latest.moves, ticket)) return;
      await store.append(runId, { move: "started", ticket, link });
    });
  }

  /** Stops what the ticket is tied to, then writes that down so it is never stopped again. */
  function makeStop(runId: string, ticket: Ticket, why: StopReason): Promise<void> {
    const key = startKey(runId, ticket);
    const existing = stopping.get(key);
    if (existing) return existing;
    const work = stopOnce(runId, ticket, why);
    stopping.set(key, work);
    const clear = (): void => {
      if (stopping.get(key) === work) stopping.delete(key);
    };
    void work.then(clear, clear);
    return work;
  }

  async function stopOnce(runId: string, ticket: Ticket, why: StopReason): Promise<void> {
    const record = await store.read(runId);
    if (stopMade(record.moves, ticket)) return;
    const first = await stopOf(record, ticket, why);
    await ports.stopStep(first);
    if (!first.link) {
      // The step's start may be at the port now, or may have got through while the stop above
      // was being made. That stop lets the port give the start up. A start that got through all
      // the same has written its link by the time this wait is over, and is stopped by it.
      await starting.get(startKey(runId, ticket))?.done;
      const after = await stopOf(await store.read(runId), ticket, why);
      if (after.link) await ports.stopStep(after);
    }
    await inTurn(runId, async () => {
      const latest = await store.read(runId);
      if (stopMade(latest.moves, ticket)) return;
      await store.append(runId, { move: "stop-made", ticket });
    });
  }

  async function stopOf(record: RunRecord, ticket: Ticket, why: StopReason): Promise<StepToStop> {
    const step = stepAt(await graphOf(record), ticket.place);
    return { run: record.start, ticket, step, link: linkOf(record.moves, ticket), why };
  }

  async function advance(runId: string): Promise<Decision> {
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const { decision, effects } = await inTurn(runId, () => writeDue(runId));
      if (!effects.length) return decision;
      await Promise.all(effects.map((effect) => perform(runId, effect)));
    }
    throw new Error(`Run ${runId} kept making moves without getting anywhere.`);
  }

  /** Makes what follows from a move just written, without keeping the caller waiting for it. */
  function follow(runId: string, make: () => Promise<unknown> = () => advance(runId)): void {
    const work = make().then(
      () => undefined,
      (error: unknown) => fail(runId, error),
    );
    const set = following.get(runId) ?? new Set();
    following.set(runId, set);
    set.add(work);
    void work.then(() => {
      set.delete(work);
      if (!set.size && following.get(runId) === set) following.delete(runId);
      return undefined;
    });
  }

  /** Call in turn. Writes one move when `guard` allows it on the record as it stands. */
  async function appendWhen(
    runId: string,
    body: MoveBody,
    guard: (record: RunRecord, decision: Decision) => boolean,
  ): Promise<boolean> {
    const record = await store.read(runId);
    const decision = decide(await graphOf(record), record.moves);
    if (!guard(record, decision)) return false;
    await store.append(runId, body);
    return true;
  }

  function setPaused(runId: string, paused: boolean, by: PressedBy): Promise<PauseVerdict> {
    return inTurn(runId, async () => {
      const { moves } = await store.read(runId);
      if (moves.some(({ move }) => move === "ended")) {
        return { kind: "refused", reason: "This run has ended." };
      }
      if (isStopping(moves)) return { kind: "refused", reason: "This run is being stopped." };
      if (isPaused(moves) === paused) return { kind: "already" };
      await store.append(runId, { move: paused ? "paused" : "resumed", by });
      onPauseChange(runId, paused);
      return { kind: "done" };
    });
  }

  /**
   * A start may wait a long time for room. It must not hold up the steps already at work, which
   * may be the very ones that free the room.
   */
  function makeOwedStarts(runId: string, effects: Effect[]): void {
    for (const effect of effects) {
      if (effect.kind !== "start") continue;
      follow(runId, async () => {
        await perform(runId, effect);
        await advance(runId);
      });
    }
  }

  /** Call in turn. The effects owed for moves already in the record. */
  async function owed(runId: string): Promise<{ effects: Effect[]; checks: StepToCheck[] }> {
    const record = await store.read(runId);
    const graph = await graphOf(record);
    const { moves, start: run } = record;
    const paused = isPaused(moves);
    onPauseChange(runId, paused);
    const effects: Effect[] = [];
    const checks: StepToCheck[] = [];

    // Only a stop not yet made is made again. A thread stopped long ago may be at other work now.
    for (const { ticket, why } of stopsOwed(moves)) effects.push({ kind: "stop", ticket, why });
    const { open, ended } = decide(graph, moves);
    if (ended !== null) effects.push({ kind: "end", end: ended });
    // Stop was pressed, or the run ended: nothing is started, looked at or asked again. What is
    // still open is closed by the `advance` that follows.
    if (ended !== null || isStopping(moves)) return { effects, checks };
    for (const asked of openQuestions(moves)) {
      const action = actionsBefore(graph, moves, asked.n).find(
        (candidate): candidate is AskAction =>
          candidate.kind === "ask-you" && candidate.place === asked.place,
      );
      if (action) effects.push({ kind: "ask", action, askedN: asked.n });
    }
    // Not known to hold its lock: nothing is begun, and no step at work is looked at, since
    // looking at a command means running it again.
    if (!mayWork(run)) return { effects, checks };
    for (const ticket of open) {
      const begun = moves.find(
        (move): move is Extract<Move, { move: "about-to-start" }> =>
          move.move === "about-to-start" && sameTicket(move.ticket, ticket),
      );
      if (!begun) continue;
      const action = actionsBefore(graph, moves, begun.n).find(
        (candidate): candidate is StartAction =>
          candidate.kind === "start-step" && sameTicket(candidate.ticket, ticket),
      );
      if (!action) {
        await writeTrouble(runId, ticket, "failed", "The record no longer explains this start.");
        continue;
      }
      const link = linkOf(moves, ticket);
      if (link) checks.push({ run, ticket, step: action.step, given: action.given, link });
      else if (!paused) effects.push({ kind: "start", action });
    }
    reserveStarts(runId, effects);
    return { effects, checks };
  }

  return {
    async start(run) {
      await store.create(run);
      follow(run.runId);
    },
    advance,
    async finish(runId, call) {
      const key = startKey(runId, call.ticket);
      for (;;) {
        const turn = await inTurn(runId, async () => {
          // The step's own start may still be writing down what it is tied to. Looked for in
          // turn, where every owed start is set down, and waited for outside it.
          const pending = starting.get(key);
          if (pending) return { wait: pending.done };
          const record = await store.read(runId);
          const judged = judgeFinish(await graphOf(record), record.moves, call);
          if (judged.kind === "accepted") await store.append(runId, judged.body);
          return { verdict: judged };
        });
        if ("wait" in turn) {
          await turn.wait;
          continue;
        }
        if (turn.verdict.kind === "accepted") follow(runId);
        return turn.verdict;
      }
    },
    async trouble(runId, ticket, outcome, summary, attachments) {
      const written = await inTurn(runId, () =>
        writeTrouble(runId, ticket, outcome, summary, attachments),
      );
      if (!written) return;
      try {
        if (outcome === "timed out") await makeStop(runId, ticket, "timed out");
      } catch (error) {
        // The stop is owed in the record, so whoever hears of this can have it made again.
        fail(runId, error);
      } finally {
        // The outcome is on disk, so a stop that failed must not hold up what follows from it.
        follow(runId);
      }
    },
    async briefReceived(runId, ticket) {
      await inTurn(runId, () =>
        appendWhen(
          runId,
          { move: "brief-received", ticket },
          ({ moves }, { open }) =>
            open.some((candidate) => sameTicket(candidate, ticket)) &&
            !moves.some(
              (move) => move.move === "brief-received" && sameTicket(move.ticket, ticket),
            ),
        ),
      );
    },
    async answer(runId, place, answer) {
      const verdict = await inTurn(runId, async (): Promise<AnswerVerdict> => {
        const record = await store.read(runId);
        const graph = await graphOf(record);
        const asked = openQuestions(record.moves).find((question) => question.place === place);
        if (!asked) return { kind: "refused", reason: "No question is open at this place." };
        const question = actionsBefore(graph, record.moves, asked.n).find(
          (candidate): candidate is AskAction =>
            candidate.kind === "ask-you" && candidate.place === place,
        );
        if (!question?.options.includes(answer.choice)) {
          return { kind: "refused", reason: "This question does not offer that answer." };
        }
        if (answer.choice === "carry-on") {
          const offered =
            answer.path === null ? !question.paths.length : question.paths.includes(answer.path);
          if (!offered) {
            const paths = question.paths.join(", ");
            return {
              kind: "refused",
              reason: paths
                ? `Pick one of these paths: ${paths}.`
                : "There is no path to pick here.",
            };
          }
        }
        await store.append(runId, { move: "you-answered", place, answer });
        return { kind: "accepted" };
      });
      if (verdict.kind === "accepted") follow(runId);
      return verdict;
    },
    pause: (runId, by) => setPaused(runId, true, by),
    async resume(runId, by) {
      const verdict = await setPaused(runId, false, by);
      if (verdict.kind === "done") {
        follow(runId, async () => {
          // The starts written before the pause and held back by it.
          const { effects } = await inTurn(runId, () => owed(runId));
          makeOwedStarts(runId, effects);
          await advance(runId);
        });
      }
      return verdict;
    },
    async stop(runId, by) {
      await inTurn(runId, () =>
        appendWhen(
          runId,
          by ? { move: "stop-pressed", by } : { move: "stop-pressed" },
          (record, decision) =>
            decision.ended === null && !record.moves.some((move) => move.move === "stop-pressed"),
        ),
      );
      follow(runId);
    },
    async loseClaim(runId) {
      await inTurn(runId, () =>
        appendWhen(
          runId,
          { move: "claim-lost" },
          (record, decision) =>
            decision.ended === null && !record.moves.some((move) => move.move === "claim-lost"),
        ),
      );
      follow(runId);
    },
    async recover(runId) {
      const { effects, checks } = await inTurn(runId, () => owed(runId));
      makeOwedStarts(runId, effects);
      await Promise.all([
        ...effects.filter((effect) => effect.kind !== "start").map((e) => perform(runId, e)),
        ...checks.map((check) => ports.checkStep(check)),
      ]);
      return advance(runId);
    },
    async settled(runId) {
      for (let work = following.get(runId); work?.size; work = following.get(runId)) {
        await Promise.all(work);
      }
      if (!failures.has(runId)) return;
      const failure = failures.get(runId);
      failures.delete(runId);
      throw failure;
    },
  };
}

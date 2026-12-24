import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { GRAPH_RUN_LABEL, GRAPH_TICKET_LABEL, ticketOfLabel } from "./daemon/labels.js";
import { decide, stepAt, type FinishVerdict } from "./engine/decide.js";
import { createRunDriver, stopsOwed, type RunDriver } from "./engine/driver.js";
import type { SavedGraph } from "./graph/schema.js";
import { createGraphStore, type SaveVerdict } from "./graph/store.js";
import type { Move, RunStart, StepLink, StepResult, Ticket } from "./record/moves.js";
import {
  createRunRecordStore,
  RunAlreadyExistsError,
  RunNotFoundError,
  type RunRecordProblem,
  type RunRecordStore,
} from "./record/store.js";
import {
  commandSteps,
  createRunPorts,
  stepsWithoutDoer,
  type DoerName,
  type DoerPort,
} from "./ports/router.js";
import type { RunQuestions } from "./ports/router.js";

/**
 * Everything a daemon needs to run saved graphs: the two stores, the driver and its ports, put
 * together once. The agent tools and the daemon's start and shutdown talk to this and nothing else.
 */

/** What a run reports to: the calls a port makes when a step ends by itself. */
export type RunReport = Pick<RunDriver, "finish" | "trouble" | "answer" | "stop">;

/** What a port may ask about a run. */
export interface RunFacts {
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  isOpen(runId: string, ticket: Ticket): Promise<boolean>;
  /** The thread that last did the step of that name. Null when none did. */
  threadOfStep(runId: string, stepName: string): Promise<string | null>;
}

export interface RunOutside {
  doers: Record<DoerName, DoerPort>;
  questions: RunQuestions;
  /** Stops watching and waiting, and reports nothing more. Called before the daemon shuts down. */
  close(): Promise<void>;
}

export interface RunServiceOptions {
  home: string;
  now: () => Date;
  /** Built-in actions a step may name. */
  actions: ReadonlySet<string>;
  /** Builds the ports. `stepDirectory` is where a step keeps its files. */
  outside(
    report: RunReport,
    stepDirectory: RunRecordStore["stepDirectory"],
    facts: RunFacts,
  ): RunOutside;
  /** Something went wrong that no caller is waiting to hear about. */
  onProblem(problem: RunProblem): void;
  /** Runs `work` after the delay. Returns a way to call it off. */
  schedule?: (delayMs: number, work: () => void) => () => void;
}

export type RunProblem =
  | { kind: "run-failed"; runId: string; error: unknown }
  | { kind: "run-damaged"; runId: string; problem: RunRecordProblem };

export interface StartRunInput {
  /** The thread that asks. A run's questions reach You through it. */
  callerAgentId: string;
  graphId: string;
  /**
   * The version the caller read. Saved graphs are shared by every thread on this Host, so "the
   * latest" could be one another thread saved a moment ago.
   */
  graphVersion: number;
  request: string;
  /** The same caller and key always name the same run, so a repeated call starts nothing new. */
  runKey: string;
  directory: string;
  /** The caller's own directory. The run must work inside it. */
  callerDirectory: string;
  /**
   * Whether the caller may already run any command without being asked. A command step runs in
   * a shell as the daemon's user, so a run must not hand a thread more than it has.
   */
  callerRunsCommandsFreely: boolean;
}

export type StartRunVerdict =
  | { kind: "started"; runId: string; graphVersion: number }
  | { kind: "already"; runId: string }
  | { kind: "refused"; reason: string };

export interface RunView {
  runId: string;
  graph: { id: string; version: number };
  request: string;
  /** Null while the run is at work or waiting. */
  ended: string | null;
  paused: boolean;
  stopPressed: boolean;
  atWork: { step: string; ticket: Ticket; link: StepLink | null }[];
  /** Places where the run waits for Your answer. */
  waitingForYou: { place: string; step: string | null }[];
  moves: number;
}

export type StopRunVerdict = { kind: "stopping" } | { kind: "refused"; reason: string };

export interface StepThread {
  agentId: string;
  labels: Record<string, string>;
}

export interface StepFinish {
  outcome: string;
  summary: string;
  values: StepResult["values"];
  commit: string | null;
}

export type StepFinishVerdict =
  | { kind: "accepted" }
  | { kind: "already"; outcome: string }
  | { kind: "refused"; reason: string };

export interface RunService {
  saveGraph(draft: unknown): Promise<SaveVerdict>;
  startRun(input: StartRunInput): Promise<StartRunVerdict>;
  /** Null when the caller did not start the run and does no step of it. */
  viewRun(runId: string, caller: StepThread): Promise<RunView | null>;
  stopRun(runId: string, callerAgentId: string): Promise<StopRunVerdict>;
  finishStep(thread: StepThread, finish: StepFinish): Promise<StepFinishVerdict>;
  /** After a daemon start: carries on every run that had not ended. Never throws. */
  recover(): Promise<void>;
  /** Before a daemon shutdown. Runs carry on from their records at the next start. */
  close(): Promise<void>;
}

/**
 * How long to wait before making again what could not be made for a run. After the last wait the
 * run is left as it is until the daemon next starts.
 */
const TRY_AGAIN_AFTER_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];

function scheduleTimer(delayMs: number, work: () => void): () => void {
  const timer = setTimeout(work, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

/** A run that ended longer ago than this has nothing left to close. */
const CLOSE_AGAIN_FOR_MS = 24 * 60 * 60 * 1000;
const SHUTTING_DOWN = "Vorteo is shutting down. Try again once it is back.";

function runIdFor(callerAgentId: string, runKey: string): string {
  const digest = createHash("sha256").update(`${callerAgentId}\n${runKey}`).digest("hex");
  return `run-${digest.slice(0, 32)}`;
}

/**
 * The directory as the disk has it, when it is inside the parent as the disk has that. Null
 * otherwise. The run keeps this path, so a link changed later cannot lead it outside.
 */
async function pathInside(directory: string, parent: string): Promise<string | null> {
  try {
    const [inner, outer] = await Promise.all([realpath(directory), realpath(parent)]);
    return inner === outer || inner.startsWith(outer + path.sep) ? inner : null;
  } catch {
    // A directory that does not exist, or cannot be read, is inside nothing.
    return null;
  }
}

function sameTicket(left: Ticket, right: Ticket): boolean {
  return left.place === right.place && left.try === right.try && left.attempt === right.attempt;
}

function linkOf(moves: Move[], ticket: Ticket): StepLink | null {
  for (const move of moves) {
    if (move.move === "started" && sameTicket(move.ticket, ticket)) return move.link;
  }
  return null;
}

function openQuestionPlaces(moves: Move[]): string[] {
  const open = new Set<string>();
  for (const move of moves) {
    if (move.move === "asked-you") open.add(move.place);
    if (move.move === "you-answered") open.delete(move.place);
  }
  return [...open];
}

function isPaused(moves: Move[]): boolean {
  let paused = false;
  for (const move of moves) {
    if (move.move === "paused") paused = true;
    if (move.move === "resumed") paused = false;
  }
  return paused;
}

export function createRunService(options: RunServiceOptions): RunService {
  const { home, now, onProblem, schedule = scheduleTimer } = options;
  const tries = new Map<string, number>();
  const waiting = new Map<string, () => void>();
  const graphs = createGraphStore({ home, actions: options.actions });
  const records = createRunRecordStore({ home, now });
  let closed = false;

  // The ports report to the driver, and the driver is built from the ports.
  let driver: RunDriver | null = null;
  const built = (): RunDriver => {
    if (!driver) throw new Error("The run driver is not ready.");
    return driver;
  };
  const report: RunReport = {
    finish: (...args) => built().finish(...args),
    trouble: (...args) => built().trouble(...args),
    answer: (...args) => built().answer(...args),
    stop: (...args) => built().stop(...args),
  };
  const facts: RunFacts = {
    loadGraph: (id, version) => graphs.load(id, version),
    async isOpen(runId, ticket) {
      const { start, moves } = await records.read(runId);
      const { open } = decide(await graphs.load(start.graph.id, start.graph.version), moves);
      return open.some((candidate) => sameTicket(candidate, ticket));
    },
    async threadOfStep(runId, stepName) {
      const { start, moves } = await records.read(runId);
      const graph = await graphs.load(start.graph.id, start.graph.version);
      const threads = moves.flatMap((move) =>
        move.move === "started" &&
        move.link.kind === "thread" &&
        stepAt(graph, move.ticket.place)?.name === stepName
          ? [move.link.agentId]
          : [],
      );
      return threads.at(-1) ?? null;
    },
  };
  const outside = options.outside(report, records.stepDirectory, facts);
  driver = createRunDriver({
    store: records,
    ports: createRunPorts({
      loadGraph: (id, version) => graphs.load(id, version),
      doers: outside.doers,
      questions: outside.questions,
    }),
    onError: (runId, error) => failed(runId, error),
  });
  const runs = driver;

  /**
   * A move is on disk and what follows from it could not be made: a question not asked, a step
   * not stopped. Nothing else would make it again before the next daemon start, so the run would
   * sit waiting for an answer nobody was asked for.
   */
  function failed(runId: string, error: unknown): void {
    onProblem({ kind: "run-failed", runId, error });
    const tried = tries.get(runId) ?? 0;
    if (closed || !runId || waiting.has(runId) || tried >= TRY_AGAIN_AFTER_MS.length) return;
    tries.set(runId, tried + 1);
    waiting.set(
      runId,
      schedule(TRY_AGAIN_AFTER_MS[tried], () => {
        waiting.delete(runId);
        if (closed) return;
        tryAgain(runId, tried + 1).catch((again: unknown) => failed(runId, again));
      }),
    );
  }

  /**
   * The waits count failures in a row. Once everything owed has been made, the next failure is a
   * new one and starts from the shortest wait. A failure while this is still at work is counted
   * by `failed` first, and then the count is left alone.
   */
  async function tryAgain(runId: string, tried: number): Promise<void> {
    await recoverRun(runId);
    await runs.settled(runId);
    if (tries.get(runId) === tried && !waiting.has(runId)) tries.delete(runId);
  }

  async function readRun(runId: string) {
    try {
      return await records.read(runId);
    } catch (error) {
      if (error instanceof RunNotFoundError) return null;
      throw error;
    }
  }

  async function recoverRun(runId: string): Promise<void> {
    const record = await records.read(runId);
    const graph = await graphs.load(record.start.graph.id, record.start.graph.version);
    const { ended } = decide(graph, record.moves);
    if (ended !== null) {
      const endedAt = record.moves.findLast((move) => move.move === "ended")?.at;
      const age = endedAt ? now().getTime() - Date.parse(endedAt) : 0;
      // A step still to be stopped is stopped however long ago the run ended.
      if (age > CLOSE_AGAIN_FOR_MS && !stopsOwed(record.moves).length) return;
    }
    await runs.recover(runId);
  }

  return {
    async saveGraph(draft) {
      return graphs.save(draft);
    },

    async startRun(input) {
      const { callerAgentId, graphId, graphVersion, request, runKey } = input;
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      if (!path.isAbsolute(input.directory)) {
        return { kind: "refused", reason: "The directory must be a full path." };
      }
      const directory = await pathInside(input.directory, input.callerDirectory);
      if (directory === null) {
        return { kind: "refused", reason: "A run must work inside your own directory." };
      }
      if (!runKey.trim()) return { kind: "refused", reason: "Give the run a key." };
      const graph = await graphs.load(graphId, graphVersion).catch(() => null);
      if (!graph) {
        return {
          kind: "refused",
          reason: `No graph is saved as "${graphId}" version ${graphVersion}.`,
        };
      }
      const commands = commandSteps(graph);
      if (commands.length && !input.callerRunsCommandsFreely) {
        return {
          kind: "refused",
          reason: `These steps run commands, which this thread may not do without being asked: ${commands.join(", ")}.`,
        };
      }
      const undoable = stepsWithoutDoer(graph);
      if (undoable.length) {
        return {
          kind: "refused",
          reason: `This Vorteo cannot yet do these steps: ${undoable.join(", ")}.`,
        };
      }
      const runId = runIdFor(callerAgentId, runKey);
      const start: RunStart = {
        format: 1,
        runId,
        startedAt: now().toISOString(),
        request,
        directory,
        fromCommit: null,
        startedBy: { agentId: callerAgentId },
        inner: null,
        graph: { id: graph.id, version: graph.version },
        spendingLimitTokens: graph.spendingLimitTokens,
      };
      try {
        await runs.start(start);
      } catch (error) {
        if (error instanceof RunAlreadyExistsError) return { kind: "already", runId };
        throw error;
      }
      return { kind: "started", runId, graphVersion: graph.version };
    },

    async viewRun(runId, caller) {
      const record = await readRun(runId);
      if (!record) return null;
      const startedIt = record.start.startedBy.agentId === caller.agentId;
      // The record must know the thread. A label alone is not enough to look at a run.
      const doesAStep = record.moves.some(
        (move) =>
          move.move === "started" &&
          move.link.kind === "thread" &&
          move.link.agentId === caller.agentId,
      );
      if (!startedIt && !doesAStep) return null;
      const { start, moves } = record;
      const graph = await graphs.load(start.graph.id, start.graph.version);
      const { ended, open } = decide(graph, moves);
      return {
        runId,
        graph: start.graph,
        request: start.request,
        ended,
        paused: isPaused(moves),
        stopPressed: moves.some((move) => move.move === "stop-pressed"),
        atWork: open.map((ticket) => ({
          step: stepAt(graph, ticket.place)?.name ?? ticket.place,
          ticket,
          link: linkOf(moves, ticket),
        })),
        waitingForYou: openQuestionPlaces(moves).map((place) => ({
          place,
          step: stepAt(graph, place)?.name ?? null,
        })),
        moves: moves.length,
      };
    },

    async stopRun(runId, callerAgentId) {
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      const record = await readRun(runId);
      if (!record || record.start.startedBy.agentId !== callerAgentId) {
        return { kind: "refused", reason: "Only the thread that started a run can stop it." };
      }
      await runs.stop(runId);
      return { kind: "stopping" };
    },

    async finishStep(thread, finish) {
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      const runId = thread.labels[GRAPH_RUN_LABEL];
      const ticket = ticketOfLabel(thread.labels[GRAPH_TICKET_LABEL]);
      if (!runId || !ticket) {
        return { kind: "refused", reason: "This thread is not doing a step of a run." };
      }
      const record = await readRun(runId);
      if (!record) return { kind: "refused", reason: "The run of this step no longer exists." };
      // The labels are the daemon's own. The record must agree with them once it knows the thread.
      const link = linkOf(record.moves, ticket);
      if (link && !(link.kind === "thread" && link.agentId === thread.agentId)) {
        return { kind: "refused", reason: "Another thread is doing this step." };
      }
      const verdict: FinishVerdict = await runs.finish(runId, {
        ticket,
        outcome: finish.outcome,
        result: {
          summary: finish.summary,
          values: finish.values,
          commit: finish.commit,
          attachments: [],
        },
      });
      if (verdict.kind === "accepted") return { kind: "accepted" };
      if (verdict.kind === "already") {
        return { kind: "already", outcome: verdict.finished.outcome };
      }
      return verdict;
    },

    async recover() {
      try {
        const { runs: runIds, damaged } = await records.list();
        for (const { runId, problem } of damaged)
          onProblem({ kind: "run-damaged", runId, problem });
        await Promise.all(
          runIds.map(async (runId) => {
            try {
              await recoverRun(runId);
            } catch (error) {
              failed(runId, error);
            }
          }),
        );
      } catch (error) {
        onProblem({ kind: "run-failed", runId: "", error });
      }
    },

    async close() {
      closed = true;
      for (const callOff of waiting.values()) callOff();
      waiting.clear();
      await outside.close();
    },
  };
}

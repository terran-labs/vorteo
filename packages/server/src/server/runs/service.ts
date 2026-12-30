import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

import type { GraphRunDetail, GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import type { GraphStatistics, GraphSummary } from "@getpaseo/protocol/graphs";

import {
  GRAPH_RUN_LABEL,
  GRAPH_TICKET_LABEL,
  stepKey,
  stepOfKey,
  ticketOfLabel,
} from "./daemon/labels.js";
import { decide, stepAt, type FinishVerdict } from "./engine/decide.js";
import {
  createRunDriver,
  stopsOwed,
  type PauseVerdict,
  type ResumeCondition,
  type RunDriver,
  type StepToStart,
} from "./engine/driver.js";
import type { GraphStep, SavedGraph } from "./graph/schema.js";
import {
  createGraphStore,
  GraphFileDamagedError,
  GraphNotFoundError,
  type GraphStore,
  type SaveVerdict,
} from "./graph/store.js";
import {
  isPaused,
  plannedFileSchema,
  starterAgentIdOf,
  starterServiceOf,
  threadOfLink,
  whenGoneOnFor,
  whyTooManyPlannedFiles,
  type Move,
  type PressedBy,
  type RunStart,
  type StepLink,
  type StepResult,
  type Ticket,
} from "./record/moves.js";
import {
  createRunRecordStore,
  RunAlreadyExistsError,
  RunNotFoundError,
  RunRecordDamagedError,
  type RunRecordProblem,
  type RunRecordStore,
} from "./record/store.js";
import {
  borrowingSteps,
  changeSteps,
  commandSteps,
  createRunPorts,
  stepsWithoutDoer,
  type DoerName,
  type DoerPort,
} from "./ports/router.js";
import type { RunQuestions } from "./ports/router.js";
import { createRunClock, type RunClock } from "./ports/run-clock.js";
import {
  createStepQueue,
  placesAhead,
  turnNeededBy,
  type PlaceInQueue,
} from "./ports/step-queue.js";
import { CLAIM_TTL_MS } from "./locks/claim-lock.js";
import { elapsedMs } from "./locks/elapsed-clock.js";
import { createHostWorkClaims, type GuardLeanTurnOnResult } from "./locks/host-claims.js";
import { createRunLocks, type RunClaim } from "./locks/run-locks.js";
import { createNoOverlapCheck, type OverlapCheck } from "./locks/overlap.js";
import type { WorkClaims } from "./locks/work-claims.js";
import { workItemKey, type WorkItem } from "./locks/work-item.js";
import { countRuns } from "./view/graph-statistics.js";
import {
  damagedRun,
  detailOfRun,
  NOTHING_LIVE,
  summaryOfRun,
  type RunLive,
  type RunToShow,
} from "./view/run-view.js";

/**
 * Everything a daemon needs to run saved graphs: the two stores, the driver and its ports, put
 * together once. The agent tools and the daemon's start and shutdown talk to this and nothing else.
 */

/** What a run reports to: the calls a port makes when a step ends by itself. */
export type RunReport = Pick<RunDriver, "finish" | "trouble" | "briefReceived" | "answer" | "stop">;

/** What a port may ask about a run. */
export interface RunFacts {
  loadGraph(id: string, version: number): Promise<SavedGraph>;
  readRunRecord: RunRecordStore["read"];
  listRunStarts: RunRecordStore["listStarts"];
  isOpen(runId: string, ticket: Ticket): Promise<boolean>;
  /** The thread that last did the step of that name. Null when none did. */
  threadOfStep(runId: string, stepName: string): Promise<string | null>;
  /** Something that shows, and that no move is written for, changed about the run. */
  shownDifferently(runId: string): void;
  /** A timer that stands still while the run is paused. */
  schedule: RunClock["schedule"];
  /** Tells work that a timer led to when the run is paused. */
  whileGoing: RunClock["whileGoing"];
  /** When a time limit that began then ends, leaving out the pauses the run's record tells of. */
  limitEnd(runId: string, since: number, limitMs: number): Promise<number>;
  /** Resolves once no other open step of any run has the turn this step needs. */
  waitForTurn(start: StepToStart, signal: AbortSignal): Promise<void>;
  /** Triggers due next-step dispatch for one run without blocking the caller. */
  advanceRun(runId: string): void;
  /** Recovers only the specified run IDs without scanning or touching unrelated runs. */
  recoverRuns(runIds: readonly string[]): Promise<void>;
}

export interface RunOutside {
  doers: Record<DoerName, DoerPort>;
  /** Optional built-in action doer. Omitted by `openGraphRuns`, so ordinary runs refuse actions. */
  action?: DoerPort;
  questions: RunQuestions;
  /** Left out, a run shows what its record says and no more. */
  live?: RunLive;
  /**
   * Whether the start of an agent's or an existing thread's step got as far as a thread or a brief
   * that is still there. A daemon that stopped just then did not write down what the step is tied to.
   */
  hasBegun(runId: string, ticket: Ticket, step: GraphStep): Promise<boolean>;
  /** Has every brief that the borrowed thread was given by now written down. */
  noticeBriefs(agentId: string): Promise<void>;
  /** Stops watching and waiting, and reports nothing more. Called before the daemon shuts down. */
  close(): Promise<void>;
}

export interface RunServiceOptions {
  home: string;
  now: () => Date;
  /** A clock nobody can set, for how long a lock may be believed in. Left out, the real one. */
  elapsedMs?: () => number;
  /** Built-in actions a step may name. */
  actions: ReadonlySet<string>;
  /** Builds the ports. `stepDirectory` is where a step keeps its files. */
  outside(
    report: RunReport,
    stepDirectory: RunRecordStore["stepDirectory"],
    facts: RunFacts,
  ): RunOutside;
  /**
   * The claims for a work item, or null when this Host cannot claim items like it. A run that
   * names a work item starts only once it holds the claim. Left out, no run may name one.
   */
  claimsFor?: (item: WorkItem) => WorkClaims | null;
  /**
   * Whether Lean Factory is on for this repository on this Host (active, paused, rehearsing,
   * dry-run, or still releasing its claims). Serialized with run claim acquisition and Lean
   * turn-on through `guardLeanTurnOn`.
   */
  isLeanOn?: (repository: string) => Promise<boolean> | boolean;
  /**
   * Says whether other work under way plans to change the same files. Asked before a run that
   * names a work item and its planned files takes its lock. Left out, nothing is known to overlap.
   */
  overlap?: OverlapCheck;
  /** Optional additional gate on whether a run may begin or check steps. */
  mayWork?: (run: RunStart) => boolean;
  /** Something went wrong that no caller is waiting to hear about. */
  onProblem(problem: RunProblem): void;
  /** Runs `work` after the delay. Returns a way to call it off. */
  schedule?: (delayMs: number, work: () => void) => () => void;
}

export type RunProblem =
  | { kind: "run-failed"; runId: string; error: unknown }
  /** A lock could not be renewed, read or given back. The run is not lost by this alone. */
  | { kind: "claim-problem"; runId: string; error: unknown }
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
  /** Whether the caller may message other threads. A step by an existing thread does just that. */
  callerMaySendMessages: boolean;
  /**
   * What the run works on, when only one run on one Host may. The run takes the lock before it
   * starts and gives it back when it ends.
   */
  workItem?: WorkItem;
  /**
   * Paths from the repository's root that the run plans to change. Kept only with a work item, and
   * then more than `whyTooManyPlannedFiles` allows is refused, never cut short.
   */
  expectedFiles?: string[];
}

/**
 * Starts a graph run owned by an internal daemon service (such as live Factory) with no calling
 * chat thread. Never exposed through agent tools; command authority stays explicit and defaults
 * to false.
 */
export interface StartServiceRunInput {
  /** Internal daemon service that owns this run (for example "lean-factory"). */
  service: string;
  graphId: string;
  graphVersion: number;
  request: string;
  /** The same service and key always name the same run. */
  runKey: string;
  /** Full path to work in. Resolved via realpath before the run starts. */
  directory: string;
  /** Optional root directory that `directory` must stay inside after following symlinks. */
  allowedRootDirectory?: string;
  /** Explicit authority to run check/wait commands. Defaults to false. */
  runsCommandsFreely?: boolean;
  /**
   * Explicit authority to run built-in actions when the service has an action doer wired.
   * Defaults to false; ordinary daemon runs omit the action doer and always refuse actions.
   */
  allowBuiltInActions?: boolean;
  /** Optional existing thread on this Host where owner questions for this run are asked. */
  questionAgentId?: string;
  workItem?: WorkItem;
  expectedFiles?: string[];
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
  atWork: {
    step: string;
    ticket: Ticket;
    link: StepLink | null;
    /** How many steps have or get the turn this one waits for before it does. */
    waitsBehind: number;
    /** The step's brief is in the queue of an existing thread, which has not taken it yet. */
    isQueued: boolean;
  }[];
  /** Places where the run waits for Your answer. */
  waitingForYou: { place: string; step: string | null }[];
  moves: number;
}

export interface RunListing {
  /** Newest first. */
  runs: GraphRunSummary[];
  /** Older runs that ended were left out. */
  truncated: boolean;
}

export type StopRunVerdict = { kind: "stopping" } | { kind: "refused"; reason: string };

export interface StepThread {
  agentId: string;
  labels: Record<string, string>;
}

export interface StepFinish {
  /** The step's id as its brief gave it. Null when the caller named none. */
  step: string | null;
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
  /** The saved graphs themselves, for the owner's app. */
  readonly graphs: GraphStore;
  /** Told of every new version of a graph, whoever saved it. Returns a way to stop listening. */
  onGraphSaved(listener: (graph: GraphSummary) => void): () => void;
  /** Counted from the records of its runs each time. Nothing about it is stored. */
  graphStatistics(graphId: string): Promise<GraphStatistics>;
  startRun(input: StartRunInput): Promise<StartRunVerdict>;
  /** Internal daemon services only: starts a threadless run with explicit capability flags. */
  startServiceRun(input: StartServiceRunInput): Promise<StartRunVerdict>;
  /** Null when the caller did not start the run and does no step of it. */
  viewRun(runId: string, caller: StepThread): Promise<RunView | null>;
  /** The owner may stop any run, and a thread only the runs it started. */
  stopRun(runId: string, by: PressedBy): Promise<StopRunVerdict>;
  /** For the owner's app. Runs at work, waiting or damaged are never left out for the limit. */
  listRuns(limit: number): Promise<RunListing>;
  /** Null when there is no such run. A damaged run has no items to show. */
  showRun(runId: string): Promise<GraphRunDetail | null>;
  /** The run as `listRuns` gives it. Null when there is no such run. */
  summarizeRun(runId: string): Promise<GraphRunSummary | null>;
  /** Told after every change to a run, and when one starts. Returns a way to stop listening. */
  onChange(listener: (runId: string) => void): () => void;
  /**
   * Holds the run where it is until `resumeRun`. A thread may pause and resume only a run it
   * started. Whoever passes "owner" must already know that the owner asked for it.
   */
  pauseRun(runId: string, by: PressedBy): Promise<PauseVerdict>;
  resumeRun(runId: string, by: PressedBy, condition?: ResumeCondition): Promise<PauseVerdict>;
  finishStep(thread: StepThread, finish: StepFinish): Promise<StepFinishVerdict>;
  /**
   * Serializes turning Lean Factory on for a repository against graph runs taking or holding
   * issue claims on this Host. Refuses if any run holds or is taking an issue claim for it.
   */
  guardLeanTurnOn<T>(
    repository: string,
    turnOn: () => Promise<T>,
  ): Promise<GuardLeanTurnOnResult<T>>;
  /** Work items currently held (or provisionally taking) by runs on this Host. */
  heldWorkItems(): Promise<WorkItem[]>;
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
/** How long to wait before asking again whether a run still holds its lock. */
const ASK_CLAIM_AGAIN_MS = 5 * 60_000;

interface StartAuthority {
  hasStarterThread: boolean;
  runsCommandsFreely: boolean;
  maySendMessages: boolean;
  allowBuiltInActions?: boolean;
  workItem?: WorkItem;
  expectedFiles?: string[];
}

/** Why this caller may not start this graph as asked. Null when it may. */
function whyNotStart(graph: SavedGraph, input: StartAuthority): string | null {
  const { workItem, expectedFiles = [] } = input;
  const unplanned = expectedFiles.find((file) => !plannedFileSchema.safeParse(file).success);
  if (unplanned !== undefined) return `"${unplanned}" is not a path from the repository's root.`;
  const tooMany = workItem ? whyTooManyPlannedFiles(expectedFiles) : null;
  if (tooMany) return tooMany;
  const commands = commandSteps(graph);
  if (commands.length && !input.runsCommandsFreely) {
    const subject = input.hasStarterThread ? "this thread" : "this service run";
    return `These steps run commands, which ${subject} may not do without being asked: ${commands.join(", ")}.`;
  }
  // Running any command without being asked is not enough here: a change command reaches outside
  // the run's directory, and only the owner's approval of the graph itself may allow that.
  const changes = changeSteps(graph);
  if (changes.length) {
    return `These steps run a change command, which needs the owner's approval of the graph. This Vorteo cannot ask for that yet: ${changes.join(", ")}.`;
  }
  const borrowing = borrowingSteps(graph);
  if (borrowing.length) {
    if (!input.hasStarterThread) {
      return `A service-owned run has no starting thread and cannot borrow an existing thread: ${borrowing.join(", ")}.`;
    }
    if (!input.maySendMessages) {
      return `An existing thread does these steps, and this thread may not send messages to other threads: ${borrowing.join(", ")}.`;
    }
  }
  const undoable = stepsWithoutDoer(graph, {
    hasActionDoer: input.allowBuiltInActions === true,
  });
  if (undoable.length) return `This Vorteo cannot yet do these steps: ${undoable.join(", ")}.`;
  return null;
}

const CANNOT_CARRY_ON = [
  RunRecordDamagedError,
  RunNotFoundError,
  GraphNotFoundError,
  GraphFileDamagedError,
];

/** How long a shutdown waits for a lock call that is under way. */
const CLOSE_LOCKS_WITHIN_MS = 5_000;

function shutdownLimit(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, CLOSE_LOCKS_WITHIN_MS).unref();
  });
}

function claimOf(run: RunStart): RunClaim | null {
  return run.workItem ? { runId: run.runId, item: run.workItem } : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runIdFor(callerAgentId: string, runKey: string): string {
  const digest = createHash("sha256").update(`${callerAgentId}\n${runKey}`).digest("hex");
  return `run-${digest.slice(0, 32)}`;
}

function runIdForService(service: string, runKey: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([service, runKey]))
    .digest("hex");
  return `run-svc-${digest.slice(0, 32)}`;
}

async function resolveServiceDirectory(
  directory: string,
  allowedRootDirectory?: string,
): Promise<{ ok: true; directory: string } | { ok: false; reason: string }> {
  if (!path.isAbsolute(directory)) {
    return { ok: false, reason: "The directory must be a full path." };
  }
  if (allowedRootDirectory !== undefined) {
    if (!path.isAbsolute(allowedRootDirectory)) {
      return { ok: false, reason: "The allowed root directory must be a full path." };
    }
    const resolved = await pathInside(directory, allowedRootDirectory);
    if (resolved === null) {
      return { ok: false, reason: "A run must work inside its allowed root directory." };
    }
    return { ok: true, directory: resolved };
  }
  try {
    return { ok: true, directory: await realpath(directory) };
  } catch {
    return { ok: false, reason: "The run's directory does not exist or cannot be read." };
  }
}

/**
 * The directory as the disk has it, when it is inside the parent as the disk has that. Null
 * otherwise. The run keeps this path, so a link changed later cannot lead it outside.
 */
async function pathInside(directory: string, parent: string): Promise<string | null> {
  try {
    const [inner, outer] = await Promise.all([realpath(directory), realpath(parent)]);
    const relative = path.relative(outer, inner);
    return relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      ? inner
      : null;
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

function isBriefed(moves: Move[], ticket: Ticket): boolean {
  return moves.some((move) => move.move === "brief-received" && sameTicket(move.ticket, ticket));
}

function openQuestionPlaces(moves: Move[]): string[] {
  const open = new Set<string>();
  for (const move of moves) {
    if (move.move === "asked-you") open.add(move.place);
    if (move.move === "you-answered") open.delete(move.place);
  }
  return [...open];
}

export function createRunService(options: RunServiceOptions): RunService {
  const { home, now, onProblem, schedule = scheduleTimer } = options;
  const overlap = options.overlap ?? createNoOverlapCheck();
  const elapsed = options.elapsedMs ?? elapsedMs;
  const tries = new Map<string, number>();
  const waiting = new Map<string, () => void>();
  /** Runs whose lock could not be read, and the way to call off asking again. */
  const unsure = new Map<string, () => void>();
  /** When a run's lock first could not be read, by a clock nobody can set. */
  const unsureSince = new Map<string, number>();
  /**
   * Runs known, by this daemon, to hold their lock now. A run that names a work item begins and
   * looks at steps only while it is here. After a restart it is empty until each lock is read.
   */
  const holding = new Set<string>();
  /** Start calls under way for a run that takes a lock, so the same call made twice is one. */
  const startingRuns = new Map<string, Promise<void>>();
  const listeners = new Set<(runId: string) => void>();
  const changed = (runId: string): void => {
    for (const listener of listeners) listener(runId);
  };
  const graphListeners = new Set<(graph: GraphSummary) => void>();
  const graphs = createGraphStore({
    home,
    actions: options.actions,
    onSaved(graph) {
      for (const listener of graphListeners) listener(graph);
    },
  });
  const recordStore = createRunRecordStore({ home, now });
  const queue = createStepQueue({
    places: placesInQueue,
    onProblem: (error) => {
      if (!closed) onProblem({ kind: "run-failed", runId: "", error });
    },
  });
  /** Every move goes through here, so whoever shows a run or waits for a turn hears of each one. */
  const records: RunRecordStore = {
    ...recordStore,
    async create(start) {
      await recordStore.create(start);
      changed(start.runId);
    },
    async append(runId, body) {
      const move = await recordStore.append(runId, body);
      changed(runId);
      if (!closed && (move.move === "finished" || move.move === "stop-made")) queue.recheck();
      return move;
    },
  };
  /** Runs that ended with no step left to stop. They have no place in the queue again. */
  const over = new Set<string>();
  /** Runs whose work-item claim has been confirmed released in this process. */
  const releasedClaims = new Set<string>();
  /**
   * What `hasBegun` said of a start when this daemon first saw it. A start this daemon makes is not
   * asked about again: the queue remembers who has the turn until the tie is written down.
   */
  const begunBefore = new Map<string, Promise<boolean>>();
  const clock = createRunClock({ schedule });
  let closed = false;
  const activeStorage = new Set<Promise<unknown>>();

  async function trackStorage<T>(work: Promise<T>): Promise<T> {
    activeStorage.add(work);
    try {
      return await work;
    } finally {
      activeStorage.delete(work);
    }
  }

  // The ports report to the driver, and the driver is built from the ports.
  let driver: RunDriver | null = null;
  const built = (): RunDriver => {
    if (!driver) throw new Error("The run driver is not ready.");
    return driver;
  };
  const report: RunReport = {
    finish: (...args) => built().finish(...args),
    trouble: (...args) => built().trouble(...args),
    briefReceived: (...args) => built().briefReceived(...args),
    answer: (...args) => built().answer(...args),
    stop: (...args) => built().stop(...args),
  };
  const facts: RunFacts = {
    loadGraph: (id, version) => graphs.load(id, version),
    readRunRecord: (runId) => records.read(runId),
    listRunStarts: () => records.listStarts(),
    async isOpen(runId, ticket) {
      const { start, moves } = await records.read(runId);
      const { open } = decide(await graphs.load(start.graph.id, start.graph.version), moves);
      return open.some((candidate) => sameTicket(candidate, ticket));
    },
    async threadOfStep(runId, stepName) {
      const { start, moves } = await records.read(runId);
      const graph = await graphs.load(start.graph.id, start.graph.version);
      const started = moves.findLast(
        (move) => move.move === "started" && stepAt(graph, move.ticket.place)?.name === stepName,
      );
      return started?.move === "started" ? threadOfLink(started.link) : null;
    },
    shownDifferently: changed,
    schedule: clock.schedule,
    whileGoing: clock.whileGoing,
    async limitEnd(runId, since, limitMs) {
      return whenGoneOnFor((await records.read(runId)).moves, since, limitMs);
    },
    async waitForTurn({ run, ticket, step }, signal) {
      const turn = turnNeededBy(step);
      if (!turn) return;
      const key = stepKey(run.runId, ticket);
      const request = { key, turn, isPaused: () => clock.isPaused(run.runId) };
      await queue.waitForTurn(request, signal);
    },
    advanceRun(runId) {
      if (closed) return;
      void built()
        .advance(runId)
        .catch((error: unknown) => failed(runId, error));
    },
    recoverRuns: (runIds) => recoverRunsList(runIds),
  };
  const outside = options.outside(report, records.stepDirectory, facts);
  async function recordedIssueItems(): Promise<WorkItem[]> {
    const { starts, damaged } = await records.listStarts();
    if (damaged.length) {
      throw new Error(
        `Run start records are damaged (${damaged.map((item) => item.runId).join(", ")}).`,
      );
    }
    const items: WorkItem[] = [];
    const nowMs = now().getTime();
    for (const start of starts) {
      if (start.workItem?.kind !== "issue" || releasedClaims.has(start.runId)) continue;
      try {
        const { moves } = await records.read(start.runId);
        const ended = moves.findLast((move) => move.move === "ended");
        if (!ended) {
          items.push(start.workItem);
          continue;
        }
        const endedAt = Date.parse(ended.at);
        // After a crash between writing "ended" and releasing the claim, keep protecting the
        // issue until recovery confirms release or the claim's TTL runs out.
        if (!Number.isFinite(endedAt) || nowMs - endedAt < CLAIM_TTL_MS) {
          items.push(start.workItem);
        }
      } catch {
        // A damaged move log may still have a live claim on GitHub, so keep Lean off it.
        items.push(start.workItem);
      }
    }
    return items;
  }
  const hostClaims = createHostWorkClaims({
    claimsFor: options.claimsFor ?? (() => null),
    isLeanOn: options.isLeanOn ?? (() => false),
    now,
    recordedIssueItems,
    isClosing: () => closed,
  });
  const locks = createRunLocks({
    claimsFor: hostClaims.claimsFor,
    now,
    elapsedMs: elapsed,
    onLost(claim) {
      holding.delete(claim.runId);
      // The move is what ends the run. Should it not be written, the next recovery reads the
      // claim again and writes it then.
      built()
        .loseClaim(claim.runId)
        .catch((error: unknown) => failed(claim.runId, error));
    },
    onSureAgain({ runId }) {
      if (closed || !holding.has(runId)) return;
      recoverRun(runId).catch((error: unknown) => failed(runId, error));
    },
    onProblem: (claim, error) => onProblem({ kind: "claim-problem", runId: claim.runId, error }),
  });
  const ports = createRunPorts({
    loadGraph: (id, version) => graphs.load(id, version),
    doers: outside.doers,
    action: outside.action,
    questions: outside.questions,
  });
  driver = createRunDriver({
    store: records,
    ports: {
      ...ports,
      async runEnded(run, end) {
        try {
          await ports.runEnded(run, end);
        } finally {
          // Given back whatever else failed, and again after a restart: a lock already given
          // back stays so. An ended run must never go on renewing.
          holding.delete(run.runId);
          clock.setPaused(run.runId, false);
          const claim = claimOf(run);
          if (claim) {
            await locks.release(claim);
            releasedClaims.add(run.runId);
          }
        }
      },
    },
    onError: (runId, error) => failed(runId, error),
    mayWork(run) {
      if (closed) return false;
      if (options.mayWork && !options.mayWork(run)) return false;
      const claim = claimOf(run);
      return !claim || (holding.has(run.runId) && locks.isSure(claim));
    },
    onPauseChange(runId, paused) {
      clock.setPaused(runId, paused);
      // Others may go before a run that is paused, and one that goes on may have its turn.
      if (!closed) queue.recheck();
    },
  });
  const runs = driver;

  /**
   * A move is on disk and what follows from it could not be made: a question not asked, a step
   * not stopped. Nothing else would make it again before the next daemon start, so the run would
   * sit waiting for an answer nobody was asked for.
   */
  function failed(runId: string, error: unknown): void {
    if (closed) return;
    onProblem({ kind: "run-failed", runId, error });
    const tried = tries.get(runId) ?? 0;
    if (!runId || waiting.has(runId) || tried >= TRY_AGAIN_AFTER_MS.length) return;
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
    if (closed) return;
    await recoverRun(runId);
    if (closed) return;
    await runs.settled(runId);
    if (closed) return;
    if (tries.get(runId) === tried && !waiting.has(runId)) tries.delete(runId);
  }

  /** Takes the lock a run needs before it starts. Returns why not, or null once it is held. */
  async function takeClaim(claim: RunClaim, files: string[]): Promise<string | null> {
    try {
      // Asked first, so a run that would wait takes no lock. It is advice: two runs that ask at
      // the same moment can both be told nothing overlaps.
      const clash = files.length ? await overlap.check({ item: claim.item, files }) : null;
      if (clash?.kind === "overlap") {
        return `Other work under way plans to change the same files: ${clash.files.join(", ")}.`;
      }
      const verdict = await locks.take(claim);
      if (verdict.kind === "taken") {
        if (!closed) holding.add(claim.runId);
        return null;
      }
      if (verdict.kind === "refused") return verdict.reason;
      return "Another run, or another Host, is already at work on this.";
    } catch (error) {
      // Not known is not held: nothing starts on a lock that may be somebody else's.
      return `The lock on this work could not be taken: ${messageOf(error)}`;
    }
  }

  /** Every open start of every run on this Host that needs a turn, as the records have it now. */
  async function placesInQueue(): Promise<PlaceInQueue[]> {
    if (closed) return [];
    const { runs: known } = await trackStorage(records.list());
    if (closed) return [];
    const places = await Promise.all(known.filter((runId) => !over.has(runId)).map(placesOf));
    if (closed) return [];
    return places.flat();
  }

  /** Null for a run that can never carry on. It is reported when the daemon starts. */
  async function readKnown(runId: string): Promise<{ graph: SavedGraph; moves: Move[] } | null> {
    if (closed) return null;
    try {
      const { start, moves } = await trackStorage(records.read(runId));
      if (closed) return null;
      return {
        graph: await trackStorage(graphs.load(start.graph.id, start.graph.version)),
        moves,
      };
    } catch (error) {
      if (closed || CANNOT_CARRY_ON.some((kind) => error instanceof kind)) return null;
      throw error;
    }
  }

  async function placesOf(runId: string): Promise<PlaceInQueue[]> {
    if (closed) return [];
    const found = await readKnown(runId);
    // A turn that such a run kept would never be free again.
    if (closed || !found) return [];
    const { graph, moves } = found;
    const { open, ended } = decide(graph, moves);
    // A thread whose stop is not made yet may still be at work.
    const stopping = stopsOwed(moves).map(({ ticket }) => ticket);
    if (ended !== null && !stopping.length) {
      over.add(runId);
      return [];
    }
    const places = [...(ended === null ? open : []), ...stopping].map(async (ticket) => {
      const step = stepAt(graph, ticket.place);
      const turn = step && turnNeededBy(step);
      const start = moves.find(
        (move) => move.move === "about-to-start" && sameTicket(move.ticket, ticket),
      );
      if (!turn || !start) return [];
      const begun =
        stopping.includes(ticket) ||
        linkOf(moves, ticket) !== null ||
        (await hadBegun(runId, ticket, step));
      return [
        { key: stepKey(runId, ticket), turn, since: start.at, begun, paused: isPaused(moves) },
      ];
    });
    return (await Promise.all(places)).flat();
  }

  function hadBegun(runId: string, ticket: Ticket, step: GraphStep): Promise<boolean> {
    const key = stepKey(runId, ticket);
    const known = begunBefore.get(key);
    if (known) return known;
    const asked = outside.hasBegun(runId, ticket, step);
    begunBefore.set(key, asked);
    // Not known is neither yes nor no, so it is asked again. Nobody gets a turn meanwhile.
    asked.catch(() => begunBefore.delete(key));
    return asked;
  }

  /**
   * The step a thread may finish. A thread made for a step finishes that one. Any other thread says
   * which step it means: it may be lent to one run after another, and a call can come late.
   */
  async function stepToFinish(
    { agentId, labels }: StepThread,
    named: string | null,
  ): Promise<{ runId: string; ticket: Ticket } | { refusal: string }> {
    const runId = labels[GRAPH_RUN_LABEL];
    const ticket = ticketOfLabel(labels[GRAPH_TICKET_LABEL]);
    if (runId && ticket) {
      const isOwn = named === null || named === stepKey(runId, ticket);
      return isOwn ? { runId, ticket } : { refusal: "This thread was made for another step." };
    }
    if (named === null) {
      return {
        refusal:
          "This thread was not made for a step. If a run asked it to do one, give the step id from that brief.",
      };
    }
    const asked = stepOfKey(named);
    if (!asked) return { refusal: `"${named}" is not a step id. Copy it from the brief.` };
    await outside.noticeBriefs(agentId);
    const found = await readKnown(asked.runId);
    const doer = found && stepAt(found.graph, asked.ticket.place)?.doer;
    if (!found || doer?.by !== "existing-thread" || doer.thread !== agentId) {
      return { refusal: "No run asked this thread to do that step." };
    }
    if (isBriefed(found.moves, asked.ticket)) return asked;
    return {
      refusal: "Vorteo has not seen the brief of that step reach this thread yet. Try again soon.",
    };
  }

  async function readRun(runId: string) {
    try {
      return await records.read(runId);
    } catch (error) {
      if (error instanceof RunNotFoundError) return null;
      throw error;
    }
  }

  async function recoverRunsList(runIds: readonly string[]): Promise<void> {
    await Promise.all(
      runIds.map(async (runId) => {
        if (closed) return;
        try {
          await recoverRun(runId);
        } catch (error) {
          if (!closed) failed(runId, error);
        }
      }),
    );
  }

  async function recoverRun(runId: string): Promise<void> {
    if (closed) return;
    const record = await trackStorage(records.read(runId));
    if (closed) return;
    const graph = await trackStorage(
      graphs.load(record.start.graph.id, record.start.graph.version),
    );
    if (closed) return;
    const { ended } = decide(graph, record.moves);
    if (ended !== null) {
      const endedAt = record.moves.findLast((move) => move.move === "ended")?.at;
      const age = endedAt ? now().getTime() - Date.parse(endedAt) : 0;
      // A step still to be stopped is stopped however long ago the run ended.
      if (age > CLOSE_AGAIN_FOR_MS && !stopsOwed(record.moves).length) return;
    } else {
      const claim = claimOf(record.start);
      const lost = record.moves.some((move) => move.move === "claim-lost");
      if (claim && !lost) {
        await confirmClaim(claim);
        if (closed) return;
      }
    }
    if (closed) return;
    await runs.recover(runId);
  }

  /**
   * Finds out whether the run still holds its lock before it carries on. Held: it is renewed from
   * here on. Lost: the run ends. Not known, as when GitHub does not answer: the run begins no
   * step and looks at none, and this asks again until it knows. Once it has not known for as long
   * as a claim lasts, nothing can have renewed the claim, so it has run out and the run ends.
   */
  async function confirmClaim(claim: RunClaim): Promise<void> {
    const { runId } = claim;
    if (holding.has(runId)) return;
    let held: boolean;
    try {
      held = await locks.resume(claim);
    } catch (error) {
      onProblem({ kind: "claim-problem", runId, error });
      const since = unsureSince.get(runId) ?? elapsed();
      unsureSince.set(runId, since);
      if (elapsed() - since >= CLAIM_TTL_MS) {
        unsureSince.delete(runId);
        await runs.loseClaim(runId);
        return;
      }
      if (closed || unsure.has(runId)) return;
      unsure.set(
        runId,
        schedule(ASK_CLAIM_AGAIN_MS, () => {
          unsure.delete(runId);
          if (closed) return;
          recoverRun(runId).catch((again: unknown) => failed(runId, again));
        }),
      );
      return;
    }
    unsureSince.delete(runId);
    if (held) holding.add(runId);
    else await runs.loseClaim(runId);
  }

  async function startUnclaimed(start: RunStart): Promise<StartRunVerdict> {
    if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
    try {
      await runs.start(start);
    } catch (error) {
      if (error instanceof RunAlreadyExistsError) return { kind: "already", runId: start.runId };
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      throw error;
    }
    return { kind: "started", runId: start.runId, graphVersion: start.graph.version };
  }

  async function takeAndStart(start: RunStart, claim: RunClaim): Promise<StartRunVerdict> {
    const { runId } = claim;
    if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
    // Before the lock is asked for: a repeated call must not take a lock for a run that ended.
    if (await runExists(runId)) return { kind: "already", runId };
    if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
    const refusal = await takeClaim(claim, start.expectedFiles ?? []);
    if (refusal) return { kind: "refused", reason: refusal };
    if (closed) {
      // Shutdown gives nothing back so a replacement service retrying this runKey retains the claim.
      holding.delete(runId);
      return { kind: "refused", reason: SHUTTING_DOWN };
    }
    try {
      await runs.start(start);
    } catch (error) {
      if (closed) {
        holding.delete(runId);
        return { kind: "refused", reason: SHUTTING_DOWN };
      }
      // Only keep the claim if the existing live run actually owns this exact work item.
      const live =
        error instanceof RunAlreadyExistsError && (await isLiveWithClaim(runId, claim.item));
      if (!live) {
        holding.delete(runId);
        await locks.release(claim).catch((problem: unknown) => {
          if (!closed) onProblem({ kind: "claim-problem", runId, error: problem });
        });
      }
      if (error instanceof RunAlreadyExistsError) return { kind: "already", runId };
      throw error;
    }
    return { kind: "started", runId, graphVersion: start.graph.version };
  }

  /** True also for a record that cannot be read: a run was made under this id. */
  async function runExists(runId: string): Promise<boolean> {
    try {
      await records.read(runId);
      return true;
    } catch (error) {
      return !(error instanceof RunNotFoundError);
    }
  }

  /** What there is to show of a run, or its summary when it is damaged. */
  async function openToShow(start: RunStart): Promise<RunToShow | GraphRunSummary> {
    const { runId } = start;
    let moves: Move[];
    try {
      ({ moves } = await records.read(runId));
    } catch (error) {
      if (!(error instanceof RunRecordDamagedError)) throw error;
      return damagedRun({ runId, start }, error.problem);
    }
    try {
      const graph = await graphs.load(start.graph.id, start.graph.version);
      const run = { graph, start, moves, live: outside.live ?? NOTHING_LIVE };
      // A record that does not fit its graph fails here, and must not take the list with it.
      summaryOfRun(run);
      return run;
    } catch (error) {
      onProblem({ kind: "run-failed", runId, error });
      return damagedRun({ runId, start }, "graph-unreadable");
    }
  }

  /** The same, by the run's id. Null when there is no such run. */
  async function openRun(runId: string): Promise<RunToShow | GraphRunSummary | null> {
    let start: RunStart;
    try {
      start = await records.readStart(runId);
    } catch (error) {
      if (error instanceof RunNotFoundError) return null;
      if (!(error instanceof RunRecordDamagedError)) throw error;
      return damagedRun({ runId, start: null }, error.problem);
    }
    return openToShow(start);
  }

  /** Whether the run can be read, has not ended, and owns this exact work item. */
  async function isLiveWithClaim(runId: string, item: WorkItem): Promise<boolean> {
    try {
      const { start, moves } = await records.read(runId);
      if (!start.workItem || workItemKey(start.workItem) !== workItemKey(item)) return false;
      return decide(await graphs.load(start.graph.id, start.graph.version), moves).ended === null;
    } catch {
      return false;
    }
  }

  /** Why this caller may not control (pause, resume, or stop) the run. Null when it may. */
  async function whyNotControl(
    runId: string,
    by: PressedBy,
    action: "pause or resume" | "stop",
  ): Promise<string | null> {
    if (closed) return SHUTTING_DOWN;
    const record = await readRun(runId);
    if (by.kind === "thread" && (!record || starterAgentIdOf(record.start) !== by.agentId)) {
      return `Only the thread that started a run can ${action} it.`;
    }
    if (by.kind === "service" && (!record || starterServiceOf(record.start) !== by.service)) {
      return `Only the service that started a run can ${action} it.`;
    }
    return record ? null : "This run no longer exists.";
  }

  /** Every start for the same run id runs one at a time, whether or not it names a work item. */
  function launchRun(start: RunStart): Promise<StartRunVerdict> {
    const { runId } = start;
    const previous = startingRuns.get(runId) ?? Promise.resolve();
    const work = previous.then(() =>
      start.workItem ? takeAndStart(start, { runId, item: start.workItem }) : startUnclaimed(start),
    );
    const tail = work.then(
      () => undefined,
      () => undefined,
    );
    startingRuns.set(runId, tail);
    void tail.then(() => {
      if (startingRuns.get(runId) === tail) startingRuns.delete(runId);
      return undefined;
    });
    return work;
  }

  return {
    async saveGraph(draft) {
      return graphs.save(draft);
    },

    graphs,

    onGraphSaved(listener) {
      graphListeners.add(listener);
      return () => graphListeners.delete(listener);
    },

    async graphStatistics(graphId) {
      // Without a newest version that can be read, the steps come in the order they ran.
      const newest = await graphs.latest(graphId).catch(() => null);
      const count = countRuns(newest);
      const { starts } = await records.listStarts();
      // One at a time, as in the list, and none is kept once it is counted.
      for (const start of starts) {
        if (start.graph.id === graphId) count.add(await openToShow(start));
      }
      return count.total();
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
      const reason = whyNotStart(graph, {
        hasStarterThread: true,
        runsCommandsFreely: input.callerRunsCommandsFreely,
        maySendMessages: input.callerMaySendMessages,
        workItem: input.workItem,
        expectedFiles: input.expectedFiles,
      });
      if (reason) return { kind: "refused", reason };
      const runId = runIdFor(callerAgentId, runKey);
      // Planned files are kept only with a work item. A run without one is stored exactly as
      // before, so an older daemon can still read it.
      const { workItem, expectedFiles = [] } = input;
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
        ...(workItem ? { workItem } : {}),
        ...(workItem && expectedFiles.length ? { expectedFiles } : {}),
      };
      return launchRun(start);
    },

    async startServiceRun(input) {
      const service = input.service.trim();
      const { graphId, graphVersion, request, runKey, workItem } = input;
      const expectedFiles = input.expectedFiles ?? [];
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      if (!service || service.length > 120) {
        return { kind: "refused", reason: "Name the daemon service that owns this run." };
      }
      if (!runKey.trim()) return { kind: "refused", reason: "Give the run a key." };
      const questionAgentId = input.questionAgentId?.trim();
      if (input.questionAgentId !== undefined && !questionAgentId) {
        return {
          kind: "refused",
          reason: "Give a valid thread id for owner questions, or omit it.",
        };
      }
      const checkedDir = await resolveServiceDirectory(input.directory, input.allowedRootDirectory);
      if (!checkedDir.ok) return { kind: "refused", reason: checkedDir.reason };
      const graph = await graphs.load(graphId, graphVersion).catch(() => null);
      if (!graph) {
        return {
          kind: "refused",
          reason: `No graph is saved as "${graphId}" version ${graphVersion}.`,
        };
      }
      const reason = whyNotStart(graph, {
        hasStarterThread: false,
        runsCommandsFreely: input.runsCommandsFreely === true,
        maySendMessages: false,
        allowBuiltInActions: input.allowBuiltInActions === true && outside.action !== undefined,
        workItem,
        expectedFiles,
      });
      if (reason) return { kind: "refused", reason };
      const start: RunStart = {
        format: 1,
        runId: runIdForService(service, runKey),
        startedAt: now().toISOString(),
        request,
        directory: checkedDir.directory,
        fromCommit: null,
        startedBy: {
          kind: "service",
          service,
          ...(questionAgentId ? { questionAgentId } : {}),
        },
        inner: null,
        graph: { id: graph.id, version: graph.version },
        spendingLimitTokens: graph.spendingLimitTokens,
        ...(workItem ? { workItem } : {}),
        ...(workItem && expectedFiles.length ? { expectedFiles } : {}),
      };
      return launchRun(start);
    },

    async viewRun(runId, caller) {
      const record = await readRun(runId);
      if (!record) return null;
      const startedIt = starterAgentIdOf(record.start) === caller.agentId;
      // The record must know the thread. A label alone is not enough to look at a run.
      const doesAStep = record.moves.some(
        (move) => move.move === "started" && threadOfLink(move.link) === caller.agentId,
      );
      if (!startedIt && !doesAStep) return null;
      const { start, moves } = record;
      const graph = await graphs.load(start.graph.id, start.graph.version);
      const { ended, open } = decide(graph, moves);
      const places = open.length ? await placesInQueue() : [];
      return {
        runId,
        graph: start.graph,
        request: start.request,
        ended,
        paused: isPaused(moves),
        stopPressed: moves.some((move) => move.move === "stop-pressed"),
        atWork: open.map((ticket) => {
          const link = linkOf(moves, ticket);
          return {
            step: stepAt(graph, ticket.place)?.name ?? ticket.place,
            ticket,
            link,
            waitsBehind: link ? 0 : placesAhead(places, stepKey(runId, ticket)).length,
            isQueued: link?.kind === "queue" && !isBriefed(moves, ticket),
          };
        }),
        waitingForYou: openQuestionPlaces(moves).map((place) => ({
          place,
          step: stepAt(graph, place)?.name ?? null,
        })),
        moves: moves.length,
      };
    },

    async stopRun(runId, by) {
      const reason = await whyNotControl(runId, by, "stop");
      if (reason) return { kind: "refused", reason };
      await runs.stop(runId, by);
      return { kind: "stopping" };
    },

    async listRuns(limit) {
      const { starts, damaged } = await records.listStarts();
      const newestFirst = starts.toSorted((left, right) =>
        right.startedAt.localeCompare(left.startedAt),
      );
      const listed: GraphRunSummary[] = [];
      let truncated = false;
      // One at a time: a long list of records must not take every file handle of the daemon.
      for (const start of newestFirst) {
        const shown = await openToShow(start);
        const summary = "state" in shown ? shown : summaryOfRun(shown);
        if (summary.state === "ended" && listed.length >= limit) truncated = true;
        else listed.push(summary);
      }
      const unreadable = damaged.map(({ runId, problem }) =>
        damagedRun({ runId, start: null }, problem),
      );
      return { runs: [...listed, ...unreadable], truncated };
    },

    async showRun(runId) {
      const shown = await openRun(runId);
      if (!shown) return null;
      return "state" in shown ? { ...shown, nodes: [] } : detailOfRun(shown);
    },

    async summarizeRun(runId) {
      const shown = await openRun(runId);
      return shown && !("state" in shown) ? summaryOfRun(shown) : shown;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async pauseRun(runId, by) {
      const reason = await whyNotControl(runId, by, "pause or resume");
      return reason ? { kind: "refused", reason } : runs.pause(runId, by);
    },

    async resumeRun(runId, by, condition) {
      const reason = await whyNotControl(runId, by, "pause or resume");
      return reason ? { kind: "refused", reason } : runs.resume(runId, by, condition);
    },

    async finishStep(thread, finish) {
      if (closed) return { kind: "refused", reason: SHUTTING_DOWN };
      const step = await stepToFinish(thread, finish.step);
      if ("refusal" in step) return { kind: "refused", reason: step.refusal };
      const { runId, ticket } = step;
      const record = await readRun(runId);
      if (!record) return { kind: "refused", reason: "The run of this step no longer exists." };
      // The labels are the daemon's own. The record must agree with them once it knows the thread.
      const link = linkOf(record.moves, ticket);
      if (link && threadOfLink(link) !== thread.agentId) {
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

    guardLeanTurnOn: hostClaims.guardLeanTurnOn,

    heldWorkItems: hostClaims.heldWorkItems,

    async recover() {
      if (closed) return;
      try {
        const { runs: runIds, damaged } = await trackStorage(records.list());
        if (closed) return;
        for (const { runId, problem } of damaged) {
          if (closed) return;
          onProblem({ kind: "run-damaged", runId, problem });
        }
        await recoverRunsList(runIds);
      } catch (error) {
        if (!closed) onProblem({ kind: "run-failed", runId: "", error });
      }
    },

    async close() {
      closed = true;
      for (const callOff of [...waiting.values(), ...unsure.values()]) callOff();
      holding.clear();
      waiting.clear();
      unsure.clear();
      await outside.close();
      // Stop further background advance rounds and drain in-flight store/graph reads and turns
      // without waiting on hung external ports.
      await runs.close();
      for (let pending = [...activeStorage]; pending.length > 0; pending = [...activeStorage]) {
        await Promise.allSettled(pending);
      }
      await runs.close();
      // Stops renewing and gives nothing back, so the next daemon finds the locks still held.
      // It waits for calls under way, and a remote that never answers must not hold up a shutdown.
      await Promise.race([locks.close(), shutdownLimit()]);
    },
  };
}

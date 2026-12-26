import { stepKey, stepLabels, stepMessageId } from "../daemon/labels.js";
import type { RunDriver, StepToCheck, StepToStart, StepToStop } from "../engine/driver.js";
import type { StepDoer } from "../graph/schema.js";
import { starterAgentIdOf, starterServiceOf, type StepLink, type Ticket } from "../record/moves.js";
import { stepBrief, stepReminder } from "./agent-step-brief.js";
import type { RunClock } from "./run-clock.js";

/**
 * Does a step with an agent thread. The thread carries the run and the ticket as labels, so a
 * start made twice finds the thread it made the first time.
 */

export interface ThreadToCreate {
  /** Null when an internal daemon service started the run without a calling thread. */
  parentAgentId: string | null;
  profileId: string;
  title: string;
  directory: string;
  labels: Record<string, string>;
  /** The thread must not start on this account. */
  avoidProvider: string | null;
}

export interface CreatedThread {
  agentId: string;
  provider: string;
}

export interface ThreadMessage {
  agentId: string;
  /** The thread the message comes from: the one that started the run. */
  fromAgentId: string;
  /** A second message with the same id is not given to the thread. */
  messageId: string;
  text: string;
}

export type Delivery = "sent" | "already" | "busy";

export type ThreadState =
  | { kind: "idle" }
  | { kind: "busy" }
  /** At rest for a reason that is not the thread's own, and that ends by itself or by the owner. */
  | { kind: "held"; why: string }
  /** Archived or deleted. */
  | { kind: "gone" };

/** "stopped" means that somebody stopped the turn, not that the thread ended it. */
export type TurnEnd = "ended" | "stopped";

/**
 * The threads of the daemon. `createThread` and `deliver` throw `NoRoomYetError` when the daemon
 * refuses only for now, and any other error when asking again would not help.
 */
export interface ThreadHost {
  findThread(labels: Record<string, string>): Promise<CreatedThread | null>;
  /** Makes a thread that has been told nothing yet. */
  createThread(thread: ThreadToCreate): Promise<CreatedThread>;
  /**
   * Returns once the thread's turn has begun, so a message the provider refused throws. An abort
   * that lands before the message is given to the thread wins, and throws the signal's reason.
   */
  deliver(message: ThreadMessage, signal: AbortSignal): Promise<Delivery>;
  /** Does nothing for a thread that is at rest, not loaded or gone. */
  stopTurn(agentId: string): Promise<void>;
  look(agentId: string): Promise<ThreadState>;
  watch(agentId: string, onTurnEnd: (end: TurnEnd) => void): () => void;
}

export class NoRoomYetError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoRoomYetError";
  }
}

export class UnsupportedDoerError extends Error {
  constructor(
    readonly stepName: string,
    reason: string,
  ) {
    super(`The step "${stepName}" cannot be done yet: ${reason}`);
    this.name = "UnsupportedDoerError";
  }
}

export class SharedAccountError extends Error {
  constructor(
    readonly stepName: string,
    readonly otherStep: string,
  ) {
    super(`The step "${stepName}" must not share an account with "${otherStep}", but it would.`);
    this.name = "SharedAccountError";
  }
}

export class UnknownAccountError extends Error {
  constructor(
    readonly stepName: string,
    readonly otherStep: string,
  ) {
    super(
      `The step "${stepName}" must not share an account with "${otherStep}", but the account that did "${otherStep}" is not known.`,
    );
    this.name = "UnknownAccountError";
  }
}

class StepStoppedError extends Error {
  constructor() {
    super("The step was stopped before it began.");
    this.name = "StepStoppedError";
  }
}

/** What a restarted step was given, so its brief can be written again word for word. */
export type AgentStepToCheck = StepToCheck & Pick<StepToStart, "given">;

export interface AgentStepOptions {
  host: ThreadHost;
  report: Pick<RunDriver, "trouble">;
  isOpen(runId: string, ticket: Ticket): Promise<boolean>;
  /** The account that did the step of that name. Null when no thread did it in this run. */
  accountOfStep(runId: string, stepName: string): Promise<string | null>;
  /** Resolves once the step may begin: at once, unless its profile does one step at a time. */
  waitForTurn(input: StepToStart, signal: AbortSignal): Promise<void>;
  onError(runId: string, error: unknown): void;
  /** Stands still while the run is paused, and so do the waits, looks and limits below. */
  schedule: RunClock["schedule"];
  /** Holds back a reminder that was on its way when the run was paused. */
  whileGoing: RunClock["whileGoing"];
  /** A step began or stopped waiting for room. No move is written for that. */
  onWaiting?: (runId: string) => void;
}

export interface AgentStepPort {
  /** Whether the step was refused a thread for now and will be tried again. */
  isWaitingForRoom(runId: string, ticket: Ticket): boolean;
  start(input: StepToStart): Promise<StepLink>;
  stop(input: StepToStop): Promise<void>;
  check(input: AgentStepToCheck): Promise<void>;
  /** Before a shutdown. Threads go on or not as the daemon decides; nothing more is reported. */
  close(): void;
}

type AgentProfileDoer = Extract<StepDoer, { by: "agent-profile" }>;

interface Beginning {
  link: Promise<StepLink>;
  /** Resolves when the attempt is over, however it went. */
  over: Promise<void>;
  stopped: AbortController;
}

interface WatchedStep {
  key: string;
  input: StepToStart;
  agentId: string;
  briefed: boolean;
  reminders: number;
  /** One look at a time, so two events cannot send two reminders. */
  looking: Promise<void>;
  cancelLook: () => void;
  cancelLimit: () => void;
  unwatch: () => void;
  /** Aborted once nobody waits for this thread, so a message on its way to it is not given. */
  released: AbortController;
}

const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 5 * 60_000;
/** A hold is written, or a queued message starts the next turn, just after a turn ends. */
const AFTER_TURN_MS = 5_000;
/** Lets the daemon carry on interrupted turns by itself before a step is looked at. */
const AFTER_RESTART_MS = 30_000;
/** A turn that ended while nobody listened, or a hold that ended without a turn, is found here. */
const LOOK_AGAIN_MS = 5 * 60_000;
const MOST_REMINDERS = 2;
/** How long a step waits for room when it has no time limit of its own. */
const LONGEST_WAIT_MINUTES = 60;

function messageId({ run, ticket }: StepToStart, part: string): string {
  return stepMessageId(run.runId, ticket, part);
}

function linkTo(agentId: string): StepLink {
  return { kind: "thread", agentId };
}

function agentDoer({ step }: StepToStart): AgentProfileDoer {
  const { doer, name } = step;
  if (doer.by !== "agent-profile") {
    throw new UnsupportedDoerError(name, "only a step done by an agent profile gets a thread.");
  }
  return doer;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createAgentStepPort({
  host,
  report,
  isOpen,
  accountOfStep,
  waitForTurn,
  onError,
  schedule,
  whileGoing,
  onWaiting,
}: AgentStepOptions): AgentStepPort {
  const beginnings = new Map<string, Beginning>();
  const waitingForRoom = new Set<string>();
  const watched = new Map<string, WatchedStep>();
  const closing = new AbortController();

  function pause(runId: string, delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const cancel = schedule(delayMs, wake, runId);
      function wake() {
        cancel();
        signal.removeEventListener("abort", wake);
        resolve();
      }
      signal.addEventListener("abort", wake, { once: true });
      if (signal.aborted) wake();
    });
  }

  function setWaiting({ run, ticket }: StepToStart, isWaiting: boolean): void {
    const key = stepKey(run.runId, ticket);
    if (waitingForRoom.has(key) === isWaiting) return;
    if (isWaiting) waitingForRoom.add(key);
    else waitingForRoom.delete(key);
    onWaiting?.(run.runId);
  }

  /** Waiting is not failing: a refusal for now is tried again, until `overdue` aborts. */
  async function whenRoom<T>(
    input: StepToStart,
    signal: AbortSignal,
    overdue: AbortSignal,
    action: () => Promise<T>,
  ): Promise<T> {
    const waiting = AbortSignal.any([signal, overdue]);
    let refusal: unknown = null;
    for (let delayMs = FIRST_RETRY_MS; ; delayMs = Math.min(delayMs * 2, LONGEST_RETRY_MS)) {
      signal.throwIfAborted();
      // Nothing is tried once the wait is over. The last refusal says what the step waited for.
      if (overdue.aborted) throw refusal ?? overdue.reason;
      try {
        return await action();
      } catch (error) {
        if (!(error instanceof NoRoomYetError) || overdue.aborted) throw error;
        refusal = error;
      }
      setWaiting(input, true);
      await pause(input.run.runId, delayMs, waiting);
    }
  }

  function deliver(
    { input, agentId, released }: WatchedStep,
    part: string,
    text: string,
    until: AbortSignal = released.signal,
  ) {
    const fromAgentId =
      starterAgentIdOf(input.run) ?? `service:${starterServiceOf(input.run) ?? "daemon"}`;
    const message = { agentId, fromAgentId, messageId: messageId(input, part), text };
    return host.deliver(message, until);
  }

  function release(entry: WatchedStep): void {
    entry.cancelLook();
    entry.cancelLimit();
    entry.unwatch();
    entry.released.abort(new StepStoppedError());
    if (watched.get(entry.key) === entry) watched.delete(entry.key);
  }

  function isWatched(entry: WatchedStep): boolean {
    return watched.get(entry.key) === entry;
  }

  async function giveUp(entry: WatchedStep, summary: string): Promise<void> {
    release(entry);
    await report.trouble(entry.input.run.runId, entry.input.ticket, "failed", summary);
  }

  async function remind(entry: WatchedStep, until: AbortSignal): Promise<Delivery> {
    if (!entry.briefed) {
      const delivery = await deliver(entry, "brief", stepBrief(entry.input), until);
      if (delivery === "busy") return delivery;
      entry.briefed = true;
      if (delivery === "sent") return delivery;
    }
    while (entry.reminders < MOST_REMINDERS) {
      const next = entry.reminders + 1;
      const text = stepReminder(entry.input, next === MOST_REMINDERS);
      const delivery = await deliver(entry, `reminder-${next}`, text, until);
      if (delivery === "busy") return delivery;
      entry.reminders = next;
      if (delivery === "sent") return delivery;
    }
    return "already";
  }

  async function nudge(entry: WatchedStep, paused: AbortSignal): Promise<void> {
    try {
      paused.throwIfAborted();
      const delivery = await remind(entry, AbortSignal.any([entry.released.signal, paused]));
      if (delivery !== "already") {
        lookIn(entry, LOOK_AGAIN_MS);
        return;
      }
      paused.throwIfAborted();
    } catch (error) {
      if (!isWatched(entry)) return;
      if (paused.aborted) {
        // Nothing is asked of the thread during a pause. This look waits for Resume, and a
        // reminder that did get through is found by its id and not given twice.
        lookIn(entry, AFTER_TURN_MS);
        return;
      }
      if (error instanceof NoRoomYetError) {
        lookIn(entry, LOOK_AGAIN_MS);
        return;
      }
      await giveUp(entry, `The thread could not be asked to finish: ${messageOf(error)}`);
      return;
    }
    if (!isWatched(entry)) return;
    await giveUp(entry, "The thread kept ending its turn without finishing the step.");
  }

  async function lookAt(entry: WatchedStep, paused: AbortSignal): Promise<void> {
    if (!isWatched(entry)) return;
    const { run, ticket } = entry.input;
    if (!(await isOpen(run.runId, ticket))) {
      release(entry);
      return;
    }
    const state = await host.look(entry.agentId);
    if (!isWatched(entry)) return;
    switch (state.kind) {
      case "busy":
      case "held":
        lookIn(entry, LOOK_AGAIN_MS);
        return;
      case "gone":
        await giveUp(entry, "The thread was archived or deleted before it finished the step.");
        return;
      case "idle":
        await nudge(entry, paused);
    }
  }

  function lookIn(entry: WatchedStep, delayMs: number): void {
    if (!isWatched(entry)) return;
    entry.cancelLook();
    const { runId } = entry.input.run;
    const look = () => {
      entry.looking = entry.looking
        .then(() => whileGoing(runId, (paused) => lookAt(entry, paused)))
        .catch((error: unknown) => {
          onError(runId, error);
          lookIn(entry, LOOK_AGAIN_MS);
        });
    };
    entry.cancelLook = schedule(delayMs, look, runId);
  }

  function watch(input: StepToStart, agentId: string): WatchedStep {
    const entry: WatchedStep = {
      key: stepKey(input.run.runId, input.ticket),
      input,
      agentId,
      briefed: false,
      reminders: 0,
      looking: Promise.resolve(),
      cancelLook: () => {},
      cancelLimit: () => {},
      unwatch: () => {},
      released: new AbortController(),
    };
    watched.set(entry.key, entry);
    entry.unwatch = host.watch(agentId, (end) => {
      // Somebody stopped this turn, so the thread stays at rest until it is given another one.
      if (end === "stopped") entry.cancelLook();
      else lookIn(entry, AFTER_TURN_MS);
    });
    return entry;
  }

  /**
   * Time spent waiting for room does not count, and neither does time the run was paused. After a
   * restart the limit starts from zero.
   */
  function limitTime(entry: WatchedStep): void {
    const { run, ticket, step } = entry.input;
    const minutes = step.timeLimitMinutes;
    if (minutes === null) return;
    const expire = () => {
      release(entry);
      report
        .trouble(run.runId, ticket, "timed out", `The step was not done in ${minutes} minutes.`)
        .catch((error: unknown) => onError(run.runId, error));
    };
    entry.cancelLimit = schedule(minutes * 60_000, expire, run.runId);
  }

  async function findOrCreate(
    input: StepToStart,
    signal: AbortSignal,
    overdue: AbortSignal,
  ): Promise<string> {
    const { run, ticket, step } = input;
    const { profile, otherAccountThan } = agentDoer(input);
    const labels = stepLabels(run.runId, ticket);
    const avoidProvider =
      otherAccountThan === null ? null : await accountOfStep(run.runId, otherAccountThan);
    if (otherAccountThan !== null && avoidProvider === null) {
      throw new UnknownAccountError(step.name, otherAccountThan);
    }
    return whenRoom(input, signal, overdue, async () => {
      const thread =
        (await host.findThread(labels)) ??
        (await host.createThread({
          parentAgentId: starterAgentIdOf(run),
          profileId: profile,
          title: step.name,
          directory: run.directory,
          labels,
          avoidProvider,
        }));
      // Also for a thread found again: a crash may have come before this was looked at.
      if (otherAccountThan !== null && thread.provider === avoidProvider) {
        throw new SharedAccountError(step.name, otherAccountThan);
      }
      return thread.agentId;
    });
  }

  async function begin(input: StepToStart, signal: AbortSignal): Promise<StepLink> {
    // Before the time a step may wait for room starts to run: the steps ahead take what they take.
    await waitForTurn(input, signal);
    const overdue = new AbortController();
    const minutes = input.step.timeLimitMinutes ?? LONGEST_WAIT_MINUTES;
    const giveUpWaiting = () => {
      overdue.abort(new Error(`The step waited ${minutes} minutes and could not begin.`));
    };
    const cancelWait = schedule(minutes * 60_000, giveUpWaiting, input.run.runId);
    try {
      return await beginBefore(overdue.signal, input, signal);
    } finally {
      cancelWait();
      setWaiting(input, false);
    }
  }

  async function beginBefore(
    overdue: AbortSignal,
    input: StepToStart,
    signal: AbortSignal,
  ): Promise<StepLink> {
    const agentId = await findOrCreate(input, signal, overdue);
    signal.throwIfAborted();
    const entry = watch(input, agentId);
    // The wait for room ends a brief still on its way, as a stop does: the host may be holding it
    // until the thread is carried on after a restart.
    const untilGiven = AbortSignal.any([entry.released.signal, overdue]);
    try {
      const delivery = await whenRoom(input, signal, overdue, async () => {
        const result = await deliver(entry, "brief", stepBrief(input), untilGiven);
        if (result === "busy") throw new NoRoomYetError("The thread is in the middle of a turn.");
        return result;
      });
      signal.throwIfAborted();
      // A brief the thread took just as the wait ran out: the step failed, so the catch below
      // stops the turn it began.
      if (overdue.aborted) throw overdue.reason;
      entry.briefed = true;
      // Briefed before a crash: its turn may have ended while nobody was listening.
      if (delivery === "already") lookIn(entry, AFTER_RESTART_MS);
      limitTime(entry);
      return linkTo(agentId);
    } catch (error) {
      release(entry);
      if (!closing.signal.aborted) {
        await host.stopTurn(agentId).catch((stopError: unknown) => {
          onError(input.run.runId, stopError);
        });
      }
      throw error;
    }
  }

  return {
    isWaitingForRoom: (runId, ticket) => waitingForRoom.has(stepKey(runId, ticket)),

    async start(input) {
      agentDoer(input);
      const key = stepKey(input.run.runId, input.ticket);
      const known = watched.get(key);
      const beginning = beginnings.get(key);
      if (beginning) return beginning.link;
      if (known) return linkTo(known.agentId);

      const stopped = new AbortController();
      const work = begin(input, AbortSignal.any([stopped.signal, closing.signal]));
      const link = work.catch((error: unknown) => {
        // A start cut short by a shutdown never settles. An error would be written down as a
        // failed step, and the next daemon would not make the start again.
        if (closing.signal.aborted) return new Promise<never>(() => {});
        throw error;
      });
      const over = work.then(
        () => undefined,
        () => undefined,
      );
      beginnings.set(key, { link, over, stopped });
      void over.then(() => beginnings.delete(key));
      return link;
    },

    async stop({ run, ticket, link }) {
      const key = stepKey(run.runId, ticket);
      const beginning = beginnings.get(key);
      beginning?.stopped.abort(new StepStoppedError());
      const entry = watched.get(key);
      if (entry) release(entry);
      await beginning?.over;
      // A reminder given just before the release has begun its turn by now, and is stopped below.
      await entry?.looking;
      const agentId =
        link?.kind === "thread"
          ? link.agentId
          : (await host.findThread(stepLabels(run.runId, ticket)))?.agentId;
      if (agentId) await host.stopTurn(agentId);
    },

    async check(input) {
      agentDoer(input);
      if (input.link.kind !== "thread") {
        throw new UnsupportedDoerError(input.step.name, "it is not tied to a thread.");
      }
      if (watched.has(stepKey(input.run.runId, input.ticket))) return;
      const entry = watch(input, input.link.agentId);
      limitTime(entry);
      lookIn(entry, AFTER_RESTART_MS);
    },

    close() {
      closing.abort();
      for (const entry of watched.values()) release(entry);
    },
  };
}

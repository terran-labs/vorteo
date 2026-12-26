import { stepKey, stepMessageId } from "../daemon/labels.js";
import type { RunDriver, StepToCheck, StepToStart, StepToStop } from "../engine/driver.js";
import { starterAgentIdOf, type RunStart, type StepLink, type Ticket } from "../record/moves.js";
import { borrowedBrief, borrowedStopNotice, stepReminder } from "./agent-step-brief.js";
import type { ThreadMessage, ThreadState, TurnEnd } from "./agent-step.js";
import type { RunClock } from "./run-clock.js";

/**
 * Has a step done by a thread that was there before the run and stays after it. The run only
 * borrows it: the brief waits behind whatever the thread has to do, and nothing here interrupts,
 * archives or re-labels it. What ties the thread to the step is the brief itself, whose id names
 * the run and the ticket, in the queue that the daemon keeps for the thread on disk.
 */

/** Where a message to a thread is. */
export type MessagePlace =
  /** In the thread's queue. */
  | "waiting"
  /** On its way from the queue to the thread. It may still come back to the queue. */
  | "sending"
  /** Sent, and the daemon does not know yet whether it arrived. It is in the queue until then. */
  | "unsure"
  /** Still in the queue, and the daemon does not send it again by itself. */
  | "failed"
  /** The thread has it. */
  | "given"
  | "absent";

export type ThreadChange = "queue" | TurnEnd;

export interface BorrowedThreadHost {
  /** Why a run that this other thread started may not borrow the thread. Null when it may. */
  whyNot(agentId: string, starterId: string): Promise<string | null>;
  /**
   * Puts the message behind all that waits for the thread, and says where it is now. A message
   * with the same id is put there only once. An abort that lands before the message is in the
   * queue wins, and throws the signal's reason.
   */
  queue(message: ThreadMessage, signal: AbortSignal): Promise<MessagePlace>;
  placeOf(agentId: string, messageId: string): Promise<MessagePlace>;
  /** Takes the message out of the queue. False when it is not there, or is being sent. */
  withdraw(agentId: string, messageId: string): Promise<boolean>;
  /** Tells the thread within its present turn if that turn takes messages, and after it if not. */
  tell(message: ThreadMessage): Promise<void>;
  look(agentId: string): Promise<ThreadState>;
  /** Hears of every change to the thread's queue and of the end of every turn. */
  watch(agentId: string, onChange: (what: ThreadChange) => void): () => void;
}

export interface BorrowedThreadOptions {
  host: BorrowedThreadHost;
  report: Pick<RunDriver, "trouble" | "briefReceived">;
  isOpen(runId: string, ticket: Ticket): Promise<boolean>;
  /** Resolves once no other step has the thread and the run is not paused. */
  waitForTurn(input: StepToStart, signal: AbortSignal): Promise<void>;
  onError(runId: string, error: unknown): void;
  /** Stands still while the run is paused, and so do the looks and the limit below. */
  schedule: RunClock["schedule"];
  /** Holds back a brief or a reminder that was on its way when the run was paused. */
  whileGoing: RunClock["whileGoing"];
}

export interface BorrowedThreadPort {
  start(input: StepToStart): Promise<StepLink>;
  stop(input: StepToStop): Promise<void>;
  check(input: StepToCheck): Promise<void>;
  /** Writes down which briefs the thread has been given by now. */
  noticeBriefs(agentId: string): Promise<void>;
  /** Before a shutdown. The queue is on disk, so a brief that waits goes on waiting. */
  close(): void;
}

interface LentThread {
  key: string;
  input: StepToStart;
  agentId: string;
  isBriefed: boolean;
  /** Aborted while nothing may be asked of the thread: somebody stopped it, or the step is over. */
  asking: AbortController;
  /** One look at a time, so two events cannot send two reminders. */
  looking: Promise<void>;
  cancelLook: () => void;
  cancelLimit: () => void;
  unwatch: () => void;
}

/** The queue may give the thread its next message just after a turn ends. */
const AFTER_TURN_MS = 5_000;
/** Lets the daemon carry on interrupted turns by itself before a thread is looked at. */
const AFTER_RESTART_MS = 30_000;
/** A change nobody heard of, or a hold that ended without a turn, is found here. */
const LOOK_AGAIN_MS = 5 * 60_000;
const REMINDERS = ["reminder-1", "reminder-2"];

class StepCalledOffError extends Error {
  constructor() {
    super("The step was called off before its brief was sent.");
    this.name = "StepCalledOffError";
  }
}

class ThreadStoppedError extends Error {
  constructor() {
    super("Somebody stopped the thread.");
    this.name = "ThreadStoppedError";
  }
}

function threadOf({ step }: Pick<StepToStart, "step">): string {
  if (step.doer.by === "existing-thread") return step.doer.thread;
  throw new Error(`The step "${step.name}" names no existing thread.`);
}

function starterOf(run: RunStart): string {
  const starter = starterAgentIdOf(run);
  if (!starter) {
    throw new Error(
      "A service-owned run has no starting thread and cannot borrow an existing thread.",
    );
  }
  return starter;
}

function messageId({ run, ticket }: Pick<StepToStart, "run" | "ticket">, part: string): string {
  return stepMessageId(run.runId, ticket, part);
}

function isStopped(state: ThreadState): boolean {
  return state.kind === "held" && state.why === "stopped";
}

export function createBorrowedThreadPort({
  host,
  report,
  isOpen,
  waitForTurn,
  onError,
  schedule,
  whileGoing,
}: BorrowedThreadOptions): BorrowedThreadPort {
  const beginnings = new Map<string, AbortController>();
  const lent = new Map<string, LentThread>();
  const keepingOut = new Set<() => void>();
  const closing = new AbortController();

  function isWatched(entry: LentThread): boolean {
    return lent.get(entry.key) === entry;
  }

  function release(entry: LentThread): void {
    entry.asking.abort(new StepCalledOffError());
    entry.cancelLook();
    entry.cancelLimit();
    entry.unwatch();
    if (isWatched(entry)) lent.delete(entry.key);
  }

  /** Where the message is once it is not on its way. While it is, it may come back. */
  async function placeAtRest(agentId: string, id: string): Promise<MessagePlace> {
    for (;;) {
      let unwatch = () => {};
      // Listened for before the look, so a change during the look is not missed.
      const change = new Promise<void>((resolve) => {
        unwatch = host.watch(agentId, () => resolve());
      });
      try {
        const place = await host.placeOf(agentId, id);
        if (place !== "sending") return place;
        await change;
      } finally {
        unwatch();
      }
    }
  }

  /** Returns only when the message can no longer reach the thread, or has. */
  async function takeOut(agentId: string, id: string): Promise<"given" | "absent"> {
    for (;;) {
      const place = await placeAtRest(agentId, id);
      if (place === "given" || place === "absent") return place;
      if (await host.withdraw(agentId, id)) return "absent";
    }
  }

  async function takeBack(
    step: Pick<StepToStart, "run" | "ticket">,
    agentId: string,
    parts: string[],
  ): Promise<void> {
    for (const part of parts) await takeOut(agentId, messageId(step, part));
  }

  /**
   * A turn that meets a usage limit before it did anything puts its brief back in the queue. That
   * comes before the next turn, so the end of that one is where this stops listening.
   */
  function keepOut(agentId: string, id: string, runId: string): () => void {
    let turnsOver = 0;
    let unwatch = () => {};
    const stop = (): void => {
      keepingOut.delete(stop);
      unwatch();
    };
    unwatch = host.watch(agentId, (what) => {
      if (what === "queue") {
        host.withdraw(agentId, id).catch((error: unknown) => onError(runId, error));
        return;
      }
      turnsOver += 1;
      if (turnsOver === 2) stop();
    });
    keepingOut.add(stop);
    return stop;
  }

  async function giveUp(entry: LentThread, summary: string): Promise<void> {
    const { run, ticket } = entry.input;
    release(entry);
    // An archived thread keeps its queue, and would find an old brief there if it came back.
    await takeBack(entry.input, entry.agentId, ["brief", ...REMINDERS]);
    await report.trouble(run.runId, ticket, "failed", summary);
  }

  /** Time in the queue does not count. After a restart the limit starts from zero. */
  function limitTime(entry: LentThread): void {
    const { run, ticket, step } = entry.input;
    const minutes = step.timeLimitMinutes;
    if (minutes === null) return;
    const giveOver = (): void => {
      release(entry);
      report
        .trouble(run.runId, ticket, "timed out", `The step was not done in ${minutes} minutes.`)
        .catch((error: unknown) => onError(run.runId, error));
    };
    entry.cancelLimit = schedule(minutes * 60_000, giveOver, run.runId);
  }

  /** Finds out where the brief is. Ends the step when it will not reach the thread. */
  async function noticeBrief(entry: LentThread): Promise<MessagePlace> {
    const { run, ticket } = entry.input;
    const place = await host.placeOf(entry.agentId, messageId(entry.input, "brief"));
    if (!isWatched(entry)) return place;
    if (place === "absent") {
      await giveUp(entry, "The step's brief was taken out of the thread's queue.");
    } else if (place === "failed") {
      await giveUp(entry, "The step's brief could not be delivered to the thread.");
    } else if (place === "given") {
      if (entry.isBriefed) return place;
      await report.briefReceived(run.runId, ticket);
      entry.isBriefed = true;
      if (isWatched(entry)) limitTime(entry);
    } else if (entry.isBriefed) {
      // The thread met a usage limit before it did anything, so the brief went back.
      entry.isBriefed = false;
      entry.cancelLimit();
    }
    return place;
  }

  /** Every reminder is in the thread's queue or was, so a restart does not send it twice. */
  async function remind(entry: LentThread, paused: AbortSignal): Promise<void> {
    const until = AbortSignal.any([entry.asking.signal, paused]);
    try {
      for (const part of REMINDERS) {
        const message = {
          agentId: entry.agentId,
          fromAgentId: starterOf(entry.input.run),
          messageId: messageId(entry.input, part),
          text: stepReminder(entry.input, part === REMINDERS.at(-1)),
        };
        const place = await host.queue(message, until);
        if (!isWatched(entry)) return;
        if (place === "failed") {
          await giveUp(entry, "A reminder could not be delivered to the thread.");
          return;
        }
        if (place !== "given" && place !== "absent") {
          lookIn(entry, LOOK_AGAIN_MS);
          return;
        }
      }
      until.throwIfAborted();
    } catch (error) {
      if (!until.aborted) throw error;
      // Nothing is asked of the thread during a pause, or after somebody stopped it. The look
      // after a pause waits for Resume, and a reminder in the queue by then is found by its id.
      lookIn(entry, paused.aborted ? AFTER_TURN_MS : LOOK_AGAIN_MS);
      return;
    }
    await giveUp(entry, "The thread kept ending its turn without finishing the step.");
  }

  async function lookAt(entry: LentThread, paused: AbortSignal): Promise<void> {
    if (!isWatched(entry)) return;
    const { run, ticket } = entry.input;
    if (!(await isOpen(run.runId, ticket))) {
      release(entry);
      await takeBack(entry.input, entry.agentId, REMINDERS);
      return;
    }
    const place = await noticeBrief(entry);
    if (!isWatched(entry)) return;
    const state = await host.look(entry.agentId);
    if (!isWatched(entry)) return;
    if (state.kind === "gone") {
      await giveUp(entry, "The thread was archived or deleted before it finished the step.");
    } else if (isStopped(state)) {
      entry.asking.abort(new ThreadStoppedError());
      await takeBack(entry.input, entry.agentId, REMINDERS);
      lookIn(entry, LOOK_AGAIN_MS);
    } else if (state.kind === "idle" && place === "given") {
      await remind(entry, paused);
    } else {
      lookIn(entry, LOOK_AGAIN_MS);
    }
  }

  function inOrder(entry: LentThread, work: () => Promise<unknown>): Promise<void> {
    entry.looking = entry.looking.then(work).then(
      () => undefined,
      (error: unknown) => {
        onError(entry.input.run.runId, error);
        lookIn(entry, LOOK_AGAIN_MS);
        return undefined;
      },
    );
    return entry.looking;
  }

  function lookIn(entry: LentThread, delayMs: number): void {
    if (!isWatched(entry)) return;
    entry.cancelLook();
    const { runId } = entry.input.run;
    const look = () =>
      void inOrder(entry, () => whileGoing(runId, (paused) => lookAt(entry, paused)));
    entry.cancelLook = schedule(delayMs, look, runId);
  }

  function noticeSoon(entry: LentThread): Promise<void> {
    return inOrder(entry, async () => {
      if (isWatched(entry) && !entry.isBriefed) await noticeBrief(entry);
    });
  }

  async function withdrawRemindersIfStopped(entry: LentThread): Promise<void> {
    if (!isWatched(entry)) return;
    if (!isStopped(await host.look(entry.agentId))) return;
    if (!isWatched(entry)) return;
    entry.asking.abort(new ThreadStoppedError());
    await takeBack(entry.input, entry.agentId, REMINDERS);
  }

  /** Only once the brief is in the queue, or its absence would look like somebody's doing. */
  function watch(input: StepToStart, agentId: string, firstLookMs: number): LentThread | null {
    const key = stepKey(input.run.runId, input.ticket);
    if (lent.has(key)) return null;
    const entry: LentThread = {
      key,
      input,
      agentId,
      isBriefed: false,
      asking: new AbortController(),
      looking: Promise.resolve(),
      cancelLook: () => {},
      cancelLimit: () => {},
      unwatch: () => {},
    };
    lent.set(key, entry);
    entry.unwatch = host.watch(agentId, (what) => {
      if (what === "queue") {
        void noticeSoon(entry);
      } else if (what === "stopped") {
        // The thread stays at rest until it has had another turn. The looks go on, because it
        // may be archived meanwhile. Any reminder already waiting in the queue is taken back so
        // resuming the queue cannot restart a thread the owner stopped.
        entry.asking.abort(new ThreadStoppedError());
        void inOrder(entry, () => takeBack(entry.input, entry.agentId, REMINDERS));
        lookIn(entry, LOOK_AGAIN_MS);
      } else {
        if (entry.asking.signal.aborted) entry.asking = new AbortController();
        lookIn(entry, AFTER_TURN_MS);
      }
    });
    void noticeSoon(entry);
    lookIn(entry, firstLookMs);
    return entry;
  }

  /** Null when the run was paused before the brief was in the queue. */
  function queueBrief(input: StepToStart, signal: AbortSignal): Promise<MessagePlace | null> {
    const message = {
      agentId: threadOf(input),
      fromAgentId: starterOf(input.run),
      messageId: messageId(input, "brief"),
      text: borrowedBrief(input),
    };
    return whileGoing(input.run.runId, async (paused) => {
      try {
        return await host.queue(message, AbortSignal.any([signal, paused]));
      } catch (error) {
        if (signal.aborted || !paused.aborted) throw error;
        return null;
      }
    });
  }

  async function begin(input: StepToStart, signal: AbortSignal): Promise<StepLink> {
    const agentId = threadOf(input);
    let place: MessagePlace | null = null;
    while (place === null) {
      // Again after a pause that came too soon for the brief: others may have the thread by then.
      await waitForTurn(input, signal);
      const reason = await host.whyNot(agentId, starterOf(input.run));
      // Asked again at every start, also one made again after a restart. A brief from before the
      // restart that the thread did not take is not left for it to find.
      if (reason && (await takeOut(agentId, messageId(input, "brief"))) === "absent") {
        throw new Error(reason);
      }
      signal.throwIfAborted();
      place = await queueBrief(input, signal);
    }
    // Given before a crash: the thread's turn may have ended while nobody was listening. A step
    // called off meanwhile has no more to look at, and its stop has seen to the brief.
    if (!signal.aborted) {
      const entry = watch(input, agentId, place === "given" ? AFTER_RESTART_MS : LOOK_AGAIN_MS);
      if (entry && place === "given") {
        await inOrder(entry, () => withdrawRemindersIfStopped(entry));
      }
    }
    return { kind: "queue", agentId };
  }

  return {
    async start(input) {
      const key = stepKey(input.run.runId, input.ticket);
      const calledOff = new AbortController();
      beginnings.set(key, calledOff);
      try {
        return await begin(input, AbortSignal.any([calledOff.signal, closing.signal]));
      } catch (error) {
        // A start cut short by a shutdown never settles. An error would be written down as a
        // failed step, and the next daemon would not make the start again.
        if (closing.signal.aborted) return new Promise<never>(() => {});
        throw error;
      } finally {
        if (beginnings.get(key) === calledOff) beginnings.delete(key);
      }
    },

    async stop({ run, ticket, step, link, why }) {
      const key = stepKey(run.runId, ticket);
      beginnings.get(key)?.abort(new StepCalledOffError());
      const entry = lent.get(key);
      if (entry) release(entry);
      await entry?.looking;
      const named = step?.doer.by === "existing-thread" ? step.doer.thread : null;
      const agentId = link?.kind === "queue" ? link.agentId : named;
      if (!agentId) return;
      const briefId = messageId({ run, ticket }, "brief");
      const callOff = async (): Promise<void> => {
        await takeBack({ run, ticket }, agentId, REMINDERS);
        await host.tell({
          agentId,
          fromAgentId: starterOf(run),
          messageId: messageId({ run, ticket }, "stopped"),
          text: borrowedStopNotice(step?.name ?? ticket.place, why),
        });
      };
      // It may have arrived. The thread is told first: once the brief is out of the queue, a stop
      // made again after a crash would find no trace of it.
      const place = await placeAtRest(agentId, briefId);
      if (place === "unsure") await callOff();
      if (
        place === "absent" ||
        (place !== "given" && (await takeOut(agentId, briefId)) === "absent")
      ) {
        return;
      }
      const stopKeepingOut = keepOut(agentId, briefId, run.runId);
      // Checked again after the watch is up, so a quota requeue that landed between the check
      // above and the watch cannot leave the canceled brief queued unseen.
      if ((await takeOut(agentId, briefId)) === "absent") {
        stopKeepingOut();
        return;
      }
      await callOff();
    },

    async check(input) {
      const agentId = input.link.kind === "queue" ? input.link.agentId : threadOf(input);
      const entry = watch(input, agentId, AFTER_RESTART_MS);
      if (!entry) return;
      await inOrder(entry, () => withdrawRemindersIfStopped(entry));
    },

    async noticeBriefs(agentId) {
      const entries = [...lent.values()].filter((entry) => entry.agentId === agentId);
      await Promise.all(entries.map(noticeSoon));
    },

    close() {
      closing.abort();
      for (const entry of lent.values()) release(entry);
      for (const stop of keepingOut) stop();
    },
  };
}

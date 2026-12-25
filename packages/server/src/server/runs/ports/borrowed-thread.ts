import { stepKey, stepMessageId } from "../daemon/labels.js";
import type { RunDriver, StepToCheck, StepToStart, StepToStop } from "../engine/driver.js";
import type { StepLink, Ticket } from "../record/moves.js";
import { borrowedBrief, borrowedStopNotice, stepReminder } from "./agent-step-brief.js";
import type { ThreadMessage, ThreadState } from "./agent-step.js";
import type { RunClock } from "./run-clock.js";

/**
 * Has a step done by a thread that was there before the run and stays after it. The run only
 * borrows it: the brief waits behind whatever the thread has to do, and nothing here interrupts,
 * archives or re-labels it. What ties the thread to the step is the brief itself, whose id names
 * the run and the ticket, in the queue that the daemon keeps for the thread on disk.
 */

/** Where a message to a thread is: in its queue, taken by the thread, or neither. */
export type MessagePlace = "waiting" | "given" | "absent";

export interface BorrowedThreadHost {
  /** Why a run may not borrow the thread. Null when it may. */
  whyNot(agentId: string): Promise<string | null>;
  /**
   * Puts the message behind all that waits for the thread. A message with the same id is put
   * there only once. Returns whether it is waiting there now.
   */
  queue(message: ThreadMessage): Promise<boolean>;
  placeOf(agentId: string, messageId: string): Promise<MessagePlace>;
  /** Takes a waiting message out of the queue. False when the thread has it, or may have it. */
  withdraw(agentId: string, messageId: string): Promise<boolean>;
  /** Tells the thread within its present turn if that turn takes messages, and after it if not. */
  tell(message: ThreadMessage): Promise<void>;
  look(agentId: string): Promise<ThreadState>;
  /** Hears of every change to the thread's queue and of the end of every turn. */
  watch(agentId: string, onChange: (what: "queue" | "turn ended") => void): () => void;
}

export interface BorrowedThreadOptions {
  host: BorrowedThreadHost;
  report: Pick<RunDriver, "trouble" | "briefReceived">;
  isOpen(runId: string, ticket: Ticket): Promise<boolean>;
  /** Resolves once no other step has the thread. */
  waitForTurn(input: StepToStart, signal: AbortSignal): Promise<void>;
  onError(runId: string, error: unknown): void;
  /** Stands still while the run is paused, and so do the looks and the limit below. */
  schedule: RunClock["schedule"];
  /** Holds back a reminder that was on its way when the run was paused. */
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

function threadOf({ step }: Pick<StepToStart, "step">): string {
  if (step.doer.by === "existing-thread") return step.doer.thread;
  throw new Error(`The step "${step.name}" names no existing thread.`);
}

function messageId({ run, ticket }: Pick<StepToStart, "run" | "ticket">, part: string): string {
  return stepMessageId(run.runId, ticket, part);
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
  const closing = new AbortController();

  function isWatched(entry: LentThread): boolean {
    return lent.get(entry.key) === entry;
  }

  function release(entry: LentThread): void {
    entry.cancelLook();
    entry.cancelLimit();
    entry.unwatch();
    if (isWatched(entry)) lent.delete(entry.key);
  }

  async function takeBack(
    step: Pick<StepToStart, "run" | "ticket">,
    agentId: string,
    parts: string[],
  ): Promise<void> {
    for (const part of parts) await host.withdraw(agentId, messageId(step, part));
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

  /** Finds out where the brief is. Ends the step when somebody took it out of the queue. */
  async function noticeBrief(entry: LentThread): Promise<MessagePlace> {
    const { run, ticket } = entry.input;
    const place = await host.placeOf(entry.agentId, messageId(entry.input, "brief"));
    if (!isWatched(entry)) return place;
    if (place === "absent") {
      await giveUp(entry, "The step's brief was taken out of the thread's queue.");
    } else if (place === "given" && !entry.isBriefed) {
      await report.briefReceived(run.runId, ticket);
      entry.isBriefed = true;
      if (isWatched(entry)) limitTime(entry);
    } else if (place === "waiting" && entry.isBriefed) {
      // The thread met a usage limit before it did anything, so the brief went back.
      entry.isBriefed = false;
      entry.cancelLimit();
    }
    return place;
  }

  /** Every reminder is in the thread's queue or was, so a restart does not send it twice. */
  async function remind(entry: LentThread, paused: AbortSignal): Promise<void> {
    for (const part of REMINDERS) {
      if (paused.aborted) break;
      const isWaiting = await host.queue({
        agentId: entry.agentId,
        fromAgentId: entry.input.run.startedBy.agentId,
        messageId: messageId(entry.input, part),
        text: stepReminder(entry.input, part === REMINDERS.at(-1)),
      });
      if (!isWatched(entry)) return;
      if (isWaiting) {
        lookIn(entry, LOOK_AGAIN_MS);
        return;
      }
    }
    if (paused.aborted) {
      // Nothing is asked of the thread during a pause. This look waits for Resume, and a reminder
      // that is in the queue by then is found by its id.
      lookIn(entry, AFTER_TURN_MS);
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

  /** Only once the brief is in the queue, or its absence would look like somebody's doing. */
  function watch(input: StepToStart, agentId: string, firstLookMs: number): void {
    const key = stepKey(input.run.runId, input.ticket);
    if (lent.has(key)) return;
    const entry: LentThread = {
      key,
      input,
      agentId,
      isBriefed: false,
      looking: Promise.resolve(),
      cancelLook: () => {},
      cancelLimit: () => {},
      unwatch: () => {},
    };
    lent.set(key, entry);
    entry.unwatch = host.watch(agentId, (what) => {
      if (what === "queue") void noticeSoon(entry);
      else lookIn(entry, AFTER_TURN_MS);
    });
    void noticeSoon(entry);
    lookIn(entry, firstLookMs);
  }

  async function begin(input: StepToStart, signal: AbortSignal): Promise<StepLink> {
    const agentId = threadOf(input);
    await waitForTurn(input, signal);
    const reason = await host.whyNot(agentId);
    if (reason) throw new Error(reason);
    signal.throwIfAborted();
    const isWaiting = await host.queue({
      agentId,
      fromAgentId: input.run.startedBy.agentId,
      messageId: messageId(input, "brief"),
      text: borrowedBrief(input),
    });
    // Given before a crash: the thread's turn may have ended while nobody was listening.
    watch(input, agentId, isWaiting ? LOOK_AGAIN_MS : AFTER_RESTART_MS);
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
      if ((await host.placeOf(agentId, briefId)) === "absent") return;
      if (await host.withdraw(agentId, briefId)) return;
      await takeBack({ run, ticket }, agentId, REMINDERS);
      await host.tell({
        agentId,
        fromAgentId: run.startedBy.agentId,
        messageId: messageId({ run, ticket }, "stopped"),
        text: borrowedStopNotice(step?.name ?? ticket.place, why),
      });
    },

    async check(input) {
      const agentId = input.link.kind === "queue" ? input.link.agentId : threadOf(input);
      watch(input, agentId, AFTER_RESTART_MS);
    },

    async noticeBriefs(agentId) {
      const entries = [...lent.values()].filter((entry) => entry.agentId === agentId);
      await Promise.all(entries.map(noticeSoon));
    },

    close() {
      closing.abort();
      for (const entry of lent.values()) release(entry);
    },
  };
}

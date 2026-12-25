import type { GraphStep } from "../graph/schema.js";
import { scheduleTimeout, type Schedule } from "./schedule.js";

/**
 * Lets one step at a time use something that two steps must not use at once. Nothing about the
 * queue is stored: who is in it, and in which order, is read from the records of the runs each
 * time. So a restart finds the same queue, and a step that was stopped is no longer in it. Who had
 * the turn is found by what it began: a thread or a brief that outlives the daemon.
 */

/** What the step takes a turn at, or null when it needs none. */
export function turnNeededBy({ doer }: GraphStep): string | null {
  // One thread does one thing at a time, so two steps never have the same thread at once.
  if (doer.by === "existing-thread") return `thread:${doer.thread}`;
  return doer.by === "agent-profile" && doer.oneAtATime ? `profile:${doer.profile}` : null;
}

/** An open start of a step that needs a turn. */
export interface PlaceInQueue {
  /** Names one start of one step among all runs. */
  key: string;
  /** What the step takes a turn at. */
  turn: string;
  /** When the start was written down. */
  since: string;
  /**
   * Tied to a thread, still to be stopped, or found to have begun before a restart. It has the
   * turn, whatever the order says.
   */
  begun: boolean;
  /** Its run is paused. Until that ends it takes no turn, and others that wait go before it. */
  paused: boolean;
}

export interface TurnRequest {
  key: string;
  turn: string;
  /** Whether the step's run is paused at this moment. The records are always read a little late. */
  isPaused(): boolean;
}

export interface StepQueue {
  /** Resolves once the step has the turn. Throws the signal's reason when it is called off. */
  waitForTurn(request: TurnRequest, signal: AbortSignal): Promise<void>;
  /** Something was written that may have freed a turn. */
  recheck(): void;
}

export interface StepQueueOptions {
  /** Every open start on this Host that needs a turn. */
  places(): Promise<PlaceInQueue[]>;
  /** The queue could not be read. The step goes on waiting, and this looks again. */
  onProblem(error: unknown): void;
  schedule?: Schedule;
}

/** Only in case a change was not heard of. */
const LOOK_AGAIN_MS = 60_000;

function isBefore(left: PlaceInQueue, right: PlaceInQueue): boolean {
  if (left.since !== right.since) return left.since < right.since;
  return left.key < right.key;
}

/** The starts that have the turn this one waits for, or get it sooner. */
export function placesAhead(places: PlaceInQueue[], key: string): PlaceInQueue[] {
  const own = places.find((place) => place.key === key);
  if (!own || own.begun) return [];
  return places.filter(
    (place) =>
      place.key !== key &&
      place.turn === own.turn &&
      (place.begun || (!place.paused && isBefore(place, own))),
  );
}

export function createStepQueue({
  places,
  onProblem,
  schedule = scheduleTimeout,
}: StepQueueOptions): StepQueue {
  /**
   * Who was given each turn last. A step is tied to its thread a while after it gets the turn,
   * and until then another one's start, written down a moment earlier, could seem to be first.
   */
  const given = new Map<string, string>();
  const waiting = new Set<() => void>();
  let looking: Promise<unknown> = Promise.resolve();

  async function takeTurn({ key, turn, isPaused }: TurnRequest): Promise<boolean> {
    const queue = await places();
    const own = queue.find((place) => place.key === key);
    // Closed meanwhile, and the stop that closed it also calls off the wait. Or its run is paused,
    // perhaps since the records were read. A turn it had and did not use is free for others.
    if (!own || own.paused || isPaused()) {
      if (given.get(turn) === key) given.delete(turn);
      return false;
    }
    const holder = given.get(turn);
    const isHeld = !own.begun && holder !== key && queue.some((place) => place.key === holder);
    if (isHeld || placesAhead(queue, key).length) return false;
    given.set(turn, key);
    return true;
  }

  /** One look at a time, so two steps cannot both be told that they are first. */
  function look(request: TurnRequest): Promise<boolean> {
    const result = looking.then(async () => {
      try {
        return await takeTurn(request);
      } catch (error) {
        onProblem(error);
        return false;
      }
    });
    looking = result;
    return result;
  }

  function nextChange(signal: AbortSignal): { heard: Promise<void>; forget: () => void } {
    let wake: () => void = () => {};
    const heard = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const cancel = schedule(LOOK_AGAIN_MS, wake);
    waiting.add(wake);
    signal.addEventListener("abort", wake, { once: true });
    return {
      heard,
      forget() {
        cancel();
        waiting.delete(wake);
        signal.removeEventListener("abort", wake);
      },
    };
  }

  return {
    async waitForTurn(request, signal) {
      for (;;) {
        signal.throwIfAborted();
        // Listened for before the look, so a change during the look is not missed.
        const change = nextChange(signal);
        try {
          if (await look(request)) return;
          await change.heard;
        } finally {
          change.forget();
        }
      }
    },
    recheck() {
      for (const wake of waiting) wake();
    },
  };
}

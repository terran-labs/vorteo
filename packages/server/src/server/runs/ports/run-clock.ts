import { LONGEST_TIMEOUT_MS } from "./schedule.js";

/**
 * Timers that stand still while their run is paused, so no step runs out of time, tries for room
 * or is reminded during a pause. The record says whether a run is paused. This only follows it.
 */
export interface RunClock {
  /** Runs `expire` once the run has gone on for that long. Returns a way to call it off. */
  schedule(delayMs: number, expire: () => void, runId: string): () => void;
  /**
   * Does what a timer led to, with a signal that aborts at the next Pause, or at once when the run
   * is paused already. A timer that has fired no longer stands still, and its work takes time.
   */
  whileGoing<T>(runId: string, work: (paused: AbortSignal) => Promise<T>): Promise<T>;
  setPaused(runId: string, paused: boolean): void;
  isPaused(runId: string): boolean;
}

export interface RunClockOptions {
  schedule: (delayMs: number, expire: () => void) => () => void;
  /** Never the time of day: that jumps when the clock is set or the machine wakes from sleep. */
  nowMs?: () => number;
}

interface RunTimer {
  runId: string;
  leftMs: number;
  expire: () => void;
  /** Stops the timer and keeps what is left of it. */
  halt: () => void;
}

interface RunWork {
  runId: string;
  paused: AbortController;
}

function noop(): void {}

export function createRunClock({
  schedule,
  nowMs = () => performance.now(),
}: RunClockOptions): RunClock {
  const paused = new Set<string>();
  const timers = new Set<RunTimer>();
  const underWay = new Set<RunWork>();

  function run(timer: RunTimer): void {
    const startedAt = nowMs();
    const waitMs = Math.min(timer.leftMs, LONGEST_TIMEOUT_MS);
    const cancel = schedule(waitMs, () => {
      timer.leftMs -= waitMs;
      if (timer.leftMs > 0) {
        run(timer);
        return;
      }
      timers.delete(timer);
      timer.expire();
    });
    timer.halt = () => {
      cancel();
      timer.leftMs = Math.max(0, timer.leftMs - (nowMs() - startedAt));
      timer.halt = noop;
    };
  }

  return {
    isPaused: (runId) => paused.has(runId),
    schedule(delayMs, expire, runId) {
      const timer: RunTimer = { runId, leftMs: delayMs, expire, halt: noop };
      timers.add(timer);
      if (!paused.has(runId)) run(timer);
      return () => {
        timers.delete(timer);
        timer.halt();
      };
    },
    async whileGoing(runId, work) {
      const going: RunWork = { runId, paused: new AbortController() };
      if (paused.has(runId)) going.paused.abort();
      underWay.add(going);
      try {
        return await work(going.paused.signal);
      } finally {
        underWay.delete(going);
      }
    },
    setPaused(runId, isPaused) {
      if (paused.has(runId) === isPaused) return;
      if (isPaused) paused.add(runId);
      else paused.delete(runId);
      for (const timer of timers) {
        if (timer.runId !== runId) continue;
        if (isPaused) timer.halt();
        else run(timer);
      }
      if (!isPaused) return;
      for (const going of underWay) if (going.runId === runId) going.paused.abort();
    },
  };
}

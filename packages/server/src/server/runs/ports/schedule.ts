/** A longer delay overflows the timer, which then fires at once. */
export const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

/** Runs `work` after the delay. Returns a way to call it off. */
export type Schedule = (delayMs: number, work: () => void) => () => void;

export function scheduleTimeout(delayMs: number, work: () => void): () => void {
  const timer = setTimeout(work, Math.min(delayMs, LONGEST_TIMEOUT_MS));
  return () => clearTimeout(timer);
}

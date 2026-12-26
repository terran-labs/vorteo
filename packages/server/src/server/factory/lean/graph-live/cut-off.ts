/** Why a step stops waiting for what it asked. */
export type CutOffReason = "stopped" | "out of time" | "no answer";

export class CutOff extends Error {
  constructor(readonly why: CutOffReason) {
    super(why);
    this.name = "CutOff";
  }
}

/**
 * Asks, and waits for the answer until the signal aborts. Then it throws the signal's reason, and
 * an answer that still comes reaches nobody, so nothing goes on from it. Not for work that changes
 * something: that would go on unwatched.
 */
export async function askUntil<T>(signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let giveUp = () => {};
  try {
    return await new Promise<T>((resolve, reject) => {
      giveUp = () => reject(signal.reason);
      signal.addEventListener("abort", giveUp, { once: true });
      ask().then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", giveUp);
  }
}

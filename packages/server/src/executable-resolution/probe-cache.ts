import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

const MAX_ENTRIES = 256;

interface CachedProbe<T> {
  identity: string;
  value: T;
  /** Order in which the probe started, so a slower older probe cannot replace a newer answer. */
  sequence: number;
  /** Monotonic so wall-clock changes cannot stretch it. On Linux it counts awake time. */
  expiresAt: number;
}

interface InFlightProbe<T> {
  promise: Promise<T>;
  controller: AbortController;
  /** Waiters that can still abort; Infinity once a waiter without a signal joins. */
  abortableWaiters: number;
}

export interface ProbeCacheRead<T> {
  key: string;
  /** What the answer depends on, read before probing; null when it cannot be read, so nothing is cached. */
  identity: () => Promise<string | null>;
  probe: (signal: AbortSignal) => Promise<T>;
  isCacheable?: (value: T) => boolean;
  signal?: AbortSignal;
  /** Discard a remembered answer while still joining a matching check already in flight. */
  fresh?: boolean;
}

export interface ProbeCache<T> {
  read(input: ProbeCacheRead<T>): Promise<T>;
}

/**
 * Caches spawned probes while what they depend on is unchanged, up to `ttlMs` as a backstop.
 * Concurrent reads of one key that saw the same identity share one probe, which is aborted only
 * when every waiter has; a read that saw another identity, such as one made just after an
 * upgrade, starts its own. Failures (thrown probes and values `isCacheable` rejects) are never
 * cached.
 */
export function createProbeCache<T>(options: { ttlMs: number }): ProbeCache<T> {
  const entries = new Map<string, CachedProbe<T>>();
  const inFlight = new Map<string, InFlightProbe<T>>();
  let nextSequence = 0;

  async function load(
    input: ProbeCacheRead<T>,
    identity: string | null,
    signal: AbortSignal,
  ): Promise<T> {
    const sequence = nextSequence++;
    const value = await input.probe(signal);
    signal.throwIfAborted();
    const current = entries.get(input.key);
    if (
      identity !== null &&
      (input.isCacheable?.(value) ?? true) &&
      (!current || current.sequence < sequence)
    ) {
      entries.delete(input.key);
      entries.set(input.key, {
        identity,
        value,
        sequence,
        expiresAt: performance.now() + options.ttlMs,
      });
      if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    }
    return value;
  }

  async function read(input: ProbeCacheRead<T>): Promise<T> {
    input.signal?.throwIfAborted();
    const identity = await input.identity();
    input.signal?.throwIfAborted();
    if (input.fresh) {
      entries.delete(input.key);
    } else {
      const cached = entries.get(input.key);
      if (cached && cached.identity === identity && performance.now() < cached.expiresAt) {
        return cached.value;
      }
    }
    const flightKey = JSON.stringify([input.key, identity]);
    let flight = inFlight.get(flightKey);
    // A probe every waiter abandoned is ending; a new waiter starts its own.
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = load(input, identity, controller.signal).finally(() => {
        if (inFlight.get(flightKey) === flight) inFlight.delete(flightKey);
      });
      flight = { promise, controller, abortableWaiters: 0 };
      inFlight.set(flightKey, flight);
    }
    return wait(flight, input.signal);
  }

  return { read };
}

function wait<T>(flight: InFlightProbe<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    flight.abortableWaiters = Infinity;
    return flight.promise;
  }
  flight.abortableWaiters += 1;
  return new Promise<T>((resolve, reject) => {
    const leave = (): void => {
      flight.abortableWaiters -= 1;
      if (flight.abortableWaiters > 0) {
        reject(signal.reason);
        return;
      }
      // The last waiter stops the probe and, like an uncached abort, returns once its child ended.
      flight.controller.abort(signal.reason);
      void flight.promise.catch(() => undefined).finally(() => reject(signal.reason));
    };
    if (signal.aborted) {
      leave();
      return;
    }
    signal.addEventListener("abort", leave, { once: true });
    void flight.promise
      .then(
        (value) => {
          if (!signal.aborted) resolve(value);
          return value;
        },
        (error: unknown) => {
          if (!signal.aborted) reject(error);
        },
      )
      .finally(() => signal.removeEventListener("abort", leave));
  });
}

/** Changes when the file is replaced, rewritten, re-pointed through a symlink or re-permissioned. */
export async function fileIdentity(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return null;
  }
}

/** Changes when an entry is added to, removed from or renamed in any of the directories. */
export async function directoriesIdentity(directories: readonly string[]): Promise<string> {
  const identities = await Promise.all(
    directories.map(async (directory) => {
      try {
        const info = await stat(directory);
        return `${info.dev}:${info.ino}:${info.mtimeMs}`;
      } catch {
        return "missing";
      }
    }),
  );
  return identities.join("|");
}

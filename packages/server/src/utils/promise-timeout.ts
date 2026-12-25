interface TimeoutOptions<T> {
  promise: Promise<T>;
  timeoutMs: number;
  label: string;
}

/**
 * The result of some work, or a failure at the moment it is stopped. An abort signal alone does not
 * end a file read that hangs before the file is open; such a read then goes on unheard.
 */
export function unlessStopped<T>(work: Promise<T>, stop: AbortSignal | undefined): Promise<T> {
  if (!stop) return work;
  return new Promise<T>((resolve, reject) => {
    const onStop = () => reject(new Error("Stopped", { cause: stop.reason }));
    if (stop.aborted) onStop();
    stop.addEventListener("abort", onStop, { once: true });
    work.then(resolve, reject).finally(() => stop.removeEventListener("abort", onStop));
  });
}

/** The result when the work ends in time; null when it has not, and then it goes on. */
export async function settledWithin<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([work.then((value) => ({ value })), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T>;
export function withTimeout<T>(options: TimeoutOptions<T>): Promise<T>;
export function withTimeout<T>(
  promiseOrOptions: Promise<T> | TimeoutOptions<T>,
  timeoutMs?: number,
  message?: string,
): Promise<T> {
  const options =
    typeof timeoutMs === "number"
      ? { promise: promiseOrOptions as Promise<T>, timeoutMs, message }
      : resolveTimeoutOptions(promiseOrOptions as TimeoutOptions<T>);

  if (typeof options.timeoutMs !== "number" || !options.message) {
    return Promise.reject(new Error("Timeout duration and message are required"));
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(options.message)), options.timeoutMs);
  });

  return Promise.race([options.promise, timeoutPromise]).finally(() => {
    if (timeout) {
      clearTimeout(timeout);
    }
  });
}

function resolveTimeoutOptions<T>(options: TimeoutOptions<T>): {
  promise: Promise<T>;
  timeoutMs: number;
  message: string;
} {
  return {
    promise: options.promise,
    timeoutMs: options.timeoutMs,
    message: `Timed out after ${options.timeoutMs}ms (${options.label})`,
  };
}

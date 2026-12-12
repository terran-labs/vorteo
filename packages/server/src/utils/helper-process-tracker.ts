// Stop functions for helper servers this process started and has not stopped yet. Only this
// process's own children are ever added, so stopping them cannot reach another process's helper.
const live = new Set<() => Promise<void>>();

let closed = false;

/** Check immediately before spawn, with no await before registration. */
export function assertHelperStartAllowed(): void {
  if (closed) throw new Error("Helper process tracking is closed");
}

/** Tracks a started helper until the returned function is called from its stop path. */
export function trackHelperProcess(stop: () => Promise<void>): () => void {
  live.add(stop);
  return () => {
    live.delete(stop);
  };
}

/** Stops every helper still tracked, for test teardown. Returns how many it stopped. */
export async function stopTrackedHelperProcesses(options?: { close: boolean }): Promise<number> {
  // File teardown must exclude starts that were awaiting setup when we took the snapshot.
  if (options?.close) closed = true;
  const stops = [...live];
  const attempts = stops.map(async (stop) => {
    await stop();
    live.delete(stop);
  });
  const results = await Promise.allSettled(attempts);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) {
    const errors = failures.map((failure) => failure.reason);
    throw new AggregateError(
      errors,
      `Failed to stop ${errors.length} of ${stops.length} helper servers`,
    );
  }
  return stops.length;
}

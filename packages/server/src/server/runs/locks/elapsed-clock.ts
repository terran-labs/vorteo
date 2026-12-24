import os from "node:os";

/**
 * Milliseconds by a clock that nobody can set and that counts the time a computer sleeps. Only the
 * difference between two readings in one process means anything.
 *
 * On Linux `performance.now` stands still during sleep, and `os.uptime` reads the kernel's boot
 * clock, which does not. On macOS and Windows `performance.now` counts sleep. On macOS `os.uptime`
 * would be wrong: it is worked out from the time of day.
 */
export function elapsedClockOf(platform: NodeJS.Platform): () => number {
  return platform === "linux" ? () => os.uptime() * 1000 : () => performance.now();
}

export const elapsedMs = elapsedClockOf(process.platform);

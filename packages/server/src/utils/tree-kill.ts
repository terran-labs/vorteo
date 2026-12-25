import { execFile } from "node:child_process";
import { promisify } from "node:util";
import treeKill from "tree-kill";

const execFileAsync = promisify(execFile);
// Generous, because an overloaded machine lists slowly and giving up leaves the children running.
const PROCESS_LIST_TIMEOUT_MS = 15_000;
const PROCESS_LIST_MAX_BUFFER = 16 * 1024 * 1024;

export interface TreeKillTarget {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once?(event: "exit", listener: () => void): unknown;
}

export interface TerminateWithTreeKillOptions {
  gracefulSignal?: NodeJS.Signals;
  forceSignal?: NodeJS.Signals;
  gracefulTimeoutMs: number;
  forceTimeoutMs?: number;
  onForceSignal?: () => void;
}

export type TerminateWithTreeKillResult =
  | "already-exited"
  | "terminated"
  | "killed"
  | "kill-timeout";

// Injection seam: production wires terminateWithTreeKill; tests wire a fake that
// records which children were terminated as observable state.
export type ProcessTerminator = (
  child: TreeKillTarget,
  options: TerminateWithTreeKillOptions,
) => Promise<TerminateWithTreeKillResult>;

export async function terminateWithTreeKill(
  child: TreeKillTarget,
  options: TerminateWithTreeKillOptions,
): Promise<TerminateWithTreeKillResult> {
  if (isProcessExited(child)) {
    return "already-exited";
  }

  const exitPromise = waitForProcessExit(child);
  await signalProcessTree(child, options.gracefulSignal ?? "SIGTERM");
  if (await waitForExitOrTimeout(exitPromise, options.gracefulTimeoutMs)) {
    return "terminated";
  }

  options.onForceSignal?.();
  await signalProcessTree(child, options.forceSignal ?? "SIGKILL");
  if (options.forceTimeoutMs === undefined) {
    return "killed";
  }
  return (await waitForExitOrTimeout(exitPromise, options.forceTimeoutMs))
    ? "killed"
    : "kill-timeout";
}

export function signalProcessTree(child: TreeKillTarget, signal: NodeJS.Signals): Promise<void> {
  if (isProcessExited(child)) {
    return Promise.resolve();
  }

  const pid = child.pid;
  if (typeof pid !== "number" || pid <= 0) {
    signalDirectChild(child, signal);
    return Promise.resolve();
  }

  return killProcessTree(pid, signal).catch(() => signalDirectChild(child, signal));
}

/**
 * Signals a process and everything started below it, also when that runs in a process group of
 * its own. When the processes cannot be listed, only the process itself is signalled. A process
 * that is already gone is not an error; one that cannot be signalled rejects. The caller is never
 * signalled, so that it can signal the rest: a forced daemon stop can run in a terminal of that
 * daemon. It may still end right after, when its terminal closes.
 */
export async function killProcessTree(pid: number, signal: NodeJS.Signals): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve, reject) => {
      treeKill(pid, signal, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    return;
  }
  for (const descendant of await listDescendants(pid)) {
    try {
      process.kill(descendant, signal);
    } catch {
      // Gone, or not ours to signal; the others still are.
    }
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/**
 * The tree-kill package lists processes with a program it starts without an error listener, so on
 * macOS and Linux a missing `pgrep` or `ps`, or no file handle left, would end the daemon.
 */
async function listDescendants(rootPid: number): Promise<number[]> {
  let output: string;
  try {
    ({ stdout: output } = await execFileAsync("ps", ["-A", "-o", "pid=", "-o", "ppid="], {
      timeout: PROCESS_LIST_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: PROCESS_LIST_MAX_BUFFER,
    }));
  } catch {
    return [];
  }
  const childrenByParent = new Map<number, number[]>();
  for (const line of output.split("\n")) {
    const [pid, parentPid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !parentPid) continue;
    const siblings = childrenByParent.get(parentPid);
    if (siblings) siblings.push(pid);
    else childrenByParent.set(parentPid, [pid]);
  }
  const found = new Set([rootPid]);
  // A Set visits members added while it is being walked.
  for (const pid of found) {
    for (const childPid of childrenByParent.get(pid) ?? []) found.add(childPid);
  }
  found.delete(rootPid);
  found.delete(process.pid);
  return [...found];
}

function signalDirectChild(child: TreeKillTarget, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Ignore cleanup races.
  }
}

function isProcessExited(child: TreeKillTarget): boolean {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function waitForProcessExit(child: TreeKillTarget): Promise<void> {
  if (isProcessExited(child)) {
    return Promise.resolve();
  }
  if (!child.once) {
    return new Promise(() => undefined);
  }

  return new Promise((resolve) => {
    child.once?.("exit", resolve);
  });
}

async function waitForExitOrTimeout(
  exitPromise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

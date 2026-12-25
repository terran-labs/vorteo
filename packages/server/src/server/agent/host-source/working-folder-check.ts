import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

/**
 * Checks a conversation's working folder. The folder named in a file is
 * text from that file, so its rules are checked first, without touching the disk. Whether it
 * exists is then asked of a helper process, one check at a time, and the helper is killed when
 * a check takes longer than two seconds: a folder on a stuck network volume must not hold the
 * daemon's own file threads.
 */

export type WorkingFolderCheck =
  | { kind: "folder"; real: string; dev: bigint; ino: bigint }
  | { kind: "missing" }
  | { kind: "cannot-check" };

const LONGEST_FOLDER_BYTES = 1024;
const CHECK_TIMEOUT_MS = 2000;
const VOLUMES = "/Volumes/";

/**
 * Whether a path may be a working folder: absolute and already normal (no `..`), at most 1,024
 * bytes, no NUL, and strictly inside the real home folder or under `/Volumes/`.
 */
export function allowedWorkingFolderText(text: string, home: string): boolean {
  if (!path.isAbsolute(text) || text.includes("\0") || path.normalize(text) !== text) return false;
  if (Buffer.byteLength(text, "utf8") > LONGEST_FOLDER_BYTES) return false;
  const inside = (root: string) => text.startsWith(root) && text.length > root.length;
  return inside(`${home}/`) || inside(VOLUMES);
}

/**
 * Whether a working folder named by a copy from another computer can be shown as its label:
 * absolute and already normal, at most 1,024 bytes, no NUL, and not `/`. It is never opened.
 */
export function labelWorkingFolderText(text: string): boolean {
  if (!path.isAbsolute(text) || text.includes("\0") || path.normalize(text) !== text) return false;
  return text !== "/" && Buffer.byteLength(text, "utf8") <= LONGEST_FOLDER_BYTES;
}

// Plain JavaScript for the helper, so it needs no loader in development or in a build.
const HELPER_SOURCE = `
const fs = require("node:fs");
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let end;
  while ((end = pending.indexOf("\\n")) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    let answer;
    try {
      const folder = JSON.parse(line);
      const stats = fs.statSync(folder, { bigint: true });
      answer = stats.isDirectory()
        ? { kind: "folder", real: fs.realpathSync.native(folder), dev: String(stats.dev), ino: String(stats.ino) }
        : { kind: "missing" };
    } catch (error) {
      const code = error && error.code;
      answer = { kind: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "cannot-check" };
    }
    process.stdout.write(JSON.stringify(answer) + "\\n");
  }
});
`;

interface HelperAnswer {
  kind?: unknown;
  real?: unknown;
  dev?: unknown;
  ino?: unknown;
}

function toCheck(answer: HelperAnswer): WorkingFolderCheck {
  if (answer.kind === "missing") return { kind: "missing" };
  if (
    answer.kind === "folder" &&
    typeof answer.real === "string" &&
    typeof answer.dev === "string" &&
    typeof answer.ino === "string"
  ) {
    return { kind: "folder", real: answer.real, dev: BigInt(answer.dev), ino: BigInt(answer.ino) };
  }
  return { kind: "cannot-check" };
}

export interface WorkingFolderCheckerOptions {
  timeoutMs?: number;
  /** Starts the helper. Tests replace it. */
  startHelper?: () => ChildProcess;
}

function startNodeHelper(): ChildProcess {
  return spawn(process.execPath, ["--max-old-space-size=32", "-e", HELPER_SOURCE], {
    // Lets an Electron build run the helper as plain Node; ignored by Node itself.
    env: { ELECTRON_RUN_AS_NODE: "1", PATH: process.env.PATH ?? "" },
    stdio: ["pipe", "pipe", "ignore"],
  });
}

/** One helper per listing or copy; `close` it when done. */
export class WorkingFolderChecker {
  private helper: ChildProcess | null = null;
  private waiting: ((line: string | null) => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly timeoutMs: number;
  private readonly startHelper: () => ChildProcess;

  constructor(options: WorkingFolderCheckerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
    this.startHelper = options.startHelper ?? startNodeHelper;
  }

  /** Checks one folder after any check already asked for. */
  check(folder: string): Promise<WorkingFolderCheck> {
    const next = this.queue.then(() => this.checkNow(folder));
    this.queue = next.catch(() => undefined);
    return next;
  }

  close(): void {
    this.stopHelper();
  }

  private running(): ChildProcess {
    if (this.helper) return this.helper;
    const helper = this.startHelper();
    let pending = "";
    helper.stdout?.setEncoding("utf8");
    helper.stdout?.on("data", (chunk: string) => {
      // A helper that was stopped answers nobody.
      if (this.helper !== helper) return;
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        this.deliver(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    });
    helper.on("exit", () => {
      if (this.helper !== helper) return;
      this.helper = null;
      this.deliver(null);
    });
    helper.on("error", () => undefined);
    // The exit handler or the timeout answers the check; an unheard stream error would end the Host.
    helper.stdin?.on("error", () => undefined);
    this.helper = helper;
    return helper;
  }

  private deliver(line: string | null): void {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.(line);
  }

  private stopHelper(): void {
    const helper = this.helper;
    this.helper = null;
    helper?.kill("SIGKILL");
  }

  private async checkNow(folder: string): Promise<WorkingFolderCheck> {
    const helper = this.running();
    const answer = new Promise<string | null>((resolve) => {
      this.waiting = resolve;
    });
    const timeout = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), this.timeoutMs);
      void answer.finally(() => clearTimeout(timer));
    });
    helper.stdin?.write(`${JSON.stringify(folder)}\n`);
    const line = await Promise.race([answer, timeout]);
    if (line === "timeout" || line === null) {
      // A stuck check is not waited for: the helper goes, and the next check starts a new one.
      this.waiting = null;
      this.stopHelper();
      return { kind: "cannot-check" };
    }
    try {
      return toCheck(JSON.parse(line) as HelperAnswer);
    } catch {
      return { kind: "cannot-check" };
    }
  }
}

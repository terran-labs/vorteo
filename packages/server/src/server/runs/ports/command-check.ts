import { execFile } from "node:child_process";
import { open, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { z } from "zod";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import { createSystemManagedProcessTable } from "../../managed-processes/managed-processes.js";
import { execCommand } from "../../../utils/spawn.js";
import { buildStringCommandShellInvocation } from "../../../utils/string-command-shell.js";
import { createProcessSpawner, OUTPUT_TAIL_BYTES } from "../../factory/lean/delivery/adapters.js";
import { createExternalProcessEnv } from "../../paseo-env.js";
import type { RunDriver, StepToCheck, StepToStart } from "../engine/driver.js";
import type { StepLink, Ticket } from "../record/moves.js";
import type { RunRecordStore } from "../record/store.js";

interface CheckOptions {
  stepDirectory: RunRecordStore["stepDirectory"];
  report: Pick<RunDriver, "finish" | "trouble">;
  schedule?: (delayMs: number, expire: () => void) => () => void;
  /** A check whose output grows past this is ended. */
  maxOutputBytes?: number;
  /** Something went wrong that no caller is waiting to hear about. */
  onProblem?(runId: string, error: unknown): void;
}

const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const LOOK_AT_OUTPUT_MS = 1_000;
/** A longer delay overflows the timer, which then fires at once. */
const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function scheduleTimeout(delayMs: number, expire: () => void) {
  const timer = setTimeout(expire, Math.min(delayMs, LONGEST_TIMEOUT_MS));
  return () => clearTimeout(timer);
}

function checkEnvironment({ run, given }: StepToStart) {
  const { PATH, HOME, SHELL, USER, LANG, TMPDIR, SystemRoot, TEMP } = process.env;
  const env = createExternalProcessEnv({
    PATH,
    HOME,
    SHELL,
    USER,
    LANG,
    TMPDIR,
    SystemRoot,
    TEMP,
    VORTEO_RUN_ID: run.runId,
  });
  for (const [name, value] of Object.entries(given.values)) {
    env[`VORTEO_VALUE_${name.toUpperCase()}`] = Array.isArray(value) ? value.join("\n") : value;
  }
  return env;
}

// Factory's output.tail replaces the log. A check keeps the whole attachment.
async function readSummary(path: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const position = Math.max(0, size - OUTPUT_TAIL_BYTES);
    const { buffer, bytesRead } = await file.read({ position, length: size - position });
    return buffer.toString("utf8", 0, bytesRead).slice(-4000);
  } finally {
    await file.close();
  }
}

/** Zero when the command removed its own log. */
async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return 0;
    throw error;
  }
}

async function killGroup(pid: number) {
  if (process.platform === "win32") {
    await promisify(execFile)("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error;
  }
}

type Child = Awaited<ReturnType<ReturnType<typeof createProcessSpawner>["spawn"]>>;

/** Ends what the command left running too, so nothing outlives its check. */
async function endGroup({ pid, exited }: Child, hasExited: boolean) {
  // Windows finds the children through the leader, and fails once that is gone.
  if (process.platform === "win32" && hasExited) return;
  try {
    await killGroup(pid);
  } catch (error) {
    // macOS answers EPERM when only exited processes are left. The exit is then about to be seen.
    const isGone = exited.then(() => true);
    if (!hasCode(error, "EPERM") || !(await Promise.race([isGone, sleep(1_000, false)]))) {
      throw error;
    }
  }
}

// The start time is compared as text, so a daemon restarted in another time zone must read the same.
const processTable = createSystemManagedProcessTable({
  commandRunner: {
    exec: (command, args) => execCommand(command, args, { envOverlay: { TZ: "UTC" } }),
  },
});
const identity = z.object({
  pid: z.number().int().min(2).max(2147483647),
  startedAt: z.string().min(1),
});

async function saveIdentity(pid: number, path: string) {
  if (process.platform === "win32") return;
  const current = await processTable.inspect(pid);
  if (current.status === "error") throw current.error;
  if (current.status === "not-found") return;
  const { startedAt } = current.snapshot;
  if (!startedAt) throw new Error("Could not identify the check process.");
  await writeJsonFileAtomic(path, { pid, startedAt });
}

async function reclaim(path: string) {
  // Windows has no POSIX group identity. Rerun there without signalling an old PID.
  if (process.platform === "win32") return;
  let saved;
  try {
    saved = identity.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  const current = await processTable.inspect(saved.pid);
  if (current.status === "error") throw current.error;
  if (current.status === "alive" && current.snapshot.startedAt === saved.startedAt) {
    await killGroup(saved.pid);
  }
  await rm(path, { force: true });
}

const PROCESS_FILE = "process.json";

function ticketKey(runId: string, { place, try: round, attempt }: Ticket) {
  return JSON.stringify([runId, place, round, attempt]);
}

export function createCheckRunner({
  stepDirectory,
  report,
  schedule = scheduleTimeout,
  maxOutputBytes = MAX_OUTPUT_BYTES,
  onProblem = (_runId, error) => process.emitWarning(String(error)),
}: CheckOptions) {
  const spawner = createProcessSpawner();
  let closed = false;
  const running = new Map<string, () => Promise<void>>();

  function start(input: StepToStart): StepLink {
    const { run, ticket, step } = input;
    const { doer } = step;
    if (doer.by !== "command" || doer.command.kind !== "check") {
      throw new TypeError("Expected a check command.");
    }
    const { runId } = run;
    const key = ticketKey(runId, ticket);
    const link: StepLink = { kind: "command" };
    if (closed || running.has(key)) return link;

    const command = doer.command.text;
    const directory = stepDirectory(runId, ticket);
    const outputPath = join(directory, "output.log");
    const processPath = join(directory, PROCESS_FILE);
    type Interruption = "stopped" | "timed out" | "too large";
    let interrupt!: (reason: Interruption) => void;
    const interrupted = new Promise<Interruption>((resolve) => {
      interrupt = resolve;
    });
    let stopped = false;

    async function runCheck(): Promise<"passed" | "failed" | Interruption> {
      // Recovery can also replay a start if the daemon died before recording the link.
      await reclaim(processPath);
      if (stopped) return "stopped";
      const env = checkEnvironment(input);
      const invocation =
        process.platform === "win32"
          ? buildStringCommandShellInvocation({ command })
          : { shell: env.SHELL || "/bin/sh", args: ["-c", command] };
      const child = await spawner.spawn({
        file: invocation.shell,
        args: invocation.args,
        cwd: run.directory,
        env,
        outputPath,
      });
      // Start observing exit before inspecting the PID. A short check may already be done.
      const finished = Promise.race([child.exited, interrupted]);
      let hasExited = false;
      void child.exited.then(() => (hasExited = true));
      const cancel = schedule((step.timeLimitMinutes ?? 30) * 60_000, () => interrupt("timed out"));
      const outputWatch = setInterval(() => {
        sizeOf(outputPath).then(
          (size) => size > maxOutputBytes && interrupt("too large"),
          (error: unknown) => onProblem(runId, error),
        );
      }, LOOK_AT_OUTPUT_MS);
      let exit: Awaited<typeof finished>;
      try {
        await saveIdentity(child.pid, processPath);
        exit = await finished;
      } finally {
        cancel();
        clearInterval(outputWatch);
        await endGroup(child, hasExited);
        await child.exited;
      }
      await rm(processPath, { force: true });
      // Looked at once more, so the result does not depend on when the size was last read.
      const isTooLarge = (await sizeOf(outputPath)) > maxOutputBytes;
      if (isTooLarge) await truncate(outputPath, maxOutputBytes);
      if (exit === "stopped" || exit === "timed out") return exit;
      if (exit === "too large" || isTooLarge) return "too large";
      return exit.code === 0 ? "passed" : "failed";
    }

    // Heavy checks can reserve a slot around runCheck, releasing it before reporting.
    const execution = runCheck();
    running.set(key, async () => {
      stopped = true;
      interrupt("stopped");
      await execution;
    });

    async function complete() {
      let outcome: Awaited<typeof execution>;
      let summary: string;
      try {
        outcome = await execution;
        if (stopped || outcome === "stopped") return;
        summary =
          outcome === "too large"
            ? `The output passed ${maxOutputBytes} bytes, so the check was ended.`
            : await readSummary(outputPath);
      } catch (error) {
        outcome = "failed";
        summary = error instanceof Error ? error.message : String(error);
      }
      if (stopped) return;
      if (outcome === "passed") {
        const result = { summary, values: {}, commit: null, attachments: ["output.log"] };
        const verdict = await report.finish(runId, { ticket, outcome, result });
        // A ticket that is closed by now takes no trouble either, so only an open one is told.
        if (verdict.kind === "refused") {
          await report.trouble(runId, ticket, "failed", verdict.reason, ["output.log"]);
        }
        return;
      }
      const trouble = outcome === "timed out" ? outcome : "failed";
      await report.trouble(runId, ticket, trouble, summary, ["output.log"]);
    }

    void complete()
      .catch((error: unknown) => onProblem(runId, error))
      .finally(() => running.delete(key));
    return link;
  }

  async function stop(ticket: Ticket, runId: string): Promise<void> {
    const cancel = running.get(ticketKey(runId, ticket));
    if (cancel) return cancel();
    // The daemon that started this check may have died before it could end it.
    try {
      await reclaim(join(stepDirectory(runId, ticket), PROCESS_FILE));
    } catch (error) {
      // Trying again cannot help with a file that names no process.
      if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
      onProblem(runId, error);
    }
  }

  async function check(input: StepToCheck & Pick<StepToStart, "given">): Promise<void> {
    start(input);
  }

  async function close(): Promise<void> {
    closed = true;
    await Promise.all([...running.values()].map((cancel) => cancel()));
  }

  return { start, check, stop, close };
}

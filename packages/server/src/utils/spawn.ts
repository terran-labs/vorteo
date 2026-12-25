import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawnProcess as spawnCli, execCommand as execCli } from "@getpaseo/plugin/server";
import { createExternalCommandProcessEnv, type ProcessEnvRecord } from "../server/paseo-env.js";
import { settledWithin } from "./promise-timeout.js";
import { signalProcessTree } from "./tree-kill.js";

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const KILLED_EXIT_WAIT_MS = 1_000;

interface ExternalEnvOptions {
  baseEnv?: ProcessEnvRecord;
  envMode?: "external" | "internal";
  env?: ProcessEnvRecord;
  envOverlay?: ProcessEnvRecord;
}

export type SpawnProcessOptions = Omit<SpawnOptions, "env"> & ExternalEnvOptions;

interface ExecCommandOptions extends ExternalEnvOptions {
  cwd?: string;
  encoding?: BufferEncoding;
  killSignal?: NodeJS.Signals;
  timeout?: number;
  maxBuffer?: number;
  shell?: boolean | string;
  signal?: AbortSignal;
}

interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export function spawnProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess {
  const { baseEnv, env, envOverlay, ...spawnOptions } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? ({ ...resolvedBaseEnv, ...envOverlay } as NodeJS.ProcessEnv)
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  return spawnCli(command, args, {
    ...spawnOptions,
    env: childEnv,
    signal: options?.signal,
  });
}

export async function execCommand(
  command: string,
  args: string[],
  options?: ExecCommandOptions,
): Promise<ExecCommandResult> {
  const { baseEnv, env, envOverlay } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? ({ ...resolvedBaseEnv, ...envOverlay } as NodeJS.ProcessEnv)
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  return execCli(command, args, {
    cwd: options?.cwd,
    env: childEnv,
    shell: options?.shell,
    encoding: options?.encoding ?? "utf8",
    signal: options?.signal,
    killSignal: options?.killSignal,
    timeout: options?.timeout,
    maxBuffer: options?.maxBuffer,
  }) as Promise<ExecCommandResult>;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Kills a command started as its own process group, with the children still in that group. */
async function killCommandGroup(child: ChildProcess): Promise<void> {
  // Once it has exited, its process ID may belong to something else.
  if (hasExited(child)) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  if (process.platform === "win32") {
    await signalProcessTree(child, "SIGKILL");
  } else {
    // No helper such as pgrep, whose own failure to start would be an uncaught error.
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  if (!hasExited(child)) await settledWithin(exited, KILLED_EXIT_WAIT_MS);
}

/**
 * Runs a short command and, at its time limit, its output limit or an abort, kills it together
 * with its children. npm launchers and wrapper scripts run the real tool as their own child, which
 * keeps running when only the launcher is killed. A command that has exited by its time limit is
 * judged by its exit code, even if a process it left behind still holds its output open. Rejects a
 * failed command with the same `code`, `signal`, `stdout` and `stderr` as execCommand, and one
 * that ran out of time with `killed`.
 */
export async function execCommandTree(
  command: string,
  args: string[],
  options: Omit<ExecCommandOptions, "killSignal"> & { timeout: number },
): Promise<ExecCommandResult> {
  const {
    timeout,
    signal,
    encoding = "utf8",
    maxBuffer = DEFAULT_MAX_BUFFER,
    ...launchOptions
  } = options;
  signal?.throwIfAborted();
  const child = spawnProcess(command, args, {
    ...launchOptions,
    detached: process.platform !== "win32",
  });
  const output = { stdout: "", stderr: "" };

  return new Promise((resolve, reject) => {
    let stopping = false;
    const closeOutput = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const stop = (reason: unknown) => {
      if (stopping) return;
      stopping = true;
      release();
      void killCommandGroup(child)
        .catch(() => undefined)
        .finally(() => {
          closeOutput();
          reject(reason);
        });
    };
    const onAbort = () => stop(signal?.reason);
    const timer = setTimeout(() => {
      if (hasExited(child)) {
        // "close" then settles it by its exit code.
        closeOutput();
        return;
      }
      const error = new Error(`Command timed out after ${timeout}ms: ${command}`);
      stop(Object.assign(error, { killed: true, ...output }));
    }, timeout);
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    for (const name of ["stdout", "stderr"] as const) {
      child[name]?.setEncoding(encoding).on("data", (chunk: string) => {
        output[name] += chunk;
        if (output[name].length > maxBuffer) {
          stop(new Error(`Command wrote more than ${maxBuffer} characters to ${name}: ${command}`));
        }
      });
    }
    // Stays attached: an "error" event without a listener would end the daemon.
    child.on("error", (error) => {
      release();
      reject(error);
    });
    child.once("close", (code, exitSignal) => {
      if (stopping) return;
      release();
      if (code === 0) {
        resolve(output);
        return;
      }
      const message = `Command failed: ${[command, ...args].join(" ")}\n${output.stderr}`;
      reject(Object.assign(new Error(message), { code, signal: exitSignal, ...output }));
    });
  });
}

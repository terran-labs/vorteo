import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawnProcess as spawnCli, execCommand as execCli } from "@getpaseo/plugin/server";
import { createExternalCommandProcessEnv, type ProcessEnvRecord } from "../server/paseo-env.js";
import { terminateWithTreeKill } from "./tree-kill.js";

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const TREE_KILL_WAIT_MS = 1_000;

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

/**
 * Runs a short command whose time limit, output limit or abort ends everything it started, not
 * only the command. npm launchers and wrapper scripts run the real tool as their own child, which
 * keeps running when only the launcher is killed. Rejects a failed command with the same `code`,
 * `signal`, `stdout` and `stderr` as execCommand, and one that ran out of time with `killed`.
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
  const child = spawnProcess(command, args, launchOptions);
  const output = { stdout: "", stderr: "" };

  return new Promise((resolve, reject) => {
    let stopping = false;
    const stop = (reason: unknown) => {
      if (stopping) return;
      stopping = true;
      release();
      void terminateWithTreeKill(child, {
        gracefulSignal: "SIGKILL",
        gracefulTimeoutMs: TREE_KILL_WAIT_MS,
        forceTimeoutMs: TREE_KILL_WAIT_MS,
      }).finally(() => {
        // A process that left the tree can still hold these open.
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(reason);
      });
    };
    const onAbort = () => stop(signal?.reason);
    const timer = setTimeout(() => {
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
    child.once("error", (error) => {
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

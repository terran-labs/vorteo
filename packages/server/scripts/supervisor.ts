import {
  readCooperativeMailbox,
  type CooperativeMailboxOptions,
} from "../src/server/maintenance-restart-channel.js";
import {
  createSupervisorWorkerLaunch,
  type SupervisorWorkerLaunchOptions,
  type SupervisorWorkerLaunchState,
} from "./supervisor-worker-launch.js";
import { fork, spawn, type ChildProcess, type StdioOptions } from "child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  createStream as createRotatingFileStream,
  type RotatingFileStream,
} from "rotating-file-stream";
import { signalProcessTree } from "../src/utils/tree-kill.js";

const WORKER_HEARTBEAT_INTERVAL_MS = 1_000;
const WORKER_TERMINATION_GRACE_MS = 10_000;
// `exit` can fire before the worker's last stdout and stderr data arrives. Before closing
// daemon.log at supervisor exit, wait this long for the worker's pipes to close so that output,
// often a crash's stack trace, is recorded. A descendant holding the pipes can keep them open.
const WORKER_OUTPUT_DRAIN_MS = 1_000;
// launchd StandardOutPath / systemd StandardOutput=append redirects stdout/stderr into an
// unrotated host.log. Cap and copy-rotate it so it cannot grow to multi-GB on long-lived Hosts.
const DEFAULT_STDIO_LOG_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_STDIO_LOG_MAX_BACKUPS = 2;
const STDIO_COPY_CHUNK_BYTES = 256 * 1024;

function parsePositiveIntegerEnv(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function copyFileTailSync(
  sourceFd: number,
  sourceSize: number,
  destinationPath: string,
  maxBytes: number,
): void {
  const bytesToCopy = Math.min(sourceSize, maxBytes);
  const startOffset = Math.max(0, sourceSize - bytesToCopy);
  const destinationFd = openSync(destinationPath, "w", 0o600);
  try {
    const buffer = Buffer.allocUnsafe(Math.min(STDIO_COPY_CHUNK_BYTES, Math.max(1, bytesToCopy)));
    let remaining = bytesToCopy;
    let offset = startOffset;
    while (remaining > 0) {
      const toRead = Math.min(buffer.length, remaining);
      const bytesRead = readSync(sourceFd, buffer, 0, toRead, offset);
      if (bytesRead <= 0) break;
      writeSync(destinationFd, buffer, 0, bytesRead);
      offset += bytesRead;
      remaining -= bytesRead;
    }
  } finally {
    closeSync(destinationFd);
  }
}

function resolveMatchingLogPath(
  fdStat: { dev: bigint; ino: bigint },
  candidates: readonly string[],
): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const candidateStat = statSync(candidate, { bigint: true });
      if (candidateStat.dev === fdStat.dev && candidateStat.ino === fdStat.ino) {
        return candidate;
      }
    } catch {
      // Candidate path does not exist or cannot be inspected.
    }
  }
  return null;
}

function defaultTruncateMatchedLogFile(
  fd: number,
  matchedPath: string,
  info: { dev: bigint; ino: bigint },
): void {
  try {
    ftruncateSync(fd, 0);
  } catch (fdError) {
    // On Windows, O_APPEND descriptors lack FILE_WRITE_DATA for ftruncate; fall back to
    // path truncation only after confirming the path still points to the same file.
    const current = statSync(matchedPath, { bigint: true });
    if (current.dev !== info.dev || current.ino !== info.ino) {
      throw fdError;
    }
    truncateSync(matchedPath, 0);
  }
}

function rotateBackupFiles(logPath: string, maxBackups: number): void {
  for (let index = maxBackups; index >= 2; index -= 1) {
    const from = `${logPath}.${index - 1}`;
    const to = `${logPath}.${index}`;
    if (existsSync(from)) {
      renameSync(from, to);
    }
  }
}

function rotateMatchedLogFile(
  matchedPath: string,
  fileSize: number,
  maxBytes: number,
  maxBackups: number,
): boolean {
  try {
    rotateBackupFiles(matchedPath, maxBackups);
    const readFd = openSync(matchedPath, "r");
    try {
      copyFileTailSync(readFd, fileSize, `${matchedPath}.1`, maxBytes);
    } finally {
      closeSync(readFd);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Enforces a size cap and safe copy-truncate rotation on regular-file stdout/stderr
 * targets (such as launchd/systemd `host.log`) without breaking O_APPEND file descriptors.
 * Never truncates unless the descriptor matches a known log path and its tail backup succeeds.
 */
export function createStdioLogRotator(options: {
  logFile?: SupervisorLogFileOptions;
  env?: NodeJS.ProcessEnv;
  fds?: readonly number[];
  maxBytes?: number;
  maxBackups?: number;
  onWarning?: (message: string) => void;
  truncateFile?: (fd: number, matchedPath: string, info: { dev: bigint; ino: bigint }) => void;
}): { observeBytes: (count: number) => void; checkNow: () => void } {
  const env = options.env ?? process.env;
  const maxBytes =
    options.maxBytes ??
    parsePositiveIntegerEnv(env.PASEO_HOST_LOG_MAX_BYTES) ??
    DEFAULT_STDIO_LOG_MAX_BYTES;
  const maxBackups = options.maxBackups ?? DEFAULT_STDIO_LOG_MAX_BACKUPS;
  if (maxBytes <= 0) {
    return { observeBytes: () => {}, checkNow: () => {} };
  }
  const fds = options.fds ?? [1, 2];
  const onWarning =
    options.onWarning ??
    ((message: string) => {
      process.stderr.write(`${message}\n`);
    });
  const truncateFile = options.truncateFile ?? defaultTruncateMatchedLogFile;
  const candidatePaths: string[] = [];
  if (env.VORTEO_HOST_LOG_PATH?.trim()) candidatePaths.push(env.VORTEO_HOST_LOG_PATH.trim());
  if (options.logFile?.path) {
    const logDir = path.dirname(options.logFile.path);
    // Installed Hosts place daemon.log in <root>/state/host/daemon.log and launchd's
    // host.log in <root>/logs/host.log (two levels up from state/host).
    candidatePaths.push(
      path.resolve(logDir, "../../logs/host.log"),
      path.resolve(logDir, "../logs/host.log"),
      path.resolve(logDir, "host.log"),
    );
  }
  const checkThreshold = Math.min(1024 * 1024, Math.max(1024, Math.floor(maxBytes / 4)));
  let bytesSinceCheck = 0;
  let disabled = false;

  const checkNow = (): void => {
    if (disabled) return;
    bytesSinceCheck = 0;
    const seen = new Set<string>();
    for (const fd of fds) {
      let info: { dev: bigint; ino: bigint; size: bigint; isFile: () => boolean };
      try {
        info = fstatSync(fd, { bigint: true });
      } catch {
        // Ignore closed or non-stat-able descriptors (pipes, sockets, /dev/null).
        continue;
      }
      if (!info.isFile()) continue;
      const identity = `${info.dev}:${info.ino}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const fileSize = Number(info.size);
      if (fileSize < maxBytes) continue;
      const matchedPath = resolveMatchingLogPath(info, candidatePaths);
      if (!matchedPath) continue;
      if (maxBackups > 0 && !rotateMatchedLogFile(matchedPath, fileSize, maxBytes, maxBackups)) {
        continue;
      }
      try {
        truncateFile(fd, matchedPath, info);
      } catch (error) {
        // Never keep copying up to maxBytes on every future check if truncation fails.
        disabled = true;
        const detail = error instanceof Error ? error.message : String(error);
        onWarning(
          `Disabling host.log rotation for this process after truncating ${matchedPath} failed: ${detail}`,
        );
        return;
      }
    }
  };

  const observeBytes = (count: number): void => {
    if (disabled) return;
    bytesSinceCheck += count;
    if (bytesSinceCheck >= checkThreshold) {
      checkNow();
    }
  };

  return { observeBytes, checkNow };
}

interface SupervisorLogFileOptions {
  path: string;
  rotate: {
    maxSize: string;
    maxFiles: number;
  };
}

type WorkerLifecycleMessage =
  | {
      type: "paseo:shutdown";
      reason?: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:ready";
      listen: string;
      serverId: string;
    }
  | {
      type: "paseo:restart";
      reason?: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:maintenance-restart";
      requestId: string;
      generation: string;
      workerPid: number;
      terminateAt: number;
    };

interface SupervisorHeartbeatMessage {
  type: "paseo:supervisor-heartbeat";
  maintenanceRestartProtocol: 1;
}

interface SupervisorGracefulShutdownMessage {
  type: "paseo:graceful-shutdown";
  reason: string;
  terminateAt?: number;
  keepTerminals: boolean;
}

export type SupervisorLifecycleLog = (message: string, fields?: Record<string, unknown>) => void;

interface SupervisorOptions {
  name: string;
  startupMessage: string;
  resolveWorkerEntry: () => string;
  workerArgs?: string[];
  workerEnv?: NodeJS.ProcessEnv;
  workerExecArgv?: string[];
  /** Startup-only lifetime ownership, shared with every trusted controller writer.
   * Native worker custody and settlement remain separate requirements.
   */
  controllerLifetimeFd?: number;
  /**
   * Memory-only owner credential piped from Desktop main. Retained only in supervisor memory
   * and written over stdin to each spawned worker so crash restarts keep it off disk and env.
   */
  desktopOwnerCredential?: string | null;
  /** Injection only. The installed entrypoint never supplies this option. */
  workerLaunch?: SupervisorWorkerLaunchOptions;
  /** Installed native descriptor only. Absence exposes no preparation capability. */
  cooperativeMailbox?: CooperativeMailboxOptions;
  resolveWorkerSpawnSpec?: (workerEntry: string) => {
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
  } | null;
  onWorkerReady?: (message: { listen: string; serverId: string }) => Promise<void> | void;
  onWorkerExit?: () => Promise<void> | void;
  restartOnCrash?: boolean;
  onSupervisorExit?: () => Promise<void> | void;
  // Closes every terminal the worker left. Runs after a kill-intent restart or stop once the
  // worker has exited (also after a forced kill), before a respawn, and on any supervisor
  // exit except a keep-terminals stop. A crash restart keeps terminals and skips it.
  cleanupTerminals?: (log: SupervisorLifecycleLog) => Promise<void>;
  logFile?: SupervisorLogFileOptions;
}

export interface SupervisorController {
  requestShutdown(reason: string, options?: { keepTerminals?: boolean }): void;
  reopenWorkerLaunch?(): Promise<void>;
  workerLaunchState?(): SupervisorWorkerLaunchState;
}

export function parseControllerLifetimeFd(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const fd = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(fd) || fd < 3)
    throw new Error("Controller lifetime descriptor must be an integer at least 3.");
  const info = fstatSync(fd);
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o600 ||
    info.nlink !== 1
  )
    throw new Error("Controller lifetime descriptor requires an owner-controlled mode 0600 file.");
  return fd;
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ?? (typeof code === "number" ? `code ${code}` : "unknown");
}

function parseLifecycleMessage(msg: unknown): WorkerLifecycleMessage | null {
  if (typeof msg !== "object" || msg === null || !("type" in msg)) {
    return null;
  }
  const type = (msg as { type?: unknown }).type;
  if (type === "paseo:shutdown") {
    const { reason, keepTerminals } = msg as { reason?: unknown; keepTerminals?: unknown };
    return {
      type: "paseo:shutdown",
      ...(typeof reason === "string" && reason.trim().length > 0 ? { reason } : {}),
      keepTerminals: keepTerminals === true,
    };
  }
  if (type === "paseo:ready") {
    const { listen, serverId } = msg as { listen?: unknown; serverId?: unknown };
    if (typeof listen !== "string" || listen.trim().length === 0) {
      return null;
    }
    if (typeof serverId !== "string" || serverId.trim().length === 0) {
      return null;
    }
    return { type: "paseo:ready", listen, serverId };
  }
  if (type === "paseo:maintenance-restart")
    return parseMaintenanceRestart(msg as Record<string, unknown>);
  if (type === "paseo:restart") {
    const { reason, keepTerminals } = msg as { reason?: unknown; keepTerminals?: unknown };
    return {
      type: "paseo:restart",
      ...(typeof reason === "string" && reason.trim().length > 0 ? { reason } : {}),
      keepTerminals: keepTerminals === true,
    };
  }
  return null;
}

function parseMaintenanceRestart(
  msg: Record<string, unknown>,
): Extract<WorkerLifecycleMessage, { type: "paseo:maintenance-restart" }> | null {
  const input = msg;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (
    typeof input.requestId !== "string" ||
    !uuid.test(input.requestId) ||
    typeof input.generation !== "string" ||
    !uuid.test(input.generation) ||
    typeof input.workerPid !== "number" ||
    !Number.isSafeInteger(input.workerPid) ||
    input.workerPid <= 0 ||
    typeof input.terminateAt !== "number" ||
    !Number.isSafeInteger(input.terminateAt)
  )
    return null;
  return {
    type: "paseo:maintenance-restart",
    requestId: input.requestId,
    generation: input.generation,
    workerPid: input.workerPid,
    terminateAt: input.terminateAt,
  };
}

function toRotatingFileStreamSize(size: string): string {
  const trimmed = size.trim();
  const match = trimmed.match(/^(\d+)\s*([bBkKmMgG])?$/);
  if (!match) {
    return trimmed;
  }

  const value = match[1];
  const unit = (match[2] ?? "M").toUpperCase();
  return `${value}${unit}`;
}

// daemon.log is best effort: a full disk or a replaced log path must not take the
// supervisor, and with it the worker, down. A failed stream is dropped and a new one
// is opened on the next write, so logging resumes once the file is writable again.
function createDurableLog(
  options: SupervisorLogFileOptions | undefined,
  reportFailure: (message: string) => void,
) {
  let stream: RotatingFileStream | null = null;
  let failing = false;
  let closing = false;

  const open = (logFile: SupervisorLogFileOptions): RotatingFileStream => {
    const next = createRotatingFileStream(path.basename(logFile.path), {
      path: path.dirname(logFile.path),
      size: toRotatingFileStreamSize(logFile.rotate.maxSize),
      maxFiles: logFile.rotate.maxFiles,
    });
    next.on("error", (error) => {
      if (stream === next) {
        stream = null;
      }
      if (!failing) {
        failing = true;
        reportFailure(
          `Cannot write ${logFile.path}, will retry on the next log line: ${error.message}`,
        );
      }
    });
    return next;
  };

  return {
    write(chunk: string | Buffer): void {
      // A write after end() would destroy the stream and discard lines still buffered in it.
      if (!options || closing) {
        return;
      }
      stream ??= open(options);
      stream.write(chunk, (error) => {
        if (!error) {
          failing = false;
        }
      });
    },
    close(): Promise<void> {
      closing = true;
      return new Promise((resolve) => {
        if (!stream) {
          resolve();
          return;
        }
        stream.end(() => resolve());
      });
    },
  };
}

// The program that started the daemon can close its end of stdout or stderr, as
// `paseo daemon run | head -1` does. Drop the output nobody reads and keep supervising
// the worker; daemon.log still records it.
function ignoreClosedOutput(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") {
    throw error;
  }
}

export function runSupervisor(options: SupervisorOptions): SupervisorController {
  const controllerLifetimeFd = parseControllerLifetimeFd(
    options.controllerLifetimeFd === undefined ? undefined : String(options.controllerLifetimeFd),
  );
  if (options.workerLaunch) return runInjectedWorkerSupervisor(options, controllerLifetimeFd);
  const restartOnCrash = options.restartOnCrash ?? false;
  const workerArgs = options.workerArgs ?? process.argv.slice(2);
  const workerEnv = options.workerEnv ?? process.env;
  const workerExecArgv = options.workerExecArgv ?? ["--import", "tsx"];
  const resolveWorkerSpawnSpec = options.resolveWorkerSpawnSpec;
  const desktopOwnerCredential = options.desktopOwnerCredential ?? null;

  let child: ChildProcess | null = null;
  let restarting = false;
  let shuttingDown = false;
  // The resolved terminal decision of the pending restart or stop. It survives the force-kill
  // path, so a hung kill restart still closes terminals before the respawn.
  let pendingKeepTerminals = false;
  let exiting = false;
  let lifecycleFailed = false;
  let publication = Promise.resolve();
  let forceKillTimer: NodeJS.Timeout | null = null;
  let maintenanceRestart: Extract<
    WorkerLifecycleMessage,
    { type: "paseo:maintenance-restart" }
  > | null = null;
  const durableLog = createDurableLog(options.logFile, (message) => {
    process.stderr.write(`[${options.name}] ${message}\n`);
  });

  const writeDurableChunk = (chunk: string | Buffer): void => {
    durableLog.write(chunk);
  };

  const writeLifecycleLog = (message: string, fields: Record<string, unknown> = {}): void => {
    writeDurableChunk(
      `${JSON.stringify({
        level: "info",
        time: new Date().toISOString(),
        pid: process.pid,
        name: options.name,
        msg: message,
        ...fields,
      })}\n`,
    );
  };

  const log = (message: string): void => {
    process.stderr.write(`[${options.name}] ${message}\n`);
    writeLifecycleLog(message);
  };

  const stdioLogRotator = createStdioLogRotator({
    logFile: options.logFile,
    env: workerEnv,
    onWarning: (message) => {
      process.stderr.write(`[${options.name}] ${message}\n`);
      writeLifecycleLog(message, { level: "warn" });
    },
  });
  stdioLogRotator.checkNow();

  // Resolves once the most recent worker's stdout and stderr have closed.
  let workerOutputClosed: Promise<void> = Promise.resolve();
  const drainWorkerOutput = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WORKER_OUTPUT_DRAIN_MS);
    });
    await Promise.race([workerOutputClosed, deadline]);
    clearTimeout(timer!);
  };
  const closeLogStream = (): Promise<void> => durableLog.close();

  const runTerminalCleanup = async (when: string): Promise<void> => {
    if (!options.cleanupTerminals) {
      return;
    }
    writeLifecycleLog("Closing terminals", { when });
    try {
      await options.cleanupTerminals(writeLifecycleLog);
      writeLifecycleLog("Terminal cleanup finished", { when });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`Terminal cleanup not confirmed (${when}): ${message}`);
    }
  };

  const exitSupervisor = (code: number, exitOptions: { keepTerminals?: boolean } = {}): void => {
    if (cooperativeTimer) clearInterval(cooperativeTimer);
    if (exiting) {
      return;
    }
    exiting = true;
    const cleanup =
      exitOptions.keepTerminals === true
        ? Promise.resolve()
        : runTerminalCleanup("supervisor_exit");
    cleanup
      .then(() => options.onSupervisorExit?.())
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        log(`Supervisor exit cleanup failed: ${message}`);
      })
      .then(drainWorkerOutput)
      .then(closeLogStream)
      .finally(() => {
        process.exit(code);
      });
  };

  const clearForceKillTimer = (): void => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
  };

  const scheduleForceKill = (reason: string, terminateAt?: number): void => {
    if (!child) {
      return;
    }
    const currentChild = child;
    clearForceKillTimer();
    forceKillTimer = setTimeout(
      () => {
        forceKillTimer = null;
        if (child !== currentChild) {
          return;
        }
        writeLifecycleLog(
          "Worker did not exit after graceful shutdown request; forcing process tree kill",
          {
            reason,
            supervisorPid: process.pid,
            workerPid: currentChild.pid ?? null,
          },
        );
        void signalProcessTree(currentChild, "SIGKILL").catch((error) => {
          writeLifecycleLog("Failed to force-kill worker process tree", {
            error: error instanceof Error ? error.message : String(error),
            supervisorPid: process.pid,
            workerPid: currentChild.pid ?? null,
          });
        });
      },
      terminateAt === undefined
        ? WORKER_TERMINATION_GRACE_MS
        : Math.max(0, terminateAt - Date.now()),
    );
    // Keep the supervisor alive until this fires or the worker exits (which clears it).
    // An unreferenced timer let a drained supervisor exit first and orphan the worker.
  };

  const spawnWorker = () => {
    let workerEntry: string;
    try {
      // Resolve at spawn time so restarts pick up current filesystem state.
      workerEntry = options.resolveWorkerEntry();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`Failed to resolve worker entry: ${message}`);
      exitSupervisor(1);
      return;
    }

    const spawnSpec = resolveWorkerSpawnSpec?.(workerEntry) ?? null;
    const stdio: StdioOptions = [
      desktopOwnerCredential ? "pipe" : "inherit",
      "pipe",
      "pipe",
      "ipc",
    ];
    const environment = { ...(spawnSpec?.env ?? workerEnv) };
    // Both trusted processes retain the same open-file description until exit.
    // Never unlock it here; ordinary descendants do not inherit extra stdio.
    if (controllerLifetimeFd !== undefined) {
      stdio.push(controllerLifetimeFd);
      environment.PASEO_CONTROLLER_LIFETIME_FD = "4";
    } else {
      delete environment.PASEO_CONTROLLER_LIFETIME_FD;
    }
    writeLifecycleLog("Spawning worker", { workerEntry });
    if (spawnSpec) {
      child = spawn(spawnSpec.command, spawnSpec.args, {
        stdio,
        env: environment,
      });
    } else {
      child = fork(workerEntry, workerArgs, {
        stdio,
        env: environment,
        execArgv: workerExecArgv,
      });
    }
    if (desktopOwnerCredential && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(`${desktopOwnerCredential}\n`);
    }

    const currentChild = child;
    maintenanceRestart = null;
    let workerStreamsClosed = false;
    const closed = new Promise<void>((resolve) => {
      currentChild.once("close", () => {
        workerStreamsClosed = true;
        resolve();
      });
    });
    workerOutputClosed = closed;
    const verifyMaintenanceStreamClosure = async (): Promise<void> => {
      const retained = maintenanceRestart;
      if (!retained || workerStreamsClosed) return;
      let timer: ReturnType<typeof setTimeout>;
      try {
        const expired = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error("Maintenance worker streams did not close before the retained deadline"),
              ),
            Math.max(0, retained.terminateAt - Date.now()),
          );
        });
        // Exit alone does not close pipes inherited by provider descendants.
        // Failure stays uncertainty; never start a replacement behind them.
        // Closed streams are only a necessary check, not full native exit proof.
        await Promise.race([closed, expired]);
      } finally {
        clearTimeout(timer!);
      }
    };
    let reachedReady = false;
    // Serialize endpoint writes with exit/clear before allowing another worker to spawn.
    const heartbeat = setInterval(() => {
      const message: SupervisorHeartbeatMessage = {
        type: "paseo:supervisor-heartbeat",
        maintenanceRestartProtocol: 1,
      };
      if (currentChild.connected) {
        currentChild.send?.(message, (error) => {
          if (error) {
            writeLifecycleLog("Worker heartbeat IPC send failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      } else {
        writeLifecycleLog("Worker heartbeat skipped because IPC channel is disconnected");
      }
    }, WORKER_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    child.on("disconnect", () => {
      writeLifecycleLog("Worker IPC channel disconnected");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      stdioLogRotator.observeBytes(chunk.length);
      writeDurableChunk(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stdioLogRotator.observeBytes(chunk.length);
      writeDurableChunk(chunk);
    });

    child.on("message", (msg: unknown) => {
      const lifecycleMessage = parseLifecycleMessage(msg);
      if (!lifecycleMessage || child !== currentChild) {
        return;
      }

      if (lifecycleMessage.type === "paseo:ready") {
        reachedReady = true;
        writeLifecycleLog("Worker ready", { listen: lifecycleMessage.listen });
        publication = publication
          .then(() =>
            options.onWorkerReady?.({
              listen: lifecycleMessage.listen,
              serverId: lifecycleMessage.serverId,
            }),
          )
          .catch((error) => {
            lifecycleFailed = true;
            const message = error instanceof Error ? error.message : String(error);
            log(`Worker ready callback failed: ${message}`);
            requestShutdown("endpoint_publication_failed");
          });
        return;
      }

      if (lifecycleMessage.type === "paseo:shutdown") {
        const reason = lifecycleMessage.reason ?? "worker_requested_shutdown";
        writeLifecycleLog("Worker requested shutdown", {
          reason,
          keepTerminals: lifecycleMessage.keepTerminals,
        });
        requestShutdown(reason, { keepTerminals: lifecycleMessage.keepTerminals });
        return;
      }

      if (lifecycleMessage.type === "paseo:maintenance-restart") {
        requestMaintenanceRestart(currentChild, lifecycleMessage);
        return;
      }

      const reason = lifecycleMessage.reason ?? "worker_requested_restart";
      writeLifecycleLog("Worker requested restart", {
        reason,
        keepTerminals: lifecycleMessage.keepTerminals,
      });
      requestRestart(reason, lifecycleMessage.keepTerminals);
    });

    child.on("error", (error) => {
      lifecycleFailed = true;
      log(`Worker spawn failed: ${error.message}`);
      exitSupervisor(1);
    });

    child.on("exit", (code, signal) => {
      clearInterval(heartbeat);
      clearForceKillTimer();
      child = null;
      publication = publication
        .then(() => options.onWorkerExit?.())
        .then(verifyMaintenanceStreamClosure)
        .catch((error) => {
          lifecycleFailed = true;
          log(`Worker exit verification failed: ${String(error)}`);
        });
      void publication.then(() => {
        const exitDescriptor = describeExit(code, signal);
        writeLifecycleLog("Worker exited", { code, signal, exit: exitDescriptor });

        if (lifecycleFailed || (!reachedReady && !shuttingDown)) {
          log(`Worker exited before successful readiness (${exitDescriptor}). Supervisor exiting.`);
          exitSupervisor(1);
          return;
        }

        if (shuttingDown) {
          log(`Worker exited (${exitDescriptor}). Supervisor shutting down.`);
          exitSupervisor(0, { keepTerminals: pendingKeepTerminals });
          return;
        }

        const crashed =
          restartOnCrash &&
          ((code !== 0 && code !== null) || (signal !== null && signal !== "SIGTERM"));

        if (restarting || crashed) {
          const closeTerminals = restarting && !pendingKeepTerminals;
          restarting = false;
          pendingKeepTerminals = false;
          log(
            crashed && !closeTerminals
              ? `Worker crashed (${exitDescriptor}). Restarting worker...`
              : `Worker exited (${exitDescriptor}). Restarting worker...`,
          );
          if (!closeTerminals) {
            spawnWorker();
            return;
          }
          // The replacement daemon must never adopt terminals the user asked to close.
          void runTerminalCleanup("before_respawn").then(() => {
            if (!shuttingDown) {
              spawnWorker();
            }
            return;
          });
          return;
        }

        log(`Worker exited (${exitDescriptor}). Supervisor exiting.`);
        exitSupervisor(typeof code === "number" ? code : 1);
        return;
      });
    });
  };

  const cooperativeAttempts = new Set<string>();
  let cooperativeReadPending = false;
  let cooperativeReadFailed = false;
  const cooperativeTimer = options.cooperativeMailbox
    ? setInterval(() => {
        if (cooperativeReadPending || shuttingDown || restarting || !child?.connected) return;
        const worker = child;
        cooperativeReadPending = true;
        void readCooperativeMailbox(options.cooperativeMailbox!)
          .then((reservations) => {
            cooperativeReadFailed = false;
            for (const reservation of reservations) {
              const held = reservation.intent.held;
              if (
                child !== worker ||
                !worker.connected ||
                shuttingDown ||
                restarting ||
                worker.pid !== held.workerPid ||
                reservation.intent.native.supervisor.pid !== process.pid ||
                reservation.intent.native.worker.parentPid !== process.pid ||
                held.terminateAt <= Date.now() ||
                cooperativeAttempts.has(held.generation)
              )
                continue;
              // Consume before the actual retained child channel send. A failed or
              // ambiguous send never removes the generation or creates a retry.
              cooperativeAttempts.add(held.generation);
              worker.send?.({ type: "paseo:cooperative-drain-prepare", reservation }, (error) => {
                if (error)
                  writeLifecycleLog("Cooperative preparation outcome remains unknown", {
                    requestId: held.requestId,
                    generation: held.generation,
                  });
              });
            }
            return undefined;
          })
          .catch((error) => {
            if (!cooperativeReadFailed)
              writeLifecycleLog("Cooperative mailbox observation refused", {
                reason: (error instanceof Error ? error.message : String(error)).slice(0, 240),
              });
            cooperativeReadFailed = true;
          })
          .finally(() => {
            cooperativeReadPending = false;
          });
      }, 1000)
    : null;
  cooperativeTimer?.unref();

  const requestWorkerShutdown = (reason: string, terminateAt?: number): void => {
    if (!child) {
      return;
    }
    const currentChild = child;
    const message: SupervisorGracefulShutdownMessage = {
      type: "paseo:graceful-shutdown",
      reason,
      ...(terminateAt === undefined ? {} : { terminateAt }),
      keepTerminals: pendingKeepTerminals,
    };
    writeLifecycleLog("Supervisor requesting graceful worker shutdown", {
      reason,
      keepTerminals: pendingKeepTerminals,
      supervisorPid: process.pid,
      workerPid: currentChild.pid ?? null,
    });
    if (!currentChild.connected) {
      writeLifecycleLog("Graceful worker shutdown IPC unavailable", {
        reason,
        supervisorPid: process.pid,
        workerPid: currentChild.pid ?? null,
      });
      return;
    }
    currentChild.send?.(message, (error) => {
      if (error) {
        writeLifecycleLog("Graceful worker shutdown IPC send failed", {
          error: error instanceof Error ? error.message : String(error),
          reason,
          supervisorPid: process.pid,
          workerPid: currentChild.pid ?? null,
        });
      }
    });
  };

  const requestMaintenanceRestart = (
    sender: ChildProcess,
    intent: Extract<WorkerLifecycleMessage, { type: "paseo:maintenance-restart" }>,
  ): void => {
    const duplicate =
      maintenanceRestart !== null && JSON.stringify(maintenanceRestart) === JSON.stringify(intent);
    const remaining = intent.terminateAt - Date.now();
    const accepted =
      child === sender &&
      sender.pid === intent.workerPid &&
      (duplicate || (!shuttingDown && !restarting && remaining > 0 && remaining <= 300_000));
    if (accepted && !duplicate) {
      // The coordinator's durable generation reservation precedes this IPC.
      // A lost acceptance is uncertainty, never permission to send another effect.
      maintenanceRestart = intent;
      pendingKeepTerminals = true;
      restarting = true;
      writeLifecycleLog("Maintenance restart accepted", { ...intent, supervisorPid: process.pid });
    }
    if (sender.connected)
      sender.send?.(
        {
          type: "paseo:maintenance-restart-accepted",
          accepted,
          requestId: intent.requestId,
          generation: intent.generation,
          workerPid: intent.workerPid,
          terminateAt: intent.terminateAt,
        },
        (error) => {
          if (error)
            writeLifecycleLog("Maintenance restart acceptance delivery failed", {
              error: String(error),
            });
        },
      );
    if (!accepted || duplicate) return;
    requestWorkerShutdown("approved_maintenance_interruption", intent.terminateAt);
    scheduleForceKill("approved_maintenance_interruption", intent.terminateAt);
  };

  const requestRestart = (reason: string, keepTerminals: boolean) => {
    if (!child || restarting || shuttingDown) {
      return;
    }
    restarting = true;
    pendingKeepTerminals = keepTerminals;
    writeLifecycleLog("Restart requested", { reason, keepTerminals });
    log(`${reason}. Stopping worker for restart...`);
    requestWorkerShutdown(reason);
    scheduleForceKill(reason);
  };

  const requestShutdown = (reason: string, shutdownOptions: { keepTerminals?: boolean } = {}) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    restarting = false;
    pendingKeepTerminals = shutdownOptions.keepTerminals === true;
    writeLifecycleLog("Supervisor shutdown requested", {
      reason,
      keepTerminals: pendingKeepTerminals,
    });
    log(`${reason}. Stopping worker...`);
    if (!child) {
      void publication.then(() => {
        exitSupervisor(lifecycleFailed ? 1 : 0, { keepTerminals: pendingKeepTerminals });
        return;
      });
      return;
    }
    // A later stop request may not extend a maintenance termination budget.
    requestWorkerShutdown(reason, maintenanceRestart?.terminateAt);
    scheduleForceKill(reason, maintenanceRestart?.terminateAt);
  };

  const forwardSignal = (signal: NodeJS.Signals) => {
    requestShutdown(`supervisor_received_${signal}`);
  };

  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.stdout.on("error", ignoreClosedOutput);
  process.stderr.on("error", ignoreClosedOutput);

  process.stdout.write(`[${options.name}] ${options.startupMessage}\n`);
  writeLifecycleLog(options.startupMessage);
  spawnWorker();

  return { requestShutdown };
}

function runInjectedWorkerSupervisor(
  options: SupervisorOptions,
  controllerLifetimeFd: number | undefined,
): SupervisorController {
  const launch = options.workerLaunch;
  if (!launch || launch.supervisor.pid !== process.pid)
    throw new Error("Injected custody must bind the actual NodeSupervisor PID");
  const durableLog = createDurableLog(options.logFile, (message) =>
    process.stderr.write(`[${options.name}] ${message}\n`),
  );
  const report = (message: string): void => {
    process.stderr.write(`[${options.name}] ${message}\n`);
    durableLog.write(
      `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, name: options.name, msg: message })}\n`,
    );
  };
  let heartbeat: NodeJS.Timeout | null = null;
  const onInterrupt = (): void => adapter.shutdown("supervisor_received_SIGINT");
  const onTerminate = (): void => adapter.shutdown("supervisor_received_SIGTERM");
  const adapter = createSupervisorWorkerLaunch(launch, {
    controllerLifetimeFd,
    restartOnCrash: options.restartOnCrash ?? false,
    onReady: (message) => options.onWorkerReady?.(message),
    onWorkerExit: () => options.onWorkerExit?.(),
    report,
    onExit: async (code) => {
      if (heartbeat) clearInterval(heartbeat);
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onTerminate);
      try {
        await options.onSupervisorExit?.();
      } finally {
        await durableLog.close();
      }
      process.exit(code);
    },
  });
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  process.stdout.write(`[${options.name}] ${options.startupMessage}\n`);
  // Reuse the supervisor heartbeat cadence for read-only reconciliation. Only
  // exact native settlement can cause a fresh request through the lifecycle owner.
  heartbeat = setInterval(() => {
    adapter.heartbeat();
    void adapter.reopen().catch((error) => report(String(error)));
  }, WORKER_HEARTBEAT_INTERVAL_MS);
  void adapter.reopen().catch((error) => report(String(error)));
  return {
    requestShutdown: adapter.shutdown,
    reopenWorkerLaunch: adapter.reopen,
    workerLaunchState: adapter.snapshot,
  };
}

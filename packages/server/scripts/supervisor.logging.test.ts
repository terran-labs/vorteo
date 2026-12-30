import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { describe, expect, test } from "vitest";
import { isPlatform } from "../src/test-utils/platform.js";
import { resolveSupervisorLogFile } from "./supervisor-log-config.js";
import { createStdioLogRotator } from "./supervisor.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const supervisorPath = fileURLToPath(new URL("./supervisor.ts", import.meta.url));

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runSupervisorFixture(options: {
  workerSource: string;
  restartOnCrash?: boolean;
  timeoutMs?: number;
  /** POSIX RLIMIT_FSIZE for the supervisor, in 512-byte blocks: writes past it fail like a full disk. */
  fileSizeLimitBlocks?: number;
  /** Occupy the log path with a directory so the supervisor cannot open daemon.log. */
  blockLogPath?: boolean;
  /** Close the reading end of the supervisor's stdout and stderr as soon as it starts. */
  closeOutput?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  log: string;
  stdout: string;
  stderr: string;
}> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "paseo-supervisor-log-"));
  const logPath = path.join(tempDir, "daemon.log");
  const workerPath = path.join(tempDir, "worker.mjs");
  const runnerPath = path.join(tempDir, "runner.mjs");

  if (options.blockLogPath) {
    await mkdir(logPath);
  }
  await writeFile(
    workerPath,
    `process.send?.({ type: "paseo:ready", listen: "fixture", serverId: "srv_fixture" });\n${options.workerSource}`,
  );
  await writeFile(
    runnerPath,
    `
      import { runSupervisor } from ${JSON.stringify(pathToFileURL(supervisorPath).href)};

      runSupervisor({
        name: "TestSupervisor",
        startupMessage: "starting fixture",
        resolveWorkerEntry: () => ${JSON.stringify(workerPath)},
        workerArgs: [],
        workerEnv: process.env,
        workerExecArgv: [],
        restartOnCrash: ${JSON.stringify(options.restartOnCrash ?? false)},
        logFile: {
          path: ${JSON.stringify(logPath)},
          rotate: { maxSize: "1m", maxFiles: 2 },
        },
      });
    `,
  );

  const startedAt = Date.now();
  const runnerArgs = [process.execPath, "--import", "tsx", runnerPath];
  const [command, ...args] =
    options.fileSizeLimitBlocks === undefined
      ? runnerArgs
      : [
          "/bin/sh",
          "-c",
          `ulimit -f ${options.fileSizeLimitBlocks} && exec "$@"`,
          "sh",
          ...runnerArgs,
        ];
  const child = spawn(command, args, {
    cwd: repoRoot,
    // A Node color-conflict warning can hit closed stderr before runSupervisor installs
    // its pipe-error handlers. This fixture exercises the supervisor's own output.
    env: { ...process.env, ...options.env, NO_COLOR: undefined, FORCE_COLOR: undefined },
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (options.closeOutput) {
    child.stdout.destroy();
    child.stderr.destroy();
  }

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("supervisor fixture timed out"));
    }, options.timeoutMs ?? 10_000);

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (exitCode, exitSignal) => {
      clearTimeout(timeout);
      resolve({ code: exitCode, signal: exitSignal });
    });
  });

  const log = await readLogIfWritten(logPath);
  return { code, signal, elapsedMs: Date.now() - startedAt, log, stdout, stderr };
}

async function readLogIfWritten(logPath: string): Promise<string> {
  try {
    return await readFile(logPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

describe("supervisor durable logging", () => {
  test("resolves rotation defaults", () => {
    const paseoHome = path.join(path.sep, "tmp", "paseo-home");
    const logFile = resolveSupervisorLogFile(paseoHome, {}, {});

    expect(logFile).toEqual({
      path: path.join(paseoHome, "daemon.log"),
      rotate: { maxSize: "10m", maxFiles: 10 },
    });
  });

  test("lets persisted rotation override env rotation defaults", () => {
    const paseoHome = path.join(path.sep, "tmp", "paseo-home");
    const logFile = resolveSupervisorLogFile(
      paseoHome,
      {
        log: {
          file: {
            path: "logs/daemon.log",
            rotate: { maxSize: "25m", maxFiles: 4 },
          },
        },
      },
      {
        PASEO_LOG_ROTATE_SIZE: "200m",
        PASEO_LOG_ROTATE_COUNT: "12",
      },
    );

    expect(logFile).toEqual({
      path: path.resolve(paseoHome, "logs", "daemon.log"),
      rotate: { maxSize: "25m", maxFiles: 4 },
    });
  });

  test("uses env rotation when persisted rotation is absent", () => {
    const paseoHome = path.join(path.sep, "tmp", "paseo-home");
    const logFile = resolveSupervisorLogFile(
      paseoHome,
      {},
      {
        PASEO_LOG_ROTATE_SIZE: "50m",
        PASEO_LOG_ROTATE_COUNT: "8",
      },
    );

    expect(logFile).toEqual({
      path: path.join(paseoHome, "daemon.log"),
      rotate: { maxSize: "50m", maxFiles: 8 },
    });
  });

  test("writes supervised worker stdout and stderr to daemon.log", async () => {
    const result = await runSupervisorFixture({
      workerSource: `
        process.stdout.write('{"level":30,"msg":"worker-json-stdout"}\\n');
        process.stderr.write('{"level":50,"msg":"worker-json-stderr"}\\n');
        process.exit(0);
      `,
    });

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.log).toContain('"worker-json-stdout"');
    expect(result.log).toContain('"worker-json-stderr"');
    expect(result.stdout).toContain('"worker-json-stdout"');
    expect(result.stderr).toContain('"worker-json-stderr"');
  });

  test.each([
    { colors: "inherited", env: {} },
    { colors: "conflicting", env: { NO_COLOR: "1", FORCE_COLOR: "1" } },
  ])(
    "keeps supervising the worker when nobody reads its stdout or stderr with $colors colors",
    async ({ env }) => {
      const result = await runSupervisorFixture({
        closeOutput: true,
        env,
        workerSource: `
        process.on("message", (message) => {
          if (message?.type === "paseo:graceful-shutdown") process.exit(0);
        });
        process.stdout.write("first stdout line\\n");
        process.stderr.write("first stderr line\\n");
        setTimeout(() => {
          process.stdout.write("later stdout line\\n");
          process.send?.({ type: "paseo:shutdown", reason: "closed_output_probe" });
        }, 500);
        setInterval(() => {}, 1000);
      `,
      });

      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.log).toContain("first stderr line\n");
      expect(result.log).toContain("later stdout line\n");
      expect(result.log).toContain('"reason":"closed_output_probe"');
    },
  );

  test("preserves raw non-JSON stdout and stderr lines", async () => {
    const result = await runSupervisorFixture({
      workerSource: `
        process.stdout.write('raw stdout line\\n');
        process.stderr.write('raw stderr line\\n');
        process.exit(0);
      `,
    });

    expect(result.log).toContain("raw stdout line\n");
    expect(result.log).toContain("raw stderr line\n");
  });

  // POSIX-only, like the descendant stdio test below: on Windows CI the child's late write never
  // reached the supervisor through the inherited pipe, so the scenario cannot be staged there.
  test.skipIf(isPlatform("win32"))(
    "records output that arrives after the worker exits",
    async () => {
      // A child holding the worker's stdout writes after the worker has exited, as a worker's last
      // output does when exit is reported before its pipes drain. Closing daemon.log right after
      // the exit used to drop that output, and the late write destroyed the buffered exit lines.
      const result = await runSupervisorFixture({
        workerSource: `
        import { spawn } from "node:child_process";
        spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write('late stdout line\\n'), 300)"], {
          stdio: ["ignore", "inherit", "inherit"],
        }).unref();
        process.exit(0);
      `,
      });

      expect(result.code).toBe(0);
      expect(result.log).toContain("late stdout line\n");
      expect(result.log).toContain('"msg":"Worker exited"');
      expect(result.log).toContain("Supervisor exiting");
    },
  );

  test("logs the worker shutdown reason before requesting graceful shutdown", async () => {
    const result = await runSupervisorFixture({
      workerSource: `
        process.on("message", (message) => {
          if (message?.type === "paseo:graceful-shutdown") process.exit(0);
        });
        process.send?.({ type: "paseo:shutdown", reason: "client_shutdown_rpc" });
        setInterval(() => {}, 1000);
      `,
    });

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.log).toContain('"msg":"Worker requested shutdown"');
    expect(result.log).toContain('"reason":"client_shutdown_rpc"');
    expect(result.log).toContain('"msg":"Supervisor requesting graceful worker shutdown"');
    expect(result.log).toContain('"workerPid":');
  });

  test("lets the worker clean up its descendant before supervised shutdown", async () => {
    const result = await runSupervisorFixture({
      workerSource: `
        import { spawn } from "node:child_process";

        const descendant = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { detached: true, stdio: "ignore" },
        );
        descendant.unref();
        process.stdout.write(\`DESCENDANT_PID=\${descendant.pid}\\n\`);

        process.on("message", (message) => {
          if (message?.type !== "paseo:graceful-shutdown") return;
          descendant.once("exit", () => {
            process.stdout.write("GRACEFUL_CLEANUP_RAN\\n");
            process.exit(0);
          });
          descendant.kill("SIGTERM");
        });

        process.send?.({ type: "paseo:shutdown", reason: "descendant_cleanup_probe" });
        setInterval(() => {}, 1000);
      `,
    });

    const descendantPid = Number.parseInt(
      result.stdout.match(/DESCENDANT_PID=(\d+)/)?.[1] ?? "",
      10,
    );
    expect(Number.isInteger(descendantPid)).toBe(true);

    const descendantSurvived = isProcessRunning(descendantPid);
    if (descendantSurvived) {
      process.kill(descendantPid, "SIGKILL");
    }

    expect.soft(result.stdout).toContain("GRACEFUL_CLEANUP_RAN");
    expect(descendantSurvived).toBe(false);
  });

  test("does not restart a worker based on heartbeat absence", async () => {
    const result = await runSupervisorFixture({
      timeoutMs: 20_000,
      workerSource: `
        import { existsSync, writeFileSync } from "node:fs";

        process.on("message", (message) => {
          if (message?.type === "paseo:graceful-shutdown") process.exit(0);
        });
        const marker = process.argv[1] + ".started";
        if (!existsSync(marker)) {
          writeFileSync(marker, "started");
          setTimeout(() => {
            process.send?.({ type: "paseo:shutdown", reason: "silent_worker_test_complete" });
          }, 16_000);
          setInterval(() => {}, 1_000);
        } else {
          process.send?.({ type: "paseo:shutdown", reason: "unexpected_silent_worker_restart" });
          setInterval(() => {}, 1_000);
        }
      `,
    });

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.log).toContain('"reason":"silent_worker_test_complete"');
    expect(result.log).not.toContain('"reason":"unexpected_silent_worker_restart"');
    expect(result.log).not.toContain('"msg":"Worker heartbeat timed out; restarting worker"');
  }, 25_000);

  test("forces shutdown when a worker ignores the graceful shutdown request", async () => {
    const result = await runSupervisorFixture({
      timeoutMs: 15_000,
      workerSource: `
          process.send?.({ type: "paseo:shutdown", reason: "stalled_worker_shutdown" });
          setInterval(() => {}, 1_000);
        `,
    });

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.log).toContain('"reason":"stalled_worker_shutdown"');
    expect(result.log).toContain(
      '"msg":"Worker did not exit after graceful shutdown request; forcing process tree kill"',
    );
  }, 20_000);

  test.skipIf(isPlatform("win32"))(
    "restarts after worker exit while a descendant retains the worker stdio",
    async () => {
      const result = await runSupervisorFixture({
        timeoutMs: 7_000,
        workerSource: `
          import { spawn } from "node:child_process";
          import { existsSync, writeFileSync } from "node:fs";

          process.on("message", (message) => {
            if (message?.type === "paseo:graceful-shutdown") process.exit(0);
          });
          const marker = process.argv[1] + ".started";
          if (!existsSync(marker)) {
            writeFileSync(marker, "started");
            const descendant = spawn(
              process.execPath,
              ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 4000)"],
              { detached: true, stdio: ["ignore", "inherit", "inherit"] },
            );
            descendant.unref();
            process.send?.({ type: "paseo:restart", reason: "stdio_descendant" });
            setInterval(() => {}, 1000);
          } else {
            process.send?.({ type: "paseo:shutdown", reason: "stdio_restart_complete" });
            setInterval(() => {}, 1000);
          }
        `,
      });

      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.elapsedMs).toBeLessThan(2_500);
      expect(result.log).toContain('"reason":"stdio_descendant"');
      expect(result.log).toContain("Restarting worker");
    },
    7_000,
  );

  // POSIX-only: Windows reports the worker self-kill as an exit code, not SIGKILL.
  test.skipIf(isPlatform("win32"))(
    "logs worker signal exits even when the worker cannot log",
    async () => {
      const result = await runSupervisorFixture({
        workerSource: `
        process.kill(process.pid, "SIGKILL");
      `,
      });

      expect(result.code).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.log).toContain('"msg":"Worker exited"');
      expect(result.log).toContain('"signal":"SIGKILL"');
      expect(result.log).toContain("Supervisor exiting");
    },
  );

  // POSIX-only: RLIMIT_FSIZE is how the test makes daemon.log writes fail.
  test.skipIf(isPlatform("win32"))(
    "keeps supervising the worker when daemon.log can no longer be written",
    async () => {
      const result = await runSupervisorFixture({
        fileSizeLimitBlocks: 128,
        workerSource: `
          process.on("message", (message) => {
            if (message?.type === "paseo:graceful-shutdown") process.exit(0);
          });
          const line = '{"level":30,"msg":"' + "x".repeat(1000) + '"}\\n';
          for (let i = 0; i < 200; i += 1) process.stdout.write(line);
          setTimeout(() => {
            process.send?.({ type: "paseo:shutdown", reason: "log_write_failure_probe" });
          }, 1000);
          setInterval(() => {}, 1000);
        `,
      });

      expect(result.stderr).not.toContain("Unhandled 'error' event");
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
    },
  );

  test("resumes writing daemon.log once the log path is writable again", async () => {
    const result = await runSupervisorFixture({
      blockLogPath: true,
      workerSource: `
        import { rmdirSync } from "node:fs";

        process.on("message", (message) => {
          if (message?.type === "paseo:graceful-shutdown") process.exit(0);
        });
        process.stdout.write("line while daemon.log is blocked\\n");
        setTimeout(() => {
          rmdirSync(process.argv[1].replace(/worker\\.mjs$/, "daemon.log"));
          process.stdout.write("line after daemon.log is writable\\n");
          setTimeout(() => {
            process.send?.({ type: "paseo:shutdown", reason: "log_recovery_probe" });
          }, 200);
        }, 500);
        setInterval(() => {}, 1000);
      `,
    });

    expect(result.code).toBe(0);
    expect(result.log).toContain("line after daemon.log is writable\n");
    expect(result.log).toContain('"reason":"log_recovery_probe"');
  });

  test("caps and copy-rotates redirected host.log without breaking O_APPEND writes", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "paseo-host-log-rotator-"));
    const hostLog = path.join(tempDir, "host.log");
    const fd = openSync(hostLog, "a", 0o600);
    try {
      const rotator = createStdioLogRotator({
        env: { VORTEO_HOST_LOG_PATH: hostLog },
        fds: [fd],
        maxBytes: 4_096,
        maxBackups: 2,
      });

      const firstBatch = Buffer.from("A".repeat(5_000));
      writeSync(fd, firstBatch);
      rotator.observeBytes(firstBatch.length);

      expect((await stat(hostLog)).size).toBe(0);
      expect((await readFile(`${hostLog}.1`, "utf8")).length).toBe(4_096);

      // Next O_APPEND write starts cleanly at offset 0 and rotates .1 -> .2 on second overflow.
      const secondBatch = Buffer.from("B".repeat(4_500));
      writeSync(fd, secondBatch);
      rotator.observeBytes(secondBatch.length);

      expect((await stat(hostLog)).size).toBe(0);
      expect((await readFile(`${hostLog}.1`, "utf8")).startsWith("B")).toBe(true);
      expect((await readFile(`${hostLog}.2`, "utf8")).startsWith("A")).toBe(true);

      const finalLine = Buffer.from("tail-after-rotate\n");
      writeSync(fd, finalLine);
      expect(await readFile(hostLog, "utf8")).toBe("tail-after-rotate\n");
    } finally {
      closeSync(fd);
    }
  });

  test("resolves installed <root>/logs/host.log from <root>/state/host/daemon.log without env var", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-installed-layout-"));
    const stateHostDir = path.join(root, "state", "host");
    const logsDir = path.join(root, "logs");
    await mkdir(stateHostDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    const daemonLog = path.join(stateHostDir, "daemon.log");
    const hostLog = path.join(logsDir, "host.log");
    const fd = openSync(hostLog, "a", 0o600);
    try {
      const rotator = createStdioLogRotator({
        logFile: { path: daemonLog, rotate: { maxSize: "10M", maxFiles: 10 } },
        env: {},
        fds: [fd],
        maxBytes: 4_096,
        maxBackups: 2,
      });

      const payload = Buffer.from("X".repeat(2_000) + "Y".repeat(4_096));
      writeSync(fd, payload);
      rotator.checkNow();

      expect((await stat(hostLog)).size).toBe(0);
      expect(await readFile(`${hostLog}.1`, "utf8")).toBe("Y".repeat(4_096));
    } finally {
      closeSync(fd);
    }
  });

  test("never truncates host.log when no candidate path matches or backup write fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-no-truncate-"));
    const unmatchedLog = path.join(root, "unmatched.log");
    const unmatchedFd = openSync(unmatchedLog, "a", 0o600);
    const blockedLog = path.join(root, "blocked.log");
    const blockedFd = openSync(blockedLog, "a", 0o600);
    try {
      // Case 1: descriptor does not match any candidate path -> must NOT truncate.
      writeSync(unmatchedFd, Buffer.from("U".repeat(5_000)));
      const unmatchedRotator = createStdioLogRotator({
        logFile: {
          path: path.join(root, "state", "host", "daemon.log"),
          rotate: { maxSize: "10M", maxFiles: 10 },
        },
        env: {},
        fds: [unmatchedFd],
        maxBytes: 4_096,
        maxBackups: 2,
      });
      unmatchedRotator.checkNow();
      expect((await stat(unmatchedLog)).size).toBe(5_000);

      // Case 2: backup target (<log>.1) cannot be rotated or overwritten -> must NOT truncate.
      await mkdir(`${blockedLog}.1`);
      await mkdir(`${blockedLog}.2`);
      await writeFile(path.join(`${blockedLog}.2`, "keep"), "x");
      writeSync(blockedFd, Buffer.from("B".repeat(5_000)));
      const blockedRotator = createStdioLogRotator({
        env: { VORTEO_HOST_LOG_PATH: blockedLog },
        fds: [blockedFd],
        maxBytes: 4_096,
        maxBackups: 2,
      });
      blockedRotator.checkNow();
      expect((await stat(blockedLog)).size).toBe(5_000);
    } finally {
      closeSync(unmatchedFd);
      closeSync(blockedFd);
    }
  });

  test("disables further rotation with one warning when truncating host.log fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-truncate-fail-"));
    const hostLog = path.join(root, "host.log");
    const fd = openSync(hostLog, "a", 0o600);
    const warnings: string[] = [];
    let truncateAttempts = 0;
    try {
      const rotator = createStdioLogRotator({
        env: { VORTEO_HOST_LOG_PATH: hostLog },
        fds: [fd],
        maxBytes: 4_096,
        maxBackups: 2,
        onWarning: (message) => warnings.push(message),
        truncateFile: () => {
          truncateAttempts += 1;
          throw new Error("EACCES: truncate denied");
        },
      });

      writeSync(fd, Buffer.from("A".repeat(5_000)));
      rotator.checkNow();
      expect(truncateAttempts).toBe(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Disabling host.log rotation");
      expect(await readFile(`${hostLog}.1`, "utf8")).toBe("A".repeat(4_096));

      // Overwrite the backup sentinel and append more log data; later checks must not
      // retry rotation, rewrite the backup, or emit duplicate warnings.
      await writeFile(`${hostLog}.1`, "sentinel");
      writeSync(fd, Buffer.from("B".repeat(5_000)));
      rotator.observeBytes(5_000);
      rotator.checkNow();

      expect(truncateAttempts).toBe(1);
      expect(warnings).toHaveLength(1);
      expect(await readFile(`${hostLog}.1`, "utf8")).toBe("sentinel");
    } finally {
      closeSync(fd);
    }
  });
});

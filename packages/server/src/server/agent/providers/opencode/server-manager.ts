import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import type { Logger } from "pino";

import { findExecutable } from "../../../../executable-resolution/executable-resolution.js";
import { spawnProcess, type SpawnProcessOptions } from "../../../../utils/spawn.js";
import { terminateWithTreeKill, type ProcessTerminator } from "../../../../utils/tree-kill.js";
import type { ManagedProcessRegistry } from "../../../managed-processes/managed-processes.js";
import {
  createProviderEnv,
  resolveProviderCommandPrefix,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { resolveOpenCodeHomeDir } from "./paths.js";
import {
  OpenCodeEventConsumer,
  type OpenCodeEventConsumerFactory,
  type OpenCodeEventSource,
} from "./event-consumer.js";

/** Budget for the OpenCode HTTP server to become usable after spawn. */
export const OPENCODE_SERVER_STARTUP_TIMEOUT_MS = 30_000;
/** One stalled SSE attempt plus enough time for the consumer's retry. */
export const OPENCODE_EVENT_STREAM_READY_TIMEOUT_MS = 45_000;
const OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000;
const OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;

class OpenCodeShutdownError extends Error {
  constructor() {
    super("OpenCode server manager is shutting down");
    this.name = "OpenCodeShutdownError";
  }
}

class OpenCodeGenerationUnavailableError extends Error {
  constructor() {
    super("OpenCode server did not remain available after 3 acquisition attempts");
    this.name = "OpenCodeGenerationUnavailableError";
  }
}

class OpenCodeCleanupUnverifiedError extends Error {
  constructor(readonly pid: number | null) {
    super("OpenCode helper cleanup remains unverified");
    this.name = "OpenCodeCleanupUnverifiedError";
  }
}

export interface OpenCodeServerAcquisition {
  environment: Record<string, string>;
  server: { port: number; url: string };
  events: OpenCodeEventSource;
  release: () => Promise<void>;
}

export interface OpenCodeServerManagerLike {
  acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireCatalog?(options: {
    force: boolean;
    signal?: AbortSignal;
  }): Promise<OpenCodeServerAcquisition>;
  acquireDedicated(env: Record<string, string>): Promise<OpenCodeServerAcquisition>;
  acquireExisting(url: string): OpenCodeServerAcquisition | null;
  shutdown(): Promise<void>;
}

interface OpenCodeCleanupAttempt {
  status: "running" | "failed";
  result: Promise<void>;
}

interface OpenCodeServerLane {
  currentServer: OpenCodeServerGeneration | null;
  startPromise: Promise<OpenCodeServerGeneration> | null;
  newServerPromise: Promise<OpenCodeServerGeneration> | null;
  retirePromise: Promise<void> | null;
  retiredServers: Set<OpenCodeServerGeneration>;
  decorateBridge: boolean;
}

export interface OpenCodeServerGeneration {
  lane: OpenCodeServerLane;
  environment: Record<string, string>;
  process: ChildProcess;
  port: number;
  url: string;
  refCount: number;
  retired: boolean;
  ready: Promise<void>;
  events: OpenCodeEventConsumer;
  cleanup?: OpenCodeCleanupAttempt;
  managedProcessId?: string;
  managedProcessRecord?: Promise<{ id: string } | null>;
}

export type OpenCodePortAllocator = () => Promise<number>;
export type OpenCodeCommandPrefixResolver = () => Promise<{ command: string; args: string[] }>;
export type OpenCodeServerProcessSpawner = (
  command: string,
  args: string[],
  options: SpawnProcessOptions,
) => ChildProcess;

export interface OpenCodeServerManagerOptions {
  logger: Logger;
  baseEnv?: SpawnProcessOptions["baseEnv"];
  runtimeSettings?: ProviderRuntimeSettings;
  managedProcesses?: ManagedProcessRegistry;
  terminateProcess?: ProcessTerminator;
  portAllocator?: OpenCodePortAllocator;
  resolveCommandPrefix?: OpenCodeCommandPrefixResolver;
  resolveHomeDir?: () => string;
  spawnServerProcess?: OpenCodeServerProcessSpawner;
  createEventSource?: OpenCodeEventConsumerFactory;
  decorateServerEnv?: (env: Record<string, string>) => Record<string, string>;
}

export class OpenCodeServerManager implements OpenCodeServerManagerLike {
  private static instance: OpenCodeServerManager | null = null;
  private static exitHandlerRegistered = false;
  private readonly sessionLane: OpenCodeServerLane = {
    currentServer: null,
    startPromise: null,
    newServerPromise: null,
    retirePromise: null,
    retiredServers: new Set(),
    decorateBridge: true,
  };
  // Catalog requests never need Paseo session tools. Keep their undecorated
  // generations separate so session reuse cannot inherit a bridge-less server.
  private readonly catalogLane: OpenCodeServerLane = {
    currentServer: null,
    startPromise: null,
    newServerPromise: null,
    retirePromise: null,
    retiredServers: new Set(),
    decorateBridge: false,
  };
  private shutdownEpoch = 0;
  private shutdownPromise: Promise<void> | null = null;
  // Track spawned generations before callers attach them to a lane.
  private readonly servers = new Set<OpenCodeServerGeneration>();
  private readonly logger: Logger;
  private readonly baseEnv?: SpawnProcessOptions["baseEnv"];
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly runtimeSettingsKey: string;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly terminateProcess: ProcessTerminator;
  private readonly portAllocator: OpenCodePortAllocator;
  private readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver;
  private readonly resolveHomeDir: () => string;
  private readonly spawnServerProcess: OpenCodeServerProcessSpawner;
  private readonly createEventSource: OpenCodeEventConsumerFactory;
  private readonly decorateServerEnv?: (env: Record<string, string>) => Record<string, string>;

  constructor(options: OpenCodeServerManagerOptions) {
    this.logger = options.logger;
    this.baseEnv = options.baseEnv;
    this.runtimeSettings = options.runtimeSettings;
    this.runtimeSettingsKey = JSON.stringify(this.runtimeSettings ?? {});
    this.managedProcesses = options.managedProcesses;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.portAllocator = options.portAllocator ?? findAvailablePort;
    this.resolveCommandPrefix =
      options.resolveCommandPrefix ??
      (() => resolveProviderCommandPrefix(this.runtimeSettings?.command, resolveOpenCodeBinary));
    this.resolveHomeDir = options.resolveHomeDir ?? resolveOpenCodeHomeDir;
    this.spawnServerProcess = options.spawnServerProcess ?? spawnProcess;
    this.createEventSource =
      options.createEventSource ?? ((input) => new OpenCodeEventConsumer(input));
    this.decorateServerEnv = options.decorateServerEnv;
  }

  static getInstance(
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
    options: Omit<OpenCodeServerManagerOptions, "logger" | "runtimeSettings"> = {},
  ): OpenCodeServerManager {
    const nextSettingsKey = JSON.stringify(runtimeSettings ?? {});
    if (!OpenCodeServerManager.instance) {
      OpenCodeServerManager.instance = new OpenCodeServerManager({
        logger,
        runtimeSettings,
        ...options,
      });
      OpenCodeServerManager.registerExitHandler();
    } else if (OpenCodeServerManager.instance.runtimeSettingsKey !== nextSettingsKey) {
      logger.warn(
        {
          existingRuntimeSettings: OpenCodeServerManager.instance.runtimeSettingsKey,
          requestedRuntimeSettings: nextSettingsKey,
        },
        "OpenCode server manager already initialized with different runtime settings",
      );
    }
    return OpenCodeServerManager.instance;
  }

  private static registerExitHandler(): void {
    if (OpenCodeServerManager.exitHandlerRegistered) {
      return;
    }
    OpenCodeServerManager.exitHandlerRegistered = true;

    const cleanup = () => {
      const instance = OpenCodeServerManager.instance;
      if (!instance) return;
      void instance.shutdown().catch((failure: unknown) => {
        instance.logger.warn({ err: failure }, "OpenCode shutdown cleanup remains unverified");
      });
    };

    process.on("exit", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("SIGINT", cleanup);
  }

  async acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    this.assertCleanupSettled();
    signal?.throwIfAborted();
    const epoch = this.shutdownEpoch;
    const server = await waitForServerAcquisition(
      this.getCurrentServer(this.sessionLane, signal),
      signal,
    );
    this.assertAcquisitionActive(epoch, signal);
    return this.acquireServer(server);
  }

  async acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    this.assertCleanupSettled();
    signal?.throwIfAborted();
    const epoch = this.shutdownEpoch;
    const server = await waitForServerAcquisition(
      this.getNewServer(this.sessionLane, signal),
      signal,
    );
    this.assertAcquisitionActive(epoch, signal);
    return this.acquireServer(server);
  }

  async acquireCatalog(options: {
    force: boolean;
    signal?: AbortSignal;
  }): Promise<OpenCodeServerAcquisition> {
    if (!this.decorateServerEnv) {
      return options.force ? this.acquireNew(options.signal) : this.acquireCurrent(options.signal);
    }
    this.assertCleanupSettled();
    options.signal?.throwIfAborted();
    const epoch = this.shutdownEpoch;
    const operation = options.force
      ? this.getNewServer(this.catalogLane, options.signal)
      : this.getCurrentServer(this.catalogLane, options.signal);
    const server = await waitForServerAcquisition(operation, options.signal);
    this.assertAcquisitionActive(epoch, options.signal);
    return this.acquireServer(server);
  }

  async acquireDedicated(env: Record<string, string>): Promise<OpenCodeServerAcquisition> {
    this.assertCleanupSettled();
    const epoch = this.shutdownEpoch;
    const server = await this.startServer(env);
    this.assertAcquisitionActive(epoch);
    server.retired = true;
    this.sessionLane.retiredServers.add(server);
    const acquisition = this.acquireServer(server);
    try {
      await server.ready;
      this.assertAcquisitionActive(epoch);
      this.assertCleanupSettled();
      if (server.cleanup) throw new OpenCodeCleanupUnverifiedError(server.process.pid ?? null);
      return acquisition;
    } catch (error) {
      await acquisition.release();
      throw error;
    }
  }

  acquireExisting(url: string): OpenCodeServerAcquisition | null {
    this.assertCleanupSettled();
    const server = this.findLiveServerByUrl(url);
    return server ? this.acquireServer(server) : null;
  }

  private findLiveServerByUrl(url: string): OpenCodeServerGeneration | null {
    const servers = [
      ...(this.sessionLane.currentServer ? [this.sessionLane.currentServer] : []),
      ...Array.from(this.sessionLane.retiredServers),
    ];
    return servers.find((server) => server.url === url && this.isServerLive(server)) ?? null;
  }

  private isServerLive(server: OpenCodeServerGeneration): boolean {
    return (
      !server.cleanup &&
      !server.process.killed &&
      server.process.exitCode === null &&
      server.process.signalCode === null
    );
  }

  private acquireServer(server: OpenCodeServerGeneration): OpenCodeServerAcquisition {
    this.assertCleanupSettled();
    if (server.cleanup) throw new OpenCodeCleanupUnverifiedError(server.process.pid ?? null);
    server.refCount += 1;
    let releasePromise: Promise<void> | null = null;
    return {
      server: { port: server.port, url: server.url },
      events: server.events,
      environment: server.environment,
      release: async () => {
        if (releasePromise) {
          return releasePromise;
        }
        releasePromise = this.releaseServer(server);
        return releasePromise;
      },
    };
  }

  private async releaseServer(server: OpenCodeServerGeneration): Promise<void> {
    server.refCount = Math.max(0, server.refCount - 1);
    if (server.refCount > 0) {
      return;
    }

    if (server.lane.currentServer === server) {
      server.lane.currentServer = null;
      server.retired = true;
    }
    if (!server.retired) {
      return;
    }

    this.logger.info(generationLogContext(server), "OpenCode server generation released");
    await this.killServer(server);
  }

  private async getNewServer(
    lane = this.sessionLane,
    signal?: AbortSignal,
  ): Promise<OpenCodeServerGeneration> {
    const epoch = this.shutdownEpoch;
    this.assertAcquisitionActive(epoch, signal);
    if (!lane.newServerPromise) {
      lane.newServerPromise = Promise.resolve()
        .then(async () => {
          if (lane.retirePromise) await lane.retirePromise;
          this.assertAcquisitionActive(epoch);
          if (lane === this.catalogLane) {
            await this.rotateCurrentServer(this.sessionLane, { ignoreStartupFailure: true });
          }
          this.assertAcquisitionActive(epoch);
          await this.rotateCurrentServer(lane);
          this.assertAcquisitionActive(epoch);
          const server = await this.startServer(undefined, { decorateBridge: lane.decorateBridge });
          this.assertAcquisitionActive(epoch);
          if (!server.retired) {
            lane.currentServer = server;
          }
          await server.ready;
          this.assertAcquisitionActive(epoch);
          return server;
        })
        .finally(() => {
          lane.newServerPromise = null;
        });
    }
    const server = await lane.newServerPromise;
    this.assertAcquisitionActive(epoch, signal);
    return !lane.retirePromise && this.isCurrentGeneration(lane, server)
      ? server
      : this.getCurrentServer(lane, signal);
  }

  private isCurrentGeneration(lane: OpenCodeServerLane, server: OpenCodeServerGeneration): boolean {
    return lane.currentServer === server && !server.retired && this.isServerLive(server);
  }

  private async getCurrentServer(
    lane = this.sessionLane,
    signal?: AbortSignal,
  ): Promise<OpenCodeServerGeneration> {
    const epoch = this.shutdownEpoch;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      this.assertAcquisitionActive(epoch, signal);
      if (lane.retirePromise) await lane.retirePromise;
      this.assertAcquisitionActive(epoch, signal);
      let server: OpenCodeServerGeneration;
      if (lane.newServerPromise) {
        server = await lane.newServerPromise;
      } else if (lane.startPromise) {
        server = await lane.startPromise;
      } else {
        const existing = lane.currentServer;
        if (existing && this.isCurrentGeneration(lane, existing)) {
          server = existing;
        } else {
          lane.startPromise = this.startServer(undefined, {
            decorateBridge: lane.decorateBridge,
          }).then((started) => {
            this.assertAcquisitionActive(epoch);
            if (!started.retired) lane.currentServer = started;
            return started;
          });
          const currentStart = lane.startPromise;
          server = await currentStart.finally(() => {
            if (lane.startPromise === currentStart) lane.startPromise = null;
          });
        }
      }
      this.assertAcquisitionActive(epoch);
      await server.ready;
      this.assertAcquisitionActive(epoch, signal);
      // Retirement can run at any await above. Never hand out a cleared or
      // retired generation after readiness; join the lane's next generation.
      if (!lane.retirePromise && this.isCurrentGeneration(lane, server)) return server;
    }
    throw new OpenCodeGenerationUnavailableError();
  }

  private assertAcquisitionActive(epoch: number, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.shutdownPromise || epoch !== this.shutdownEpoch) throw new OpenCodeShutdownError();
  }

  private async rotateCurrentServer(
    lane = this.sessionLane,
    options = { ignoreStartupFailure: false },
  ): Promise<void> {
    if (lane.retirePromise) return lane.retirePromise;
    lane.retirePromise = Promise.resolve()
      .then(async () => {
        const existing = lane.currentServer;
        if (existing) {
          existing.retired = true;
          lane.retiredServers.add(existing);
          lane.currentServer = null;
          this.logger.info(generationLogContext(existing), "OpenCode server generation retired");
          await this.cleanupRetiredServers(lane);
        }
        if (lane.startPromise) {
          let pending: OpenCodeServerGeneration;
          try {
            pending = await lane.startPromise;
          } catch (error) {
            // A failed session launch must not block a catalog refresh. Cleanup
            // failures still retain custody and must prevent further acquisition.
            if (!options.ignoreStartupFailure || error instanceof OpenCodeCleanupUnverifiedError) {
              throw error;
            }
            return undefined;
          }
          pending.retired = true;
          lane.retiredServers.add(pending);
          lane.currentServer = null;
          this.logger.info(generationLogContext(pending), "OpenCode server generation retired");
          await this.cleanupRetiredServers(lane);
        }
        return undefined;
      })
      .finally(() => {
        lane.retirePromise = null;
      });
    return lane.retirePromise;
  }

  private async startServer(
    launchEnv?: Record<string, string>,
    options = { decorateBridge: true },
  ): Promise<OpenCodeServerGeneration> {
    const epoch = this.shutdownEpoch;
    this.assertAcquisitionActive(epoch);
    const lane = options.decorateBridge ? this.sessionLane : this.catalogLane;
    const port = await this.portAllocator();
    this.assertAcquisitionActive(epoch);
    const url = `http://127.0.0.1:${port}`;
    const launchPrefix = await this.resolveCommandPrefix();
    this.assertAcquisitionActive(epoch);
    const serverArgs = [...launchPrefix.args, "serve", "--port", String(port)];
    // Use a neutral OpenCode home as the server cwd. Launching from the user's
    // home directory causes OpenCode to treat it as the default workspace and
    // index the entire home tree.
    const serverCwd = this.resolveHomeDir();
    mkdirSync(serverCwd, { recursive: true });

    const existingConfigContent =
      launchEnv?.OPENCODE_CONFIG_CONTENT ??
      this.runtimeSettings?.env?.OPENCODE_CONFIG_CONTENT ??
      (typeof this.baseEnv?.OPENCODE_CONFIG_CONTENT === "string"
        ? this.baseEnv.OPENCODE_CONFIG_CONTENT
        : process.env.OPENCODE_CONFIG_CONTENT);
    const bridgeEnv = options.decorateBridge
      ? this.decorateServerEnv?.(
          existingConfigContent ? { OPENCODE_CONFIG_CONTENT: existingConfigContent } : {},
        )
      : undefined;
    const environment = createProviderEnv({
      baseEnv: this.baseEnv,
      runtimeSettings: this.runtimeSettings,
      overlays: [launchEnv, bridgeEnv],
    });
    this.assertCleanupSettled();
    const serverProcess = this.spawnServerProcess(launchPrefix.command, serverArgs, {
      cwd: serverCwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      baseEnv: environment,
    });
    const managedProcessRecord = this.recordManagedServerProcess({
      process: serverProcess,
      command: launchPrefix.command,
      args: serverArgs,
      port,
    });
    let resolveProcessExit!: (error: Error) => void;
    const processExit = new Promise<Error>((resolve) => {
      resolveProcessExit = resolve;
    });
    let resolveListening!: () => void;
    let rejectListening!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveListening = resolve;
      rejectListening = reject;
    });
    const server: OpenCodeServerGeneration = {
      lane,
      environment,
      process: serverProcess,
      port,
      url,
      refCount: 0,
      retired: false,
      ready: Promise.resolve(),
      events: this.createEventSource({
        serverUrl: url,
        processExit,
        logger: this.logger,
        listening: ready,
      }),
      managedProcessRecord,
    };
    this.servers.add(server);
    this.logger.info(
      { ...generationLogContext(server), dedicated: launchEnv !== undefined },
      "OpenCode server generation started",
    );
    void managedProcessRecord.then((record) => {
      if (record && server.managedProcessRecord === managedProcessRecord) {
        server.managedProcessId = record.id;
      }
      return undefined;
    });

    let started = false;
    let settled = false;
    let stderrBuffer = "";
    let stdoutBuffer = "";
    const STARTUP_BUFFER_CAP = 8192;
    const appendCapped = (current: string, chunk: string): string => {
      if (current.length >= STARTUP_BUFFER_CAP) {
        return current;
      }
      const remaining = STARTUP_BUFFER_CAP - current.length;
      return current + chunk.slice(0, remaining);
    };
    const buildStartupErrorMessage = (headline: string): string => {
      const sections = [headline];
      const stderrTrimmed = stderrBuffer.trim();
      if (stderrTrimmed.length > 0) {
        sections.push(`stderr: ${stderrTrimmed}`);
      }
      const stdoutTrimmed = stdoutBuffer.trim();
      if (stdoutTrimmed.length > 0) {
        sections.push(`stdout: ${stdoutTrimmed}`);
      }
      return sections.join("\n");
    };

    {
      let timeout: ReturnType<typeof setTimeout>;
      const failStartup = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        rejectListening(error);
      };
      timeout = setTimeout(() => {
        if (!started) {
          failStartup(new Error(buildStartupErrorMessage("OpenCode server startup timeout")));
        }
      }, OPENCODE_SERVER_STARTUP_TIMEOUT_MS);

      serverProcess.stdout?.on("data", (data: Buffer) => {
        const output = data.toString();
        stdoutBuffer = appendCapped(stdoutBuffer, output);
        if (output.includes("listening on") && !settled) {
          started = true;
          settled = true;
          clearTimeout(timeout);
          resolveListening();
        }
      });

      serverProcess.stderr?.on("data", (data: Buffer) => {
        const output = data.toString();
        stderrBuffer = appendCapped(stderrBuffer, output);
        this.logger.error({ stderr: output.trim() }, "OpenCode server stderr");
      });

      serverProcess.on("error", (error) => {
        const headline = error instanceof Error ? error.message : String(error);
        failStartup(new Error(buildStartupErrorMessage(headline)));
      });

      serverProcess.on("exit", (code, signal) => {
        this.logger.info(
          { ...generationLogContext(server), code, signal },
          "OpenCode server generation exited",
        );
        this.servers.delete(server);
        resolveProcessExit(new Error(`OpenCode server exited with code ${code}`));
        this.removeManagedServerRecord(server);
        if (!started) {
          failStartup(
            new Error(buildStartupErrorMessage(`OpenCode server exited with code ${code}`)),
          );
        }
        if (lane.currentServer?.process === serverProcess) {
          lane.currentServer = null;
        }
        for (const retired of Array.from(lane.retiredServers)) {
          if (retired.process === serverProcess) {
            lane.retiredServers.delete(retired);
          }
        }
      });
    }

    server.ready = ready.catch(async (error) => {
      await this.killServer(server);
      if (lane.currentServer === server) {
        lane.currentServer = null;
      }
      lane.retiredServers.delete(server);
      throw error;
    });

    return server;
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownEpoch += 1;
    const lanes = [this.sessionLane, this.catalogLane];
    const known = new Set<OpenCodeServerGeneration>();
    for (const lane of lanes) {
      if (lane.currentServer) known.add(lane.currentServer);
      for (const server of lane.retiredServers) known.add(server);
    }
    for (const server of this.servers) known.add(server);
    const pending = lanes.flatMap((lane) => [
      lane.startPromise,
      lane.newServerPromise,
      lane.retirePromise,
    ]);
    // Attach rejection handlers immediately. Stop known helpers before awaiting
    // startup promises, since readiness itself may require process termination.
    const settled = Promise.allSettled([
      ...pending,
      ...Array.from(this.servers, (server) => server.ready),
    ]);
    this.shutdownPromise = Promise.resolve()
      .then(async () => {
        const stopped = await Promise.allSettled(
          Array.from(known, (server) => this.killServer(server)),
        );
        await settled;
        const remaining = await Promise.allSettled(
          Array.from(this.servers, (server) => this.killServer(server)),
        );
        for (const result of [...stopped, ...remaining]) {
          if (result.status === "rejected") throw result.reason;
        }
        for (const lane of lanes) {
          lane.currentServer = null;
          lane.retiredServers.clear();
        }
        return undefined;
      })
      .finally(() => {
        this.shutdownPromise = null;
      });
    return this.shutdownPromise;
  }

  private async cleanupRetiredServers(lane = this.sessionLane): Promise<void> {
    const cleanup: Promise<void>[] = [];
    for (const server of Array.from(lane.retiredServers)) {
      if (server.refCount === 0) {
        cleanup.push(this.killServer(server));
      }
    }
    await Promise.all(cleanup);
  }

  private assertCleanupSettled(): void {
    const retired = [...this.sessionLane.retiredServers, ...this.catalogLane.retiredServers];
    for (const server of retired) {
      if (server.cleanup?.status === "failed" && !serverProcessExited(server))
        throw new OpenCodeCleanupUnverifiedError(server.process.pid ?? null);
    }
  }

  private killServer(server: OpenCodeServerGeneration): Promise<void> {
    if (server.cleanup && !serverProcessExited(server)) return server.cleanup.result;
    server.retired = true;
    server.lane.retiredServers.add(server);
    const attempt: OpenCodeCleanupAttempt = {
      status: "running",
      result: Promise.resolve()
        .then(() => this.stopServer(server))
        .then(
          () => {
            server.lane.retiredServers.delete(server);
            this.servers.delete(server);
            return undefined;
          },
          (failure: unknown) => {
            attempt.status = "failed";
            throw failure;
          },
        ),
    };
    // Reserve before callbacks or native work. Failed attempts retain custody;
    // only actual process exit permits observation to clear the failed result.
    server.cleanup = attempt;
    return attempt.result;
  }

  private async stopServer(server: OpenCodeServerGeneration): Promise<void> {
    await server.events.close();
    if (
      (server.process.exitCode !== null && server.process.exitCode !== undefined) ||
      (server.process.signalCode !== null && server.process.signalCode !== undefined)
    ) {
      return;
    }
    const result = await this.terminateProcess(server.process, {
      gracefulTimeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS,
      onForceSignal: () => {
        this.logger.warn(
          { timeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          "OpenCode server did not exit after SIGTERM; sending SIGKILL",
        );
      },
    });
    if (result === "kill-timeout")
      throw new OpenCodeCleanupUnverifiedError(server.process.pid ?? null);
    if (server.managedProcessId) {
      await this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      server.managedProcessRecord = undefined;
    } else {
      this.removeManagedServerRecord(server);
    }
  }

  private async recordManagedServerProcess(options: {
    process: ChildProcess;
    command: string;
    args: string[];
    port: number;
  }): Promise<{ id: string } | null> {
    const pid = options.process.pid;
    if (!this.managedProcesses || typeof pid !== "number" || pid <= 0) {
      return null;
    }

    try {
      return await this.managedProcesses.record({
        owner: { provider: "opencode", kind: "helper-server" },
        pid,
        command: options.command,
        args: options.args,
        metadata: { port: options.port },
      });
    } catch (error) {
      this.logger.warn(
        { err: error, pid, port: options.port },
        "Failed to record OpenCode helper process",
      );
      return null;
    }
  }

  private removeManagedProcessRecordWhenResolved(record: Promise<{ id: string } | null>): void {
    void record.then((resolved) => {
      if (resolved) {
        return this.removeManagedProcessId(resolved.id);
      }
      return undefined;
    });
  }

  private removeManagedServerRecord(server: OpenCodeServerGeneration): void {
    const record = server.managedProcessRecord;
    server.managedProcessRecord = undefined;
    if (server.managedProcessId) {
      void this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      return;
    }
    if (record) {
      this.removeManagedProcessRecordWhenResolved(record);
    }
  }

  private async removeManagedProcessId(id: string): Promise<void> {
    try {
      await this.managedProcesses?.remove(id);
    } catch (error) {
      this.logger.warn({ err: error, id }, "Failed to remove OpenCode helper process record");
    }
  }
}

function serverProcessExited(server: OpenCodeServerGeneration): boolean {
  return (
    (server.process.exitCode !== null && server.process.exitCode !== undefined) ||
    (server.process.signalCode !== null && server.process.signalCode !== undefined)
  );
}

function generationLogContext(server: OpenCodeServerGeneration): Record<string, unknown> {
  return {
    pid: server.process.pid,
    port: server.port,
    url: server.url,
    refCount: server.refCount,
    retired: server.retired,
  };
}

async function waitForServerAcquisition<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await operation;
  let handleAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    handleAbort = () => reject(signal.reason);
    signal.addEventListener("abort", handleAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (handleAbort) signal.removeEventListener("abort", handleAbort);
  }
}

async function resolveOpenCodeBinary(): Promise<string> {
  const found = await findExecutable("opencode");
  if (!found) {
    throw new Error(
      "OpenCode binary not found. Install OpenCode (https://github.com/opencode-ai/opencode) and ensure it is available in your shell PATH.",
    );
  }

  if (process.platform === "win32" && path.extname(found).toLowerCase() === ".cmd") {
    const packageDirectories = [
      path.join(path.dirname(found), "node_modules", "opencode-ai"),
      path.join(path.dirname(found), "..", "opencode-ai"),
    ];
    for (const packageDirectory of packageDirectories) {
      const bundledBinary = path.join(packageDirectory, "bin", "opencode.exe");
      if (await pathExists(bundledBinary)) return bundledBinary;

      // Newer npm releases keep the executable in a platform dependency.
      // Resolve from the CLI package so nested installs and pnpm both work.
      try {
        const require = createRequire(path.join(packageDirectory, "package.json"));
        return require.resolve(`opencode-windows-${process.arch}/bin/opencode.exe`);
      } catch {
        // Try the other npm layout before retaining the original command.
      }
    }

    console.warn(
      "[opencode-server] Found opencode.cmd but could not resolve the real opencode.exe. " +
        "The process may not be properly terminated on exit. Path: %s",
      found,
    );
  }

  return found;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address) {
          resolve(address.port);
        } else {
          reject(new Error("Failed to allocate port"));
        }
      });
    });
    server.on("error", reject);
  });
}

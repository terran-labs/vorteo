import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import pino, { type Logger } from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { findExecutable } from "../../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  ManagedProcessRecord,
  ManagedProcessRecordInput,
  ManagedProcessRegistry,
  ManagedProcessReapResult,
} from "../../managed-processes/managed-processes.js";
import type { ProcessTerminator, TreeKillTarget } from "../../../utils/tree-kill.js";
import {
  OpenCodeServerManager,
  type OpenCodeCommandPrefixResolver,
  type OpenCodePortAllocator,
  type OpenCodeServerProcessSpawner,
  type OpenCodeServerManagerOptions,
} from "./opencode/server-manager.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCodeServerManager generations", () => {
  test("catalog generations preserve user settings without exposing undecorated servers to sessions", async () => {
    const config = JSON.stringify({ plugin: ["file:///user-plugin.mjs"], model: "user/model" });
    const decorated: Record<string, string>[] = [];
    const { manager, runtime } = createTestManager([4071, 4072, 4073, 4074], {
      baseEnv: { HOME: "/isolated/home", BASE_SETTING: "base" },
      runtimeSettings: { env: { OPENCODE_CONFIG_CONTENT: config, USER_SETTING: "user" } },
      decorateServerEnv: (env) => {
        decorated.push(env);
        return { ...env, PASEO_BRIDGE: "enabled" };
      },
    });
    const [first, shared] = await Promise.all([
      manager.acquireCatalog({ force: false }),
      manager.acquireCatalog({ force: false }),
    ]);
    expect(first.server).toEqual(shared.server);
    expect(runtime.launchedPorts).toEqual([4071]);
    expect(first.environment).toEqual({
      HOME: "/isolated/home",
      BASE_SETTING: "base",
      OPENCODE_CONFIG_CONTENT: config,
      USER_SETTING: "user",
    });
    expect(decorated).toEqual([]);
    expect(manager.acquireExisting(first.server.url)).toBe(null);

    const session = await manager.acquireCurrent();
    expect(session.server.port).toBe(4072);
    expect(session.environment.PASEO_BRIDGE).toBe("enabled");
    expect(decorated).toEqual([{ OPENCODE_CONFIG_CONTENT: config }]);

    const [rotated, sharedRotation] = await Promise.all([
      manager.acquireCatalog({ force: true }),
      manager.acquireCatalog({ force: true }),
    ]);
    expect(rotated.server.port).toBe(4073);
    expect(sharedRotation.server).toEqual(rotated.server);
    expect(manager.acquireExisting(first.server.url)).toBe(null);
    expect(manager.acquireExisting(rotated.server.url)).toBe(null);
    await first.release();
    expect(runtime.terminatedPorts).toEqual([]);
    await shared.release();
    expect(runtime.terminatedPorts).toEqual([4071]);
    await rotated.release();
    await sharedRotation.release();
    expect(runtime.terminatedPorts).toEqual([4071, 4073]);

    await manager.acquireCatalog({ force: false });
    await manager.shutdown();
    expect(runtime.terminatedPorts).toEqual([4071, 4073, 4072, 4074]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("forced catalog refresh retires sessions without eagerly starting a replacement", async () => {
    const { manager, runtime } = createTestManager([4031, 4032, 4033], {
      decorateServerEnv: (env) => ({ ...env, PASEO_BRIDGE: "enabled" }),
    });
    const session = await manager.acquireCurrent();
    const catalog = await manager.acquireCatalog({ force: true });
    expect(runtime.launchedPorts).toEqual([4031, 4032]);
    expect(runtime.terminatedPorts).toEqual([]);
    expect(catalog.environment.PASEO_BRIDGE).toBeUndefined();

    const nextSession = await manager.acquireCurrent();
    expect(nextSession.server.port).toBe(4033);
    expect(nextSession.environment.PASEO_BRIDGE).toBe("enabled");
    expect(runtime.terminatedPorts).toEqual([]);
    await session.release();
    expect(runtime.terminatedPorts).toEqual([4031]);
    await catalog.release();
    await nextSession.release();
    expect(runtime.terminatedPorts).toEqual([4031, 4032, 4033]);
  });

  test("session acquisition overlapping forced catalog retirement gets a fresh decorated server", async () => {
    const { manager, runtime } = createTestManager([4011, 4012, 4013], {
      decorateServerEnv: (env) => ({ ...env, PASEO_BRIDGE: "enabled" }),
    });
    const session = await manager.acquireCurrent();
    const catalogStart = manager.acquireCatalog({ force: true });
    const sessionStart = manager.acquireCurrent();
    const [catalog, nextSession] = await Promise.all([catalogStart, sessionStart]);
    expect(nextSession.server.port).not.toBe(session.server.port);
    expect(nextSession.server.port).not.toBe(catalog.server.port);
    expect(nextSession.environment.PASEO_BRIDGE).toBe("enabled");
    expect(catalog.environment.PASEO_BRIDGE).toBeUndefined();
    expect(runtime.launchedPorts).toHaveLength(3);
    expect(runtime.terminatedPorts).toEqual([]);
    await session.release();
    expect(runtime.terminatedPorts).toEqual([4011]);
    await catalog.release();
    await nextSession.release();
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("forced catalog refresh survives a pending session launch failure", async () => {
    let rejectLaunch!: (error: Error) => void;
    const pendingLaunch = new Promise<{ command: string; args: string[] }>((_resolve, reject) => {
      rejectLaunch = reject;
    });
    let launches = 0;
    const { manager, runtime } = createTestManager([4021, 4022], {
      decorateServerEnv: (env) => env,
      resolveCommandPrefix: () => {
        launches += 1;
        return launches === 1 ? pendingLaunch : Promise.resolve({ command: "opencode", args: [] });
      },
    });
    const session = manager.acquireCurrent();
    const sessionFailure = expect(session).rejects.toThrow("session launch failed");
    await runtime.settle();
    const catalog = manager.acquireCatalog({ force: true });
    await runtime.settle();
    rejectLaunch(new Error("session launch failed"));
    await sessionFailure;
    const acquisition = await catalog;
    expect(acquisition.server.port).toBe(4022);
    expect(runtime.launchedPorts).toEqual([4022]);
    await acquisition.release();
    expect(runtime.terminatedPorts).toEqual([4022]);
  });

  test("catalog acquisition without decoration shares and rotates the session lane", async () => {
    const { manager, runtime } = createTestManager([4061, 4062]);
    const first = await manager.acquireCurrent();
    const catalog = await manager.acquireCatalog({ force: false });
    expect(catalog.server).toEqual(first.server);
    const rotated = await manager.acquireCatalog({ force: true });
    const session = await manager.acquireCurrent();
    expect(session.server).toEqual(rotated.server);
    expect(runtime.launchedPorts).toEqual([4061, 4062]);
    await first.release();
    await catalog.release();
    await rotated.release();
    await session.release();
    expect(runtime.terminatedPorts).toEqual([4061, 4062]);
  });

  test("aborted catalog startup transfers no reference and remains reusable until cleanup", async () => {
    const { manager, runtime } = createTestManager([4051], {
      autoAnnounce: false,
      decorateServerEnv: (env) => env,
    });
    const controller = new AbortController();
    const starting = manager.acquireCatalog({ force: false, signal: controller.signal });
    await runtime.settle();
    controller.abort(new Error("catalog expired"));
    await expect(starting).rejects.toThrow("catalog expired");
    runtime.processForPort(4051).announceListening();
    const next = await manager.acquireCatalog({ force: false });
    expect(runtime.launchedPorts).toEqual([4051]);
    await next.release();
    expect(runtime.terminatedPorts).toEqual([4051]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("catalog startup failure cleans its lane and allows a fresh generation", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4041, 4042], {
      autoAnnounce: false,
      decorateServerEnv: (env) => env,
    });
    const starting = manager.acquireCatalog({ force: false });
    const failure = expect(starting).rejects.toThrow("OpenCode server startup timeout");
    await runtime.settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(runtime.terminatedPorts).toEqual([4041]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
    const retry = manager.acquireCatalog({ force: false });
    await runtime.settle();
    const shutdownFailure = expect(retry).rejects.toThrow(
      "OpenCode server manager is shutting down",
    );
    await manager.shutdown();
    await shutdownFailure;
    expect(runtime.terminatedPorts).toEqual([4041, 4042]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("logs generation lifecycle transitions", async () => {
    const { logger, records } = createCapturingLogger();
    const { manager } = createTestManager([4081, 4082], { logger });

    const first = await manager.acquireCurrent();
    const second = await manager.acquireNew();
    await second.release();
    await first.release();
    await manager.shutdown();

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation retired", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4082 }),
        expect.objectContaining({ msg: "OpenCode server generation released", port: 4082 }),
        expect.objectContaining({ msg: "OpenCode server generation exited", port: 4081 }),
      ]),
    );
  });
  test("shares one real SDK event stream across acquisitions until generation shutdown", async () => {
    const responses: ServerResponse[] = [];
    let requestCount = 0;
    const upstream = createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      responses.push(response);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream address");
    const { manager } = createTestManager([address.port]);

    const first = await manager.acquireCurrent();
    const second = await manager.acquireCurrent();
    expect(first.events).toBe(second.events);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    responses[0]?.write(
      `data: ${JSON.stringify({ directory: "/workspace", payload: { type: "server.connected", properties: {} } })}\n\n`,
    );
    await first.events.ready();
    expect(requestCount).toBe(1);

    await first.release();
    expect(requestCount).toBe(1);
    await second.release();
    expect(requestCount).toBe(1);
    await manager.shutdown();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  test("uses an explicit base environment for the server process", async () => {
    const baseEnv = { HOME: "/isolated/home", PATH: "/isolated/bin" };
    const { manager, runtime } = createTestManager([4091], { baseEnv });

    const acquisition = await manager.acquireCurrent();

    expect(runtime.spawnCalls[0]?.options.baseEnv).toEqual(baseEnv);
    expect(acquisition.environment).toBe(runtime.spawnCalls[0]?.options.baseEnv);
    await acquisition.release();
  });

  test("rotation creates a new current server without killing a referenced old server", async () => {
    const { manager, runtime } = createTestManager([4101, 4102]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();

    expect(oldAcquisition.server.url).toBe("http://127.0.0.1:4101");
    expect(newAcquisition.server.url).toBe("http://127.0.0.1:4102");
    expect(runtime.terminatedPorts).toEqual([]);

    await newAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4102, 4101]);
  });

  test("new acquisitions after rotation use the new server", async () => {
    const { manager, runtime } = createTestManager([4201, 4202]);

    const oldAcquisition = await manager.acquireCurrent();
    const rotatedAcquisition = await manager.acquireNew();
    const nextAcquisition = await manager.acquireCurrent();

    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4202");
    expect(runtime.terminatedPorts).toEqual([]);

    await rotatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);
    await nextAcquisition.release();
    await oldAcquisition.release();
  });

  test("concurrent new-server acquisitions share one fresh generation", async () => {
    const { manager, runtime } = createTestManager([4251, 4252, 4253], {
      decorateServerEnv: (env) => env,
    });

    const initialAcquisition = await manager.acquireCurrent();
    await initialAcquisition.release();

    const [modelsAcquisition, modesAcquisition] = await Promise.all([
      manager.acquireNew(),
      manager.acquireNew(),
    ]);

    expect(modelsAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(modesAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(runtime.launchedPorts).toEqual([4251, 4252]);

    await modesAcquisition.release();
    await modelsAcquisition.release();

    const controller = new AbortController();
    const first = manager.acquireCatalog({ force: true, signal: controller.signal });
    const second = manager.acquireCatalog({ force: true });
    controller.abort(new Error("first caller cancelled"));
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes[0]).toMatchObject({
      status: "rejected",
      reason: new Error("first caller cancelled"),
    });
    expect(outcomes[1].status).toBe("fulfilled");
    const survivingAcquisition = await second;
    expect(survivingAcquisition.server.port).toBe(4253);
    expect(runtime.launchedPorts).toEqual([4251, 4252, 4253]);
    await survivingAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4251, 4252, 4253]);
  });

  test("release is idempotent", async () => {
    const { manager, runtime } = createTestManager([4301, 4302]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();
    await newAcquisition.release();

    await oldAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4302, 4301]);
  });

  test("shutdown invalidates an overlapping current acquisition without spawning replacements", async () => {
    const { manager, runtime } = createTestManager([4391, 4392, 4393]);
    await manager.acquireCurrent();
    const pending = manager.acquireCurrent();
    const rejected = expect(pending).rejects.toThrow("OpenCode server manager is shutting down");
    try {
      await manager.shutdown();
      await rejected;
      expect(runtime.launchedPorts).toEqual([4391]);
      expect(runtime.terminatedPorts).toEqual([4391]);
      expect(await runtime.managedProcesses.list()).toEqual([]);
    } finally {
      await manager.shutdown();
    }
  });

  test("acquisition stops after three generations exit immediately after readiness", async () => {
    const { manager, runtime } = createTestManager([4381, 4382, 4383, 4384], {
      exitAfterAnnounce: true,
    });
    await expect(manager.acquireCurrent()).rejects.toThrow(
      "OpenCode server did not remain available after 3 acquisition attempts",
    );
    expect(runtime.launchedPorts).toEqual([4381, 4382, 4383]);
    await manager.shutdown();
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("shutdown waits for pending command resolution without allowing a late spawn", async () => {
    let resolveLaunch!: (prefix: { command: string; args: string[] }) => void;
    const launch = new Promise<{ command: string; args: string[] }>((resolve) => {
      resolveLaunch = resolve;
    });
    const { manager, runtime } = createTestManager([4371, 4372], {
      resolveCommandPrefix: () => launch,
    });
    const pending = manager.acquireCurrent();
    const rejected = expect(pending).rejects.toThrow("OpenCode server manager is shutting down");
    await runtime.settle();
    const shutdown = manager.shutdown();
    await expect(manager.acquireCurrent()).rejects.toThrow(
      "OpenCode server manager is shutting down",
    );
    resolveLaunch({ command: "opencode", args: [] });
    await shutdown;
    await rejected;
    expect(runtime.launchedPorts).toEqual([]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
    const restarted = await manager.acquireCurrent();
    expect(runtime.launchedPorts).toEqual([4372]);
    await restarted.release();
  });

  test("shutdown kills current and retired servers", async () => {
    const { manager, runtime } = createTestManager([4401, 4402]);

    await manager.acquireCurrent();
    await manager.acquireNew();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4402, 4401]);
  });

  test("shutdown still signals a process after an earlier kill signal if it has not exited", async () => {
    const { manager, runtime } = createTestManager([4451]);

    await manager.acquireCurrent();
    runtime.processForPort(4451).markKillSignalSent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4451]);
  });

  test("startup timeout kills the spawned server and removes its managed-process record", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4471], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    const failure = expect(acquisition).rejects.toThrow("OpenCode server startup timeout");
    await runtime.settle();

    await vi.advanceTimersByTimeAsync(30_000);

    await failure;
    expect(runtime.terminatedPorts).toEqual([4471]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("aborted acquisition transfers no reference and leaves startup reusable", async () => {
    const { manager, runtime } = createTestManager([4477], { autoAnnounce: false });
    const controller = new AbortController();

    const abortedAcquisition = manager.acquireCurrent(controller.signal);
    await runtime.settle();
    controller.abort(new Error("catalog refresh expired"));

    await expect(abortedAcquisition).rejects.toThrow("catalog refresh expired");
    runtime.processForPort(4477).announceListening();

    const nextAcquisition = await manager.acquireCurrent();
    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4477");
    expect(runtime.launchedPorts).toEqual([4477]);

    await nextAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4477]);
  });

  test("shutdown kills a server that is still starting", async () => {
    const { manager, runtime } = createTestManager([4472], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();

    await manager.shutdown();

    await expect(acquisition).rejects.toThrow("OpenCode server manager is shutting down");
    expect(runtime.terminatedPorts).toEqual([4472]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("dedicated server startup is protected from retired cleanup", async () => {
    const { manager, runtime } = createTestManager([4473, 4474], { autoAnnounce: false });

    const currentStart = manager.acquireCurrent();
    await runtime.settle();
    runtime.processForPort(4473).announceListening();
    const currentAcquisition = await currentStart;

    const dedicatedStart = manager.acquireDedicated({ TEST_ENV: "custom" });
    await runtime.settle();

    await currentAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4473]);

    runtime.processForPort(4474).announceListening();
    const dedicatedAcquisition = await dedicatedStart;

    expect(dedicatedAcquisition.server.url).toBe("http://127.0.0.1:4474");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4473, 4474]);
  });

  test("acquireExisting keeps a retired dedicated server alive until every reference releases", async () => {
    const { manager, runtime } = createTestManager([4475]);

    const dedicatedAcquisition = await manager.acquireDedicated({ PASEO_AGENT_ID: "parent" });
    const existingAcquisition = manager.acquireExisting(dedicatedAcquisition.server.url);

    expect(existingAcquisition?.server.url).toBe("http://127.0.0.1:4475");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);

    await existingAcquisition?.release();
    expect(runtime.terminatedPorts).toEqual([4475]);
  });

  test("acquireExisting returns null for unknown or dead server urls", async () => {
    const { manager, runtime } = createTestManager([4476]);

    const acquisition = await manager.acquireDedicated({ PASEO_AGENT_ID: "parent" });
    const url = acquisition.server.url;

    expect(manager.acquireExisting("http://127.0.0.1:9999")).toBe(null);

    await acquisition.release();
    expect(runtime.terminatedPorts).toEqual([4476]);
    expect(manager.acquireExisting(url)).toBe(null);
  });

  test("repeated rotations leave zero unreferenced retired servers", async () => {
    const { manager, runtime } = createTestManager([4501, 4502, 4503]);

    const firstAcquisition = await manager.acquireCurrent();
    const secondAcquisition = await manager.acquireNew();
    await secondAcquisition.release();
    const thirdAcquisition = await manager.acquireNew();
    await thirdAcquisition.release();
    await firstAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4502, 4503, 4501]);
  });

  test("final release detaches the terminating generation before a concurrent acquire", async () => {
    const { manager, runtime } = createTestManager([4551, 4552]);

    const first = await manager.acquireCurrent();
    const release = first.release();
    const next = await manager.acquireCurrent();

    await release;
    expect(next.server.url).toBe("http://127.0.0.1:4552");
    expect(runtime.terminatedPorts).toEqual([4551]);

    await next.release();
  });
});

describe("OpenCodeServerManager managed process ledger", () => {
  test("records helper server starts and removes the record on process exit", async () => {
    const { manager, runtime } = createTestManager([4601]);

    await manager.acquireCurrent();

    expect(await runtime.managedProcesses.list()).toEqual([
      {
        id: "managed-process-1",
        owner: { provider: "opencode", kind: "helper-server" },
        pid: 14601,
        command: "opencode",
        args: ["serve", "--port", "4601"],
        metadata: { port: 4601 },
        identity: { commandLine: null, startedAt: null },
        createdAt: "test-created-at",
      },
    ]);

    runtime.processForPort(4601).exitNormally();
    await runtime.settle();

    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("removes helper server records on shutdown", async () => {
    const { manager, runtime } = createTestManager([4602]);

    await manager.acquireCurrent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4602]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test.each(["release", "shutdown"] as const)(
    "retains uncertain %s cleanup and refuses replacement until native exit",
    async (route) => {
      const { manager, runtime } = createTestManager([4604, 4605]);
      const acquisition = await manager.acquireCurrent();
      const records = await runtime.managedProcesses.list();
      expect(records).toHaveLength(1);
      runtime.timeoutTermination = true;
      const close = () => (route === "release" ? acquisition.release() : manager.shutdown());
      await expect(Promise.all([close(), close()])).rejects.toThrow(
        "OpenCode helper cleanup remains unverified",
      );
      expect(await runtime.managedProcesses.list()).toEqual(records);
      expect(runtime.terminatedPorts).toEqual([4604]);
      await expect(close()).rejects.toThrow("OpenCode helper cleanup remains unverified");
      await expect(manager.acquireCurrent()).rejects.toThrow(
        "OpenCode helper cleanup remains unverified",
      );
      await expect(manager.acquireNew()).rejects.toThrow(
        "OpenCode helper cleanup remains unverified",
      );
      await expect(manager.acquireDedicated({})).rejects.toThrow(
        "OpenCode helper cleanup remains unverified",
      );
      expect(() => manager.acquireExisting(acquisition.server.url)).toThrow(
        "OpenCode helper cleanup remains unverified",
      );
      expect(runtime.launchedPorts).toEqual([4604]);
      expect(runtime.terminatedPorts).toEqual([4604]);
      runtime.processForPort(4604).exitBySignal("SIGKILL");
      await runtime.settle();
      expect(await runtime.managedProcesses.list()).toEqual([]);
      runtime.timeoutTermination = false;
      const replacement = await manager.acquireCurrent();
      expect(replacement.server.port).toBe(4605);
      await manager.shutdown();
      expect(runtime.terminatedPorts).toEqual([4604, 4605]);
    },
  );

  test("starts helper server from opencode-home", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-server-home-"));
    const opencodeHomeDir = path.join(tempDir, "opencode-home");
    try {
      const { manager, runtime } = createTestManager([4603], { opencodeHomeDir });

      const acquisition = await manager.acquireCurrent();

      expect(runtime.spawnCalls).toEqual([
        expect.objectContaining({
          command: "opencode",
          args: ["serve", "--port", "4603"],
          options: expect.objectContaining({ cwd: opencodeHomeDir }),
        }),
      ]);

      await acquisition.release();
      await manager.shutdown();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === "win32")(
  "OpenCodeServerManager Windows OpenCode npm install",
  () => {
    test("resolves the Windows npm shim to its native helper executable", async () => {
      const detectedOpenCode = await findExecutable("opencode");
      expect(detectedOpenCode, "Windows CI must install opencode-ai before server tests").not.toBe(
        null,
      );
      expect(path.extname(detectedOpenCode!).toLowerCase()).toBe(".cmd");

      const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-real-windows-"));
      const opencodeHomeDir = path.join(tempDir, "opencode-home");
      const runtime = new FakeOpenCodeServerRuntime([4604], { autoAnnounce: true });
      const manager = new OpenCodeServerManager({
        logger: createTestLogger(),
        managedProcesses: runtime.managedProcesses,
        resolveHomeDir: () => opencodeHomeDir,
        portAllocator: runtime.allocatePort,
        spawnServerProcess: runtime.spawnServerProcess,
        terminateProcess: runtime.terminateProcess,
      });

      try {
        // Resolve the actual npm installation. Generation lifecycle coverage above
        // owns process readiness; this regression owns the Windows launch command.
        const acquisition = await manager.acquireCurrent();
        const records = await runtime.managedProcesses.list();
        expect(records).toHaveLength(1);
        const record = records[0]!;
        expect(path.extname(record.command).toLowerCase()).toBe(".exe");
        expect(path.normalize(record.command).toLowerCase()).toMatch(
          /opencode-(?:ai|windows-(?:x64|arm64))[\\/]bin[\\/]opencode\.exe$/,
        );
        expect(record.command.toLowerCase()).not.toBe(detectedOpenCode!.toLowerCase());
        expect(record.args).toEqual(["serve", "--port", String(acquisition.server.port)]);
        await acquisition.release();
      } finally {
        await manager.shutdown();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

function createTestManager(
  ports: number[],
  options: {
    autoAnnounce?: boolean;
    exitAfterAnnounce?: boolean;
    baseEnv?: Record<string, string>;
    opencodeHomeDir?: string;
    logger?: Logger;
    resolveCommandPrefix?: OpenCodeCommandPrefixResolver;
    runtimeSettings?: OpenCodeServerManagerOptions["runtimeSettings"];
    decorateServerEnv?: OpenCodeServerManagerOptions["decorateServerEnv"];
  } = {},
): {
  manager: OpenCodeServerManager;
  runtime: FakeOpenCodeServerRuntime;
} {
  const { opencodeHomeDir } = options;
  const runtime = new FakeOpenCodeServerRuntime(ports, {
    autoAnnounce: options.autoAnnounce ?? true,
    exitAfterAnnounce: options.exitAfterAnnounce ?? false,
  });
  return {
    manager: new OpenCodeServerManager({
      logger: options.logger ?? createTestLogger(),
      baseEnv: options.baseEnv,
      runtimeSettings: options.runtimeSettings,
      decorateServerEnv: options.decorateServerEnv,
      managedProcesses: runtime.managedProcesses,
      portAllocator: runtime.allocatePort,
      resolveCommandPrefix: options.resolveCommandPrefix ?? runtime.resolveCommandPrefix,
      ...(opencodeHomeDir ? { resolveHomeDir: () => opencodeHomeDir } : {}),
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
    }),
    runtime,
  };
}

function createCapturingLogger(): { logger: Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { logger: pino({ level: "info" }, stream), records };
}

class FakeOpenCodeServerRuntime {
  timeoutTermination = false;
  readonly managedProcesses = new FakeManagedProcesses();
  readonly terminatedPorts: number[] = [];
  readonly spawnCalls: Array<{
    command: string;
    args: string[];
    options: Parameters<OpenCodeServerProcessSpawner>[2];
  }> = [];
  private readonly ports: number[];
  private readonly autoAnnounce: boolean;
  private readonly exitAfterAnnounce: boolean;
  private readonly processesByChild = new Map<ChildProcess, FakeOpenCodeProcess>();
  private readonly processesByPort = new Map<number, FakeOpenCodeProcess>();

  constructor(ports: number[], options: { autoAnnounce: boolean; exitAfterAnnounce: boolean }) {
    this.ports = [...ports];
    this.autoAnnounce = options.autoAnnounce;
    this.exitAfterAnnounce = options.exitAfterAnnounce;
  }

  get launchedPorts(): number[] {
    return Array.from(this.processesByPort.keys());
  }

  readonly allocatePort: OpenCodePortAllocator = async () => {
    const port = this.ports.shift();
    if (!port) {
      throw new Error("No fake OpenCode port available");
    }
    return port;
  };

  readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver = async () => ({
    command: "opencode",
    args: [],
  });

  readonly spawnServerProcess: OpenCodeServerProcessSpawner = (command, args, options) => {
    this.spawnCalls.push({ command, args, options });
    const port = Number(args.at(-1));
    const process = new FakeOpenCodeProcess({ port, pid: 10_000 + port });
    this.processesByChild.set(process.child, process);
    this.processesByPort.set(port, process);
    if (this.autoAnnounce) {
      queueMicrotask(() => {
        process.announceListening();
        if (this.exitAfterAnnounce) process.exitNormally();
      });
    }
    return process.child;
  };

  readonly terminateProcess: ProcessTerminator = async (target: TreeKillTarget) => {
    const process = this.processForChild(target as ChildProcess);
    this.terminatedPorts.push(process.port);
    if (this.timeoutTermination) return "kill-timeout";
    process.exitBySignal("SIGTERM");
    return "terminated";
  };

  processForPort(port: number): FakeOpenCodeProcess {
    const process = this.processesByPort.get(port);
    if (!process) {
      throw new Error(`No fake OpenCode process for port ${port}`);
    }
    return process;
  }

  async settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  private processForChild(child: ChildProcess): FakeOpenCodeProcess {
    const process = this.processesByChild.get(child);
    if (!process) {
      throw new Error("Unknown fake OpenCode process");
    }
    return process;
  }
}

class FakeOpenCodeProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly child: ChildProcess;
  readonly port: number;
  readonly pid: number;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(options: { port: number; pid: number }) {
    super();
    this.port = options.port;
    this.pid = options.pid;
    this.child = this as unknown as ChildProcess;
  }

  announceListening(): void {
    this.stdout.emit("data", Buffer.from("listening on"));
  }

  exitNormally(): void {
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }

  exitBySignal(signal: NodeJS.Signals): void {
    this.killed = true;
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }

  markKillSignalSent(): void {
    this.killed = true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.exitBySignal(signal ?? "SIGTERM");
    return true;
  }
}

class FakeManagedProcesses implements ManagedProcessRegistry {
  private records: ManagedProcessRecord[] = [];

  async record(input: ManagedProcessRecordInput): Promise<ManagedProcessRecord> {
    const record: ManagedProcessRecord = {
      id: `managed-process-${this.records.length + 1}`,
      ...input,
      metadata: input.metadata ?? {},
      identity: { commandLine: null, startedAt: null },
      createdAt: "test-created-at",
    };
    this.records.push(record);
    return record;
  }

  async remove(id: string): Promise<void> {
    this.records = this.records.filter((record) => record.id !== id);
  }

  async list(): Promise<ManagedProcessRecord[]> {
    return this.records;
  }

  async reapStale(): Promise<ManagedProcessReapResult> {
    return {
      checked: 0,
      dead: 0,
      mismatched: 0,
      removed: 0,
      terminated: 0,
      errors: [],
    };
  }
}

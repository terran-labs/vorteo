import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import { stopTrackedHelperProcesses } from "../../../../../utils/helper-process-tracker.js";
import { terminateWithTreeKill, type ProcessTerminator } from "../../../../../utils/tree-kill.js";
import { createManagedProcessRegistry } from "../../../../managed-processes/managed-processes.js";
import { OpenCodeBridge } from "../bridge.js";
import { provisionLocalBridge } from "./bridge-provisioning.js";
import { V2Runtime } from "./runtime.js";

test("an owned helper uses an installed bridge once and survives catalog refresh", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-owned-opencode-"));
  const config = path.join(root, "config", "opencode");
  const script = path.join(root, "server.cjs");
  const record = path.join(root, "env.json");
  const bridge = new OpenCodeBridge({ paseoHome: root, logger: createTestLogger() });
  await bridge.start();
  const artifact = fileURLToPath(await bridge.materializeV2Plugin());
  await provisionLocalBridge({
    configDirectory: config,
    artifact: path.join(artifact, "server.js"),
  });
  await writeFile(
    script,
    `
    const http = require('node:http');
    require('node:fs').writeFileSync(${JSON.stringify(record)}, process.env.OPENCODE_CONFIG_CONTENT);
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    bridge,
    selection: { kind: "owned" },
    settings: {
      command: { mode: "replace", argv: [process.execPath, script] },
      env: { XDG_CONFIG_HOME: path.join(root, "config"), OPENCODE_CONFIG_CONTENT: "{}" },
    },
  });
  try {
    const first = await runtime.acquire();
    const pid = (await first.client.server.info()).pid;
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual({});
    await first.release();
    const refreshed = await runtime.acquire({ fresh: true });
    expect((await refreshed.client.server.info()).pid).toBe(pid);
    await refreshed.release();
  } finally {
    await runtime.shutdown();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("a runtime shut down while an acquire waits never starts a helper", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-closed-"));
  const script = path.join(root, "server.cjs");
  const launches = path.join(root, "launches");
  await writeFile(
    script,
    `
    require('node:fs').appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');
    // A failing run must not leave this fake helper behind.
    setTimeout(() => process.exit(0), 10_000).unref();
    const http = require('node:http');
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    selection: { kind: "owned" },
    settings: { command: { mode: "replace", argv: [process.execPath, script] } },
  });
  try {
    const pending = runtime.acquire();
    await runtime.shutdown();
    await expect(pending).rejects.toThrow("OpenCode runtime is closed");
    expect(existsSync(launches)).toBe(false);
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

async function writeFakeServer(root: string): Promise<string> {
  const script = path.join(root, "server.cjs");
  await writeFile(
    script,
    `
    // A failing run must not leave this fake helper behind.
    setTimeout(() => process.exit(0), 10_000).unref();
    const http = require('node:http');
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '2.0.10', pid: process.pid, urls: [], paths: { tmp: '/tmp' } }));
    });
    server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
  `,
  );
  return script;
}

test("test teardown stops a helper whose runtime was never shut down", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-tracked-"));
  const script = await writeFakeServer(root);
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    selection: { kind: "owned" },
    settings: { command: { mode: "replace", argv: [process.execPath, script] } },
  });
  try {
    const connection = await runtime.acquire();
    const pid = (await connection.client.server.info()).pid;
    expect(await stopTrackedHelperProcesses()).toBe(1);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await stopTrackedHelperProcesses()).toBe(0);
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["rejection", "kill-timeout"])(
  "teardown reports %s and keeps the helper recoverable",
  async (failure) => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-cleanup-"));
    const script = await writeFakeServer(root);
    const logger = createTestLogger();
    const managedProcesses = createManagedProcessRegistry({
      paseoHome: root,
      logger,
      processTable: { inspect: async () => ({ status: "not-found" }) },
      terminateProcess: terminateWithTreeKill,
    });
    let fail = true;
    const terminateProcess: ProcessTerminator = async (child, options) => {
      if (!fail) return terminateWithTreeKill(child, options);
      if (failure === "rejection") throw new Error("stop rejected");
      return "kill-timeout";
    };
    const runtime = new V2Runtime({
      logger,
      managedProcesses,
      terminateProcess,
      selection: { kind: "owned" },
      settings: { command: { mode: "replace", argv: [process.execPath, script] } },
    });
    try {
      const connection = await runtime.acquire();
      const { pid } = await connection.client.server.info();
      await expect.poll(() => managedProcesses.list()).toMatchObject([{ pid }]);
      await expect.soft(stopTrackedHelperProcesses()).rejects.toThrow(AggregateError);
      expect(await managedProcesses.list()).toMatchObject([{ pid }]);
      fail = false;
      expect(await stopTrackedHelperProcesses()).toBe(1);
      expect(await managedProcesses.list()).toEqual([]);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      fail = false;
      await runtime.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("reports a bridge port change that has not been applied", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-port-"));
  const bridge = new OpenCodeBridge({ paseoHome: root, logger: createTestLogger() });
  await bridge.start();
  const actual = Number(new URL(bridge.sharedV2Connection().baseUrl).port);
  const runtime = new V2Runtime({
    logger: createTestLogger(),
    bridge,
    selection: { kind: "explicit", server: { url: "http://127.0.0.1:1" } },
    settings: { env: { PASEO_OPENCODE_BRIDGE_PORT: actual === 1 ? "2" : "1" } },
  });
  try {
    await expect(runtime.acquire()).rejects.toThrow("restart Paseo to apply the bridge port");
  } finally {
    await runtime.shutdown();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

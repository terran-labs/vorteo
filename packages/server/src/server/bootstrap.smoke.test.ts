import { resolveDaemonVersion } from "./daemon-version.js";
import os from "node:os";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAgentClient } from "./agent/providers/claude/agent.js";
import http from "node:http";
import path from "node:path";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import pino from "pino";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";

import { createPaseoDaemon, parseListenString, type PaseoDaemonConfig } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { readDashboardHistory } from "./dashboard-history.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { AgentStorage, type StoredAgentRecord } from "./agent/agent-storage.js";
import { ensureAgentLoaded } from "./agent/agent-loading.js";
import { AgentManagerShuttingDownError } from "./agent/agent-manager.js";
import { hashDaemonPassword } from "./auth.js";
import { generateLocalPairingOffer } from "./pairing-offer.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { isPlatform } from "../test-utils/platform.js";
import { findFreePort } from "./service-proxy.js";
import * as leanFactoryBootstrap from "./factory/lean/bootstrap.js";
import * as runnerProvenance from "./factory/lean/runner-provenance.js";
import * as builderProvisioning from "./factory/lean/builder-provisioning.js";
import {
  configureGitProcessPolicy,
  snapshotGitCommandRuntimeMetrics,
} from "../utils/run-git-command.js";
import { DEFAULT_GIT_PROCESS_POLICY } from "../utils/git-process-scheduler.js";
import type {
  HubEnrollment,
  HubEnrollmentResult,
  HubRelationshipRemote,
  HubRevocation,
  HubSocketConnection,
  HubSocketCredentials,
  HubSocketEvents,
} from "./hub/relationship-remote.js";

interface HeldAgentClose {
  started: Promise<void>;
  arm(): void;
  closeSession(): Promise<void>;
  finish(): void;
}

interface BlockedDaemonShutdown {
  probeReconnect(): Promise<WebSocketProbeResult>;
  tryCreateAgent(): Promise<"created" | "rejected">;
  finish(): Promise<void>;
}

type WebSocketProbeResult =
  | { status: "connected" }
  | { status: "rejected"; statusCode: number | null };

describe("paseo daemon bootstrap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("starts and serves health endpoint", async () => {
    const daemonHandle = await createTestPaseoDaemon({
      openai: { stt: { apiKey: "test-openai-api-key" }, tts: { apiKey: "test-openai-api-key" } },
      speech: {
        providers: {
          dictationStt: { provider: "openai", explicit: true },
          voiceStt: { provider: "openai", explicit: true },
          voiceTts: { provider: "openai", explicit: true },
        },
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${daemonHandle.port}/api/health`, {
        headers: daemonHandle.agentMcpAuthHeader
          ? { Authorization: daemonHandle.agentMcpAuthHeader }
          : undefined,
      });
      expect(response.ok).toBe(true);
      const payload = await response.json();
      expect(payload.status).toBe("ok");
      expect(typeof payload.timestamp).toBe("string");
    } finally {
      await daemonHandle.close();
    }
  });

  test("refuses to start when a switch contradicts strict repository isolation", async () => {
    vi.stubEnv("PASEO_REPOSITORY_ISOLATION", "strict");
    vi.stubEnv("PASEO_REPOSITORY_COMMANDS", "run");
    onTestFinished(() => vi.unstubAllEnvs());

    const started = await createTestPaseoDaemon().then(
      (handle) => handle,
      (error: unknown) => error,
    );
    if (!(started instanceof Error)) await started.close();

    expect(started).toBeInstanceOf(Error);
    expect((started as Error).message).toMatch(/strict requires PASEO_REPOSITORY_COMMANDS/);
  });

  test("starts the daemon with standalone Factory publishing unavailable after a descriptor error", async () => {
    const failure = new Error("Invalid standalone publisher descriptor");
    vi.spyOn(builderProvisioning, "loadStandaloneBuilderPublication").mockRejectedValueOnce(
      failure,
    );
    const createFactory = vi.spyOn(leanFactoryBootstrap, "createLeanBootstrap");
    const handle = await createTestPaseoDaemon({ systemProjectEnabled: false });
    try {
      expect(createFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          builderPublication: undefined,
          managedBuilderPublication: expect.any(Function),
        }),
      );
      const health = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
      expect(health.ok).toBe(true);
    } finally {
      await handle.close();
    }
  });

  test("keeps ordinary agents available when Factory provenance recovery fails", async () => {
    vi.spyOn(runnerProvenance, "initializeRunnerProvenance").mockRejectedValueOnce(
      new Error("Cannot resolve Factory home"),
    );
    const openFactory = vi.spyOn(leanFactoryBootstrap, "createLeanBootstrap");
    const handle = await createTestPaseoDaemon({ systemProjectEnabled: false });
    try {
      const manager = handle.daemon.agentManager;
      const config = { provider: "claude" as const, cwd: os.tmpdir() };
      expect((await fetch(`http://127.0.0.1:${handle.port}/api/health`)).ok).toBe(true);
      const options = { workspaceId: undefined };
      const ordinary = await manager.createAgent(config, undefined, options);
      expect(manager.getAgent(ordinary.id)).toBeTruthy();
      await expect(
        manager.createAgent({ ...config, factoryReviewHead: "a".repeat(40) }, undefined, options),
      ).rejects.toThrow(/authenticated runner record/);
      expect(openFactory).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  test("continues daemon shutdown after stuck Factory startup and publisher close", async () => {
    const never = new Promise<never>(() => {});
    const createFactory = leanFactoryBootstrap.createLeanBootstrap;
    const shutdown = vi.fn(async () => never);
    vi.spyOn(leanFactoryBootstrap, "createLeanBootstrap").mockImplementationOnce((input) => ({
      ...createFactory(input),
      shutdown,
    }));
    const standaloneClose = vi.fn(async () => never);
    vi.spyOn(builderProvisioning, "loadStandaloneBuilderPublication").mockResolvedValueOnce({
      forProject: () => undefined,
      close: standaloneClose,
    });
    const managedClose = vi.fn(async () => {});
    vi.spyOn(builderProvisioning, "createManagedHostBuilderPublication").mockReturnValueOnce({
      forProject: async () => undefined,
      close: managedClose,
    });
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write(line) {
          const warning = JSON.parse(line) as { label?: string };
          if (warning.label) warnings.push(warning.label);
        },
      },
    );
    const handle = await createTestPaseoDaemon({ logger, systemProjectEnabled: false });
    const steps: string[] = [];
    try {
      await handle.daemon.stop({ onStep: (label) => steps.push(label) });
      expect(shutdown).toHaveBeenCalledOnce();
      expect(standaloneClose).toHaveBeenCalledOnce();
      expect(managedClose).toHaveBeenCalledOnce();
      expect(warnings).toEqual([
        "Lean Factory shutdown",
        "standalone Factory Builder publisher close",
      ]);
      expect(steps).toEqual(
        expect.arrayContaining(["Lean Factory", "Factory Builder publishers", "schedules"]),
      );
    } finally {
      await handle.close();
    }
  });

  test("collects local dashboard metrics before a client connects with an external source offline", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-dashboard-offline-"));
    onTestFinished(() => rm(paseoHomeRoot, { recursive: true, force: true }));
    const dashboardDir = path.join(paseoHomeRoot, ".paseo", "dashboard");
    await mkdir(dashboardDir, { recursive: true });
    await writeFile(
      path.join(dashboardDir, "sources.json"),
      JSON.stringify({
        newsletter: { listId: 1, apiKeyFile: path.join(dashboardDir, "missing-key") },
      }),
    );
    const handle = await createTestPaseoDaemon({ paseoHomeRoot });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
    try {
      await vi.waitFor(async () => {
        expect(await readDashboardHistory(handle.paseoHome)).toHaveLength(1);
      });
      await client.connect();
      const report = await client.getDashboardMetrics();
      expect(report.error).toBeNull();
      expect(report.samples).toHaveLength(1);
      expect(report.samples[0]?.values.workspaces).toEqual(expect.any(Number));
      expect(report.samples[0]?.values).not.toHaveProperty("newsletterEligible");
      expect(report.samples[0]?.unavailable).toContain(
        "Newsletter unavailable at this observation.",
      );
    } finally {
      await client.close();
      await handle.close();
    }
  });

  test("cancels an active dashboard sample at shutdown entry without writing history", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-dashboard-shutdown-"));
    onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
    const dashboardDir = path.join(paseoHome, "dashboard");
    await mkdir(dashboardDir);

    let reportStarted!: (signal: AbortSignal) => void;
    const sourceStarted = new Promise<AbortSignal>((resolve) => {
      reportStarted = resolve;
    });
    let sourceFinished = false;
    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      staticDir: path.join(paseoHome, "static"),
      mcpDebug: false,
      mcpEnabled: false,
      pluginsEnabled: false,
      systemProjectEnabled: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      async collectDashboardSources(_home, _now, values, signal) {
        const aborted = once(signal, "abort");
        reportStarted(signal);
        await aborted;
        values.projects = 42;
        sourceFinished = true;
        return { unavailable: [] };
      },
    });
    let stopping: Promise<void> | undefined;
    try {
      await daemon.start();
      const signal = await sourceStarted;
      expect(signal.aborted).toBe(false);
      expect(await readdir(dashboardDir)).toEqual([]);
      let cancelledAtFirstStep: boolean | undefined;
      stopping = daemon.stop({
        onStep() {
          cancelledAtFirstStep ??= signal.aborted;
        },
      });
      await stopping;
      expect(cancelledAtFirstStep).toBe(true);
      expect(sourceFinished).toBe(true);
      expect(await readdir(dashboardDir)).toEqual([]);
    } finally {
      await (stopping ?? daemon.stop());
    }
  });

  test("keeps timeline activity in memory and removes obsolete timeline files at startup", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-cleanup-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const obsoleteTimelineDirectory = path.join(paseoHome, "agent-timelines");
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-agent-"));
    await mkdir(obsoleteTimelineDirectory, { recursive: true });
    await writeFile(path.join(obsoleteTimelineDirectory, "obsolete.json"), "{}\n", "utf-8");

    const daemonHandle = await createTestPaseoDaemon({ paseoHomeRoot, cleanup: false });
    try {
      await expect(access(obsoleteTimelineDirectory)).rejects.toMatchObject({ code: "ENOENT" });

      const agent = await daemonHandle.daemon.agentManager.createAgent(
        { provider: "codex", cwd: agentCwd },
        undefined,
        { workspaceId: undefined },
      );
      await daemonHandle.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "timeline stays in memory",
      });
      await daemonHandle.daemon.agentManager.flush();

      await expect(access(obsoleteTimelineDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await daemonHandle.close();
      await Promise.all([
        rm(paseoHomeRoot, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    }
  });

  test("does not create a timeline directory for live timeline activity", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-memory-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-agent-"));
    const daemonHandle = await createTestPaseoDaemon({ paseoHomeRoot, cleanup: false });
    const timelineDirectory = path.join(daemonHandle.paseoHome, "agent-timelines");
    try {
      const agent = await daemonHandle.daemon.agentManager.createAgent(
        { provider: "codex", cwd: agentCwd },
        undefined,
        { workspaceId: undefined },
      );
      await daemonHandle.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "timeline stays in memory",
      });
      await daemonHandle.daemon.agentManager.flush();

      await expect(access(timelineDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await daemonHandle.close();
      await Promise.all([
        rm(paseoHomeRoot, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    }
  });

  test("lists a thread's workspace artifacts after a restart before the thread loads", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-artifacts-restart-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-artifacts-agent-"));
    onTestFinished(async () => {
      await Promise.all([
        rm(paseoHomeRoot, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    });
    const staticDir = path.join(paseoHomeRoot, "static");
    await mkdir(staticDir);
    const seedLogger = pino({ level: "silent" });
    const registryDir = path.join(paseoHomeRoot, ".paseo", "projects");
    const timestamp = new Date().toISOString();
    await new FileBackedProjectRegistry(path.join(registryDir, "projects.json"), seedLogger).upsert(
      createPersistedProjectRecord({
        projectId: "prj_artifacts",
        rootPath: agentCwd,
        kind: "non_git",
        displayName: "artifacts",
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    );
    await new FileBackedWorkspaceRegistry(
      path.join(registryDir, "workspaces.json"),
      seedLogger,
    ).upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "wks_artifacts",
        projectId: "prj_artifacts",
        cwd: agentCwd,
        kind: "directory",
        displayName: "artifacts",
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    );
    const options = { paseoHomeRoot, staticDir, cleanup: false };
    const first = await createTestPaseoDaemon(options);
    let agentId: string;
    try {
      const agent = await first.daemon.agentManager.createAgent(
        { provider: "codex", cwd: agentCwd, title: "Mock author" },
        undefined,
        { workspaceId: "wks_artifacts" },
      );
      agentId = agent.id;
      await first.daemon.agentManager.previews!.publish(
        { title: "Mock", kind: "url", lineage: "mock", url: "https://h:1/" },
        agentId,
      );
    } finally {
      await first.close();
    }

    const second = await createTestPaseoDaemon(options);
    const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    onTestFinished(async () => {
      await client.close();
      await second.close();
    });
    await client.connect();
    expect(second.daemon.agentManager.getAgent(agentId)).toBeNull();
    const gallery = await client.listPreviews(agentId);
    expect(gallery.versions.map((version) => version.title)).toEqual(["Mock"]);
  });

  test("reload applies live HTTP, MCP, Git, provider, relay, and app policies", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-config-reload-runtime-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-config-reload-agent-"));
    await mkdir(paseoHome, { recursive: true });
    const configPath = path.join(paseoHome, "config.json");
    const initialPersisted = {
      version: 1 as const,
      daemon: {
        listen: "127.0.0.1:0",
        hostnames: ["127.0.0.1", "before.example.test"],
        cors: { allowedOrigins: ["https://before.example.test"] },
        trustedProxies: [],
        mcp: { enabled: true, injectIntoAgents: false },
        git: { maxProcessesPerSecond: 64, maxProcessConcurrency: 8 },
        relay: {
          enabled: false,
          endpoint: "127.0.0.1:9",
          publicEndpoint: "127.0.0.1:9",
          useTls: false,
          publicUseTls: false,
        },
      },
      app: { baseUrl: "https://before.example.test" },
    };
    await writeFile(configPath, `${JSON.stringify(initialPersisted, null, 2)}\n`, "utf-8");
    const config = loadConfig(paseoHome, { env: {} });
    config.staticDir = staticDir;
    config.agentClients = createTestAgentClients();
    config.agentStoragePath = path.join(paseoHome, "agents");
    config.isDev = true;
    config.speech = {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }));
    let client: DaemonClient | null = null;
    let proxyUpstream: http.Server | null = null;

    try {
      await daemon.start();
      const target = daemon.getListenTarget();
      if (!target || target.type !== "tcp") throw new Error("Expected a TCP listener");
      client = new DaemonClient({
        url: `ws://127.0.0.1:${target.port}/ws`,
        appVersion: "0.4.0",
      });
      await client.connect();

      proxyUpstream = http.createServer((req, res) => {
        res.end(String(req.headers["x-forwarded-proto"] ?? "missing"));
      });
      await new Promise<void>((resolve) => proxyUpstream?.listen(0, "127.0.0.1", resolve));
      const proxyAddress = proxyUpstream.address();
      if (!proxyAddress || typeof proxyAddress === "string") {
        throw new Error("Expected proxy upstream TCP address");
      }
      const proxyRoute = daemon.serviceProxy.registerWorkspaceService({
        workspaceId: "workspace-config-reload",
        projectSlug: "reload",
        branchName: "main",
        scriptName: "proxy",
        port: proxyAddress.port,
      });
      const proxyHost = `${proxyRoute.hostname}:${target.port}`;

      expect(
        (await httpGetWithHost(target.port, "before.example.test", "/api/health")).status,
      ).toBe(200);
      expect((await httpGetWithHost(target.port, "after.example.test", "/api/health")).status).toBe(
        403,
      );
      const beforeCors = await fetch(`http://127.0.0.1:${target.port}/api/health`, {
        headers: { Origin: "https://before.example.test" },
      });
      expect(beforeCors.headers.get("access-control-allow-origin")).toBe(
        "https://before.example.test",
      );
      const beforeMcp = await fetch(`http://127.0.0.1:${target.port}/mcp/agents`, {
        method: "POST",
      });
      expect(beforeMcp.status).toBe(406);
      const beforeProxyReload = await httpGetWithHost(target.port, proxyHost, "/", {
        "x-forwarded-proto": "https",
      });
      expect(await beforeProxyReload.text()).toBe("http");

      const reloadedPersisted = {
        ...initialPersisted,
        daemon: {
          ...initialPersisted.daemon,
          hostnames: ["127.0.0.1", "after.example.test"],
          cors: { allowedOrigins: ["https://after.example.test"] },
          trustedProxies: true as const,
          mcp: { enabled: false, injectIntoAgents: false },
          git: { maxProcessesPerSecond: 5, maxProcessConcurrency: 1 },
          relay: { ...initialPersisted.daemon.relay, enabled: true },
        },
        app: { baseUrl: "https://after.example.test" },
        agents: {
          catalogRefreshTimeoutMs: 5_000,
          providers: { codex: { enabled: false } },
        },
      };
      await writeFile(configPath, `${JSON.stringify(reloadedPersisted, null, 2)}\n`, "utf-8");

      const result = await client.reloadDaemonConfig("runtime-policies");

      expect(result).toEqual({
        requestId: "runtime-policies",
        appliedPaths: [
          "agents.catalogRefreshTimeoutMs",
          "agents.providers",
          "app.baseUrl",
          "daemon.cors.allowedOrigins",
          "daemon.git.maxProcessConcurrency",
          "daemon.git.maxProcessesPerSecond",
          "daemon.hostnames",
          "daemon.mcp.enabled",
          "daemon.relay.enabled",
          "daemon.sharedProviderPreferences",
          "daemon.trustedProxies",
        ],
        restartRequiredPaths: [],
        overrideControlledPaths: [],
      });
      expect(
        (await httpGetWithHost(target.port, "before.example.test", "/api/health")).status,
      ).toBe(403);
      expect((await httpGetWithHost(target.port, "after.example.test", "/api/health")).status).toBe(
        200,
      );
      const afterCors = await fetch(`http://127.0.0.1:${target.port}/api/health`, {
        headers: { Origin: "https://after.example.test" },
      });
      expect(afterCors.headers.get("access-control-allow-origin")).toBe(
        "https://after.example.test",
      );
      const afterProxyReload = await httpGetWithHost(target.port, proxyHost, "/", {
        "x-forwarded-proto": "https",
      });
      expect(await afterProxyReload.text()).toBe("https");
      await expect(
        probeWebSocketConnection(`ws://127.0.0.1:${target.port}/ws`, {
          host: "after.example.test",
          origin: "https://after.example.test",
        }),
      ).resolves.toEqual({ status: "connected" });
      await expect(
        probeWebSocketConnection(`ws://127.0.0.1:${target.port}/ws`, {
          host: "after.example.test",
          origin: "https://before.example.test",
        }),
      ).resolves.toEqual({ status: "rejected", statusCode: 403 });
      expect(
        (
          await fetch(`http://127.0.0.1:${target.port}/mcp/agents`, {
            method: "POST",
          })
        ).status,
      ).toBe(404);
      expect(snapshotGitCommandRuntimeMetrics()).toMatchObject({
        concurrencyLimit: 1,
        maxProcessesPerSecond: 5,
      });
      await expect(
        daemon.agentManager.createAgent({ provider: "codex", cwd: agentCwd }, undefined, {
          workspaceId: undefined,
        }),
      ).rejects.toThrow(/disabled/i);
      expect((await client.getDaemonStatus()).relay?.enabled).toBe(true);
    } finally {
      configureGitProcessPolicy(DEFAULT_GIT_PROCESS_POLICY);
      await client?.close().catch(() => undefined);
      await daemon.stop().catch(() => undefined);
      if (proxyUpstream) {
        await new Promise<void>((resolve) => proxyUpstream?.close(() => resolve()));
      }
      await Promise.all([
        rm(paseoHomeRoot, { recursive: true, force: true }),
        rm(staticDir, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    }
  });

  function httpGetWithHost(
    port: number,
    host: string,
    requestPath: string,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: "127.0.0.1", port, path: requestPath, headers: { host, ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 0,
                headers: res.headers as HeadersInit,
              }),
            );
          });
        },
      );
      req.on("error", reject);
    });
  }

  test("proxies registered service hosts before daemon auth while daemon APIs stay protected", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("service-ok");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected upstream TCP address");
    }

    const daemonHandle = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("secret") },
    });
    try {
      daemonHandle.daemon.serviceProxy.registerWorkspaceService({
        workspaceId: "workspace-service-auth",
        projectSlug: "repo",
        branchName: "main",
        scriptName: "web",
        port: address.port,
      });

      const serviceResponse = await httpGetWithHost(
        daemonHandle.port,
        `web--repo.localhost:${daemonHandle.port}`,
        "/",
      );
      expect(serviceResponse.status).toBe(200);
      expect(await serviceResponse.text()).toBe("service-ok");

      const daemonResponse = await httpGetWithHost(
        daemonHandle.port,
        `daemon.localhost:${daemonHandle.port}`,
        "/api/status",
      );
      expect(daemonResponse.status).toBe(401);
    } finally {
      await daemonHandle.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test("configured public service namespace misses never reach daemon APIs", async () => {
    const daemonHandle = await createTestPaseoDaemon({
      serviceProxy: {
        publicBaseUrl: "https://services.example.com",
        standaloneListen: null,
      },
    });
    try {
      const response = await httpGetWithHost(
        daemonHandle.port,
        `missing.services.example.com:${daemonHandle.port}`,
        "/api/status",
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("404 Not Found");
    } finally {
      await daemonHandle.close();
    }
  });

  test("rolls back daemon listener when standalone service proxy startup fails", async () => {
    const occupiedServer = http.createServer((_req, res) => {
      res.end("occupied");
    });
    await new Promise<void>((resolve) => occupiedServer.listen(0, "127.0.0.1", resolve));
    const address = occupiedServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected occupied TCP address");
    }

    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-standalone-rollback-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    await mkdir(paseoHome, { recursive: true });
    const config: PaseoDaemonConfig = {
      systemProjectEnabled: false,
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
      serviceProxy: {
        standaloneListen: `127.0.0.1:${address.port}`,
      },
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }));

    try {
      await expect(daemon.start()).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${daemon.port}/api/health`)).rejects.toThrow();
    } finally {
      await daemon.stop().catch(() => undefined);
      await new Promise<void>((resolve) => occupiedServer.close(() => resolve()));
      await rm(paseoHomeRoot, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  test("local service namespace misses never reach daemon APIs", async () => {
    const daemonHandle = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("secret") },
    });
    try {
      const response = await httpGetWithHost(
        daemonHandle.port,
        `missing--repo.localhost:${daemonHandle.port}`,
        "/api/status",
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("404 Not Found");
    } finally {
      await daemonHandle.close();
    }
  });

  test("daemon websocket still upgrades when service proxy upgrade handler is mounted", async () => {
    const daemonHandle = await createTestPaseoDaemon();
    const ws = new WebSocket(`ws://127.0.0.1:${daemonHandle.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
      await daemonHandle.close();
    }
  });

  test("relay config changes during Hub enrollment reach the live runtime", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-relay-startup-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      path.join(paseoHome, "hub-relationship.json"),
      `${JSON.stringify({
        version: 1,
        state: "pending",
        relationship: {
          daemonId: "daemon-startup-race",
          idempotencyKey: "enrollment-startup-race",
          hubOrigin: "https://hub.test",
          createdAt: "2026-07-31T00:00:00.000Z",
          scopes: ["hub.execution.*"],
        },
        credential: { secret: "credential" },
        enrollment: { token: "enrollment-token" },
        identity: { serverId: "server-startup-race", daemonPublicKey: "public-key" },
      })}\n`,
      "utf-8",
    );

    let markEnrollmentStarted: () => void = () => undefined;
    const enrollmentStarted = new Promise<void>((resolve) => {
      markEnrollmentStarted = resolve;
    });
    let releaseEnrollment: () => void = () => undefined;
    const enrollmentReleased = new Promise<void>((resolve) => {
      releaseEnrollment = resolve;
    });
    const remote: HubRelationshipRemote = {
      async enroll(input: HubEnrollment): Promise<HubEnrollmentResult> {
        markEnrollmentStarted();
        await enrollmentReleased;
        return {
          daemonId: input.daemonId,
          permissions: input.permissions,
          webSocketUrl: "wss://hub.test/daemon",
        };
      },
      async updatePermissions(input) {
        return { permissions: input.permissions };
      },
      async revoke(_input: HubRevocation): Promise<void> {},
      openSocket(_input: HubSocketCredentials, _events: HubSocketEvents): HubSocketConnection {
        return { close: () => undefined };
      },
    };
    const config: PaseoDaemonConfig = {
      systemProjectEnabled: false,
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      relayEndpoint: "127.0.0.1:9",
      relayUseTls: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      hubRelationshipRemote: remote,
    });
    const starting = daemon.start();
    let client: DaemonClient | null = null;

    try {
      await enrollmentStarted;
      const listenTarget = daemon.getListenTarget();
      if (!listenTarget || listenTarget.type !== "tcp") {
        throw new Error("Expected daemon TCP listener during Hub enrollment");
      }
      client = new DaemonClient({
        url: `ws://127.0.0.1:${listenTarget.port}/ws`,
        appVersion: "0.1.82",
      });
      await client.connect();
      await client.patchDaemonConfig({ relay: { enabled: true } });
      releaseEnrollment();
      await starting;

      const status = await client.getDaemonStatus();
      expect(status.relay?.enabled).toBe(true);
    } finally {
      releaseEnrollment();
      await starting.catch(() => undefined);
      await client?.close().catch(() => undefined);
      await daemon.stop().catch(() => undefined);
      await rm(paseoHomeRoot, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  test("stops new connections and agent registrations before closing agents", async () => {
    const shutdown = await beginDaemonShutdownWithAgentClosing();
    try {
      await expect(
        Promise.all([shutdown.probeReconnect(), shutdown.tryCreateAgent()]),
      ).resolves.toEqual([{ status: "rejected", statusCode: 503 }, "rejected"]);
    } finally {
      await shutdown.finish();
    }
  });

  test("standalone listener exposes services only", async () => {
    const standalonePort = await findFreePort();
    const upstream = http.createServer((_req, res) => {
      res.end("service-ok");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === "string") {
      throw new Error("Expected upstream TCP address");
    }

    const daemonHandle = await createTestPaseoDaemon({
      serviceProxy: { standaloneListen: `127.0.0.1:${standalonePort}` },
    });
    try {
      daemonHandle.daemon.serviceProxy.registerWorkspaceService({
        workspaceId: "workspace-standalone",
        projectSlug: "repo",
        branchName: "main",
        scriptName: "web",
        port: upstreamAddress.port,
      });

      const serviceResponse = await httpGetWithHost(
        standalonePort,
        `web--repo.localhost:${standalonePort}`,
        "/",
      );
      expect(serviceResponse.status).toBe(200);
      expect(await serviceResponse.text()).toBe("service-ok");

      for (const requestPath of ["/api/health", "/ws", "/mcp/agents", "/index.html", "/files/x"]) {
        const response = await httpGetWithHost(
          standalonePort,
          `daemon.localhost:${standalonePort}`,
          requestPath,
        );
        expect(response.status).toBe(404);
      }
    } finally {
      await daemonHandle.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test("rolls back standalone listener without starting plugins when main listen fails", async () => {
    const mainPort = await findFreePort();
    const occupiedMain = http.createServer((_req, res) => {
      res.end("occupied-main");
    });
    await new Promise<void>((resolve) => occupiedMain.listen(mainPort, "127.0.0.1", resolve));
    const standalonePort = await findFreePort();

    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-main-rollback-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const pluginDirectory = path.join(paseoHomeRoot, "plugin");
    const pluginPidPath = path.join(pluginDirectory, "plugin.pid");
    await mkdir(paseoHome, { recursive: true });
    if (!isPlatform("win32")) {
      await mkdir(pluginDirectory);
      await writeFile(
        path.join(pluginDirectory, "paseo-plugin.json"),
        JSON.stringify({
          id: "startup-rollback",
          requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
        }),
      );
      await writeFile(
        path.join(pluginDirectory, "index.server.ts"),
        `import { writeFileSync } from "node:fs";
export default function contribute(plugin: unknown) {
  void plugin;
  writeFileSync(${JSON.stringify(pluginPidPath)}, String(process.pid));
}`,
      );
    }
    const config: PaseoDaemonConfig = {
      listen: `127.0.0.1:${mainPort}`,
      paseoHome,
      // Test daemons start without the System project, as the shared daemon fixture does.
      systemProjectEnabled: false,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
      serviceProxy: { standaloneListen: `127.0.0.1:${standalonePort}` },
      pluginsEnabled: !isPlatform("win32"),
      plugins: isPlatform("win32")
        ? {}
        : { "startup-rollback": { source: "directory", path: pluginDirectory } },
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }));

    try {
      await expect(daemon.start()).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${standalonePort}/api/health`)).rejects.toThrow();
      if (!isPlatform("win32")) {
        await expect(readFile(pluginPidPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await daemon.stop().catch(() => undefined);
      await new Promise<void>((resolve) => occupiedMain.close(() => resolve()));
      await rm(paseoHomeRoot, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  test("redacts Agent MCP debug request credentials and bodies", async () => {
    const logLines: string[] = [];
    const logger = pino(
      { level: "debug" },
      {
        write: (line: string) => {
          logLines.push(line);
        },
      },
    );
    const daemonHandle = await createTestPaseoDaemon({
      logger,
      mcpDebug: true,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${daemonHandle.port}/mcp/agents`, {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-debug-token",
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            apiKey: "secret-body-token",
          },
        }),
      });

      await response.text();
      const logs = logLines.join("\n");
      expect(logs).toContain("Agent MCP request");
      expect(logs).toContain("[redacted]");
      expect(logs).toContain('"method":"tools/call"');
      expect(logs).toContain('"hasParams":true');
      expect(logs).not.toContain("secret-debug-token");
      expect(logs).not.toContain("secret-body-token");
      expect(logs).not.toContain("apiKey");
    } finally {
      await daemonHandle.close();
    }
  });

  test("starts when OpenAI speech provider is configured without credentials", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-openai-config-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    await mkdir(paseoHome, { recursive: true });

    const config: PaseoDaemonConfig = {
      systemProjectEnabled: false,
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: {
        providers: {
          dictationStt: { provider: "openai", explicit: true },
          voiceStt: { provider: "openai", explicit: true },
          voiceTts: { provider: "openai", explicit: true },
        },
      },
    };

    try {
      const daemon = await createPaseoDaemon(config, pino({ level: "silent" }));
      try {
        await daemon.start();
        expect(daemon.getListenTarget()).toBeDefined();
        // Must also stop without throwing
      } finally {
        await daemon.stop();
      }
    } finally {
      await rm(paseoHomeRoot, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  test("does not block daemon start on local speech model downloads", async () => {
    const originalFetch = globalThis.fetch;
    let releaseFetch: ((value: Response) => void) | null = null;
    const fetchGate = new Promise<Response>((resolve) => {
      releaseFetch = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => fetchGate),
    );

    const daemonHandle = await createTestPaseoDaemon({
      speech: {
        providers: {
          dictationStt: { provider: "local", explicit: true, enabled: true },
          voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
          voiceStt: { provider: "local", explicit: true, enabled: false },
          voiceTts: { provider: "local", explicit: true, enabled: false },
        },
        local: {
          modelsDir: path.join(os.tmpdir(), `paseo-missing-models-${Date.now()}`),
          models: {
            dictationStt: "parakeet-tdt-0.6b-v2-int8",
            voiceStt: "parakeet-tdt-0.6b-v2-int8",
            voiceTts: "kokoro-en-v0_19",
          },
        },
      },
    });

    try {
      const response = await originalFetch(`http://127.0.0.1:${daemonHandle.port}/api/health`);
      expect(response.ok).toBe(true);
    } finally {
      releaseFetch?.(
        new Response(null, {
          status: 500,
          statusText: "test cleanup",
        }),
      );
      vi.unstubAllGlobals();
      globalThis.fetch = originalFetch;
      await daemonHandle.close();
    }
  });

  test("parses whitespace-padded numeric port strings", () => {
    expect(parseListenString(" 6767 ")).toEqual({
      type: "tcp",
      host: "127.0.0.1",
      port: 6767,
    });
  });

  test("parses IPv6 listen targets correctly", () => {
    expect(parseListenString("[::1]:6767")).toEqual({
      type: "tcp",
      host: "::1",
      port: 6767,
    });
    expect(parseListenString("[::]:6767")).toEqual({
      type: "tcp",
      host: "::",
      port: 6767,
    });
  });

  test("rejects Windows absolute paths that are not named pipes", () => {
    // A Windows drive path like C:\daemon must NOT be silently parsed as TCP
    // (split(":") would yield host="C" and port="\\daemon" which is nonsensical).
    expect(() => parseListenString(String.raw`C:\daemon`)).toThrow();
    expect(() => parseListenString(String.raw`D:\Users\foo\.paseo\daemon.sock`)).toThrow();
    // Single-letter "host" with no valid port is not a valid listen string
    expect(() => parseListenString(String.raw`C:\some\path`)).toThrow();
  });

  test("parses Windows named pipes as managed IPC listen targets", () => {
    expect(parseListenString(String.raw`\\.\pipe\paseo-managed-test`)).toEqual({
      type: "pipe",
      path: String.raw`\\.\pipe\paseo-managed-test`,
    });
    expect(parseListenString(`pipe://${String.raw`\\.\pipe\paseo-managed-test`}`)).toEqual({
      type: "pipe",
      path: String.raw`\\.\pipe\paseo-managed-test`,
    });
  });

  // POSIX-only: Unix socket listen paths are invalid Windows listen targets.
  test.skipIf(isPlatform("win32"))(
    "generates a relay pairing offer for unix socket listeners",
    async () => {
      const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-socket-relay-"));
      const paseoHome = path.join(paseoHomeRoot, ".paseo");
      const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
      const socketPath = path.join(paseoHomeRoot, "run", "paseo.sock");
      await mkdir(path.dirname(socketPath), { recursive: true });
      await mkdir(paseoHome, { recursive: true });
      const logger = pino({ level: "silent" });

      const config: PaseoDaemonConfig = {
        systemProjectEnabled: false,
        listen: socketPath,
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        staticDir,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: true,
        relayEndpoint: "127.0.0.1:9",
        relayPublicEndpoint: "127.0.0.1:9",
        appBaseUrl: "https://app.paseo.sh",
        openai: undefined,
        speech: undefined,
      };

      const daemon = await createPaseoDaemon(config, logger);

      try {
        await daemon.start();
        const pairing = await generateLocalPairingOffer({
          paseoHome,
          relayEnabled: true,
          relayEndpoint: "127.0.0.1:9",
          relayPublicEndpoint: "127.0.0.1:9",
          appBaseUrl: "https://app.paseo.sh",
          includeQr: false,
        });
        expect(pairing.relayEnabled).toBe(true);
        expect(pairing.url?.startsWith("https://app.paseo.sh/#offer=")).toBe(true);
      } finally {
        await daemon.stop().catch(() => undefined);
        await daemon.agentManager.flush().catch(() => undefined);
        await rm(paseoHomeRoot, { recursive: true, force: true });
        await rm(staticDir, { recursive: true, force: true });
      }
    },
  );
});

function holdAgentClose(): HeldAgentClose {
  let armed = false;
  let markStarted = () => {};
  let finish = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    started,
    arm() {
      armed = true;
    },
    async closeSession() {
      if (!armed) {
        return;
      }
      markStarted();
      await finished;
    },
    finish: () => finish(),
  };
}

async function beginDaemonShutdownWithAgentClosing(): Promise<BlockedDaemonShutdown> {
  const heldAgentClose = holdAgentClose();
  const daemonHandle = await createTestPaseoDaemon({
    cleanup: false,
    agentClients: createTestAgentClients({ closeSession: heldAgentClose.closeSession }),
  });
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-shutdown-agent-"));
  await daemonHandle.daemon.agentManager.createAgent(
    {
      provider: "codex",
      cwd: agentCwd,
    },
    undefined,
    { workspaceId: undefined },
  );

  heldAgentClose.arm();
  const stopPromise = daemonHandle.daemon.stop();
  await heldAgentClose.started;

  return {
    probeReconnect: () => probeWebSocketConnection(`ws://127.0.0.1:${daemonHandle.port}/ws`),
    async tryCreateAgent() {
      try {
        await daemonHandle.daemon.agentManager.createAgent(
          {
            provider: "codex",
            cwd: agentCwd,
          },
          undefined,
          { workspaceId: undefined },
        );
        return "created";
      } catch (error) {
        if (error instanceof AgentManagerShuttingDownError) {
          return "rejected";
        }
        throw error;
      }
    },
    async finish() {
      heldAgentClose.finish();
      await stopPromise;
      await daemonHandle.daemon.agentManager.flush().catch(() => undefined);
      await Promise.all([
        rm(path.dirname(daemonHandle.paseoHome), { recursive: true, force: true }),
        rm(daemonHandle.staticDir, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    },
  };
}

function probeWebSocketConnection(
  url: string,
  headers?: { host?: string; origin?: string },
): Promise<WebSocketProbeResult> {
  const ws = new WebSocket(url, {
    headers: {
      ...(headers?.host ? { Host: headers.host } : {}),
      ...(headers?.origin ? { Origin: headers.origin } : {}),
    },
  });
  return new Promise((resolve) => {
    ws.once("open", () => {
      ws.close();
      resolve({ status: "connected" });
    });
    ws.once("error", () => resolve({ status: "rejected", statusCode: null }));
    ws.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve({ status: "rejected", statusCode: response.statusCode ?? null });
    });
  });
}

test("disabled recovery closes stale active records without resuming sessions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-stale-status-"));
  const logger = pino({ level: "silent" });
  const storagePath = path.join(root, ".paseo", "agents");
  const storage = new AgentStorage(storagePath, logger);
  const timestamp = "2025-01-01T00:00:00.000Z";
  const registryDir = path.join(root, ".paseo", "projects");
  await new FileBackedProjectRegistry(path.join(registryDir, "projects.json"), logger).upsert(
    createPersistedProjectRecord({
      projectId: "existing-project",
      rootPath: root,
      kind: "non_git",
      displayName: "Existing",
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  await new FileBackedWorkspaceRegistry(path.join(registryDir, "workspaces.json"), logger).upsert(
    createPersistedWorkspaceRecord({
      workspaceId: "existing-workspace",
      projectId: "existing-project",
      cwd: root,
      kind: "directory",
      displayName: "Existing",
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  const records: StoredAgentRecord[] = ["running", "initializing", "idle", "error", "closed"].map(
    (status, index) => ({
      id: randomUUID(),
      workspaceId: "existing-workspace",
      provider: "codex",
      cwd: root,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-02T00:00:00.000Z",
      lastActivityAt: "2025-01-02T00:00:00.000Z",
      lastStatus: status as StoredAgentRecord["lastStatus"],
      title: `Keep ${status}`,
      labels: { "paseo.parent-agent-id": "parent", custom: "keep" },
      persistence: { provider: "codex", sessionId: `session-${index}` },
      config: { modeId: "full-access" },
      requiresAttention: true,
      attentionReason: "permission",
      attentionTimestamp: "2025-01-02T00:00:00.000Z",
      archivedAt: index === 1 ? "2025-01-03T00:00:00.000Z" : null,
    }),
  );
  for (const record of records) await storage.upsert(record);
  let sessionsCreated = 0;
  const handle = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    resumeOnStartup: false,
    agentClients: createTestAgentClients({
      beforeCreateSession: async () => {
        sessionsCreated++;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  try {
    const expected = records.map((record) => ({
      ...record,
      resumeOnStartup: false,
      lastStatus:
        record.lastStatus === "running" || record.lastStatus === "initializing"
          ? "closed"
          : record.lastStatus,
    }));
    expect(
      (await handle.daemon.agentStorage.list()).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
    // A fresh reader proves the repaired states were written, rather than projected only in memory.
    expect(
      (await new AgentStorage(storagePath, logger).list()).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(expected);
    expect(handle.daemon.agentManager.listAgents()).toEqual([]);
    expect(sessionsCreated).toBe(0);
    await client.connect();
    const snapshot = await client.fetchAgents({ filter: { includeArchived: true } });
    expect(
      Object.fromEntries(snapshot.entries.map((entry) => [entry.agent.id, entry.agent.status])),
    ).toEqual(Object.fromEntries(expected.map((record) => [record.id, record.lastStatus])));
    const opened = await ensureAgentLoaded(records[0]!.id, {
      agentManager: handle.daemon.agentManager,
      agentStorage: handle.daemon.agentStorage,
      logger,
    });
    expect(opened.id).toBe(records[0]!.id);
    expect(opened.persistence?.sessionId).toBe("session-0");
    expect(opened.lifecycle).toBe("idle");
    await handle.daemon.agentManager.runAgent(opened.id, "hello");
    expect(handle.daemon.agentManager.getAgent(opened.id)?.lifecycle).toBe("idle");
  } finally {
    await client.close();
    await handle.close();
  }
}, 30_000);

test.each(["reject", "stall"] as const)(
  "shutdown closes Claude and its process despite a %s peer and stalled SDK handshake",
  async (failure) => {
    let child: ChildProcess | undefined;
    let ready!: () => void;
    const processReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let finishStream!: () => void;
    const streamFinished = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    const never = new Promise<never>(() => {});
    const authDirectory = await mkdtemp(path.join(os.tmpdir(), "shutdown-claude-auth-"));
    onTestFinished(() => rm(authDirectory, { recursive: true, force: true }));
    const authCommand = path.join(authDirectory, "connected.cjs");
    await writeFile(
      authCommand,
      `const command = process.argv.slice(2).join(" ");
if (command === "auth status") console.log(JSON.stringify({ loggedIn: true }));
else if (command === "stalled-process") {
  process.on("SIGTERM", () => {});
  console.log("ready");
  setInterval(() => {}, 1000);
} else process.exit(2);`,
    );
    const claude = new ClaudeAgentClient({
      runtimeSettings: {
        command: { mode: "replace", argv: [process.execPath, authCommand] },
        env: { CLAUDE_CONFIG_DIR: authDirectory },
      },
      logger: pino({ level: "silent" }),
      resolveBinary: async () => process.execPath,
      queryFactory: ({ options }) => {
        child = options.spawnClaudeCodeProcess!({
          command: process.execPath,
          args: ["stalled-process"],
          cwd: process.cwd(),
          env: process.env,
          signal: new AbortController().signal,
        }) as ChildProcess;
        child.stdout!.once("data", ready);
        // The session pauses this output until the SDK reads it, and this adapter stands in for it.
        child.stdout!.resume();
        let initialized = false;
        // An injected SDK adapter leaves an active turn and both close requests unanswered.
        return {
          async next() {
            if (!initialized) {
              initialized = true;
              return {
                done: false,
                value: {
                  type: "system",
                  subtype: "init",
                  session_id: "shutdown-session",
                  permissionMode: "default",
                },
              };
            }
            await streamFinished;
            return { done: true, value: undefined };
          },
          interrupt: () => never,
          return: () => never,
          close() {},
          async supportedModels() {
            return [];
          },
          async supportedCommands() {
            return [];
          },
          async setPermissionMode() {},
          async setModel() {},
          async applyFlagSettings() {},
          [Symbol.asyncIterator]() {
            return this;
          },
        } as Query;
      },
    });
    let armed = false;
    let peerRunning!: () => void;
    const peerReady = new Promise<void>((resolve) => {
      peerRunning = resolve;
    });
    const peers = createTestAgentClients({
      beforeTurnComplete: async () => {
        peerRunning();
        await streamFinished;
      },
      closeSession: async () => {
        if (!armed) return;
        if (failure === "reject") throw new Error("peer close rejected");
        await never;
      },
    });
    const handle = await createTestPaseoDaemon({ agentClients: { claude, codex: peers.codex } });
    let stopped = false;
    let run: Promise<unknown> | undefined;
    let peerRun: Promise<unknown> | undefined;
    try {
      const agent = await handle.daemon.agentManager.createAgent(
        { provider: "claude", cwd: handle.paseoHome },
        undefined,
        { workspaceId: undefined },
      );
      run = handle.daemon.agentManager.runAgent(agent.id, "keep working").catch(() => undefined);
      await processReady;
      expect(handle.daemon.agentManager.getAgent(agent.id)?.lifecycle).toBe("running");
      const peer = await handle.daemon.agentManager.createAgent(
        { provider: "codex", cwd: handle.paseoHome, modeId: "full-access" },
        undefined,
        { workspaceId: undefined },
      );
      peerRun = handle.daemon.agentManager.runAgent(peer.id, "keep working").catch(() => undefined);
      await peerReady;
      armed = true;
      await handle.daemon.stop();
      stopped = true;
      // Windows taskkill is forceful on the first signal; POSIX escalates after SIGTERM.
      expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
      expect((await handle.daemon.agentStorage.get(agent.id))?.lastStatus).toBe("closed");
      expect(handle.daemon.agentManager.getAgent(agent.id)).toBeNull();
      expect((await handle.daemon.agentStorage.get(peer.id))?.lastStatus).toBe("running");
    } finally {
      finishStream();
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      if (!stopped) await handle.daemon.stop();
      await Promise.all([run, peerRun]);
      // A real Host has exited by now. Here the released peer still saves its finished turn, and
      // that write must not land in the folder while it is being removed.
      await handle.daemon.agentManager.flush();
      await handle.daemon.agentStorage.flush();
      await rm(path.dirname(handle.paseoHome), { recursive: true, force: true });
      await rm(handle.staticDir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a new question is pushed once to every subscribed browser unless its thread is on screen", async () => {
  const posted: string[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://fcm.googleapis.com/")) return realFetch(input, init);
    posted.push(url);
    return new Response(null, { status: 201 });
  });
  onTestFinished(() => vi.unstubAllGlobals());
  const password = "browser-push";
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients(),
    auth: { password: hashDaemonPassword(password) },
    mcpEnabled: false,
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const connect = (clientId: string) =>
    new DaemonClient({ url, appVersion: "0.7.2", clientType: "browser", clientId, password });
  const phone = connect("clid_phone");
  const laptop = connect("clid_laptop");
  onTestFinished(async () => {
    await phone.close();
    await laptop.close();
    await daemon.close();
  });
  await phone.connect();
  await laptop.connect();

  const subscribe = (client: DaemonClient, device: string) => {
    const keys = createECDH("prime256v1");
    return client.subscribeWebPush({
      endpoint: `https://fcm.googleapis.com/fcm/send/${device}`,
      keys: {
        p256dh: keys.generateKeys().toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    });
  };
  expect(await subscribe(phone, "phone")).toBeNull();
  expect(await subscribe(laptop, "laptop")).toBeNull();
  // The laptop's clock runs an hour ahead; the quiet follows the Host's clock.
  let usedAtMs = Date.now() + 60 * 60_000;
  const showOnLaptop = async (
    focusedAgentId: string,
    windowFocused?: boolean,
    appVisible = true,
  ) => {
    laptop.sendHeartbeat({
      deviceType: "web",
      focusedAgentId,
      lastActivityAt: new Date(usedAtMs).toISOString(),
      appVisible,
      windowFocused,
    });
    await laptop.ping();
  };

  await phone.fetchAgents({ subscribe: {} });
  const agent = await phone.createAgent({ config: { provider: "codex", cwd: daemon.paseoHome } });
  const ask = {
    operation: "ask" as const,
    id: randomUUID(),
    question: "Ship it?",
    why: "The release waits.",
    recommendedDefault: "Yes",
  };
  // The laptop has the app open on another thread, so it is told as well.
  await showOnLaptop(randomUUID());
  await daemon.daemon.agentManager.mutateQuestions(agent.id, ask);
  await expect
    .poll(() => posted.toSorted())
    .toEqual([
      "https://fcm.googleapis.com/fcm/send/laptop",
      "https://fcm.googleapis.com/fcm/send/phone",
    ]);

  // A retried ask and an edit announce nothing.
  await daemon.daemon.agentManager.mutateQuestions(agent.id, ask);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, {
    operation: "update",
    id: ask.id,
    question: "Ship it today?",
  });
  // An internal agent's question is one the owner cannot open.
  const internal = await daemon.daemon.agentManager.createAgent(
    { provider: "codex", cwd: daemon.paseoHome, internal: true },
    undefined,
    { workspaceId: undefined },
  );
  await daemon.daemon.agentManager
    .mutateQuestions(internal.id, { ...ask, id: randomUUID() })
    .catch(() => undefined);
  // The owner is reading the asking thread on the laptop, so the phone stays quiet too. This app
  // is too old to report window focus.
  await showOnLaptop(agent.id);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, { ...ask, id: randomUUID() });
  // Visible beside another app is not reading it.
  usedAtMs += 5_000;
  await showOnLaptop(agent.id, false);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, { ...ask, id: randomUUID() });
  await expect.poll(() => posted.length).toBe(4);
  // Neither is a hidden tab.
  await showOnLaptop(agent.id, true, false);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, { ...ask, id: randomUUID() });
  await expect.poll(() => posted.length).toBe(6);
  await showOnLaptop(agent.id, true);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, { ...ask, id: randomUUID() });
  await laptop.ping();
  // Four minutes later the laptop still reports, without new use, so the quiet has ended.
  const hostNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => hostNow() + 4 * 60_000);
  onTestFinished(() => clock.mockRestore());
  await showOnLaptop(agent.id, true);
  await daemon.daemon.agentManager.mutateQuestions(agent.id, { ...ask, id: randomUUID() });
  await expect.poll(() => posted.length).toBe(8);
  // Nothing else arrives late, so the questions asked on screen really announced nothing.
  await phone.ping();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(posted).toHaveLength(8);
}, 30000);

test("a damaged browser push key file turns the feature off without stopping the daemon", async () => {
  const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-web-push-"));
  await mkdir(path.join(paseoHomeRoot, ".paseo"), { recursive: true });
  await writeFile(path.join(paseoHomeRoot, ".paseo", "web-push-vapid.json"), "{ not json");
  const password = "browser-push";
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients(),
    auth: { password: hashDaemonPassword(password) },
    mcpEnabled: false,
    paseoHomeRoot,
  });
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.7.2",
    clientType: "browser",
    password,
  });
  onTestFinished(async () => {
    await owner.close();
    await daemon.close();
  });
  await owner.connect();
  expect(owner.webPushPublicKey()).toBeNull();
}, 30000);

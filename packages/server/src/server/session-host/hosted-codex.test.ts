import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  pausedRunnerRequestFile,
  projectFactoryClaimBranch,
} from "@getpaseo/server/factory-project";
import { createFactoryOrphanRetention, recoverPausedLean } from "../factory/lean/pause.js";
import {
  createHostedDeliveryRetention,
  initializeRunnerProvenance,
} from "../factory/lean/runner-provenance.js";
import type { DeliveryLedger, DeliveryRun } from "../factory/lean/delivery/executor.js";
import { AgentManager } from "../agent/agent-manager.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { createRunnerPort } from "../factory/lean/runners.js";
import { createLeanStateStore } from "../factory/lean/state.js";
import { LEAN_PROTOCOL_MAJOR, type LeanLedger } from "../factory/lean/types.js";
import {
  ProjectFactoryStateStore,
  projectFactoryStatePath,
  type ClaimState,
} from "../factory/project/state.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import type {
  AgentClient,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import {
  CONTROLLED_SESSION_CAPABILITIES,
  ControlledSession,
} from "../test-utils/controlled-provider-session.js";
import { createSessionHostConnector } from "./connector.js";
import { createAgentProviderRuntime } from "../agent/provider-runtime.js";
import { resolveFactoryCodexAccount } from "../execution-installation/accounts/codex-signin-consumer.js";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import type { FactoryManagedCodexAccount } from "../agent/providers/codex/factory-boundary.js";
import { createAppliedSeqStore } from "./applied-store.js";
import { planHostedStartup } from "./boot-attach.js";
import type { HostedAdoption, HostedSessionRouting } from "./hosted-agent-client.js";
import { createHostedAgentClient } from "./hosted-agent-client.js";
import { HostedAgentSession } from "./hosted-agent-session.js";
import { rotateSessionHostToken, sessionHostPaths } from "./host-files.js";
import * as hostFiles from "./host-files.js";
import { startSessionHost } from "./host.js";
import { createProviderSessionFactory, type HostedClientFactory } from "./provider-sessions.js";

const logger = pino({ level: "silent" });
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const CUSTOM_PROVIDER = { id: "codex-account-1", label: "Codex 1", extends: "codex" };
const config: AgentSessionConfig = { provider: "codex", cwd: "/work", model: "gpt-5.4" };

/**
 * A host whose client factory builds Codex-shaped sessions (goals on, /goal and /compact handled)
 * and records what the worker asked it to build.
 */
async function codexFixture(
  options: {
    managed?: true;
    legacyBuilder?: true;
    resolve?: () => Promise<FactoryManagedCodexAccount | null>;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "hosted-codex-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = sessionHostPaths(home);
  const token = await rotateSessionHostToken(paths);
  const hosted: ControlledSession[] = [];
  const factoryInputs: Parameters<HostedClientFactory>[0][] = [];
  const openSession = createProviderSessionFactory({
    logger,
    createClient: (input) => {
      factoryInputs.push(input);
      return {
        provider: "codex",
        capabilities: CONTROLLED_SESSION_CAPABILITIES,
        async createSession(sessionConfig) {
          const session = new ControlledSession(sessionConfig, [], {
            provider: "codex",
            goals: true,
          });
          hosted.push(session);
          return session;
        },
        async resumeSession(_handle, overrides) {
          const session = new ControlledSession({ provider: "codex", cwd: "/", ...overrides }, [], {
            provider: "codex",
            goals: true,
          });
          hosted.push(session);
          return session;
        },
        async fetchCatalog() {
          return { models: [], modes: [] };
        },
        async isAvailable() {
          return true;
        },
      };
    },
  });
  const host = await startSessionHost({
    socketPath: paths.socketPath,
    token,
    mcpToken: "test-mcp-token",
    factoryManagedCodex: options.managed,
    openSession: (params) => {
      const binding = params.factoryManagedCodex;
      // Seed a resident session whose original transport binding predates Builder isolation.
      return options.legacyBuilder && binding?.boundary === "checkout-write"
        ? openSession({ ...params, factoryManagedCodex: { ...binding, builderIsolation: 1 } })
        : openSession(params);
    },
  });
  cleanups.push(() => host.close());
  const newConnector = () => {
    const connector = createSessionHostConnector({ paths, logger, retryAfterMs: 0 });
    cleanups.push(() => connector.close());
    return connector;
  };
  const connector = newConnector();
  const local: ControlledSession[] = [];
  const inner: AgentClient = {
    provider: "codex",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    async createSession(sessionConfig) {
      const session = new ControlledSession(sessionConfig, [], { provider: "codex" });
      local.push(session);
      return session;
    },
    async resumeSession(_handle, overrides) {
      const session = new ControlledSession({ provider: "codex", cwd: "/", ...overrides }, [], {
        provider: "codex",
      });
      local.push(session);
      return session;
    },
    async fetchCatalog() {
      return { models: [], modes: [] };
    },
    async isAvailable() {
      return true;
    },
  };
  const newWorker = (
    workerConnector: ReturnType<typeof newConnector>,
    routing: Partial<HostedSessionRouting> = {},
  ) =>
    createHostedAgentClient({
      inner,
      runtimeSettings: { env: { CODEX_HOME: "/accounts/codex-1" } },
      customProvider: CUSTOM_PROVIDER,
      factoryManagedAccount: options.resolve,
      routing: { connector: workerConnector, isEnabled: () => true, logger, ...routing },
    });
  return {
    home,
    client: newWorker(connector),
    hosted,
    local,
    factoryInputs,
    host,
    connector,
    paths,
    newWorker,
    newConnector,
  };
}

const managedAccount: FactoryManagedCodexAccount = {
  providerId: CUSTOM_PROVIDER.id,
  accountKey: "stable-installation-account",
  codexHome: "/accounts/codex-1",
  codexBinary: "/native/bin/codex",
};
const confined = { ...config, factoryCodexBoundary: "checkout-write" as const };

test("daemon provider runtime routes the installed account through the session host", async () => {
  const fixture = await codexFixture({ managed: true });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "factory-managed-runtime-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const creationId = "00000000-0000-4000-8000-000000000001";
  const providerId = `codex-account-${creationId}`;
  const codexHome = join(home, "codex-accounts", providerId);
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const definition = {
    id: "fixture-account",
    providerType: "codex",
    bindings: { host: providerId },
    policy: { enabled: true },
    accountSetup: { provider: "codex", creationId },
  };
  const providerOverrides = {
    [providerId]: { extends: "codex", label: "Fixture", env: { CODEX_HOME: codexHome } },
  };
  const store = {
    readInstallationSettingsAuthority: async () => ({
      environment: "host",
      serverId: "host",
      settings: { providerDefinitions: [definition], resourceExclusions: {} },
    }),
    get: () => ({ providers: providerOverrides }),
  } as unknown as DaemonConfigStore;
  const worker = async () => {
    const runtime = await createAgentProviderRuntime({
      paseoHome: home,
      logger,
      snapshotManager: {
        providerOverrides,
        sessionHost: { connector: fixture.newConnector(), isEnabled: () => true, logger },
        resolveFactoryManagedCodexAccount: (id) =>
          resolveFactoryCodexAccount(store, home, "host", id, async () => "/native/bin/codex"),
      },
    });
    cleanups.push(() => runtime.shutdown());
    return runtime.snapshotManager.getAgentManagerProviderState().clients[providerId]!;
  };
  const client = await worker();
  const context = { agentId: "managed-runtime-agent" };
  await client.createSession(confined, context);
  expect(fixture.factoryInputs[0]?.factoryManagedCodex).toMatchObject({
    providerId,
    codexHome,
    accountKey: definition.id,
  });
  const handle = { provider: "codex", sessionId: "managed-runtime-thread", metadata: confined };
  const recovered = await worker();
  await recovered.resumeSession(handle, {}, context);
  expect(fixture.hosted).toHaveLength(1);
  definition.policy.enabled = false;
  await expect(recovered.resumeSession(handle, {}, context)).rejects.toThrow(
    "account is unavailable",
  );
});

test("confined Codex opens and resumes only with the current daemon-resolved account", async () => {
  let current: FactoryManagedCodexAccount | null = managedAccount;
  let reads = 0;
  const fixture = await codexFixture({
    managed: true,
    resolve: async () => {
      reads++;
      return current;
    },
  });
  const context = { agentId: "factory-agent", env: { UNRELATED_VALUE: "worker-only" } };
  const created = await fixture.client.createSession(
    { ...confined, factoryManagedCodex: { accountKey: "agent-supplied" } } as AgentSessionConfig,
    context,
  );
  expect(created).toBeInstanceOf(HostedAgentSession);
  expect(fixture.factoryInputs[0]?.factoryManagedCodex).toEqual({
    ...managedAccount,
    boundary: "checkout-write",
    builderIsolation: 1,
  });

  const transport = await fixture.newConnector().connect();
  expect(transport?.factoryManagedCodex).toBe(true);
  expect(await transport?.list()).toEqual([
    expect.objectContaining({
      factoryCodexPlacement: { providerId: CUSTOM_PROVIDER.id, boundary: "checkout-write" },
    }),
  ]);
  await expect(
    transport?.attach({ sessionId: "factory-agent", afterSeq: null }),
  ).rejects.toMatchObject({ code: "unauthorized" });

  const handle = { provider: "codex", sessionId: "factory-thread", metadata: confined };
  const worker = fixture.newWorker(fixture.newConnector());
  await expect(
    worker.resumeSession(handle, {}, { agentId: "another-verified-agent" }),
  ).resolves.toBeInstanceOf(HostedAgentSession);
  current = { ...managedAccount, accountKey: "another-account" };
  await expect(worker.resumeSession(handle, {}, context)).rejects.toThrow(
    "account binding changed",
  );
  expect(reads).toBeGreaterThan(1);
  current = null;
  await expect(
    fixture.client.resumeSession(handle, {}, { agentId: "revoked-agent" }),
  ).rejects.toThrow("account is unavailable");
  expect(fixture.local).toEqual([]);
  expect(fixture.factoryInputs).toHaveLength(2);
});

test("an older host can open ordinary Codex but cannot open confined Codex", async () => {
  const fixture = await codexFixture({ resolve: async () => managedAccount });
  await expect(
    fixture.client.createSession(confined, { agentId: "factory-agent" }),
  ).rejects.toThrow("does not support confined Codex accounts");
  expect(fixture.local).toEqual([]);
  expect(fixture.factoryInputs).toEqual([]);
  await expect(
    fixture.client.createSession(config, { agentId: "ordinary-agent" }),
  ).resolves.toBeInstanceOf(HostedAgentSession);
  expect(fixture.factoryInputs[0]?.factoryManagedCodex).toBeUndefined();
});

test.each(["missing", "legacy resident"] as const)(
  "a replacement worker cannot drive a Builder with a %s isolation binding",
  async (kind) => {
    const fixture = await codexFixture({
      managed: true,
      legacyBuilder: kind === "legacy resident" ? true : undefined,
      resolve: async () => managedAccount,
    });
    const agentId = "factory-builder";
    const transport = (await fixture.connector.connect())!;
    const open = transport.open({
      sessionId: agentId,
      provider: "codex",
      config: { kind: "create", agentId, config: confined, customProvider: CUSTOM_PROVIDER },
      factoryManagedCodex: { ...managedAccount, boundary: "checkout-write" },
    });
    if (kind === "missing") {
      await expect(open).rejects.toThrow("binding is invalid");
      expect(fixture.factoryInputs).toEqual([]);
    } else {
      (await open).release();
      const connector = fixture.newConnector();
      const adoptions = new Map<string, HostedAdoption>();
      expect(
        (
          await planHostedStartup({
            routing: {
              connector,
              adoptions,
              applied: createAppliedSeqStore(fixture.paths),
              isEnabled: () => true,
              logger,
              resolveFactoryManagedCodexAccount: async () => managedAccount,
            },
            agents: {
              async get() {
                return { provider: CUSTOM_PROVIDER.id, config: confined };
              },
            },
            logger,
          })
        ).adopted,
      ).toEqual([]);
      expect(adoptions.size).toBe(0);
      const worker = fixture.newWorker(connector);
      const handle = { provider: "codex", sessionId: "factory-thread", metadata: confined };
      await expect(worker.resumeSession(handle, {}, { agentId })).rejects.toThrow(
        "account binding changed",
      );
      expect(fixture.hosted).toHaveLength(1);
      expect(fixture.hosted[0]?.calls).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^startTurn:/)]),
      );
    }
    expect(fixture.local).toEqual([]);
  },
);

test("startup attaches a confined turn only after verifying the saved provider and current account", async () => {
  const fixture = await codexFixture({ managed: true, resolve: async () => managedAccount });
  const session = await fixture.client.createSession(confined, { agentId: "factory-agent" });
  await session.startTurn("an in-flight turn");
  const connector = fixture.newConnector();
  const adoptions = new Map<string, HostedAdoption>();
  let current: FactoryManagedCodexAccount | null = null;
  let provider = "a-different-provider";
  const lookedUp: string[] = [];
  const plan = () =>
    planHostedStartup({
      routing: {
        connector,
        adoptions,
        applied: createAppliedSeqStore(fixture.paths),
        isEnabled: () => true,
        logger,
        async resolveFactoryManagedCodexAccount(providerId) {
          lookedUp.push(providerId);
          return current;
        },
      },
      agents: {
        async get() {
          return { provider, config: confined };
        },
      },
      logger,
    });
  expect((await plan()).adopted).toEqual([]);
  expect(lookedUp).toEqual([]);
  provider = CUSTOM_PROVIDER.id;
  expect((await plan()).adopted).toEqual([]);
  current = managedAccount;
  expect((await plan()).adopted).toEqual(["factory-agent"]);
  expect(lookedUp).toEqual([CUSTOM_PROVIDER.id, CUSTOM_PROVIDER.id]);
  expect(adoptions.get("factory-agent")?.factoryManagedCodex?.accountKey).toBe(
    managedAccount.accountKey,
  );
});

test.each(["exact", "other Host", "changed account", "admitted turn", "legacy attempt"] as const)(
  "hosted Delivery only resumes the untouched original (%s)",
  async (outcome) => {
    const fixture = await codexFixture({ managed: true, resolve: async () => managedAccount });
    const agentId = randomUUID();
    const workspaceId = `wks_delivery_${agentId.replaceAll("-", "")}`;
    const projectId = "delivery-project";
    const serverId = "native-host";
    const installation = `${serverId}/${projectId}`;
    const cwd = join(
      realpathSync(fixture.home),
      "factory",
      "lean",
      "delivery-runners",
      workspaceId,
    );
    mkdirSync(cwd, { recursive: true });
    const delivery = {
      provider: CUSTOM_PROVIDER.id,
      cwd,
      modeId: "auto",
      factoryCodexBoundary: "no-tool-effects" as const,
    };
    const at = new Date(0).toISOString();
    const storage = new AgentStorage(join(fixture.home, "agents"), logger);
    await storage.upsert({
      id: agentId,
      provider: delivery.provider,
      cwd,
      workspaceId,
      createdAt: at,
      updatedAt: at,
      lastStatus: "idle",
      labels: {},
      config: delivery,
    });
    await storage.recordFactoryRunnerProject(agentId, projectId);
    const workspace = { workspaceId, projectId, cwd, archivedAt: null };
    const workspaces = {
      get: async (id: string) => (id === workspaceId ? workspace : null),
      list: async () => [workspace],
    };
    const projectState = new ProjectFactoryStateStore(projectFactoryStatePath(fixture.home));
    await projectState.mutate((state) => {
      state.projects[projectId] = {
        enabled: true,
        paused: false,
        mode: "lean",
        repository: "fixture/delivery",
        roles: {},
        home: { projectId, environment: "host" },
        workers: {
          planning: false,
          plannerProfileId: null,
          workerProfileId: null,
          reviewerProfileId: null,
        },
      };
    });
    const ledgerStore = createLeanStateStore(fixture.home);
    const runId = randomUUID();
    const commit = "a".repeat(40);
    const accountDefinition = managedAccount.accountKey;
    await ledgerStore.mutate(projectId, (ledger: DeliveryLedger) => {
      const runner = {
        agentId,
        workspaceId,
        runId,
        accountDefinition,
        account: delivery.provider,
        providerType: "codex" as const,
        profileId: null,
        commit,
        kind: "beta" as const,
        laneEpoch: 1,
        approvalId: null,
        releaseEventId: null,
        expectedProduction: null,
        ...(outcome === "legacy attempt"
          ? {}
          : {
              providerCreateFence: true as const,
              providerCreateStartedAt: at,
            }),
        openAttemptedAt: at,
        readyAt: null,
        closedAt: null,
        ...(outcome === "admitted turn" ? { firstTurnStartedAt: at } : {}),
      };
      ledger.delivery.runs = {
        [runId]: {
          id: runId,
          commit,
          kind: "beta",
          state: "running",
          runnerRequired: true,
          runner,
          releaseEventId: null,
          approval: null,
        } as DeliveryRun,
      };
      ledger.delivery.lock = {
        job: {
          id: runId,
          kind: "cut-beta",
          commits: [commit],
          releaseEventId: null,
          ownerAction: null,
        },
        holder: { kind: "executor", installation },
        laneEpoch: 1,
        takenAt: at,
        expiresAt: at,
      };
      ledger.runners[agentId] = {
        agentId,
        workspaceId,
        role: "delivery",
        issue: null,
        serverId: null,
        installation,
        account: delivery.provider,
        accountDefinition,
        providerType: "codex",
        openedAt: at,
        attempt: 1,
        closedAt: null,
        closeReason: null,
      };
    });
    const first = await fixture.client.createSession(
      { ...delivery, provider: "codex" },
      { agentId },
    );
    await first.setMode("auto");
    fixture.connector.close();

    const connector = fixture.newConnector();
    const client = (await connector.connect())!;
    const applied = createAppliedSeqStore(fixture.paths);
    if (outcome === "other Host") {
      await applied.write(agentId, { hostId: "other-host", lastAppliedSeq: 0 });
    }
    const adoptions = new Map<string, HostedAdoption>();
    const routing = {
      connector,
      applied,
      adoptions,
      isEnabled: () => true,
      logger,
      resolveFactoryManagedCodexAccount: async () =>
        outcome === "changed account"
          ? { ...managedAccount, accountKey: "another-account" }
          : managedAccount,
    };
    const retention = createHostedDeliveryRetention(fixture.home, serverId, workspaces, storage, {
      environment: "host",
    });
    if (outcome === "exact") {
      expect(await storage.get(agentId)).toMatchObject({
        factoryRunnerProjectId: projectId,
        cwd,
        provider: delivery.provider,
        config: { modeId: "auto", factoryCodexBoundary: "no-tool-effects" },
      });
      expect((await projectState.read()).projects[projectId]).toMatchObject({
        enabled: true,
        home: { projectId, environment: "host" },
      });
      expect((await ledgerStore.read(projectId)).delivery.lock?.holder).toMatchObject({
        kind: "executor",
        installation,
      });
      await expect(
        retention?.(agentId, { ...managedAccount, boundary: "no-tool-effects" }),
      ).resolves.toBe("attach");
      expect(await client.list()).toMatchObject([
        {
          sessionId: agentId,
          lastSeq: 0,
          provider: "codex",
          snapshot: { persistence: null, activeTurnId: null, pendingPermissions: [] },
        },
      ]);
    }
    const startup = await planHostedStartup({
      routing,
      agents: storage,
      logger,
      retainHostedDelivery: retention,
    });
    const worker = fixture.newWorker(connector, routing);
    expect(startup.adopted).toEqual([]);
    if (outcome === "exact") {
      const held = adoptions.get(agentId)!;
      expect(held).toMatchObject({ hostId: client.host.id, deliveryOnly: true });
      adoptions.set(agentId, { ...held, hostId: "different-host" });
      await expect(
        worker.attachFactoryDeliverySession?.(delivery, { agentId }),
      ).resolves.toBeNull();
      adoptions.set(agentId, held);
      await expect(worker.createSession(delivery, { agentId })).rejects.toThrow("Delivery owns");
      // Drive the exact attach and prompt, with production workspace and runner enrollment.
      const manager = new AgentManager({
        clients: { [delivery.provider]: worker },
        providerDefinitions: {
          codex: { enabled: true, derivedFromProviderId: null },
          [delivery.provider]: { enabled: true, derivedFromProviderId: "codex" },
        },
        registry: storage,
        logger,
      });
      cleanups.push(async () => {
        fixture.hosted[0]?.complete();
        if (manager.getAgent(agentId)) await manager.closeAgent(agentId);
        await manager.flush();
      });
      await initializeRunnerProvenance(
        fixture.home,
        storage,
        manager,
        workspaces,
        logger,
        ledgerStore,
      );
      const authorizeTurn = vi.fn(async () => true);
      const startPrompt = () =>
        manager.startFactoryDeliveryPrompt(
          agentId,
          "assigned notes",
          async () => true,
          authorizeTurn,
        );
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      try {
        Object.defineProperty(process, "platform", { ...platform, value: "linux" });
        await expect(startPrompt()).rejects.toThrow(
          "The Factory Codex runner has no verified tool boundary.",
        );
        expect(authorizeTurn).not.toHaveBeenCalled();
        expect(adoptions.get(agentId)).toBe(held);

        // The controlled provider models native macOS Codex, even on a Linux test runner.
        Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
        await expect(startPrompt()).resolves.toBe(true);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
      expect(authorizeTurn).toHaveBeenCalledOnce();
      expect(fixture.hosted[0]?.calls.filter((call) => call.startsWith("startTurn:"))).toEqual([
        "startTurn:assigned notes",
      ]);
      expect(adoptions.has(agentId)).toBe(false);
    } else {
      expect(adoptions.has(agentId)).toBe(false);
      await expect(
        worker.attachFactoryDeliverySession?.(delivery, { agentId }),
      ).resolves.toBeNull();
      expect(fixture.hosted[0]?.calls).not.toContain("startTurn:assigned notes");
    }
    expect(startup.closed).toEqual([]);
    expect(fixture.factoryInputs).toHaveLength(1);
    expect(fixture.local).toEqual([]);
  },
);

test("a Codex session is hosted with its account descriptor and reports its own capabilities", async () => {
  const fixture = await codexFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toEqual([]);
  // The host built the same derived client the worker would have, from the open request alone.
  expect(fixture.factoryInputs).toEqual([
    expect.objectContaining({
      provider: "codex",
      customProvider: CUSTOM_PROVIDER,
      runtimeSettings: { env: { CODEX_HOME: "/accounts/codex-1" } },
    }),
  ]);
  // Goal support is a per-session fact the client cannot know; the snapshot carries it.
  expect(session.capabilities.supportsGoals).toBe(true);
  expect(session.goals).toBeDefined();

  // A resume reopens on the same account: the descriptor travels with the resume request too.
  const resumed = await fixture.client.resumeSession(
    {
      provider: "codex",
      sessionId: "thread-1",
      nativeHandle: "thread-1",
      metadata: { cwd: "/work" },
    },
    {},
    { agentId: "agent-2" },
  );
  expect(resumed).toBeInstanceOf(HostedAgentSession);
  expect(fixture.factoryInputs[1]).toEqual(
    expect.objectContaining({ provider: "codex", customProvider: CUSTOM_PROVIDER }),
  );
});

test("goal state and goal writes cross to the hosted provider and the mirror follows", async () => {
  const fixture = await codexFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  expect(session.goals!.state).toMatchObject({ status: "ready", goal: null });

  const set = await session.goals!.set({ objective: "ship durable sessions" } as never);
  expect(set).toMatchObject({ goal: { objective: "ship durable sessions", status: "active" } });
  expect(session.goals!.state).toEqual(set);
  await expect.poll(() => events.some((event) => event.type === "goal_changed")).toBe(true);

  expect(await session.goals!.read()).toEqual(set);
  const cleared = await session.goals!.clear();
  expect(cleared).toMatchObject({ goal: null });
  expect(session.goals!.state).toEqual(cleared);
  // The provider holds the truth.
  expect(fixture.hosted[0]!.goals!.state).toEqual(cleared);
});

test("Codex commands run out of band in the host and their events come back to the worker", async () => {
  const fixture = await codexFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const provider = fixture.hosted[0]!;

  // Recognition is local and synchronous, as the manager requires.
  expect(session.tryHandleOutOfBand!("plain prompt")).toBeNull();
  expect(session.tryHandleOutOfBand!("/unknown thing")).toBeNull();
  const setGoal = session.tryHandleOutOfBand!("/goal finish the migration");
  expect(setGoal?.intent).toBe("goal");
  expect(session.tryHandleOutOfBand!("/goal pause")?.intent).toBeUndefined();

  const emitted: AgentStreamEvent[] = [];
  await setGoal!.run({ emit: (event) => emitted.push(event) });
  expect(emitted).toEqual([
    expect.objectContaining({
      type: "timeline",
      item: { type: "assistant_message", text: "goal handled" },
    }),
  ]);
  expect(provider.commands).toEqual(["/goal finish the migration"]);
  expect(session.goals!.state).toMatchObject({ goal: { objective: "finish the migration" } });

  const compact = session.tryHandleOutOfBand!("/compact");
  expect(compact).not.toBeNull();
  await compact!.run({ emit: (event) => emitted.push(event) });
  expect(provider.commands).toEqual(["/goal finish the migration", "/compact"]);
  // The turn itself was never started for a command.
  expect(provider.calls).toEqual([]);
});

test("without goal support the hosted session exposes no goals and refuses /goal", async () => {
  const home = mkdtempSync(join(tmpdir(), "hosted-codex-plain-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = sessionHostPaths(home);
  const token = await rotateSessionHostToken(paths);
  const host = await startSessionHost({
    socketPath: paths.socketPath,
    token,
    mcpToken: "test-mcp-token",
    openSession: createProviderSessionFactory({
      logger,
      createClient: () => ({
        provider: "codex",
        capabilities: CONTROLLED_SESSION_CAPABILITIES,
        async createSession(sessionConfig) {
          return new ControlledSession(sessionConfig, [], { provider: "codex" });
        },
        async resumeSession(_handle, overrides) {
          return new ControlledSession({ provider: "codex", cwd: "/", ...overrides }, [], {
            provider: "codex",
          });
        },
        async fetchCatalog() {
          return { models: [], modes: [] };
        },
        async isAvailable() {
          return true;
        },
      }),
    }),
  });
  cleanups.push(() => host.close());
  const connector = createSessionHostConnector({ paths, logger, retryAfterMs: 0 });
  cleanups.push(() => connector.close());
  const client = createHostedAgentClient({
    inner: {
      provider: "codex",
      capabilities: CONTROLLED_SESSION_CAPABILITIES,
      async createSession(sessionConfig) {
        return new ControlledSession(sessionConfig, [], { provider: "codex" });
      },
      async resumeSession(_handle, overrides) {
        return new ControlledSession({ provider: "codex", cwd: "/", ...overrides });
      },
      async fetchCatalog() {
        return { models: [], modes: [] };
      },
      async isAvailable() {
        return true;
      },
    },
    routing: { connector, isEnabled: () => true, logger },
  });
  const session = await client.createSession(config, { agentId: "agent-1" });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(session.goals).toBeUndefined();
  expect(session.capabilities.supportsGoals).toBe(false);
  expect(session.tryHandleOutOfBand!("/goal anything")).toBeNull();
  expect(session.tryHandleOutOfBand!("/compact")).not.toBeNull();
});

test.each(["original", "conflicting"] as const)(
  "recovers the immutable close intent after process loss at publication (%s retry)",
  async (firstRetry) => {
    const directory = mkdtempSync(join(tmpdir(), "factory-close-intent-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const intent = {
      sessionId: randomUUID(),
      pauseId: randomUUID(),
      hostId: randomUUID(),
      binding: { ...managedAccount, boundary: "no-tool-effects" as const },
    };

    const crashed = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const publish = fs.link;
      fs.link = async (...args) => {
        await publish(...args);
        process.exit(73);
      };
      syncBuiltinESMExports();
      const [source, directory, intent] = process.argv.slice(1);
      const { writeFactoryCloseIntent } = await import(source);
      await writeFactoryCloseIntent(directory, JSON.parse(intent));
    `,
        new URL("./host-files.ts", import.meta.url).href,
        directory,
        JSON.stringify(intent),
      ],
      { encoding: "utf8" },
    );
    expect(crashed.status, crashed.stderr).toBe(73);
    const published = readdirSync(directory).find((name) => name.endsWith(".intent"));
    if (!published) throw new Error("The child did not publish the close intent.");
    const evidence = join(directory, published);
    expect(statSync(evidence).nlink).toBe(2);

    if (firstRetry === "conflicting") {
      await expect(
        hostFiles.writeFactoryCloseIntent(directory, { ...intent, hostId: randomUUID() }),
      ).rejects.toThrow("different session Host");
    } else {
      await hostFiles.writeFactoryCloseIntent(directory, intent);
    }
    await expect(hostFiles.readFactoryCloseIntent(directory, intent)).resolves.toBe(intent.hostId);
    await hostFiles.writeFactoryCloseIntent(directory, intent);
    expect(readdirSync(directory)).toEqual([published]);
    expect(statSync(evidence).nlink).toBe(1);

    const unrelated = join(directory, "unexpected-alias");
    linkSync(evidence, unrelated);
    await expect(hostFiles.readFactoryCloseIntent(directory, intent)).rejects.toThrow(
      "private file",
    );
    unlinkSync(unrelated);
    chmodSync(evidence, 0o644);
    await expect(hostFiles.readFactoryCloseIntent(directory, intent)).rejects.toThrow(
      "private file",
    );
    chmodSync(evidence, 0o600);
    await expect(hostFiles.readFactoryCloseIntent(directory, intent)).resolves.toBe(intent.hostId);
  },
);

test.each([
  { name: "active with stale cleanup", paused: false, cleanupPending: true, retain: false },
  { name: "paused without pending cleanup", paused: true, cleanupPending: false, retain: false },
  { name: "paused with pending cleanup", paused: true, cleanupPending: true, retain: true },
])(
  "scopes retained hosted Builder custody to $name",
  async ({ paused, cleanupPending, retain }) => {
    const fixture = await codexFixture({ managed: true, resolve: async () => managedAccount });
    const projectId = "fixture-project";
    const serverId = "fixture-host";
    const installation = `${serverId}/${projectId}`;
    const workspaceId = "fixture-builder-worktree";
    const agentId = randomUUID();
    const at = new Date().toISOString();
    const builder = { ...confined, cwd: fixture.home };
    const projects = new ProjectFactoryStateStore(projectFactoryStatePath(fixture.home));
    await projects.mutate((data) => {
      data.projects[projectId] = {
        enabled: true,
        mode: "lean",
        repository: "fixture/project",
        roles: {},
        home: { environment: "host", projectId },
        paused,
        cleanupPending,
        workers: {
          planning: false,
          plannerProfileId: null,
          workerProfileId: null,
          reviewerProfileId: null,
        },
      };
    });
    const state = createLeanStateStore(fixture.home);
    await state.mutate(projectId, (ledger) => {
      ledger.runners[agentId] = {
        agentId,
        issue: 3,
        role: "lead",
        workspaceId,
        serverId: null,
        attempt: 1,
        account: managedAccount.providerId,
        accountDefinition: managedAccount.accountKey,
        providerType: "codex",
        installation,
        openedAt: at,
        closedAt: null,
        closeReason: null,
      };
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId,
      cwd: builder.cwd,
      displayName: "Builder",
      kind: "worktree",
      createdAt: at,
      updatedAt: at,
    });
    await fixture.client.createSession(builder, { agentId });
    fixture.connector.close();
    let connector = fixture.newConnector();
    let client = (await connector.connect())!;
    const applied = createAppliedSeqStore(fixture.paths);
    await applied.write(agentId, { hostId: client.host.id, lastAppliedSeq: 0 });
    const boot = () =>
      planHostedStartup({
        routing: {
          connector,
          applied,
          adoptions: new Map(),
          isEnabled: () => true,
          logger,
          resolveFactoryManagedCodexAccount: async () => managedAccount,
        },
        agents: { get: async () => null },
        logger,
        retainFactoryOrphan: createFactoryOrphanRetention(
          fixture.home,
          { get: async (id) => (id === workspaceId ? workspace : null) },
          { environment: "host" },
        ),
      });

    const first = fixture.hosted[0]!;
    if (!paused) {
      // A failed stop leaves the sealed Builder reservation in place. Normal runner admission
      // reuses that reservation and never opens a second writer on its checkout.
      const close = vi
        .spyOn(first, "close")
        .mockRejectedValueOnce(new Error("Provider close failed."));
      expect((await boot()).closed).toEqual([]);
      expect(close).toHaveBeenCalledOnce();
      const launch = vi.fn();
      const port = createRunnerPort({
        projectId,
        installation,
        state,
        now: () => new Date(at),
        accounts: { choose: vi.fn(), park: vi.fn() },
        place: vi.fn(),
        createAgent: launch,
        subscribe: vi.fn(),
        prompt: vi.fn(),
        lastReply: vi.fn(),
        archiveAgent: vi.fn(),
        checkLeadBranch: vi.fn(),
      });
      await expect(
        port.open({
          projectId,
          role: "lead",
          issue: 3,
          brief: "Restore the Builder.",
          worktree: { serverId: null, path: builder.cwd },
        }),
      ).resolves.toMatchObject({ agentId });
      expect(launch).not.toHaveBeenCalled();
      expect(await client.list()).toMatchObject([{ sessionId: agentId }]);
      connector.close();
      connector = fixture.newConnector();
      client = (await connector.connect())!;
    }

    expect((await boot()).closed).toEqual(retain ? [] : [agentId]);
    expect(first.closed).toBe(!retain);
    expect((await client.list()).map(({ sessionId }) => sessionId)).toEqual(
      retain ? [agentId] : [],
    );
    if (retain) expect(await applied.read(agentId)).toMatchObject({ hostId: client.host.id });
    else expect(await applied.read(agentId)).toBeNull();
  },
);

const closeBoundaries = [
  "lost reply",
  "graceful shutdown",
  "original Host death",
  "provider failure before graceful shutdown",
] as const;
test.each(closeBoundaries)(
  "paused orphan recovery after %s at the close boundary",
  recoverAtCloseBoundary,
);

async function recoverAtCloseBoundary(boundary: (typeof closeBoundaries)[number]) {
  const fixture = await codexFixture({ managed: true, resolve: async () => managedAccount });
  const agentId = "saved-factory-agent";
  const projectId = "paused-project";
  const repository = "example/repo";
  const serverId = "fixture";
  const workspaceId = "sealed-workspace";
  const at = new Date().toISOString();
  const recovery = { pauseId: randomUUID(), requestId: randomUUID(), agentId };
  const row = {
    agentId,
    role: "lead" as const,
    issue: 1,
    workspaceId,
    serverId: null,
    attempt: 1,
    account: managedAccount.providerId,
    accountDefinition: managedAccount.accountKey,
    providerType: "codex",
    openedAt: at,
    closedAt: null,
    closeReason: null,
  };
  const state = createLeanStateStore(fixture.home);
  const installation = `${serverId}/${projectId}`;
  const branch = projectFactoryClaimBranch(1);
  const comment = {
    id: 11,
    nodeId: "comment-11",
    authorId: 22,
    issueUrl: `https://api.github.com/repos/${repository}/issues/1`,
  };
  await state.mutate(
    projectId,
    (
      ledger: LeanLedger & {
        runtimeClaims?: Record<string, ClaimState>;
        rehearsalLeaseComments?: Record<string, typeof comment>;
      },
    ) => {
      ledger.runners[agentId] = row;
      ledger.leases[1] = {
        issue: 1,
        branch,
        installation,
        protocol: LEAN_PROTOCOL_MAJOR,
        expiresAt: at,
        renewedAt: at,
        seenUnchangedSince: at,
        released: false,
      };
      ledger.runtimeClaims = {
        1: {
          branch,
          status: "held",
          attemptId: "claim-1",
          baseSha: "base",
          startedAt: at,
          archivesAtClaim: [],
        },
      };
      ledger.rehearsalLeaseComments = {
        [JSON.stringify([repository, installation, 1])]: comment,
      };
    },
  );
  let remoteBody = [
    "(AI Generated)",
    "",
    `<!-- factory-lease v1 installation=${installation} protocol=${LEAN_PROTOCOL_MAJOR} expires=${at} -->`,
    "Factory holds the issue lease.",
  ].join("\n");
  const update = vi
    .fn<(body: string) => Promise<never>>()
    .mockRejectedValueOnce(new Error("lease write failed"))
    .mockImplementationOnce(async (body) => {
      remoteBody = body;
      throw new Error("lease reply lost");
    });
  const github: Parameters<typeof recoverPausedLean>[0]["github"] = {
    async rest(method, endpoint, payload) {
      if (method === "POST" && endpoint === "graphql") {
        const body = (payload as { variables: { body: string } }).variables.body;
        return update(body);
      }
      if (endpoint === "user")
        return { status: 200, body: { id: comment.authorId, login: "owner" } };
      if (endpoint === `repos/${repository}`)
        return { status: 200, body: { owner: { login: "owner", type: "User" } } };
      if (endpoint.includes("/contents/")) return { status: 404, body: null };
      if (endpoint.endsWith("/issues/comments/11"))
        return {
          status: 200,
          body: {
            id: comment.id,
            node_id: comment.nodeId,
            issue_url: comment.issueUrl,
            user: { id: comment.authorId },
            body: remoteBody,
          },
        };
      throw new Error(`Unexpected GitHub call: ${method} ${endpoint}`);
    },
  };
  const unknownOrphan = boundary === "lost reply" ? "unidentified-managed-agent" : null;
  await fixture.client.createSession(confined, { agentId });
  if (unknownOrphan) await fixture.client.createSession(confined, { agentId: unknownOrphan });
  fixture.connector.close();
  const connector = fixture.newConnector();
  const client = (await connector.connect())!;
  await expect.poll(async () => (await client.list())[0]?.attached).toBe(false);
  const workspace = createPersistedWorkspaceRecord({
    projectId,
    workspaceId,
    cwd: fixture.home,
    kind: "directory",
    displayName: "fixture",
    createdAt: at,
    updatedAt: at,
  });
  const input: Parameters<typeof recoverPausedLean>[0] = {
    projectId,
    serverId,
    paseoHome: fixture.home,
    state,
    environment: "host",
    readProject: async () => ({
      enabled: true,
      paused: true,
      mode: "lean",
      repository,
      roles: {},
      home: { projectId, environment: "host" },
      workers: {
        planning: false,
        plannerProfileId: null,
        workerProfileId: null,
        reviewerProfileId: null,
      },
      cleanupPending: true,
      leanPauseId: recovery.pauseId,
    }),
    sessions: {
      connector,
      isEnabled: () => true,
      logger,
      resolveFactoryManagedCodexAccount: async () => managedAccount,
    },
    runner: {
      agentStorage: { get: async () => null },
      agentManager: {
        getAgent: () => null,
        hasInFlightRun: () => false,
        cancelAgentRun: vi.fn(),
        closeAgent: vi.fn(),
      },
    },
    workspaces: { get: async () => workspace },
    now: () => new Date(at),
    github,
    claimMode: async () => "legacy" as const,
    canReleaseLeases: async () => true,
  };
  // No stored agent exists even on the first pause. No local Factory process gets created to stop it.
  await expect(recoverPausedLean(input)).rejects.toThrow("could not stop");
  const resolve = () => recoverPausedLean({ ...input, recovery });
  await expect(resolve()).rejects.toThrow();
  async function writeTicket() {
    writeFileSync(
      join(fixture.home, pausedRunnerRequestFile(recovery.requestId)),
      JSON.stringify({
        ...recovery,
        projectId,
        serverId,
        repository,
        runner: (await state.read(projectId)).runners[agentId],
      }),
      { mode: 0o600 },
    );
  }
  await writeTicket();
  const applied = createAppliedSeqStore(fixture.paths);
  const projectState = new ProjectFactoryStateStore(projectFactoryStatePath(fixture.home));
  const project = (await input.readProject())!;
  await projectState.mutate((file) => {
    file.projects[projectId] = project;
  });
  const retainFactoryOrphan = createFactoryOrphanRetention(fixture.home, input.workspaces, {
    environment: "host",
  });
  const boot = () =>
    planHostedStartup({
      routing: { ...input.sessions!, applied, adoptions: new Map() },
      agents: input.runner.agentStorage,
      retainFactoryOrphan,
      logger,
    });
  await applied.write(agentId, { hostId: "different-host", lastAppliedSeq: 0 });
  await expect(resolve()).rejects.toThrow("original authenticated");
  expect((await state.read(projectId)).runners[agentId]).toEqual(row);
  await applied.write(agentId, { hostId: client.host.id, lastAppliedSeq: 0 });
  if (unknownOrphan) {
    await applied.write(unknownOrphan, { hostId: client.host.id, lastAppliedSeq: 0 });
  }
  expect((await boot()).closed).toEqual(unknownOrphan ? [unknownOrphan] : []);
  expect((await client.list()).map((session) => session.sessionId)).toEqual([agentId]);
  expect(await applied.read(agentId)).toMatchObject({ hostId: client.host.id });
  const binding = { ...managedAccount, boundary: "checkout-write" as const };
  const close = {
    hostId: client.host.id,
    sessionId: agentId,
    pauseId: recovery.pauseId,
    binding,
  };
  const requestClose = client.closeFactoryOrphan!;
  await expect(requestClose({ ...close, hostId: "different-host" })).rejects.toThrow(
    "different session Host",
  );
  await expect(
    requestClose({
      ...close,
      binding: { ...binding, accountKey: "different-account" },
    }),
  ).rejects.toThrow("account binding changed");
  await expect(requestClose({ ...close, sessionId: "missing-agent" })).rejects.toThrow(
    "not hosted",
  );
  const providerClose = vi
    .spyOn(fixture.hosted[0]!, "close")
    .mockRejectedValueOnce(new Error("provider refused close"));
  await expect(resolve()).rejects.toThrow("provider refused close");
  expect((await client.list()).map((session) => session.sessionId)).toEqual([agentId]);
  expect((await state.read(projectId)).runners[agentId]).toEqual(row);
  if (boundary === "provider failure before graceful shutdown") {
    expect(await hostFiles.readFactoryCloseHost(fixture.paths.directory, close)).toBeNull();
    await fixture.host.close();
  } else {
    const writeEvidence = vi
      .spyOn(hostFiles, "writeFactoryCloseReceipt")
      .mockRejectedValueOnce(new Error("close evidence write failed"));
    try {
      await expect(resolve()).rejects.toThrow("close evidence write failed");
      expect(await hostFiles.readFactoryCloseIntent(fixture.paths.directory, close)).toBe(
        client.host.id,
      );
      expect(await hostFiles.readFactoryCloseHost(fixture.paths.directory, close)).toBeNull();
      expect((await client.list()).map((session) => session.sessionId)).toEqual([agentId]);
      expect((await state.read(projectId)).runners[agentId]).toEqual(row);
      if (boundary === "lost reply") {
        vi.spyOn(client, "closeFactoryOrphan").mockImplementationOnce(async (request) => {
          await requestClose(request);
          throw new Error("close reply lost");
        });
        await expect(resolve()).rejects.toThrow("close reply lost");
        expect(await client.list()).toEqual([]);
        expect((await boot()).lost).toEqual([agentId]);
        expect(await applied.read(agentId)).toBeNull();
      }
      if (boundary === "original Host death") {
        // Discard the original Host's in-memory completion without publishing a receipt.
        writeEvidence.mockRejectedValueOnce(new Error("original Host unavailable"));
      }
      await fixture.host.close();
    } finally {
      writeEvidence.mockRestore();
    }
  }
  expect(providerClose).toHaveBeenCalledTimes(2);
  if (boundary === "original Host death") {
    const successor = await startSessionHost({
      socketPath: fixture.paths.socketPath,
      token: () => rotateSessionHostToken(fixture.paths),
      mcpToken: "successor-mcp-token",
      factoryManagedCodex: true,
      openSession: async () => {
        throw new Error("Unexpected provider open");
      },
    });
    cleanups.push(() => successor.close());
    expect((await boot()).lost).toEqual([agentId]);
    expect(await applied.read(agentId)).toBeNull();
    await expect(resolve()).rejects.toThrow("original authenticated session Host");
    expect((await state.read(projectId)).runners[agentId]).toEqual(row);
    expect((await state.read(projectId)).leases[1].released).toBe(false);
    expect(update).not.toHaveBeenCalled();
    return;
  }
  expect(await hostFiles.readFactoryCloseHost(fixture.paths.directory, close)).toBe(client.host.id);
  vi.spyOn(state, "mutate").mockRejectedValueOnce(new Error("ledger write failed"));
  await expect(resolve()).rejects.toThrow("ledger write failed");
  expect((await state.read(projectId)).runners[agentId]).toEqual(row);
  // A fresh operator ticket carries the same pause and launch with a new request ID.
  recovery.requestId = randomUUID();
  await writeTicket();
  await expect(resolve()).rejects.toThrow("lease write failed");
  expect((await state.read(projectId)).runners[agentId]).toEqual({
    ...row,
    closedAt: at,
    closeReason: expect.stringContaining(client.host.id),
  });
  recovery.requestId = randomUUID();
  await writeTicket();
  await expect(resolve()).rejects.toThrow("lease reply lost");
  await resolve();
  expect((await state.read(projectId)).leases[1].released).toBe(true);
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
  expect(providerClose).toHaveBeenCalledTimes(2);
  expect(fixture.factoryInputs).toHaveLength(unknownOrphan ? 2 : 1);
  expect(fixture.local).toHaveLength(0);
}

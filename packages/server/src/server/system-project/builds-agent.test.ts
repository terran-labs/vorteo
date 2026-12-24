import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MutableDaemonConfig, ProviderDescriptor } from "@getpaseo/protocol/messages";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import type { BoundCreateAgentCommand } from "../agent/create-agent/create.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "../workspace-registry.js";
import { BUILDS_AGENT_TITLE, startBuildsAgent } from "./builds-agent.js";
import { BUILDS_ROLE, OPTIMIZER_ROLE, SYSTEM_AGENT_LABEL, systemPaths } from "./manifest.js";
import { startOptimizerAgent } from "./optimizer-agent.js";
import { updateSystemState } from "./state.js";
import { PROJECT_FACTORY_ROLE_LABEL, roleLabelValue } from "../factory/project/roles.js";

const T0 = "2026-12-14T00:00:00.000Z";

let home: string;
let workspaces: FileBackedWorkspaceRegistry;
const logger = createTestLogger();

function writeSystemConfig(value: unknown) {
  mkdirSync(systemPaths(home).root, { recursive: true });
  writeFileSync(
    systemPaths(home).config,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

function makeGitCheckout(name = "checkout"): string {
  const dir = path.join(home, name);
  mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

function readyProviders(): ProviderDescriptor[] {
  return [
    {
      id: "codex",
      label: "Codex",
      available: true,
      enabled: true,
      status: "ready",
      modes: [],
      defaultModeId: null,
      models: [],
      defaultModel: null,
      thinkingOptions: [],
      defaultThinkingOptionId: null,
    } as unknown as ProviderDescriptor,
  ];
}

function makeHarness(options: {
  environment?: "host" | "container" | "single";
  existingAgents?: StoredAgentRecord[];
  workspaceCwd?: string;
}) {
  const providerEmitter = new EventEmitter();
  const providers = Object.assign(providerEmitter, {
    listProviders: () => readyProviders(),
  });
  const stored = new Map<string, StoredAgentRecord>(
    (options.existingAgents ?? []).map((record) => [record.id, record]),
  );
  const createCalls: Parameters<BoundCreateAgentCommand>[0][] = [];
  let nextId = 1;

  const createAgent: BoundCreateAgentCommand = vi.fn(async (input) => {
    createCalls.push(input);
    const id = `agt_builds_${nextId++}`;
    const record = {
      id,
      workspaceId: input.workspaceId ?? null,
      cwd: input.cwd ?? home,
      title: input.title,
      labels: input.labels ?? {},
      createdAt: T0,
      archivedAt: null,
      config: input.config,
    } as unknown as StoredAgentRecord;
    stored.set(id, record);
    if ("onCreated" in input && input.onCreated) {
      await input.onCreated({ agentId: id } as never);
    }
    return {
      snapshot: { id },
      liveSnapshot: { id },
      initialPromptStarted: false,
      initialPromptError: null,
    } as never;
  });

  const handle = startBuildsAgent({
    paseoHome: home,
    environment: options.environment ?? "host",
    workspaceRegistry: workspaces,
    agentStorage: {
      list: async () => [...stored.values()],
      get: async (id) => stored.get(id) ?? null,
    },
    providers,
    readUsage: async () => ({ providers: [] }),
    getSettings: () => ({ defaultProvider: "codex" }) as unknown as MutableDaemonConfig,
    onSettingsChange: () => () => {},
    createAgent,
    logger,
  });

  return { handle, createCalls, stored };
}

async function flushAsync() {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "vorteo-builds-agent-"));
  workspaces = new FileBackedWorkspaceRegistry(
    path.join(home, "projects", "workspaces.json"),
    logger,
  );
  await workspaces.writeSystemWorkspace({
    ...createPersistedWorkspaceRecord({
      workspaceId: "wks_builds",
      projectId: "prj_system",
      cwd: systemPaths(home).runner(BUILDS_ROLE),
      kind: "directory",
      displayName: BUILDS_ROLE,
      title: "Vorteo :: Builds",
      createdAt: T0,
      updatedAt: T0,
    }),
    systemMembership: { role: BUILDS_ROLE },
    protected: true,
  });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("startBuildsAgent", () => {
  test("does not create an agent when source.checkout is not configured (token-safe gating)", async () => {
    const { handle, createCalls } = makeHarness({});
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
  });

  test("creates a top-level Builds agent when source.checkout is configured, without parent or initialPrompt, and is idempotent across restarts", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });
    // Pre-seed optimizer entry in state.json to ensure Builds does not clobber it.
    writeFileSync(
      systemPaths(home).state,
      JSON.stringify({ optimizer: { agentId: "agt_opt", createdAt: T0 } }),
    );

    const first = makeHarness({});
    await flushAsync();
    first.handle.stop();

    expect(first.createCalls).toHaveLength(1);
    const call = first.createCalls[0]!;
    expect(call.kind).toBe("mcp");
    expect(call.title).toBe(BUILDS_AGENT_TITLE);
    expect(call.workspaceId).toBe("wks_builds");
    expect(call.labels).toEqual({ [SYSTEM_AGENT_LABEL]: BUILDS_ROLE });
    expect(call.labels?.["paseo.parent-agent-id"]).toBeUndefined();
    expect("callerAgentId" in call ? call.callerAgentId : undefined).toBeUndefined();
    expect(call.initialPrompt).toBeUndefined();
    expect(call.config?.systemPrompt).toContain("AGENTS.md");
    expect(call.config?.systemPrompt).toContain("docs/task-delivery.md");

    const persistedState = JSON.parse(readFileSync(systemPaths(home).state, "utf8"));
    expect(persistedState.optimizer).toEqual({ agentId: "agt_opt", createdAt: T0 });
    expect(persistedState.builds).toMatchObject({ agentId: "agt_builds_1" });

    // Restart: never creates a duplicate even if agent storage no longer has the agent.
    const second = makeHarness({ existingAgents: [] });
    await flushAsync();
    second.handle.stop();
    expect(second.createCalls).toHaveLength(0);
  });

  test("recovers an existing labelled Builds agent when state.json is missing", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });

    const { handle, createCalls } = makeHarness({
      existingAgents: [
        {
          id: "agt_existing_builds",
          workspaceId: "wks_builds",
          cwd: checkout,
          title: BUILDS_AGENT_TITLE,
          labels: { [SYSTEM_AGENT_LABEL]: BUILDS_ROLE },
          createdAt: T0,
          archivedAt: null,
        } as unknown as StoredAgentRecord,
      ],
    });
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
    const persistedState = JSON.parse(readFileSync(systemPaths(home).state, "utf8"));
    expect(persistedState.builds).toEqual({ agentId: "agt_existing_builds", createdAt: T0 });
  });

  test("does nothing on container environment", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });

    const { handle, createCalls } = makeHarness({ environment: "container" });
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
  });

  test("stops without creating an agent if state.json is damaged", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });
    writeFileSync(systemPaths(home).state, "{broken json");

    const { handle, createCalls } = makeHarness({});
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
    expect(readFileSync(systemPaths(home).state, "utf8")).toBe("{broken json");
  });

  test("records an existing Project Factory factory-builds agent in wks_builds instead of creating a duplicate", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });

    const { handle, createCalls } = makeHarness({
      existingAgents: [
        {
          id: "agt_factory_builds",
          workspaceId: "wks_builds",
          cwd: checkout,
          title: "Builds",
          labels: {
            [PROJECT_FACTORY_ROLE_LABEL]: roleLabelValue("prj_system", "factory-builds"),
          },
          createdAt: T0,
          archivedAt: null,
        } as unknown as StoredAgentRecord,
      ],
    });
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
    const persistedState = JSON.parse(readFileSync(systemPaths(home).state, "utf8"));
    expect(persistedState.builds).toEqual({ agentId: "agt_factory_builds", createdAt: T0 });
  });

  test("adopts an existing top-level Vorteo :: Builds thread in wks_builds on existing Host upgrade", async () => {
    const checkout = makeGitCheckout();
    writeSystemConfig({ source: { checkout } });

    const { handle, createCalls } = makeHarness({
      existingAgents: [
        {
          id: "agt_live_builds",
          workspaceId: "wks_builds",
          cwd: checkout,
          title: "Vorteo :: Builds",
          labels: { "paseo.parent-agent-id": "" },
          createdAt: T0,
          archivedAt: null,
        } as unknown as StoredAgentRecord,
      ],
    });
    await flushAsync();
    handle.stop();

    expect(createCalls).toHaveLength(0);
    const persistedState = JSON.parse(readFileSync(systemPaths(home).state, "utf8"));
    expect(persistedState.builds).toEqual({ agentId: "agt_live_builds", createdAt: T0 });
  });
});

describe("startOptimizerAgent", () => {
  test("records a Mechanic that Project Factory created instead of starting a second one", async () => {
    await workspaces.writeSystemWorkspace({
      ...createPersistedWorkspaceRecord({
        workspaceId: "wks_mechanic",
        projectId: "prj_system",
        cwd: systemPaths(home).runner(OPTIMIZER_ROLE),
        kind: "directory",
        displayName: OPTIMIZER_ROLE,
        title: "Vorteo :: Mechanic",
        createdAt: T0,
        updatedAt: T0,
      }),
      systemMembership: { role: OPTIMIZER_ROLE },
      protected: true,
    });
    const factoryMechanic = {
      id: "agt_factory_mechanic",
      workspaceId: "wks_mechanic",
      title: "Mechanic",
      labels: { [PROJECT_FACTORY_ROLE_LABEL]: roleLabelValue("prj_system", "factory-mechanic") },
      createdAt: T0,
      archivedAt: null,
    } as unknown as StoredAgentRecord;
    // Factory's stamp on one of its workspaces is how the daemon knows Factory is on.
    const installationId = "project-factory:prj_system";
    await workspaces.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "wks_factory_lead",
        projectId: "prj_system",
        cwd: home,
        kind: "directory",
        displayName: "lead",
        createdAt: T0,
        updatedAt: T0,
      }),
    );
    await workspaces.setProjectFactoryMember(
      "wks_factory_lead",
      { installationId, projectId: "prj_system", serverId: "srv_test", role: "factory" },
      installationId,
    );
    const createAgent = vi.fn();
    const createSchedule = vi.fn(async () => ({ id: "sch_review" }));
    const start = () =>
      startOptimizerAgent({
        paseoHome: home,
        environment: "host",
        workspaceRegistry: workspaces,
        agentStorage: {
          list: async () => [factoryMechanic],
          get: async (id) => (id === factoryMechanic.id ? factoryMechanic : null),
        },
        providers: Object.assign(new EventEmitter(), { listProviders: () => readyProviders() }),
        readUsage: async () => ({ providers: [] }),
        getSettings: () => ({ defaultProvider: "codex" }) as unknown as MutableDaemonConfig,
        onSettingsChange: () => () => {},
        createAgent: createAgent as unknown as BoundCreateAgentCommand,
        schedules: { create: createSchedule as never },
        logger,
      });

    let handle = start();
    await flushAsync();
    handle.stop();
    // No second Mechanic, no first review prompt and no daily review beside Factory's hourly one.
    expect(createAgent).not.toHaveBeenCalled();
    expect(createSchedule).not.toHaveBeenCalled();
    const persistedState = JSON.parse(readFileSync(systemPaths(home).state, "utf8"));
    expect(persistedState.optimizer).toEqual({ agentId: "agt_factory_mechanic", createdAt: T0 });

    // Factory turned off: the next start gives the recorded Mechanic its daily review.
    await workspaces.setProjectFactoryMember("wks_factory_lead", null, installationId);
    handle = start();
    await flushAsync();
    handle.stop();
    expect(createAgent).not.toHaveBeenCalled();
    expect(createSchedule).toHaveBeenCalledTimes(1);
  });
});

describe("updateSystemState concurrency and fail-closed safety", () => {
  test("serializes concurrent optimizer and builds writes without clobbering either entry", async () => {
    const statePath = systemPaths(home).state;
    await Promise.all([
      updateSystemState(statePath, logger, "the Optimizer agent", (current) => ({
        ...current,
        optimizer: { agentId: "agt_opt", createdAt: T0 },
      })),
      updateSystemState(statePath, logger, "the Builds agent", (current) => ({
        ...current,
        builds: { agentId: "agt_builds", createdAt: T0 },
      })),
    ]);

    const persisted = JSON.parse(readFileSync(statePath, "utf8"));
    expect(persisted).toEqual({
      optimizer: { agentId: "agt_opt", createdAt: T0 },
      builds: { agentId: "agt_builds", createdAt: T0 },
    });
  });

  test("returns null and does not overwrite a damaged state.json", async () => {
    const statePath = systemPaths(home).state;
    mkdirSync(systemPaths(home).root, { recursive: true });
    writeFileSync(statePath, "{corrupt");

    const updated = await updateSystemState(statePath, logger, "the Builds agent", (current) => ({
      ...current,
      builds: { agentId: "agt_builds", createdAt: T0 },
    }));
    expect(updated).toBeNull();
    expect(readFileSync(statePath, "utf8")).toBe("{corrupt");
  });
});

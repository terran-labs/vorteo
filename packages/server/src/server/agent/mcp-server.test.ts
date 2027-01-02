import { ProviderUsageService } from "../../services/quota-fetcher/service.js";
import { readPaseoWorktreeMetadata } from "../../utils/worktree-metadata.js";
import {
  createFinishSubscriptions,
  createFinishObservation,
  createJsonFinishSubscriptionStore,
  type FinishSubscriptionStore,
  type FinishSubscriptions,
  type FinishSubscription,
} from "./finish-subscriptions/index.js";

import type { AgentMessageDelivery } from "./agent-messages/index.js";

import { createTestAgentMessages } from "../test-utils/agent-messages.js";

import { type PromptDispatchDisposition } from "./agent-prompt.js";

import { parseAgentMessage, parseAgentMessages } from "./agent-messages/index.js";

import { execFileSync } from "node:child_process";

import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

import { createServer as createHttpServer, type IncomingMessage } from "node:http";

import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { realpathSync } from "node:fs";

import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";

import { join, resolve as resolvePath } from "node:path";

import { tmpdir } from "node:os";

import { z } from "zod";

import { QueueAttachmentStore } from "../message-queue/attachments.js";
import { MessageQueueService } from "../message-queue/service.js";
import { MessageQueueStore } from "../message-queue/store.js";
import { PreviewsService } from "../previews/service.js";
import { PreviewStore } from "../previews/store.js";

import { createTestLogger } from "../../test-utils/test-logger.js";

import {
  createAgentMcpServer as createAgentMcpServerWithDependencies,
  createAgentMcpServer,
  serveStatelessAgentMcpRequest,
} from "./mcp-server.js";
import { PaseoToolInputError } from "./tools/types.js";

import { AgentManager, type ManagedAgent } from "./agent-manager.js";
import { createHostResolver } from "./host-operations/index.js";
import {
  admitForwardedGovernance,
  checkPresetFence,
  governingSupervisor,
  presetFenceReason,
  type PresetFencePath,
  type PresetFenceRequest,
} from "./lead-launch/fence.js";

import { AgentStorage, type StoredAgentRecord } from "./agent-storage.js";

import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

import { OmpAgentClient } from "./providers/omp/agent.js";

import { FakeOmp } from "./providers/omp/test-utils/fake-omp.js";

import type {
  AgentClient,
  AgentMode,
  AgentPermissionRequest,
  AgentPromptInput,
  AgentProvider,
  AgentRunResult,
  AgentSession,
  AgentStreamEvent,
  ProviderSnapshotEntry,
} from "./agent-sdk-types.js";

import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";

import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";

import {
  AgentListItemPayloadSchema,
  AgentPermissionRequestPayloadSchema,
  AgentSnapshotPayloadSchema,
  MutableDaemonConfigSchema,
  type AgentProfile,
} from "@getpaseo/protocol/messages";

import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../workspace-registry.js";

import type {
  CreateScheduleInput,
  StoredSchedule,
  UpdateScheduleInput,
} from "@getpaseo/protocol/schedule/types";

import type { ScheduleService } from "../schedule/service.js";

import type { WorkspaceGitService } from "../workspace-git-service.js";

import {
  createPaseoWorktree as createPaseoWorktreeService,
  type CreatePaseoWorktreeInput,
} from "../paseo-worktree-service.js";

import {
  createPaseoWorktreeWorkflow,
  type CreatePaseoWorktreeWorkflowFn,
} from "../worktree-session.js";

import { WorkspaceGitServiceImpl } from "../workspace-git-service.js";

import { WorkspaceAutoName } from "../workspace-auto-name.js";

import { createGitMutationService } from "../session/git-mutation/git-mutation-service.js";

import type { GeneratedWorkspaceName } from "../worktree-branch-name-generator.js";

import type { ForgeService } from "../../services/forge-service.js";

import { areEquivalentPaths } from "../../utils/path.js";

import { createTerminalManager, type TerminalManager } from "../../terminal/terminal-manager.js";

import { startWorkerTerminalManager } from "../../terminal/worker-terminal-manager.js";

import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";

import type { DaemonConfigStore } from "../daemon-config-store.js";

import type { BrowserToolsBroker, BrowserToolsExecuteInput } from "../browser-tools/broker.js";

import type { BrowserToolsResponsePayload } from "../browser-tools/errors.js";

import { createWorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";

const REPO_CWD = resolvePath("/tmp/repo");

it("lists Factory only for an eligible caller and forwards the bound agent identity", async () => {
  const { agentManager, agentStorage } = createTestDeps();
  agentManager.hasFactoryOperationalRole = async (agentId) => agentId === "lead";
  const toolAccess = vi.fn(async (): Promise<"default" | "none"> => "default");
  agentManager.getToolAccess = toolAccess;
  const invokeAgent = vi.fn(async () => ({ ok: true }));
  const options = {
    agentManager,
    agentStorage,
    logger: createTestLogger(),
    providerSnapshotManager: createClaudeOnlyManager(),
  };
  const tool = "factory_lean_call";
  const factoryLean = { invokeAgent };
  const ordinary = await createNativePaseoToolCatalog(
    { ...options, callerAgentId: "ordinary" },
    factoryLean,
  );
  expect(ordinary.tools.has(tool)).toBe(false);
  expect((await createNativePaseoToolCatalog(options, factoryLean)).tools.has(tool)).toBe(false);

  const catalog = await createNativePaseoToolCatalog(
    { ...options, callerAgentId: "lead" },
    factoryLean,
  );
  const method = "factory.lean.status";
  const input = { projectId: "project" };
  await expect(catalog.executeTool(tool, { method, input })).resolves.toMatchObject({
    structuredContent: { ok: true },
  });
  expect(invokeAgent).toHaveBeenCalledExactlyOnceWith("lead", method, input);
  toolAccess.mockResolvedValue("none");
  await expect(catalog.executeTool(tool, { method, input })).rejects.toThrow("unavailable");
  expect(invokeAgent).toHaveBeenCalledTimes(1);
});

it("a busy thread's own switch waits for its turn to end; another thread's only when asked", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcp-switch-queued-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  const clients = createTestAgentClients();
  clients.codex.listFeatures = async () => [
    { type: "toggle", id: "test_feature", label: "Test feature", value: false },
  ];
  const manager = new AgentManager({ clients, registry: storage, logger });
  const queue = new MessageQueueService(
    new MessageQueueStore(home),
    new QueueAttachmentStore(home),
  );
  manager.setMessageQueueControl(queue);
  try {
    await queue.startDelivery({
      prepare: async () => false,
      load: async (item) => item.text,
      start: () => null,
      failed: (error) => {
        throw error;
      },
    });
    const start = (title: string) =>
      manager.createAgent({ provider: "codex", cwd: home, modeId: "auto", title }, undefined, {
        workspaceId: "selected",
      });
    const [self, other] = [await start("Self"), await start("Other")];
    const providerStub = createProviderSnapshotManagerStub();
    providerStub.resolveCreateConfig.mockImplementation(async (input) => ({
      modeId: input.requestedMode,
      featureValues: input.featureValues,
    }));
    const catalog = createPaseoToolCatalog({
      agentManager: manager,
      agentStorage: storage,
      logger,
      paseoHome: home,
      callerAgentId: self.id,
      providerSnapshotManager: providerStub.manager,
      resolveCallerContext: () => ({ lockedCwd: home, allowCustomCwd: true }),
    });
    const ask = async (agentId: string, whenIdle?: boolean) => {
      const { structuredContent } = await catalog.executeTool("switch_agent_profile", {
        agentId,
        provider: "codex/gpt-5.4-mini",
        reason: "Keep working on an account with room",
        ...(whenIdle === undefined ? {} : { whenIdle }),
      });
      return (structuredContent as { results: { outcome: string; refusalCode?: string }[] })
        .results[0];
    };
    const beginTurn = async (agentId: string) => {
      const turn = (async () => {
        for await (const event of manager.streamAgent(agentId, "Run sleep 30")) void event;
      })();
      await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("running"));
      return async () => {
        await manager.cancelAgentRun(agentId);
        await turn;
      };
    };
    const switches = (agentId: string) => manager.getAgent(agentId)?.profileSwitches?.length ?? 0;
    const waiting = async (agentId: string) => (await queue.read(agentId)).pendingProfileSwitch;

    const endSelf = await beginTurn(self.id);
    expect(await ask(self.id)).toMatchObject({ outcome: "queued" });
    expect(await waiting(self.id)).toMatchObject({ provider: "codex" });
    // One switch waits at a time, so an agent never replaces the owner's.
    expect(await ask(self.id)).toMatchObject({ outcome: "refused" });
    expect(switches(self.id)).toBe(0);
    await endSelf();
    await vi.waitFor(async () => expect(await waiting(self.id)).toBeUndefined());
    expect(switches(self.id)).toBe(1);

    const endOther = await beginTurn(other.id);
    expect(await ask(other.id)).toMatchObject({ outcome: "refused", refusalCode: "busy" });
    expect(await ask(other.id, true)).toMatchObject({ outcome: "queued" });
    // The target stopped qualifying while the switch waited: the thread stays, says why, and its
    // queue keeps running, since nobody may be there to resume it.
    providerStub.resolveCreateConfig.mockRejectedValueOnce(new Error("The account is signed out."));
    await endOther();
    await vi.waitFor(async () => expect(await waiting(other.id)).toBeUndefined());
    expect(manager.getAgent(other.id)?.journal?.at(-1)?.text).toContain("signed out");
    expect(switches(other.id)).toBe(0);
    expect((await queue.read(other.id)).paused).toBe(false);

    // Refused because another turn began meanwhile, it waits again, and Cancel still ends that wait.
    let attempts = 0;
    let endNext = async () => {};
    const busyAttempt = (during = async () => {}) =>
      manager.queueProfileSwitch(other.id, { provider: "codex" }, async () => {
        endNext = await beginTurn(other.id);
        await during();
        attempts += 1;
        return { outcome: "refused", refusalCode: "busy" };
      });
    const cancel = async () =>
      queue.cancelScheduledSwitch(other.id, (await waiting(other.id))?.id ?? "none");
    await busyAttempt();
    await vi.waitFor(() => expect(attempts).toBe(1));
    await cancel();
    expect(await waiting(other.id)).toBeUndefined();
    await endNext();
    expect(attempts).toBe(1);

    // Cancel while an attempt runs cannot stop that attempt, but there is no other one after it.
    await busyAttempt(() => expect(cancel()).rejects.toThrow("already started"));
    await vi.waitFor(async () => expect(await waiting(other.id)).toBeUndefined());
    await endNext();
    expect(attempts).toBe(2);
    expect(await queue.read(other.id)).toMatchObject({ paused: false });

    // Closing the thread ends the wait too, and a switch would open it again.
    await beginTurn(other.id);
    await manager.queueProfileSwitch(other.id, { provider: "codex" }, async () => {
      attempts += 1;
      return { outcome: "switched" };
    });
    await manager.closeAgent(other.id);
    await vi.waitFor(async () => expect(await waiting(other.id)).toBeUndefined());
    expect(attempts).toBe(2);
    expect((await storage.get(other.id))?.journal?.at(-1)?.text).toContain("thread closed");
    expect(await queue.read(other.id)).toMatchObject({ paused: false });

    // A shutdown during the wait keeps the saved mark, so the next start can tell the thread.
    const endLast = await beginTurn(self.id);
    expect(await ask(self.id)).toMatchObject({ outcome: "queued" });
    queue.close();
    await endLast();
    expect(await waiting(self.id)).toMatchObject({ provider: "codex" });
  } finally {
    queue.close();
    await manager.flush();
    await rm(home, { recursive: true, force: true });
  }
});

it("switch tool enforces policy, caller scope and exact batch membership", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcp-switch-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  const clients = createTestAgentClients();
  clients.codex.listFeatures = async () => [
    { type: "toggle", id: "test_feature", label: "Test feature", value: false },
  ];
  const manager = new AgentManager({
    clients,
    registry: storage,
    logger,
  });
  try {
    const caller = await manager.createAgent(
      { provider: "codex", cwd: home, modeId: "default" },
      undefined,
      {
        workspaceId: "other",
      },
    );
    const target = await manager.createAgent(
      { provider: "codex", cwd: home, modeId: "default" },
      undefined,
      {
        workspaceId: "selected",
      },
    );
    const outside = await manager.createAgent({ provider: "codex", cwd: tmpdir() }, undefined, {
      workspaceId: "selected",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "selected",
      projectId: "project",
      cwd: home,
      kind: "local_checkout",
      displayName: "Selected",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const providerStub = createProviderSnapshotManagerStub();
    providerStub.resolveCreateConfig.mockImplementation(async (input) => ({
      modeId: input.requestedMode,
      featureValues: input.featureValues,
    }));
    const options = {
      agentManager: manager,
      agentStorage: storage,
      logger,
      paseoHome: home,
      callerAgentId: caller.id,
      providerSnapshotManager: providerStub.manager,
      resolveCallerContext: () => ({ lockedCwd: home, allowCustomCwd: true }),
      workspaceRegistry: {
        async list() {
          return [workspace];
        },
        async get() {
          return workspace;
        },
        async upsert() {},
      },
    };
    expect(
      createPaseoToolCatalog({
        ...options,
        paseoToolPolicy: { disabledTools: ["switch_agent_profile"] },
      }).tools.has("switch_agent_profile"),
    ).toBe(false);
    const catalog = createPaseoToolCatalog(options);
    const result = await catalog.executeTool("switch_agent_profile", {
      workspaceId: "selected",
      sourceProvider: "codex",
      provider: "codex",
      reason: "Continue approved work",
      dryRun: true,
    });
    expect(result.structuredContent).toMatchObject({
      results: [
        {
          agentId: target.id,
          outcome: "refused",
          preview: { sourceEligible: true, targetChecked: false },
        },
        {
          agentId: outside.id,
          outcome: "refused",
          refusalCode: "out-of-scope",
          preview: { sourceEligible: false, targetChecked: false },
        },
      ],
    });
    expect(manager.getAgent(target.id)?.provider).toBe("codex");
    expect(manager.getAgent(caller.id)?.provider).toBe("codex");
    // Supervisors name targets as account/model; the unsplit value once matched no account.
    const named = await catalog.executeTool("switch_agent_profile", {
      agentId: target.id,
      provider: "codex/gpt-5.4-mini",
      reason: "Continue approved work",
      dryRun: false,
    });
    expect(named.structuredContent).toMatchObject({
      results: [
        { agentId: target.id, outcome: "switched", provider: "codex", model: "gpt-5.4-mini" },
      ],
    });
    const snapshots = options.providerSnapshotManager;
    vi.spyOn(snapshots, "resolveCreateConfig").mockImplementationOnce(async (input) => {
      const stored = (await storage.get(target.id))!;
      await storage.upsert({ ...stored, workspaceId: "other" });
      return { modeId: input.requestedMode, featureValues: input.featureValues };
    });
    const moved = await catalog.executeTool("switch_agent_profile", {
      agentId: target.id,
      provider: "codex",
      reason: "Continue approved work",
      dryRun: false,
    });
    expect(moved.structuredContent).toMatchObject({
      results: [{ agentId: target.id, outcome: "refused", refusalCode: "source-changed" }],
    });
    expect(manager.getAgent(target.id)?.provider).toBe("codex");
    for (const managed of [
      { internal: true },
      { config: { controllerExecutionId: "controller" } },
    ]) {
      const stored = (await storage.get(target.id))!;
      await storage.upsert({ ...stored, workspaceId: "selected", internal: false, ...managed });
      const refused = await catalog.executeTool("switch_agent_profile", {
        agentId: target.id,
        provider: "codex",
        reason: "Continue approved work",
        dryRun: false,
      });
      expect(refused.structuredContent).toMatchObject({
        results: [{ outcome: "refused", refusalCode: "managed" }],
      });
    }

    await expect(
      createPaseoToolCatalog({ ...options, callerAgentId: undefined }).executeTool(
        "switch_agent_profile",
        {
          agentId: target.id,
          provider: "codex",
          reason: "Continue approved work",
          dryRun: true,
        },
      ),
    ).rejects.toThrow("agent-scoped");
    for (const agent of [caller, target, outside]) await manager.closeAgent(agent.id);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "records canonical MCP follow-up identity without provider echoes (caller-scoped: %s)",
  async (scoped) => {
    const home = await mkdtemp(join(tmpdir(), "mcp-prompt-origin-"));
    const logger = createTestLogger();
    const storage = new AgentStorage(join(home, "agents"), logger);
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: home }, undefined, {
        workspaceId: "fixture-workspace",
      });
      const messagesService = createTestAgentMessages({
        agentManager: manager,
        agentStorage: storage,
        logger,
      });
      const catalog = createPaseoToolCatalog({
        agentMessages: () => messagesService,
        agentManager: manager,
        agentStorage: storage,
        logger,
        paseoHome: home,
        ...(scoped ? { callerAgentId: agent.id } : {}),
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      });
      const receiptIds: string[] = [];
      for (const prompt of ["machine instruction", "another machine instruction"]) {
        const result = await catalog.executeTool("send_agent_prompt", {
          agentId: agent.id,
          prompt,
          background: false,
          notifyOnFinish: false,
        });
        expect(result.structuredContent).toMatchObject({ success: true });
        if (scoped) {
          receiptIds.push(
            z.object({ messageId: z.uuid() }).parse(result.structuredContent).messageId,
          );
          await messagesService.waitForDispatch(agent.id, new AbortController().signal);
        }
      }
      const timeline = manager.getTimeline(agent.id);
      const messages = timeline.filter((item) => item.type === "user_message");
      let ids: Array<string | undefined>;
      if (scoped) {
        expect(messages).toEqual([]);
        const delivered = timeline.filter(
          (item) => item.type === "tool_call" && item.name === "agent_message",
        );
        expect(delivered).toMatchObject([
          {
            callId: `paseo-agent-message:${receiptIds[0]}`,
            agentMessage: {
              event: "message",
              sender: { id: agent.id },
              text: "machine instruction",
            },
          },
          {
            callId: `paseo-agent-message:${receiptIds[1]}`,
            agentMessage: {
              event: "message",
              sender: { id: agent.id },
              text: "another machine instruction",
            },
          },
        ]);
        ids = receiptIds;
      } else {
        expect(messages).toMatchObject([
          { text: "machine instruction", origin: "agent", clientMessageId: expect.any(String) },
          {
            text: "another machine instruction",
            origin: "agent",
            clientMessageId: expect.any(String),
          },
        ]);
        ids = messages.map((item) => item.clientMessageId);
      }
      expect(ids.every((id) => z.uuid().safeParse(id).success)).toBe(true);
      expect(new Set(ids).size).toBe(2);
      expect(await new TaskOwnerEvidenceStore(home).list(agent.id)).toEqual([]);
      expect(catalog.tools.has("read_task_owner_evidence")).toBe(scoped);
      expect(manager.listAgents()).toHaveLength(1);
    } finally {
      manager.prepareForShutdown();
      await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
      await manager.flushForShutdown();
      await storage.flush();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("retrieves owner evidence through a task-bound tool without exposing another task", async () => {
  const logger = createTestLogger();
  const root = await mkdtemp(join(tmpdir(), "task-evidence-tool-"));
  try {
    const store = new TaskOwnerEvidenceStore(root);
    const source = {
      principalId: "owner",
      clientId: "device",
      taskId: "task-a",
    };
    await store.record({
      ...source,
      messageId: "grant",
      text: "Merge PR 42 after review",
    });
    await store.record({
      ...source,
      messageId: "revoke",
      text: "Do not merge PR 42",
    });
    await store.record({
      ...source,
      taskId: "task-b",
      messageId: "other",
      text: "Private other task",
    });
    const { agentManager, agentStorage } = createTestDeps();
    const options = {
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
      paseoHome: root,
    };
    const catalog = createPaseoToolCatalog({
      ...options,
      callerAgentId: "task-a",
    });
    const first = await catalog.executeTool("read_task_owner_evidence", {
      limit: 1,
      taskId: "task-b",
    });
    expect(first.structuredContent).toMatchObject({
      taskId: "task-a",
      receipts: [{ sequence: 1, text: "Merge PR 42 after review" }],
      latestSequence: 2,
      nextAfterSequence: 1,
    });
    const restored = createPaseoToolCatalog({
      ...options,
      callerAgentId: "task-a",
    });
    const second = await restored.executeTool("read_task_owner_evidence", {
      afterSequence: 1,
    });
    expect(second.structuredContent).toMatchObject({
      receipts: [{ sequence: 2, text: "Do not merge PR 42" }],
      nextAfterSequence: null,
    });
    expect(createPaseoToolCatalog(options).tools.has("read_task_owner_evidence")).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const TARGET_CWD = resolvePath("/tmp/target");

const BROWSER_WORKSPACE_ID = "wks_browser_tools";

interface LooseSafeParseResult {
  success: boolean;
  data: unknown;
  error: {
    issues: Array<{
      path: Array<string | number>;
      message: string;
      code: string;
    }>;
  };
}

interface LooseInputSchema {
  safeParseAsync(input: unknown): Promise<LooseSafeParseResult>;
}

interface LooseStructuredContent {
  [key: string]: unknown;
}

interface LooseContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface RegisteredMcpTool {
  inputSchema: LooseInputSchema;
  callback?: (
    input: unknown,
    extra?: unknown,
  ) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
  handler?: (input: unknown) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
}

interface RegisteredMcpToolWithHandler extends RegisteredMcpTool {
  handler: (input: unknown) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
}

const subscriptionServices: FinishSubscriptions[] = [];

afterEach(async () => {
  for (const service of subscriptionServices.splice(0)) await service.close();
});

const serverSubscriptionRecords = new WeakMap<object, Map<string, FinishSubscription>>();

const serverSubscriptions = new WeakMap<object, FinishSubscriptions>();

const serverDeliveries = new WeakMap<object, AgentMessageDelivery>();

const toolDeliveries = new WeakMap<object, AgentMessageDelivery>();

function lookupTool(
  server: Awaited<ReturnType<typeof createAgentMcpServer>>,
  name: string,
): RegisteredMcpTool | undefined {
  const tools: Record<string, RegisteredMcpTool> = Reflect.get(server, "_registeredTools");
  return tools[name];
}

function registeredTool(
  server: Awaited<ReturnType<typeof createAgentMcpServer>>,
  name: string,
): RegisteredMcpToolWithHandler {
  const tool = lookupTool(server, name);
  if (!tool) {
    throw new Error(`MCP tool not registered: ${name}`);
  }
  const handler = tool.handler ?? tool.callback;
  if (!handler) {
    throw new Error(`MCP tool has no callable handler: ${name}`);
  }
  const registered = { ...tool, handler };
  const delivery = serverDeliveries.get(server);
  if (delivery) toolDeliveries.set(registered, delivery);
  return registered;
}

async function invokeToolWithParsedInput(
  tool: RegisteredMcpToolWithHandler,
  input: Record<string, unknown>,
) {
  const parsed = await tool.inputSchema.safeParseAsync(input);
  expect(parsed.success).toBe(true);
  const response = await tool.handler(parsed.data);
  if (response.structuredContent.deliveryStatus === "queued") {
    await toolDeliveries
      .get(tool)!
      .waitForDispatch(input.agentId as string, new AbortController().signal);
  }
  return response;
}

async function sendMcpAndAwaitDispatch(
  client: Client,
  server: object,
  input: Record<string, unknown>,
) {
  const response = await client.callTool({ name: "send_agent_prompt", arguments: input });
  await serverDeliveries
    .get(server)!
    .waitForDispatch(input.agentId as string, new AbortController().signal);
  return response;
}

function agentsOf(response: {
  structuredContent: LooseStructuredContent;
}): Array<Record<string, unknown>> {
  return z.array(z.record(z.string(), z.unknown())).parse(response.structuredContent.agents);
}

function expectSingleTextContent(response: { content?: LooseContentBlock[] }): string {
  const content = response.content ?? [];
  expect(content).toHaveLength(1);
  const block = content[0];
  expect(block?.type).toBe("text");
  return z.string().min(1).parse(block?.text);
}

async function waitForWorkspaceTitle(
  workspaceRecords: Map<string, PersistedWorkspaceRecord>,
  workspaceId: string,
  title: string,
): Promise<void> {
  await vi.waitFor(() => expect(workspaceRecords.get(workspaceId)?.title).toBe(title), {
    timeout: 5_000,
  });
}

async function removeTempDir(path: string): Promise<void> {
  await rm(path, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}

async function removeAgentStateDir(
  agentManager: AgentManager,
  storage: AgentStorage,
  path: string,
): Promise<void> {
  await agentManager.flush();
  await storage.flush();
  await removeTempDir(path);
}

type AgentManagerSpies = ReturnType<typeof buildAgentManagerSpies>;

type AgentStorageSpies = ReturnType<typeof buildAgentStorageSpies>;

interface TestDeps {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  spies: {
    agentManager: AgentManagerSpies;
    agentStorage: AgentStorageSpies;
  };
}

function buildAgentManagerSpies() {
  return {
    createAgent: vi.fn(),
    waitForAgentEvent: vi.fn().mockResolvedValue({
      status: "idle",
      permission: null,
      lastMessage: null,
    }),
    setAgentMode: vi.fn().mockResolvedValue(undefined),
    setAgentModel: vi.fn().mockResolvedValue(undefined),
    setAgentThinkingOption: vi.fn().mockResolvedValue(undefined),
    setAgentFeature: vi.fn().mockResolvedValue(undefined),
    setLabels: vi.fn().mockResolvedValue(undefined),
    setTitle: vi.fn().mockResolvedValue(undefined),
    updateAgentMetadata: vi.fn().mockResolvedValue(undefined),
    archiveAgent: vi.fn().mockResolvedValue({ archivedAt: new Date().toISOString() }),
    notifyAgentState: vi.fn(),
    getAgent: vi.fn(),
    needsTimelineHydration: vi.fn().mockReturnValue(false),
    listAgents: vi.fn().mockReturnValue([]),
    getTimeline: vi.fn().mockReturnValue([]),
    restoreAgentFromRecord: vi.fn(),
    resumeAgentFromPersistence: vi.fn(),
    hydrateTimelineFromProvider: vi.fn().mockResolvedValue(undefined),
    appendTimelineItem: vi.fn().mockResolvedValue(undefined),
    emitLiveTimelineItem: vi.fn().mockResolvedValue(undefined),
    usageLimitsByProvider: vi.fn().mockResolvedValue(new Map()),
    getToolAccess: vi.fn().mockResolvedValue("default"),
    getPluginTools: () => [],
    reloadStalePluginSession: async () => {},
    hasInFlightRun: vi.fn().mockReturnValue(false),
    isAccountSignedOut: vi.fn().mockReturnValue(false),
    isAgentAccountSignedOut: vi.fn().mockReturnValue(false),
    steerOrReplaceActiveTurn: async () => ({ status: "inactive" as const }),
    tryRunOutOfBand: vi.fn().mockReturnValue(false),
    subscribe: vi.fn().mockReturnValue(() => {}),
    streamAgent: vi.fn(() => (async function* noop() {})()),
    waitForAgentRunStart: vi.fn().mockResolvedValue(undefined),
    respondToPermission: vi.fn(),
    cancelAgentRun: vi.fn(),
    getPendingPermissions: vi.fn(),
    getRegisteredProviderIds: vi.fn().mockReturnValue(["claude"]),
    listDraftFeatures: vi.fn(),
    guardQuestionArchive: vi.fn(async (_agentIds: readonly string[], run: () => Promise<unknown>) =>
      run(),
    ),
  };
}

function buildAgentStorageSpies() {
  return {
    get: vi.fn().mockResolvedValue(null),
    setTitle: vi.fn().mockResolvedValue(undefined),
    upsert: vi.fn().mockResolvedValue(undefined),
    applySnapshot: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    listByWorkspace: vi.fn().mockResolvedValue([]),
    remove: vi.fn(),
  };
}

function createTestDeps(): TestDeps {
  const agentManagerSpies = buildAgentManagerSpies();
  const agentStorageSpies = buildAgentStorageSpies();

  return {
    agentManager: agentManagerSpies as unknown as AgentManager,
    agentStorage: agentStorageSpies as unknown as AgentStorage,
    spies: {
      agentManager: agentManagerSpies,
      agentStorage: agentStorageSpies,
    },
  };
}

function createTerminalManagerStub(overrides: Partial<TerminalManager> = {}): TerminalManager {
  return {
    getTerminals: vi.fn().mockResolvedValue([]),
    createTerminal: vi.fn(),
    registerCwdEnv: vi.fn(),
    getTerminal: vi.fn(),
    getTerminalState: vi.fn().mockResolvedValue(null),
    killTerminal: vi.fn(),
    killTerminalAndWait: vi.fn().mockResolvedValue(undefined),
    captureTerminal: vi.fn().mockResolvedValue({ lines: [], totalLines: 0 }),
    listDirectories: vi.fn().mockReturnValue([]),
    killAll: vi.fn(),
    subscribeTerminalsChanged: vi.fn().mockReturnValue(() => {}),
    subscribeTerminalWorkspaceContributionChanged: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  } as unknown as TerminalManager;
}

type ProviderSnapshotManagerStub = ReturnType<typeof createProviderSnapshotManagerStub>;

interface ConfigureProviderEntry {
  provider: AgentProvider;
  label?: string;
  description?: string;
  enabled?: boolean;
  defaultModeId?: string;
  modes?: AgentMode[];
}

// Builds a ProviderSnapshotEntry for tests that need to configure listProviders /
// getProvider directly. Mirrors the shape MCP server reads from the manager:
// status: "ready" for enabled+available, "unavailable" for disabled.
function buildSnapshotEntry(entry: ConfigureProviderEntry): ProviderSnapshotEntry {
  const enabled = entry.enabled ?? true;
  if (!enabled) {
    return {
      provider: entry.provider,
      status: "unavailable",
      enabled: false,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.defaultModeId !== undefined ? { defaultModeId: entry.defaultModeId } : {}),
      modes: [],
    };
  }
  return {
    provider: entry.provider,
    status: "ready",
    enabled: true,
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.defaultModeId !== undefined ? { defaultModeId: entry.defaultModeId } : {}),
    modes: entry.modes ?? [],
  };
}

// Shared helper used by ~60 create_agent / update_agent / list_agents tests that
// only need a "normal" provider catalog (claude, codex, opencode). OpenCode
// create-config behavior delegates to the production provider client.
//
// NOTE: This is NOT a registry. It directly configures the public stub surface.
// Per-test customization is done by overriding individual stub methods after
// calling this helper.
interface ConfigureOpenCodeProviderStubOptions {
  customOpenCodeProvider?: AgentProvider;
}

function configureOpenCodeProviderStub(
  stub: ProviderSnapshotManagerStub,
  options: ConfigureOpenCodeProviderStubOptions = {},
): void {
  const claudeModes: AgentMode[] = [
    { id: "default", label: "Default", description: "Ask first" },
    {
      id: "bypassPermissions",
      label: "Bypass",
      description: "No prompts",
      isUnattended: true,
    },
  ];
  const codexModes: AgentMode[] = [
    { id: "default", label: "Default", description: "Default" },
    { id: "auto", label: "Auto", description: "Auto" },
    {
      id: "full-access",
      label: "Full Access",
      description: "No prompts",
      isUnattended: true,
    },
  ];
  const opencodeModes: AgentMode[] = [
    { id: "build", label: "Build", description: "Can edit" },
    { id: "plan", label: "Plan", description: "Read-only" },
    {
      id: "paseo-custom",
      label: "Paseo Custom",
      description: "Custom OpenCode agent",
    },
  ];
  const entries: ProviderSnapshotEntry[] = [
    buildSnapshotEntry({
      provider: "claude",
      label: "Claude",
      description: "Anthropic Claude",
      defaultModeId: "default",
      modes: claudeModes,
    }),
    buildSnapshotEntry({
      provider: "codex",
      label: "Codex",
      description: "OpenAI Codex",
      defaultModeId: "default",
      modes: codexModes,
    }),
    buildSnapshotEntry({
      provider: "opencode",
      label: "OpenCode",
      description: "OpenCode agent",
      defaultModeId: "build",
      modes: opencodeModes,
    }),
  ];
  const customOpenCodeModes: AgentMode[] = [
    ...opencodeModes,
    { id: "paseo-custom", label: "Paseo Custom" },
  ];
  if (options.customOpenCodeProvider) {
    entries.push(
      buildSnapshotEntry({
        provider: options.customOpenCodeProvider,
        label: "OpenCode Custom",
        description: "Custom OpenCode agent",
        defaultModeId: "build",
        modes: customOpenCodeModes,
      }),
    );
  }
  const modesByProvider: Record<string, AgentMode[]> = {
    claude: claudeModes,
    codex: codexModes,
    opencode: opencodeModes,
  };
  if (options.customOpenCodeProvider) {
    modesByProvider[options.customOpenCodeProvider] = customOpenCodeModes;
  }

  stub.listRegisteredProviderIds.mockReturnValue(entries.map((entry) => entry.provider));
  stub.hasProvider.mockImplementation((provider) =>
    Object.prototype.hasOwnProperty.call(modesByProvider, provider),
  );
  stub.getProviderLabel.mockImplementation((provider) => {
    const entry = entries.find((e) => e.provider === provider);
    return entry?.label ?? provider;
  });
  stub.listProviders.mockImplementation(async (input) => {
    const opts = (input ?? {}) as { providers?: AgentProvider[] };
    if (!opts.providers) return entries;
    const filter = new Set(opts.providers);
    return entries.filter((e) => filter.has(e.provider));
  });
  stub.getProvider.mockImplementation(async (input) => {
    const opts = input as { provider: AgentProvider };
    const entry = entries.find((e) => e.provider === opts.provider);
    if (!entry) throw new Error(`Provider ${opts.provider} is not configured`);
    return entry;
  });
  stub.listModels.mockResolvedValue([]);
  stub.listModes.mockImplementation(async (input) => {
    const opts = input as { provider: AgentProvider };
    return modesByProvider[opts.provider] ?? [];
  });
  stub.resolveCreateConfig.mockImplementation(async (input) => {
    const opts = input as {
      provider: AgentProvider;
      requestedMode: string | undefined;
      featureValues: Record<string, unknown> | undefined;
    };
    return { modeId: opts.requestedMode, featureValues: opts.featureValues };
  });
}

// Quick helper: returns a manager configured with the standard OpenCode catalog.
function createOpenCodeManager(options?: ConfigureOpenCodeProviderStubOptions): {
  manager: ProviderSnapshotManagerStub["manager"];
  stub: ProviderSnapshotManagerStub;
} {
  const stub = createProviderSnapshotManagerStub();
  configureOpenCodeProviderStub(stub, options);
  return { manager: stub.manager, stub };
}

// Quick helper: returns a bare stub manager seam. Use when the test does not
// care about provider behavior at all (terminal tests, schema-only tests,
// stored-agent listing tests where the stored agent's provider just needs to
// be in listRegisteredProviderIds).
function createClaudeOnlyManager(): ProviderSnapshotManagerStub["manager"] {
  const stub = createProviderSnapshotManagerStub();
  stub.listRegisteredProviderIds.mockReturnValue(["claude"]);
  stub.hasProvider.mockImplementation((provider) => provider === "claude");
  return stub.manager;
}

function createStoredRecord(overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  const now = "2026-04-11T00:00:00.000Z";
  return {
    id: "stored-agent",
    provider: "claude",
    cwd: "/tmp/stored-project",
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    lastUserMessageAt: null,
    title: "Stored agent",
    labels: {},
    lastStatus: "closed",
    lastModeId: "default",
    config: {
      modeId: "default",
      model: "claude-sonnet-4-20250514",
    },
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-sonnet-4-20250514",
    },
    features: [],
    persistence: {
      provider: "claude",
      sessionId: "session-123",
    },
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    internal: false,
    archivedAt: "2026-04-12T00:00:00.000Z",
    ...overrides,
  };
}

function createManagedAgent(overrides: Partial<ManagedAgent> = {}): ManagedAgent {
  const now = new Date();
  return {
    id: "live-agent",
    provider: "claude",
    cwd: "/tmp/live-project",
    config: {},
    runtimeInfo: undefined,
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lifecycle: "idle",
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    features: [],
    pendingPermissions: new Map(),
    persistence: null,
    labels: {},
    attention: { requiresAttention: false },
    ...overrides,
  } as ManagedAgent;
}

function createGitHubServiceStub(): ForgeService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ number }) => `pr-${number}`,
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
    }),
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

class FakeBrowserToolsBroker {
  public readonly calls: BrowserToolsExecuteInput[] = [];

  public constructor(private readonly response: BrowserToolsResponsePayload) {}

  public async execute(input: BrowserToolsExecuteInput): Promise<BrowserToolsResponsePayload> {
    this.calls.push(input);
    return this.response;
  }
}

class BoundaryAgentManagerFake {
  public async getToolAccess(): Promise<"default"> {
    return "default";
  }

  public getPluginTools(): [] {
    return [];
  }

  private readonly agent = createManagedAgent({
    id: "agent-1",
    cwd: REPO_CWD,
    workspaceId: BROWSER_WORKSPACE_ID,
  });

  public getAgent(agentId: string): ManagedAgent | null {
    return agentId === this.agent.id ? this.agent : null;
  }

  public listAgents(): ManagedAgent[] {
    return [];
  }
}

class BoundaryAgentStorageFake {
  public async list(): Promise<StoredAgentRecord[]> {
    return [];
  }
}

class BoundaryProviderSnapshotManagerFake {
  public listRegisteredProviderIds(): AgentProvider[] {
    return [];
  }

  public hasProvider(): boolean {
    return false;
  }

  public getProviderLabel(provider: AgentProvider): string {
    return provider;
  }

  public async listProviders(): Promise<ProviderSnapshotEntry[]> {
    return [];
  }

  public async getProvider(): Promise<ProviderSnapshotEntry> {
    throw new Error("Provider catalog is not used by this boundary test");
  }

  public async listModels(): Promise<[]> {
    return [];
  }

  public async listModes(): Promise<[]> {
    return [];
  }
}

async function connectInMemoryMcpClient(server: Awaited<ReturnType<typeof createAgentMcpServer>>) {
  const client = new Client({ name: "paseo-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function createStoredSchedule(input: CreateScheduleInput): StoredSchedule {
  const now = "2026-04-11T00:00:00.000Z";
  return {
    id: "schedule-1",
    name: input.name ?? null,
    prompt: input.prompt,
    cadence: input.cadence,
    target: input.target,
    status: "active",
    createdAt: now,
    updatedAt: now,
    nextRunAt: now,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: input.expiresAt ?? null,
    maxRuns: input.maxRuns ?? null,
    runs: [],
  };
}

function createArchiveWorkspaceRecordMutator(
  activeWorkspaces: Array<{
    workspaceId: string;
    cwd: string;
    kind: "worktree" | "local_checkout" | "directory";
  }>,
  archivedWorkspaceIds: string[],
) {
  return async (workspaceId: string) => {
    archivedWorkspaceIds.push(workspaceId);
    const index = activeWorkspaces.findIndex((workspace) => workspace.workspaceId === workspaceId);
    if (index !== -1) {
      activeWorkspaces.splice(index, 1);
    }
  };
}

function createPaseoWorktreeForMcpTest(options: {
  paseoHome: string;
  broadcasts: string[];
  createdWorkspaceIds?: string[];
  workspaceRecords?: Map<string, PersistedWorkspaceRecord>;
  generateWorkspaceName?: () => Promise<GeneratedWorkspaceName | null>;
  scheduledWorkspaceSetupIds?: string[];
}): CreatePaseoWorktreeWorkflowFn {
  const projects = new Map<string, PersistedProjectRecord>();
  const workspaces = options.workspaceRecords ?? new Map<string, PersistedWorkspaceRecord>();
  const github = createGitHubServiceStub();
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger: createTestLogger(),
    paseoHome: options.paseoHome,
    deps: { forgeOverrides: { github } },
  });
  const projectRegistry: ProjectRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => Array.from(projects.values()),
    get: async (projectId) => projects.get(projectId) ?? null,
    getOrCreateActiveByRoot: async (allocation) => {
      const existing = Array.from(projects.values()).find(
        (project) =>
          areEquivalentPaths(project.rootPath, allocation.rootPath) && !project.archivedAt,
      );
      if (existing) return existing;
      const project = createPersistedProjectRecord({
        projectId: `prj_test_${projects.size + 1}`,
        rootPath: allocation.rootPath,
        kind: allocation.kind,
        displayName: allocation.displayName,
        createdAt: allocation.timestamp,
        updatedAt: allocation.timestamp,
      });
      projects.set(project.projectId, project);
      return project;
    },
    upsert: async (record) => {
      projects.set(record.projectId, record);
    },
    archive: async (projectId, archivedAt) => {
      const project = projects.get(projectId);
      if (project) projects.set(projectId, { ...project, archivedAt });
    },
    remove: async (projectId) => {
      projects.delete(projectId);
    },
  };
  const workspaceRegistry: WorkspaceRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
    list: async () => Array.from(workspaces.values()),
    update: async (workspaceId, updater) => {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return null;
      const updated = updater(workspace);
      workspaces.set(workspaceId, updated);
      return updated;
    },
    upsert: async (record: PersistedWorkspaceRecord) => {
      workspaces.set(record.workspaceId, record);
    },
    archive: async (workspaceId, archivedAt) => {
      const workspace = workspaces.get(workspaceId);
      if (workspace) workspaces.set(workspaceId, { ...workspace, archivedAt });
    },
    remove: async (workspaceId) => {
      workspaces.delete(workspaceId);
    },
  };
  const workspaceProvisioning = createWorkspaceProvisioningService({
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async () => true,
    logger: createTestLogger(),
  });
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: buildAgentManagerSpies() as unknown as AgentManager,
    workspaceRegistry,
    workspaceGitService,
    providerSnapshotManager: createOpenCodeManager().manager,
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      github,
      logger: createTestLogger(),
    }),
    emitWorkspaceUpdateForCwd: async (cwd) => {
      const workspace = Array.from(workspaces.values()).find((record) => record.cwd === cwd);
      options.broadcasts.push(z.string().parse(workspace?.workspaceId));
    },
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      options.broadcasts.push(workspaceId);
    },
    logger: createTestLogger(),
    generateWorkspaceName: options.generateWorkspaceName ?? (async () => null),
  });

  return async (input, serviceOptions) => {
    const result = await createPaseoWorktreeWorkflow(
      {
        paseoHome: options.paseoHome,
        createPaseoWorktree: (workflowInput, workflowOptions) =>
          createPaseoWorktreeService(workflowInput, {
            github,
            ...(workflowOptions?.resolveDefaultBranch
              ? { resolveDefaultBranch: workflowOptions.resolveDefaultBranch }
              : {}),
            workspaceGitService,
            workspaceProvisioning,
          }),
        warmWorkspaceGitData: async () => {},
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          options.broadcasts.push(workspaceId);
        },
        startWorkspaceSetup: (workspaceId) => {
          options.scheduledWorkspaceSetupIds?.push(workspaceId);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        emit: () => {},
        sessionLogger: createTestLogger(),
        terminalManager: null,
        serviceProxy: null,
        scriptRuntimeStore: null,
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
      },
      input,
      serviceOptions,
    );
    options.broadcasts.push(result.workspace.workspaceId);
    options.createdWorkspaceIds?.push(result.workspace.workspaceId);
    return result;
  };
}

// Typed in-memory workspace port for catalogue tests without workspace setup.
async function createAgentMcpServer(
  options: Parameters<typeof createAgentMcpServerWithDependencies>[0],
  subscriptionStore?: FinishSubscriptionStore,
) {
  const messages = createTestAgentMessages(options);
  const records = new Map<string, FinishSubscription>();
  const subscriptions = createFinishSubscriptions({
    store: subscriptionStore ?? {
      list: async () => [...records.values()],
      put: async (record) => {
        records.set(record.id, record);
      },
      remove: async (id) => {
        records.delete(id);
      },
    },
    messages: () => messages,
    callerIsActive: async (id) => !(await options.agentStorage.get(id))?.archivedAt,
    serverId: options.serverId ?? "self",
    logger: options.logger,
    ...createFinishObservation({
      ...options,
      waitForResume: async () => {},
      messages: () => messages,
      serverId: options.serverId ?? "self",
      hosts: () => {
        if (!options.hosts) throw new Error("No hosts");
        return options.hosts();
      },
    }),
  });
  subscriptionServices.push(subscriptions);
  const server = await createAgentMcpServerWithDependencies({
    agentMessages: () => messages,
    finishSubscriptions: () => subscriptions,
    workspaceRegistry: {
      get: async (workspaceId) => ({
        workspaceId,
        projectId: "prj_test",
        cwd: process.cwd(),
        kind: "directory",
        displayName: workspaceId,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
      }),
      list: async () => [],
      upsert: async () => {},
    },
    ...options,
  });
  serverSubscriptionRecords.set(server, records);
  serverSubscriptions.set(server, subscriptions);
  serverDeliveries.set(server, messages);
  return server;
}

describe("bundled Paseo skill", () => {
  it("documents only advertised create_workspace input names", async () => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const skill = await readFile(
        new URL("../../../../../skills/paseo/SKILL.md", import.meta.url),
        "utf8",
      );
      const paragraph = skill.split("\n").find((line) => line.startsWith("**`create_workspace`**"));
      expect(paragraph).toBeTypeOf("string");
      // The final sentence describes output, rather than tool inputs.
      const inputGuidance = paragraph!.split("Returns ")[0]!;
      const documentedInputs = [...inputGuidance.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)].map(
        (match) => match[1]!,
      );
      expect(documentedInputs.length).toBeGreaterThan(0);
      const { tools } = await client.listTools();
      const tool = tools.find((entry) => entry.name === "create_workspace")!;
      const properties = tool.inputSchema.properties!;
      const advertisedNamesAndValues = new Set([
        ...Object.keys(properties),
        ...Object.values(properties).flatMap((property) =>
          typeof property === "object" && property !== null && Array.isArray(property.enum)
            ? property.enum
            : [],
        ),
      ]);
      expect(documentedInputs.filter((name) => !advertisedNamesAndValues.has(name))).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Paseo tool timeline presentation", () => {
  it("catalogs a timeline label for every advertised tool", async () => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: new FakeBrowserToolsBroker({
        requestId: "req-catalog",
        ok: true,
        result: { command: "list_tabs", tabs: [] },
      }) as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const { tools } = await client.listTools();
      const cataloged = new Set<string>(PASEO_TOOL_NAMES);
      // speak renders as a voice message, not a tool call row.
      const uncataloged = tools
        .map((tool) => tool.name)
        .filter((name) => name !== "speak" && !cataloged.has(name));
      expect(tools.length).toBeGreaterThan(40);
      expect(uncataloged).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("browser MCP tools", () => {
  const logger = createTestLogger();

  it("omits output schemas from tools/list and keeps tool call content model-visible", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const serverOptions = {
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger,
    };
    const server = await createAgentMcpServer(serverOptions);
    const client = await connectInMemoryMcpClient(server);

    try {
      const browserResult = await client.callTool({
        name: "browser_list_tabs",
        arguments: {},
      });
      const listAgentsResult = await client.callTool({
        name: "list_agents",
        arguments: {},
      });

      expect(broker.calls).toEqual([
        {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          command: { command: "list_tabs", args: {} },
        },
      ]);
      expect(browserResult.isError).not.toBe(true);
      expect(browserResult.structuredContent).toEqual({
        ok: true,
        result: { command: "list_tabs", tabs: [] },
        context: {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
        },
      });
      expect(listAgentsResult.isError).not.toBe(true);
      expect(listAgentsResult.structuredContent).toEqual({
        agents: [],
      });
      expectSingleTextContent(browserResult);
      expect(expectSingleTextContent(listAgentsResult)).toContain('"agents": []');

      const listedTools = await client.listTools();
      expect(listedTools.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["browser_list_tabs", "list_agents"]),
      );
      for (const tool of listedTools.tools) {
        expect(tool, `${tool.name} outputSchema`).not.toHaveProperty("outputSchema");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns screenshot pixels as image content and keeps structured content metadata-only", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-screenshot",
      ok: true,
      result: {
        command: "screenshot",
        browserId: "11111111-1111-4111-8111-111111111111",
        mimeType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        width: 800,
        height: 600,
      },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger,
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const response = await client.callTool({
        name: "browser_screenshot",
        arguments: { browserId: "11111111-1111-4111-8111-111111111111" },
      });

      expect(broker.calls).toEqual([
        {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          command: {
            command: "screenshot",
            args: {
              browserId: "11111111-1111-4111-8111-111111111111",
              fullPage: false,
            },
          },
        },
      ]);
      expect(response.content).toEqual([
        { type: "text", text: "Captured browser screenshot (800x600)." },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
      expect(response.structuredContent).toEqual({
        ok: true,
        result: {
          command: "screenshot",
          browserId: "11111111-1111-4111-8111-111111111111",
          mimeType: "image/png",
          width: 800,
          height: 600,
        },
        context: {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          browserId: "11111111-1111-4111-8111-111111111111",
        },
      });
      expect(JSON.stringify(response.structuredContent)).not.toContain("iVBORw0KGgo=");
      expect(JSON.stringify(response.structuredContent)).not.toContain("dataBase64");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not register browser tools when browser tools are disabled", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: false,
      callerAgentId: "agent-1",
      logger,
    });

    const client = await connectInMemoryMcpClient(server);
    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name);

      expect(toolNames).not.toContain("browser_list_tabs");
      expect(toolNames).not.toContain("browser_snapshot");
      expect(toolNames).toEqual(expect.arrayContaining(["create_agent", "list_agents"]));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("applies provider policy after the browser-tools host gate", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-policy",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      paseoToolPolicy: { disabledTools: ["browser_list_tabs"] },
      logger,
    });

    expect(lookupTool(server, "browser_list_tabs")).toBeUndefined();
    expect(lookupTool(server, "browser_snapshot")).toBeDefined();
  });

  it("filters policy-disabled tools from MCP listing and calls", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-policy-call",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      paseoToolPolicy: { disabledTools: ["list_agents", "browser_list_tabs"] },
      logger,
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name);

      expect(toolNames).not.toContain("list_agents");
      expect(toolNames).not.toContain("browser_list_tabs");
      expect(toolNames).toEqual(expect.arrayContaining(["create_agent", "browser_snapshot"]));
      await expect(client.callTool({ name: "list_agents", arguments: {} })).resolves.toEqual({
        content: [
          {
            type: "text",
            text: "MCP error -32602: Tool list_agents not found",
          },
        ],
        isError: true,
      });
      await expect(client.callTool({ name: "browser_list_tabs", arguments: {} })).resolves.toEqual({
        content: [
          {
            type: "text",
            text: "MCP error -32602: Tool browser_list_tabs not found",
          },
        ],
        isError: true,
      });
      expect(broker.calls).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("wires browser tools through the browser tools broker", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
    });
    const execute = vi.fn().mockResolvedValue({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: true,
      browserToolsBroker: { execute } as never,
      callerAgentId: "agent-1",
      logger,
    });
    const tool = registeredTool(server, "browser_list_tabs");

    const response = await tool.handler({});

    expect(execute).toHaveBeenCalledWith({
      agentId: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
      command: { command: "list_tabs", args: {} },
    });
    expect(response.content).toEqual([
      {
        type: "text",
        text: "No Vorteo browser tabs are open. Call browser_new_tab to create one.",
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: true,
      result: { command: "list_tabs", tabs: [] },
      context: {
        agentId: "agent-1",
        cwd: REPO_CWD,
        workspaceId: BROWSER_WORKSPACE_ID,
      },
    });
  });

  it("tells browser callers without a workspace how to proceed before broker execution", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "agent-1",
      cwd: REPO_CWD,
    });
    const execute = vi.fn().mockResolvedValue({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: true,
      browserToolsBroker: { execute } as never,
      callerAgentId: "agent-1",
      logger,
    });
    const tool = registeredTool(server, "browser_list_tabs");

    const response = await tool.handler({});

    expect(execute).not.toHaveBeenCalled();
    expect(response.content).toEqual([
      {
        type: "text",
        text: "This browser tool needs a workspace. Start the agent from a Vorteo workspace before calling browser_new_tab or browser_list_tabs.",
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: false,
      error: {
        code: "browser_denied",
        message:
          "This browser tool needs a workspace. Start the agent from a Vorteo workspace before calling browser_new_tab or browser_list_tabs.",
        retryable: false,
      },
      context: { agentId: "agent-1", cwd: REPO_CWD },
    });
  });
});

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw);
}

// Posts one JSON-RPC message to a Streamable HTTP endpoint and decodes either a
// JSON body or the first SSE data line.
async function postJsonRpc(url: string, body: object, protocolVersion?: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  return { status: response.status, body: json ? JSON.parse(json) : undefined };
}

describe("Agent MCP HTTP protocol negotiation", () => {
  // Claude CLI 2.1.318 speaks MCP 2026-07-28. It probes with server/discover and
  // falls back to a 2025-era initialize when the probe returns a JSON-RPC error.
  it("serves a 2026-07-28 client through discovery fallback, tools/list and tools/call", async () => {
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-negotiation",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const logger = createTestLogger();
    const transportLogger = { debug: vi.fn(), error: vi.fn() };
    const httpServer = createHttpServer(async (req, res) => {
      await serveStatelessAgentMcpRequest({
        server: await createAgentMcpServer({
          agentManager: new BoundaryAgentManagerFake() as AgentManager,
          agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
          providerSnapshotManager:
            new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
          browserToolsEnabled: true,
          browserToolsBroker: broker as BrowserToolsBroker,
          callerAgentId: "agent-1",
          logger,
        }),
        req,
        res,
        body: await readJsonBody(req),
        logger: transportLogger,
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp/agents`;
    const post = (body: object, protocolVersion?: string) =>
      postJsonRpc(url, body, protocolVersion);

    try {
      const probe = await post(
        {
          jsonrpc: "2.0",
          id: "server-discover-probe-1",
          method: "server/discover",
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
        },
        "2026-07-28",
      );
      // The client reads this JSON-RPC error and falls back to initialize.
      expect(probe.status).toBe(400);
      expect(probe.body).toMatchObject({ jsonrpc: "2.0", error: { code: expect.any(Number) } });
      // The expected decline is not reported as a transport failure.
      expect(transportLogger.debug).toHaveBeenCalledTimes(1);
      expect(transportLogger.error).not.toHaveBeenCalled();

      // Any other discovery failure, such as malformed JSON-RPC, is still an error.
      const malformed = await post({ id: "server-discover-probe-2", method: "server/discover" });
      expect(malformed.status).toBe(400);
      expect(transportLogger.error).toHaveBeenCalledTimes(1);
      expect(transportLogger.debug).toHaveBeenCalledTimes(1);
      transportLogger.error.mockClear();

      const initialize = await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "2.1.318" },
        },
      });
      // The server answers with the newest revision it implements, never 2026-07-28.
      expect(initialize.body.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
      const negotiated = initialize.body.result.protocolVersion as string;

      const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, negotiated);
      expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toContain(
        "browser_list_tabs",
      );

      const called = await post(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "browser_list_tabs", arguments: {} },
        },
        negotiated,
      );
      expect(called.body.result.isError).not.toBe(true);
      expect(called.body.result.structuredContent).toMatchObject({
        ok: true,
        result: { command: "list_tabs", tabs: [] },
      });
      expect(broker.calls).toHaveLength(1);
      expect(transportLogger.error).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});

describe("terminal MCP tools", () => {
  const logger = createTestLogger();

  it.each<[string, string, string, boolean]>([
    ["Down", "\x1b[B", "", false],
    ["Up", "\x1b[A", "", false],
    ["Left", "\x1b[D", "", false],
    ["Right", "\x1b[C", "", false],
    ["PageUp", "\x1b[5~", "", false],
    ["PageDown", "\x1b[6~", "", false],
    ["Home", "\x1b[H", "", false],
    ["End", "\x1b[F", "", false],
    ["Insert", "\x1b[2~", "", false],
    ["Delete", "\x1b[3~", "", false],
    ["F1", "\x1bOP", "", false],
    ["F5", "\x1b[15~", "", false],
    ["F12", "\x1b[24~", "", false],
    ["S-Tab", "\x1b[Z", "", false],
    ["C-r", "\x12", "", false],
    ["M-b", "\x1bb", "", false],
    ["C-M-Left", "\x1b[1;7D", "", false],
    ["C-S-Up", "\x1b[1;6A", "", false],
    ["C-Space", "\x00", "", false],
    ["Enter", "\r", "", false],
    ["Tab", "\t", "", false],
    ["Escape", "\x1b", "", false],
    ["Space", " ", "", false],
    ["BSpace", "\x7f", "", false],
    ["C-c", "\x03", "", false],
    ["C-d", "\x04", "", false],
    ["C-z", "\x1a", "", false],
    ["C-l", "\x0c", "", false],
    ["C-a", "\x01", "", false],
    ["C-e", "\x05", "", false],
    ["Down", "\x1bOB", "\x1b[?1h", false],
    ["S-Enter", "\x1b[13;2u", "\x1b[=1;1u", false],
    ["C-Enter", "\x1b[13;28;13;1;8;1_", "\x1b[?9001h", false],
    ["echo hello\r", "echo hello\r", "", false],
    ["\x1b[B", "\x1b[B", "", false],
    ["UnknownKey", "UnknownKey", "", false],
    ["constructor", "constructor", "", false],
    ["__proto__", "__proto__", "", false],
    ["", "", "", false],
    ["Down", "Down", "\x1b[?1h", true],
    ["C-r", "C-r", "", true],
    ["S-Tab", "S-Tab", "", true],
  ])(
    "sends terminal token %j as %j (preamble=%j, literal=%s)",
    async (keys, data, preamble, literal) => {
      const { agentManager, agentStorage } = createTestDeps();
      const send = vi.fn();
      const terminalManager = createTerminalManagerStub({
        getTerminal: vi.fn().mockReturnValue({
          send,
          getReplayPreamble: () => preamble,
        }),
      });
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createClaudeOnlyManager(),
        terminalManager,
        logger,
      });

      try {
        const response = await registeredTool(server, "send_terminal_keys").handler({
          terminalId: "term-1",
          keys,
          literal,
        });
        expect(response.structuredContent).toEqual({ success: true });
        expect(send).toHaveBeenCalledExactlyOnceWith({ type: "input", data });
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    ["in-process", async () => ({ manager: createTerminalManager(), home: null })],
    [
      "worker",
      async () => {
        const home = await mkdtemp(join(tmpdir(), "mcp-terminal-keys-home-"));
        const manager = await startWorkerTerminalManager({
          paseoHome: home,
          paseoVersion: "0.0.0-test",
          logger,
        });
        return { manager, home };
      },
    ],
  ] as const)(
    "delivers MCP key tokens through %s after terminal input modes change",
    async (_name, createManager) => {
      const { agentManager, agentStorage } = createTestDeps();
      const { manager: terminalManager, home } = await createManager();
      const terminal = await terminalManager.createTerminal({
        cwd: process.cwd(),
        workspaceId: "ws-terminal-keys",
        command: process.execPath,
        args: [
          "-e",
          `process.stdin.setRawMode(true);
         process.stdout.write("READY\\r\\n");
         process.stdin.on("data", data => {
           if (data.toString() === "application") {
             process.stdout.write("\\x1b[?1hAPPLICATION_READY\\r\\n");
             return;
           }
           if (data.toString() === "normal") {
             process.stdout.write("\\x1b[?1lNORMAL_READY\\r\\n");
             return;
           }
           process.stdout.write("HEX:" + data.toString("hex") + "\\r\\n");
         });`,
        ],
      });
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createClaudeOnlyManager(),
        terminalManager,
        logger,
      });

      // Every step is a round trip through a real PTY. A loaded Windows runner (ConPTY) has
      // taken over 3 s to reach READY, so each step gets the same window rather than 1 s.
      const roundTrip = { timeout: 5000 };
      let output = "";
      const unsubscribe = terminal.subscribe((message) => {
        if (message.type === "output") {
          output += message.data;
        }
      });
      try {
        await vi.waitFor(async () => {
          const capture = await terminalManager.captureTerminal(terminal.id);
          expect(capture.lines).toContain("READY");
        }, roundTrip);
        const tool = registeredTool(server, "send_terminal_keys");
        await tool.handler({ terminalId: terminal.id, keys: "application", literal: true });
        await vi.waitFor(() => expect(output).toContain("APPLICATION_READY"), roundTrip);
        for (const [keys, hex] of [
          ["Down", "1b4f42"],
          ["Up", "1b4f41"],
          ["Left", "1b4f44"],
          ["Right", "1b4f43"],
          ["PageDown", "1b5b367e"],
          ["S-Tab", "1b5b5a"],
          ["C-r", "12"],
          ["M-b", "1b62"],
        ]) {
          await tool.handler({ terminalId: terminal.id, keys });
          await vi.waitFor(async () => {
            const capture = await terminalManager.captureTerminal(terminal.id);
            expect(capture.lines.join("\n")).toContain(`HEX:${hex}`);
          }, roundTrip);
        }
        await tool.handler({ terminalId: terminal.id, keys: "normal", literal: true });
        await vi.waitFor(() => expect(output).toContain("NORMAL_READY"), roundTrip);
        await tool.handler({ terminalId: terminal.id, keys: "Down" });
        await vi.waitFor(async () => {
          const capture = await terminalManager.captureTerminal(terminal.id);
          expect(capture.lines).toContain("HEX:1b5b42");
        }, roundTrip);
      } finally {
        unsubscribe();
        await server.close();
        await terminalManager.killTerminalAndWait(terminal.id);
        terminalManager.killAll();
        if (home) await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("captures terminal output through the terminal manager authority", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const captureTerminal = vi.fn().mockResolvedValue({
      lines: ["from worker scrollback"],
      totalLines: 42,
    });
    const terminalManager = createTerminalManagerStub({
      getTerminal: vi.fn().mockReturnValue({
        id: "term-1",
        name: "daemon",
        cwd: process.cwd(),
      }),
      captureTerminal,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      terminalManager,
      logger,
    });
    const tool = registeredTool(server, "capture_terminal");

    const response = await tool.handler({
      terminalId: "term-1",
      scrollback: true,
      stripAnsi: false,
      start: -10,
      end: -1,
    });

    expect(captureTerminal).toHaveBeenCalledWith("term-1", {
      start: 0,
      end: -1,
      stripAnsi: false,
    });
    expect(response.structuredContent).toEqual({
      terminalId: "term-1",
      lines: ["from worker scrollback"],
      totalLines: 42,
    });
  });
});

describe("create_agent MCP tool", () => {
  const logger = createTestLogger();

  const existingCwd = process.cwd();

  const detachedDirectoryWorkspace = (path = existingCwd) => ({
    relationship: { kind: "detached" as const },
    workspace: {
      kind: "create" as const,
      source: { kind: "directory" as const, path },
    },
  });

  const subagentCurrentWorkspace = (cwd?: string) => ({
    relationship: { kind: "subagent" as const },
    workspace: { kind: "current" as const, ...(cwd ? { cwd } : {}) },
  });

  const detachedCurrentWorkspace = (cwd?: string) => ({
    relationship: { kind: "detached" as const },
    workspace: { kind: "current" as const, ...(cwd ? { cwd } : {}) },
  });

  const detachedExistingWorkspace = (workspaceId: string, cwd?: string) => ({
    relationship: { kind: "detached" as const },
    workspace: {
      kind: "existing" as const,
      workspaceId,
      ...(cwd ? { cwd } : {}),
    },
  });

  const ensureWorkspaceForCreate = async () => "workspace-created";

  it("requires a concise title no longer than 60 characters", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    expect(tool).toBeDefined();

    const missingTitle = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      initialPrompt: "test",
    });
    expect(missingTitle.success).toBe(false);
    expect(missingTitle.error.issues[0].path).toEqual(["title"]);

    const tooLong = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "x".repeat(61),
      initialPrompt: "test",
    });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error.issues[0].path).toEqual(["title"]);

    const ok = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "Short title",
      initialPrompt: "test",
    });
    expect(ok.success).toBe(true);
  });

  it("requires initialPrompt", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const parsed = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "Short title",
    });
    expect(parsed.success).toBe(false);
    expect(
      parsed.error.issues.some(
        (issue: { path: Array<string | number> }) => issue.path[0] === "initialPrompt",
      ),
    ).toBe(true);
  });

  it("creates a fresh local workspace for canonical top-level creation", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "top-level-agent",
      provider: "codex",
      cwd: existingCwd,
      workspaceId: "workspace-created",
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Top-level agent" },
    } as ManagedAgent);
    const ensureWorkspace = vi.fn(async () => "workspace-created");
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate: ensureWorkspace,
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      title: "Top-level agent",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(ensureWorkspace).toHaveBeenCalledWith(
      existingCwd,
      { prompt: "Do work" },
      { callerWorkspaceId: undefined },
    );
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: existingCwd }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("rejects public internal helpers and the old top-level execution background option", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-public-helper-removal-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    try {
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      const input = { title: "Helper", provider: "codex/gpt-5.4", initialPrompt: "Summarize" };
      await expect(tool.handler({ ...input, internal: true })).rejects.toThrow(/Unrecognized key/);
      await expect(tool.handler({ ...input, background: true })).rejects.toThrow(
        /Unrecognized key/,
      );
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("rejects partial explicit workspace shape", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const parsed = await tool.inputSchema.safeParseAsync({
      relationship: { kind: "detached" },
      title: "Short title",
      provider: "codex/gpt-5.4",
      initialPrompt: "test",
    });

    expect(parsed.success).toBe(true);
    await expect(tool.handler(parsed.data)).rejects.toThrow(
      "relationship and workspace must be provided together",
    );
  });

  it("rejects caller-only relationship and workspace intents without a caller agent", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("relationship subagent requires an agent-scoped tool session");

    await expect(
      tool.handler({
        ...detachedCurrentWorkspace(),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("workspace current requires an agent-scoped tool session");
  });

  it("requires a caller workspace for current workspace intent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("Caller agent parent-agent has no current workspace");

    // An agent's bare provider with a profile is not read as provider/model (row 50b).
    const placed = registeredTool(
      await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        listActiveWorkspaces: async () => [
          { workspaceId: "wks_existing", cwd: existingCwd, kind: "worktree" },
        ],
        callerAgentId: "parent-agent",
        logger,
      }),
      "create_agent",
    );
    const outcome = await placed
      .handler({
        ...detachedExistingWorkspace("wks_existing"),
        title: "Child",
        profileId: "shared-profile/codex/coder",
        provider: "codex",
        initialPrompt: "Do work",
      })
      .then(
        () => "created",
        (error: Error) => error.message,
      );
    expect(outcome).not.toContain("provider must be provider/model");
  });

  it("attaches create_agent to an existing workspace id", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "existing-workspace-agent",
      cwd: existingCwd,
      workspaceId: "wks_existing",
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Existing workspace" },
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      listActiveWorkspaces: async () => [
        { workspaceId: "wks_existing", cwd: existingCwd, kind: "worktree" },
      ],
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const response = await tool.handler({
      ...detachedExistingWorkspace("wks_existing"),
      title: "Existing workspace",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent.workspaceId).toBe("wks_existing");
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
      }),
      undefined,
      { workspaceId: "wks_existing" },
    );
  });

  it("accepts provider features and passes them through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "feature-agent",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Feature test", featureValues: { fast_mode: true } },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const input = {
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Feature test",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",

      settings: { features: { fast_mode: true } },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    await tool.handler(input);

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        featureValues: { fast_mode: true },
      }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("refuses agent requests to turn on the owner's Chrome", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        ...detachedDirectoryWorkspace(existingCwd),
        title: "Chrome test",
        provider: "claude/opus",
        initialPrompt: "Do work",
        background: true,
        settings: { features: { chrome: true } },
      }),
    ).rejects.toThrow("Agents cannot turn on chrome");
    await expect(
      registeredTool(server, "update_agent").handler({
        agentId: "agent-1",
        settings: { features: { chrome: true } },
      }),
    ).rejects.toThrow("Agents cannot turn on chrome");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentFeature).not.toHaveBeenCalled();

    await registeredTool(server, "update_agent").handler({
      agentId: "agent-1",
      settings: { features: { chrome: false } },
    });
    expect(spies.agentManager.setAgentFeature).toHaveBeenCalledWith("agent-1", "chrome", false);
  });

  it("returns create_agent structured content with full provider modes", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "mode-agent",
      provider: "codex",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [
        {
          id: "build",
          label: "Build",
          description: null,
          icon: "hammer",
          colorTier: "dangerous",
        },
      ],
      config: { title: "Mode test" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const response = await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Mode test",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        agentId: "mode-agent",
        type: "codex",
        status: "idle",
        cwd: REPO_CWD,
        currentModeId: "build",
        availableModes: [
          {
            id: "build",
            label: "Build",
            description: null,
            icon: "hammer",
            colorTier: "dangerous",
          },
        ],
      }),
    );
  });

  it("requires provider as provider/model and rejects the old model field", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const missingProvider = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      initialPrompt: "test",
    });
    expect(missingProvider.success).toBe(false);
    expect(
      missingProvider.error.issues.some(
        (issue: { path: Array<string | number> }) => issue.path[0] === "provider",
      ),
    ).toBe(true);
    // A saved profile may stand in for the provider, or repeat its provider or account.
    for (const provider of [undefined, "claude-work"]) {
      const saved = await tool.inputSchema.safeParseAsync({
        title: "Planner",
        initialPrompt: "Plan",
        profileId: "planner",
        provider,
      });
      expect(saved.success).toBe(true);
    }

    const providerWithoutModel = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "codex",
      initialPrompt: "test",
    });
    expect(providerWithoutModel.success).toBe(false);

    const providerWithEmptyModel = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "codex/",
      initialPrompt: "test",
    });
    expect(providerWithEmptyModel.success).toBe(false);

    const providerWithEmptyProvider = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "/gpt-5.4",
      initialPrompt: "test",
    });
    expect(providerWithEmptyProvider.success).toBe(false);

    // An agent may name neither, for the owner's default profile; a bare provider still needs a
    // model (rows D4, D5).
    const agentTool = registeredTool(
      await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        ensureWorkspaceForCreate,
        callerAgentId: "agent-1",
        logger,
      }),
      "create_agent",
    );
    const agentParse = (fields: Record<string, unknown>) =>
      agentTool.inputSchema.safeParseAsync({
        title: "Short title",
        initialPrompt: "test",
        ...fields,
      });
    expect((await agentParse({})).success).toBe(true);
    const agentBareProvider = await agentParse({ provider: "codex" });
    expect(agentBareProvider.success).toBe(false);
    expect(
      agentBareProvider.error.issues.map(
        (issue: { path: Array<string | number> }) => issue.path[0],
      ),
    ).toContain("provider");
    expect((await agentParse({ provider: "codex/gpt-5.4" })).success).toBe(true);
    // With a profile, a bare provider repeats the profile's own and leaves the account to the
    // owner's order (row 50b).
    expect(
      (await agentParse({ profileId: "shared-profile/codex/coder", provider: "codex" })).success,
    ).toBe(true);

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace(existingCwd),
        settings: { modeId: "default" },
        title: "Short title",
        provider: "codex/gpt-5.4",
        model: "gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("Unrecognized key");
  });

  it("exposes workspace tools instead of worktree tools", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    expect(lookupTool(server, "create_workspace")).toBeDefined();
    expect(lookupTool(server, "list_workspaces")).toBeDefined();
    expect(lookupTool(server, "archive_workspace")).toBeDefined();
    expect(lookupTool(server, "create_worktree")).toBeUndefined();
    expect(lookupTool(server, "list_worktrees")).toBeUndefined();
    expect(lookupTool(server, "archive_worktree")).toBeUndefined();
    expect(lookupTool(server, "detach_agent")).toBeUndefined();
    expect(lookupTool(server, "update_heartbeat")).toBeUndefined();
  });

  it("surfaces createAgent validation failures", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockRejectedValue(
      new Error("Working directory does not exist: /path/that/does/not/exist"),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace("/path/that/does/not/exist"),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("Working directory does not exist");
  });

  it("passes caller-provided titles directly into createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-123",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Fix auth bug" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "  Fix auth bug  ",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
        title: "Fix auth bug",
      }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("trims caller-provided titles before createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-456",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Fix auth" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "  Fix auth  ",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix auth",
      }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("requires provider/model and passes thinking and labels through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-789",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Config test", model: "claude-sonnet-4-20250514" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Config test",
      initialPrompt: "Do work",
      provider: "codex/gpt-5.4",
      settings: { modeId: "auto", thinkingOptionId: "think-hard" },
      labels: { source: "mcp" },
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
        title: "Config test",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "think-hard",
      }),
      undefined,
      {
        labels: { source: "mcp" },
        workspaceId: "workspace-created",
      },
    );
  });

  it("auto-titles an agent-created directory workspace from the initial prompt", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-directory-auto-title-"));
    const workspaceDir = join(tempDir, "workspace");
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();
    const broadcasts: string[] = [];
    const workspaceGitService = new WorkspaceGitServiceImpl({
      logger: createTestLogger(),
      paseoHome: join(tempDir, ".paseo"),
      deps: { github: createGitHubServiceStub() },
    });
    const workspaceAutoName = new WorkspaceAutoName({
      agentManager,
      workspaceRegistry: {
        update: async (workspaceId, updater) => {
          const current = workspaceRecords.get(workspaceId);
          if (!current) return null;
          const updated = updater(current);
          workspaceRecords.set(workspaceId, updated);
          return updated;
        },
      },
      workspaceGitService,
      providerSnapshotManager: createOpenCodeManager().manager,
      readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
      gitMutation: createGitMutationService({
        workspaceGitService,
        github: createGitHubServiceStub(),
        logger: createTestLogger(),
      }),
      emitWorkspaceUpdateForCwd: async () => {},
      emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
        broadcasts.push(workspaceId);
      },
      logger: createTestLogger(),
      generateWorkspaceName: async () => ({
        title: "Directory Workspace Title",
        branch: "directory-workspace-title",
      }),
    });

    try {
      await mkdir(workspaceDir, { recursive: true });
      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-directory-auto-title",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Directory agent" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        ensureWorkspaceForCreate: async (cwd, firstAgentContext) => {
          const workspace = createPersistedWorkspaceRecord({
            workspaceId: "workspace-directory-auto-title",
            projectId: "project-directory-auto-title",
            cwd,
            kind: "directory",
            displayName: "workspace",
            title: firstAgentContext?.prompt ?? null,
            createdAt: "2026-07-03T00:00:00.000Z",
            updatedAt: "2026-07-03T00:00:00.000Z",
          });
          workspaceRecords.set(workspace.workspaceId, workspace);
          if (firstAgentContext) {
            workspaceAutoName.scheduleForDirectory({
              workspaceId: workspace.workspaceId,
              cwd: workspace.cwd,
              firstAgentContext,
            });
          }
          return workspace.workspaceId;
        },
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedDirectoryWorkspace(workspaceDir),
        title: "Directory agent",
        provider: "codex/gpt-5.4",
        initialPrompt: "Name a directory workspace from the prompt",
      });
      await waitForWorkspaceTitle(
        workspaceRecords,
        "workspace-directory-auto-title",
        "Directory Workspace Title",
      );

      expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: workspaceDir,
          title: "Directory agent",
        }),
        undefined,
        { workspaceId: "workspace-directory-auto-title" },
      );
      expect(workspaceRecords.get("workspace-directory-auto-title")).toMatchObject({
        title: "Directory Workspace Title",
        branch: null,
      });
      expect(broadcasts).toEqual(["workspace-directory-auto-title"]);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("creates a worktree-isolated workspace", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-create-worktree-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
      };

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees" | "resolveRepoRoot"
        >,
        logger,
      });
      const tool = registeredTool(server, "create_workspace");
      const response = await tool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "tool-worktree",
        branchName: "feature/tool-worktree",
        baseBranch: "main",
      });

      expect(response.structuredContent.isolation).toBe("worktree");
      expect(response.structuredContent.cwd).toContain("tool-worktree");
      expect(response.structuredContent.workspaceId).toBe(broadcasts[0]);
      expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toMatch(/^wks_[0-9a-f]{16}$/);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it.each(["local", "worktree"] as const)(
    "keeps agent-created %s workspaces in the parent project unless explicitly overridden",
    async (isolation) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const parent = createPersistedWorkspaceRecord({
        workspaceId: "parent-workspace",
        projectId: "parent-project",
        cwd: REPO_CWD,
        kind: "directory",
        displayName: "Parent task",
        createdAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
      });
      parent.projectMembership = { key: "logical-parent-project", name: "Parent project" };
      const saved: PersistedWorkspaceRecord[] = [];
      spies.agentManager.getAgent.mockReturnValue(
        createManagedAgent({
          id: "parent-agent",
          cwd: REPO_CWD,
          workspaceId: parent.workspaceId,
        }),
      );
      const receivedProjects: Array<string | undefined> = [];
      const receivedMemberships: Array<PersistedWorkspaceRecord["projectMembership"]> = [];
      const child = (
        projectId: string | undefined,
        projectMembership?: PersistedWorkspaceRecord["projectMembership"],
      ) => {
        receivedProjects.push(projectId);
        receivedMemberships.push(projectMembership);
        return {
          ...parent,
          workspaceId: "child-workspace",
          projectId: projectId ?? "unexpected-project",
          cwd: TARGET_CWD,
          projectMembership,
        };
      };
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        workspaceRegistry: {
          get: async () => parent,
          upsert: async (workspace) => {
            saved.push(workspace);
          },
        },
        createDirectoryWorkspace: async (_cwd, _title, projectId, context) =>
          child(projectId, context?.projectMembership),
        createPaseoWorktree: async (input) => ({
          worktree: { branchName: "worker", worktreePath: TARGET_CWD },
          intent: {
            kind: "branch-off",
            branchName: "worker",
            baseBranch: "main",
          },
          workspace: child(input.projectId, input.projectMembership),
          repoRoot: REPO_CWD,
          created: true,
        }),
        logger,
      });
      const tool = registeredTool(server, "create_workspace");
      await invokeToolWithParsedInput(tool, { isolation, path: existingCwd });
      await invokeToolWithParsedInput(tool, {
        isolation,
        path: existingCwd,
        projectId: "explicit-project",
      });
      expect(receivedProjects).toEqual(["parent-project", "explicit-project"]);
      expect(saved).toEqual([]);
      expect(receivedMemberships).toEqual([parent.projectMembership, undefined]);
    },
  );

  it.each([
    { name: "a folder inside the caller project's root", folder: "caller/sub", expected: "caller" },
    { name: "a caller workspace outside its root", folder: "worktrees/task", expected: "caller" },
    {
      name: "the deepest project containing the folder",
      folder: "other/inner/x",
      expected: "inner",
    },
    { name: "a folder outside every project", folder: "outside", expected: "registered" },
    {
      name: "an explicit new project",
      folder: "caller/sub",
      newProject: true,
      expected: "registered",
    },
    // The caller also owns a directory workspace on the parent folder, as Builds does on a
    // Projects folder; it must not claim the folders beneath it.
    { name: "a new repository beside the caller", folder: "newrepo", expected: "registered" },
    {
      name: "a new repository inside the caller's directory project",
      folder: "caller/newrepo",
      callerKind: "non_git" as const,
      expected: "registered",
    },
    { name: "an explicit projectId", folder: "caller/sub", projectId: "other", expected: "other" },
    // The Foreman creates issue workspaces on Dev by serverId; Dev's daemon decides ownership.
    {
      name: "a workspace on another host",
      folder: "caller",
      serverId: "srv_dev",
      expected: "remote",
    },
    {
      name: "a manual worktree of the caller's repository",
      folder: "manual-wt",
      expected: "caller",
    },
    {
      name: "a registered repository nested in the caller",
      folder: "caller/nested/src",
      expected: "nested",
    },
    {
      name: "an archived project's root",
      folder: "archived",
      expected: "refused",
      error: "belongs to a project the owner archived",
    },
    {
      name: "a new project on another host",
      folder: "caller",
      serverId: "srv_dev",
      newProject: true,
      expected: "refused",
      error: "newProject is not supported when creating a workspace on another host",
    },
  ])("files a local workspace under $name", async (row) => {
    const { folder, newProject, expected } = row;
    const root = realpathSync(await mkdtemp(join(tmpdir(), "mcp-workspace-owner-")));
    try {
      for (const dir of [
        "caller/sub",
        "caller/newrepo",
        "worktrees/task",
        "other/inner/x",
        "outside",
        "newrepo",
        "manual-wt",
        "caller/nested/src",
        "archived",
      ]) {
        await mkdir(join(root, dir), { recursive: true });
      }
      await symlink(join(root, "caller"), join(root, "alias"));
      // Folder -> main repository root of its git checkout.
      const gitRoots = new Map([
        [join(root, "newrepo"), join(root, "newrepo")],
        [join(root, "caller/newrepo"), join(root, "caller/newrepo")],
        [join(root, "manual-wt"), join(root, "caller")],
        [join(root, "caller/nested/src"), join(root, "caller/nested")],
      ]);
      const { agentManager, agentStorage, spies } = createTestDeps();
      const project = (projectId: string, dir: string) =>
        createPersistedProjectRecord({
          projectId,
          rootPath: join(root, dir),
          kind: projectId === "caller" && "callerKind" in row ? row.callerKind : "git",
          displayName: projectId,
          createdAt: "2026-11-14T00:00:00.000Z",
          updatedAt: "2026-11-14T00:00:00.000Z",
        });
      // "alias" reaches the caller's folders through a symlink at the same depth and is listed
      // first, so every caller row also checks that the tie goes to the caller.
      const projects = [project("alias", "alias"), project("caller", "caller")];
      projects.push(project("other", "other"), project("inner", "other/inner"));
      projects.push(project("nested", "caller/nested"));
      const archivedProject = project("gone", "archived");
      archivedProject.archivedAt = "2026-11-20T00:00:00.000Z";
      projects.push(archivedProject);
      const parent = createPersistedWorkspaceRecord({
        workspaceId: "parent-workspace",
        projectId: "caller",
        cwd: join(root, "worktrees/task"),
        kind: "worktree",
        displayName: "Parent task",
        createdAt: "2026-11-14T00:00:00.000Z",
        updatedAt: "2026-11-14T00:00:00.000Z",
      });
      parent.projectMembership = { key: "caller-key", name: "Caller" };
      const parentFolderWorkspace = createPersistedWorkspaceRecord({
        workspaceId: "builds-workspace",
        projectId: "caller",
        cwd: root,
        kind: "directory",
        displayName: "Builds",
        createdAt: "2026-11-14T00:00:00.000Z",
        updatedAt: "2026-11-14T00:00:00.000Z",
      });
      const remoteCreates: unknown[] = [];
      const remoteClient = {
        getLastServerInfoMessage: () => ({ features: {} }),
        createWorkspace: async (request: unknown) => {
          remoteCreates.push(request);
          return {
            workspace: {
              id: "dev-workspace",
              projectId: "dev-project",
              workspaceDirectory: join(root, folder),
              workspaceKind: "directory",
            },
          };
        },
      };
      spies.agentManager.getAgent.mockReturnValue(
        createManagedAgent({
          id: "parent-agent",
          cwd: parent.cwd,
          workspaceId: parent.workspaceId,
        }),
      );
      const registered: string[] = [];
      const received: Array<{ projectId?: string; membership?: unknown }> = [];
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        projectRegistry: {
          get: async (projectId) => projects.find((entry) => entry.projectId === projectId) ?? null,
          list: async () => projects,
        },
        workspaceRegistry: {
          get: async () => parent,
          list: async () => [parent, parentFolderWorkspace],
          upsert: async () => {},
        },
        workspaceGitService: {
          getSnapshot: async (cwd: string) => ({
            git: gitRoots.has(cwd)
              ? { isGit: true, repoRoot: cwd, mainRepoRoot: gitRoots.get(cwd) }
              : { isGit: false },
          }),
        } as never,
        hosts: () => ({
          directory: async () => ({}) as never,
          use: async (_serverId: string, action: (client: never) => unknown) =>
            action(remoteClient as never),
        }),
        registerProjectForDirectory: async (cwd) => {
          registered.push(cwd);
          return project("registered", folder);
        },
        createDirectoryWorkspace: async (cwd, _title, projectId, context) => {
          received.push({ projectId, membership: context?.projectMembership });
          return { ...parent, workspaceId: "child", kind: "directory", projectId: projectId!, cwd };
        },
        logger,
      });

      const create = invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
        isolation: "local",
        path: join(root, folder),
        ...(newProject ? { newProject } : {}),
        ...("projectId" in row ? { projectId: row.projectId } : {}),
        ...("serverId" in row ? { serverId: row.serverId } : {}),
      });
      if (expected === "refused") {
        await expect(create).rejects.toThrow("error" in row ? row.error : "");
        expect([received, registered, remoteCreates]).toEqual([[], [], []]);
        return;
      }
      await create;

      if (expected === "remote") {
        // Forwarded untouched: no local ownership decision, registration or workspace.
        expect(received).toEqual([]);
        expect(registered).toEqual([]);
        expect(remoteCreates).toEqual([
          expect.objectContaining({
            source: { kind: "directory", path: join(root, folder), projectId: undefined },
          }),
        ]);
        return;
      }
      // Only the caller's own folders keep its sidebar membership.
      expect(received).toEqual([
        {
          projectId: expected,
          membership: expected === "caller" ? parent.projectMembership : undefined,
        },
      ]);
      expect(registered).toEqual(expected === "registered" ? [join(root, folder)] : []);
    } finally {
      await removeTempDir(root);
    }
  });

  it("rejects newProject combined with projectId or worktree isolation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "create_workspace");
    await expect(
      invokeToolWithParsedInput(tool, {
        isolation: "local",
        path: existingCwd,
        newProject: true,
        projectId: "explicit",
      }),
    ).rejects.toThrow("newProject cannot be combined with projectId");
    await expect(
      invokeToolWithParsedInput(tool, {
        isolation: "worktree",
        path: existingCwd,
        newProject: true,
      }),
    ).rejects.toThrow("newProject requires isolation local");
  });

  it("creates a worktree workspace from a project root without a path", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const project = createPersistedProjectRecord({
      projectId: "project-source",
      rootPath: REPO_CWD,
      kind: "git",
      displayName: "source",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    });
    const receivedInputs: CreatePaseoWorktreeInput[] = [];
    const createPaseoWorktree: CreatePaseoWorktreeWorkflowFn = async (input) => {
      receivedInputs.push(input);
      return {
        worktree: { branchName: "project-worktree", worktreePath: TARGET_CWD },
        intent: {
          kind: "branch-off",
          branchName: "project-worktree",
          baseBranch: "main",
        },
        workspace: createPersistedWorkspaceRecord({
          workspaceId: "ws-project-source",
          projectId: project.projectId,
          cwd: TARGET_CWD,
          kind: "worktree",
          displayName: "project-worktree",
          title: input.title ?? null,
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
        }),
        repoRoot: REPO_CWD,
        created: true,
      };
    };
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      projectRegistry: {
        get: async (projectId) => (projectId === project.projectId ? project : null),
        list: async () => [project],
      },
      createPaseoWorktree,
      logger,
    });

    const response = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
      isolation: "worktree",
      projectId: project.projectId,
      worktreeSlug: "project-worktree",
      title: "Project workspace",
    });

    expect(response.structuredContent.workspaceId).toBe("ws-project-source");
    expect(receivedInputs).toEqual([
      expect.objectContaining({
        cwd: REPO_CWD,
        projectId: project.projectId,
        title: "Project workspace",
      }),
    ]);
  });

  it("preserves branch checkout and pull request checkout workspace modes", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createPaseoWorktree = vi.fn(async (input: CreatePaseoWorktreeInput) => ({
      worktree: {
        branchName: input.refName ?? "pr-42",
        worktreePath: "/tmp/worktrees/selected",
      },
      intent: {
        kind: "checkout-branch" as const,
        branchName: input.refName ?? "pr-42",
      },
      workspace: createPersistedWorkspaceRecord({
        workspaceId: "ws-selected",
        projectId: "project-1",
        cwd: "/tmp/worktrees/selected",
        kind: "worktree",
        displayName: "selected",
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:00.000Z",
      }),
      repoRoot: REPO_CWD,
      created: true,
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      createPaseoWorktree,
      logger,
    });
    const tool = registeredTool(server, "create_workspace");

    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-branch",
      branch: "existing-work",
      worktreeSlug: "existing-work-copy",
    });
    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-pr",
      prNumber: 42,
      forge: "gitlab",
    });
    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-pr",
      prNumber: 43,
    });

    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "checkout",
        refName: "existing-work",
        worktreeSlug: "existing-work-copy",
      }),
    );
    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          forge: "gitlab",
          number: 42,
        },
      }),
    );
    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          number: 43,
        },
      }),
    );
  });

  it("archives a worktree-isolated workspace by workspace id", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
      };
      const archiveWorkspaceRecord = vi.fn(async () => undefined);
      const emitWorkspaceUpdatesForWorkspaceIds = vi.fn(async () => undefined);
      const markWorkspaceArchiving = vi.fn();
      const clearWorkspaceArchiving = vi.fn();
      const listActiveWorkspaces = vi.fn(async () => []);
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts: [],
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees" | "resolveRepoRoot"
        >,
        findWorkspaceIdForCwd: vi.fn(async () => "ws-archive-tool-worktree"),
        listActiveWorkspaces,
        archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds,
        markWorkspaceArchiving,
        clearWorkspaceArchiving,
        github: createGitHubServiceStub(),
        logger,
      });
      const createTool = registeredTool(server, "create_workspace");
      const archiveTool = registeredTool(server, "archive_workspace");
      const created = await createTool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "archive-tool-worktree",
        baseBranch: "main",
      });
      const createdWorktreePath = z.string().parse(created.structuredContent.cwd);
      listActiveWorkspaces.mockImplementation(async () => [
        {
          workspaceId: "ws-archive-tool-worktree",
          cwd: createdWorktreePath,
          kind: "worktree",
        },
      ]);
      archiveWorkspaceRecord.mockImplementation(async () => {
        listActiveWorkspaces.mockResolvedValueOnce([]);
      });
      workspaceGitService.getSnapshot.mockClear();

      const onlyCopy = join(createdWorktreePath, ".env");
      await writeFile(onlyCopy, "A=1\n");
      await expect(
        archiveTool.handler({ workspaceId: "ws-archive-tool-worktree" }),
      ).rejects.toThrow(".env");
      expect(archiveWorkspaceRecord).not.toHaveBeenCalled();
      await rm(onlyCopy);

      await archiveTool.handler({
        workspaceId: "ws-archive-tool-worktree",
      });

      expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(repoDir, {
        force: true,
        reason: "archive-worktree",
      });
      expect(archiveWorkspaceRecord).toHaveBeenCalledWith("ws-archive-tool-worktree");
      expect(markWorkspaceArchiving).toHaveBeenCalledWith(
        ["ws-archive-tool-worktree"],
        expect.any(String),
      );
      expect(clearWorkspaceArchiving).toHaveBeenCalledWith(["ws-archive-tool-worktree"]);
      expect(Array.from(emitWorkspaceUpdatesForWorkspaceIds.mock.calls[0]?.[0] ?? [])).toEqual([
        "ws-archive-tool-worktree",
      ]);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("refuses an agent's workspace archive while a thread in it has an open question", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentStorage.listByWorkspace.mockResolvedValue([
      { id: "asking-thread", workspaceId: "ws-question" },
    ]);
    const refusal = new Error("Archive blocked: thread asking-thread has an open question");
    spies.agentManager.guardQuestionArchive.mockRejectedValue(refusal);
    const archiveWorkspaceRecord = vi.fn(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      listActiveWorkspaces: async () => [
        { workspaceId: "ws-question", cwd: "/tmp/ws-question", kind: "directory" },
      ],
      archiveWorkspaceRecord,
      emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
      markWorkspaceArchiving: vi.fn(),
      clearWorkspaceArchiving: vi.fn(),
      logger,
    });

    await expect(
      registeredTool(server, "archive_workspace").handler({ workspaceId: "ws-question" }),
    ).rejects.toBe(refusal);
    expect(spies.agentManager.guardQuestionArchive).toHaveBeenCalledWith(
      ["asking-thread"],
      expect.any(Function),
    );
    expect(archiveWorkspaceRecord).not.toHaveBeenCalled();
  });

  it("rejects archiving a missing workspace", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      listActiveWorkspaces: async () => [],
      logger,
    });

    await expect(
      registeredTool(server, "archive_workspace").handler({
        workspaceId: "missing-workspace",
      }),
    ).rejects.toThrow("Workspace not found: missing-workspace");
  });

  it("keeps an owned worktree while another workspace still references it", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-multi-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
      };
      const archivedWorkspaceIds: string[] = [];
      let activeWorkspaces: Array<{
        workspaceId: string;
        cwd: string;
        kind: "worktree" | "local_checkout" | "directory";
      }> = [];
      const listActiveWorkspaces = vi.fn(async () => activeWorkspaces);
      const archiveWorkspaceRecord = createArchiveWorkspaceRecordMutator(
        activeWorkspaces,
        archivedWorkspaceIds,
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts: [],
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees" | "resolveRepoRoot"
        >,
        findWorkspaceIdForCwd: vi.fn(async () => "ws-mcp-A"),
        listActiveWorkspaces,
        archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        github: createGitHubServiceStub(),
        logger,
      });
      const createTool = registeredTool(server, "create_workspace");
      const archiveTool = registeredTool(server, "archive_workspace");
      const created = await createTool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "archive-multi-worktree",
        baseBranch: "main",
      });
      const worktreePath = z.string().parse(created.structuredContent.cwd);

      // Populate the active workspaces with the real created path so archiveByScope
      // matches it against the worktree directory.
      activeWorkspaces = [
        {
          workspaceId: "ws-mcp-A",
          cwd: worktreePath,
          kind: "worktree" as const,
        },
        {
          workspaceId: "ws-mcp-B",
          cwd: worktreePath,
          kind: "worktree" as const,
        },
      ];

      await archiveTool.handler({
        workspaceId: "ws-mcp-A",
      });

      expect(archivedWorkspaceIds).toContain("ws-mcp-A");
      expect(archivedWorkspaceIds).not.toContain("ws-mcp-B");
      await expect(access(worktreePath)).resolves.toBeUndefined();
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("does not expose worktree path or slug operations", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-slug-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
      };
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts: [],
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees" | "resolveRepoRoot"
        >,
        findWorkspaceIdForCwd: vi.fn(async () => "ws-archive-mcp"),
        listActiveWorkspaces: vi.fn(async () => []),
        archiveWorkspaceRecord: vi.fn(async () => undefined),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        github: createGitHubServiceStub(),
        logger,
      });
      expect(lookupTool(server, "create_worktree")).toBeUndefined();
      expect(lookupTool(server, "archive_worktree")).toBeUndefined();
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("lists active workspace descriptors", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-feature",
      projectId: "project-1",
      cwd: "/tmp/paseo/worktrees/repo/feature",
      kind: "worktree",
      displayName: "feature",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async () => workspace),
        list: vi.fn(async () => [workspace]),
        upsert: vi.fn(async () => undefined),
      },
      logger,
    });
    const tool = registeredTool(server, "list_workspaces");

    const response = await tool.handler({});

    expect(response.structuredContent.workspaces).toEqual([
      expect.objectContaining({
        workspaceId: "ws-feature",
        isolation: "worktree",
      }),
    ]);
  });

  it("creates an background local workspace and leaves it out of list_workspaces", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createCalls: Array<{ cwd: string; context: { background?: boolean } | undefined }> = [];
    const backgroundWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-background",
      projectId: "project-1",
      cwd: process.cwd(),
      kind: "directory",
      displayName: "helper",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
      background: true,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async () => backgroundWorkspace),
        list: vi.fn(async () => [backgroundWorkspace]),
        upsert: vi.fn(async () => undefined),
      },
      createDirectoryWorkspace: async (cwd, _title, _projectId, context) => {
        createCalls.push({ cwd, context });
        return backgroundWorkspace;
      },
      logger,
    });

    const created = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
      isolation: "local",
      path: process.cwd(),
      background: true,
    });
    expect(created.structuredContent.workspaceId).toBe("ws-background");
    expect(createCalls).toEqual([{ cwd: process.cwd(), context: { background: true } }]);

    const listed = await registeredTool(server, "list_workspaces").handler({});
    expect(listed.structuredContent.workspaces).toEqual([]);
  });

  it("accepts custom provider IDs in create_agent input validation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const parsed = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Custom provider agent",
      settings: { modeId: "default" },
      provider: "zai/custom-model",
      initialPrompt: "Do work",
    });

    expect(parsed.success).toBe(true);
  });

  it("allows caller agents to override cwd and applies caller context labels", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const baseDir = await mkdtemp(join(tmpdir(), "paseo-mcp-test-"));
    const subdir = join(baseDir, "subdir");
    await mkdir(subdir, { recursive: true });
    spies.agentManager.getAgent.mockReturnValue({
      id: "voice-agent",
      config: { title: "Voice" },
      cwd: baseDir,
      workspaceId: "wks_voice",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: subdir,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent",
      resolveCallerContext: () => ({
        childAgentDefaultLabels: { source: "voice" },
        allowCustomCwd: true,
      }),
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace("subdir"),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: subdir,
      }),
      undefined,
      {
        labels: {
          [PARENT_AGENT_ID_LABEL]: "voice-agent",
          source: "voice",
        },
        workspaceId: "wks_voice",
        // Vorteo (#659): the authenticated caller, recorded as the creator.
        createdByAgentId: "voice-agent",
      },
    );
    await rm(baseDir, { recursive: true, force: true });
  });

  it("a thread's worker on a profile with Nodes gets the Node its parent holds", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: { attachedNodeIds: ["node_a"], attachedNodeFingerprints: { node_a: "fp_a" } },
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    // As bootstrap.ts supplies it: a getter, because the registry starts after the tools.
    let registry: { listNodes: () => Promise<unknown[]> } | undefined;
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub([
        {
          id: "remote",
          name: "Remote",
          provider: "codex",
          model: "gpt-5.4",
          nodeAccess: { mode: "selected", nodeIds: ["node_a"] },
        },
      ]),
      executionNodes: () => registry as never,
      callerAgentId: "parent-agent",
      logger,
    });
    registry = { listNodes: async () => [{ nodeId: "node_a", fingerprint: "fp_a" }] };

    await registeredTool(server, "create_agent").handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      profileId: "remote",
      provider: "codex",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent.mock.calls[0]?.[0]).toMatchObject({
      attachedNodeIds: ["node_a"],
      attachedNodeFingerprints: { node_a: "fp_a" },
    });
  });

  it("logs a create_agent call the input check refuses by field name only, over MCP and direct", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
      labels: {},
    } as ManagedAgent);
    const records: unknown[] = [];
    const recording: ReturnType<typeof createTestLogger> = Object.assign(
      Object.create(createTestLogger()),
      {
        warn: (fields: { event?: string }) => {
          if (fields.event === "launch_refused") records.push(fields);
        },
        child: () => recording,
      },
    );
    const options = {
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger: recording,
    };
    const refused = {
      event: "launch_refused",
      path: "create_agent",
      callerAgentId: "parent-agent",
      requestedProfileId: null,
      requestedProvider: null,
      stage: "request",
      refusalCode: null,
      errorName: "PaseoToolInputError",
    };
    const badTypes = { title: 7, initialPrompt: "secret-prompt", provider: "secret-provider" };
    const unknownField = {
      title: "secret-title",
      initialPrompt: "secret-prompt",
      provider: "codex/gpt-5.4",
      background: false,
      "secret text as a key": 1,
    };

    // The MCP SDK checks input before the tool runs, and its answer to the thread stays its own.
    const client = await connectInMemoryMcpClient(await createAgentMcpServer(options));
    const answer = await client.callTool({ name: "create_agent", arguments: badTypes });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain("Input validation error");
    await client.close();
    expect(records).toEqual([
      { ...refused, refusalMessage: expect.stringMatching(/^Input check refused: .*title/) },
    ]);

    // Providers with their own tool bridge call the catalog, which checks the input itself.
    records.length = 0;
    const catalog = createPaseoToolCatalog(options);
    await expect(catalog.executeTool("create_agent", badTypes)).rejects.toThrow();
    await expect(catalog.executeTool("create_agent", unknownField)).rejects.toThrow(
      /Unrecognized key/,
    );
    expect(records).toEqual([
      { ...refused, refusalMessage: expect.stringMatching(/^Input check refused: .*title/) },
      { ...refused, refusalMessage: "Input check refused: background, (unnamed field)" },
    ]);
    expect(JSON.stringify(records)).not.toContain("secret");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("rejects background from caller agents and defaults notify-on-finish on", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await expect(
      tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
        background: false,
      }),
    ).rejects.toThrow(/Unrecognized key/);

    const parsed = await tool.inputSchema.safeParseAsync({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected caller create_agent input to parse");
    }
    expect(parsed.data).toMatchObject({
      relationship: { kind: "subagent" },
      workspace: { kind: "current" },
      notifyOnFinish: true,
    });
  });

  it("refuses agent-scoped create_agent when the caller workspace is archived (omitted workspaceId and workspace current)", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const archivedWorkspace = {
      workspaceId: "wks_archived_caller",
      projectId: "prj_1",
      cwd: existingCwd,
      kind: "directory" as const,
      displayName: "Archived caller workspace",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      archivedAt: "2026-12-02T00:00:00.000Z",
    };
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: archivedWorkspace.workspaceId,
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === "parent-agent" ? parentAgent : null,
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      workspaceRegistry: {
        get: async (workspaceId: string) =>
          workspaceId === archivedWorkspace.workspaceId ? archivedWorkspace : null,
        list: async () => [archivedWorkspace],
      } as never,
      listActiveWorkspaces: async () => [],
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await expect(
      invokeToolWithParsedInput(tool, {
        title: "Child omitted workspace",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow(/archived/i);

    await expect(
      invokeToolWithParsedInput(tool, {
        ...subagentCurrentWorkspace(),
        title: "Child current workspace",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow(/archived/i);

    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("returns notify-on-finish guidance for caller-created agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });
    spies.agentManager.createAgent.mockResolvedValue(childAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    const response = await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent.guidance).toBe(
      "You will get notified when the created agent finishes, errors, or needs permission. Do not poll for status; continue with other work until the notification arrives.",
    );
  });

  it("notifies the caller when a created child finishes its initial turn before the turn start returns", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-create-fast-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", false, { finishTurnsDuringStart: true });
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      const response = await invokeToolWithParsedInput(registeredTool(server, "create_agent"), {
        ...subagentCurrentWorkspace(),
        title: "Fast Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Finish immediately",
      });
      const childId = z.object({ agentId: z.string() }).parse(response.structuredContent).agentId;

      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(childId);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("creates detached caller agents without a parent label", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "detached-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Detached" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedCurrentWorkspace(),
      title: "Detached",
      provider: "codex/gpt-5.4",
      initialPrompt: "Take over",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "spoofed-parent",
        source: "handoff",
      },
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
      }),
      undefined,
      {
        labels: {
          source: "handoff",
        },
        workspaceId: "wks_parent",
      },
    );
  });

  it("accepts provider features from caller agents and passes them through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child", featureValues: { fast_mode: true } },
    } as ManagedAgent);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockImplementation(async (input) => {
      const opts = input as {
        featureValues: Record<string, unknown> | undefined;
      };
      return { modeId: undefined, featureValues: opts.featureValues };
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      callerAgentId: "parent-agent",
      providerSnapshotManager: providerSnapshot.manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const input = {
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
      settings: { features: { fast_mode: true } },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    await tool.handler(input);

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        featureValues: { fast_mode: true },
      }),
      undefined,
      {
        labels: {
          [PARENT_AGENT_ID_LABEL]: "parent-agent",
        },
        workspaceId: "wks_parent",
        // Vorteo (#659): the authenticated caller, recorded as the creator.
        createdByAgentId: "parent-agent",
      },
    );
  });

  it("inherits provider options only when the child uses the caller provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: null,
      config: {
        providerOptions: {
          sandbox_mode: "workspace-write",
          sandbox_workspace_write: { writable_roots: ["/tmp/shared"] },
        },
      },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockReturnValue(parentAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      ...subagentCurrentWorkspace(),
      title: "Codex child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });
    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerOptions: parentAgent.config.providerOptions,
      }),
      undefined,
      expect.any(Object),
    );

    await registeredTool(server, "create_agent").handler({
      ...subagentCurrentWorkspace(),
      title: "Claude child",
      provider: "claude/sonnet",
      initialPrompt: "Do work",
      settings: { modeId: "default" },
    });
    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ providerOptions: expect.anything() }),
      undefined,
      expect.any(Object),
    );
  });

  it("inherits the parent's workspaceId when an MCP child is created in the parent's working tree", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-workspace-inherit-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      const result = await tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      });

      const childId = z.object({ agentId: z.string() }).parse(result.structuredContent).agentId;
      const storedChild = await storage.get(childId);
      expect(storedChild?.workspaceId).toBe("wks_parent");
      expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBe(parent.id);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("delegates MCP injection to AgentManager and passes through an undefined agent ID", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-injected-123",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Injected config test" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Injected config test",
      settings: { modeId: "auto" },
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    const [configArg, agentIdArg, optionsArg] = spies.agentManager.createAgent.mock.calls[0];
    expect(configArg).toMatchObject({
      cwd: existingCwd,
      title: "Injected config test",
    });
    expect(configArg.mcpServers).toBeUndefined();
    expect(agentIdArg).toBeUndefined();
    expect(optionsArg).toEqual({
      workspaceId: "workspace-created",
    });
  });

  it("rejects an explicit mode that is not valid for the target provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockImplementation(async () => {
      throw new Error("resolver rejected mode");
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace(existingCwd),
        title: "Bad mode",
        provider: "opencode/gpt-5.4",
        settings: { modeId: "bypassPermissions" },
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("resolver rejected mode");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("validates create_agent modes against the shared provider snapshot", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "dynamic",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    const dynamicModes: AgentMode[] = [
      { id: "dynamic", label: "Dynamic", description: "Runtime mode" },
    ];
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "codex",
        label: "Codex",
        modes: dynamicModes,
      }),
    ]);
    provStub.getProvider.mockImplementation(async ({ provider }: { provider: AgentProvider }) =>
      buildSnapshotEntry({ provider, label: "Codex", modes: dynamicModes }),
    );
    provStub.listModes.mockResolvedValue(dynamicModes);
    provStub.resolveCreateConfig.mockImplementation(async (input) => {
      const opts = input as { requestedMode: string | undefined };
      expect(opts.requestedMode).toBe("dynamic");
      return { modeId: "dynamic", featureValues: undefined };
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Dynamic mode",
      provider: "codex/gpt-5.4",
      settings: { modeId: "dynamic" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: "dynamic" }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("passes resolver-returned mode and features into createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Child", featureValues: { auto_accept: true } },
    } as ManagedAgent);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockResolvedValue({
      modeId: "build",
      featureValues: { auto_accept: true },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Legacy mode",
      provider: "opencode/gpt-5.4",
      settings: { modeId: "full-access" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        modeId: "build",
        featureValues: { auto_accept: true },
      }),
      undefined,
      { workspaceId: "workspace-created" },
    );
  });

  it("passes the real parent agent and explicit unattended intent to the resolver", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent;
    spies.agentManager.getAgent.mockReturnValue(parentAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "resolver-mode",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockResolvedValue({
      modeId: "resolver-mode",
      featureValues: { resolver_feature: true },
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      callerAgentId: "parent-agent",
      providerSnapshotManager: providerSnapshot.manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "claude/claude-sonnet-4-20250514",
      initialPrompt: "Do work",
    });

    expect(providerSnapshot.stub.resolveCreateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ parent: parentAgent, unattended: false }),
    );
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        modeId: "resolver-mode",
        featureValues: { resolver_feature: true },
      }),
      undefined,
      expect.any(Object),
    );
  });

  it("accepts an explicit valid mode across providers", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "opencode/gpt-5.4",
      settings: { modeId: "build" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: "build" }),
      undefined,
      expect.any(Object),
    );
  });

  const detachedWorktreeWorkspace = (
    cwd: string,
    target:
      | {
          kind: "branch-off";
          worktreeSlug?: string;
          branchName?: string;
          baseBranch?: string;
        }
      | { kind: "checkout-branch"; branch: string }
      | { kind: "checkout-pr"; githubPrNumber: number },
  ) => ({
    relationship: { kind: "detached" as const },
    workspace: {
      kind: "create" as const,
      source: { kind: "worktree" as const, cwd, target },
    },
  });

  it.each(["nested", "flat"] as const)(
    "registers and broadcasts a workspace when create_agent creates a worktree (%s)",
    async (placement) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-worktree-"));
      const repoDir = join(tempDir, "repo");
      const paseoHome = join(tempDir, ".paseo");
      const broadcasts: string[] = [];
      const createdWorkspaceIds: string[] = [];
      const scheduledWorkspaceSetupIds: string[] = [];

      try {
        execFileSync("git", ["init", repoDir], { stdio: "pipe" });
        execFileSync("git", ["config", "user.email", "test@example.com"], {
          cwd: repoDir,
          stdio: "pipe",
        });
        execFileSync("git", ["config", "user.name", "Test"], {
          cwd: repoDir,
          stdio: "pipe",
        });
        execFileSync("git", ["config", "commit.gpgsign", "false"], {
          cwd: repoDir,
          stdio: "pipe",
        });
        await writeFile(join(repoDir, "README.md"), "hello\n");
        execFileSync("git", ["add", "README.md"], {
          cwd: repoDir,
          stdio: "pipe",
        });
        execFileSync("git", ["commit", "-m", "init"], {
          cwd: repoDir,
          stdio: "pipe",
        });
        execFileSync("git", ["branch", "-M", "main"], {
          cwd: repoDir,
          stdio: "pipe",
        });

        spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
          id: "agent-with-worktree",
          cwd: config.cwd,
          lifecycle: "idle",
          currentModeId: null,
          availableModes: [],
          config: { title: "Worktree agent" },
        }));

        const server = await createAgentMcpServer({
          agentManager,
          agentStorage,
          providerSnapshotManager: createOpenCodeManager().manager,
          paseoHome,
          createPaseoWorktree: createPaseoWorktreeForMcpTest({
            paseoHome,
            broadcasts,
            createdWorkspaceIds,
            scheduledWorkspaceSetupIds,
          }),
          logger,
        });
        const tool = registeredTool(server, "create_agent");
        await tool.handler({
          ...(placement === "nested"
            ? detachedWorktreeWorkspace(repoDir, {
                kind: "branch-off",
                worktreeSlug: "agent-worktree",
                branchName: "feature/agent-worktree",
                baseBranch: "main",
              })
            : {
                cwd: repoDir,
                worktreeName: "agent-worktree",
                branchName: "feature/agent-worktree",
                baseBranch: "main",
              }),
          title: "Worktree agent",
          provider: "codex/gpt-5.4",
          initialPrompt: "Do work",
          background: true,
        });

        expect(broadcasts).toHaveLength(1);
        expect(createdWorkspaceIds).toHaveLength(1);
        expect(broadcasts[0]).toBe(createdWorkspaceIds[0]);
        await vi.waitFor(() => expect(scheduledWorkspaceSetupIds).toEqual(createdWorkspaceIds));
        const agentCwd = z.string().parse(spies.agentManager.createAgent.mock.calls[0]?.[0].cwd);
        const branchName = execFileSync("git", ["branch", "--show-current"], {
          cwd: agentCwd,
          stdio: "pipe",
        })
          .toString()
          .trim();
        expect(branchName).toBe("feature/agent-worktree");
        // The agent is stamped with the freshly created worktree's workspaceId so
        // workspaceId-scoped archive can find and tear it down later.
        expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: expect.stringContaining("agent-worktree"),
          }),
          undefined,
          { workspaceId: createdWorkspaceIds[0] },
        );
      } finally {
        await removeTempDir(tempDir);
      }
    },
  );

  it("creates a create_agent branch-off worktree without invoking the legacy metadata branch rename", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-worktree-name-context-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];
    const workspaceGitService = {
      getSnapshot: vi.fn(async () => {
        throw new Error("agent metadata branch rename should not run");
      }),
    };

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-auto-named-worktree",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Worktree agent" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees"
        >,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedWorktreeWorkspace(repoDir, {
          kind: "branch-off",
          baseBranch: "main",
        }),
        title: "Worktree agent",
        provider: "codex/gpt-5.4",
        initialPrompt: "Fix workspace creation naming",
        background: true,
      });

      const agentCwd = z.string().parse(spies.agentManager.createAgent.mock.calls[0]?.[0].cwd);
      const initialBranch = execFileSync("git", ["branch", "--show-current"], {
        cwd: agentCwd,
        stdio: "pipe",
      })
        .toString()
        .trim();
      expect(initialBranch).not.toBe("");
      expect(initialBranch).not.toBe("main");
      await waitForUnexpectedWorkspaceNamingSideEffects();
      expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
      expect(broadcasts).toHaveLength(1);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("auto-titles and renames an agent-created branch-off worktree from the initial prompt", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-worktree-auto-title-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];
    const createdWorkspaceIds: string[] = [];
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-auto-titled-worktree",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Agent title" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
          createdWorkspaceIds,
          workspaceRecords,
          generateWorkspaceName: async () => ({
            title: "Workspace Auto Title Flow",
            branch: "workspace-auto-title-flow",
          }),
        }),
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedWorktreeWorkspace(repoDir, {
          kind: "branch-off",
          branchName: "feat/placeholder-auto-title",
          baseBranch: "main",
        }),
        title: "Agent title",
        provider: "codex/gpt-5.4",
        initialPrompt: "Build a workspace auto title flow",
        background: true,
      });
      const workspaceId = z.string().parse(createdWorkspaceIds[0]);
      await waitForWorkspaceTitle(workspaceRecords, workspaceId, "Workspace Auto Title Flow");

      const agentCwd = z.string().parse(spies.agentManager.createAgent.mock.calls[0]?.[0].cwd);
      const workspace = workspaceRecords.get(workspaceId);
      const branchName = execFileSync("git", ["branch", "--show-current"], {
        cwd: agentCwd,
        stdio: "pipe",
      })
        .toString()
        .trim();
      const metadata = await readPaseoWorktreeMetadata(agentCwd);

      expect(metadata).toMatchObject({
        version: 2,
        firstAgentBranchAutoName: {
          status: "attempted",
          placeholderBranchName: "feat/placeholder-auto-title",
        },
      });
      expect(branchName).toBe("workspace-auto-title-flow");
      expect(workspace).toMatchObject({
        title: "Workspace Auto Title Flow",
        branch: "workspace-auto-title-flow",
      });
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("keeps a manual workspace title when agent-created worktree naming finishes later", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-worktree-manual-title-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];
    const createdWorkspaceIds: string[] = [];
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-manual-title-worktree",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Agent title" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
          createdWorkspaceIds,
          workspaceRecords,
          generateWorkspaceName: async () => ({
            title: "Generated Manual Race Title",
            branch: "generated-manual-race-title",
          }),
        }),
        workspaceRegistry: {
          get: async (workspaceId) => workspaceRecords.get(workspaceId) ?? null,
          upsert: async (record) => {
            workspaceRecords.set(record.workspaceId, record);
          },
        },
        emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
          broadcasts.push(...workspaceIds);
        },
        logger,
      });
      const createAgentTool = registeredTool(server, "create_agent");
      await createAgentTool.handler({
        ...detachedWorktreeWorkspace(repoDir, {
          kind: "branch-off",
          branchName: "feat/manual-title-placeholder",
          baseBranch: "main",
        }),
        title: "Agent title",
        provider: "codex/gpt-5.4",
        initialPrompt: "Keep the manually renamed workspace title",
        background: true,
      });
      const renameWorkspaceTool = registeredTool(server, "rename_workspace");
      await renameWorkspaceTool.handler({
        workspaceId: createdWorkspaceIds[0],
        title: "Manual Workspace Title",
      });
      const workspaceId = z.string().parse(createdWorkspaceIds[0]);
      await waitForWorkspaceBranch(workspaceRecords, workspaceId, "generated-manual-race-title");

      const agentCwd = z.string().parse(spies.agentManager.createAgent.mock.calls[0]?.[0].cwd);
      const workspace = workspaceRecords.get(workspaceId);
      const branchName = execFileSync("git", ["branch", "--show-current"], {
        cwd: agentCwd,
        stdio: "pipe",
      })
        .toString()
        .trim();

      expect(branchName).toBe("generated-manual-race-title");
      expect(workspace).toMatchObject({
        title: "Manual Workspace Title",
        branch: "generated-manual-race-title",
      });
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("uses create_agent title for the agent while still auto-titling the worktree workspace", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-title-workspace-title-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];
    const createdWorkspaceIds: string[] = [];
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-explicit-title-worktree",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Explicit Agent Title" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
          createdWorkspaceIds,
          workspaceRecords,
          generateWorkspaceName: async () => ({
            title: "Generated Workspace Title",
            branch: "generated-workspace-title",
          }),
        }),
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedWorktreeWorkspace(repoDir, {
          kind: "branch-off",
          branchName: "feat/agent-title-placeholder",
          baseBranch: "main",
        }),
        title: "Explicit Agent Title",
        provider: "codex/gpt-5.4",
        initialPrompt: "Generate the workspace title anyway",
        background: true,
      });
      const workspaceId = z.string().parse(createdWorkspaceIds[0]);
      await waitForWorkspaceTitle(workspaceRecords, workspaceId, "Generated Workspace Title");

      const workspace = workspaceRecords.get(workspaceId);
      expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Explicit Agent Title",
        }),
        undefined,
        { workspaceId },
      );
      expect(workspace).toMatchObject({
        title: "Generated Workspace Title",
        branch: "generated-workspace-title",
      });
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("auto-titles without renaming a create_agent checkout worktree from the initial prompt", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-checkout-name-context-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];
    const createdWorkspaceIds: string[] = [];
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();
    let generateCalls = 0;
    const workspaceGitService = {
      getSnapshot: vi.fn(async () => {
        throw new Error("agent metadata branch rename should not run");
      }),
    };

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-M", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["checkout", "-b", "existing-feature"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "feature.txt"), "feature\n");
      execFileSync("git", ["add", "feature.txt"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "feature"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["checkout", "main"], {
        cwd: repoDir,
        stdio: "pipe",
      });

      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-checkout-worktree",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Checkout agent" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
          createdWorkspaceIds,
          workspaceRecords,
          generateWorkspaceName: async () => {
            generateCalls += 1;
            return {
              title: "Generated Checkout Workspace Title",
              branch: "generated-checkout-workspace-title",
            };
          },
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "getSnapshot" | "listWorktrees"
        >,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedWorktreeWorkspace(repoDir, {
          kind: "checkout-branch",
          branch: "existing-feature",
        }),
        title: "Checkout agent",
        provider: "codex/gpt-5.4",
        initialPrompt: "Rename this checkout from the prompt",
        background: true,
      });

      const agentCwd = z.string().parse(spies.agentManager.createAgent.mock.calls[0]?.[0].cwd);
      const workspaceId = z.string().parse(createdWorkspaceIds[0]);
      await waitForWorkspaceTitle(
        workspaceRecords,
        workspaceId,
        "Generated Checkout Workspace Title",
      );
      expect(
        execFileSync("git", ["branch", "--show-current"], {
          cwd: agentCwd,
          stdio: "pipe",
        })
          .toString()
          .trim(),
      ).toBe("existing-feature");
      expect(workspaceRecords.get(workspaceId)).toMatchObject({
        title: "Generated Checkout Workspace Title",
        branch: "existing-feature",
      });
      expect(await readPaseoWorktreeMetadata(agentCwd)).toMatchObject({
        version: 1,
        baseRefName: "main",
      });
      expect(generateCalls).toBe(1);
      expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
      expect(broadcasts).toEqual([workspaceId, workspaceId]);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("passes create_agent GitHub PR worktrees through workspace creation without metadata branch rename", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const scheduledWorkspaceSetupIds: string[] = [];
    const createPaseoWorktree = vi.fn(
      async (
        input: CreatePaseoWorktreeInput,
        options?: Parameters<CreatePaseoWorktreeWorkflowFn>[1],
      ) => ({
        worktree: {
          branchName: "pr-123",
          worktreePath: "/tmp/worktrees/pr-123",
        },
        intent: {
          kind: "checkout-github-pr" as const,
          githubPrNumber: input.githubPrNumber ?? 123,
          headRef: "pr-123",
          baseRefName: "main",
        },
        workspace: {
          workspaceId: "ws-pr-123",
          projectId: REPO_CWD,
          cwd: "/tmp/worktrees/pr-123",
          kind: "worktree" as const,
          displayName: "pr-123",
          createdAt: "2026-04-30T00:00:00.000Z",
          updatedAt: "2026-04-30T00:00:00.000Z",
          archivedAt: null,
        },
        repoRoot: REPO_CWD,
        created: true,
        ...(options?.deferSetup
          ? {
              startSetup: () => {
                scheduledWorkspaceSetupIds.push("ws-pr-123");
              },
            }
          : {}),
      }),
    );
    const workspaceGitService = {
      getSnapshot: vi.fn(async () => {
        throw new Error("agent metadata branch rename should not run");
      }),
    };
    spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
      id: "agent-pr-worktree",
      cwd: config.cwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "PR agent" },
    }));

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      createPaseoWorktree,
      workspaceGitService: workspaceGitService as unknown as Pick<
        WorkspaceGitService,
        "getSnapshot" | "listWorktrees"
      >,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedWorktreeWorkspace(REPO_CWD, {
        kind: "checkout-pr",
        githubPrNumber: 123,
      }),
      title: "PR agent",
      provider: "codex/gpt-5.4",
      initialPrompt: "Rename this PR branch from prompt",
      background: true,
    });

    expect(createPaseoWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        githubPrNumber: 123,
        firstAgentContext: { prompt: "Rename this PR branch from prompt" },
      }),
      expect.objectContaining({
        deferSetup: true,
      }),
    );
    expect(scheduledWorkspaceSetupIds).toEqual(["ws-pr-123"]);
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/tmp/worktrees/pr-123" }),
      undefined,
      { workspaceId: "ws-pr-123" },
    );
    await waitForUnexpectedWorkspaceNamingSideEffects();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
  });
});

const HELD_TURN_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

interface HeldTurnOptions {
  finishDuringSteer?: boolean;
  rejectSteer?: boolean;
  steerResult?: "accepted" | "unavailable";
  /** Run the whole turn before the turn-start request returns. */
  finishTurnsDuringStart?: boolean;
}

/**
 * Provider session that records every prompt it receives. With `holdTurns`, a started
 * turn stays running until `finishTurn()` so a caller's bounded wait can run out first.
 */
class HeldTurnAgentSession implements AgentSession {
  readonly capabilities = HELD_TURN_CAPABILITIES;
  readonly id = randomUUID();
  readonly prompts: string[] = [];
  readonly steeredPrompts: AgentPromptInput[] = [];
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly permissions = new Map<string, AgentPermissionRequest>();
  private activeTurnId: string | null = null;
  private turnStartGate: Promise<void> | null = null;
  private nextStartError: Error | null = null;

  constructor(
    readonly provider: AgentProvider,
    private readonly holdTurns: boolean,
    private readonly options: HeldTurnOptions = {},
  ) {}

  /** Hold the next turn's acknowledgment, as a provider awaiting its turn-start request does. */
  holdTurnStart(): () => void {
    let release!: () => void;
    this.turnStartGate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  rejectNextTurnStart(error: Error): void {
    this.nextStartError = error;
  }

  tryHandleOutOfBand(prompt: AgentPromptInput) {
    return prompt === "/side-command" ? { run: async () => {} } : null;
  }

  async steerActiveTurn(prompt: AgentPromptInput) {
    const status = this.options.steerResult ?? "unavailable";
    if (status === "accepted") this.steeredPrompts.push(prompt);
    if (status === "accepted" && this.options.finishDuringSteer) this.finishTurn();
    if (this.options.rejectSteer) throw new Error("Steer rejected");
    return { status };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
    await this.turnStartGate;
    if (this.nextStartError) {
      const error = this.nextStartError;
      this.nextStartError = null;
      throw error;
    }
    const turnId = randomUUID();
    if (this.options.finishTurnsDuringStart) {
      // The whole turn runs before the turn-start request returns, as a provider whose
      // start acknowledgment arrives together with the turn's completion does.
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }
    this.activeTurnId = turnId;
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text: typeof prompt === "string" ? prompt : JSON.stringify(prompt),
        messageId: randomUUID(),
      },
    });
    setTimeout(() => {
      if (this.activeTurnId !== turnId) return;
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      if (!this.holdTurns && this.activeTurnId === turnId) {
        this.finishTurn();
      }
    }, 0);
    return { turnId };
  }

  finishTurn(finalText?: string): void {
    const turnId = this.activeTurnId;
    if (!turnId) {
      throw new Error("No held turn to finish");
    }
    this.activeTurnId = null;
    if (finalText)
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: finalText },
      });
    this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
  }

  failTurn(error: string): void {
    const turnId = this.activeTurnId;
    if (!turnId) throw new Error("No held turn to fail");
    this.activeTurnId = null;
    this.pushEvent({ type: "turn_failed", provider: this.provider, error, turnId });
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: null,
      modeId: null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  requestPermission(id: string): void {
    const request: AgentPermissionRequest = {
      id,
      name: "Write",
      kind: "tool",
      input: { path: id },
    };
    this.permissions.set(id, request);
    this.pushEvent({ type: "permission_requested", provider: this.provider, request });
  }

  getPendingPermissions() {
    return [...this.permissions.values()];
  }

  async respondToPermission(requestId: string): Promise<void> {
    this.permissions.delete(requestId);
    this.pushEvent({ type: "permission_resolved", provider: this.provider, requestId });
  }

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    if (!turnId) {
      return;
    }
    this.activeTurnId = null;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      reason: "interrupted",
      turnId,
    });
  }

  async close(): Promise<void> {}
}

class HeldTurnAgentClient implements AgentClient {
  readonly capabilities = HELD_TURN_CAPABILITIES;
  readonly sessions: HeldTurnAgentSession[] = [];

  constructor(
    readonly provider: AgentProvider,
    private readonly holdTurns: boolean,
    private readonly options: HeldTurnOptions = {},
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new HeldTurnAgentSession(this.provider, this.holdTurns, this.options);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    return await this.createSession();
  }
}

describe("send_agent_prompt MCP tool", () => {
  it.each([
    { agentScoped: true, behavior: undefined, available: true, steered: true },
    { agentScoped: true, behavior: "interrupt", available: true, steered: false },
    { agentScoped: true, behavior: "steer", available: true, steered: true },
    { agentScoped: false, behavior: undefined, available: true, steered: false },
    { agentScoped: false, behavior: "steer", available: true, steered: true },
    { agentScoped: true, behavior: undefined, available: false, steered: false },
  ] as const)(
    "dispatches behavior $behavior for agent-scoped=$agentScoped, steering available=$available",
    async ({ agentScoped, behavior, available, steered }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true, {
        steerResult: available ? "accepted" : "unavailable",
      });
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: agentScoped ? parent.id : undefined,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Original work",
          notifyOnFinish: false,
        });
        const originalTurn = manager.getAgent(child.id)!.activeTurnId;
        const response = await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "New message",
          notifyOnFinish: false,
          ...(behavior ? { activeTurnBehavior: behavior } : {}),
        });
        expect(response.structuredContent).toMatchObject({
          success: true,
          ...(agentScoped
            ? { deliveryStatus: "queued" }
            : { disposition: steered ? "steered" : "turn_started" }),
        });
        expect(client.sessions[1]!.prompts).toHaveLength(steered ? 1 : 2);
        expect(client.sessions[1]!.steeredPrompts).toHaveLength(steered ? 1 : 0);
        expect(manager.getAgent(child.id)!.activeTurnId === originalTurn).toBe(steered);
      } finally {
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it.each([
    { rejected: false, priorNotification: false },
    { rejected: true, priorNotification: false },
    { rejected: false, priorNotification: true },
  ])(
    "buffers completion until steer acknowledgement (rejected: $rejected, prior notification: $priorNotification)",
    async ({ rejected, priorNotification }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true, {
        steerResult: "accepted",
        finishDuringSteer: true,
        rejectSteer: rejected,
      });
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      let mcpClient: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcpClient = await connectInMemoryMcpClient(server);
        const send = (input: Record<string, unknown>) =>
          sendMcpAndAwaitDispatch(mcpClient!, server, input);
        await send({
          agentId: child.id,
          prompt: "Original work",
          notifyOnFinish: priorNotification,
        });
        const sending = send({
          agentId: child.id,
          prompt: "New message",
          notifyOnFinish: true,
        });
        if (rejected) {
          await expect(sending).rejects.toThrow("Steer rejected");
          // Flush asynchronous notification work before checking that a rejected
          // dispatch did not notify. Then prove a later successful send still can.
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(client.sessions[0]!.prompts).toHaveLength(0);
          await send({
            agentId: child.id,
            prompt: "Retry after rejection",
          });
          client.sessions[1]!.finishTurn();
        } else {
          const response = await sending;
          expect(response.structuredContent).toMatchObject({
            success: true,
            deliveryStatus: "queued",
          });
        }
        await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1));
        expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
          source: { kind: "agent-notification", agentId: child.id, event: "finished" },
        });
      } finally {
        await mcpClient?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it.each([false, true])(
    "preserves the original notification after rejection (completion during send: %s)",
    async (finishDuringSteer) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true, {
        steerResult: "accepted",
        finishDuringSteer,
        rejectSteer: true,
      });
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      let mcpClient: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          {
            workspaceId: "wks_parent",
          },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          {
            workspaceId: "wks_parent",
          },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcpClient = await connectInMemoryMcpClient(server);
        const send = (input: Record<string, unknown>) =>
          sendMcpAndAwaitDispatch(mcpClient!, server, input);
        await send({
          agentId: child.id,
          prompt: "Original work",
          notifyOnFinish: true,
        });
        const sending = send({
          agentId: child.id,
          prompt: "New message",
          notifyOnFinish: true,
        });
        await expect(sending).rejects.toThrow("Steer rejected");
        if (!finishDuringSteer) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(client.sessions[0]!.prompts).toHaveLength(0);
          client.sessions[1]!.finishTurn();
        }
        await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1));
        expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
          source: { kind: "agent-notification", agentId: child.id, event: "finished" },
        });
      } finally {
        await mcpClient?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it.each([
    [false, true],
    [true, false],
    [false, false],
    [true, true],
  ])(
    "overlapping follow-ups notify once (first accepted: %s, second accepted: %s)",
    async (firstAccepted, secondAccepted) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true, {
        steerResult: "accepted",
        finishDuringSteer: false,
        rejectSteer: true,
      });
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      let mcpClient: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          {
            workspaceId: "wks_parent",
          },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          {
            workspaceId: "wks_parent",
          },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcpClient = await connectInMemoryMcpClient(server);
        const send = (input: Record<string, unknown>) =>
          sendMcpAndAwaitDispatch(mcpClient!, server, input);
        await send({
          agentId: child.id,
          prompt: "Original work",
          notifyOnFinish: true,
        });
        let firstResolve!: (result: PromptDispatchDisposition | false) => void;
        let secondResolve!: (result: PromptDispatchDisposition | false) => void;
        const first = new Promise<PromptDispatchDisposition | false>((resolve) => {
          firstResolve = resolve;
        });
        const second = new Promise<PromptDispatchDisposition | false>((resolve) => {
          secondResolve = resolve;
        });
        for (const dispatchResult of [first, second]) {
          const registration = await serverSubscriptions
            .get(server)!
            .register({ childAgentId: child.id, callerAgentId: parent.id }, true);
          void dispatchResult.then((result) => {
            if (result) registration.accept();
            else void registration.reject();
            return undefined;
          });
        }
        firstResolve(firstAccepted ? "steered" : false);
        await first;
        secondResolve(secondAccepted ? "steered" : false);
        await second;
        client.sessions[1]!.finishTurn();
        await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(client.sessions[0]!.prompts).toHaveLength(1);
        expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
          source: { kind: "agent-notification", agentId: child.id, event: "finished" },
        });
      } finally {
        await mcpClient?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  const logger = createTestLogger();

  const existingCwd = process.cwd();

  it("defaults agent-scoped prompts to background finish notifications", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "running",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "send_agent_prompt");
    const parsed = await tool.inputSchema.safeParseAsync({
      agentId: "child-agent",
      prompt: "Follow up",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected caller send_agent_prompt input to parse");
    }
    expect(parsed.data).toMatchObject({
      notifyOnFinish: true,
    });

    const response = await tool.handler(parsed.data as Record<string, unknown>);

    expect(response.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
    await serverDeliveries
      .get(server)!
      .waitForDispatch("child-agent", new AbortController().signal);
    expect(serverSubscriptionRecords.get(server)!.size).toBe(1);
    expect(response.structuredContent.guidance).toContain("You will get notified");
  });

  it("acknowledges top-level prompts without a completion wait", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    const tool = registeredTool(server, "send_agent_prompt");
    const parsed = await tool.inputSchema.safeParseAsync({
      agentId: "child-agent",
      prompt: "Follow up",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected top-level send_agent_prompt input to parse");
    }
    expect(parsed.data).toMatchObject({
      notifyOnFinish: false,
    });

    await tool.handler(parsed.data as Record<string, unknown>);

    expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
    expect(spies.agentManager.waitForAgentEvent).not.toHaveBeenCalled();
  });

  it("allows agent-scoped callers to opt out of finish notifications", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "send_agent_prompt");
    await invokeToolWithParsedInput(tool, {
      agentId: "child-agent",
      prompt: "Follow up",
      notifyOnFinish: false,
    });

    expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
    expect(spies.agentManager.waitForAgentEvent).not.toHaveBeenCalled();
  });

  it.each([
    { immediateFinish: false, failure: false },
    { immediateFinish: true, failure: false },
    { immediateFinish: false, failure: true },
  ])(
    "notifies the retry outcome rather than the prior failed turn (immediate: $immediateFinish, failure: $failure)",
    async ({ immediateFinish, failure }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-retry-notification-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const agentManager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      try {
        const parent = await agentManager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await agentManager.createAgent(
          { provider: "codex", cwd: existingCwd, title: "Retry child" },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Old task",
          notifyOnFinish: false,
        });
        childClient.sessions[0]!.failTurn("Old task failed");
        await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("error"));
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (
              immediateFinish &&
              event.type === "agent_state" &&
              event.agent.lifecycle === "running"
            ) {
              childClient.sessions[0]!.finishTurn("Retry done");
            }
          },
          { agentId: child.id, replayState: false },
        );
        const response = await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Retry now",
        });
        unsubscribe();
        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
        });
        if (!immediateFinish) {
          expect(response.structuredContent.deliveryStatus).toBe("queued");
          if (failure) childClient.sessions[0]!.failTurn("Retry failed");
          else childClient.sessions[0]!.finishTurn("Retry done");
        }
        await vi.waitFor(() => {
          expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
          expect(parentClient.sessions[0]!.prompts[0]).toContain(
            `Agent ${child.id} (Retry child) ${failure ? "errored" : "finished"}.`,
          );
          expect(parentClient.sessions[0]!.prompts[0]).not.toContain("Old task failed");
        });
        await vi.waitFor(() => expect(agentManager.getAgent(parent.id)?.lifecycle).toBe("idle"));
        expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it.each(["out_of_band", "out_of_band_interrupt", "startup_failure"] as const)(
    "preserves %s dispatch notification semantics",
    async (scenario) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-dispatch-notification-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const agentManager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      try {
        const parent = await agentManager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await agentManager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Ongoing task",
          notifyOnFinish: false,
        });
        if (scenario !== "startup_failure") {
          const response = await invokeToolWithParsedInput(tool, {
            agentId: child.id,
            prompt: "/side-command",
            activeTurnBehavior: scenario === "out_of_band_interrupt" ? "interrupt" : "steer",
          });
          expect(response.structuredContent).toMatchObject({
            success: true,
            deliveryStatus: "queued",
          });
          expect(childClient.sessions[0]!.prompts).toHaveLength(1);
          expect(parseAgentMessage(childClient.sessions[0]!.prompts[0])).toMatchObject({
            source: { kind: "agent-message", agentId: parent.id },
            text: "Ongoing task",
          });
          expect(parentClient.sessions[0]!.prompts).toHaveLength(0);
          childClient.sessions[0]!.finishTurn("Ongoing task done");
          await vi.waitFor(() => {
            expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
            expect(parentClient.sessions[0]!.prompts[0]).toContain("finished.");
          });
        } else {
          childClient.sessions[0]!.rejectNextTurnStart(new Error("Requested turn could not start"));
          await expect(
            invokeToolWithParsedInput(tool, { agentId: child.id, prompt: "Replacement task" }),
          ).rejects.toThrow("Requested turn could not start");
          // A later real turn must not inherit a subscription from the rejected dispatch.
          await invokeToolWithParsedInput(tool, {
            agentId: child.id,
            prompt: "Recovery",
            notifyOnFinish: false,
          });
          childClient.sessions[0]!.finishTurn("Recovered");
          await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("idle"));
          expect(parentClient.sessions[0]!.prompts).toHaveLength(0);
        }
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it("acknowledges a pending agent-scoped turn and notifies its completion", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-blocking-send-timeout-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "send_agent_prompt");

      const pending = invokeToolWithParsedInput(tool, {
        agentId: child.id,
        prompt: "Follow up",
      });
      const response = await pending;
      expect(response.structuredContent).toMatchObject({
        deliveryStatus: "queued",
        guidance: expect.stringContaining("You will get notified"),
      });
      expect(response.structuredContent).not.toHaveProperty("lastMessage");

      childClient.sessions[0]!.finishTurn();

      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      vi.useRealTimers();
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("notifies the caller once when it prompts a created child that is still running", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-send-running-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      const created = await invokeToolWithParsedInput(registeredTool(server, "create_agent"), {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        title: "Busy Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Run a long command",
      });
      const childId = z.object({ agentId: z.string() }).parse(created.structuredContent).agentId;
      await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("running"));

      const sent = await invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
        agentId: childId,
        prompt: "Stop and reply instead",
      });
      expect(sent.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
      });
      const childSession = childClient.sessions[0]!;
      await vi.waitFor(() => expect(childSession.prompts).toHaveLength(2));

      expect(parentClient.sessions[0]!.prompts).toHaveLength(0);
      childSession.finishTurn();

      function finishNotifications() {
        return (parentClient.sessions[0]?.prompts ?? []).filter((prompt) =>
          prompt.includes(`Agent ${childId} (Busy Child) finished.`),
        );
      }
      await vi.waitFor(() => expect(finishNotifications()).not.toHaveLength(0));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(finishNotifications()).toHaveLength(1);
      expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      expect(parseAgentMessage(parentClient.sessions[0]!.prompts[0])).toMatchObject({
        source: { kind: "agent-notification", agentId: childId, event: "finished" },
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("reports queue admission before the background prompt starts", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-background-send-status-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "send_agent_prompt");
      const childSession = childClient.sessions[0]!;
      const acknowledgeTurnStart = childSession.holdTurnStart();

      const pending = invokeToolWithParsedInput(tool, {
        agentId: child.id,
        prompt: "Follow up",
      });
      await vi.waitFor(() => expect(childSession.prompts).toHaveLength(1));
      expect(parseAgentMessage(childSession.prompts[0])).toEqual({
        id: expect.any(String),
        source: { kind: "agent-message", agentId: parent.id },
        text: "Follow up",
      });
      acknowledgeTurnStart();
      const response = await pending;

      expect(response.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
      expect(agentManager.getAgent(child.id)?.lifecycle).toBe("running");

      childSession.finishTurn();
      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("accepts a background turn completed as the manager publishes its start", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-fast-background-send-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      let finished = false;
      const unsubscribe = agentManager.subscribe(
        (event) => {
          if (
            !finished &&
            event.type === "agent_state" &&
            event.agent.id === child.id &&
            event.agent.lifecycle === "running"
          ) {
            finished = true;
            childClient.sessions[0]!.finishTurn();
          }
        },
        { agentId: child.id, replayState: false },
      );

      const response = await invokeToolWithParsedInput(
        registeredTool(server, "send_agent_prompt"),
        {
          agentId: child.id,
          prompt: "Fast reply",
        },
      );
      unsubscribe();
      expect(response.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
      });
      await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("idle"));
      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("refuses send_agent_prompt when the target thread is archived in an active workspace without registering a finish subscription", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const registerSubscription = vi.fn();
    const enqueue = vi.fn();
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue({
      id: "archived-worker",
      workspaceId: "wks_active",
      archivedAt: "2026-12-01T01:00:00.000Z",
    } as StoredAgentRecord);

    const workspaceRegistry = {
      get: vi.fn(async (id: string) =>
        id === "wks_active"
          ? createPersistedWorkspaceRecord({
              workspaceId: "wks_active",
              projectId: "prj_active",
              cwd: process.cwd(),
              kind: "directory",
              displayName: "Active",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            })
          : null,
      ),
    } as unknown as WorkspaceRegistry;

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      workspaceRegistry,
      agentMessages: () => ({ enqueue }) as unknown as AgentMessageDelivery,
      finishSubscriptions: () =>
        ({ register: registerSubscription }) as unknown as FinishSubscriptions,
      callerAgentId: "caller-coordinator",
      logger,
    });

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
        agentId: "archived-worker",
        prompt: "Follow up on task",
      }),
    ).rejects.toMatchObject({ code: "agent_archived" });
    expect(registerSubscription).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("send_agent_prompt MCP tool to an OMP child", () => {
  const logger = createTestLogger();

  const existingCwd = process.cwd();

  async function setupOmpChild() {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-omp-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const omp = new FakeOmp();
    const agentManager = new AgentManager({
      clients: {
        claude: parentClient,
        omp: new OmpAgentClient({
          logger,
          runtime: omp,
          noTurnScheduler: { waitForSettle: async () => {} },
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    const parent = await agentManager.createAgent(
      { provider: "claude", cwd: existingCwd },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const child = await agentManager.createAgent(
      { provider: "omp", cwd: existingCwd, title: "OMP child" },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage: storage,
      callerAgentId: parent.id,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    return {
      agentManager,
      storage,
      workdir,
      parentClient,
      ompSession: omp.latestSession(),
      childId: child.id,
      tool: registeredTool(server, "send_agent_prompt"),
    };
  }

  async function expectOneFinishNotification(
    agentManager: AgentManager,
    parentClient: HeldTurnAgentClient,
    childId: string,
  ) {
    await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("idle"));
    await vi.waitFor(() => {
      expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      expect(parentClient.sessions[0]!.prompts[0]).toContain(
        `Agent ${childId} (OMP child) finished.`,
      );
    });
  }

  it.each([
    { command: "follow-up", streamingBehavior: "followUp" },
    { command: "steer", streamingBehavior: "steer" },
  ] as const)(
    "delivers /$command into a turn OMP started on its own, without aborting it",
    async ({ command, streamingBehavior }) => {
      const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
        await setupOmpChild();
      try {
        ompSession.beginTurn();
        ompSession.streamAssistantText("background job finished, working on it");
        await vi.waitFor(() => {
          expect(agentManager.getAgent(childId)?.activeTurnId).toMatch(/^autonomous-/);
        });

        const response = await invokeToolWithParsedInput(tool, {
          agentId: childId,
          prompt: `/${command} then summarize the logs`,
        });

        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
          status: "running",
        });
        await vi.waitFor(() => {
          expect(ompSession.prompts).toEqual([
            { message: "then summarize the logs", imageCount: 0, streamingBehavior },
          ]);
        });
        expect(ompSession.abortRequested).toBe(false);
        expect(agentManager.getAgent(childId)?.lifecycle).toBe("running");

        ompSession.finishTurn();
        await expectOneFinishNotification(agentManager, parentClient, childId);
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it.each(["before ack", "after ack"])(
    "reports an idle follow-up rejected %s and notifies its parent",
    async (order) => {
      const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
        await setupOmpChild();
      try {
        ompSession.promptAck = { requestId: "follow-up-rejected" };
        const rejection = {
          type: "prompt_result",
          id: "follow-up-rejected",
          agentInvoked: false,
          status: "error",
          sessionSettled: true,
          error: { message: "Provider rejected the follow-up", retryable: false },
        } as const;
        const promptStarted = ompSession.nextPrompt();
        const response = invokeToolWithParsedInput(tool, {
          agentId: childId,
          prompt: "/follow-up check the build",
        });
        await promptStarted;
        if (order === "before ack") ompSession.emit(rejection);
        await response;
        if (order === "after ack") ompSession.emit(rejection);
        await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("error"));
        expect(agentManager.getAgent(childId)?.lastError).toContain(
          "Provider rejected the follow-up",
        );
        await vi.waitFor(() => expect(parentClient.sessions[0]!.prompts).toHaveLength(1));
        expect(parentClient.sessions[0]!.prompts[0]).toContain(
          `Agent ${childId} (OMP child) errored.`,
        );
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it("lets an idle child start a run with the follow-up", async () => {
    const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
      await setupOmpChild();
    try {
      const response = await invokeToolWithParsedInput(tool, {
        agentId: childId,
        prompt: "/follow-up check the build",
      });

      expect(response.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
        status: "idle",
      });
      await vi.waitFor(() => {
        expect(ompSession.prompts).toEqual([
          { message: "check the build", imageCount: 0, streamingBehavior: "followUp" },
        ]);
      });

      ompSession.beginTurn();
      ompSession.streamAssistantText("Build is green");
      await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("running"));
      ompSession.finishTurn();
      await expectOneFinishNotification(agentManager, parentClient, childId);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });
});

describe("update_agent MCP tool", () => {
  const logger = createTestLogger();

  it("does not register the replaced feature-specific MCP tool", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    expect(lookupTool(server, "set_agent_feature")).toBeUndefined();
  });

  it("updates runtime settings before metadata", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");
    const input = {
      agentId: "agent-1",
      name: "Updated agent",
      labels: { role: "worker" },
      settings: {
        modeId: "full-access",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        features: { fast_mode: true },
      },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    const response = await tool.handler(input);

    expect(spies.agentManager.setAgentMode).toHaveBeenCalledWith("agent-1", "full-access");
    expect(spies.agentManager.setAgentModel).toHaveBeenCalledWith("agent-1", "gpt-5.4");
    expect(spies.agentManager.setAgentThinkingOption).toHaveBeenCalledWith("agent-1", "high");
    expect(spies.agentManager.setAgentFeature).toHaveBeenCalledWith("agent-1", "fast_mode", true);
    expect(spies.agentManager.updateAgentMetadata).toHaveBeenCalledWith("agent-1", {
      title: "Updated agent",
      labels: { role: "worker" },
    });
    expect(response.structuredContent).toEqual({ success: true });
  });

  it("reports success for a no-op update with neither metadata nor settings", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");

    const response = await tool.handler({ agentId: "agent-1" });

    expect(response.structuredContent).toEqual({ success: true });
    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentMode).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentModel).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentThinkingOption).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentFeature).not.toHaveBeenCalled();
  });

  it("does not update metadata when runtime settings fail", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.setAgentFeature.mockRejectedValue(new Error("unsupported feature"));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");

    await expect(
      tool.handler({
        agentId: "agent-1",
        name: "Should not persist",
        labels: { role: "worker" },
        settings: { features: { fast_mode: true } },
      }),
    ).rejects.toThrow("unsupported feature");

    // The trust-hold check reads the target's record; nothing is written.
    expect(spies.agentStorage.upsert).not.toHaveBeenCalled();
    expect(spies.agentStorage.setTitle).not.toHaveBeenCalled();
    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
  });
});

describe("preset fence (#360)", () => {
  const workerPreset = { id: "worker-preset", name: "Worker", provider: "codex", model: "gpt-5.4" };
  const worker = workerPreset;
  const supervisor = {
    id: "supervisor",
    labels: {},
    config: {
      provider: "codex",
      cwd: REPO_CWD,
      profileLaunch: {
        profile: { id: "team", name: "Team", provider: "codex", workerProfileId: worker.id },
        worker,
      },
    },
  } as unknown as ManagedAgent;
  const thread = (id: string, labels: Record<string, string>) =>
    ({ id, labels, config: { provider: "codex", cwd: REPO_CWD } }) as unknown as ManagedAgent;
  const agents: Record<string, ManagedAgent> = {
    supervisor,
    child: thread("child", { "paseo.parent-agent-id": "supervisor" }),
    lead: thread("lead", { "paseo.lead-requested-by": "supervisor" }),
    other: thread("other", {}),
  };

  it("enforces team membership and prevents team workers from delegating", async () => {
    const team = {
      ...supervisor,
      config: {
        ...supervisor.config,
        profileLaunch: {
          profile: supervisor.config.profileLaunch!.profile,
          workers: [worker, { ...worker, id: "review" }],
        },
      },
    };
    const child = agents.child!;
    const movedWorker = {
      ...child,
      id: "moved-worker",
      labels: {},
      workerGovernance: {
        supervisorAgentId: team.id,
        serverId: "host",
        workerProfileId: worker.id,
      },
    };
    const lookup = {
      getAgent: (id: string) => (id === team.id ? team : agents[id]),
      getStored: async (id: string) => (id === movedWorker.id ? movedWorker : null),
      logger: createTestLogger(),
    };
    const cases: Array<[string, PresetFencePath, PresetFenceRequest, string | null]> = [
      [team.id, "create_agent", { kind: "launch", profileId: worker.id }, null],
      [
        movedWorker.id,
        "create_agent",
        { kind: "launch", profileId: "outside" },
        "team-worker-launch",
      ],
      [team.id, "create_agent", { kind: "launch", profileId: "review" }, null],
      [team.id, "create_agent", { kind: "launch", profileId: null }, "preset-required"],
      [team.id, "create_agent", { kind: "launch", profileId: "outside" }, "preset-required"],
      [
        team.id,
        "create_agent",
        { kind: "launch", profileId: worker.id, detached: true },
        "detached",
      ],
      [
        team.id,
        "remote_create_agent",
        { kind: "launch", profileId: worker.id },
        "team-local-dispatch",
      ],
      [
        team.id,
        "session_create_agent",
        { kind: "launch", profileId: worker.id },
        "team-local-dispatch",
      ],
      [child.id, "create_agent", { kind: "launch", profileId: "review" }, "team-worker-launch"],
      [child.id, "create_agent", { kind: "launch", profileId: worker.id }, "team-worker-launch"],
      [
        child.id,
        "set_agent_mode",
        { kind: "change", targetAgentId: child.id, mode: true },
        "mode-change",
      ],
      [
        child.id,
        "update_agent",
        { kind: "change", targetAgentId: child.id, labels: { "paseo.parent-agent-id": "" } },
        "governance-label",
      ],
      [
        child.id,
        "switch_agent_profile",
        { kind: "change", targetAgentId: child.id, settings: true },
        "settings-change",
      ],
    ];
    for (const [callerId, path, request, code] of cases) {
      const decision = checkPresetFence(lookup, path, callerId, request);
      if (code) await expect(decision).rejects.toMatchObject({ code });
      else await expect(decision).resolves.toBeUndefined();
    }
  });

  it("refuses team launches on a governance read failure and keeps the legacy fence in report mode", async () => {
    const withLaunch = (id: string, profileLaunch: object) =>
      ({ ...supervisor, id, config: { ...supervisor.config, profileLaunch } }) as ManagedAgent;
    const profile = { id: "lead", name: "Lead", provider: "codex" };
    const linked = withLaunch("linked-team", { profile, workers: [worker] });
    // No links, saved as an linked list or not saved at all: the thread chooses freely.
    const free = [
      withLaunch("empty-links", { profile: { ...profile, workerProfileIds: [] }, workers: [] }),
      withLaunch("absent-links", { profile }),
    ];
    const off = withLaunch("delegation-off", {
      profile: { ...profile, delegation: "off" },
      workers: [],
    });
    const extra = Object.fromEntries([linked, off, ...free].map((agent) => [agent.id, agent]));
    const lookup = {
      getAgent: (id: string) => extra[id] ?? agents[id],
      getStored: async () => {
        throw new Error("Storage unavailable");
      },
      logger: createTestLogger(),
    };
    const launch = { kind: "launch" as const, profileId: worker.id };
    await expect(checkPresetFence(lookup, "create_agent", linked.id, launch)).rejects.toMatchObject(
      {
        code: "worker-governance-unavailable",
      },
    );
    await expect(
      checkPresetFence(lookup, "create_agent", agents.child!.id, launch),
    ).resolves.toBeUndefined();
    const moved = thread("detached-team-worker", {});
    const movedLookup = {
      ...lookup,
      getAgent: (id: string) => (id === moved.id ? moved : lookup.getAgent(id)),
      getCached: (id: string) =>
        id === moved.id
          ? {
              ...moved,
              workerGovernance: {
                supervisorAgentId: supervisor.id,
                serverId: "host",
                workerProfileId: worker.id,
              },
            }
          : null,
    };
    await expect(
      checkPresetFence(movedLookup, "create_agent", moved.id, launch),
    ).rejects.toMatchObject({ code: "worker-governance-unavailable" });
    const stored = { ...lookup, getStored: async () => null };
    for (const path of ["create_agent", "remote_create_agent", "session_create_agent"] as const) {
      await expect(checkPresetFence(stored, path, off.id, launch)).rejects.toMatchObject({
        code: "delegation-disabled",
      });
      for (const chooser of free) {
        for (const profileId of [worker.id, "any-other-profile", null]) {
          await expect(
            checkPresetFence(stored, path, chooser.id, { kind: "launch", profileId }),
          ).resolves.toBeUndefined();
        }
      }
    }
  });

  it("allows owner switches and refuses agent-attributed switches targeting a governed supervisor", async () => {
    const lookup = { getAgent: (id: string) => agents[id], logger: createTestLogger() };
    const request = { kind: "change", targetAgentId: supervisor.id, settings: true } as const;
    for (const path of ["switch_agent_profile", "session_switch_agent_profile"] as const) {
      for (const caller of [supervisor, agents.child!, agents.other!]) {
        await expect(checkPresetFence(lookup, path, caller.id, request)).rejects.toMatchObject({
          code: "supervisor-profile-switch",
        });
      }
      await expect(checkPresetFence(lookup, path, undefined, request)).resolves.toBeUndefined();
    }
    await expect(
      checkPresetFence(lookup, "update_agent", supervisor.id, request),
    ).resolves.toBeUndefined();
  });

  it("traces legacy workers through the daemon-set creator before editable labels", async () => {
    const caller = {
      ...agents.child!,
      createdByAgentId: supervisor.id,
      labels: { "paseo.parent-agent-id": "other" },
    };
    const lookup = { getAgent: (id: string) => agents[id] };
    expect(await governingSupervisor(caller, lookup)).toMatchObject({
      kind: "supervisor",
      supervisor,
    });
    expect(await governingSupervisor(agents.child!, lookup)).toMatchObject({
      kind: "supervisor",
      supervisor,
    });
  });

  it("decides each path for a supervisor's own threads and launches", () => {
    const cases: Array<[ManagedAgent | null, PresetFenceRequest, string | null]> = [
      [null, { kind: "launch", profileId: worker.id }, null],
      [null, { kind: "launch", profileId: "other-preset" }, "preset-required"],
      [null, { kind: "launch", profileId: null }, "preset-required"],
      [null, { kind: "launch", profileId: worker.id, detached: true }, "detached"],
      [
        agents.child!,
        { kind: "change", targetAgentId: "child", settings: true },
        "settings-change",
      ],
      [
        agents.child!,
        { kind: "change", targetAgentId: "child", labels: { "paseo.parent-agent-id": "" } },
        "governance-label",
      ],
      [agents.lead!, { kind: "change", targetAgentId: "lead", settings: true }, "settings-change"],
      [agents.child!, { kind: "change", targetAgentId: "child", labels: { role: "x" } }, null],
      [agents.other!, { kind: "change", targetAgentId: "other", settings: true }, null],
    ];
    for (const [target, request, reason] of cases)
      expect(presetFenceReason(supervisor, target, request)).toBe(reason);
    // The supervisor's worker is held to the same preset (the worker hop, #360 review B1).
    const workerThread = agents.child!;
    const governed = { kind: "supervisor" as const, supervisor };
    const launchOther = { kind: "launch" as const, profileId: "other-preset" };
    expect(presetFenceReason(workerThread, null, launchOther, governed)).toBe("preset-required");
    expect(
      presetFenceReason(
        workerThread,
        null,
        { kind: "launch", profileId: workerPreset.id },
        governed,
      ),
    ).toBeNull();
    // A parent chain that cannot be followed is reported, never treated as ungoverned.
    const unknown = { kind: "unknown" as const, why: "parent-unresolved" as const };
    expect(presetFenceReason(workerThread, null, launchOther, unknown)).toBe("parent-unresolved");
    expect(presetFenceReason(workerThread, null, launchOther, { kind: "none" })).toBeNull();
    expect(presetFenceReason(agents.other!, null, { kind: "launch", profileId: "x" })).toBeNull();
    // A mode change alone stays its own reason, report-only until #518.
    expect(
      presetFenceReason(supervisor, agents.child!, {
        kind: "change",
        targetAgentId: "child",
        mode: true,
      }),
    ).toBe("mode-change");
  });

  it("tells a parent on another host from a missing one", async () => {
    const remoteChild = thread("remote-child", {
      "paseo.parent-agent-id": "host-coordinator",
      "paseo.parent-server-id": "srv_host",
    });
    const lookup = { getAgent: () => null, serverId: "srv_dev" };
    expect(await governingSupervisor(remoteChild, lookup)).toEqual({
      kind: "unknown",
      why: "parent-remote",
    });
    expect(await governingSupervisor(remoteChild, { ...lookup, serverId: "srv_host" })).toEqual({
      kind: "unknown",
      why: "parent-unresolved",
    });
  });

  it("uses governance the Host forwarded for a Dev thread, and logs a worker's off-preset launch as preset-required (C2)", async () => {
    const forwarded = {
      supervisorAgentId: "host-coordinator",
      serverId: "srv_host",
      workerProfileId: worker.id,
    };
    // Created by a forwarded create: its parent is on the Host, and the daemon stored governance.
    const devLead = thread("dev-lead", {
      "paseo.parent-agent-id": "host-worker",
      "paseo.parent-server-id": "srv_host",
    });
    const devWorker = thread("dev-worker", { "paseo.parent-agent-id": "dev-lead" });
    const stored: Record<string, unknown> = {
      "dev-lead": { ...devLead, forwardedGovernance: forwarded },
      "dev-worker": devWorker,
    };
    const loaded: Record<string, ManagedAgent> = { "dev-lead": devLead, "dev-worker": devWorker };
    const warnings: Array<{ fields: unknown; message: unknown }> = [];
    const logger = Object.assign(Object.create(createTestLogger()), {
      warn: (fields: unknown, message: unknown) => warnings.push({ fields, message }),
    }) as ReturnType<typeof createTestLogger>;
    const lookup = {
      logger,
      getAgent: (id: string) => loaded[id] ?? null,
      getStored: async (id: string) => (stored[id] ?? null) as ManagedAgent | null,
      serverId: "srv_dev",
    };
    await checkPresetFence(lookup, "create_agent", "dev-worker", {
      kind: "launch",
      profileId: "other-preset",
    });
    await checkPresetFence(lookup, "create_agent", "dev-worker", {
      kind: "launch",
      profileId: worker.id,
    });
    expect(warnings).toEqual([
      {
        message: "Preset fence would refuse",
        fields: expect.objectContaining({
          reason: "preset-required",
          supervisorAgentId: "host-coordinator",
          supervisorServerId: "srv_host",
          governance: "forwarded",
          workerProfileId: worker.id,
        }),
      },
    ]);
    // Clearing the parent label does not shed it: the stored field is read before the label.
    loaded["dev-lead"] = thread("dev-lead", {});
    expect(await governingSupervisor(loaded["dev-lead"]!, lookup)).toMatchObject({
      kind: "supervisor",
      serverId: "srv_host",
    });
    // Without the stored field the same chain stays parent-remote, and the log says so.
    delete stored["dev-lead"];
    loaded["dev-lead"] = devLead;
    expect(await governingSupervisor(devWorker, lookup)).toEqual({
      kind: "unknown",
      why: "parent-remote",
    });
  });

  it("forwards governance only to a destination that advertises it (C2)", async () => {
    const governance = {
      supervisorAgentId: "host-coordinator",
      serverId: "srv_host",
      workerProfileId: worker.id,
    };
    const forwardedTo = async (features: Record<string, boolean>, canWriteDown = true) => {
      let noted: string | null = null;
      const createAgent = vi.fn(async () => {
        // This daemon must hold on disk who started it before the other machine knows of it.
        expect(noted).toBe("host-worker");
        return { id: "dev-thread", provider: "codex" };
      });
      const client = {
        getLastServerInfoMessage: () => ({ features }),
        fetchWorkspaces: async () => ({
          entries: [{ id: "ws-dev", workspaceDirectory: "/dev/work" }],
        }),
        createAgent,
      };
      const resolver = createHostResolver({
        serverId: "srv_host",
        callerAgentId: "host-worker",
        local: {} as never,
        governance: async () => governance,
        onRemoteChild: async (parentId) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (!canWriteDown) throw new Error("Not written down");
          noted = parentId;
        },
        hosts: () => ({
          directory: async () => ({}) as never,
          use: async (_serverId, action) => action(client as never),
        }),
      });
      const created = resolver.use("srv_dev", (host) =>
        host.createAgent(
          {
            provider: "codex/gpt-5.4",
            title: "Dev thread",
            initialPrompt: "Work",
            workspaceId: "ws-dev",
          },
          {} as never,
        ),
      );
      if (!canWriteDown) {
        await expect(created).rejects.toThrow("Not written down");
        expect(createAgent).not.toHaveBeenCalled();
        return undefined;
      }
      await created;
      return (createAgent.mock.calls[0] as unknown as [{ forwardedGovernance?: unknown }])[0]
        .forwardedGovernance;
    };
    expect(await forwardedTo({ forwardedGovernance: true })).toEqual(governance);
    expect(await forwardedTo({})).toBeUndefined();
    await forwardedTo({}, false);
  });

  it("admits forwarded governance only from a host link that names the parent's other server (C2)", () => {
    const governance = {
      supervisorAgentId: "host-coordinator",
      serverId: "srv_host",
      workerProfileId: worker.id,
    };
    const labels = { "paseo.parent-agent-id": "host-worker", "paseo.parent-server-id": "srv_host" };
    const base = {
      governance,
      hostLink: { producerServerId: "srv_host" },
      callerAgentId: undefined as string | undefined,
      labels,
      serverId: "srv_dev",
    };
    expect(admitForwardedGovernance(base)).toEqual({ admitted: governance });
    expect(admitForwardedGovernance({ ...base, governance: undefined })).toBeNull();
    const refusals: Array<[Partial<typeof base>, string]> = [
      // The CLI, the owner's app or any direct client: not a host link.
      [{ hostLink: null }, "not-host-link"],
      // An agent naming itself as the caller is never the Host's forwarder.
      [{ callerAgentId: "dev-worker" }, "agent-caller"],
      [{ governance: { ...governance, serverId: "srv_dev" } }, "own-server"],
      [{ hostLink: { producerServerId: "srv_other" } }, "producer-mismatch"],
      [{ labels: { "paseo.parent-agent-id": "host-worker" } }, "parent-mismatch"],
      [{ governance: { ...governance, workerProfileId: "" } }, "malformed"],
    ];
    for (const [change, reason] of refusals)
      expect(admitForwardedGovernance({ ...base, ...change })).toEqual({ refused: reason });
  });

  it("refuses only enforceable reasons under enforce, with no exemption for a role label", async () => {
    const warnings: unknown[] = [];
    const logger = Object.assign(Object.create(createTestLogger()), {
      warn: (fields: unknown) => warnings.push(fields),
    }) as ReturnType<typeof createTestLogger>;
    const foreman = {
      ...supervisor,
      id: "foreman",
      labels: { "vorteo.factory-role": "prj:factory-intake" },
    } as unknown as ManagedAgent;
    const all: Record<string, ManagedAgent> = { ...agents, foreman };
    const check = (
      caller: string,
      request: PresetFenceRequest,
      policy: { mode: "report" | "enforce"; report?: string[] },
      path: "create_agent" | "set_agent_mode" = "create_agent",
    ) =>
      checkPresetFence(
        { logger, getAgent: (id) => all[id] ?? null, policy: () => policy },
        path,
        caller,
        request,
      );
    const enforce = { mode: "enforce" as const };
    const launchOther = { kind: "launch" as const, profileId: "other-preset" };
    await expect(check("child", launchOther, enforce)).rejects.toThrow("request_lead_launch");
    await expect(check("child", launchOther, { mode: "report" })).resolves.toBeUndefined();
    await expect(
      check("child", launchOther, { mode: "enforce", report: ["create_agent"] }),
    ).resolves.toBeUndefined();
    await expect(
      check(
        "supervisor",
        { kind: "change", targetAgentId: "child", mode: true },
        enforce,
        "set_agent_mode",
      ),
    ).resolves.toBeUndefined();
    // A Factory role label is never an exemption: a forged label is no better than none.
    await expect(check("foreman", launchOther, enforce)).rejects.toThrow("request_lead_launch");
    expect(warnings).toContainEqual(
      expect.objectContaining({
        callerAgentId: "foreman",
        factoryRoleStatus: "factory-role-unverified",
      }),
    );
  });

  it("refuses an agent setting a daemon-only label on itself", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockImplementation((id: string) => agents[id] ?? null);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: "child",
    });
    for (const label of ["vorteo.factory-role", "paseo.lead-launch-id"])
      await expect(
        registeredTool(server, "update_agent").handler({
          agentId: "child",
          labels: { [label]: "prj:factory-intake" },
        }),
      ).rejects.toThrow("set only by the daemon");
    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
  });

  // Row F3 of the filing table in thread-folder-filing.ts, on update_agent. Row F6: the tool has
  // no folderId, so an existing thread is filed only by the owner's app.
  async function updateAgentAs(caller: string, args: Record<string, unknown>) {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockImplementation((id: string) => agents[id] ?? null);
    spies.agentManager.updateAgentMetadata.mockResolvedValue({ labelWriteSkipped: false });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: caller,
    });
    return { call: registeredTool(server, "update_agent").handler(args), spies };
  }

  it("F3: an agent sends the folder label in labels", async () => {
    const { call, spies } = await updateAgentAs("supervisor", {
      agentId: "supervisor",
      labels: { "vorteo.folder-id": "f1" },
    });
    await expect(call).rejects.toThrow("set only by the daemon");
    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
  });

  // Row F9, on create_agent. The tool's schema sets no limit, so parseFolderIdArgument decides.
  it.each([
    ["F9: folderId is longer than 200 characters", "f".repeat(201), "200 characters"],
    ["F9: folderId is not a string", 7, "string"],
  ] as const)("%s", async (_name, folderId, refusal) => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = { ...thread("other", {}), cwd: REPO_CWD, workspaceId: "wks_other" };
    spies.agentManager.getAgent.mockReturnValue(caller as unknown as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: "other",
    });
    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Helper",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
        folderId,
      }),
    ).rejects.toThrow(refusal);
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("F4: a subagent takes the folder its starter was last saved in, not a filing that failed", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    // The live labels hold a filing whose save was rejected; storage still has the last good one.
    const caller = {
      ...thread("other", { "vorteo.folder-id": "rejected" }),
      cwd: REPO_CWD,
      workspaceId: "wks_other",
    };
    spies.agentManager.getAgent.mockReturnValue(caller as unknown as ManagedAgent);
    spies.agentStorage.get.mockResolvedValue({
      id: "other",
      labels: { "vorteo.folder-id": "saved" },
    } as unknown as StoredAgentRecord);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "helper",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Helper" },
    } as unknown as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: "other",
    });
    await registeredTool(server, "create_agent").handler({
      title: "Helper",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        labels: expect.objectContaining({ "vorteo.folder-id": "saved" }),
      }),
    );
  });

  it("F16: an agent names a folder for a thread it starts on another daemon", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = { ...thread("other", {}), cwd: REPO_CWD, workspaceId: "wks_other" };
    spies.agentManager.getAgent.mockReturnValue(caller as unknown as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: "other",
      serverId: "srv_here",
    });
    await expect(
      registeredTool(server, "create_agent").handler({
        serverId: "srv_elsewhere",
        title: "Helper",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
        folderId: "f1",
      }),
    ).rejects.toThrow("folderId applies only on this daemon");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("F3: an agent sends the folder label in labels on create_agent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    // A caller with a workspace, so nothing but the label can stop the create.
    const caller = { ...thread("other", {}), cwd: REPO_CWD, workspaceId: "wks_other" };
    spies.agentManager.getAgent.mockReturnValue(caller as unknown as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
      callerAgentId: "other",
    });
    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Helper",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
        labels: { "vorteo.folder-id": "f1" },
      }),
    ).rejects.toThrow("set only by the daemon");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("logs a would-refuse decision from update_agent and still applies the change", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockImplementation((id: string) => agents[id] ?? null);
    const warnings: Array<{ fields: unknown; message: unknown }> = [];
    const recording: ReturnType<typeof createTestLogger> = Object.assign(
      Object.create(createTestLogger()),
      {
        warn: (fields: unknown, message: unknown) => warnings.push({ fields, message }),
        child: () => recording,
      },
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: recording,
      callerAgentId: "supervisor",
    });
    await registeredTool(server, "update_agent").handler({
      agentId: "child",
      labels: { "paseo.parent-agent-id": "" },
    });
    expect(spies.agentManager.updateAgentMetadata).toHaveBeenCalled();
    expect(warnings).toContainEqual({
      message: "Preset fence would refuse",
      fields: expect.objectContaining({
        path: "update_agent",
        reason: "governance-label",
        enforced: false,
        targetAgentId: "child",
      }),
    });
  });

  it("logs a worker clearing its own parent label, which would otherwise end the walk", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockImplementation((id: string) => agents[id] ?? null);
    const warnings: Array<{ fields: unknown; message: unknown }> = [];
    const recording: ReturnType<typeof createTestLogger> = Object.assign(
      Object.create(createTestLogger()),
      {
        warn: (fields: unknown, message: unknown) => warnings.push({ fields, message }),
        child: () => recording,
      },
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: recording,
      callerAgentId: "child",
    });
    await registeredTool(server, "update_agent").handler({
      agentId: "child",
      labels: { "paseo.parent-agent-id": "" },
    });
    expect(warnings).toContainEqual({
      message: "Preset fence would refuse",
      fields: expect.objectContaining({
        path: "update_agent",
        reason: "governance-label",
        callerAgentId: "child",
        supervisorAgentId: "supervisor",
      }),
    });
  });
});

describe("rename_workspace MCP tool", () => {
  const logger = createTestLogger();

  it("renames the caller workspace when workspaceId is omitted", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_parent",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const workspaces = new Map([[workspace.workspaceId, workspace]]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    const response = await invokeToolWithParsedInput(tool, {
      title: "  Payments flow  ",
    });

    expect(upsertedWorkspaces).toEqual([
      {
        ...workspace,
        title: "Payments flow",
        updatedAt: expect.any(String),
      },
    ]);
    expect(response.structuredContent).toEqual({
      success: true,
      workspaceId: "wks_parent",
      title: "Payments flow",
    });
    expect(emittedWorkspaceIds).toEqual([["wks_parent"]]);
  });

  it("renames an explicit workspace outside the caller workspace", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_parent",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const otherWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_other",
      projectId: "proj_other",
      cwd: TARGET_CWD,
      kind: "local_checkout",
      displayName: "other",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const workspaces = new Map([
      [parentWorkspace.workspaceId, parentWorkspace],
      [otherWorkspace.workspaceId, otherWorkspace],
    ]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: parentWorkspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    const response = await invokeToolWithParsedInput(tool, {
      workspaceId: "wks_other",
      title: "Payments flow",
    });

    expect(upsertedWorkspaces).toEqual([
      {
        ...otherWorkspace,
        title: "Payments flow",
        updatedAt: expect.any(String),
      },
    ]);
    expect(response.structuredContent).toEqual({
      success: true,
      workspaceId: "wks_other",
      title: "Payments flow",
    });
    expect(emittedWorkspaceIds).toEqual([["wks_other"]]);
  });

  it("rejects archived workspaces", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_archived",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      archivedAt: "2026-07-03T10:00:00.000Z",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T10:00:00.000Z",
    });
    const workspaces = new Map([[workspace.workspaceId, workspace]]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    await expect(
      invokeToolWithParsedInput(tool, {
        title: "Payments flow",
      }),
    ).rejects.toThrow("Workspace wks_archived is archived");
    expect(upsertedWorkspaces).toEqual([]);
    expect(emittedWorkspaceIds).toEqual([]);
  });
});

describe("create_schedule MCP tool", () => {
  const logger = createTestLogger();

  it("requires provider for schedules", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      tool.handler({
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Default schedule",
      }),
    ).rejects.toThrow("provider");
    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it("keeps provider forms compatible without materializing default schedule isolation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await tool.handler({
      prompt: "say hello",
      cron: "*/5 * * * *",
      provider: "codex",
    });
    await tool.handler({
      prompt: "say hello again",
      cron: "*/10 * * * *",
      provider: "codex/gpt-5.4",
    });
    await tool.handler({
      prompt: "say hello in a worktree",
      cron: "*/15 * * * *",
      provider: "codex",
      isolation: "worktree",
    });

    expect(createOrReplace).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
          },
        },
      }),
    );
    expect(createOrReplace).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            model: "gpt-5.4",
          },
        },
      }),
    );
    expect(createOrReplace).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            isolation: "worktree",
          },
        },
      }),
    );
  });

  it("inherits the caller provider, model, and features except Chrome when provider is omitted", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      provider: "opencode",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: {
        title: "Parent agent",
        model: "openai/gpt-5.5",
        featureValues: { auto_accept: true, chrome: true },
      },
    } as ManagedAgent);
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    const response = await tool.handler({
      prompt: "say hello",
      cron: "*/5 * * * *",
    });

    expect(response.structuredContent.target).toEqual({
      type: "new-agent",
      config: {
        provider: "opencode",
        cwd: REPO_CWD,
        modeId: "build",
        model: "openai/gpt-5.5",
        featureValues: { auto_accept: true },
      },
    });
  });

  it("passes a saved profile through create_schedule input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (scheduleInput: CreateScheduleInput) =>
      createStoredSchedule(scheduleInput),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    await invokeToolWithParsedInput(registeredTool(server, "create_schedule"), {
      prompt: "plan the week",
      cron: "0 9 * * 1",
      provider: "claude",
      profileId: "shared-profile/claude/planner",
    });
    expect(createOrReplace).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          config: expect.objectContaining({ profileId: "shared-profile/claude/planner" }),
        }),
      }),
    );
  });

  it("passes timezone through cron create_schedule input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (scheduleInput: CreateScheduleInput) =>
      createStoredSchedule(scheduleInput),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await invokeToolWithParsedInput(tool, {
      prompt: "say hello",
      cron: "0 9 * * 1-5",
      timezone: "  America/New_York  ",
      provider: "codex",
    });

    expect(createOrReplace).toHaveBeenCalledWith(
      expect.objectContaining({
        cadence: {
          type: "cron",
          expression: "0 9 * * 1-5",
          timezone: "America/New_York",
        },
      }),
    );
  });

  it("rejects removed create_schedule every input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    const parsed = await tool.inputSchema.safeParseAsync({
      prompt: "say hello",
      every: "10m",
      provider: "codex",
    });
    expect(parsed.success).toBe(false);

    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it("rejects create_schedule without cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      tool.handler({
        prompt: "say hello",
        provider: "codex",
      }),
    ).rejects.toThrow(/cron/);

    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it.each(["", "   "])("rejects create_schedule blank timezone %#", async (timezone) => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        prompt: "say hello",
        cron: "0 9 * * 1-5",
        timezone,
        provider: "codex",
      }),
    ).rejects.toThrow();

    expect(createOrReplace).not.toHaveBeenCalled();
  });
});

describe("create_heartbeat MCP tool", () => {
  const logger = createTestLogger();

  it("creates a self-targeted cron heartbeat", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      provider: "codex",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Parent agent" },
    } as ManagedAgent);
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_heartbeat");

    await invokeToolWithParsedInput(tool, {
      prompt: "check status",
      cron: "*/15 * * * *",
      timezone: "America/New_York",
      name: "status heartbeat",
    });

    expect(createOrReplace).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "check status",
        cadence: {
          type: "cron",
          expression: "*/15 * * * *",
          timezone: "America/New_York",
        },
        target: { type: "agent", agentId: "parent-agent" },
        createdByAgentId: "parent-agent",
        name: "status heartbeat",
      }),
    );
  });

  it("requires an agent-scoped session", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_heartbeat");

    await expect(
      tool.handler({
        prompt: "check status",
        cron: "*/15 * * * *",
      }),
    ).rejects.toThrow("create_heartbeat requires an agent-scoped session");

    expect(createOrReplace).not.toHaveBeenCalled();
  });
});

describe("heartbeat ownership MCP tools", () => {
  const logger = createTestLogger();

  it("deletes the caller's heartbeat", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const heartbeat = createStoredSchedule({
      prompt: "check status",
      cadence: { type: "cron", expression: "*/15 * * * *" },
      target: { type: "agent", agentId: "parent-agent" },
    });
    const inspect = vi.fn(async () => heartbeat);
    const deleteSchedule = vi.fn(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: {
        inspect,
        delete: deleteSchedule,
      } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });

    await registeredTool(server, "delete_heartbeat").handler({
      id: heartbeat.id,
    });

    expect(deleteSchedule).toHaveBeenCalledWith(heartbeat.id);
  });

  it("rejects another agent's heartbeat", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const foreignHeartbeat = createStoredSchedule({
      prompt: "foreign",
      cadence: { type: "cron", expression: "0 * * * *" },
      target: { type: "agent", agentId: "other-agent" },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: {
        inspect: vi.fn(async () => foreignHeartbeat),
        delete: vi.fn(),
      } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });

    await expect(
      registeredTool(server, "delete_heartbeat").handler({
        id: foreignHeartbeat.id,
      }),
    ).rejects.toThrow("does not belong to caller");
  });
});

describe("update_schedule MCP tool", () => {
  const logger = createTestLogger();

  function makeStoredSchedule(): StoredSchedule {
    return {
      id: "schedule-1",
      name: "test schedule",
      prompt: "say hello",
      cadence: { type: "every", everyMs: 300000 },
      target: {
        type: "new-agent",
        config: { provider: "claude", cwd: "/tmp" },
      },
      status: "active",
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: "2026-04-11T00:00:00.000Z",
      nextRunAt: "2026-04-11T00:05:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };
  }

  function scheduleServiceWithUpdate(
    update: (input: UpdateScheduleInput) => Promise<StoredSchedule>,
    stored = makeStoredSchedule(),
  ): ScheduleService {
    return {
      update,
      inspect: vi.fn(async () => stored),
    } as unknown as ScheduleService;
  }

  it("calls scheduleService.update with correct input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => ({
      ...stored,
      name: "updated name",
      prompt: "new prompt",
      updatedAt: "2026-04-11T01:00:00.000Z",
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      name: "updated name",
      prompt: "new prompt",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      name: "updated name",
      prompt: "new prompt",
    });
  });

  it("converts every to cadence", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      every: "10m",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: { type: "cron", expression: "*/10 * * * *" },
    });
  });

  it("passes timezone through cron update_schedule input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, {
      id: "schedule-1",
      cron: "0 9 * * 1-5",
      timezone: "Europe/Zurich",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: {
        type: "cron",
        expression: "0 9 * * 1-5",
        timezone: "Europe/Zurich",
      },
    });
  });

  it("accepts a blank cron field when updating every cadence", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, {
      id: "schedule-1",
      every: "10m",
      cron: "",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: { type: "cron", expression: "*/10 * * * *" },
    });
  });

  it.each([
    {
      label: "whitespace cron field",
      input: { id: "schedule-1", every: "10m", cron: "   " },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
    {
      label: "blank every field for cron cadence",
      input: { id: "schedule-1", every: "", cron: "*/10 * * * *" },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
    {
      label: "whitespace every field for cron cadence",
      input: { id: "schedule-1", every: "   ", cron: "*/10 * * * *" },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
  ])("normalizes update_schedule blank cadence input for $label", async ({ input, cadence }) => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, input);

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence,
    });
  });

  it("rejects both every and cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      tool.handler({
        id: "schedule-1",
        every: "5m",
        cron: "* * * * *",
      }),
    ).rejects.toThrow("Specify at most one of every or cron");
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects update_schedule timezone without cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        id: "schedule-1",
        every: "10m",
        timezone: "Europe/Zurich",
      }),
    ).rejects.toThrow("timezone can only be used with cron");

    expect(update).not.toHaveBeenCalled();
  });

  it.each(["", "   "])("rejects update_schedule blank timezone %#", async (timezone) => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        id: "schedule-1",
        cron: "0 9 * * 1-5",
        timezone,
      }),
    ).rejects.toThrow();

    expect(update).not.toHaveBeenCalled();
  });

  it("passes new-agent config and expiry updates", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      provider: "codex/gpt-5.4",
      mode: "full-access",
      cwd: "/home/user/project",
      expiresIn: "1h",
    });

    const updateInput = update.mock.calls[0]?.[0];
    expect(updateInput).toMatchObject({
      id: "schedule-1",
      newAgentConfig: {
        provider: "codex",
        model: "gpt-5.4",
        modeId: "full-access",
        cwd: "/home/user/project",
      },
    });
    expect(updateInput?.expiresAt).toEqual(expect.any(String));
  });

  it("clears model, mode, max runs, and expiry", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      model: null,
      mode: null,
      maxRuns: null,
      clearExpires: true,
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      maxRuns: null,
      expiresAt: null,
      newAgentConfig: {
        model: null,
        modeId: null,
      },
    });
  });

  it("rejects conflicting model and expiry inputs", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      tool.handler({
        id: "schedule-1",
        provider: "codex/gpt-5.4",
        model: "gpt-5.5",
      }),
    ).rejects.toThrow("Conflicting model values provided");
    await expect(
      tool.handler({
        id: "schedule-1",
        expiresIn: "1h",
        clearExpires: true,
      }),
    ).rejects.toThrow("Specify at most one of expiresIn or clearExpires");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("schedule_logs MCP tool", () => {
  const logger = createTestLogger();

  function makeRun(overrides: Partial<{ id: string; status: string }> = {}) {
    return {
      id: overrides.id ?? "run-1",
      scheduledFor: "2026-04-11T00:00:00.000Z",
      startedAt: "2026-04-11T00:00:01.000Z",
      endedAt: "2026-04-11T00:00:05.000Z",
      status: overrides.status ?? "succeeded",
      agentId: null,
      output: "done",
      error: null,
    };
  }

  it("returns runs for a schedule", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const runs = [makeRun({ id: "run-1" }), makeRun({ id: "run-2", status: "failed" })];
    const logs = vi.fn(async (_id: string) => runs);
    const inspect = vi.fn(async () => ({
      id: "schedule-1",
      target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { logs, inspect } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "schedule_logs");

    const result = await tool.handler({ id: "schedule-1" });

    expect(logs).toHaveBeenCalledWith("schedule-1");
    expect(result.structuredContent).toEqual({ runs });
  });

  it("throws when schedule service is not configured", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "schedule_logs");

    await expect(tool.handler({ id: "schedule-1" })).rejects.toThrow(
      "Schedule service is not configured",
    );
  });
});

describe("provider listing MCP tool", () => {
  const logger = createTestLogger();

  it("advertises get_account_usage as read-only and never fetches on a cold cache", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["claude"]);
    const fetchUsage = vi.fn(async () => ({
      providerId: "claude",
      displayName: "Claude",
      status: "available" as const,
      planLabel: null,
      windows: [{ id: "weekly", label: "Weekly", usedPct: 85 }],
    }));
    const accountUsage = new ProviderUsageService({
      logger,
      fetchers: [{ providerId: "claude", displayName: "Claude", fetchUsage }],
    });
    const settings = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: true } });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providers.manager,
      daemonConfigStore: { get: () => settings },
      accountUsage,
      logger,
    });

    const client = await connectInMemoryMcpClient(server);
    try {
      const { tools } = await client.listTools();
      expect(
        tools.find(({ name }) => name === "get_account_usage")?.annotations?.readOnlyHint,
      ).toBe(true);

      const query = { name: "get_account_usage", arguments: { accountId: "claude" } };
      const cold = await client.callTool(query);
      expect(cold.structuredContent).toMatchObject({
        accounts: [{ status: "unknown", reason: "cold_cache" }],
      });
      expect(fetchUsage).not.toHaveBeenCalled();

      const snapshot = await accountUsage.sampleUsage();
      const warm = await client.callTool(query);
      expect(warm.structuredContent).toMatchObject({
        accounts: [{ status: "ok", reason: null, weekly: { utilizationPct: 85 } }],
        pools: [{ weeklyHeadroomPct: 15, status: "ok" }],
      });
      const holdUntil = new Date(Date.now() + 3_600_000).toISOString();
      spies.agentManager.usageLimitsByProvider.mockResolvedValueOnce(
        new Map([["claude", holdUntil]]),
      );
      const held = await client.callTool(query);
      expect(held.structuredContent).toMatchObject({
        accounts: [{ status: "out", reason: "usage_hold", holdUntil }],
        pools: [{ status: "out", reason: "usage_hold", holdUntil }],
      });
      expect(providers.listRegisteredProviderIds).toHaveBeenCalledWith({ enabledOnly: true });
      expect(fetchUsage).toHaveBeenCalledTimes(1);
      expect(accountUsage.peekCachedUsage()).toBe(snapshot);
      expect(providers.listProviders).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns providers from the registry, including custom providers", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["claude", "zai"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "claude",
        label: "Claude",
        description: "Test provider",
        modes: [{ id: "default", label: "Default", description: "Built-in mode" }],
      }),
      buildSnapshotEntry({
        provider: "zai" as AgentProvider,
        label: "ZAI",
        description: "Custom Claude profile",
        defaultModeId: "default",
        modes: [{ id: "default", label: "Default", description: "Custom mode" }],
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");
    const response = await tool.handler({});
    const modelVisibleText = String(response.content[0]?.text);

    expect(response.structuredContent).toEqual({
      providers: [
        {
          id: "claude",
          label: "Claude",
          description: "Test provider",
          enabled: true,
          status: "available",
          modes: [{ id: "default", label: "Default", description: "Built-in mode" }],
        },
        {
          id: "zai",
          label: "ZAI",
          status: "available",
          description: "Custom Claude profile",
          enabled: true,
          modes: [{ id: "default", label: "Default", description: "Custom mode" }],
        },
      ],
    });
    expect(modelVisibleText).toContain("providers_count=2");
    expect(modelVisibleText).toContain("providers_ids=claude,zai");
    expect(modelVisibleText).toContain('"providers"');
  });

  it("returns provider modes from the shared snapshot catalog", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "codex",
        label: "Codex",
        modes: [{ id: "dynamic", label: "Dynamic", description: "Runtime mode" }],
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");

    const response = await tool.handler({});

    expect(response.structuredContent.providers).toEqual([
      expect.objectContaining({
        id: "codex",
        modes: [{ id: "dynamic", label: "Dynamic", description: "Runtime mode" }],
      }),
    ]);
  });

  it("returns disabled providers with metadata without checking availability", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "codex",
        label: "Codex",
        description: "OpenAI coding agent",
        enabled: false,
        modes: [{ id: "read-only", label: "Read Only", description: "No edits" }],
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");
    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({
      providers: [
        {
          id: "codex",
          label: "Codex",
          description: "OpenAI coding agent",
          enabled: false,
          status: "unavailable",
          modes: [],
        },
      ],
    });
  });
});

function daemonConfigStoreStub(agentProfiles?: AgentProfile[]): Pick<DaemonConfigStore, "get"> {
  const config = MutableDaemonConfigSchema.parse({
    relay: { enabled: true },
    mcp: { injectIntoAgents: true },
    ...(agentProfiles !== undefined ? { agentProfiles } : {}),
  });
  return { get: () => config };
}

describe("agent profile listing MCP tool", () => {
  const logger = createTestLogger();

  it("returns configured profiles, including notes", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const profiles: AgentProfile[] = [
      {
        id: "ui-profile",
        name: "UI work",
        provider: "claude",
        model: "claude-test-model",
        modeId: "bypassPermissions",
        thinkingOptionId: "high",
        featureValues: { fast_mode: true },
        notes: "Use for UI work: components, layout, design tokens. Not for backend.",
      },
    ];
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub(profiles),
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({ profiles });
  });

  it("lists one shared profile instead of account and legacy copies", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const config = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      providers: { one: { extends: "codex" }, two: { extends: "codex" } },
      sharedProviderPreferences: {
        version: 1,
        revision: 1,
        providers: {
          codex: {
            defaults: { model: "astra" },
            preferredModels: [],
            preferredThinkingOptions: [],
            defaultWorkflowId: null,
            workflows: [
              { id: "review", name: "Review", provider: "codex", notes: "Inspect changes" },
            ],
          },
        },
        legacyProfiles: { old: { provider: "one", providerType: "codex", workflowId: "review" } },
      },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: { get: () => config },
      logger,
    });
    const response = await registeredTool(server, "list_profiles").handler({});
    expect(response.structuredContent).toMatchObject({
      profiles: [
        {
          id: "shared-profile/codex/review",
          provider: "codex",
          name: "Review",
          model: "astra",
          notes: "Inspect changes",
        },
      ],
    });
    expect((response.structuredContent as { profiles: unknown[] }).profiles).toHaveLength(1);
  });

  it("returns an empty array when no profiles are configured", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub(),
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({ profiles: [] });
  });

  it("returns an empty array when no daemon config store is provided", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({ profiles: [] });
  });
});

describe("provider MCP tools", () => {
  const logger = createTestLogger();

  it("does not register the replaced feature-specific provider discovery MCP tool", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    expect(lookupTool(server, "list_provider_features")).toBeUndefined();
  });

  it("inspects provider features for a draft agent configuration", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.listDraftFeatures.mockResolvedValue([
      {
        type: "toggle",
        id: "fast_mode",
        label: "Fast mode",
        value: false,
      },
    ]);
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    const codexEntry = buildSnapshotEntry({
      provider: "codex",
      label: "Codex",
      description: "OpenAI coding agent",
      modes: [
        {
          id: "full-access",
          label: "Full Access",
          description: "Can edit files",
        },
      ],
    });
    provStub.listProviders.mockResolvedValue([codexEntry]);
    provStub.getProvider.mockResolvedValue(codexEntry);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "inspect_provider");
    const input = {
      provider: "codex/gpt-5.4",
      cwd: "~/repo",
      settings: {
        modeId: "full-access",
        thinkingOptionId: "high",
        features: { fast_mode: true },
      },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    const response = await tool.handler(input);

    expect(spies.agentManager.listDraftFeatures).toHaveBeenCalledWith({
      provider: "codex",
      cwd: expect.stringContaining("repo"),
      modeId: "full-access",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      featureValues: { fast_mode: true },
    });
    expect(response.structuredContent).toEqual({
      provider: "codex",
      label: "Codex",
      description: "OpenAI coding agent",
      enabled: true,
      status: "available",
      modes: [
        {
          id: "full-access",
          label: "Full Access",
          description: "Can edit files",
        },
      ],
      selectedModel: "gpt-5.4",
      features: [
        {
          type: "toggle",
          id: "fast_mode",
          label: "Fast mode",
          value: false,
        },
      ],
    });
  });

  it("rejects disabled providers without fetching models", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listModels.mockRejectedValue(new Error("Provider 'codex' is disabled"));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_models");

    await expect(tool.handler({ provider: "codex" })).rejects.toThrow(
      "Provider 'codex' is disabled",
    );
  });

  it("inspect_provider rejects disabled providers without fetching models", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.getProvider.mockResolvedValue(
      buildSnapshotEntry({ provider: "codex", label: "Codex", enabled: false }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "inspect_provider");

    await expect(tool.handler({ provider: "codex", cwd: "~/repo" })).rejects.toThrow(
      "Provider 'codex' is disabled",
    );
  });
});

describe("speak MCP tool", () => {
  const logger = createTestLogger();

  it("invokes registered speak handler for caller agent", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const speak = vi.fn().mockResolvedValue(undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent-1",
      enableVoiceTools: true,
      resolveSpeakHandler: () => speak,
      logger,
    });
    const tool = registeredTool(server, "speak");
    expect(tool).toBeDefined();

    await tool.handler({ text: "Hello from voice agent." });
    expect(speak).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Hello from voice agent.",
        callerAgentId: "voice-agent-1",
      }),
    );
  });

  it("fails when no speak handler exists", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent-2",
      enableVoiceTools: true,
      resolveSpeakHandler: () => null,
      logger,
    });
    const tool = registeredTool(server, "speak");
    await expect(tool.handler({ text: "Hello." })).rejects.toThrow(
      "No speak handler registered for your session",
    );
  });

  it("does not register speak tool unless voice tools are enabled", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "agent-no-voice",
      logger,
    });
    const tool = lookupTool(server, "speak");
    expect(tool).toBeUndefined();
  });
});

describe("agent snapshot MCP serialization", () => {
  const logger = createTestLogger();

  it("returns compact list items from list_agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.listAgents = vi.fn().mockReturnValue([
      createManagedAgent({
        id: "agent-compact",
        provider: "codex",
        cwd: REPO_CWD,
        config: { model: "gpt-5.4", thinkingOptionId: "high" },
        runtimeInfo: {
          provider: "codex",
          sessionId: "session-123",
          model: "gpt-5.4",
        },
        labels: { role: "researcher" },
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({});
    const structured = z
      .object({ agents: z.array(z.record(z.string(), z.unknown())) })
      .parse(response.structuredContent);

    expect(structured).toEqual({
      agents: [
        {
          id: "agent-compact",
          shortId: "agent-c",
          title: null,
          provider: "codex",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          effectiveThinkingOptionId: "high",
          status: "idle",
          cwd: REPO_CWD,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
          lastUserMessageAt: null,
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          attentionTimestamp: null,
          labels: { role: "researcher" },
        },
      ],
    });
    expect(structured.agents[0]).not.toHaveProperty("features");
    expect(structured.agents[0]).not.toHaveProperty("availableModes");
    expect(structured.agents[0]).not.toHaveProperty("capabilities");
    expect(structured.agents[0]).not.toHaveProperty("runtimeInfo");
    expect(structured.agents[0]).not.toHaveProperty("persistence");
    expect(structured.agents[0]).not.toHaveProperty("pendingPermissions");
  });

  it("returns archived agent snapshots from storage for get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({
      id: "archived-agent",
      archivedAt: "2026-04-12T00:00:00.000Z",
    });
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(record);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_status");
    const response = await tool.handler({ agentId: "archived-agent" });

    expect(response.structuredContent).toEqual({
      status: "closed",
      snapshot: expect.objectContaining({
        id: "archived-agent",
        archivedAt: "2026-04-12T00:00:00.000Z",
        title: "Stored agent",
        status: "closed",
      }),
    });
    expect(spies.agentStorage.get).toHaveBeenCalledWith("archived-agent");
  });

  it("returns full-detail snapshots from get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentStorage.get.mockResolvedValue({ title: "Full detail agent" });
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "full-detail-agent",
        questions: [
          {
            id: "16db3d00-e0bb-4822-bcd9-be5e80876ba4",
            status: "answered",
            question: "When should we ship?",
            why: "Choose a release date.",
            recommendedDefault: "Friday",
            askedAt: "2026-12-17T16:00:00.000Z",
            askedBy: "full-detail-agent",
            answer: "Unsent decision",
          },
        ],
        provider: "codex",
        cwd: "/tmp/full-detail",
        config: { model: "gpt-5.4", thinkingOptionId: "high" },
        runtimeInfo: {
          provider: "codex",
          sessionId: "session-full",
          model: "gpt-5.4",
          thinkingOptionId: "xhigh",
          modeId: "auto",
        },
        currentModeId: "auto",
        availableModes: [
          {
            id: "auto",
            label: "Auto",
            description: "Default coding mode",
          },
        ],
        features: [
          {
            type: "toggle",
            id: "web-search",
            label: "Web search",
            value: true,
          },
        ],
        pendingPermissions: new Map(),
        persistence: {
          provider: "codex",
          sessionId: "session-full",
        },
        capabilities: {
          supportsStreaming: false,
          supportsSessionPersistence: false,
          supportsSessionListing: true,
          supportsDynamicModes: false,
          supportsMcpServers: true,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
          supportsNewProviderCapability: true,
        },
      }),
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "get_agent_status");
    const response = await tool.handler({ agentId: "full-detail-agent" });
    const snapshot = z.record(z.string(), z.unknown()).parse(response.structuredContent.snapshot);

    expect(snapshot.questions).toEqual([expect.objectContaining({ status: "answered" })]);
    expect(JSON.stringify(response)).not.toContain("Unsent decision");
    const parsed = AgentSnapshotPayloadSchema.safeParse(snapshot);
    if (!parsed.success) {
      throw new Error(
        `get_agent_status response failed AgentSnapshotPayloadSchema: ${JSON.stringify(
          parsed.error.issues,
          null,
          2,
        )}`,
      );
    }
    expect(response.structuredContent.status).toBe("idle");
    expect(snapshot).toEqual(
      expect.objectContaining({
        id: "full-detail-agent",
        title: "Full detail agent",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        effectiveThinkingOptionId: "xhigh",
        currentModeId: "auto",
        runtimeInfo: {
          provider: "codex",
          sessionId: "session-full",
          model: "gpt-5.4",
          thinkingOptionId: "xhigh",
          modeId: "auto",
        },
        persistence: {
          provider: "codex",
          sessionId: "session-full",
        },
      }),
    );
    expect(snapshot.capabilities).toEqual(
      expect.objectContaining({
        supportsMcpServers: true,
        supportsToolInvocations: true,
      }),
    );
    expect(snapshot.availableModes).toEqual([
      {
        id: "auto",
        label: "Auto",
        description: "Default coding mode",
      },
    ]);
    expect(snapshot.features).toEqual([
      {
        type: "toggle",
        id: "web-search",
        label: "Web search",
        value: true,
      },
    ]);
    expect(snapshot.pendingPermissions).toEqual([]);
  });

  it("does not expose internal stored agents from get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(
      createStoredRecord({
        id: "internal-agent",
        internal: true,
      }),
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_status");

    await expect(tool.handler({ agentId: "internal-agent" })).rejects.toThrow(
      "Agent internal-agent not found",
    );
  });

  it("reports a stored thread on a turned-off account as unavailable and keeps it listed", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({
      id: "turned-off-thread",
      provider: "codex-work-off",
      cwd: REPO_CWD,
      updatedAt: new Date().toISOString(),
      archivedAt: null,
      persistence: { provider: "codex-work-off", sessionId: "session-off" },
    });
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(record);
    spies.agentStorage.list.mockResolvedValue([record]);
    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockImplementation((options) =>
      options?.enabledOnly ? ["claude"] : ["claude", "codex-work-off"],
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: providers.manager,
    });
    const status = await registeredTool(server, "get_agent_status").handler({
      agentId: "turned-off-thread",
    });
    const listed = await registeredTool(server, "list_agents").handler({ cwd: REPO_CWD });

    expect(status.structuredContent.snapshot).toMatchObject({
      id: "turned-off-thread",
      providerUnavailable: true,
      persistence: null,
    });
    expect(agentsOf(listed)).toEqual([
      expect.objectContaining({ id: "turned-off-thread", providerUnavailable: true }),
    ]);
  });

  it("defaults list_agents to caller cwd and excludes archived agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "caller-agent", cwd: "/tmp/workspace" }),
    );
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({ id: "in-cwd", cwd: "/tmp/workspace" }),
      createManagedAgent({
        id: "in-child-cwd",
        cwd: "/tmp/workspace/packages/server",
      }),
      createManagedAgent({ id: "other-cwd", cwd: "/tmp/other" }),
    ]);
    spies.agentStorage.list.mockResolvedValue([
      createStoredRecord({
        id: "stored-in-cwd",
        cwd: "/tmp/workspace",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      }),
      createStoredRecord({
        id: "archived-in-cwd",
        cwd: "/tmp/workspace",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: now,
      }),
      createStoredRecord({
        id: "internal-agent",
        archivedAt: null,
        internal: true,
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
      callerAgentId: "caller-agent",
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({});

    const agentIds = agentsOf(response).map((agent) => agent.id);
    expect(agentIds).toHaveLength(3);
    expect(new Set(agentIds)).toEqual(new Set(["in-cwd", "in-child-cwd", "stored-in-cwd"]));
  });

  it("allows explicit cwd, status, archive, time, and limit filters for list_agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    const recent = new Date(now - 60 * 60 * 1000).toISOString();
    const old = new Date(now - 72 * 60 * 60 * 1000).toISOString();
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "running-target",
        cwd: TARGET_CWD,
        lifecycle: "running",
        updatedAt: new Date(recent),
      }),
      createManagedAgent({
        id: "idle-target",
        cwd: TARGET_CWD,
        lifecycle: "idle",
        updatedAt: new Date(recent),
      }),
      createManagedAgent({
        id: "old-running-target",
        cwd: TARGET_CWD,
        lifecycle: "running",
        createdAt: new Date(old),
        updatedAt: new Date(old),
      }),
    ]);
    spies.agentStorage.list.mockResolvedValue([
      createStoredRecord({
        id: "recent-archived",
        cwd: TARGET_CWD,
        archivedAt: recent,
      }),
      createStoredRecord({
        id: "old-archived",
        cwd: TARGET_CWD,
        archivedAt: old,
      }),
      createStoredRecord({
        id: "recent-other-cwd",
        cwd: resolvePath("/tmp/other"),
        archivedAt: recent,
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({
      cwd: TARGET_CWD,
      includeArchived: true,
      sinceHours: 48,
      statuses: ["running", "closed"],
      limit: 3,
    });

    expect(agentsOf(response).map((agent) => agent.id)).toEqual([
      "running-target",
      "old-running-target",
      "recent-archived",
    ]);
  });

  it("bounds includeArchived by default time window and limit", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    const recentArchivedRecords = Array.from({ length: 55 }, (_, index) =>
      createStoredRecord({
        id: `recent-archived-${index.toString().padStart(2, "0")}`,
        archivedAt: new Date(now - index * 60 * 1000).toISOString(),
      }),
    );
    spies.agentStorage.list.mockResolvedValue([
      ...recentArchivedRecords,
      createStoredRecord({
        id: "old-archived",
        archivedAt: new Date(now - 49 * 60 * 60 * 1000).toISOString(),
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({ includeArchived: true });
    const agentIds = agentsOf(response).map((agent) => agent.id);

    expect(agentIds).toHaveLength(50);
    expect(agentIds).toEqual(
      Array.from(
        { length: 50 },
        (_, index) => `recent-archived-${index.toString().padStart(2, "0")}`,
      ),
    );
    expect(agentIds).not.toContain("old-archived");
  });

  it("returns compact list items for stored archived agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentStorage.list.mockResolvedValue([
      createStoredRecord({
        id: "stored-archived-compact",
        cwd: REPO_CWD,
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: now,
        features: [
          {
            type: "toggle",
            id: "danger-zone",
            label: "Danger zone",
            value: false,
          },
        ],
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({
      cwd: REPO_CWD,
      includeArchived: true,
    });
    const item = agentsOf(response)[0];

    expect(item).toEqual({
      id: "stored-archived-compact",
      shortId: "stored-",
      title: "Stored agent",
      provider: "claude",
      model: "claude-sonnet-4-20250514",
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      status: "closed",
      cwd: REPO_CWD,
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: now,
      lastUserMessageAt: null,
      archivedAt: now,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      labels: {},
    });
    expect(item).not.toHaveProperty("features");
    expect(item).not.toHaveProperty("availableModes");
    expect(item).not.toHaveProperty("capabilities");
    expect(item).not.toHaveProperty("runtimeInfo");
    expect(item).not.toHaveProperty("persistence");
    expect(item).not.toHaveProperty("pendingPermissions");
  });

  it("sorts list_agents by attention, status priority, then activity", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "idle-recent",
        lifecycle: "idle",
        updatedAt: new Date(now),
      }),
      createManagedAgent({
        id: "running-older",
        lifecycle: "running",
        updatedAt: new Date(now - 60 * 60 * 1000),
      }),
      createManagedAgent({
        id: "closed-newest",
        lifecycle: "closed",
        updatedAt: new Date(now + 60 * 1000),
      }),
      createManagedAgent({
        id: "initializing-middle",
        lifecycle: "initializing",
        updatedAt: new Date(now - 30 * 60 * 1000),
      }),
      createManagedAgent({
        id: "idle-attention-oldest",
        lifecycle: "idle",
        updatedAt: new Date(now - 2 * 60 * 60 * 1000),
        attention: {
          requiresAttention: true,
          attentionReason: "permission",
          attentionTimestamp: new Date(now - 2 * 60 * 60 * 1000),
        },
      }),
      createManagedAgent({
        id: "error-recent",
        lifecycle: "error",
        updatedAt: new Date(now),
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({});

    expect(agentsOf(response).map((agent) => agent.id)).toEqual([
      "idle-attention-oldest",
      "running-older",
      "initializing-middle",
      "idle-recent",
      "error-recent",
      "closed-newest",
    ]);
  });

  it("emits list_agents payloads that satisfy the agent list schema", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentManager.listAgents.mockReturnValue([createManagedAgent()]);
    spies.agentStorage.list.mockResolvedValue([
      createStoredRecord({
        id: "stored-non-archived",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      }),
      createStoredRecord({ id: "stored-archived", archivedAt: now }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await tool.handler({ includeArchived: true });

    const parsed = z.array(AgentListItemPayloadSchema).safeParse(response.structuredContent.agents);
    if (!parsed.success) {
      throw new Error(
        `list_agents response failed AgentListItemPayloadSchema: ${JSON.stringify(
          parsed.error.issues,
          null,
          2,
        )}`,
      );
    }
  });

  it("emits list_pending_permissions payloads that satisfy the permission schema", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "agent-with-permission",
        provider: "codex",
        pendingPermissions: new Map([
          [
            "perm-minimal",
            {
              id: "perm-minimal",
              provider: "codex",
              name: "request_user_input",
              kind: "question",
              title: "Need input",
              input: { prompt: "Pick one" },
              detail: undefined,
              metadata: { source: "test" },
            },
          ],
        ]),
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_pending_permissions");
    const response = await tool.handler({});

    const permissions = z
      .array(
        z.object({
          agentId: z.string(),
          status: z.string(),
          request: AgentPermissionRequestPayloadSchema,
        }),
      )
      .parse(response.structuredContent.permissions);
    expect(permissions).toEqual([
      {
        agentId: "agent-with-permission",
        status: "idle",
        request: {
          id: "perm-minimal",
          provider: "codex",
          name: "request_user_input",
          kind: "question",
          title: "Need input",
          input: { prompt: "Pick one" },
          metadata: { source: "test" },
        },
      },
    ]);
  });

  it("loads archived agents before reading get_agent_activity", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({ id: "archived-activity-agent" });
    const snapshot = {
      id: "archived-activity-agent",
      currentModeId: "default",
    } as ManagedAgent;
    spies.agentManager.getAgent
      .mockReturnValueOnce(null)
      .mockReturnValue(snapshot)
      .mockReturnValue(snapshot);
    spies.agentStorage.get.mockResolvedValue(record);
    spies.agentManager.resumeAgentFromPersistence.mockResolvedValue(snapshot);
    spies.agentManager.getTimeline.mockReturnValue([
      {
        kind: "status",
        timestamp: "2026-04-11T00:00:00.000Z",
        text: "Agent resumed",
      },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({ agentId: "archived-activity-agent" });

    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        agentId: "archived-activity-agent",
        updateCount: 1,
        currentModeId: "default",
      }),
    );
    expect(spies.agentManager.resumeAgentFromPersistence).toHaveBeenCalled();
    expect(spies.agentManager.hydrateTimelineFromProvider).toHaveBeenCalledWith(
      "archived-activity-agent",
      { broadcast: expect.any(Function) },
    );
  });

  it("get_agent_activity limit counts projected messages, not raw deltas", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const snapshot = createManagedAgent({
      id: "live-activity-agent",
      currentModeId: "default",
    });
    spies.agentManager.getAgent.mockReturnValue(snapshot);
    spies.agentManager.getTimeline.mockReturnValue([
      { type: "user_message", text: "Say hi" },
      { type: "assistant_message", text: "Hello " },
      { type: "assistant_message", text: "world" },
      { type: "assistant_message", text: "." },
      { type: "assistant_message", text: " How" },
      { type: "assistant_message", text: " are" },
      { type: "assistant_message", text: " you?" },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger: createTestLogger(),
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({
      agentId: "live-activity-agent",
      limit: 1,
    });

    const content = String(response.structuredContent.content);
    expect(content).toContain("Hello world. How are you?");
  });

  it("get_agent_activity limit=2 returns the last two projected entries whole", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const snapshot = createManagedAgent({
      id: "live-activity-agent-2",
      currentModeId: "default",
    });
    spies.agentManager.getAgent.mockReturnValue(snapshot);
    spies.agentManager.getTimeline.mockReturnValue([
      { type: "user_message", text: "u1" },
      { type: "assistant_message", text: "first " },
      { type: "assistant_message", text: "answer" },
      { type: "user_message", text: "u2" },
      { type: "assistant_message", text: "second " },
      { type: "assistant_message", text: "answer" },
      { type: "user_message", text: "u3" },
      { type: "assistant_message", text: "third " },
      { type: "assistant_message", text: "answer" },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger: createTestLogger(),
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({
      agentId: "live-activity-agent-2",
      limit: 2,
    });

    const content = String(response.structuredContent.content);
    expect(content).toContain("[User] u3");
    expect(content).toContain("third answer");
    expect(content).not.toContain("[User] u2");
    expect(content).not.toContain("second answer");
    expect(content).not.toContain("first answer");
  });
});

it.each([false, true])(
  "rejects mixed canonical and legacy placement without creating work (caller-scoped: %s)",
  async (scoped) => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const createPaseoWorktree = vi.fn();
    const ensureWorkspaceForCreate = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      createPaseoWorktree,
      ensureWorkspaceForCreate,
      ...(scoped ? { callerAgentId: "agent-1" } : {}),
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
    });
    const tool = registeredTool(server, "create_agent");
    for (const legacy of [
      {
        relationship: { kind: "detached" },
        workspace: {
          kind: "create",
          source: {
            kind: "worktree",
            cwd: process.cwd(),
            target: { kind: "branch-off", worktreeSlug: "legacy" },
          },
        },
      },
      { cwd: process.cwd(), worktreeName: "legacy", baseBranch: "main" },
    ]) {
      await expect(
        tool.handler({
          provider: "codex/gpt-5.4",
          title: "Worktree agent",
          initialPrompt: "test",
          workspaceId: "canonical-workspace",
          ...legacy,
        }),
      ).rejects.toThrow("workspaceId cannot be combined with legacy placement fields");
    }
    expect(createPaseoWorktree).not.toHaveBeenCalled();
    expect(ensureWorkspaceForCreate).not.toHaveBeenCalled();
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  },
);

describe("local durable finish subscription MCP wiring", () => {
  const logger = createTestLogger();

  const existingCwd = process.cwd();

  it.each(["concurrent", "repeated"] as const)(
    "reports %s permission requests and final completion",
    async (sequence) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-local-permissions-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const manager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      let mcp: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcp = await connectInMemoryMcpClient(server);
        await sendMcpAndAwaitDispatch(mcp, server, {
          agentId: child.id,
          prompt: "Permission work",
        });
        const prompts = () =>
          parentClient.sessions[0]!.prompts.flatMap((prompt) => parseAgentMessages(prompt) ?? [])
            .map((message) => message.text)
            .join("\n");
        const permissionIds = () =>
          [...prompts().matchAll(/<permission-request>\n([\s\S]+?)\n<\/permission-request>/g)].map(
            (match) => JSON.parse(match[1]!).requestId,
          );
        const respond = async (requestId: string) => {
          const result = await mcp!.callTool({
            name: "respond_to_permission",
            arguments: { agentId: child.id, requestId, response: { behavior: "allow" } },
          });
          expect(result.isError).not.toBe(true);
        };
        childClient.sessions[0]!.requestPermission("first");
        if (sequence === "concurrent") {
          childClient.sessions[0]!.requestPermission("second");
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first", "second"]));
          await respond("first");
          await respond("second");
        } else {
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first"]));
          await respond("first");
          childClient.sessions[0]!.requestPermission("second");
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first", "second"]));
          await respond("second");
        }
        expect(serverSubscriptionRecords.get(server)!.size).toBe(1);
        expect(prompts()).not.toContain("finished.");
        childClient.sessions[0]!.finishTurn("Permission work complete");
        await vi.waitFor(() => expect(prompts()).toContain("finished."));
        expect(prompts()).toContain("Permission work complete");
        expect(permissionIds()).toEqual(["first", "second"]);
        await vi.waitFor(() => expect(serverSubscriptionRecords.get(server)!.size).toBe(0));
      } finally {
        await mcp?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it("returns a tool error before sending a prompt when subscription storage cannot commit", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-registration-failure-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const subscriptions = createJsonFinishSubscriptionStore(workdir);
    let mcp: Client | undefined;
    try {
      const parent = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const child = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      expect(await subscriptions.list()).toEqual([]);
      await mkdir(join(workdir, "finish-subscriptions.json"));
      const server = await createAgentMcpServer(
        {
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        subscriptions,
      );
      mcp = await connectInMemoryMcpClient(server);
      const result = await mcp.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: child.id, prompt: "Must not dispatch" },
      });
      expect(result.isError).toBe(true);
      expect(client.sessions[1]!.prompts).toEqual([]);
      expect(await subscriptions.list()).toEqual([]);
    } finally {
      await mcp?.close();
      await removeAgentStateDir(manager, storage, workdir);
    }
  });
});

import { TaskOwnerEvidenceStore } from "../authorization/task-owner-evidence.js";

import { createAgentCommand } from "./create-agent/create.js";
import {
  createNativePaseoToolCatalog,
  createPaseoToolCatalog,
  createPaseoAgentToolManifest,
} from "./tools/paseo-tools.js";
import { createJournalTools } from "./journal/tools.js";
import { createQueueReviewTools } from "../message-queue/review-tools.js";
import { createThreadHistoryTools } from "./history/tools.js";
import { createChecklistTools } from "./task-checklist/tools.js";
import { createQuestionTools } from "./questions/tools.js";
import { createThreadGoalTools } from "./tools/thread-goal.js";
import { createPauseGoalTool } from "./tools/pause-goal.js";

describe("thread checklist MCP tools", () => {
  it("exposes object schemas, persists mutations, and refuses cross-thread arguments", async () => {
    const logger = createTestLogger();
    const workdir = await mkdtemp(join(tmpdir(), "mcp-checklist-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    agentManager.setChecklistWakeConditionsReadiness(() => true);
    const agent = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage: storage,
      callerAgentId: agent.id,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const client = await connectInMemoryMcpClient(server);
    try {
      const assertOnlyNullableAnyOf = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) assertOnlyNullableAnyOf(item);
          return;
        }
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
          if (key === "anyOf") {
            expect(Array.isArray(value)).toBe(true);
            const branches = value as unknown[];
            expect(branches).toHaveLength(2);
            expect(
              branches.some(
                (branch) =>
                  typeof branch === "object" &&
                  branch !== null &&
                  (branch as { type?: unknown }).type === "null",
              ),
            ).toBe(true);
          }
          assertOnlyNullableAnyOf(value);
        }
      };
      const { tools } = await client.listTools();
      for (const toolName of ["update_checklist", "update_questions"]) {
        const schema = tools.find((tool) => tool.name === toolName)?.inputSchema;
        expect(schema?.type).toBe("object");
        const serialized = JSON.stringify(schema);
        expect(serialized).not.toContain('"oneOf"');
        expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(4096);
        assertOnlyNullableAnyOf(schema);
      }
      const catalog = await createPaseoToolCatalog({
        agentManager,
        agentStorage: storage,
        callerAgentId: agent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      await expect(
        catalog.executeTool("update_checklist", { mutation: { operation: "create" } }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);
      await expect(
        catalog.executeTool("update_checklist", { mutations: [{ operation: "create" }] }),
      ).rejects.toMatchObject({
        name: "PaseoToolInputError",
        message: expect.stringContaining("Mutation 1 of 1 is invalid"),
        issues: expect.arrayContaining([expect.objectContaining({ path: ["text"] })]),
      });
      await expect(
        catalog.executeTool("update_questions", {
          mutation: { operation: "ask", id: "55555555-5555-4555-8555-555555555555" },
        }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);
      await expect(
        catalog.executeTool("update_questions", {
          mutation: {
            operation: "ask",
            id: "88888888-8888-4888-8888-888888888888",
            question: "Prototype key?",
            why: "Verify inherited property names fail as input errors.",
            recommendedDefault: "No",
            input: { kind: "toString" },
          },
        }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);
      await expect(
        catalog.executeTool("update_checklist", {
          mutation: {
            operation: "create",
            text: "Prototype wake key",
            wakeCondition: { kind: "toString" },
          },
        }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);
      const created = await client.callTool({
        name: "update_checklist",
        arguments: {
          mutation: {
            operation: "create",
            id: "verify",
            text: "Verify the card",
            description: "Card updates without reloading",
          },
        },
      });
      expect(created.isError).not.toBe(true);
      const blocked = await client.callTool({
        name: "update_checklist",
        arguments: {
          mutation: {
            operation: "update",
            id: "verify",
            status: "blocked",
            wakeCondition: {
              kind: "deadline",
              at: "2027-01-01T00:00:00Z",
              number: null,
              extraNestedKey: "stripped",
            },
          },
        },
      });
      expect(blocked.isError).not.toBe(true);
      expect(agentManager.readChecklist(agent.id)[0]).toMatchObject({
        status: "blocked",
        completed: false,
        wakeCondition: { kind: "deadline", at: "2027-01-01T00:00:00Z" },
      });
      const textQuestionWithOtherVariantField = await catalog.executeTool("update_questions", {
        mutation: {
          operation: "ask",
          id: "77777777-7777-4777-8777-777777777777",
          question: "Notes?",
          why: "Verify cross-variant field stripping on text input.",
          recommendedDefault: "None",
          input: {
            kind: "text",
            options: null,
            extraInputKey: "stripped",
          },
        },
      });
      expect(textQuestionWithOtherVariantField.isError).not.toBe(true);
      await catalog.executeTool("update_questions", {
        mutation: { operation: "withdraw", id: "77777777-7777-4777-8777-777777777777" },
      });
      const questionWithExtraNestedKey = await catalog.executeTool("update_questions", {
        mutation: {
          operation: "ask",
          id: "66666666-6666-4666-8666-666666666666",
          question: "Ship?",
          why: "Verify nested option extra key stripping.",
          recommendedDefault: "Yes",
          recommendedOptionIds: ["yes"],
          input: {
            kind: "choice",
            extraInputKey: "stripped",
            options: [
              { id: "yes", label: "Yes", extraOptionKey: "stripped" },
              { id: "no", label: "No" },
            ],
          },
        },
      });
      expect(questionWithExtraNestedKey.isError).not.toBe(true);
      await catalog.executeTool("update_questions", {
        mutation: { operation: "withdraw", id: "66666666-6666-4666-8666-666666666666" },
      });
      const completed = await client.callTool({
        name: "update_checklist",
        arguments: {
          mutation: { operation: "update", id: "verify", status: "completed", wakeCondition: null },
        },
      });
      expect(completed.isError).not.toBe(true);
      const read = await client.callTool({ name: "get_checklist", arguments: { id: "verify" } });
      const task = {
        id: "verify",
        source: "vorteo",
        text: "Verify the card",
        description: "Card updates without reloading",
        status: "completed",
        completed: true,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        completedAt: expect.any(String),
      };
      expect(read.structuredContent).toEqual({ task, blocks: [] });
      expect((await storage.get(agent.id))?.tasks).toEqual([task]);
      const invalid = await client.callTool({
        name: "update_checklist",
        arguments: { agentId: "another-thread", mutation: { operation: "delete", id: "verify" } },
      });
      expect(invalid.isError).toBe(true);
      expect(agentManager.readChecklist(agent.id)).toEqual([task]);
      // A batch commits as one write and reaches clients as one checklist update.
      const updates: unknown[] = [];
      const unsubscribe = agentManager.subscribe(
        (event) => {
          if (event.type === "agent_stream" && event.event.type === "timeline") {
            if (event.event.item.type === "todo") updates.push(event.event.item);
          }
        },
        { agentId: agent.id, replayState: false },
      );
      const batch = await client.callTool({
        name: "update_checklist",
        arguments: {
          mutations: [
            { operation: "create", id: "one", text: "One" },
            { operation: "create", id: "two", text: "Two", blockedBy: ["one"] },
            { operation: "update", id: "one", status: "in_progress" },
          ],
        },
      });
      unsubscribe();
      expect(batch.isError).not.toBe(true);
      expect(updates).toHaveLength(1);
      // Some providers send null for an omitted optional field; it must count as absent.
      const withNull = await client.callTool({
        name: "update_checklist",
        arguments: { mutation: { operation: "update", id: "two", text: "Two" }, mutations: null },
      });
      expect(withNull.isError).not.toBe(true);
      const withNullMutation = await client.callTool({
        name: "update_checklist",
        arguments: {
          mutation: null,
          mutations: [{ operation: "update", id: "two", text: "Two updated" }],
        },
      });
      expect(withNullMutation.isError).not.toBe(true);
      await expect(
        catalog.executeTool("update_checklist", {
          mutation: { operation: "update", id: "two", text: "Extra" },
          unexpectedTopKey: true,
        }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);
      expect((await storage.get(agent.id))?.tasks?.map((item) => item.id)).toEqual([
        "verify",
        "one",
        "two",
      ]);
    } finally {
      await client.close();
      await server.close();
      await agentManager.closeAgent(agent.id);
      await agentManager.flush();
      await rm(workdir, { recursive: true, force: true });
    }
  });

  it("keeps every advertised MCP tool compact and union-free, including respond_to_permission", async () => {
    const logger = createTestLogger();
    const workdir = await mkdtemp(join(tmpdir(), "mcp-catalog-compact-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    agentManager.previews = new PreviewsService({
      store: new PreviewStore(join(workdir, "previews")),
      deliver: async () => undefined,
      describeAgent: () => null,
      onChanged: () => undefined,
      loopbackBaseUrl: () => null,
      warn: () => undefined,
    });
    const agent = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const respondSpy = vi
      .spyOn(agentManager, "respondToPermission")
      .mockImplementation(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage: storage,
      callerAgentId: agent.id,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: true,
      browserToolsBroker: new FakeBrowserToolsBroker({
        requestId: "req-compact",
        ok: true,
        result: { command: "list_tabs", tabs: [] },
      }) as BrowserToolsBroker,
      paseoHome: workdir,
      logger,
    });
    const client = await connectInMemoryMcpClient(server);
    try {
      const assertOnlyNullableAnyOf = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) assertOnlyNullableAnyOf(item);
          return;
        }
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
          if (key === "anyOf") {
            expect(Array.isArray(value)).toBe(true);
            const branches = value as unknown[];
            expect(branches).toHaveLength(2);
            expect(
              branches.some(
                (branch) =>
                  typeof branch === "object" &&
                  branch !== null &&
                  (branch as { type?: unknown }).type === "null",
              ),
            ).toBe(true);
          }
          assertOnlyNullableAnyOf(value);
        }
      };

      // Go encoding/json escapes HTML characters and Unicode line separators.
      function goJson(value: unknown): string {
        return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => {
          return "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0");
        });
      }

      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThanOrEqual(70);
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "browser_list_tabs",
          "publish_artifact",
          "publish_preview",
          "get_preview_feedback",
          "update_questions",
        ]),
      );
      let catalogTokens = 0;
      for (const tool of tools) {
        expect(tool.inputSchema.type, `${tool.name} root schema must be object`).toBe("object");
        const serializedSchema = JSON.stringify(tool.inputSchema);
        expect(serializedSchema, `${tool.name} must not emit oneOf`).not.toContain('"oneOf"');
        assertOnlyNullableAnyOf(tool.inputSchema);
        const declaration = {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        };
        const totalBytes = Buffer.byteLength(JSON.stringify(declaration), "utf8");
        expect(totalBytes, `${tool.name} exceeds the JSON byte limit`).toBeLessThan(4096);
        const goBytes = Buffer.byteLength(goJson(declaration), "utf8");
        expect(goBytes, `${tool.name} exceeds the Go JSON byte limit`).toBeLessThan(4096);
        const tokenInput = `${tool.name}\n${tool.description ?? ""}\n${goJson(tool.inputSchema)}`;
        catalogTokens += Math.ceil(Buffer.byteLength(tokenInput, "utf8") / 3);
      }
      // Antigravity 1.5.18 eagerly loads ACP MCP tools into a 20,000-token shared budget.
      // Reserve at least 5,500 tokens for skills, workflows, and other tools.
      expect(catalogTokens, "Antigravity MCP catalog token count").toBeLessThanOrEqual(14_500);

      const checklistSchema = tools.find((tool) => tool.name === "update_checklist")?.inputSchema
        .properties as Record<string, { type?: unknown; anyOf?: unknown }> | undefined;
      expect(checklistSchema?.mutation?.type).toBe("object");
      expect(checklistSchema?.mutation?.anyOf).toBeUndefined();
      expect(checklistSchema?.mutations?.type).toBe("array");
      expect(checklistSchema?.mutations?.anyOf).toBeUndefined();

      const permissionSchema = tools.find((tool) => tool.name === "respond_to_permission")
        ?.inputSchema.properties?.response as
        | { type?: unknown; properties?: Record<string, unknown> }
        | undefined;
      expect(permissionSchema?.type).toBe("object");
      expect(Object.keys(permissionSchema?.properties ?? {}).sort()).toEqual([
        "behavior",
        "interrupt",
        "message",
        "selectedActionId",
        "updatedInput",
        "updatedPermissions",
      ]);

      const catalog = await createPaseoToolCatalog({
        agentManager,
        agentStorage: storage,
        callerAgentId: agent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      await expect(
        catalog.executeTool("respond_to_permission", {
          agentId: agent.id,
          requestId: "req-proto",
          response: { behavior: "toString" },
        }),
      ).rejects.toBeInstanceOf(PaseoToolInputError);

      await catalog.executeTool("respond_to_permission", {
        agentId: agent.id,
        requestId: "req-allow",
        response: {
          behavior: "allow",
          updatedInput: { ok: true },
          message: "stripped-from-allow",
          interrupt: true,
        },
      });
      expect(respondSpy).toHaveBeenLastCalledWith(
        agent.id,
        "req-allow",
        {
          behavior: "allow",
          updatedInput: { ok: true },
        },
        // An agent's answer is never the owner's: a held thread would refuse it.
        { ownerAdmitted: false },
      );

      await catalog.executeTool("respond_to_permission", {
        agentId: agent.id,
        requestId: "req-deny",
        response: {
          behavior: "deny",
          message: "No",
          interrupt: false,
          updatedInput: { stripped: true },
        },
      });
      expect(respondSpy).toHaveBeenLastCalledWith(
        agent.id,
        "req-deny",
        {
          behavior: "deny",
          message: "No",
          interrupt: false,
        },
        // An agent's answer is never the owner's: a held thread would refuse it.
        { ownerAdmitted: false },
      );
    } finally {
      respondSpy.mockRestore();
      await client.close();
      await server.close();
      await agentManager.closeAgent(agent.id);
      await agentManager.flush();
      await rm(workdir, { recursive: true, force: true });
    }
  });
});

async function waitForWorkspaceBranch(
  workspaceRecords: Map<string, PersistedWorkspaceRecord>,
  workspaceId: string,
  branch: string,
): Promise<void> {
  await vi.waitFor(() => expect(workspaceRecords.get(workspaceId)?.branch).toBe(branch), {
    timeout: 5_000,
  });
}

async function waitForUnexpectedWorkspaceNamingSideEffects(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe("thread tool declaration authority", () => {
  const cases = [
    { name: "get_journal", method: "readJournal", input: {} },
    { name: "get_thread_history", method: "readThreadHistory", input: { query: "cat" } },
    {
      name: "append_journal",
      method: "appendJournal",
      input: { entryId: "e39c780e-99e8-4a0b-8c56-baf92be34efb", text: "Verified result." },
    },
    { name: "queue_review", method: "reviewQueuedMessages", input: {} },
    {
      name: "queue_review",
      method: "acceptQueuedMessage",
      input: { id: "message-1", reason: "It corrects the work in hand." },
    },
    { name: "get_checklist", method: "readChecklist", input: {} },
    {
      name: "update_checklist",
      method: "mutateChecklist",
      input: { mutation: { operation: "reorder", ids: [] } },
    },
    { name: "get_questions", method: "readQuestions", input: {} },
    {
      name: "update_questions",
      method: "mutateQuestions",
      input: { mutation: { operation: "withdraw", id: "e39c780e-99e8-4a0b-8c56-baf92be34efb" } },
    },
    { name: "get_thread_goal", method: "readThreadGoal", input: {} },
    {
      name: "update_thread_goal",
      method: "editOwnGoal",
      input: {
        expectedGoal: {
          threadId: "bound-thread",
          objective: "Keep the contract",
          status: "active",
          tokenBudget: null,
          createdAt: 1,
          updatedAt: 1,
        },
        expectedRevision: "revision-1",
        status: "blocked",
      },
    },
    { name: "pause_goal", method: "readAgentGoal", input: {} },
  ] as const;
  const authorityError = new Error("Manager authorization refused");
  function fixture(callerAgentId?: string) {
    const refuse = () => {
      throw authorityError;
    };
    const manager = {
      readJournal: vi.fn(refuse),
      appendJournal: vi.fn(refuse),
      readThreadHistory: vi.fn(refuse),
      reviewQueuedMessages: vi.fn(refuse),
      acceptQueuedMessage: vi.fn(refuse),
      readChecklist: vi.fn(refuse),
      mutateChecklist: vi.fn(refuse),
      readQuestions: vi.fn(refuse),
      mutateQuestions: vi.fn(refuse),
      readAgentGoal: vi.fn(refuse),
      readThreadGoal: vi.fn(refuse),
      editOwnGoal: vi.fn(refuse),
      setAgentGoal: vi.fn(refuse),
    };
    const tools = [
      ...createJournalTools(manager, callerAgentId),
      ...createQueueReviewTools(manager, callerAgentId),
      ...createThreadHistoryTools(manager, callerAgentId),
      ...createChecklistTools(manager, callerAgentId),
      ...createQuestionTools(manager, callerAgentId),
      ...createThreadGoalTools(manager, callerAgentId),
      createPauseGoalTool(manager, callerAgentId),
    ];
    return { manager, tools: new Map(tools.map((tool) => [tool.name, tool])) };
  }

  it.each(cases)(
    "refuses absent or blank identity for $name before manager access",
    async ({ name, input }) => {
      for (const identity of [undefined, "", " \t\n"]) {
        const { manager, tools } = fixture(identity);
        await expect(tools.get(name)!.handler(input, {})).rejects.toThrow(
          "agent-scoped caller identity",
        );
        for (const method of Object.values(manager)) expect(method).not.toHaveBeenCalled();
      }
    },
  );

  it.each(cases)(
    "preserves bound identity and manager authority for $name",
    async ({ name, method, input }) => {
      const callerAgentId = " bound-thread ";
      const { manager, tools } = fixture(callerAgentId);
      await expect(tools.get(name)!.handler(input, {})).rejects.toBe(authorityError);
      const args =
        Object.keys(input).length === 0
          ? [callerAgentId]
          : [callerAgentId, "mutation" in input ? input.mutation : input];
      expect(manager[method]).toHaveBeenCalledExactlyOnceWith(...args);
      for (const [key, call] of Object.entries(manager))
        if (key !== method) expect(call).not.toHaveBeenCalled();
    },
  );

  it("declares every thread tool without exposing them in the top-level runtime catalog", () => {
    const { agentManager, agentStorage } = createTestDeps();
    const dependencies = {
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger: createTestLogger(),
    };
    const manifest = createPaseoAgentToolManifest(dependencies);
    const bound = createPaseoToolCatalog({ ...dependencies, callerAgentId: "agent-1" });
    const topLevel = createPaseoToolCatalog(dependencies);
    for (const { name } of cases) {
      expect(manifest.tools.has(name)).toBe(true);
      expect(bound.tools.has(name)).toBe(true);
      expect(topLevel.tools.has(name)).toBe(false);
      const declared = manifest.tools.get(name)!;
      const runtime = bound.tools.get(name)!;
      expect(declared.description).toBe(runtime.description);
      const declaredSchema =
        declared.inputSchema instanceof z.ZodType
          ? declared.inputSchema
          : z.object(declared.inputSchema ?? {});
      const runtimeSchema =
        runtime.inputSchema instanceof z.ZodType
          ? runtime.inputSchema
          : z.object(runtime.inputSchema ?? {});
      expect(z.toJSONSchema(declaredSchema)).toEqual(z.toJSONSchema(runtimeSchema));
    }
  });
});

describe("legacy MCP deferred setup ordering", () => {
  async function prepare() {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const order: string[] = [];
    const deferrals: boolean[] = [];
    const snapshot = createManagedAgent({
      id: "created-agent",
      provider: "codex",
      cwd: process.cwd(),
      workspaceId: "created-workspace",
    });
    spies.agentManager.createAgent.mockImplementation(async () => {
      order.push("created");
      return snapshot;
    });
    spies.agentManager.streamAgent.mockImplementation(() => {
      order.push("prompt dispatched");
      return (async function* () {})();
    });
    const startSetup = vi.fn(() => {
      order.push("setup scheduled");
    });
    const createPaseoWorktree: CreatePaseoWorktreeWorkflowFn = async (_input, options) => {
      deferrals.push(options?.deferSetup === true);
      order.push("workspace");
      return {
        worktree: { branchName: "fixture", worktreePath: process.cwd() },
        intent: {
          kind: "checkout-github-pr",
          githubPrNumber: 123,
          headRef: "fixture",
          baseRefName: "main",
        },
        workspace: createPersistedWorkspaceRecord({
          workspaceId: "created-workspace",
          projectId: "fixture",
          cwd: process.cwd(),
          kind: "worktree",
          displayName: "fixture",
          createdAt: "2026-11-02T00:00:00.000Z",
          updatedAt: "2026-11-02T00:00:00.000Z",
        }),
        repoRoot: process.cwd(),
        created: true,
        startSetup,
      };
    };
    const providerSnapshotManager = createOpenCodeManager().manager;
    const dependencies = {
      agentManager,
      agentStorage,
      providerSnapshotManager,
      createPaseoWorktree,
      logger: createTestLogger(),
    };
    return { dependencies, order, startSetup, spies, deferrals };
  }

  it("waits for successful creation and binding before scheduling setup once", async () => {
    const fixture = await prepare();
    let releaseBinding!: () => void;
    const binding = new Promise<void>((resolve) => {
      releaseBinding = resolve;
    });
    const pending = createAgentCommand(fixture.dependencies, {
      kind: "mcp",
      provider: "codex/gpt-5.4",
      title: "Fixture",
      initialPrompt: "Run the fixture task",
      cwd: process.cwd(),
      notifyOnFinish: false,
      worktree: { action: "checkout", githubPrNumber: 123 },
      onCreated: async ({ agentId }) => {
        expect(agentId).toBe("created-agent");
        fixture.order.push("binding");
        await binding;
        fixture.order.push("bound");
      },
    });
    await vi.waitFor(() => expect(fixture.order).toEqual(["workspace", "created", "binding"]));
    expect(fixture.startSetup).not.toHaveBeenCalled();
    expect(fixture.spies.agentManager.streamAgent).not.toHaveBeenCalled();
    releaseBinding();
    await pending;
    expect(fixture.order).toEqual([
      "workspace",
      "created",
      "binding",
      "bound",
      "setup scheduled",
      "prompt dispatched",
    ]);
    expect(fixture.startSetup).toHaveBeenCalledTimes(1);
    expect(fixture.deferrals).toEqual([true]);
  });

  it.each(["admission", "creation", "binding"] as const)(
    "does not schedule setup after %s refusal",
    async (stage) => {
      const fixture = await prepare();
      const refusal = new Error(`${stage} refused`);
      if (stage === "admission")
        vi.spyOn(
          fixture.dependencies.providerSnapshotManager,
          "resolveCreateConfig",
        ).mockRejectedValue(refusal);
      if (stage === "creation") fixture.spies.agentManager.createAgent.mockRejectedValue(refusal);
      await expect(
        createAgentCommand(fixture.dependencies, {
          kind: "mcp",
          provider: "codex/gpt-5.4",
          title: "Fixture",
          initialPrompt: "Run the fixture task",
          cwd: process.cwd(),
          notifyOnFinish: false,
          worktree: { action: "checkout", githubPrNumber: 123 },
          onCreated: async () => {
            if (stage === "binding") throw refusal;
          },
        }),
      ).rejects.toThrow(refusal.message);
      expect(fixture.startSetup).not.toHaveBeenCalled();
      expect(fixture.spies.agentManager.streamAgent).not.toHaveBeenCalled();
      if (stage === "admission")
        expect(fixture.spies.agentManager.createAgent).not.toHaveBeenCalled();
    },
  );
});

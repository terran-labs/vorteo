import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../../agent/agent-manager.js";
import type { AgentSessionConfig } from "../../agent/agent-sdk-types.js";
import { AgentStorage } from "../../agent/agent-storage.js";
import { StaleProviderSessionError } from "../../agent/stale-provider-session-error.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { createThreadHost, type ThreadHostOptions } from "./thread-host.js";

const logger = createTestLogger();

async function setup(options: {
  waitForResume?: ThreadHostOptions["waitForResume"];
  config?: Partial<AgentSessionConfig>;
  beforeReopen?: () => Promise<void>;
  /** The provider finds its session stale the first time it is given a turn. */
  isStaleAtFirst?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "thread-host-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const prompts: unknown[] = [];
  let isStale = options.isStaleAtFirst;
  const agentManager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        beforeResumeSession: options.beforeReopen,
        onStartTurn(prompt) {
          if (isStale) {
            isStale = false;
            throw new StaleProviderSessionError("session");
          }
          prompts.push(prompt);
        },
      }),
    },
    registry: agentStorage,
    logger,
  });
  onTestFinished(async () => {
    for (const { id } of agentManager.listAgents()) await agentManager.closeAgent(id);
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });
  const agent = await agentManager.createAgent(
    { provider: "codex", cwd: root, ...options.config },
    undefined,
    { workspaceId: undefined },
  );
  const host = createThreadHost({
    create: {
      agentManager,
      agentStorage,
      logger,
      serverId: "server",
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    },
    pendingAdoption: () => false,
    waitForResume: options.waitForResume ?? (() => Promise.resolve()),
  });
  const message = { agentId: agent.id, fromAgentId: "parent", messageId: "brief", text: "Do it." };
  return { agentManager, agentId: agent.id, host, message, prompts };
}

it("gives nothing to a thread that restart recovery is still resuming", async () => {
  const resumed = Promise.withResolvers<void>();
  const { agentManager, host, message, prompts } = await setup({
    waitForResume: () => resumed.promise,
  });
  const stopped = new AbortController();
  const cut = expect(host.deliver(message, stopped.signal)).rejects.toThrow("stopped");
  const given = host.deliver({ ...message, messageId: "second" }, new AbortController().signal);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(prompts).toEqual([]);

  stopped.abort(new Error("stopped"));
  resumed.resolve();
  await cut;
  expect(await given).toBe("sent");
  expect(prompts).toHaveLength(1);
  // The fake turn saves its thread as it ends, which must not race the cleanup.
  await vi.waitFor(() => expect(agentManager.hasInFlightRun(message.agentId)).toBe(false));
});

it.each([
  { when: "because its plugin was reloaded", isStaleAtFirst: false, refusal: "paused" },
  // Here the delivery already ended with the first start, and the daemon tries again on its own.
  {
    when: "because the provider found it stale",
    isStaleAtFirst: true,
    refusal: /stale|no pending/,
  },
])("starts no turn once called off while the session is reopened $when", async (row) => {
  const reopening = Promise.withResolvers<void>();
  const reopened = Promise.withResolvers<void>();
  const { agentManager, host, message, prompts } = await setup({
    isStaleAtFirst: row.isStaleAtFirst,
    beforeReopen() {
      reopening.resolve();
      return reopened.promise;
    },
  });
  if (!row.isStaleAtFirst) agentManager.invalidatePluginSessions();
  const paused = new AbortController();
  const cut = expect(host.deliver(message, paused.signal)).rejects.toThrow(row.refusal);
  await Promise.race([reopening.promise, cut.then(() => reopening.promise)]);
  paused.abort(new Error("paused"));
  reopened.resolve();
  await cut;
  // A turn tried again on the reopened session would begin in the background.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(prompts).toEqual([]);

  // Nothing says that it was given, so it can be given later.
  expect(await host.deliver(message, new AbortController().signal)).toBe("sent");
  expect(prompts).toHaveLength(1);
  await vi.waitFor(() => expect(agentManager.hasInFlightRun(message.agentId)).toBe(false));
});

it("still sees a manual stop the daemon wrote down once the thread is unloaded", async () => {
  const { agentManager, agentId, host } = await setup({
    config: {
      quotaReserve: {
        policy: { kind: "off" },
        state: { kind: "ready", revision: 0, changedAt: "2026-12-24T00:00:00.000Z" },
      },
    },
  });
  await agentManager.cancelAgentRun(agentId, { reason: "manual" });
  await agentManager.closeAgent(agentId);
  expect(await host.look(agentId)).toEqual({ kind: "held", why: "stopped" });
});

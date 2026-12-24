import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../../agent/agent-manager.js";
import type { AgentSessionConfig } from "../../agent/agent-sdk-types.js";
import { AgentStorage } from "../../agent/agent-storage.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { createThreadHost, type ThreadHostOptions } from "./thread-host.js";

const logger = createTestLogger();

async function setup(options: {
  waitForResume?: ThreadHostOptions["waitForResume"];
  config?: Partial<AgentSessionConfig>;
}) {
  const root = await mkdtemp(join(tmpdir(), "thread-host-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const prompts: unknown[] = [];
  const agentManager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", { onStartTurn: (prompt) => prompts.push(prompt) }),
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
    waitForResume: options.waitForResume,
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

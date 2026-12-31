import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";

test("getMetricsSnapshot reads O(1) timeline row counts without cloning items and includes closed retained stats", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-metrics-rowcount-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const timelineStore = new InMemoryAgentTimelineStore();
  const codexClient = createTestAgentClients().codex;
  if (!codexClient) throw new Error("expected Codex test client");
  const manager = new AgentManager({
    clients: { codex: codexClient },
    registry: storage,
    timelineStore,
    logger,
  });

  const liveId = "00000000-0000-4000-8000-000000000601";
  const closedId = "00000000-0000-4000-8000-000000000602";

  try {
    await manager.createAgent({ provider: "codex", cwd: root }, liveId, { workspaceId: "ws-1" });
    timelineStore.append(liveId, { type: "user_message", text: "q1" });
    timelineStore.append(liveId, { type: "assistant_message", text: "a1" });
    timelineStore.append(liveId, { type: "user_message", text: "q2" });

    await manager.createAgent({ provider: "codex", cwd: root }, closedId, { workspaceId: "ws-1" });
    timelineStore.append(closedId, { type: "user_message", text: "c1" });
    timelineStore.append(closedId, { type: "assistant_message", text: "c2" });
    await manager.closeAgent(closedId);

    const getItemsSpy = vi.spyOn(timelineStore, "getItems");
    const getRowsSpy = vi.spyOn(timelineStore, "getRows");
    const metrics = manager.getMetricsSnapshot();
    expect(manager.listIdleSessions()).toMatchObject([
      { id: liveId, rows: metrics.timelineStats.idleItems },
    ]);

    expect(getItemsSpy).not.toHaveBeenCalled();
    expect(getRowsSpy).not.toHaveBeenCalled();
    expect(metrics.timelineStats).toEqual({
      totalItems: 3,
      idleItems: 3,
      maxItemsPerAgent: 3,
      closedRetainedAgents: 1,
      closedRetainedItems: 2,
    });
  } finally {
    await manager.closeAgent(liveId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

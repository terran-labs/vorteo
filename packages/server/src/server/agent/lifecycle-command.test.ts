import { describe, expect, test } from "vitest";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { registerThreadArchivedListener } from "../thread-worktree-release/listener.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  attachAgentCommand,
  detachAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
  type LifecycleAgentSnapshot,
  type LifecycleAgentManager,
  type LifecycleAgentStorage,
} from "./lifecycle-command.js";

class FakeLifecycleAgentStorage implements LifecycleAgentStorage {
  readonly records = new Map<string, StoredAgentRecord>();
  readonly upserts: StoredAgentRecord[] = [];

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    return this.records.get(agentId) ?? null;
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    this.upserts.push(record);
    this.records.set(record.id, record);
  }
}

class FakeLifecycleAgentManager implements LifecycleAgentManager {
  archiveBlocked = false;
  readonly archiveGuards: string[] = [];
  beginArchive(agentId: string): () => void {
    this.archiveGuards.push(`begin ${agentId}`);
    return () => this.archiveGuards.push(`end ${agentId}`);
  }
  async assertAgentArchiveAllowed(): Promise<void> {
    if (this.archiveBlocked) throw new Error("Unprotect to archive");
  }

  readonly liveAgents = new Map<string, LifecycleAgentSnapshot>();
  readonly cancelledAgentIds: string[] = [];
  readonly cancellationReasons: Array<"manual" | undefined> = [];
  readonly clearedAttentionAgentIds: string[] = [];
  readonly archivedAgentIds: string[] = [];
  readonly closedAgentIds: string[] = [];
  readonly metadataUpdates: Array<{
    agentId: string;
    updates: { title?: string; labels?: Record<string, string> };
  }> = [];
  readonly labelUpdates: Array<{ agentId: string; labels: Record<string, string> }> = [];
  readonly notifiedAgentIds: string[] = [];
  readonly modeUpdates: Array<{ agentId: string; modeId: string }> = [];
  readonly detachedAgentIds: string[] = [];
  readonly attachedAgents: Array<{ agentId: string; parentAgentId: string }> = [];
  readonly restoredParentWatches: Array<{ parentAgentId: string; childAgentId: string }> = [];
  /** Children whose parent still holds a finish watch on them. */
  readonly parentWatchedAgentIds = new Set<string>();
  inFlightAgentIds = new Set<string>();
  readonly settledDuringCancellationAgentIds = new Set<string>();
  readonly rejectedCancellationAgentIds = new Set<string>();

  constructor(private readonly storage: FakeLifecycleAgentStorage) {}

  getAgent(agentId: string): LifecycleAgentSnapshot | null {
    return this.liveAgents.get(agentId) ?? null;
  }

  hasInFlightRun(agentId: string): boolean {
    return this.inFlightAgentIds.has(agentId);
  }

  async cancelAgentRun(agentId: string, options?: { reason: "manual" }) {
    this.cancelledAgentIds.push(agentId);
    this.cancellationReasons.push(options?.reason);
    if (this.settledDuringCancellationAgentIds.delete(agentId)) {
      this.inFlightAgentIds.delete(agentId);
      return { status: "not_running" } as const;
    }
    if (this.rejectedCancellationAgentIds.has(agentId)) {
      return { status: "refused" } as const;
    }
    return this.inFlightAgentIds.delete(agentId)
      ? ({ status: "settled" } as const)
      : ({ status: "not_running" } as const);
  }

  async clearAgentAttention(agentId: string): Promise<void> {
    this.clearedAttentionAgentIds.push(agentId);
  }

  async archiveAgent(agentId: string): Promise<{ archivedAt: string }> {
    this.archivedAgentIds.push(agentId);
    this.liveAgents.delete(agentId);
    const archivedAt = "2026-05-10T10:00:00.000Z";
    const existing = this.storage.records.get(agentId) ?? storedAgent(agentId);
    this.storage.records.set(agentId, {
      ...existing,
      archivedAt,
    });
    return { archivedAt };
  }

  async archiveSnapshot(agentId: string, archivedAt: string): Promise<StoredAgentRecord> {
    const existing = this.storage.records.get(agentId);
    if (!existing) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const archived = {
      ...existing,
      archivedAt,
    };
    this.storage.records.set(agentId, archived);
    return archived;
  }

  async closeAgent(agentId: string): Promise<void> {
    this.closedAgentIds.push(agentId);
    this.liveAgents.delete(agentId);
  }

  async attachAgent(agentId: string, parent: { agentId: string; serverId?: string }) {
    this.attachedAgents.push({ agentId, parentAgentId: parent.agentId });
    const existing = this.storage.records.get(agentId) ?? storedAgent(agentId);
    const record = {
      ...existing,
      labels: { ...existing.labels, [PARENT_AGENT_ID_LABEL]: parent.agentId },
    };
    this.storage.records.set(agentId, record);
    return { record, live: this.liveAgents.has(agentId), attached: true };
  }

  async removeParentWatch(childAgentId: string): Promise<boolean> {
    return this.parentWatchedAgentIds.delete(childAgentId);
  }

  async restoreParentWatch(parentAgentId: string, childAgentId: string): Promise<boolean> {
    this.restoredParentWatches.push({ parentAgentId, childAgentId });
    return true;
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    this.labelUpdates.push({ agentId, labels });
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    this.detachedAgentIds.push(agentId);
    const existing = this.storage.records.get(agentId);
    if (!existing) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(existing.labels);
    if (!previousParentAgentId) {
      return {
        record: existing,
        live: this.liveAgents.has(agentId),
        previousParentAgentId: null,
      };
    }
    const labels = { ...existing.labels };
    delete labels[PARENT_AGENT_ID_LABEL];
    const record = {
      ...existing,
      labels,
      updatedAt: "2026-05-10T10:30:00.000Z",
    };
    this.storage.records.set(agentId, record);
    return {
      record,
      live: this.liveAgents.has(agentId),
      previousParentAgentId,
    };
  }

  notifyAgentState(agentId: string): void {
    this.notifiedAgentIds.push(agentId);
  }

  async setAgentMode(agentId: string, modeId: string) {
    this.modeUpdates.push({ agentId, modeId });
    return null;
  }

  async updateAgentMetadata(
    agentId: string,
    change: Parameters<LifecycleAgentManager["updateAgentMetadata"]>[1],
  ): Promise<void> {
    const updates = typeof change === "function" ? await change() : change;
    this.metadataUpdates.push({ agentId, updates });
  }
}

const logger = createTestLogger();

describe("agent lifecycle commands", () => {
  test("a protected agent receives a refusal without cancelling its running turn", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.archiveBlocked = true;
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    await expect(
      archiveAgentCommand(
        { agentManager: manager, agentStorage: storage, logger: createTestLogger() },
        "agent-1",
      ),
    ).rejects.toThrow("Unprotect to archive");
    expect(manager.inFlightAgentIds.has("agent-1")).toBe(true);
    expect(manager.cancelledAgentIds).toEqual([]);
    expect(manager.clearedAttentionAgentIds).toEqual([]);
    expect(manager.archivedAgentIds).toEqual([]);
  });

  test("an archive holds idle release off from before its first wait until it ends, archived or refused", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "idle"));
    const dependencies = { agentManager: manager, agentStorage: storage, logger };
    const archiving = archiveAgentCommand(dependencies, "agent-1");
    expect(manager.archiveGuards).toEqual(["begin agent-1"]);
    await archiving;
    expect(manager.archiveGuards).toEqual(["begin agent-1", "end agent-1"]);

    manager.liveAgents.set("agent-2", managedAgent("agent-2", "idle"));
    manager.archiveBlocked = true;
    await expect(archiveAgentCommand(dependencies, "agent-2")).rejects.toThrow(
      "Unprotect to archive",
    );
    expect(manager.archiveGuards.slice(2)).toEqual(["begin agent-2", "end agent-2"]);
  });

  test("passes explicit Stop intent to the manager", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");

    const result = await cancelAgentRunCommand({ agentManager: manager, logger }, "agent-1");

    expect(result).toEqual({
      agent: manager.liveAgents.get("agent-1"),
      cancelled: true,
    });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
    expect(manager.cancellationReasons).toEqual(["manual"]);
  });

  test("passes Stop intent for an idle task so its reserve hold can be latched", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "idle"));
    const result = await cancelAgentRunCommand({ agentManager: manager, logger }, "agent-1");
    expect(result.cancelled).toBe(false);
    expect(manager.cancellationReasons).toEqual(["manual"]);
  });

  test("accepts a stop when the run settles during cancellation", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    manager.settledDuringCancellationAgentIds.add("agent-1");

    await expect(
      cancelAgentRunCommand({ agentManager: manager, logger }, "agent-1"),
    ).resolves.toEqual({
      agent: manager.liveAgents.get("agent-1"),
      cancelled: false,
    });
  });

  test("archives a live agent after canceling and clearing attention", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    storage.records.set("agent-1", storedAgent("agent-1"));

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(result).toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: {
        ...storedAgent("agent-1"),
        archivedAt: "2026-05-10T10:00:00.000Z",
      },
    });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
    expect(manager.clearedAttentionAgentIds).toEqual(["agent-1"]);
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
  });

  test("archives a live internal agent without touching storage", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", { ...managedAgent("agent-1", "idle"), internal: true });

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(result).toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: null,
    });
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
    expect(storage.upserts).toEqual([]);
  });

  test("archives a live agent when its graceful cancellation is rejected", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    manager.rejectedCancellationAgentIds.add("agent-1");
    storage.records.set("agent-1", storedAgent("agent-1"));

    await expect(
      archiveAgentCommand({ agentManager: manager, agentStorage: storage, logger }, "agent-1"),
    ).resolves.toMatchObject({ agentId: "agent-1" });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
  });

  test("archives a stored agent when no live agent exists", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    storage.records.set("agent-1", storedAgent("agent-1"));

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(result.agentId).toBe("agent-1");
    expect(result.archivedAt).toEqual(expect.any(String));
    expect(result.record.archivedAt).toBe(result.archivedAt);
    expect(manager.archivedAgentIds).toEqual([]);
  });

  test("L1: an archived thread reaches the listener registered for its storage", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "idle"));
    storage.records.set("agent-1", storedAgent("agent-1"));
    const heard: StoredAgentRecord[] = [];
    registerThreadArchivedListener(storage, (record) => {
      heard.push(record);
    });

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(heard).toEqual([result.record]);
    expect(heard[0]?.archivedAt).toBe("2026-05-10T10:00:00.000Z");
  });

  test("L2: a listener that throws does not fail the archive", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "idle"));
    storage.records.set("agent-1", storedAgent("agent-1"));
    registerThreadArchivedListener(storage, () => {
      throw new Error("listener failed");
    });

    await expect(
      archiveAgentCommand({ agentManager: manager, agentStorage: storage, logger }, "agent-1"),
    ).resolves.toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: { ...storedAgent("agent-1"), archivedAt: "2026-05-10T10:00:00.000Z" },
    });
  });

  test("L3: an archived internal agent does not reach the listener", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", { ...managedAgent("agent-1", "idle"), internal: true });
    const heard: StoredAgentRecord[] = [];
    registerThreadArchivedListener(storage, (record) => {
      heard.push(record);
    });

    await archiveAgentCommand({ agentManager: manager, agentStorage: storage, logger }, "agent-1");

    expect(heard).toEqual([]);
  });

  test("L4: a stored internal or already archived thread does not reach the listener", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    storage.records.set("stored-internal", { ...storedAgent("stored-internal"), internal: true });
    storage.records.set("already-archived", {
      ...storedAgent("already-archived"),
      archivedAt: "2026-05-09T10:00:00.000Z",
    });
    const heard: string[] = [];
    registerThreadArchivedListener(storage, (record) => {
      heard.push(record.id);
    });

    await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "stored-internal",
    );
    await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "already-archived",
    );

    expect(heard).toEqual([]);
  });

  test("normalizes metadata updates and rejects empty updates", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      updateAgentCommand(
        { agentManager: manager },
        {
          agentId: "agent-1",
          name: "  Renamed agent  ",
          labels: { team: "infra" },
        },
      ),
    ).resolves.toEqual({ accepted: true, error: null });
    await expect(
      updateAgentCommand({ agentManager: manager }, { agentId: "agent-1", name: "   " }),
    ).resolves.toEqual({
      accepted: false,
      error: "Nothing to update (provide name, labels, or execution node settings)",
    });

    const executionNodes = {
      listNodes: async () => [
        { nodeId: "node_m5", fingerprint: "fp_m5" },
        { nodeId: "node_studio", fingerprint: "fp_studio" },
        { nodeId: "node_gpu", fingerprint: "fp_gpu" },
      ],
    };

    // Unknown node IDs are rejected (S7)
    await expect(
      updateAgentCommand(
        { agentManager: manager, executionNodes },
        {
          agentId: "agent-1",
          attachedNodeIds: ["node_unknown"],
        },
      ),
    ).resolves.toEqual({
      accepted: false,
      error: "Unknown execution node(s): node_unknown",
    });

    // Primary node must be one of the attached nodes (S7)
    await expect(
      updateAgentCommand(
        { agentManager: manager, executionNodes },
        {
          agentId: "agent-1",
          attachedNodeIds: ["node_m5"],
          primaryNodeId: "node_gpu",
        },
      ),
    ).resolves.toEqual({
      accepted: false,
      error: 'Primary node "node_gpu" must be one of the attached execution nodes.',
    });

    await expect(
      updateAgentCommand(
        { agentManager: manager, executionNodes },
        {
          agentId: "agent-1",
          attachedNodeIds: ["node_m5", "node_m5", "node_studio"],
          primaryNodeId: "node_studio",
          hostExcluded: true,
        },
      ),
    ).resolves.toEqual({
      accepted: true,
      error: null,
      pinEvents: [
        { kind: "attach_pin", nodeId: "node_m5", newFingerprintPrefix: "fp_m5" },
        { kind: "attach_pin", nodeId: "node_studio", newFingerprintPrefix: "fp_studio" },
      ],
    });

    expect(storage.upserts).toHaveLength(0);
    expect(manager.metadataUpdates).toEqual([
      {
        agentId: "agent-1",
        updates: {
          title: "Renamed agent",
          labels: { team: "infra" },
        },
      },
      {
        agentId: "agent-1",
        updates: {
          attachedNodeIds: ["node_m5", "node_studio"],
          attachedNodeFingerprints: {
            node_m5: "fp_m5",
            node_studio: "fp_studio",
          },
          primaryNodeId: "node_studio",
          hostExcluded: true,
        },
      },
    ]);
  });

  test("detaches an agent by clearing only the parent relationship", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", {
      ...storedAgent("agent-1"),
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        team: "infra",
      },
    });
    const manager = new FakeLifecycleAgentManager(storage);
    manager.parentWatchedAgentIds.add("agent-1");

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: "parent-agent",
      removedParentSubscription: true,
      record: {
        ...storedAgent("agent-1"),
        labels: { team: "infra" },
        updatedAt: "2026-05-10T10:30:00.000Z",
      },
    });

    expect(manager.detachedAgentIds).toEqual(["agent-1"]);
  });

  test("detach is accepted when the agent is already detached", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: null,
      removedParentSubscription: false,
      record: storedAgent("agent-1"),
    });
  });

  test("attach puts a thread back under its creator and refuses anything else", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    const dependencies = { agentManager: manager, agentStorage: storage };
    storage.records.set("creator", storedAgent("creator"));
    storage.records.set("other", storedAgent("other"));
    storage.records.set("child", { ...storedAgent("child"), createdByAgentId: "creator" });
    // Created by a thread this daemon does not hold.
    storage.records.set("orphan", { ...storedAgent("orphan"), createdByAgentId: "elsewhere" });
    // Its creator was later placed beneath it.
    storage.records.set("looped", { ...storedAgent("looped"), createdByAgentId: "below" });
    storage.records.set("below", {
      ...storedAgent("below"),
      labels: { [PARENT_AGENT_ID_LABEL]: "middle" },
    });
    storage.records.set("middle", {
      ...storedAgent("middle"),
      labels: { [PARENT_AGENT_ID_LABEL]: "looped" },
    });

    const refusals = [
      { agentId: "child", parentAgentId: "other", code: "not-creator" },
      { agentId: "orphan", parentAgentId: "elsewhere", code: "remote-parent" },
      { agentId: "looped", parentAgentId: "below", code: "loop" },
    ];
    for (const { code, ...request } of refusals) {
      await expect(attachAgentCommand(dependencies, request)).rejects.toMatchObject({ code });
    }
    expect(manager.attachedAgents).toEqual([]);

    await expect(
      attachAgentCommand(dependencies, {
        agentId: "child",
        parentAgentId: "creator",
        subscribe: true,
      }),
    ).resolves.toMatchObject({ attached: true, subscribed: true });
    expect(manager.attachedAgents).toEqual([{ agentId: "child", parentAgentId: "creator" }]);
    expect(manager.restoredParentWatches).toEqual([
      { parentAgentId: "creator", childAgentId: "child" },
    ]);
    expect(storage.records.get("child")?.createdByAgentId).toBe("creator");
  });

  test("toggling one node preserves existing pins on other nodes unless repinNodeIds is explicit (S-d/S-c)", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const existingRecord: StoredAgentRecord = {
      ...storedAgent("agent-pin"),
      config: {
        attachedNodeIds: ["node_a"],
        attachedNodeFingerprints: { node_a: "fp_a_original" },
      },
    };
    storage.records.set("agent-pin", existingRecord);
    const manager = new FakeLifecycleAgentManager(storage);
    const executionNodes = {
      listNodes: async () => [
        { nodeId: "node_a", fingerprint: "fp_a_REPLACED" },
        { nodeId: "node_b", fingerprint: "fp_b_new" },
      ],
    };

    // Adding node_b must NOT silently re-pin node_a to fp_a_REPLACED
    await expect(
      updateAgentCommand(
        { agentManager: manager, agentStorage: storage, executionNodes },
        {
          agentId: "agent-pin",
          attachedNodeIds: ["node_a", "node_b"],
        },
      ),
    ).resolves.toEqual({
      accepted: true,
      error: null,
      pinEvents: [{ kind: "attach_pin", nodeId: "node_b", newFingerprintPrefix: "fp_b_new" }],
    });

    expect(manager.metadataUpdates[0]).toEqual({
      agentId: "agent-pin",
      updates: {
        attachedNodeIds: ["node_a", "node_b"],
        attachedNodeFingerprints: {
          node_a: "fp_a_original",
          node_b: "fp_b_new",
        },
      },
    });

    // Explicit repinNodeIds deliberately re-pins ONLY node_a and passes repinnedNodeIds (F4/F6)
    await expect(
      updateAgentCommand(
        { agentManager: manager, agentStorage: storage, executionNodes },
        {
          agentId: "agent-pin",
          attachedNodeIds: ["node_a", "node_b"],
          repinNodeIds: ["node_a"],
        },
      ),
    ).resolves.toEqual({
      accepted: true,
      error: null,
      pinEvents: [
        {
          kind: "repin",
          nodeId: "node_a",
          previousFingerprintPrefix: "fp_a_origina",
          newFingerprintPrefix: "fp_a_REPLACE",
        },
        { kind: "attach_pin", nodeId: "node_b", newFingerprintPrefix: "fp_b_new" },
      ],
    });

    expect(manager.metadataUpdates[1]).toEqual({
      agentId: "agent-pin",
      updates: {
        attachedNodeIds: ["node_a", "node_b"],
        attachedNodeFingerprints: {
          node_a: "fp_a_REPLACED",
          node_b: "fp_b_new",
        },
        repinnedNodeIds: ["node_a"],
      },
    });
  });

  test("refuses attaching a Worker the parent thread does not have (F2)", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("parent-1", {
      ...storedAgent("parent-1"),
      config: { attachedNodeIds: ["node_a"], attachedNodeFingerprints: { node_a: "fp_a" } },
    });
    storage.records.set("child-1", {
      ...storedAgent("child-1"),
      createdByAgentId: "parent-1",
      config: { attachedNodeIds: ["node_a"], attachedNodeFingerprints: { node_a: "fp_a" } },
    });
    const manager = new FakeLifecycleAgentManager(storage);
    const executionNodes = {
      listNodes: async () => [
        { nodeId: "node_a", fingerprint: "fp_a" },
        { nodeId: "node_b", fingerprint: "fp_b" },
      ],
    };

    const result = await updateAgentCommand(
      { agentManager: manager, agentStorage: storage, executionNodes },
      { agentId: "child-1", attachedNodeIds: ["node_a", "node_b"] },
    );
    expect(result.accepted).toBe(false);
    expect(result.error).toMatch(/parent thread does not have this Node/i);
    expect(manager.metadataUpdates).toHaveLength(0);
    const grant = {
      agentId: "child-1",
      attachedNodeIds: ["node_b"],
      nodePolicy: { independent: true, shareWithWorkers: true },
    };
    const deps = { agentManager: manager, agentStorage: storage, executionNodes };
    const child = storage.records.get("child-1")!;
    storage.records.set("child-1", { ...child, labels: { "paseo.parent-agent-id": "parent-1" } });
    expect((await updateAgentCommand(deps, grant)).accepted).toBe(false);
    storage.records.set("child-1", child);
    expect((await updateAgentCommand(deps, grant)).accepted).toBe(true);
    expect(manager.metadataUpdates).toHaveLength(1);
    expect(storage.records.get("parent-1")?.config?.attachedNodeIds).toEqual(["node_a"]);
  });

  test.each(["live", "stored"] as const)(
    "a %s chat-only thread takes no Nodes and can still let go of them",
    async (state) => {
      const storage = new FakeLifecycleAgentStorage();
      const config = {
        toolAccess: "none" as const,
        attachedNodeIds: ["node_a"],
        attachedNodeFingerprints: { node_a: "fp_a" },
      };
      storage.records.set("chat-1", { ...storedAgent("chat-1"), config });
      const manager = new FakeLifecycleAgentManager(storage);
      if (state === "live") {
        storage.records.set("chat-1", storedAgent("chat-1"));
        manager.liveAgents.set("chat-1", { ...managedAgent("chat-1", "idle"), config });
      }
      const executionNodes = {
        listNodes: async () => [{ nodeId: "node_a", fingerprint: "fp_a_rotated" }],
      };
      const deps = { agentManager: manager, agentStorage: storage, executionNodes };

      for (const change of [
        { attachedNodeIds: ["node_a"] },
        { primaryNodeId: "node_a" },
        { repinNodeIds: ["node_a"] },
      ]) {
        expect(await updateAgentCommand(deps, { agentId: "chat-1", ...change })).toEqual({
          accepted: false,
          error: "Execution nodes cannot be attached to a chat-only thread.",
        });
      }
      expect(manager.metadataUpdates).toHaveLength(0);

      const cleared = { agentId: "chat-1", attachedNodeIds: [], primaryNodeId: null };
      expect((await updateAgentCommand(deps, cleared)).accepted).toBe(true);
      expect(manager.metadataUpdates).toHaveLength(1);
    },
  );

  test("silently drops stale already-attached removed Workers on update while rejecting newly requested unknown IDs (F3)", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-stale", {
      ...storedAgent("agent-stale"),
      config: {
        attachedNodeIds: ["node_removed", "node_a"],
        attachedNodeFingerprints: { node_removed: "fp_old", node_a: "fp_a" },
        primaryNodeId: "node_removed",
      },
    });
    const manager = new FakeLifecycleAgentManager(storage);
    const executionNodes = {
      listNodes: async () => [
        { nodeId: "node_a", fingerprint: "fp_a" },
        { nodeId: "node_b", fingerprint: "fp_b" },
      ],
    };

    // Unfiltered client list still carrying node_removed succeeds and silently drops node_removed
    const ok = await updateAgentCommand(
      { agentManager: manager, agentStorage: storage, executionNodes },
      {
        agentId: "agent-stale",
        attachedNodeIds: ["node_removed", "node_a", "node_b"],
        primaryNodeId: "node_removed",
      },
    );
    expect(ok).toEqual({
      accepted: true,
      error: null,
      droppedUnknownNodeIds: ["node_removed"],
      pinEvents: [{ kind: "attach_pin", nodeId: "node_b", newFingerprintPrefix: "fp_b" }],
    });
    expect(manager.metadataUpdates[0]).toEqual({
      agentId: "agent-stale",
      updates: {
        attachedNodeIds: ["node_a", "node_b"],
        primaryNodeId: null,
        attachedNodeFingerprints: { node_a: "fp_a", node_b: "fp_b" },
      },
    });

    // Newly requested unknown node ID is still rejected
    const bad = await updateAgentCommand(
      { agentManager: manager, agentStorage: storage, executionNodes },
      {
        agentId: "agent-stale",
        attachedNodeIds: ["node_a", "node_never_attached"],
      },
    );
    expect(bad.accepted).toBe(false);
    expect(bad.error).toMatch(/Unknown execution node\(s\): node_never_attached/);
  });

  test("sets an agent mode and returns the accepted mode", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      setAgentModeCommand({ agentManager: manager }, { agentId: "agent-1", modeId: "plan" }),
    ).resolves.toEqual({ modeId: "plan", notice: null });

    expect(manager.modeUpdates).toEqual([{ agentId: "agent-1", modeId: "plan" }]);
  });
});

function managedAgent(
  id: string,
  lifecycle: LifecycleAgentSnapshot["lifecycle"],
): LifecycleAgentSnapshot {
  return {
    id,
    cwd: "/workspace/project",
    lifecycle,
  };
}

function storedAgent(id: string): StoredAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "/workspace/project",
    createdAt: "2026-05-10T09:00:00.000Z",
    updatedAt: "2026-05-10T09:00:00.000Z",
    labels: {},
    lastStatus: "closed",
    config: null,
    persistence: null,
    archivedAt: null,
  };
}

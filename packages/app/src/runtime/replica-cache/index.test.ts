import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  type Agent,
} from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { REPLICA_ROW_SCHEMA_VERSION, ReplicaCache, replicaRowSchemasForTest } from ".";
import type { DirectoryCheckpoint } from "@/runtime/replica-cache";
import type { ReplicaHostRows, ReplicaRow, ReplicaRowChanges, ReplicaRowStore } from "./row-store";

const SERVER_ID = "cached-host";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class MemoryStorage implements ReplicaRowStore {
  readonly rows = new Map<string, ReplicaRow>();
  readonly changes: ReplicaRowChanges[] = [];
  readonly reads: Array<{
    serverId: string;
    kinds: readonly ReplicaRow["kind"][];
    ids?: readonly string[];
  }> = [];
  writes = 0;
  cleanups = 0;
  nextWriteFailure: Error | null = null;
  persistentWriteFailure: Error | null = null;
  readGate: Promise<void> | null = null;
  onRead: (() => void) | null = null;
  /** Throws once a read goes past this count, so a non-terminating read loop fails the test. */
  readLimit: number | null = null;

  private key(row: Pick<ReplicaRow, "serverId" | "kind" | "id">): string {
    return `${row.serverId}:${row.kind}:${row.id}`;
  }

  async open(): Promise<void> {}

  async read(
    serverId: string,
    kinds: readonly ReplicaRow["kind"][],
    ids?: readonly string[],
  ): Promise<ReplicaRow[]> {
    this.reads.push({ serverId, kinds, ...(ids ? { ids } : {}) });
    if (this.readLimit !== null && this.reads.length > this.readLimit) {
      throw new Error(
        `replica cache read ${this.reads.length} passed the limit of ${this.readLimit}`,
      );
    }
    this.onRead?.();
    await this.readGate;
    const acceptedKinds = new Set(kinds);
    const acceptedIds = ids ? new Set(ids) : null;
    return [...this.rows.values()].filter(
      (row) =>
        row.serverId === serverId &&
        acceptedKinds.has(row.kind) &&
        (!acceptedIds || acceptedIds.has(row.id)),
    );
  }

  async readAll(): Promise<ReplicaHostRows[]> {
    const hosts = new Map<string, ReplicaRow[]>();
    for (const row of this.rows.values()) {
      const rows = hosts.get(row.serverId) ?? [];
      rows.push(row);
      hosts.set(row.serverId, rows);
    }
    return [...hosts].map(([serverId, rows]) => ({ serverId, rows }));
  }

  async apply(changes: ReplicaRowChanges): Promise<void> {
    this.writes += 1;
    if (this.persistentWriteFailure) throw this.persistentWriteFailure;
    if (this.nextWriteFailure) {
      const error = this.nextWriteFailure;
      this.nextWriteFailure = null;
      throw error;
    }
    this.changes.push(changes);
    for (const key of changes.deletes) this.rows.delete(this.key(key));
    for (const row of changes.upserts) this.rows.set(this.key(row), row);
  }

  async deleteHost(serverId: string): Promise<void> {
    for (const [key, row] of this.rows) if (row.serverId === serverId) this.rows.delete(key);
  }

  async renameHost(oldServerId: string, newServerId: string): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.serverId !== oldServerId) continue;
      this.rows.delete(key);
      const renamed = { ...row, serverId: newServerId };
      this.rows.set(this.key(renamed), renamed);
    }
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }
}

const noLegacyCleanup = { clearLegacyCache: async () => undefined };

function createCache(storage: MemoryStorage, maxBytes?: number): ReplicaCache {
  const cache = new ReplicaCache(storage, {
    ...noLegacyCleanup,
    ...(maxBytes ? { maxBytes } : {}),
  });
  cache.setHosts([SERVER_ID]);
  return cache;
}

function requireTimelineRow(storage: MemoryStorage): ReplicaRow {
  const row = [...storage.rows.values()].find((candidate) => candidate.kind === "timeline");
  if (!row) throw new Error("timeline row was not written");
  return row;
}

function agent(id = "agent-1"): Agent {
  return {
    ...normalizeAgentSnapshot(
      {
        id,
        provider: "codex",
        cwd: "/repo/paseo",
        workspaceId: "workspace-1",
        model: null,
        createdAt: "2026-07-18T08:00:00.000Z",
        updatedAt: "2026-07-18T08:01:00.000Z",
        lastUserMessageAt: "2026-07-18T08:01:00.000Z",
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        createdByAgentId: null,
        title: "Cached agent",
        labels: {},
      },
      SERVER_ID,
    ),
    projectPlacement: null,
  };
}

function workspacePayload(): WorkspaceDescriptorPayload {
  return {
    id: "workspace-1",
    projectId: "project-1",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: "/repo/paseo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "running",
    statusEnteredAt: "2026-07-18T08:00:00.000Z",
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function timelineItem(text = "Cached"): StreamItem {
  return {
    kind: "assistant_message",
    id: "message-1",
    text,
    timestamp: new Date("2026-07-18T08:02:00.000Z"),
    timelineCursor: { epoch: "epoch-1", seq: 12 },
    // A reloaded reply keeps the model its provider reported.
    model: "claude-opus-4-7",
  };
}

function directory(
  checkpoint: DirectoryCheckpoint = { agents: { generation: "g", afterSeq: 12 } },
) {
  const cachedAgent = agent();
  const workspace = normalizeWorkspaceDescriptor(workspacePayload());
  const project = normalizeProjectDescriptor({
    projectId: "project-1",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    projectKind: "git",
  });
  return {
    agents: new Map([[cachedAgent.id, cachedAgent]]),
    workspaces: new Map([[workspace.id, workspace]]),
    projects: new Map([[project.projectId, project]]),
    checkpoint,
  };
}

function timeline(text = "Cached") {
  return {
    agentId: "agent-1",
    items: [timelineItem(text)],
    range: { epoch: "epoch-1", startSeq: 1, endSeq: 12 },
    hasOlder: true,
  };
}

function commitDirectory(
  cache: ReplicaCache,
  serverId: string,
  value: ReturnType<typeof directory>,
): void {
  cache.commitDirectoryMutations(
    serverId,
    [
      ...Array.from(value.agents.values(), (cachedAgent) => ({
        kind: "agent" as const,
        type: "upsert" as const,
        id: cachedAgent.id,
        value: cachedAgent,
      })),
      ...Array.from(value.workspaces.values(), (workspace) => ({
        kind: "workspace" as const,
        type: "upsert" as const,
        id: workspace.id,
        value: workspace,
      })),
      ...Array.from(value.projects.values(), (project) => ({
        kind: "project" as const,
        type: "upsert" as const,
        id: project.projectId,
        value: project,
      })),
    ],
    value.checkpoint,
  );
}

function deleteDirectory(cache: ReplicaCache, serverId: string): void {
  cache.commitDirectoryMutations(serverId, [
    { kind: "agent", type: "delete", id: "agent-1" },
    { kind: "workspace", type: "delete", id: "workspace-1" },
    { kind: "project", type: "delete", id: "project-1" },
  ]);
}

async function cacheWithoutBackgroundVisibility() {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  commitDirectory(writer, SERVER_ID, baseline);
  writer.commitTimeline(SERVER_ID, "agent-1", timeline());
  await writer.flush();
  const key = `${SERVER_ID}:workspace:workspace-1`;
  const row = storage.rows.get(key)!;
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  delete payload.background;
  storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });

  return { storage, baseline, reader: createCache(storage) };
}

async function expectLegacyWorkspaceRefresh({
  storage,
  baseline,
  reader,
}: Awaited<ReturnType<typeof cacheWithoutBackgroundVisibility>>): Promise<void> {
  const restored = await reader.readDirectory(SERVER_ID);
  expect(restored.workspaces.size).toBe(0);
  expect(restored.checkpoint).toEqual({
    agents: baseline.checkpoint.agents,
    projects: baseline.checkpoint.projects,
  });
  expect(restored.agents).toEqual(baseline.agents);
  expect(restored.projects).toEqual(baseline.projects);
  expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
  expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual(
    restored.checkpoint,
  );

  baseline.workspaces.set(
    "workspace-1",
    normalizeWorkspaceDescriptor({ ...workspacePayload(), background: true }),
  );
  reader.replaceDirectoryBaseline(SERVER_ID, baseline);
  await reader.flush();
  const refreshed = await createCache(storage).readDirectory(SERVER_ID);
  expect(refreshed.workspaces.get("workspace-1")?.background).toBe(true);
  expect(refreshed.checkpoint).toEqual(baseline.checkpoint);
}

describe("ReplicaCache", () => {
  it("persists the complete newest turn beyond the cache item target", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const items = Array.from({ length: 60 }, (_, index) => ({
      ...timelineItem(`item-${index}`),
      id: `item-${index}`,
      turnId: "long-run",
    }));
    writer.commitTimeline(SERVER_ID, "agent-1", { ...timeline(), items });
    await writer.flush();
    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items.map((item) => item.id)).toEqual(items.map((item) => item.id));
    expect(restored?.range).toBeNull();
  });

  it("preserves workspace sorting timestamps across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory();
    const workspace = normalizeWorkspaceDescriptor({
      ...workspacePayload(),
      createdAt: "2026-07-18T08:00:00.000Z",
      lastUserMessageAt: "2026-07-18T09:00:00.000Z",
    });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();
    const reader = createCache(storage);
    expect((await reader.readDirectory(SERVER_ID)).workspaces.get(workspace.id)).toEqual(workspace);
    expect((await reader.readWorkspace(SERVER_ID, workspace.id))?.workspace).toEqual(workspace);
  });

  it.each(["createdAt", "lastUserMessageAt", "terminalFinished"])(
    "refetches workspaces cached without %s",
    async (field) => {
      const cached = await cacheWithoutBackgroundVisibility();
      const key = `${SERVER_ID}:workspace:workspace-1`;
      const row = cached.storage.rows.get(key)!;
      const payload = JSON.parse(row.payload);
      payload.background = false;
      delete payload[field];
      cached.storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });
      await expectLegacyWorkspaceRefresh(cached);
    },
  );

  it.each([true, false, undefined])(
    "preserves background visibility (%s) when reopening a cached workspace",
    async (background) => {
      const storage = new MemoryStorage();
      const writer = createCache(storage);
      const baseline = directory();
      baseline.workspaces.set(
        "workspace-1",
        normalizeWorkspaceDescriptor({ ...workspacePayload(), background }),
      );
      commitDirectory(writer, SERVER_ID, baseline);
      await writer.flush();

      const reader = createCache(storage);
      expect(
        (await reader.readDirectory(SERVER_ID)).workspaces.get("workspace-1")?.background,
      ).toBe(background ?? false);
      expect((await reader.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.background).toBe(
        background ?? false,
      );
    },
  );

  it("refetches workspaces cached without background visibility after a directory read", async () => {
    const cached = await cacheWithoutBackgroundVisibility();

    await expectLegacyWorkspaceRefresh(cached);
  });

  it("refetches workspaces cached without background visibility after a workspace read", async () => {
    const cached = await cacheWithoutBackgroundVisibility();

    expect(await cached.reader.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    await expectLegacyWorkspaceRefresh(cached);
  });

  it("rejects pre-baseline-fix checkpoints without discarding cached rows or timelines", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory();
    writer.replaceDirectoryBaseline(SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    await storage.apply({
      deletes: [],
      upserts: [
        {
          serverId: SERVER_ID,
          kind: "checkpoint",
          id: "singleton",
          payload: JSON.stringify(baseline.checkpoint),
        },
      ],
    });

    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(restored.checkpoint).toBeUndefined();
    expect([...restored.workspaces.keys()]).toEqual([...baseline.workspaces.keys()]);
    expect([...restored.projects.keys()]).toEqual([...baseline.projects.keys()]);
    expect([...restored.agents.keys()]).toEqual([...baseline.agents.keys()]);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    expect(await storage.read(SERVER_ID, ["checkpoint"])).toEqual([]);

    reader.replaceDirectoryBaseline(SERVER_ID, baseline);
    await reader.flush();
    expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual(
      baseline.checkpoint,
    );
  });

  it("does nothing until an owner explicitly commits data", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);

    await cache.flush();

    expect(storage.writes).toBe(0);
    expect(storage.rows.size).toBe(0);
  });

  it("round-trips explicit directory and timeline commits", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const state = directory();
    const tasks = [
      {
        id: "item-1",
        text: "Verify the unopened thread",
        completed: false,
        status: "blocked" as const,
      },
    ];
    const journal = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        sequence: 1,
        timestamp: "2026-10-09T12:00:00Z",
        text: "First decision",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        sequence: 2,
        timestamp: "2026-10-09T11:00:00Z",
        text: "Later progress",
      },
    ];
    state.agents.get("agent-1")!.journal = journal;
    state.agents.get("agent-1")!.tasks = tasks;
    commitDirectory(writer, SERVER_ID, state);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const restoredTimeline = await reader.readTimeline(SERVER_ID, "agent-1");

    expect(restoredDirectory.agents.get("agent-1")?.title).toBe("Cached agent");
    expect(restoredDirectory.agents.get("agent-1")?.tasks).toEqual(tasks);
    expect(restoredDirectory.agents.get("agent-1")?.journal).toEqual(journal);
    expect(restoredDirectory.workspaces.get("workspace-1")?.name).toBe("main");
    expect(restoredDirectory.projects.get("project-1")?.projectDisplayName).toBe("Paseo");
    expect(restoredDirectory.checkpoint).toEqual({ agents: { generation: "g", afterSeq: 12 } });
    expect(restoredTimeline).toEqual(timeline());
  });

  it("refreshes legacy workspace metadata without dropping agent history", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const state = directory({
      agents: { generation: "g", afterSeq: 12 },
      workspaces: { generation: "w", afterSeq: 9 },
    });
    state.workspaces.get("workspace-1")!.protected = true;
    const membership = {
      installationId: "installation",
      projectId: "project-1",
      serverId: SERVER_ID,
      role: "factory" as const,
    };
    state.workspaces.get("workspace-1")!.factoryMembership = membership;
    commitDirectory(writer, SERVER_ID, state);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const fresh = await createCache(storage).readDirectory(SERVER_ID);
    expect(fresh.workspaces.get("workspace-1")).toMatchObject({
      protected: true,
      factoryMembership: membership,
    });
    const rewriteWorkspaceRows = (change: (payload: Record<string, unknown>) => void) => {
      for (const [key, row] of storage.rows) {
        if (row.kind !== "workspace") continue;
        const payload = JSON.parse(row.payload);
        change(payload);
        storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });
      }
    };
    // Rows cached before 2026-12-23 carry the retired flag and stay usable.
    rewriteWorkspaceRows((payload) => (payload.standing = true));
    const updated = await createCache(storage).readDirectory(SERVER_ID);
    expect(updated.workspaces.get("workspace-1")?.protected).toBe(true);
    expect(updated.checkpoint).toEqual(state.checkpoint);
    rewriteWorkspaceRows((payload) => delete payload.protected);
    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(restored.checkpoint).toEqual({ agents: { generation: "g", afterSeq: 12 } });
    expect(restored.agents.get("agent-1")?.title).toBe("Cached agent");
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
  });

  it("preserves pending timeline updates across directory baseline replacement", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("Latest visible reply"));
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(
      timeline("Latest visible reply"),
    );
  });

  it("preserves clearing a timeline across directory baseline replacement", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    writer.commitTimeline(SERVER_ID, "agent-1", { ...timeline(), items: [], range: null });
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual({
      ...timeline(),
      items: [],
      range: null,
      hasOlder: false,
    });
  });

  it("serializes and writes only keyed directory mutations", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    const changed = agent("changed-agent");
    let titleReads = 0;
    Object.defineProperty(changed, "title", {
      configurable: true,
      enumerable: true,
      get: () => {
        titleReads += 1;
        return "Changed agent";
      },
    });

    cache.commitDirectoryMutations(
      SERVER_ID,
      [{ kind: "agent", type: "upsert", id: changed.id, value: changed }],
      { agents: { generation: "g", afterSeq: 13 } },
    );

    expect(titleReads).toBe(0);
    await cache.flush();
    expect(titleReads).toBe(1);
    expect(storage.changes).toHaveLength(1);
    expect(storage.changes[0]?.upserts.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "agent", id: "changed-agent" },
      { kind: "checkpoint", id: "singleton" },
    ]);
    expect(storage.changes[0]?.deletes).toEqual([]);
  });

  it("round-trips identified and anonymous open turns without changing protocol status", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const identified = agent("identified");
    identified.turn = {
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date("2026-08-31T12:00:00.000Z"),
      cancellationRequestId: null,
    };
    const anonymous = agent("anonymous");
    anonymous.turn = {
      phase: "open",
      turnId: null,
      startedAt: null,
      cancellationRequestId: null,
    };
    writer.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: identified.id, value: identified },
      { kind: "agent", type: "upsert", id: anonymous.id, value: anonymous },
    ]);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.agents.get("identified")).toMatchObject({
      status: "idle",
      turn: {
        phase: "open",
        turnId: "turn-1",
        startedAt: new Date("2026-08-31T12:00:00.000Z"),
        cancellationRequestId: null,
      },
    });
    expect(restored.agents.get("anonymous")).toMatchObject({
      status: "idle",
      turn: {
        phase: "open",
        turnId: null,
        startedAt: null,
        cancellationRequestId: null,
      },
    });
  });

  it("coalesces timeline values before serialization", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    let textReads = 0;
    const changedTimeline = timeline();
    Object.defineProperty(changedTimeline.items[0], "text", {
      configurable: true,
      enumerable: true,
      get: () => {
        textReads += 1;
        return "Latest";
      },
    });

    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    cache.commitTimeline(SERVER_ID, "agent-1", changedTimeline);

    expect(textReads).toBe(0);
    await cache.flush();
    expect(textReads).toBe(1);
    expect(storage.changes[0]?.upserts.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "timeline", id: "agent-1" },
    ]);
  });

  it("does not rewrite identical persisted directory and timeline rows", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    const baseline = directory();
    cache.replaceDirectoryBaseline(SERVER_ID, baseline);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Latest reply"));
    await cache.flush();
    const initialWrites = storage.writes;

    cache.replaceDirectoryBaseline(SERVER_ID, baseline);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Latest reply"));
    await cache.flush();

    expect(storage.writes).toBe(initialWrites);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("New reply"));
    await cache.flush();
    expect(storage.writes).toBe(initialWrites + 1);
    expect(storage.changes.at(-1)?.upserts.map((row) => row.kind)).toEqual(["timeline"]);
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline("New reply"));
  });

  for (const flushRefresh of [true, false]) {
    it(`preserves unchanged host refresh priority with ${flushRefresh ? "separate" : "shared"} persistence`, async () => {
      const storage = new MemoryStorage();
      const hostIds = [SERVER_ID, "older-host", "growing-host"];
      const writer = new ReplicaCache(storage, noLegacyCleanup);
      writer.setHosts(hostIds);
      for (const hostId of hostIds) {
        writer.commitTimeline(hostId, "agent-1", timeline("x".repeat(100)));
      }
      await writer.flush();
      const initialBytes = [...storage.rows.values()].reduce(
        (total, row) => total + Buffer.byteLength(row.payload),
        0,
      );
      const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: initialBytes + 50 });
      cache.setHosts(hostIds);
      const initialWrites = storage.writes;

      cache.commitTimeline(SERVER_ID, "agent-1", timeline("x".repeat(100)));
      if (flushRefresh) {
        await cache.flush();
        expect(storage.writes).toBe(initialWrites);
      }
      cache.commitTimeline("growing-host", "agent-1", timeline("x".repeat(200)));
      await cache.flush();

      expect(storage.writes).toBe(initialWrites + 1);
      const reader = new ReplicaCache(storage, noLegacyCleanup);
      reader.setHosts(hostIds);
      expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline("x".repeat(100)));
      expect(await reader.readTimeline("older-host", "agent-1")).toBeUndefined();
      expect(await reader.readTimeline("growing-host", "agent-1")).toEqual(
        timeline("x".repeat(200)),
      );
    });
  }

  it("retains unchanged baseline survivors after reload while deleting a removed row", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const initial = directory();
    initial.agents.set("removed-agent", agent("removed-agent"));
    writer.replaceDirectoryBaseline(SERVER_ID, initial);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const initialWrites = storage.writes;
    const cache = createCache(storage);
    const replacement = directory();

    cache.replaceDirectoryBaseline(SERVER_ID, replacement);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline());
    await cache.flush();

    expect(storage.writes).toBe(initialWrites + 1);
    expect(storage.changes.at(-1)).toMatchObject({
      upserts: [],
      deletes: [{ serverId: SERVER_ID, kind: "agent", id: "removed-agent" }],
    });
    const reader = createCache(storage);
    expect(await reader.readDirectory(SERVER_ID)).toEqual(replacement);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    reader.replaceDirectoryBaseline(SERVER_ID, replacement);
    reader.commitTimeline(SERVER_ID, "agent-1", timeline());
    await reader.flush();
    expect(storage.writes).toBe(initialWrites + 1);
    expect(await createCache(storage).readDirectory(SERVER_ID)).toEqual(replacement);
  });

  it("never reads directory rows older than an accepted deferred deletion", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    expect((await cache.readDirectory(SERVER_ID)).projects.size).toBe(0);
  });

  it("does not return an accepted agent that storage rejected", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    storage.persistentWriteFailure = new Error("disk unavailable");
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    const result = await cache.readAgent(SERVER_ID, "agent-1");

    expect(storage.rows.size).toBe(0);
    expect(result).toBeUndefined();
  });

  it("fails closed when an accepted deletion cannot be persisted before a read", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.nextWriteFailure = new Error("disk busy");

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
  });

  it("gives up a read instead of retrying while the store keeps rejecting writes", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.persistentWriteFailure = new Error("QuotaExceededError");
    storage.reads.length = 0;
    storage.readLimit = 5;

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    expect(storage.reads.length).toBeLessThanOrEqual(1);
  });

  it("still reads a host whose rows are stored when another host's write is rejected", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, noLegacyCleanup);
    cache.setHosts([SERVER_ID, "other-host"]);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.persistentWriteFailure = new Error("QuotaExceededError");

    commitDirectory(cache, "other-host", directory());

    expect((await cache.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.id).toBe("workspace-1");
  });

  it("discards an in-flight read across host removal and reactivation", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const started = deferred();
    const release = deferred();
    storage.onRead = started.resolve;
    storage.readGate = release.promise;

    const reading = cache.readAgent(SERVER_ID, "agent-1");
    await started.promise;
    cache.setHosts([]);
    cache.setHosts([SERVER_ID]);
    release.resolve();

    expect(await reading).toBeUndefined();
  });

  it("discards a durable read when the host changes while it is in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const started = deferred();
    const release = deferred();
    storage.onRead = started.resolve;
    storage.readGate = release.promise;

    const reading = cache.readAgent(SERVER_ID, "agent-1");
    await started.promise;
    deleteDirectory(cache, SERVER_ID);
    release.resolve();

    expect(await reading).toBeUndefined();
  });

  it("retries a timeline read when that same timeline changes in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    await cache.flush();
    storage.onRead = () => {
      storage.onRead = null;
      cache.commitTimeline(SERVER_ID, "agent-1", timeline("New"));
    };

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem("New")]);
    expect(storage.reads).toHaveLength(2);
  });

  it("discards a requested row removed by a directory baseline replacement in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const replacement = directory();
    replacement.agents.clear();
    storage.onRead = () => {
      storage.onRead = null;
      cache.replaceDirectoryBaseline(SERVER_ID, replacement);
    };

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    expect(storage.reads).toHaveLength(2);
  });

  it("never reads a timeline older than an accepted deferred replacement", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    await cache.flush();

    cache.commitTimeline(SERVER_ID, "agent-1", timeline("New"));

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem("New")]);
  });

  it("retains the exact compaction artifact across a cache reload", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const item: StreamItem = {
      kind: "compaction",
      id: "compact-row",
      compactionId: "boundary-1",
      status: "completed",
      preTokens: 12345,
      trigger: "auto",
      timestamp: new Date("2026-10-07T08:00:00Z"),
      timelineCursor: { epoch: "epoch-1", seq: 12 },
      inspection: {
        summary: { type: "text", text: "  Original summary\n" },
        postTokens: 345,
        firstKeptEntryId: "entry-42",
      },
    };
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [item],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: false,
    });
    await writer.flush();
    expect((await createCache(storage).readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([item]);
  });

  it("retains profile switch markers across a cache reload", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const item: StreamItem = {
      kind: "profile_switch",
      id: "profile_switch_switch-1",
      switchId: "switch-1",
      reason: "manual",
      from: { provider: "claude", model: null, profileName: "Claude 1" },
      to: { provider: "codex", model: "gpt-5.5", profileId: "profile-2", profileName: "Codex 2" },
      carriedContextChars: 1200,
      timestamp: new Date("2026-10-22T08:00:00Z"),
      timelineCursor: { epoch: "epoch-1", seq: 7 },
    };
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [item],
      range: { epoch: "epoch-1", startSeq: 7, endSeq: 7 },
      hasOlder: false,
    });
    await writer.flush();
    expect((await createCache(storage).readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([item]);
  });

  it("round-trips plugin timeline items", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const pluginItem: StreamItem = {
      kind: "plugin",
      id: "reports/test-report/1",
      pluginId: "reports",
      pluginItemId: "test-report/1",
      itemKind: "test-report",
      version: 1,
      data: { passed: 4, failed: 0 },
      timestamp: new Date("2026-07-18T08:02:00.000Z"),
      timelineCursor: { epoch: "epoch-1", seq: 12 },
    };
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [pluginItem],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: true,
    });
    await writer.flush();

    const reader = createCache(storage);
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([pluginItem]);
  });

  it("drops cached plugin timeline items without a plugin-local id", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const pluginItem = {
      kind: "plugin",
      id: "reports/test-report/1",
      pluginId: "reports",
      pluginItemId: "test-report/1",
      itemKind: "test-report",
      version: 1,
      data: { passed: 4 },
      timestamp: new Date("2026-07-18T08:02:00.000Z"),
    } satisfies StreamItem;
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [pluginItem],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: true,
    });
    await writer.flush();
    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as { items: Array<Record<string, unknown>> };
    delete payload.items[0]?.pluginItemId;
    storage.rows.set(`${row.serverId}:${row.kind}:${row.id}`, {
      ...row,
      payload: JSON.stringify(payload),
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("refetches old cached Markdown fragments instead of offering them as whole messages", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as { items: Array<Record<string, unknown>> };
    Object.assign(payload.items[0]!, { blockGroupId: "message-1", blockIndex: 0 });
    storage.rows.set(`${row.serverId}:${row.kind}:${row.id}`, {
      ...row,
      payload: JSON.stringify(payload),
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("keeps unavailable-provider conversations readable after cache hydration", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const saved = directory();
    saved.agents.get("agent-1")!.providerUnavailable = true;
    commitDirectory(writer, SERVER_ID, saved);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const reader = createCache(storage);
    expect((await reader.readAgent(SERVER_ID, "agent-1"))?.providerUnavailable).toBe(true);
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem()]);
  });

  it("reads one requested agent and the focused timeline without scanning directory rows", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const reader = createCache(storage);
    expect((await reader.readAgent(SERVER_ID, "agent-1"))?.id).toBe("agent-1");
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem()]);
    expect(storage.reads).toEqual([
      { serverId: SERVER_ID, kinds: ["agent"], ids: ["agent-1"] },
      { serverId: SERVER_ID, kinds: ["timeline"], ids: ["agent-1"] },
    ]);
  });

  it("reads one requested workspace and its project without scanning the directory", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    const restored = await reader.readWorkspace(SERVER_ID, "workspace-1");

    expect(restored?.workspace.id).toBe("workspace-1");
    expect(restored?.project?.projectId).toBe("project-1");
    expect(storage.reads).toEqual([
      { serverId: SERVER_ID, kinds: ["workspace"], ids: ["workspace-1"] },
      { serverId: SERVER_ID, kinds: ["project"], ids: ["project-1"] },
    ]);
  });

  it("treats a corrupt row as a scoped miss", async () => {
    const storage = new MemoryStorage();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });
    storage.rows.set(`${SERVER_ID}:project:project-1`, {
      serverId: SERVER_ID,
      kind: "project",
      id: "project-1",
      payload: JSON.stringify({
        projectId: "project-1",
        projectDisplayName: "Paseo",
        projectCustomName: null,
        projectCustomIconRevision: null,
        projectColor: null,
        projectRootPath: "/repo/paseo",
        projectKind: "git",
      }),
    });
    const cache = createCache(storage);

    const restored = await cache.readDirectory(SERVER_ID);

    expect(restored.agents.size).toBe(0);
    expect(restored.projects.get("project-1")?.projectDisplayName).toBe("Paseo");
    expect(storage.rows.has(`${SERVER_ID}:agent:agent-1`)).toBe(false);
    expect(storage.rows.has(`${SERVER_ID}:project:project-1`)).toBe(true);
  });

  it("removes a targeted corrupt row from eviction bookkeeping", async () => {
    const otherServerId = "other-host";
    const storage = new MemoryStorage();
    const writer = new ReplicaCache(storage, noLegacyCleanup);
    writer.setHosts([SERVER_ID, otherServerId]);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    commitDirectory(writer, otherServerId, directory());
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: `{${"x".repeat(5_000)}`,
    });
    const initialBytes = [...storage.rows.values()].reduce(
      (total, row) => total + Buffer.byteLength(row.payload),
      0,
    );
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: initialBytes + 100 });
    cache.setHosts([SERVER_ID, otherServerId]);
    commitDirectory(cache, otherServerId, directory());
    await cache.flush();

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    cache.commitTimeline(otherServerId, "agent-1", timeline("x".repeat(1_000)));
    await cache.flush();

    expect(storage.rows.has(`${SERVER_ID}:timeline:agent-1`)).toBe(true);
  });

  it("atomically removes a targeted corrupt row and its matching persisted cursor", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(
      writer,
      SERVER_ID,
      directory({
        agents: { generation: "g", afterSeq: 12 },
        projects: { generation: "g", afterSeq: 4 },
      }),
    );
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });

    expect(await createCache(storage).readAgent(SERVER_ID, "agent-1")).toBeUndefined();

    expect(storage.changes.at(-1)).toMatchObject({
      deletes: [{ serverId: SERVER_ID, kind: "agent", id: "agent-1" }],
      upserts: [{ serverId: SERVER_ID, kind: "checkpoint", id: "singleton" }],
    });
    expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
  });

  it("drops only the cursor whose cached entity baseline is corrupt", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(
      writer,
      SERVER_ID,
      directory({
        agents: { generation: "g", afterSeq: 12 },
        projects: { generation: "g", afterSeq: 4 },
      }),
    );
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
    expect(storage.changes.at(-1)).toMatchObject({
      deletes: [{ serverId: SERVER_ID, kind: "agent", id: "agent-1" }],
      upserts: [{ serverId: SERVER_ID, kind: "checkpoint", id: "singleton" }],
    });
    const reopened = await createCache(storage).readDirectory(SERVER_ID);
    expect(reopened.checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
  });

  it("commits directory rows and their checkpoint in one storage transaction", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);

    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    expect(storage.changes).toHaveLength(1);
    expect(storage.changes[0]?.upserts.map((row) => row.kind).sort()).toEqual([
      "agent",
      "checkpoint",
      "project",
      "workspace",
    ]);
  });

  it("retries an explicit commit after a storage failure", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    storage.nextWriteFailure = new Error("disk busy");
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Retry me"));

    await cache.flush();
    expect(storage.rows.size).toBe(0);
    await cache.flush();

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([
      timelineItem("Retry me"),
    ]);
  });

  it("reads a persisted timeline across a concurrent directory commit", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Persisted timeline"));
    await cache.flush();
    storage.onRead = () => {
      storage.onRead = null;
      commitDirectory(cache, SERVER_ID, directory());
    };

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([
      timelineItem("Persisted timeline"),
    ]);
  });

  it("rebuilds every directory row before restoring its checkpoint after eviction", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: 2_500 });
    cache.setHosts([SERVER_ID, "other-host"]);
    const cachedDirectory = directory();
    commitDirectory(cache, SERVER_ID, cachedDirectory);
    await cache.flush();
    commitDirectory(cache, "other-host", cachedDirectory);
    await cache.flush();
    expect([...storage.rows.values()].some((row) => row.serverId === SERVER_ID)).toBe(false);

    cache.commitDirectoryMutations(
      SERVER_ID,
      [{ kind: "agent", type: "upsert", id: "agent-1", value: agent() }],
      { agents: { generation: "new-generation", afterSeq: 99 } },
    );
    await cache.flush();

    expect([...storage.rows.values()].some((row) => row.serverId === SERVER_ID)).toBe(false);
    expect((await cache.readDirectory(SERVER_ID)).checkpoint).toBeUndefined();

    cache.replaceDirectoryBaseline(SERVER_ID, cachedDirectory);
    await cache.flush();

    expect(
      [...storage.rows.values()]
        .filter((row) => row.serverId === SERVER_ID)
        .map((row) => row.kind)
        .sort(),
    ).toEqual(["agent", "checkpoint", "project", "workspace"]);
  });

  it("runs legacy cleanup once when storage is first used", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, {
      clearLegacyCache: async () => {
        storage.cleanups += 1;
      },
    });
    cache.setHosts([SERVER_ID]);

    await cache.readAgent(SERVER_ID, "missing");
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    expect(storage.cleanups).toBe(1);
  });

  describe.each(["timeline", "directory"] as const)(
    "while another agent streams %s updates",
    (kind) => {
      async function streamingCache() {
        const storage = new MemoryStorage();
        const cache = createCache(storage);
        commitDirectory(cache, SERVER_ID, directory());
        cache.commitTimeline(SERVER_ID, "agent-1", timeline());
        await cache.flush();
        const readsBefore = storage.reads.length;
        const writesBefore = storage.writes;
        let chunks = 0;
        storage.onRead = () => {
          if (chunks >= 200) return;
          chunks += 1;
          if (kind === "timeline") {
            cache.commitTimeline(SERVER_ID, "agent-2", {
              ...timeline(`chunk ${chunks}`),
              agentId: "agent-2",
            });
          } else {
            cache.commitDirectoryMutations(
              SERVER_ID,
              [{ type: "upsert", kind: "agent", id: "agent-2", value: agent("agent-2") }],
              { agents: { generation: "g", afterSeq: 12 + chunks } },
            );
          }
        };
        return {
          cache,
          expectReads: (count: number, writes = 0) => {
            expect(storage.reads.length - readsBefore).toBe(count);
            expect(storage.writes - writesBefore).toBe(writes);
            expect(chunks).toBe(count);
          },
        };
      }

      it("reads another cached agent without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect((await cache.readAgent(SERVER_ID, "agent-1"))?.title).toBe("Cached agent");
        expectReads(1);
        await cache.flush();
      });

      it("reads another cached workspace without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect((await cache.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.name).toBe("main");
        expectReads(2, 1);
        await cache.flush();
      });

      it("reads another cached timeline without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect(await cache.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
        expectReads(1);
        await cache.flush();
      });
    },
  );

  it("reads the directory after persisting a pending baseline replacement", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    cache.commitTimeline(SERVER_ID, "agent-1", timeline());
    await cache.flush();
    const replacement = directory({ agents: { generation: "g2", afterSeq: 1 } });
    replacement.projects.clear();
    replacement.agents.set("agent-2", agent("agent-2"));
    cache.replaceDirectoryBaseline(SERVER_ID, replacement);

    const read = await cache.readDirectory(SERVER_ID);

    expect([...read.agents.keys()].sort()).toEqual(["agent-1", "agent-2"]);
    expect(read.projects.size).toBe(0);
    expect(read.checkpoint).toEqual({ agents: { generation: "g2", afterSeq: 1 } });
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    expect(storage.writes).toBe(2);
  });
});

it("retains semantic agent messages across disk-cache reconstruction", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const value = timeline();
  value.items = [
    {
      kind: "tool_call",
      id: "delivery",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 12 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "delivery",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Done" },
          agentMessage: {
            event: "finished",
            sender: { id: "remote::worker", title: "Reviewer" },
            text: "Done",
          },
        },
      },
    },
  ];
  writer.commitTimeline(SERVER_ID, "agent-1", value);
  await writer.flush();
  expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toEqual(value);
});

it("persists and restores isSummary on cached agents so unopened summary threads still hydrate", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const summaryAgent = { ...agent("agent-summary"), isSummary: true };
  const fullAgent = agent("agent-full");
  writer.commitDirectoryMutations(SERVER_ID, [
    { kind: "agent", type: "upsert", id: summaryAgent.id, value: summaryAgent },
    { kind: "agent", type: "upsert", id: fullAgent.id, value: fullAgent },
  ]);
  await writer.flush();

  const reader = createCache(storage);
  const restoredDirectory = await reader.readDirectory(SERVER_ID);
  expect(restoredDirectory.agents.get("agent-summary")?.isSummary).toBe(true);
  expect(restoredDirectory.agents.get("agent-full")?.isSummary).toBeUndefined();

  const restoredSingle = await reader.readAgent(SERVER_ID, "agent-summary");
  expect(restoredSingle?.isSummary).toBe(true);
});

it("restores a saved thread's profile, holds and Nodes without losing the thread list's place", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const detail: Partial<Agent> = {
    profile: { id: "profile-1", name: "Builder" },
    quotaPausedAt: "2026-07-18T08:05:00.000Z",
    usageLimitHold: { stoppedAt: "2026-07-18T08:05:00.000Z", attempts: 0 },
    importHold: { since: "2026-07-18T08:05:00.000Z", source: "folder" },
    deleteCheckOff: true,
    historyLookup: { switchId: "switch-1", scope: "all" },
    createdByAgentId: "agent-0",
    permissionWatchedByCreator: true,
    stopSeenByParentAt: "2026-07-18T08:06:00.000Z",
    stopHandledByParentAt: "2026-07-18T08:07:00.000Z",
    resultSummary: "Every check passed.",
    lastUsage: { contextWindowMaxTokens: 200_000, contextWindowUsedTokens: 50_000 },
    runtimeInfo: { provider: "codex", sessionId: "session-1", model: "model-1" },
    nodePolicy: { independent: true, shareWithWorkers: false },
    attachedNodeIds: ["node-1"],
    primaryNodeId: "node-1",
    hostExcluded: true,
    mismatchedNodeIds: ["node-1"],
  };
  commitDirectory(writer, SERVER_ID, {
    ...directory(),
    agents: new Map([["agent-1", { ...agent(), ...detail }]]),
  });
  await writer.flush();

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(restored.agents.get("agent-1")).toMatchObject(detail);
  expect(restored.checkpoint?.agents).toEqual({ generation: "g", afterSeq: 12 });
});

it.each<{ saved: string; detail: Partial<Agent> }>([
  {
    saved: "has an open approval",
    detail: {
      pendingPermissions: [
        {
          id: "permission-1",
          provider: "codex",
          name: "Bash",
          kind: "tool",
          input: { command: "ls" },
        },
      ],
    },
  },
  { saved: "had gone quiet", detail: { quietSince: "2026-07-18T08:05:00.000Z" } },
])(
  "preserves the agents delta cursor and marks the specific row stale when a saved thread $saved",
  async ({ detail }) => {
    const storage = new MemoryStorage();
    const checkpoint = {
      agents: { generation: "g", afterSeq: 12 },
      workspaces: { generation: "g", afterSeq: 12 },
    };
    const waiting: Agent = { ...agent(), ...detail };
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, {
      ...directory(checkpoint),
      agents: new Map([[waiting.id, waiting]]),
    });
    await writer.flush();

    // The saved copy omits ephemeral fields, so the specific row is reported in staleAgentIds
    // while keeping the agents incremental sync cursor intact.
    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect([...restored.agents.keys()]).toEqual(["agent-1"]);
    expect(restored.checkpoint).toEqual(checkpoint);
    expect(restored.staleAgentIds).toEqual(["agent-1"]);

    // A restored thread saved again before live refresh confirms it still stays marked stale.
    reader.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: "agent-1", value: restored.agents.get("agent-1")! },
    ]);
    await reader.flush();
    const reloaded = await createCache(storage).readDirectory(SERVER_ID);
    expect(reloaded.checkpoint).toEqual(checkpoint);
    expect(reloaded.staleAgentIds).toEqual(["agent-1"]);

    // Once live refresh clears the mark or replaces the baseline, staleAgentIds is empty.
    reader.clearStaleAgentMarks(SERVER_ID, ["agent-1"]);
    commitDirectory(reader, SERVER_ID, directory(checkpoint));
    await reader.flush();
    const answered = await createCache(storage).readDirectory(SERVER_ID);
    expect(answered.checkpoint).toEqual(checkpoint);
    expect(answered.staleAgentIds).toBeUndefined();
  },
);

it("persists projectColor across reload and invalidates legacy lossy rows without losing agents", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const state = directory({
    agents: { generation: "g", afterSeq: 12 },
    workspaces: { generation: "w", afterSeq: 9 },
    projects: { generation: "p", afterSeq: 4 },
  });
  const coloredWorkspace = normalizeWorkspaceDescriptor({
    ...workspacePayload(),
    projectColor: { name: "orange", chosen: true },
  });
  const coloredProject = normalizeProjectDescriptor({
    projectId: "project-1",
    projectKey: "remote:github.com/acme/paseo",
    projectDisplayName: "Paseo",
    projectCustomName: null,
    projectCustomIconRevision: null,
    projectColor: { name: "orange", chosen: true },
    projectRootPath: "/repo/paseo",
    projectKind: "git",
  });
  state.workspaces.set(coloredWorkspace.id, coloredWorkspace);
  state.projects.set(coloredProject.projectId, coloredProject);
  commitDirectory(writer, SERVER_ID, state);
  await writer.flush();

  const fresh = await createCache(storage).readDirectory(SERVER_ID);
  expect(fresh.workspaces.get("workspace-1")?.projectColor).toEqual({
    name: "orange",
    chosen: true,
  });
  expect(fresh.projects.get("project-1")?.projectColor).toEqual({
    name: "orange",
    chosen: true,
  });

  // Simulate legacy cached workspace & project rows written before projectColor was persisted.
  for (const [key, row] of storage.rows) {
    if (row.kind !== "workspace" && row.kind !== "project") continue;
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    delete payload.projectColor;
    storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });
  }
  const repaired = await createCache(storage).readDirectory(SERVER_ID);
  // Only workspace/project cursors invalidate so fresh daemon colours refetch; agents stay cached.
  expect(repaired.checkpoint).toEqual({ agents: { generation: "g", afterSeq: 12 } });
  expect(repaired.agents.size).toBe(1);
});

describe("ReplicaCache schema-versioned trusted reads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hydrates current-version trusted rows identically via the fast path without invoking Zod safeParse", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory({
      agents: { generation: "g", afterSeq: 12 },
      workspaces: { generation: "w", afterSeq: 8 },
      projects: { generation: "p", afterSeq: 4 },
    });
    commitDirectory(writer, SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("Trusted fast-path reply"));
    await writer.flush();

    // Every persisted row carries the current schema version stamp.
    for (const row of storage.rows.values()) {
      expect(JSON.parse(row.payload).v).toBe(REPLICA_ROW_SCHEMA_VERSION);
    }

    const agentSpy = vi.spyOn(replicaRowSchemasForTest.agent, "safeParse");
    const workspaceSpy = vi.spyOn(replicaRowSchemasForTest.workspace, "safeParse");
    const projectSpy = vi.spyOn(replicaRowSchemasForTest.project, "safeParse");
    const timelineSpy = vi.spyOn(replicaRowSchemasForTest.timeline, "safeParse");
    const checkpointSpy = vi.spyOn(replicaRowSchemasForTest.checkpoint, "safeParse");

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const restoredAgent = await reader.readAgent(SERVER_ID, "agent-1");
    const restoredWorkspace = await reader.readWorkspace(SERVER_ID, "workspace-1");
    const restoredTimeline = await reader.readTimeline(SERVER_ID, "agent-1");

    expect(restoredDirectory).toEqual(baseline);
    expect(restoredAgent).toEqual(baseline.agents.get("agent-1"));
    expect(restoredWorkspace).toEqual({
      workspace: baseline.workspaces.get("workspace-1"),
      project: baseline.projects.get("project-1"),
    });
    expect(restoredTimeline).toEqual(timeline("Trusted fast-path reply"));

    expect(agentSpy).not.toHaveBeenCalled();
    expect(workspaceSpy).not.toHaveBeenCalled();
    expect(projectSpy).not.toHaveBeenCalled();
    expect(timelineSpy).not.toHaveBeenCalled();
    expect(checkpointSpy).not.toHaveBeenCalled();
  });

  it("falls back to full Zod validation for legacy unversioned and mismatched-version rows", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory({
      agents: { generation: "g", afterSeq: 12 },
      workspaces: { generation: "w", afterSeq: 8 },
      projects: { generation: "p", afterSeq: 4 },
    });
    commitDirectory(writer, SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("Legacy reply"));
    await writer.flush();

    // Strip `v` from agent/workspace/checkpoint to simulate legacy rows, and stamp a wrong version
    // on project/timeline to simulate cross-version rows.
    for (const [key, row] of storage.rows) {
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      if (row.kind === "project" || row.kind === "timeline") {
        parsed.v = REPLICA_ROW_SCHEMA_VERSION + 99;
      } else {
        delete parsed.v;
      }
      storage.rows.set(key, { ...row, payload: JSON.stringify(parsed) });
    }

    const agentSpy = vi.spyOn(replicaRowSchemasForTest.agent, "safeParse");
    const workspaceSpy = vi.spyOn(replicaRowSchemasForTest.workspace, "safeParse");
    const projectSpy = vi.spyOn(replicaRowSchemasForTest.project, "safeParse");
    const timelineSpy = vi.spyOn(replicaRowSchemasForTest.timeline, "safeParse");
    const checkpointSpy = vi.spyOn(replicaRowSchemasForTest.checkpoint, "safeParse");

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const restoredTimeline = await reader.readTimeline(SERVER_ID, "agent-1");

    expect(restoredDirectory).toEqual(baseline);
    expect(restoredTimeline).toEqual(timeline("Legacy reply"));
    expect(agentSpy).toHaveBeenCalledTimes(1);
    expect(workspaceSpy).toHaveBeenCalledTimes(1);
    expect(projectSpy).toHaveBeenCalledTimes(1);
    expect(timelineSpy).toHaveBeenCalledTimes(1);
    expect(checkpointSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back and rejects corrupted trusted-version rows without crashing or dropping valid siblings", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory({
      agents: { generation: "g", afterSeq: 12 },
      workspaces: { generation: "w", afterSeq: 8 },
      projects: { generation: "p", afterSeq: 4 },
    });
    baseline.agents.set("agent-corrupt", agent("agent-corrupt"));
    commitDirectory(writer, SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("Bad timeline"));
    await writer.flush();

    // Corrupt trusted-version agent (missing snapshot.id), workspace (scripts not an array),
    // and timeline (items not an array) while preserving `v: REPLICA_ROW_SCHEMA_VERSION`.
    const corruptAgentKey = `${SERVER_ID}:agent:agent-corrupt`;
    const corruptAgentRow = storage.rows.get(corruptAgentKey)!;
    const corruptAgentPayload = JSON.parse(corruptAgentRow.payload) as {
      v: number;
      snapshot: Record<string, unknown>;
    };
    delete corruptAgentPayload.snapshot.id;
    storage.rows.set(corruptAgentKey, {
      ...corruptAgentRow,
      payload: JSON.stringify(corruptAgentPayload),
    });

    const corruptWorkspaceKey = `${SERVER_ID}:workspace:workspace-1`;
    const corruptWorkspaceRow = storage.rows.get(corruptWorkspaceKey)!;
    const corruptWorkspacePayload = JSON.parse(corruptWorkspaceRow.payload) as Record<
      string,
      unknown
    >;
    corruptWorkspacePayload.scripts = "not-an-array";
    storage.rows.set(corruptWorkspaceKey, {
      ...corruptWorkspaceRow,
      payload: JSON.stringify(corruptWorkspacePayload),
    });

    const corruptTimelineKey = `${SERVER_ID}:timeline:agent-1`;
    const corruptTimelineRow = storage.rows.get(corruptTimelineKey)!;
    const corruptTimelinePayload = JSON.parse(corruptTimelineRow.payload) as Record<
      string,
      unknown
    >;
    corruptTimelinePayload.items = "not-an-array";
    storage.rows.set(corruptTimelineKey, {
      ...corruptTimelineRow,
      payload: JSON.stringify(corruptTimelinePayload),
    });

    const agentSpy = vi.spyOn(replicaRowSchemasForTest.agent, "safeParse");
    const workspaceSpy = vi.spyOn(replicaRowSchemasForTest.workspace, "safeParse");
    const projectSpy = vi.spyOn(replicaRowSchemasForTest.project, "safeParse");
    const timelineSpy = vi.spyOn(replicaRowSchemasForTest.timeline, "safeParse");

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const restoredTimeline = await reader.readTimeline(SERVER_ID, "agent-1");

    // Valid sibling agent and project stayed on the fast path and hydrated cleanly.
    expect([...restoredDirectory.agents.keys()]).toEqual(["agent-1"]);
    expect([...restoredDirectory.projects.keys()]).toEqual(["project-1"]);
    // Corrupted trusted-version rows fell back to Zod, were rejected, and were pruned.
    expect(restoredDirectory.workspaces.size).toBe(0);
    expect(restoredDirectory.checkpoint).toEqual({
      projects: { generation: "p", afterSeq: 4 },
    });
    expect(restoredTimeline).toBeUndefined();
    expect(storage.rows.has(corruptAgentKey)).toBe(false);
    expect(storage.rows.has(corruptWorkspaceKey)).toBe(false);
    expect(storage.rows.has(corruptTimelineKey)).toBe(false);

    // Zod was only called for the corrupted rows, NOT for the valid agent-1 or project-1.
    expect(agentSpy).toHaveBeenCalledTimes(1);
    expect(workspaceSpy).toHaveBeenCalledTimes(1);
    expect(projectSpy).not.toHaveBeenCalled();
    expect(timelineSpy).toHaveBeenCalledTimes(1);
  });
});

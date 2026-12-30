import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  selectAgentTimelineState,
  useSessionStore,
  type Agent,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { utf8ByteLength } from "@/runtime/replica-cache/codec";
import { DirectorySync, type DirectoryCheckpointStorage } from "@/runtime/directory-sync";
import {
  HOT_START_MAX_AGENTS,
  HOT_START_MAX_BYTES,
  HOT_START_MAX_TIMELINE_ITEMS,
  HOT_START_MAX_WORKSPACES,
  HOT_START_SNAPSHOT_STORAGE_KEY,
  HOT_START_WRITE_DEBOUNCE_MS,
  HotStartCache,
  hotStartCache,
  resetHotStartCacheForTest,
  type HotStartStorage,
} from "./hot-start-cache";

const SERVER_ID = "hotstart-host";

class MemoryWebStorage implements HotStartStorage {
  readonly data = new Map<string, string>();
  setCalls = 0;
  throwOnGet: Error | null = null;
  throwOnSet: Error | null = null;

  getItem(key: string): string | null {
    if (this.throwOnGet) throw this.throwOnGet;
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.throwOnSet) throw this.throwOnSet;
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function makeWorkspace(
  id: string,
  overrides: Partial<WorkspaceDescriptorPayload> = {},
): WorkspaceDescriptor {
  return normalizeWorkspaceDescriptor({
    id,
    projectId: overrides.projectId ?? `project-${id}`,
    projectDisplayName: overrides.projectDisplayName ?? `Project ${id}`,
    projectRootPath: overrides.projectRootPath ?? `/repo/${id}`,
    workspaceDirectory: overrides.workspaceDirectory ?? `/repo/${id}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: overrides.name ?? `ws-${id}`,
    status: "done",
    statusEnteredAt: "2026-12-29T10:00:00.000Z",
    createdAt: "2026-12-29T09:00:00.000Z",
    lastUserMessageAt: "2026-12-29T10:00:00.000Z",
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  });
}

function makeProject(projectId: string, name = `Project ${projectId}`): ProjectDescriptor {
  return normalizeProjectDescriptor({
    projectId,
    projectDisplayName: name,
    projectRootPath: `/repo/${projectId}`,
    projectKind: "git",
  });
}

function makeAgent(
  id: string,
  overrides: Partial<Agent> & { updatedAtIso?: string; lastActivityIso?: string } = {},
): Agent {
  const updatedAtIso = overrides.updatedAtIso ?? "2026-12-29T10:00:00.000Z";
  const base = normalizeAgentSnapshot(
    {
      id,
      provider: "codex",
      cwd: "/repo/app",
      workspaceId: overrides.workspaceId ?? "ws-1",
      model: "gpt-5.4",
      createdAt: "2026-12-29T09:00:00.000Z",
      updatedAt: updatedAtIso,
      lastUserMessageAt: updatedAtIso,
      status: overrides.status ?? "idle",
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
      title: overrides.title ?? `Agent ${id}`,
      labels: {},
    },
    SERVER_ID,
  );
  return {
    ...base,
    ...overrides,
    lastActivityAt: overrides.lastActivityIso
      ? new Date(overrides.lastActivityIso)
      : (overrides.lastActivityAt ?? new Date(updatedAtIso)),
    projectPlacement: overrides.projectPlacement ?? null,
  };
}

function makeStreamItem(index: number, text = `Message ${index}`): StreamItem {
  return {
    kind: index % 2 === 0 ? "user_message" : "assistant_message",
    id: `msg-${index}`,
    text,
    timestamp: new Date(Date.parse("2026-12-29T10:00:00.000Z") + index * 1_000),
    timelineCursor: { epoch: "epoch-1", seq: index + 1 },
  };
}

describe("HotStartCache", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetHotStartCacheForTest();
  });

  it("synchronously writes and reads bounded workspaces, projects, prioritized agents, and active timeline", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage });

    const workspaces = new Map<string, WorkspaceDescriptor>();
    const projects = new Map<string, ProjectDescriptor>();
    for (let i = 0; i < 35; i += 1) {
      const id = `ws-${i}`;
      const projectId = `proj-${i}`;
      const minute = String(i).padStart(2, "0");
      workspaces.set(
        id,
        makeWorkspace(id, {
          projectId,
          status: i === 2 ? "needs_input" : "done",
          pinnedAt: i === 1 ? "2026-12-29T08:00:00.000Z" : null,
          lastUserMessageAt: `2026-12-29T10:${minute}:00.000Z`,
        }),
      );
      projects.set(projectId, makeProject(projectId));
    }
    // Archiving workspace should be excluded.
    workspaces.set(
      "ws-archiving",
      makeWorkspace("ws-archiving", {
        projectId: "proj-archiving",
        archivingAt: "2026-12-29T11:00:00.000Z",
        lastUserMessageAt: "2026-12-29T12:00:00.000Z",
      }),
    );

    const agents = new Map<string, Agent>();
    for (let i = 0; i < 55; i += 1) {
      const id = `agent-${i}`;
      const minute = String(i % 60).padStart(2, "0");
      agents.set(id, makeAgent(id, { updatedAtIso: `2026-12-29T10:${minute}:00.000Z` }));
    }
    // Priority agents with older timestamps must beat newer idle agents.
    agents.set(
      "agent-question",
      makeAgent("agent-question", {
        updatedAtIso: "2026-12-29T01:00:00.000Z",
        questions: [
          {
            id: "q-open",
            question: "Ship now?",
            why: "Needs approval",
            blocks: [],
            recommendedDefault: "yes",
            status: "open",
            askedAt: "2026-12-29T01:00:00.000Z",
            askedBy: "agent-question",
          },
          {
            id: "q-closed",
            question: "Old answered question",
            why: "Already answered",
            blocks: [],
            recommendedDefault: "yes",
            status: "answered",
            answer: "yes",
            answeredAt: "2026-12-29T01:01:00.000Z",
            askedAt: "2026-12-29T00:59:00.000Z",
            askedBy: "agent-question",
          },
        ],
      }),
    );
    agents.set(
      "agent-approval",
      makeAgent("agent-approval", {
        updatedAtIso: "2026-12-29T01:00:00.000Z",
        pendingPermissions: [
          {
            id: "perm-secret",
            provider: "codex",
            name: "Bash",
            kind: "tool",
            input: { command: "curl -H 'Authorization: Bearer SECRET_TOKEN'" },
          },
        ],
      }),
    );
    agents.set(
      "agent-running",
      makeAgent("agent-running", {
        updatedAtIso: "2026-12-29T01:00:00.000Z",
        status: "running",
      }),
    );
    agents.set(
      "agent-archived",
      makeAgent("agent-archived", {
        updatedAtIso: "2026-12-29T23:59:00.000Z",
        archivedAt: new Date("2026-12-29T23:59:00.000Z"),
      }),
    );

    const timelineItems = Array.from({ length: 18 }, (_, i) => makeStreamItem(i));

    const wrote = cache.writeHostSync(SERVER_ID, {
      workspaces,
      projects,
      agents,
      focusedAgentId: "agent-0",
      activeTimeline: { agentId: "agent-0", items: timelineItems },
    });
    expect(wrote).toBe(true);

    const raw = storage.data.get(HOT_START_SNAPSHOT_STORAGE_KEY)!;
    expect(utf8ByteLength(raw)).toBeLessThanOrEqual(HOT_START_MAX_BYTES);
    // Ephemeral pending permission commands / tokens must never be persisted.
    expect(raw).not.toContain("SECRET_TOKEN");
    expect(raw).not.toContain("perm-secret");

    const restored = cache.readHostSync(SERVER_ID);
    expect(restored).not.toBeNull();
    expect(restored!.workspaces.size).toBeLessThanOrEqual(HOT_START_MAX_WORKSPACES);
    expect(restored!.workspaces.has("ws-1")).toBe(true); // pinned
    expect(restored!.workspaces.has("ws-2")).toBe(true); // needs_input
    expect(restored!.workspaces.has("ws-archiving")).toBe(false);
    expect(restored!.agents.size).toBeLessThanOrEqual(HOT_START_MAX_AGENTS);
    expect(restored!.agents.has("agent-0")).toBe(true); // focused
    expect(restored!.agents.has("agent-question")).toBe(true); // open question
    expect(restored!.agents.has("agent-approval")).toBe(true); // pending approval
    expect(restored!.agents.has("agent-running")).toBe(true); // running
    expect(restored!.agents.has("agent-archived")).toBe(false); // archived excluded
    // Only open questions are kept in the lean hot-start snapshot.
    expect(restored!.agents.get("agent-question")?.questions?.map((q) => q.id)).toEqual(["q-open"]);
    // Pending permissions are stripped to empty.
    expect(restored!.agents.get("agent-approval")?.pendingPermissions).toEqual([]);
    // Only the last 10 timeline items are kept.
    expect(restored!.activeTimeline?.agentId).toBe("agent-0");
    expect(restored!.activeTimeline?.items.map((item) => item.id)).toEqual(
      timelineItems.slice(-HOT_START_MAX_TIMELINE_ITEMS).map((item) => item.id),
    );
  });

  it("sanitizes ephemeral fields matching ReplicaCache (quietSince, persistence, runtimeInfo.extra, local user messages)", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage });

    const dirtyAgent = makeAgent("agent-1", {
      quietSince: "2026-12-29T10:05:00.000Z",
      persistence: { provider: "codex", sessionId: "s-1", nativeHandle: "SECRET_HANDLE" },
      runtimeInfo: {
        provider: "codex",
        sessionId: "s-1",
        model: "gpt-5.4",
        extra: { apiKey: "SUPER_SECRET_API_KEY" },
      },
      journal: [
        {
          id: "j-1",
          sequence: 1,
          timestamp: "2026-12-29T10:00:00.000Z",
          text: "Huge journal entry omitted from hot-start",
        },
      ],
    });
    const localUnreconciled: StreamItem = {
      kind: "user_message",
      id: "local-1",
      clientMessageId: "client-local-1",
      text: "Unsent local prompt",
      timestamp: new Date("2026-12-29T10:05:00.000Z"),
    };

    cache.writeHostSync(SERVER_ID, {
      workspaces: new Map([["ws-1", makeWorkspace("ws-1")]]),
      projects: new Map([["project-ws-1", makeProject("project-ws-1")]]),
      agents: new Map([[dirtyAgent.id, dirtyAgent]]),
      focusedAgentId: dirtyAgent.id,
      activeTimeline: {
        agentId: dirtyAgent.id,
        items: [makeStreamItem(0, "Canonical prompt"), localUnreconciled],
      },
    });

    const raw = storage.data.get(HOT_START_SNAPSHOT_STORAGE_KEY)!;
    expect(raw).not.toContain("SECRET_HANDLE");
    expect(raw).not.toContain("SUPER_SECRET_API_KEY");
    expect(raw).not.toContain("quietSince");
    expect(raw).not.toContain("Unsent local prompt");

    const restored = cache.readHostSync(SERVER_ID)!;
    const restoredAgent = restored.agents.get("agent-1")!;
    expect(restoredAgent.quietSince).toBeUndefined();
    expect(restoredAgent.persistence).toBeNull();
    expect(restoredAgent.runtimeInfo?.extra).toBeUndefined();
    expect(restoredAgent.journal).toBeUndefined();
    expect(restored.activeTimeline?.items.map((item) => item.id)).toEqual(["msg-0"]);
  });

  it("enforces the 48 KB UTF-8 byte cap under heavy multi-host payloads while keeping highest-priority entries", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage, maxBytes: HOT_START_MAX_BYTES });

    // Seed a secondary older host first.
    const oldWorkspaces = new Map(
      Array.from({ length: 25 }, (_, i) => [
        `old-ws-${i}`,
        makeWorkspace(`old-ws-${i}`, {
          name: `Old workspace ${i} ${"🚀".repeat(40)}`,
          title: `Long title ${"x".repeat(200)}`,
        }),
      ]),
    );
    const oldAgents = new Map(
      Array.from({ length: 40 }, (_, i) => [
        `old-agent-${i}`,
        makeAgent(`old-agent-${i}`, { title: `Old thread ${"y".repeat(300)}` }),
      ]),
    );
    cache.writeHostSync("older-host", {
      workspaces: oldWorkspaces,
      projects: new Map(),
      agents: oldAgents,
    });

    // Now write a large primary host with long titles and large timeline items.
    const workspaces = new Map(
      Array.from({ length: 30 }, (_, i) => [
        `ws-${i}`,
        makeWorkspace(`ws-${i}`, {
          projectId: `proj-${i}`,
          pinnedAt: i === 0 ? "2026-12-29T10:00:00.000Z" : null,
          name: `Primary ${i} ${"⚡".repeat(50)}`,
          title: `Workspace description ${"a".repeat(400)}`,
        }),
      ]),
    );
    const projects = new Map(
      Array.from({ length: 30 }, (_, i) => [`proj-${i}`, makeProject(`proj-${i}`)]),
    );
    const agents = new Map(
      Array.from({ length: 45 }, (_, i) => [
        `agent-${i}`,
        makeAgent(`agent-${i}`, {
          workspaceId: "ws-0",
          title: `Primary thread ${i} ${"b".repeat(500)}`,
          resultSummary: "s".repeat(500),
        }),
      ]),
    );
    const timeline = Array.from({ length: 10 }, (_, i) =>
      makeStreamItem(i, `Reply ${i} ${"z".repeat(2_000)}`),
    );

    expect(
      cache.writeHostSync(SERVER_ID, {
        workspaces,
        projects,
        agents,
        focusedAgentId: "agent-0",
        activeTimeline: { agentId: "agent-0", items: timeline },
      }),
    ).toBe(true);

    const raw = storage.data.get(HOT_START_SNAPSHOT_STORAGE_KEY)!;
    expect(utf8ByteLength(raw)).toBeLessThanOrEqual(HOT_START_MAX_BYTES);

    const restored = cache.readHostSync(SERVER_ID)!;
    expect(restored.workspaces.has("ws-0")).toBe(true);
    expect(restored.agents.has("agent-0")).toBe(true);
  });

  it("debounces rapid scheduleWrite calls (~1500ms) and coalesces them into a single write", () => {
    vi.useFakeTimers();
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage });

    let title = "First";
    const capture = () => ({
      workspaces: new Map([["ws-1", makeWorkspace("ws-1")]]),
      projects: new Map([["project-ws-1", makeProject("project-ws-1")]]),
      agents: new Map([["agent-1", makeAgent("agent-1", { title })]]),
    });

    cache.scheduleWrite(SERVER_ID, capture);
    title = "Second";
    cache.scheduleWrite(SERVER_ID, capture);
    title = "Latest";
    cache.scheduleWrite(SERVER_ID, capture);

    expect(storage.setCalls).toBe(0);
    vi.advanceTimersByTime(HOT_START_WRITE_DEBOUNCE_MS - 1);
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(1);
    expect(storage.setCalls).toBe(1);
    expect(cache.readHostSync(SERVER_ID)?.agents.get("agent-1")?.title).toBe("Latest");
  });

  it("is a safe no-op when storage is unavailable (native) or throws quota/security errors", () => {
    const nativeCache = new HotStartCache({ storage: () => null });
    expect(nativeCache.readHostSync(SERVER_ID)).toBeNull();
    expect(
      nativeCache.writeHostSync(SERVER_ID, {
        workspaces: new Map([["ws-1", makeWorkspace("ws-1")]]),
        projects: new Map(),
        agents: new Map(),
      }),
    ).toBe(false);
    nativeCache.scheduleWrite(SERVER_ID, () => null);
    expect(nativeCache.flushNow()).toBe(false);

    const quotaStorage = new MemoryWebStorage();
    quotaStorage.throwOnSet = new Error("QuotaExceededError");
    const quotaCache = new HotStartCache({ storage: () => quotaStorage });
    expect(
      quotaCache.writeHostSync(SERVER_ID, {
        workspaces: new Map([["ws-1", makeWorkspace("ws-1")]]),
        projects: new Map(),
        agents: new Map(),
      }),
    ).toBe(false);

    quotaStorage.throwOnGet = new Error("SecurityError");
    expect(quotaCache.readHostSync(SERVER_ID)).toBeNull();
  });

  it("recovers cleanly from corrupt JSON, wrong envelope version, and partially corrupt entries", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage });

    // 1. Malformed JSON is cleared and returns null.
    storage.data.set(HOT_START_SNAPSHOT_STORAGE_KEY, "{not valid json");
    expect(cache.readHostSync(SERVER_ID)).toBeNull();
    expect(storage.data.has(HOT_START_SNAPSHOT_STORAGE_KEY)).toBe(false);

    // 2. Wrong envelope version is cleared and returns null.
    storage.data.set(
      HOT_START_SNAPSHOT_STORAGE_KEY,
      JSON.stringify({ v: 999, rowVersion: 1, servers: {} }),
    );
    expect(cache.readHostSync(SERVER_ID)).toBeNull();
    expect(storage.data.has(HOT_START_SNAPSHOT_STORAGE_KEY)).toBe(false);

    // 3. Partially corrupt entries inside a valid host snapshot are skipped without dropping valid ones.
    cache.writeHostSync(SERVER_ID, {
      workspaces: new Map([
        ["ws-good", makeWorkspace("ws-good")],
        ["ws-bad", makeWorkspace("ws-bad")],
      ]),
      projects: new Map([["project-ws-good", makeProject("project-ws-good")]]),
      agents: new Map([
        ["agent-good", makeAgent("agent-good")],
        ["agent-bad", makeAgent("agent-bad")],
      ]),
      focusedAgentId: "agent-good",
      activeTimeline: {
        agentId: "agent-good",
        items: [makeStreamItem(0, "Good msg"), makeStreamItem(1, "Corrupt msg")],
      },
    });
    const parsed = JSON.parse(storage.data.get(HOT_START_SNAPSHOT_STORAGE_KEY)!);
    parsed.servers[SERVER_ID].workspaces[1].scripts = "broken";
    parsed.servers[SERVER_ID].agents[1].snapshot = null;
    parsed.servers[SERVER_ID].activeTimeline.items[1].kind = "unknown_kind";
    storage.data.set(HOT_START_SNAPSHOT_STORAGE_KEY, JSON.stringify(parsed));

    const recovered = cache.readHostSync(SERVER_ID)!;
    expect([...recovered.workspaces.keys()]).toEqual(["ws-good"]);
    expect([...recovered.agents.keys()]).toEqual(["agent-good"]);
    expect(recovered.activeTimeline?.items.map((item) => item.id)).toEqual(["msg-0"]);
  });

  it("prunes removed hosts and reconciles server IDs", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage });
    const input = {
      workspaces: new Map([["ws-1", makeWorkspace("ws-1")]]),
      projects: new Map([["project-ws-1", makeProject("project-ws-1")]]),
      agents: new Map([["agent-1", makeAgent("agent-1")]]),
    };
    cache.writeHostSync("host-a", input);
    cache.writeHostSync("host-b", input);

    cache.reconcileServerId("host-a", "host-a-canonical");
    expect(cache.readHostSync("host-a")).toBeNull();
    expect(cache.readHostSync("host-a-canonical")?.agents.has("agent-1")).toBe(true);

    cache.retainHosts(new Set(["host-a-canonical"]));
    expect(cache.readHostSync("host-b")).toBeNull();
    expect(cache.readHostSync("host-a-canonical")?.workspaces.has("ws-1")).toBe(true);
  });
});

describe("DirectorySync synchronous hot-start seeding and live-data-wins precedence", () => {
  const initialSessions = useSessionStore.getState().sessions;
  const initialActivity = useSessionStore.getState().agentLastActivity;

  beforeEach(() => {
    resetHotStartCacheForTest();
    useSessionStore.setState({ sessions: initialSessions, agentLastActivity: initialActivity });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetHotStartCacheForTest();
    useSessionStore.setState({ sessions: initialSessions, agentLastActivity: initialActivity });
  });

  function installWindowLocalStorage(): MemoryWebStorage {
    const storage = new MemoryWebStorage();
    vi.stubGlobal("window", { localStorage: storage });
    return storage;
  }

  it("seeds SessionStore synchronously before async IndexedDB resolves, then lets IndexedDB enrich it", async () => {
    installWindowLocalStorage();

    // Pre-populate localStorage with a hot-start snapshot (stale title, no journal, 2 items).
    const hotWorkspace = makeWorkspace("ws-1", { name: "HotStart WS", projectId: "proj-1" });
    const hotProject = makeProject("proj-1", "HotStart Project");
    const hotAgent = makeAgent("agent-1", {
      title: "HotStart Title",
      workspaceId: "ws-1",
      questions: [
        {
          id: "q-1",
          question: "Need decision?",
          why: "Blocks release",
          blocks: [],
          recommendedDefault: "yes",
          status: "open",
          askedAt: "2026-12-29T10:00:00.000Z",
          askedBy: "agent-1",
        },
      ],
    });
    hotStartCache.writeHostSync(SERVER_ID, {
      workspaces: new Map([[hotWorkspace.id, hotWorkspace]]),
      projects: new Map([[hotProject.projectId, hotProject]]),
      agents: new Map([[hotAgent.id, hotAgent]]),
      focusedAgentId: "agent-1",
      activeTimeline: {
        agentId: "agent-1",
        items: [makeStreamItem(0, "Hello"), makeStreamItem(1, "Hi there")],
      },
    });

    // Prepare a slow IndexedDB readDirectory that will resolve later with fuller/newer data.
    let resolveIdb!: (
      value: Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>,
    ) => void;
    const idbPromise = new Promise<
      Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>
    >((resolve) => {
      resolveIdb = resolve;
    });
    const checkpoints: DirectoryCheckpointStorage = {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: () => idbPromise,
      commitDirectoryMutations: () => {},
    };

    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const directory = new DirectorySync(
      SERVER_ID,
      {
        onAgentStoppedRunning: () => {},
        markAgentLoading: () => {},
        markAgentReady: () => {},
        markAgentError: () => {},
      },
      checkpoints,
    );

    // Synchronously at t=0ms (before IndexedDB resolves!), SessionStore already has workspaces,
    // projects, agents with open questions, and the active thread's painted timeline!
    const syncSession = useSessionStore.getState().sessions[SERVER_ID]!;
    expect(syncSession.hasWorkspaceDirectorySnapshot).toBe(true);
    expect(syncSession.hasAgentDirectorySnapshot).toBe(true);
    expect(syncSession.workspaces.get("ws-1")?.name).toBe("HotStart WS");
    expect(syncSession.projects.get("proj-1")?.projectDisplayName).toBe("HotStart Project");
    expect(syncSession.agents.get("agent-1")?.title).toBe("HotStart Title");
    expect(syncSession.agents.get("agent-1")?.questions?.map((q) => q.id)).toEqual(["q-1"]);
    const syncTimeline = selectAgentTimelineState(syncSession, "agent-1");
    expect(syncTimeline.status).toBe("painted");
    if (syncTimeline.status === "painted") {
      expect(syncTimeline.items.map((item) => item.id)).toEqual(["msg-0", "msg-1"]);
    }

    // Kick off async IndexedDB restore and resolve with fuller/newer cached directory.
    const restorePromise = directory.restoreCachedDirectory();
    const idbWorkspace1 = makeWorkspace("ws-1", { name: "IDB Newer WS", projectId: "proj-1" });
    const idbWorkspace2 = makeWorkspace("ws-2", { name: "IDB Extra WS", projectId: "proj-1" });
    const idbAgent1 = makeAgent("agent-1", {
      title: "IDB Full Title",
      workspaceId: "ws-1",
      journal: [
        {
          id: "j-1",
          sequence: 1,
          timestamp: "2026-12-29T10:01:00.000Z",
          text: "Full journal restored from IndexedDB",
        },
      ],
    });
    const idbAgent2 = makeAgent("agent-2", { title: "IDB Extra Thread", workspaceId: "ws-2" });
    resolveIdb({
      workspaces: new Map([
        [idbWorkspace1.id, idbWorkspace1],
        [idbWorkspace2.id, idbWorkspace2],
      ]),
      projects: new Map([[hotProject.projectId, hotProject]]),
      agents: new Map([
        [idbAgent1.id, idbAgent1],
        [idbAgent2.id, idbAgent2],
      ]),
      checkpoint: { agents: { generation: "g1", afterSeq: 10 } },
    });
    await restorePromise;

    const enrichedSession = useSessionStore.getState().sessions[SERVER_ID]!;
    expect(enrichedSession.workspaces.get("ws-1")?.name).toBe("IDB Newer WS");
    expect(enrichedSession.workspaces.get("ws-2")?.name).toBe("IDB Extra WS");
    expect(enrichedSession.agents.get("agent-1")?.title).toBe("IDB Full Title");
    expect(enrichedSession.agents.get("agent-1")?.journal?.length).toBe(1);
    expect(enrichedSession.agents.get("agent-2")?.title).toBe("IDB Extra Thread");

    directory.dispose();
  });

  it("ensures live updates and live removals always win over both hot-start and delayed IndexedDB reads", async () => {
    installWindowLocalStorage();

    const hotAgent1 = makeAgent("agent-1", {
      title: "HotStart Agent 1",
      updatedAtIso: "2026-12-29T10:00:00.000Z",
    });
    const hotAgent2 = makeAgent("agent-2", {
      title: "HotStart Agent 2 (will be live-deleted)",
      updatedAtIso: "2026-12-29T10:00:00.000Z",
    });
    const hotWorkspace1 = makeWorkspace("ws-1", { name: "HotStart WS 1", projectId: "proj-1" });
    hotStartCache.writeHostSync(SERVER_ID, {
      workspaces: new Map([[hotWorkspace1.id, hotWorkspace1]]),
      projects: new Map([["proj-1", makeProject("proj-1")]]),
      agents: new Map([
        [hotAgent1.id, hotAgent1],
        [hotAgent2.id, hotAgent2],
      ]),
    });

    let resolveIdb!: (
      value: Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>,
    ) => void;
    const idbPromise = new Promise<
      Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>
    >((resolve) => {
      resolveIdb = resolve;
    });
    const checkpoints: DirectoryCheckpointStorage = {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: () => idbPromise,
      commitDirectoryMutations: () => {},
    };

    useSessionStore.getState().initializeSession(SERVER_ID, {} as DaemonClient, 1);
    const directory = new DirectorySync(
      SERVER_ID,
      {
        onAgentStoppedRunning: () => {},
        markAgentLoading: () => {},
        markAgentReady: () => {},
        markAgentError: () => {},
      },
      checkpoints,
    );

    // Hot-start seeded synchronously.
    expect(useSessionStore.getState().sessions[SERVER_ID]?.agents.get("agent-1")?.title).toBe(
      "HotStart Agent 1",
    );

    // Start async IndexedDB load, then simulate live updates arriving BEFORE IndexedDB finishes.
    const restorePromise = directory.restoreCachedDirectory();

    // Live update for agent-1, live removal for agent-2, live removal for ws-1.
    const liveAgent1 = makeAgent("agent-1", {
      title: "Live Authoritative Agent 1",
      updatedAtIso: "2026-12-29T11:00:00.000Z",
    });
    directory.acceptAgent(liveAgent1);
    directory.removeAgent("agent-2");
    directory.removeWorkspace("ws-1");

    // Now stale IndexedDB finally resolves with older versions of agent-1, agent-2, ws-1, plus ws-3.
    const idbAgent1 = makeAgent("agent-1", {
      title: "Stale IDB Agent 1",
      updatedAtIso: "2026-12-29T10:30:00.000Z",
    });
    const idbAgent2 = makeAgent("agent-2", {
      title: "Stale IDB Agent 2",
      updatedAtIso: "2026-12-29T10:30:00.000Z",
    });
    const idbAgent3 = makeAgent("agent-3", {
      title: "IDB Agent 3",
      updatedAtIso: "2026-12-29T10:30:00.000Z",
    });
    const idbWs1 = makeWorkspace("ws-1", { name: "Stale IDB WS 1", projectId: "proj-1" });
    const idbWs3 = makeWorkspace("ws-3", { name: "IDB WS 3", projectId: "proj-1" });
    resolveIdb({
      workspaces: new Map([
        [idbWs1.id, idbWs1],
        [idbWs3.id, idbWs3],
      ]),
      projects: new Map([["proj-1", makeProject("proj-1")]]),
      agents: new Map([
        [idbAgent1.id, idbAgent1],
        [idbAgent2.id, idbAgent2],
        [idbAgent3.id, idbAgent3],
      ]),
    });
    await restorePromise;

    const session = useSessionStore.getState().sessions[SERVER_ID]!;
    // Live update won over stale IDB.
    expect(session.agents.get("agent-1")?.title).toBe("Live Authoritative Agent 1");
    // Live removal was NOT resurrected by stale IDB.
    expect(session.agents.has("agent-2")).toBe(false);
    expect(session.workspaces.has("ws-1")).toBe(false);
    // Untouched IDB entries still filled in.
    expect(session.agents.get("agent-3")?.title).toBe("IDB Agent 3");
    expect(session.workspaces.get("ws-3")?.name).toBe("IDB WS 3");

    directory.dispose();
  });

  it("never overwrites already-hydrated live directory or synced timeline with hot-start data", () => {
    installWindowLocalStorage();

    hotStartCache.writeHostSync(SERVER_ID, {
      workspaces: new Map([["ws-1", makeWorkspace("ws-1", { name: "Stale HotStart WS" })]]),
      projects: new Map([["project-ws-1", makeProject("project-ws-1", "Stale HotStart Project")]]),
      agents: new Map([["agent-1", makeAgent("agent-1", { title: "Stale HotStart Agent" })]]),
      focusedAgentId: "agent-1",
      activeTimeline: {
        agentId: "agent-1",
        items: [makeStreamItem(0, "Stale HotStart Message")],
      },
    });

    const store = useSessionStore.getState();
    store.initializeSession(SERVER_ID, {} as DaemonClient, 1);
    store.setAgents(
      SERVER_ID,
      new Map([["agent-1", makeAgent("agent-1", { title: "Already Live Agent" })]]),
    );
    store.setWorkspaces(
      SERVER_ID,
      new Map([["ws-1", makeWorkspace("ws-1", { name: "Already Live WS" })]]),
    );
    store.setHasHydratedAgents(SERVER_ID, true);
    store.setHasHydratedWorkspaces(SERVER_ID, true);
    store.applyAgentTimelineResponseState(SERVER_ID, "agent-1", {
      items: [makeStreamItem(99, "Live Synced Message")],
      head: [],
      range: { epoch: "epoch-1", startSeq: 100, endSeq: 100 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const checkpoints: DirectoryCheckpointStorage = {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: async () => ({
        agents: new Map(),
        workspaces: new Map(),
        projects: new Map(),
      }),
      commitDirectoryMutations: () => {},
    };
    const directory = new DirectorySync(
      SERVER_ID,
      {
        onAgentStoppedRunning: () => {},
        markAgentLoading: () => {},
        markAgentReady: () => {},
        markAgentError: () => {},
      },
      checkpoints,
    );

    const session = useSessionStore.getState().sessions[SERVER_ID]!;
    expect(session.agents.get("agent-1")?.title).toBe("Already Live Agent");
    expect(session.workspaces.get("ws-1")?.name).toBe("Already Live WS");
    const timeline = selectAgentTimelineState(session, "agent-1");
    expect(timeline.status).toBe("synced");
    if (timeline.status === "synced") {
      expect(timeline.items.map((item) => item.id)).toEqual(["msg-99"]);
    }

    directory.dispose();
  });

  it("clears a host snapshot when all lists become empty while preserving other hosts", () => {
    const storage = new MemoryWebStorage();
    const cache = new HotStartCache({ storage: () => storage, debounceMs: 1_500 });
    cache.writeHostSync("host-a", {
      workspaces: new Map([["ws-a", makeWorkspace("ws-a")]]),
      projects: new Map(),
      agents: new Map([["agent-a", makeAgent("agent-a")]]),
      activeTimeline: null,
    });
    cache.writeHostSync("host-b", {
      workspaces: new Map([["ws-b", makeWorkspace("ws-b")]]),
      projects: new Map(),
      agents: new Map(),
      activeTimeline: null,
    });

    // Empty capture for host-a deletes host-a but preserves host-b.
    cache.scheduleWrite("host-a", () => ({
      workspaces: new Map(),
      projects: new Map(),
      agents: new Map(),
      activeTimeline: null,
    }));
    expect(cache.flushNow()).toBe(true);
    expect(cache.readHostSync("host-a")).toBeNull();
    expect(cache.readHostSync("host-b")?.workspaces.has("ws-b")).toBe(true);

    // Clearing the final remaining host removes the storage key altogether.
    cache.scheduleWrite("host-b", () => ({
      workspaces: new Map(),
      projects: new Map(),
      agents: new Map(),
      activeTimeline: null,
    }));
    expect(cache.flushNow()).toBe(true);
    expect(storage.getItem(HOT_START_SNAPSHOT_STORAGE_KEY)).toBeNull();
    cache.reset();
  });

  it("flushes pending debounced writes immediately on pagehide and hidden visibilitychange", () => {
    vi.useFakeTimers();
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let visibilityState: "visible" | "hidden" = "visible";
    vi.stubGlobal("window", {
      addEventListener: (event: string, fn: () => void) => {
        const set = winListeners.get(event) ?? new Set();
        set.add(fn);
        winListeners.set(event, set);
      },
      removeEventListener: (event: string, fn: () => void) => {
        winListeners.get(event)?.delete(fn);
      },
    });
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (event: string, fn: () => void) => {
        const set = docListeners.get(event) ?? new Set();
        set.add(fn);
        docListeners.set(event, set);
      },
      removeEventListener: (event: string, fn: () => void) => {
        docListeners.get(event)?.delete(fn);
      },
    });

    try {
      const storage = new MemoryWebStorage();
      const cache = new HotStartCache({ storage: () => storage, debounceMs: 1_500 });

      cache.scheduleWrite("host-1", () => ({
        workspaces: new Map([["ws-1", makeWorkspace("ws-1", { name: "On Pagehide" })]]),
        projects: new Map(),
        agents: new Map(),
        activeTimeline: null,
      }));
      expect(cache.readHostSync("host-1")).toBeNull();
      for (const listener of winListeners.get("pagehide") ?? []) listener();
      expect(cache.readHostSync("host-1")?.workspaces.get("ws-1")?.name).toBe("On Pagehide");

      cache.scheduleWrite("host-1", () => ({
        workspaces: new Map([["ws-2", makeWorkspace("ws-2", { name: "On Hidden" })]]),
        projects: new Map(),
        agents: new Map(),
        activeTimeline: null,
      }));
      visibilityState = "visible";
      for (const listener of docListeners.get("visibilitychange") ?? []) listener();
      expect(cache.readHostSync("host-1")?.workspaces.has("ws-2")).toBe(false);

      visibilityState = "hidden";
      for (const listener of docListeners.get("visibilitychange") ?? []) listener();
      expect(cache.readHostSync("host-1")?.workspaces.get("ws-2")?.name).toBe("On Hidden");

      cache.reset();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  THREAD_PINNED_AT_LABEL,
  collectPinnedSidebarThreads,
  keepUnchangedThreads,
  readThreadPinnedAtLabel,
  toThreadPinKey,
  toggleSidebarThreadPin,
  usePinnedThreadOptimisticStore,
  type SidebarThreadPinDeps,
} from "@/hooks/use-sidebar-thread-pins";
import { useSessionStore, type Agent } from "@/stores/session-store";

function makeWorkspaceEntry(overrides?: Partial<SidebarWorkspaceEntry>): SidebarWorkspaceEntry {
  const serverId = overrides?.serverId ?? "srv-1";
  const workspaceId = overrides?.workspaceId ?? "ws-1";
  return {
    workspaceKey: `${serverId}:${workspaceId}`,
    serverId,
    workspaceId,
    projectViewKey: overrides?.projectViewKey ?? "proj-1",
    projectName: overrides?.projectName ?? "Vorteo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: overrides?.name ?? "feat-sidebar",
    workspaceDirectory: "/repo/ws-1",
    workspaceDirectoryLabel: "/repo/ws-1",
    title: overrides?.title ?? null,
    currentBranch: "feat/sidebar",
    statusBucket: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels: [],
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  const now = new Date("2026-12-15T18:00:00.000Z");
  return {
    serverId: "srv-1",
    provider: "claude",
    cwd: "/repo/ws-1",
    workspaceId: "ws-1",
    parentAgentId: null,
    title: "Thread title",
    status: "idle",
    lifecycle: "running",
    turn: { phase: "idle" },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    pendingPermissions: [],
    questions: [],
    tasks: [],
    labels: {},
    ...overrides,
  } as Agent;
}

describe("use-sidebar-thread-pins helpers", () => {
  afterEach(() => {
    usePinnedThreadOptimisticStore.getState().reset();
  });

  it("reads non-empty trimmed pinned-at timestamps and ignores empty strings", () => {
    expect(readThreadPinnedAtLabel({ [THREAD_PINNED_AT_LABEL]: "2026-12-15T18:30:00.000Z" })).toBe(
      "2026-12-15T18:30:00.000Z",
    );
    expect(readThreadPinnedAtLabel({ [THREAD_PINNED_AT_LABEL]: "  2026-12-15T18:30:00Z  " })).toBe(
      "2026-12-15T18:30:00Z",
    );
    expect(readThreadPinnedAtLabel({ [THREAD_PINNED_AT_LABEL]: "" })).toBeNull();
    expect(readThreadPinnedAtLabel({ [THREAD_PINNED_AT_LABEL]: "   " })).toBeNull();
    expect(readThreadPinnedAtLabel({})).toBeNull();
    expect(readThreadPinnedAtLabel(undefined)).toBeNull();
  });

  it("projects pinned root threads most-recently-pinned first and filters subagents/archived/pending", () => {
    const wsA = makeWorkspaceEntry({ workspaceId: "ws-a", name: "Workspace A" });
    const wsB = makeWorkspaceEntry({
      workspaceId: "ws-b",
      name: "Workspace B",
      projectViewKey: "proj-2",
      projectName: "Other Project",
    });
    const workspaceEntriesByKey = new Map<string, SidebarWorkspaceEntry>([
      [wsA.workspaceKey, wsA],
      [wsB.workspaceKey, wsB],
    ]);

    const olderRoot = makeAgent({
      id: "root-older",
      workspaceId: "ws-a",
      title: "Older Root",
      labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-15T17:00:00.000Z" },
    });
    const newerRoot = makeAgent({
      id: "root-newer",
      workspaceId: "ws-b",
      title: "Newer Root",
      labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-15T18:30:00.000Z" },
    });
    const subagentWithLabel = makeAgent({
      id: "sub-1",
      workspaceId: "ws-a",
      parentAgentId: "root-older",
      title: "Subagent",
      labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-15T19:00:00.000Z" },
    });
    const archivedRoot = makeAgent({
      id: "root-archived",
      workspaceId: "ws-a",
      archivedAt: new Date("2026-12-15T18:45:00.000Z"),
      labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-15T18:40:00.000Z" },
    });
    const corruptRoot = makeAgent({
      id: "root-corrupt",
      workspaceId: "ws-a",
      labels: { [THREAD_PINNED_AT_LABEL]: "not a date" },
    });
    const unpinnedRoot = makeAgent({
      id: "root-unpinned",
      workspaceId: "ws-a",
      labels: { [THREAD_PINNED_AT_LABEL]: "" },
    });

    const agents = new Map<string, Agent>([
      [olderRoot.id, olderRoot],
      [newerRoot.id, newerRoot],
      [subagentWithLabel.id, subagentWithLabel],
      [archivedRoot.id, archivedRoot],
      [unpinnedRoot.id, unpinnedRoot],
      [corruptRoot.id, corruptRoot],
    ]);

    const result = collectPinnedSidebarThreads({
      agentsByServerId: new Map([["srv-1", agents]]),
      workspaceEntriesByKey,
    });

    // A pin time that is not a date sorts last, never ahead of real pins.
    expect(result.map((t) => t.agentId)).toEqual(["root-newer", "root-older", "root-corrupt"]);
    expect(result[0]?.workspaceEntry.name).toBe("Workspace B");
    expect(result[0]?.projectName).toBe("Other Project");

    // Pending undoable archive hides the thread; clearing pending restores it.
    const hiddenDuringUndo = collectPinnedSidebarThreads({
      agentsByServerId: new Map([["srv-1", agents]]),
      workspaceEntriesByKey,
      pendingArchiveState: { "srv-1:root-newer": true },
    });
    expect(hiddenDuringUndo.map((t) => t.agentId)).toEqual(["root-older", "root-corrupt"]);
  });

  it("keeps the list while another thread of the workspace runs, and follows a renamed workspace", () => {
    const pinnedRoot = makeAgent({
      id: "root-pinned",
      labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-15T17:00:00.000Z" },
    });
    const collect = (entry: SidebarWorkspaceEntry) =>
      collectPinnedSidebarThreads({
        agentsByServerId: new Map([["srv-1", new Map([[pinnedRoot.id, pinnedRoot]])]]),
        workspaceEntriesByKey: new Map([[entry.workspaceKey, entry]]),
      });
    const first = collect(makeWorkspaceEntry());

    expect(
      keepUnchangedThreads(first, collect(makeWorkspaceEntry({ statusBucket: "running" }))),
    ).toBe(first);
    const renamed = keepUnchangedThreads(first, collect(makeWorkspaceEntry({ title: "Kitchen" })));
    expect(renamed[0]?.workspaceEntry.title).toBe("Kitchen");
  });
});

// A fake host: records each label write and can be told to fail the next one.
function fakeHost() {
  const writes: Array<{ agentId: string; labels: Record<string, string> }> = [];
  const errors: string[] = [];
  let failNext = false;
  const deps: SidebarThreadPinDeps = {
    getClient: () => ({
      updateAgent: async (agentId, update) => {
        if (failNext) {
          failNext = false;
          throw new Error("boom");
        }
        writes.push({ agentId, labels: update.labels });
      },
    }),
    showError: (message) => errors.push(message),
    now: () => new Date("2026-12-19T09:00:00.000Z"),
  };
  return {
    deps,
    writes,
    errors,
    failNextWrite() {
      failNext = true;
    },
  };
}

describe("toggleSidebarThreadPin", () => {
  const SERVER_ID = "thread-pin-test-srv";

  beforeEach(() => {
    usePinnedThreadOptimisticStore.getState().reset();
    useSessionStore.getState().initializeSession(SERVER_ID, null as never);
  });

  afterEach(() => {
    usePinnedThreadOptimisticStore.getState().reset();
    useSessionStore.getState().clearSession(SERVER_ID);
  });

  function setAgents(agents: Map<string, Agent>) {
    useSessionStore.setState((state) => ({
      sessions: { ...state.sessions, [SERVER_ID]: { ...state.sessions[SERVER_ID], agents } },
    }));
  }

  it.each([
    ["another workspace", makeAgent({ id: "parent", workspaceId: "other" })],
    ["archived", makeAgent({ id: "parent", archivedAt: new Date("2026-12-15") })],
    ["missing", undefined],
  ] as const)("pins and unpins a top-level thread with its parent %s", async (_, parent) => {
    const child = makeAgent({ id: "child", serverId: SERVER_ID, parentAgentId: "parent" });
    const agents = new Map([[child.id, child]]);
    if (parent) agents.set(parent.id, parent);
    setAgents(agents);
    const entry = makeWorkspaceEntry({ serverId: SERVER_ID });
    function shelf() {
      return collectPinnedSidebarThreads({
        agentsByServerId: new Map([[SERVER_ID, agents]]),
        workspaceEntriesByKey: new Map([[entry.workspaceKey, entry]]),
        optimisticOverrides: usePinnedThreadOptimisticStore.getState().overrides,
      }).map((thread) => thread.agentId);
    }
    const host = fakeHost();
    const target = { serverId: SERVER_ID, agentId: child.id };

    const pinning = toggleSidebarThreadPin(target, host.deps);
    expect(shelf()).toEqual([child.id]);
    await pinning;
    await toggleSidebarThreadPin({ ...target, nextPinned: false }, host.deps);
    expect(shelf()).toEqual([]);
    expect(host.writes).toEqual([
      { agentId: child.id, labels: { [THREAD_PINNED_AT_LABEL]: "2026-12-19T09:00:00.000Z" } },
      { agentId: child.id, labels: { [THREAD_PINNED_AT_LABEL]: "" } },
    ]);
  });

  it("leaves sub-agents alone and reverts a pin whose write fails", async () => {
    const root = makeAgent({ id: "root-a", serverId: SERVER_ID, labels: { existing: "keep" } });
    const sub = makeAgent({ id: "sub-a", serverId: SERVER_ID, parentAgentId: "root-a" });
    setAgents(
      new Map([
        [root.id, root],
        [sub.id, sub],
      ]),
    );
    const host = fakeHost();

    await toggleSidebarThreadPin({ serverId: SERVER_ID, agentId: "sub-a" }, host.deps);
    expect(host.writes).toEqual([]);

    host.failNextWrite();
    await toggleSidebarThreadPin({ serverId: SERVER_ID, agentId: "root-a" }, host.deps);
    const pinKey = toThreadPinKey(SERVER_ID, "root-a");
    expect(usePinnedThreadOptimisticStore.getState().overrides[pinKey]).toBeUndefined();
    expect(host.errors).toEqual(["boom"]);
  });
});

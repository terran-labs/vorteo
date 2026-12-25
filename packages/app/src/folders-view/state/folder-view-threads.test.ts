import { expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { Agent } from "@/stores/session-store";
import { THREAD_PINNED_AT_LABEL } from "@/hooks/use-sidebar-thread-pins";
import { seenRunKey } from "@/graph-runs/model";
import { buildFolderTree, flattenFolderTree } from "../model/rows";
import { EMPTY_TREE_STATE } from "../model/tree-wire";
import { withGraphRuns } from "./folder-view-runs";
import { threadNeedGroup } from "./folder-status";
import { folderPinnedThreads, toFolderSidebarThreads } from "./folder-view-threads";
import { selectThreadChecklistProgress } from "./thread-checklist-progress";

function space(
  serverId: string,
  workspaceKind: SidebarWorkspaceEntry["workspaceKind"],
): SidebarWorkspaceEntry {
  return {
    serverId,
    workspaceKey: `${serverId}:space`,
    workspaceId: "space",
    projectViewKey: `${serverId}:project`,
    projectName: "Redwood Homes",
    projectKind: "git",
    workspaceKind,
    workspaceDirectory: "/repo",
    workspaceDirectoryLabel: "/repo",
    name: "Oak St Kitchen",
    title: null,
    statusBucket: "done",
    statusEnteredAt: null,
    currentBranch: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
  };
}

function thread(serverId: string): Agent {
  const at = new Date("2026-01-01T00:00:00.000Z");
  return {
    serverId,
    id: "thread",
    workspaceId: "space",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: null,
    lastActivityAt: at,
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
    title: "Cabinet measurements",
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

it("uses the Project key for a thread in a worktree", () => {
  const entry = space("host-a", "worktree");
  const agent = thread(entry.serverId);
  const threads = toFolderSidebarThreads({
    agentsByServer: new Map([[entry.serverId, new Map([[agent.id, agent]])]]),
    workspaceEntries: new Map([[entry.workspaceKey, entry]]),
  });
  expect(threads).toMatchObject([
    {
      id: agent.id,
      spaceId: entry.workspaceId,
      projectKey: entry.projectViewKey,
      directoryKey: entry.projectViewKey,
      worktree: true,
      row: { agentId: agent.id },
    },
  ]);
});

it("keeps threads with the same ID on different daemons", () => {
  const spaces = [space("host-a", "checkout"), space("host-b", "checkout")];
  const agentsByServer = new Map(
    spaces.map(({ serverId }) => {
      const agent = thread(serverId);
      return [serverId, new Map([[agent.id, agent]])];
    }),
  );
  const threads = toFolderSidebarThreads({
    agentsByServer,
    workspaceEntries: new Map(spaces.map((entry) => [entry.workspaceKey, entry])),
  });
  expect(threads.map(({ serverId, id }) => [serverId, id])).toEqual([
    ["host-a", "thread"],
    ["host-b", "thread"],
  ]);
});

it("skips a row whose agent cannot be looked up by its ID", () => {
  const entry = space("host-a", "checkout");
  const agent = thread(entry.serverId);
  const threads = toFolderSidebarThreads({
    agentsByServer: new Map([[entry.serverId, new Map([["stale-key", agent]])]]),
    workspaceEntries: new Map([[entry.workspaceKey, entry]]),
  });
  expect(threads).toEqual([]);
});

it("files a thread in a managed Space under the visible Space", () => {
  const entry = space("host-a", "checkout");
  const agent = { ...thread(entry.serverId), workspaceId: "managed-space" };
  const threads = toFolderSidebarThreads({
    agentsByServer: new Map([[entry.serverId, new Map([[agent.id, agent]])]]),
    workspaceEntries: new Map([[entry.workspaceKey, entry]]),
    managedWorkspaceIdsByKey: new Map([[entry.workspaceKey, ["managed-space"]]]),
  });
  expect(threads).toMatchObject([{ id: agent.id, spaceId: entry.workspaceId }]);
});

it("draws the sidebar's pinned threads pinned, with a pin or unpin in flight shown as it will be", () => {
  function pinThread(id: string, labels: Record<string, string>) {
    return {
      serverId: "host",
      id,
      title: id,
      labels,
      spaceId: "space",
      projectKey: "project",
      directoryKey: "project",
      worktree: false,
      starterId: null,
      archived: false,
    };
  }
  const pinned = folderPinnedThreads(
    [
      pinThread("cabinets", { [THREAD_PINNED_AT_LABEL]: "2026-12-19T00:00:00.000Z" }),
      pinThread("grout", {}),
      pinThread("permit", { [THREAD_PINNED_AT_LABEL]: "2026-12-19T00:00:00.000Z" }),
    ],
    {
      "host:grout": { pinnedAt: "2026-12-20T00:00:00.000Z", settled: false },
      "host:permit": { pinnedAt: null, settled: false },
    },
  );
  expect([...pinned].sort()).toEqual(["thread:host:cabinets", "thread:host:grout"]);
});

it("H3: leaves out a thread whose archive Undo is still pending, as today's list does", () => {
  const entry = space("host-a", "local_checkout");
  const agent = thread(entry.serverId);
  const input = {
    agentsByServer: new Map([[entry.serverId, new Map([[agent.id, agent]])]]),
    workspaceEntries: new Map([[entry.workspaceKey, entry]]),
  };
  expect(toFolderSidebarThreads(input).map(({ id }) => id)).toEqual([agent.id]);
  expect(
    toFolderSidebarThreads({
      ...input,
      pendingArchiveByServer: new Map([[entry.serverId, new Set([agent.id])]]),
    }),
  ).toEqual([]);
});

it("passes a thread's own checklist progress to its line, and none for a thread without a checklist", () => {
  const tasks = [
    { text: "Draft release notes", completed: true, status: "completed" as const },
    { text: "Approve release copy", completed: false, status: "pending" as const },
  ];
  const agents = new Map([
    ["release", { id: "release", workspaceId: "kitchen", archivedAt: null, tasks }],
    ["sketch", { id: "sketch", workspaceId: "kitchen", archivedAt: null, tasks: [] }],
  ]);
  const state = {
    sessions: {
      host: {
        serverInfo: { features: { agentTaskSnapshots: true } },
        agents,
        workspaces: new Map(),
      },
    },
  } as unknown as Parameters<typeof selectThreadChecklistProgress>[0];
  const none = new Set<string>();
  expect(selectThreadChecklistProgress(state, "host", "release", none)).toMatchObject({
    completed: 1,
    total: 2,
  });
  expect(selectThreadChecklistProgress(state, "host", "sketch", none)).toBeNull();
});

it("puts a graph's run under the thread that started it, and the threads doing its steps under the run", () => {
  const entry = space("host-a", "checkout");
  const agents = [
    { ...thread(entry.serverId), id: "starter" },
    { ...thread(entry.serverId), id: "step", parentAgentId: "starter" },
    { ...thread(entry.serverId), id: "helper", parentAgentId: "starter" },
  ];
  const threads = toFolderSidebarThreads({
    agentsByServer: new Map([[entry.serverId, new Map(agents.map((agent) => [agent.id, agent]))]]),
    workspaceEntries: new Map([[entry.workspaceKey, entry]]),
  });
  const run = { name: "Plan, build, review", startedByAgentId: "starter" };
  const runs = [
    { ...run, runId: "asks", state: "needs-input", threadIds: ["step"] },
    { ...run, runId: "broken", state: "ended", endKind: "failed" },
    { ...run, runId: "over", state: "ended", endKind: "done", startedByAgentId: "gone" },
    { runId: "unreadable", state: "damaged" },
  ];
  const outline = (seen: string[]) =>
    flattenFolderTree(
      buildFolderTree({
        tree: EMPTY_TREE_STATE,
        threads: withGraphRuns({
          threads,
          runsByServer: new Map([[entry.serverId, runs]]),
          seen: new Set(seen),
        }),
      }),
    ).flatMap(({ depth, node }) =>
      node.kind === "thread" ? [`${depth} ${node.thread.id} ${node.thread.row.state}`] : [],
    );

  const drawn = outline([]);
  expect([...drawn].sort()).toEqual([
    "0 starter done",
    "0 unreadable failed",
    "1 asks needs_input",
    "1 broken failed",
    "1 helper done",
    "2 step done",
  ]);
  expect(drawn.indexOf("2 step done")).toBe(drawn.indexOf("1 asks needs_input") + 1);
  // A run that went wrong stops asking for a look once its page was opened.
  expect(outline([seenRunKey(entry.serverId, "broken")])).toContain("1 broken done");
});

it("sorts a started thread's trouble by whether anyone is dealing with it", () => {
  const entry = space("host-a", "checkout");
  const open = { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null };
  const working = { status: "running", turn: open } as Partial<Agent>;
  const failed: Partial<Agent> = { status: "error", lastError: "Provider exited" };
  const at = "2026-01-01T00:20:00.000Z";
  const outOfUsage: Partial<Agent> = { quotaPausedAt: at };
  const cases: { child: Partial<Agent>; starter?: Partial<Agent>; state: string; group: number }[] =
    [
      // One long command sends nothing that moves its times; only the Host can call it quiet.
      { child: working, state: "running", group: 2 },
      { child: { ...working, quietSince: at }, state: "stalled", group: 1 },
      { child: failed, state: "failed", group: 1 },
      { child: { ...failed, stopHandledByParentAt: at }, state: "failed", group: 1 },
      { child: { ...failed, stopSeenByParentAt: at }, state: "failed_seen", group: 3 },
      {
        child: { ...failed, stopSeenByParentAt: at },
        starter: outOfUsage,
        state: "failed",
        group: 1,
      },
      {
        child: { ...failed, stopSeenByParentAt: at, stopHandledByParentAt: at },
        starter: outOfUsage,
        state: "failed_seen",
        group: 3,
      },
    ];
  for (const { child, starter, state, group } of cases) {
    const parent = { ...thread(entry.serverId), id: "starter", ...starter };
    const started = { ...thread(entry.serverId), parentAgentId: parent.id, ...child };
    const threads = toFolderSidebarThreads({
      agentsByServer: new Map([
        [
          entry.serverId,
          new Map([
            [parent.id, parent],
            [started.id, started],
          ]),
        ],
      ]),
      workspaceEntries: new Map([[entry.workspaceKey, entry]]),
      startedThreadsReadDone: true,
    });
    const drawn = threads.find(({ id }) => id === started.id);
    expect(drawn?.row.state).toBe(state);
    expect(drawn && threadNeedGroup(drawn)).toBe(group);
  }
});

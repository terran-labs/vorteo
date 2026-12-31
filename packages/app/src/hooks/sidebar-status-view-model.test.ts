import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { Agent } from "@/stores/session-store";
import { STATUS_BUCKET_ORDER } from "@/utils/sidebar-agent-state";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";
import { workspaceStatusThreads } from "@/workspace-status/status-threads";
import {
  buildStatusGroups,
  buildStatusShortcutIndex,
  getStatusBucketLabel,
  workspaceRowState,
  type StatusGroup,
  type StatusGroupRow,
} from "./sidebar-status-view-model";

function ws(
  input: Partial<SidebarWorkspaceEntry> & { workspaceKey: string },
): SidebarWorkspaceEntry {
  return {
    serverId: input.serverId ?? "srv",
    workspaceId: input.workspaceId ?? input.workspaceKey.split(":")[1] ?? "ws",
    projectViewKey: input.projectViewKey ?? "proj",
    projectName: input.projectName ?? "Project",
    projectRootPath: input.projectRootPath,
    workspaceDirectory: input.workspaceDirectory ?? "",
    workspaceDirectoryLabel: input.workspaceDirectoryLabel ?? "",
    projectKind: input.projectKind ?? "git",
    workspaceKind: input.workspaceKind ?? "worktree",
    name: input.name ?? "main",
    title: input.title ?? null,
    currentBranch: input.currentBranch ?? null,
    statusBucket: input.statusBucket ?? "done",
    statusEnteredAt: input.statusEnteredAt ?? null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    workspaceKey: input.workspaceKey,
  };
}

function d(iso: string): Date {
  return new Date(iso);
}

const emptyProjectNames = new Map<string, string>();

describe("buildStatusGroups", () => {
  it("groups workspaces by status bucket in fixed order", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:done-ws", statusBucket: "done", name: "done-ws" }),
      ws({
        workspaceKey: "srv:needs-input-ws",
        statusBucket: "needs_input",
        name: "needs-input-ws",
      }),
      ws({ workspaceKey: "srv:running-ws", statusBucket: "running", name: "running-ws" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(["needs_input", "running", "done"]);
    expect(groups[0]?.label).toBe("Needs input");
    expect(groups[1]?.label).toBe("Working");
    expect(groups[2]?.label).toBe("Idle");
  });

  it("omits empty buckets", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:a", statusBucket: "done" }),
      ws({ workspaceKey: "srv:b", statusBucket: "running" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(["running", "done"]);
  });

  it("omits the Idle (done) bucket when excludeDone is set", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:done-ws", statusBucket: "done", name: "done-ws" }),
      ws({ workspaceKey: "srv:running-ws", statusBucket: "running", name: "running-ws" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t, undefined, {
      excludeDone: true,
    });
    expect(groups.map((g) => g.bucket)).toEqual(["running"]);

    const onlyIdle = buildStatusGroups(
      [ws({ workspaceKey: "srv:only-done", statusBucket: "done" })],
      emptyProjectNames,
      i18n.t,
      undefined,
      { excludeDone: true },
    );
    expect(onlyIdle).toEqual([]);
  });

  it("sorts by statusEnteredAt desc within a bucket", () => {
    const workspaces = [
      ws({
        workspaceKey: "srv:old",
        statusBucket: "done",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:new",
        statusBucket: "done",
        statusEnteredAt: d("2026-06-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:mid",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual(["srv:new", "srv:mid", "srv:old"]);
  });

  it("sorts null timestamps last within a bucket", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:null-a", statusBucket: "done", statusEnteredAt: null }),
      ws({
        workspaceKey: "srv:ts",
        statusBucket: "done",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:null-b", statusBucket: "done", statusEnteredAt: null }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual([
      "srv:ts",
      "srv:null-a",
      "srv:null-b",
    ]);
  });

  it("tie-breaks by project name, then workspace name, then workspaceKey", () => {
    const projectNames = new Map<string, string>([
      ["proj-b", "Beta"],
      ["proj-a", "Alpha"],
    ]);

    const workspaces = [
      ws({
        workspaceKey: "srv:1",
        statusBucket: "done",
        projectViewKey: "proj-b",
        name: "zebra",
      }),
      ws({
        workspaceKey: "srv:2",
        statusBucket: "done",
        projectViewKey: "proj-a",
        name: "alpha",
      }),
      ws({
        workspaceKey: "srv:3",
        statusBucket: "done",
        projectViewKey: "proj-a",
        name: "alpha",
      }),
    ];

    const groups = buildStatusGroups(workspaces, projectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual(["srv:2", "srv:3", "srv:1"]);
  });

  it("returns empty array for no workspaces", () => {
    const groups = buildStatusGroups([], emptyProjectNames, i18n.t);
    expect(groups).toEqual([]);
  });

  it("uses hydrated workspace entries with real status, not structural placeholders", () => {
    const workspaces = [
      ws({
        workspaceKey: "srv:ni",
        statusBucket: "needs_input",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:fail",
        statusBucket: "failed",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:att",
        statusBucket: "attention",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:run",
        statusBucket: "running",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:dn", statusBucket: "done", statusEnteredAt: null }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(STATUS_BUCKET_ORDER);
    expect(groups.map((g) => g.label)).toEqual(
      STATUS_BUCKET_ORDER.map((b) => getStatusBucketLabel(b, i18n.t)),
    );
    // Each group has exactly one row with the matching bucket
    for (const group of groups) {
      expect(group.rows).toHaveLength(1);
      expect(group.rows[0]?.workspace.statusBucket).toBe(group.bucket);
    }
  });
});

describe("Spaces that ask nothing of you but are not idle", () => {
  const at = d("2026-12-20T10:00:00Z");
  function thread(workspaceId: string, rest: Partial<Agent>): Agent {
    return {
      serverId: "srv",
      id: `${workspaceId}-thread`,
      workspaceId,
      status: "idle",
      turn: { phase: "idle" },
      parentAgentId: null,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
      attentionTimestamp: null,
      pendingPermissions: [],
      labels: {},
      ...rest,
    } as unknown as Agent;
  }

  it("stand under Waiting, Usage limit and Unfinished, as their own marks say", () => {
    const task = { id: "tiles", text: "Order the tiles", completed: false, source: "vorteo" };
    const question = { id: "q", status: "open", prompt: "Which tile?", blocks: ["tiles"] };
    const agents = new Map(
      [
        thread("bath", { tasks: [task], questions: [question] } as unknown as Partial<Agent>),
        thread("attic", { tasks: [task] } as unknown as Partial<Agent>),
        thread("garden", {}),
        thread("issue", { requiresAttention: true, attentionReason: "finished" }),
      ].map((agent) => [agent.id, agent]),
    );
    const workspaces = [
      ws({ workspaceKey: "srv:garden", name: "garden" }),
      ws({ workspaceKey: "srv:attic", name: "attic", statusBucket: "attention" }),
      { ...ws({ workspaceKey: "srv:roof", name: "roof" }), usageLimitHeld: true as const },
      // A Factory issue worker's finished turn is not news for the owner.
      {
        ...ws({ workspaceKey: "srv:issue", name: "issue" }),
        factoryIssue: { issue: 7, installation: null },
      },
      ws({ workspaceKey: "srv:bath", name: "bath", statusBucket: "attention" }),
    ];
    const rowStates = new Map(
      workspaces.map((workspace) => [
        workspace.workspaceKey,
        workspaceRowState({ workspace, agents }),
      ]),
    );
    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t, rowStates);
    const names = (rows: StatusGroupRow[]) => rows.map((row) => row.workspace.name).join(", ");
    expect(groups.map(({ label, rows }) => [label, names(rows)])).toEqual([
      ["Waiting", "bath"],
      ["Usage limit", "roof"],
      ["Unfinished", "attic"],
      ["Idle", "garden, issue"],
    ]);
  });
});

describe("the threads of one workspace", () => {
  const bath = ws({ workspaceKey: "srv:bath", name: "Order the tiles", statusBucket: "running" });
  function thread(id: string, rest: Partial<Agent>): Agent {
    return {
      serverId: "srv",
      id,
      title: id,
      workspaceId: "bath",
      status: "idle",
      turn: { phase: "idle" },
      parentAgentId: null,
      archivedAt: null,
      createdAt: d("2026-11-01T00:00:00Z"),
      updatedAt: d("2026-12-24T05:21:00Z"),
      lastActivityAt: d("2026-11-01T00:00:00Z"),
      lastUserMessageAt: null,
      attentionTimestamp: null,
      pendingPermissions: [],
      labels: {},
      ...rest,
    } as unknown as Agent;
  }
  function listed(
    agents: Agent[],
    options?: Partial<Parameters<typeof workspaceStatusThreads>[0]>,
  ) {
    const threads = workspaceStatusThreads({
      workspace: bath,
      agents: new Map(agents.map((agent) => [agent.id, agent])),
      ...options,
    });
    const groups = buildStatusGroups([bath], emptyProjectNames, i18n.t, undefined, {
      threads: new Map([[bath.workspaceKey, threads]]),
    });
    return groups.map(({ label, rows }) => [label, rows.map((row) => row.thread?.title ?? null)]);
  }

  it("are each listed by their own name and state, not as the workspace", () => {
    expect(
      listed([
        thread("Estimate vs actual", { requiresAttention: true, attentionReason: "finished" }),
        thread("Paint colours", {}),
        thread("Book the plumber", {
          status: "running",
          turn: { phase: "open" },
        } as unknown as Partial<Agent>),
      ]),
    ).toEqual([
      ["Ready to review", ["Estimate vs actual"]],
      ["Working", ["Book the plumber"]],
      ["Idle", ["Paint colours"]],
    ]);
  });

  it("stand newest first by what happened in them, not by when the Host rewrote their record", () => {
    expect(
      listed([
        thread("Old, rewritten today", {
          updatedAt: d("2026-12-29T00:00:00Z"),
          lastActivityAt: d("2026-11-09T00:00:00Z"),
        }),
        thread("Asked yesterday", { lastUserMessageAt: d("2026-12-28T00:00:00Z") }),
        thread("Active last week", { lastActivityAt: d("2026-12-22T00:00:00Z") }),
      ]),
    ).toEqual([["Idle", ["Asked yesterday", "Active last week", "Old, rewritten today"]]]);
  });

  it("keep their place while they work, and move up when the owner writes", () => {
    const working = { status: "running", turn: { phase: "open" } } as unknown as Partial<Agent>;
    const first = thread("Working since nine", {
      ...working,
      lastUserMessageAt: d("2026-12-29T09:00:00Z"),
      lastActivityAt: d("2026-12-29T11:00:00Z"),
    });
    const second = thread("Working since ten", {
      ...working,
      lastUserMessageAt: d("2026-12-29T10:00:00Z"),
      lastActivityAt: d("2026-12-29T10:00:05Z"),
    });
    expect(listed([first, second])).toEqual([
      ["Working", ["Working since ten", "Working since nine"]],
    ]);
    const answered = { ...first, lastUserMessageAt: d("2026-12-29T11:30:00Z") };
    expect(listed([answered, second])).toEqual([
      ["Working", ["Working since nine", "Working since ten"]],
    ]);
  });

  it("show a finished terminal on the newest one, and a Factory worker's finish as Idle", () => {
    const threads = [
      thread("Older", {}),
      thread("Newer", { lastActivityAt: d("2026-12-22T00:00:00Z") }),
    ];
    expect(listed(threads, { terminalFinished: true })).toEqual([
      ["Ready to review", ["Newer"]],
      ["Idle", ["Older"]],
    ]);
    expect(
      listed([thread("Issue 7", { requiresAttention: true, attentionReason: "finished" })], {
        workspace: { ...bath, factoryIssue: { issue: 7, installation: null } },
      }),
    ).toEqual([["Idle", ["Issue 7"]]]);
  });

  it("leave a workspace without any as a row of its own", () => {
    expect(listed([])).toEqual([["Working", [null]]]);
  });
});

describe("buildStatusShortcutIndex", () => {
  function group(workspaceKeys: string[], bucket: StatusGroup["bucket"]): StatusGroup {
    const workspaces = workspaceKeys.map((workspaceKey) => ws({ workspaceKey }));
    const states = new Map(workspaceKeys.map((key) => [key, bucket]));
    return buildStatusGroups(workspaces, emptyProjectNames, i18n.t, states)[0]!;
  }

  it("assigns sequential numbers in status visual order", () => {
    const groups = [
      group(["srv:ni"], "needs_input"),
      group(["srv:run", "srv:run2"], "running"),
      group(["srv:dn"], "done"),
    ];

    const index = buildStatusShortcutIndex(groups);

    expect(index.get("srv:ni")).toBe(1);
    expect(index.get("srv:run")).toBe(2);
    expect(index.get("srv:run2")).toBe(3);
    expect(index.get("srv:dn")).toBe(4);
  });

  it("stops at 9 shortcuts", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ws({ workspaceKey: `srv:ws${i}` }));
    const groups = buildStatusGroups(rows, emptyProjectNames, i18n.t);

    const index = buildStatusShortcutIndex(groups);

    expect(index.size).toBe(9);
    expect(index.get(groups[0]!.rows[8]!.rowKey)).toBe(9);
    expect(index.has(groups[0]!.rows[9]!.rowKey)).toBe(false);
  });

  it("returns empty map for empty groups", () => {
    const index = buildStatusShortcutIndex([]);
    expect(index.size).toBe(0);
  });
});

describe("getStatusBucketLabel", () => {
  it("reads in the active app language", async () => {
    await i18n.changeLanguage("fr");
    try {
      expect(STATUS_BUCKET_ORDER.map((bucket) => getStatusBucketLabel(bucket, i18n.t))).toEqual([
        "Attend une réponse",
        "Échec",
        "À relire",
        "En cours",
        "Inactif",
      ]);
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

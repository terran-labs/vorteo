import { isMigratedFromDevAgent } from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import { oldestOwnerWait } from "@/open-questions/long-wait";
import { openQuestionCount } from "@/open-questions/model";
import type { Agent } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { showsReviewWait } from "@/task-checklist/review-wait";
import { STATUS_KEY_ORDER } from "./sidebar-agent-state";
import {
  buildWorkspaceAgentActivityIndex,
  buildWorkspaceHelperRows,
  buildWorkspaceThreadRows,
  deriveThreadStateBucket,
  sameWorkspaceThreadRows,
  threadStatusState,
  type WorkspaceThreadRow,
} from "./workspace-agent-activity";

function agent(input: {
  id: string;
  workspaceId?: string;
  status?: Agent["status"];
  turn?: Agent["turn"];
  updatedAt: string;
  attentionTimestamp?: string | null;
  requiresAttention?: boolean;
  attentionReason?: Agent["attentionReason"];
  pendingPermissionCount?: number;
  pendingPermissions?: Agent["pendingPermissions"];
  archivedAt?: string | null;
  finishedHelperSince?: string;
  parentAgentId?: string | null;
  title?: string | null;
  tasks?: Agent["tasks"];
  questions?: Agent["questions"];
}): Agent {
  return {
    serverId: "host-a",
    id: input.id,
    provider: "codex",
    status: input.status ?? "idle",
    turn:
      input.turn ??
      (input.status === "running"
        ? {
            phase: "open",
            turnId: "turn-1",
            startedAt: null,
            cancellationRequestId: null,
          }
        : { phase: "idle", cancellationRequestId: null }),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date(input.updatedAt),
    lastUserMessageAt: null,
    lastActivityAt: new Date(input.updatedAt),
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
    pendingPermissions:
      input.pendingPermissions ??
      Array.from({ length: input.pendingPermissionCount ?? 0 }, (_, index) => ({
        id: `permission-${index}`,
        provider: "codex",
        name: "shell",
        kind: "tool",
        input: {},
      })),
    persistence: null,
    title: null,
    cwd: "/repo",
    workspaceId: input.workspaceId,
    model: null,
    requiresAttention: input.requiresAttention,
    attentionReason: input.attentionReason,
    attentionTimestamp: input.attentionTimestamp ? new Date(input.attentionTimestamp) : null,
    finishedHelperSince: input.finishedHelperSince,
    archivedAt: input.archivedAt ? new Date(input.archivedAt) : null,
    parentAgentId: input.parentAgentId ?? null,
    labels: {},
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.tasks ? { tasks: input.tasks } : {}),
    ...(input.questions ? { questions: input.questions } : {}),
  };
}

describe("workspace agent activity index", () => {
  it("uses turn liveness for running while preserving protocol lifecycle states", () => {
    const result = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "open",
          agent({
            id: "open",
            workspaceId: "workspace-open",
            status: "idle",
            turn: {
              phase: "open",
              turnId: null,
              startedAt: null,
              cancellationRequestId: null,
            },
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ],
        [
          "idle-error",
          agent({
            id: "idle-error",
            workspaceId: "workspace-error",
            status: "error",
            turn: { phase: "idle", cancellationRequestId: null },
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ],
      ]),
    );

    expect(result.get("workspace-open")?.status).toBe("running");
    expect(result.get("workspace-error")?.status).toBe("failed");
  });

  it("keeps the latest active root agent for each workspace", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "older",
          agent({
            id: "older",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "permission",
          agent({
            id: "permission",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:01:00.000Z",
            pendingPermissionCount: 1,
          }),
        ],
        [
          "attention",
          agent({
            id: "attention",
            workspaceId: "workspace-b",
            updatedAt: "2026-06-01T10:00:00.000Z",
            attentionTimestamp: "2026-06-01T10:02:00.000Z",
            requiresAttention: true,
            attentionReason: "finished",
          }),
        ],
      ]),
    );

    expect(index).toEqual(
      new Map([
        [
          "workspace-a",
          {
            agentId: "permission",
            status: "needs_input",
            enteredAt: new Date("2026-06-01T10:01:00.000Z"),
          },
        ],
        [
          "workspace-b",
          {
            agentId: "attention",
            status: "attention",
            enteredAt: new Date("2026-06-01T10:02:00.000Z"),
          },
        ],
      ]),
    );
  });

  it("does not let archived or child agents change root workspace activity", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "child",
          agent({
            id: "child",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:03:00.000Z",
            pendingPermissionCount: 1,
            parentAgentId: "root",
          }),
        ],
        [
          "archived",
          agent({
            id: "archived",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:04:00.000Z",
            requiresAttention: true,
            attentionReason: "error",
            archivedAt: "2026-06-01T10:04:00.000Z",
          }),
        ],
      ]),
    );

    expect(index.get("workspace-a")).toEqual({
      agentId: "root",
      status: "running",
      enteredAt: new Date("2026-06-01T10:00:00.000Z"),
    });
  });

  it("treats a cross-workspace subagent as activity in its own workspace", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "parent",
          agent({
            id: "parent",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "child",
          agent({
            id: "child",
            workspaceId: "workspace-b",
            status: "running",
            updatedAt: "2026-06-01T10:03:00.000Z",
            parentAgentId: "parent",
          }),
        ],
      ]),
    );

    expect(index).toEqual(
      new Map([
        [
          "workspace-a",
          {
            agentId: "parent",
            status: "done",
            enteredAt: new Date("2026-06-01T10:00:00.000Z"),
          },
        ],
        [
          "workspace-b",
          {
            agentId: "child",
            status: "running",
            enteredAt: new Date("2026-06-01T10:03:00.000Z"),
          },
        ],
      ]),
    );
  });

  it("preserves the activity index while the same agent remains in the same status", () => {
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
      ]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:05:00.000Z",
          }),
        ],
      ]),
      previous,
    );

    expect(next).toBe(previous);
    expect(next.get("workspace-a")?.enteredAt).toEqual(new Date("2026-06-01T10:00:00.000Z"));
  });

  it("records a new entry time when an agent changes status", () => {
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
      ]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "idle",
            updatedAt: "2026-06-01T10:05:00.000Z",
            pendingPermissionCount: 1,
          }),
        ],
      ]),
      previous,
    );

    expect(next).not.toBe(previous);
    expect(next.get("workspace-a")).toEqual({
      agentId: "root",
      status: "needs_input",
      enteredAt: new Date("2026-06-01T10:05:00.000Z"),
    });
  });

  it("elevates workspace activity to needs_input when a subagent hits a safety stop or a root thread needs input", () => {
    const safetyPermission: Agent["pendingPermissions"] = [
      {
        id: "perm-safety",
        provider: "codex",
        name: "shell",
        kind: "tool",
        input: { command: "rm -rf dist" },
        metadata: { deleteFinding: "dist" },
      },
    ];
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root-running",
          agent({
            id: "root-running",
            workspaceId: "workspace-subagent-stop",
            status: "running",
            updatedAt: "2026-06-01T10:10:00.000Z",
          }),
        ],
        [
          "child-safety-stop",
          agent({
            id: "child-safety-stop",
            workspaceId: "workspace-subagent-stop",
            status: "running",
            updatedAt: "2026-06-01T10:05:00.000Z",
            parentAgentId: "root-running",
            pendingPermissions: safetyPermission,
          }),
        ],
        [
          "root-waiting",
          agent({
            id: "root-waiting",
            workspaceId: "workspace-sibling-priority",
            status: "idle",
            updatedAt: "2026-06-01T10:01:00.000Z",
            pendingPermissionCount: 1,
          }),
        ],
        [
          "root-newer-running",
          agent({
            id: "root-newer-running",
            workspaceId: "workspace-sibling-priority",
            status: "running",
            updatedAt: "2026-06-01T10:20:00.000Z",
          }),
        ],
      ]),
    );

    expect(index.get("workspace-subagent-stop")).toEqual({
      agentId: "child-safety-stop",
      status: "needs_input",
      enteredAt: new Date("2026-06-01T10:05:00.000Z"),
    });
    expect(index.get("workspace-sibling-priority")).toEqual({
      agentId: "root-waiting",
      status: "needs_input",
      enteredAt: new Date("2026-06-01T10:01:00.000Z"),
    });
  });
});

describe("workspace thread rows", () => {
  it("lists a workspace's own threads, each in its own state, most urgent first", () => {
    const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    const open = {
      phase: "open",
      turnId: "t",
      startedAt: null,
      cancellationRequestId: null,
    } as const;
    const agents = new Map(
      [
        agent({ id: "working", workspaceId: "w", status: "running", turn: open, updatedAt: at(5) }),
        agent({
          id: "approval",
          workspaceId: "w",
          status: "running",
          turn: open,
          updatedAt: at(1),
          pendingPermissionCount: 1,
        }),
        agent({ id: "seen", workspaceId: "w", updatedAt: at(9) }),
        agent({
          id: "finished",
          workspaceId: "w",
          updatedAt: at(2),
          requiresAttention: true,
          attentionReason: "finished",
        }),
        agent({
          id: "on-review",
          workspaceId: "w",
          updatedAt: at(3),
          tasks: [{ id: "t1", text: "Ship", status: "review", completed: false }] as Agent["tasks"],
        }),
        agent({ id: "archived", workspaceId: "w", updatedAt: at(8), archivedAt: at(8) }),
        agent({
          id: "child",
          workspaceId: "w",
          status: "running",
          turn: open,
          updatedAt: at(7),
          parentAgentId: "working",
        }),
        agent({ id: "elsewhere", workspaceId: "x", updatedAt: at(6) }),
        agent({
          id: "hidden",
          workspaceId: "w",
          updatedAt: at(8),
          parentAgentId: "elsewhere",
          finishedHelperSince: at(8),
        }),
        agent({
          id: "hidden-child",
          workspaceId: "w",
          updatedAt: at(8),
          parentAgentId: "working",
          finishedHelperSince: at(8),
        }),
      ].map((entry) => [entry.id, entry]),
    );
    const rows = buildWorkspaceThreadRows(agents, "w");
    expect(rows.map((row) => [row.agentId, row.state])).toEqual([
      ["approval", "needs_input"],
      ["finished", "attention"],
      ["working", "running"],
      ["on-review", "waiting"],
      ["seen", "done"],
    ]);
    expect(buildWorkspaceHelperRows(agents, "w").map((row) => row.agentId)).toEqual(["child"]);
  });

  it("moves a thread when its state changes, not while it works", () => {
    const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    const working = (id: string, minute: number) =>
      agent({ id, workspaceId: "order", status: "running", updatedAt: at(minute) });
    const order = (...threads: Agent[]) =>
      buildWorkspaceThreadRows(new Map(threads.map((entry) => [entry.id, entry])), "order").map(
        (row) => row.agentId,
      );
    const first = order(working("order-a", 1), working("order-b", 2), working("order-c", 3));
    // New output from the last thread in the list leaves it last.
    const last = first.at(-1)!;
    const others = first.slice(0, -1).map((id) => working(id, 4));
    expect(order(...others, working(last, 30))).toEqual(first);
    // Finishing moves it: Ready to review lists above Working.
    const finished = agent({
      id: last,
      workspaceId: "order",
      updatedAt: at(31),
      requiresAttention: true,
      attentionReason: "finished",
    });
    expect(order(...others, finished)[0]).toBe(last);
  });

  describe("keeps confirmed waits apart from unfinished tasks, in priority order", () => {
    const openTask = { id: "t1", text: "Ship", status: "pending", completed: false } as const;
    const blockedTask = { ...openTask, status: "blocked", source: "vorteo" } as const;
    const ownerQuestion = (audience?: "supervisor") =>
      ({
        id: "q1",
        status: "open",
        prompt: "Which way?",
        blocks: ["t1"],
        ...(audience ? { audience } : {}),
      }) as unknown as NonNullable<Agent["questions"]>[number];
    const idle = { id: "t", workspaceId: "w", updatedAt: "2026-01-01T00:01:00.000Z" };
    it.each<{ name: string; thread: Agent; child?: Partial<Agent>; state: string }>([
      { name: "idle with no tasks", thread: agent(idle), state: "done" },
      {
        name: "idle with an open task",
        thread: agent({ ...idle, tasks: [openTask] }),
        state: "unfinished",
      },
      {
        name: "a blocked task alone is not a wait",
        thread: agent({ ...idle, tasks: [blockedTask] }),
        state: "unfinished",
      },
      {
        name: "an owner question blocking the task is a wait",
        thread: agent({ ...idle, tasks: [blockedTask], questions: [ownerQuestion()] }),
        state: "waiting",
      },
      {
        name: "a supervisor question is not an owner wait",
        thread: agent({ ...idle, tasks: [blockedTask], questions: [ownerQuestion("supervisor")] }),
        state: "unfinished",
      },
      {
        name: "a watched child confirms its creator waits",
        thread: agent({ ...idle, tasks: [openTask] }),
        child: { permissionWatchedByCreator: true, createdByAgentId: "t" },
        state: "waiting",
      },
      {
        name: "an unread result outranks open tasks",
        thread: agent({
          ...idle,
          tasks: [openTask],
          requiresAttention: true,
          attentionReason: "finished",
        }),
        state: "attention",
      },
      {
        name: "a usage hold outranks open tasks",
        thread: {
          ...agent({ ...idle, tasks: [openTask] }),
          usageLimitHold: { stoppedAt: "2026-01-01T00:00:00.000Z", attempts: 0 },
        } as Agent,
        state: "quota_held",
      },
      {
        name: "work in progress outranks open tasks",
        thread: agent({ ...idle, status: "running", tasks: [openTask] }),
        state: "running",
      },
      {
        name: "a failure outranks open tasks",
        thread: agent({ ...idle, status: "error", tasks: [openTask] }),
        state: "failed",
      },
    ])("$name", ({ thread, child, state }) => {
      const agents = new Map<string, Agent>([[thread.id, thread]]);
      if (child) {
        // The watched child runs elsewhere, so it is not one of this workspace's threads.
        const watched = {
          ...agent({ id: "c", workspaceId: "x", updatedAt: idle.updatedAt }),
          ...child,
        };
        agents.set(watched.id, watched);
      }
      const rows = buildWorkspaceThreadRows(agents, "w");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe(state);
      // A tab, the command palette and the link to a parent show the line's state.
      expect(threadStatusState(agents, thread)).toBe(state);
    });
  });

  it("gives a thread without a line the same state by itself", () => {
    const idle = { id: "t", workspaceId: "w", updatedAt: "2026-01-01T00:01:00.000Z" };
    const openTask = { id: "t1", text: "Ship", status: "pending", completed: false } as const;
    const parent = agent({ ...idle, id: "parent" });
    const helper = agent({ ...idle, parentAgentId: "parent", tasks: [openTask] });
    const agents = new Map([parent, helper].map((entry) => [entry.id, entry]));
    expect(threadStatusState(agents, helper)).toBe("unfinished");
    // Marked running without a live turn, and opened from its details only.
    const stale = agent({
      ...idle,
      id: "stale",
      status: "running",
      turn: { phase: "idle", cancellationRequestId: null },
    });
    expect(threadStatusState(agents, stale)).toBe("done");
  });

  it("shows a thread as working while a message to it is on its way", () => {
    const at = { workspaceId: "w", updatedAt: "2026-01-01T00:01:00.000Z" };
    const openTask = { id: "t1", text: "Ship", status: "pending", completed: false } as const;
    const unfinished = agent({ ...at, id: "unfinished", tasks: [openTask] });
    const stopped = agent({ ...at, id: "stopped", status: "error" });
    const asking = agent({ ...at, id: "asking", pendingPermissionCount: 1 });
    const agents = new Map([unfinished, stopped, asking].map((entry) => [entry.id, entry]));
    expect(threadStatusState(agents, unfinished, true)).toBe("running");
    expect(threadStatusState(agents, stopped, true)).toBe("running");
    expect(threadStatusState(agents, asking, true)).toBe("needs_input");
  });

  it("shows a thread held at a usage limit as held, never as failed, with its reset", () => {
    const resetsAt = "2026-01-01T05:00:00.000Z";
    const held = (id: string, status: Agent["status"], hold: Partial<Agent["usageLimitHold"]>) => ({
      ...agent({ id, workspaceId: "w", status, updatedAt: "2026-01-01T00:01:00.000Z" }),
      usageLimitHold: { stoppedAt: "2026-01-01T00:00:00.000Z", attempts: 0, ...hold },
    });
    const agents = new Map(
      [
        held("waiting", "idle", { resetsAt }),
        held("stopped-on-error", "error", { resetsAt }),
        held("released", "idle", { releasedAt: "2026-01-01T00:02:00.000Z" }),
        held("opted-out", "error", { optOut: true }),
      ].map((entry) => [entry.id, entry as Agent]),
    );
    const rows = new Map(buildWorkspaceThreadRows(agents, "w").map((row) => [row.agentId, row]));
    expect(rows.get("waiting")).toMatchObject({
      state: "quota_held",
      quotaResetsAt: resetsAt,
      quotaProvider: "codex",
    });
    expect(rows.get("stopped-on-error")?.state).toBe("quota_held");
    expect(rows.get("released")?.state).toBe("done");
    expect(rows.get("opted-out")?.state).toBe("failed");
  });

  it("puts the newest first within a state and counts each thread's open questions", () => {
    const agents = new Map(
      [
        agent({ id: "older", workspaceId: "w", updatedAt: "2026-01-01T00:01:00.000Z" }),
        agent({
          id: "newer",
          workspaceId: "w",
          updatedAt: "2026-01-01T00:02:00.000Z",
          questions: [
            {
              id: "00000000-0000-4000-8000-000000000001",
              question: "Which?",
              why: "It decides.",
              recommendedDefault: "A",
              askedAt: "2026-01-01T00:02:00.000Z",
              askedBy: "newer",
              status: "open",
            },
          ],
        }),
      ].map((entry) => [entry.id, entry]),
    );
    expect(
      buildWorkspaceThreadRows(agents, "w").map((row) => [row.agentId, row.openQuestions]),
    ).toEqual([
      ["newer", 1],
      ["older", 0],
    ]);
  });

  it("shows a thread as working while a sub-agent of it in the same workspace works", () => {
    // The workspace's own mark already counts a working sub-agent in the same workspace as
    // Working (the daemon's roll-up), so the line of the thread that started it says so too.
    const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    const open = {
      phase: "open",
      turnId: "t",
      startedAt: null,
      cancellationRequestId: null,
    } as const;
    const working = (id: string, parentAgentId: string | null, workspaceId = "w") =>
      agent({ id, workspaceId, status: "running", turn: open, updatedAt: at(5), parentAgentId });
    const cases = [
      {
        name: "an idle thread whose sub-agent works",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1) }),
          working("helper", "lead"),
        ],
        lines: [["lead", "running"]],
      },
      {
        name: "a finished thread whose sub-agent's own sub-agent works",
        agents: [
          agent({
            id: "lead",
            workspaceId: "w",
            updatedAt: at(1),
            requiresAttention: true,
            attentionReason: "finished",
          }),
          agent({ id: "helper", workspaceId: "w", updatedAt: at(2), parentAgentId: "lead" }),
          working("deep", "helper"),
        ],
        lines: [["lead", "running"]],
      },
      {
        name: "a thread waiting on you keeps that state",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1), pendingPermissionCount: 1 }),
          working("helper", "lead"),
        ],
        lines: [["lead", "needs_input"]],
      },
      {
        name: "a detached thread is its own line and no longer lifts its old parent",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1) }),
          working("detached", null),
        ],
        lines: [
          ["detached", "running"],
          ["lead", "done"],
        ],
      },
      {
        name: "a sub-agent in another workspace works there, not here",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1) }),
          working("abroad", "lead", "x"),
        ],
        lines: [["lead", "done"]],
      },
      {
        name: "an archived sub-agent lifts nothing",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1) }),
          agent({
            id: "gone",
            workspaceId: "w",
            status: "running",
            turn: open,
            updatedAt: at(5),
            parentAgentId: "lead",
            archivedAt: at(6),
          }),
        ],
        lines: [["lead", "done"]],
      },
      {
        name: "a sub-agent stopped on a bypass safety stop elevates its root thread to needs_input",
        agents: [
          agent({ id: "lead", workspaceId: "w", status: "running", turn: open, updatedAt: at(1) }),
          agent({
            id: "helper",
            workspaceId: "w",
            status: "running",
            turn: open,
            updatedAt: at(5),
            parentAgentId: "lead",
            pendingPermissions: [
              {
                id: "perm-safety",
                provider: "claude",
                name: "Bash",
                kind: "tool",
                input: { command: "rm -rf tmp" },
                metadata: {
                  decisionReason: "Dangerous rm operation on statically-unresolvable target: $TMP",
                },
              },
            ],
          }),
        ],
        lines: [["lead", "needs_input"]],
      },
      {
        name: "a sub-agent with an ordinary Claude decisionReason does not elevate its root thread to needs_input",
        agents: [
          agent({ id: "lead", workspaceId: "w", status: "running", turn: open, updatedAt: at(1) }),
          agent({
            id: "helper",
            workspaceId: "w",
            status: "running",
            turn: open,
            updatedAt: at(5),
            parentAgentId: "lead",
            pendingPermissions: [
              {
                id: "perm-ordinary-reason",
                provider: "claude",
                name: "Bash",
                kind: "tool",
                input: { command: "git status" },
                metadata: {
                  decisionReason: "A permission rule denies a command in this shell -c script",
                },
              },
            ],
          }),
        ],
        lines: [["lead", "running"]],
      },
      {
        name: "an ordinary non-safety-stop sub-agent permission still reports its idle root thread as running",
        agents: [
          agent({ id: "lead", workspaceId: "w", updatedAt: at(1) }),
          agent({
            id: "helper",
            workspaceId: "w",
            updatedAt: at(5),
            parentAgentId: "lead",
            pendingPermissionCount: 1,
          }),
        ],
        lines: [["lead", "running"]],
      },
    ];
    for (const testCase of cases) {
      const agents = new Map(testCase.agents.map((entry) => [entry.id, entry]));
      expect(
        buildWorkspaceThreadRows(agents, "w").map((row) => [row.agentId, row.state]),
        testCase.name,
      ).toEqual(testCase.lines);
    }
  });
});

/**
 * The per-workspace builder the shared index replaced, kept here as the reference it must match:
 * it walks the whole host for one workspace, with the same rules for roots, sub-agent work,
 * review waits, open questions and order.
 */
function referenceThreadsWithWorkingSubagents(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
): ReadonlySet<string> {
  const working = new Set<string>();
  for (const child of agents.values()) {
    if (child.workspaceId !== workspaceId || child.archivedAt || !child.parentAgentId) continue;
    const bucket = deriveThreadStateBucket(child);
    if (bucket !== "running" && bucket !== "needs_input") continue;
    const seen = new Set<string>([child.id]);
    let current = child;
    while (current.parentAgentId) {
      const parent = agents.get(current.parentAgentId);
      if (!parent || parent.archivedAt || seen.has(parent.id)) break;
      if (isWorkspaceRootAgent(current, parent)) break;
      seen.add(parent.id);
      current = parent;
    }
    const currentParent = current.parentAgentId ? agents.get(current.parentAgentId) : undefined;
    if (current !== child && isWorkspaceRootAgent(current, currentParent)) working.add(current.id);
  }
  return working;
}

function referenceThreadRow(thread: Agent, working: ReadonlySet<string>): WorkspaceThreadRow {
  const own = deriveThreadStateBucket(thread);
  const bucket =
    working.has(thread.id) && (own === "attention" || own === "done") ? "running" : own;
  const reviewSteps = (thread.tasks ?? []).filter(
    (task) => task.status === "review" && !task.completed,
  ).length;
  return {
    agentId: thread.id,
    title: thread.title ?? null,
    state: showsReviewWait(bucket, reviewSteps) ? "waiting" : bucket,
    openQuestions: openQuestionCount(thread.questions),
    questionsSince: oldestOwnerWait(thread.questions),
    enteredAt: thread.attentionTimestamp ?? thread.updatedAt,
    migratedFromDev: isMigratedFromDevAgent(thread),
  };
}

function referenceWorkspaceThreadRows(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
  pendingArchive: ReadonlySet<string>,
): WorkspaceThreadRow[] {
  const working = referenceThreadsWithWorkingSubagents(agents, workspaceId);
  const rows: WorkspaceThreadRow[] = [];
  for (const thread of agents.values()) {
    if (thread.workspaceId !== workspaceId || thread.archivedAt || pendingArchive.has(thread.id)) {
      continue;
    }
    const parent = thread.parentAgentId ? agents.get(thread.parentAgentId) : undefined;
    if (isWorkspaceRootAgent(thread, parent)) rows.push(referenceThreadRow(thread, working));
  }
  return rows.sort(
    (left, right) =>
      STATUS_KEY_ORDER.indexOf(left.state) - STATUS_KEY_ORDER.indexOf(right.state) ||
      right.enteredAt.getTime() - left.enteredAt.getTime() ||
      left.agentId.localeCompare(right.agentId),
  );
}

describe("workspace thread rows shared across a sidebar", () => {
  class WalkCountingAgents extends Map<string, Agent> {
    walks = 0;
    override values() {
      this.walks += 1;
      return super.values();
    }
  }

  const WORKSPACES = Array.from({ length: 20 }, (_, index) => `W${index}`);
  const NO_PENDING: ReadonlySet<string> = new Set();

  function seed(): Map<string, Agent> {
    const agents = new Map<string, Agent>();
    for (let index = 0; index < 200; index += 1) {
      agents.set(
        String(index),
        agent({
          id: String(index),
          title: `Title ${index}`,
          workspaceId: `W${index % 20}`,
          updatedAt: new Date(100_000 - index).toISOString(),
        }),
      );
    }
    return agents;
  }

  function patch(agents: Map<string, Agent>, id: string, fields: Partial<Agent>): void {
    const current = agents.get(id);
    if (!current) throw new Error(`agent ${id} is missing`);
    agents.set(id, { ...current, ...fields });
  }

  type Edit = (agents: Map<string, Agent>) => void;
  interface Step {
    name: string;
    edit?: Edit;
    pending?: ReadonlySet<string>;
    /** How many of the 40 subscribers, a count and a list per workspace, see a new value. */
    changed: number;
  }

  const open: Agent["turn"] = {
    phase: "open",
    turnId: "turn-1",
    startedAt: null,
    cancellationRequestId: null,
  };
  const ONE_PERMISSION = agent({
    id: "permission-source",
    updatedAt: "2026-01-01T00:00:00.000Z",
    pendingPermissionCount: 1,
  }).pendingPermissions;
  const STEPS: Step[] = [
    { name: "title", edit: (m) => patch(m, "0", { title: "New title" }), changed: 1 },
    { name: "same directory", changed: 0 },
    { name: "unrelated field", edit: (m) => patch(m, "3", { model: "other model" }), changed: 0 },
    {
      name: "open question",
      edit: (m) =>
        patch(m, "4", {
          questions: [
            {
              id: "00000000-0000-4000-8000-000000000001",
              question: "Which?",
              why: "It decides.",
              recommendedDefault: "A",
              askedAt: "2026-01-01T00:02:00.000Z",
              askedBy: "4",
              status: "open",
            },
          ],
        }),
      changed: 1,
    },
    {
      name: "review step",
      edit: (m) =>
        patch(m, "5", {
          tasks: [{ id: "t1", text: "Ship", status: "review", completed: false }] as Agent["tasks"],
        }),
      changed: 1,
    },
    {
      name: "permission",
      edit: (m) => patch(m, "6", { pendingPermissions: ONE_PERMISSION }),
      changed: 1,
    },
    { name: "running agent", edit: (m) => patch(m, "7", { turn: open }), changed: 1 },
    {
      name: "move to another workspace",
      edit: (m) => patch(m, "9", { workspaceId: "W1" }),
      changed: 4,
    },
    {
      name: "same-workspace child",
      edit: (m) => patch(m, "22", { parentAgentId: "2" }),
      changed: 2,
    },
    {
      name: "cross-workspace child",
      edit: (m) => patch(m, "2", { workspaceId: "W3" }),
      changed: 3,
    },
    { name: "missing parent", edit: (m) => void m.delete("2"), changed: 2 },
    { name: "pending archive", pending: new Set(["30"]), changed: 2 },
    { name: "archive canceled", pending: new Set(), changed: 2 },
    {
      name: "archived",
      edit: (m) => patch(m, "10", { archivedAt: new Date(160_000) }),
      changed: 2,
    },
    {
      name: "new agent",
      edit: (m) => {
        const source = m.get("21");
        if (!source) throw new Error("agent 21 is missing");
        m.set("210", { ...source, id: "210", title: "New" });
      },
      changed: 2,
    },
    { name: "remove", edit: (m) => void m.delete("210"), changed: 2 },
    {
      name: "empty workspace",
      edit: (m) => {
        for (const [id, entry] of m) if (entry.workspaceId === "W19") m.delete(id);
      },
      changed: 2,
    },
    { name: "empty directory", edit: (m) => m.clear(), changed: 38 },
  ];

  // A sidebar of 20 workspaces has a thread count and a thread list per row. Building rows per
  // subscriber walked all 200 agents 40 times for one title edit and handed all 40 a new value.
  it("walks the host once per change and wakes only the subscribers whose output changed", () => {
    let agents = new WalkCountingAgents(seed());
    let pending = NO_PENDING;
    const lists = new Map<string, readonly WorkspaceThreadRow[]>();
    const counts = new Map<string, number>();
    for (const workspaceId of WORKSPACES) {
      const rows = buildWorkspaceThreadRows(agents, workspaceId, pending);
      lists.set(workspaceId, rows);
      counts.set(workspaceId, rows.length);
    }
    expect(agents.walks).toBe(1);
    expect([...counts.values()]).toEqual(WORKSPACES.map(() => 10));

    for (const step of STEPS) {
      if (step.edit) {
        const next = new WalkCountingAgents(agents);
        step.edit(next);
        agents = next;
      }
      pending = step.pending ?? pending;
      agents.walks = 0;
      let changed = 0;
      for (const workspaceId of WORKSPACES) {
        const rows = buildWorkspaceThreadRows(agents, workspaceId, pending);
        // The list subscriber keeps its previous value while it shows the same thing.
        if (!sameWorkspaceThreadRows(lists.get(workspaceId) ?? [], rows)) {
          lists.set(workspaceId, rows);
          changed += 1;
        }
        if (counts.get(workspaceId) !== rows.length) {
          counts.set(workspaceId, rows.length);
          changed += 1;
        }
      }
      expect(changed, step.name).toBe(step.changed);
      // One walk builds every workspace's rows when the map is replaced; a step that only changes
      // the pending archives, or nothing, reuses the rows already built.
      expect(agents.walks, step.name).toBe(step.edit ? 1 : 0);
      // Each workspace shows exactly what the per-workspace builder shows: same threads, same
      // states, titles, question counts and times, in the same order.
      for (const workspaceId of WORKSPACES) {
        expect(lists.get(workspaceId), `${step.name} ${workspaceId}`).toEqual(
          referenceWorkspaceThreadRows(agents, workspaceId, pending),
        );
      }
    }
  });
});

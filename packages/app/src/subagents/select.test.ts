import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  countActiveManagedSubagents,
  countActiveProviderSubagentsForParent,
  countActiveSubagentsForParent,
  isActiveSubagent,
  createSubagentsForParentSelector,
  selectManagedSubagentLookup,
  selectProviderSubagentsForParent,
  selectSubagentsForParent,
} from "./select";
import { createWorkspaceAgentVisibilitySelector } from "@/workspace-tabs/agent-visibility";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { createArchiveFinishedSubagents } from "./archive-finished";
import { isClearableSubagent, subagentRowBucket, subagentRowGroup } from "./row-group";
import { useProviderSubagentStore } from "./provider-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { collectThreadQuestions } from "@/open-questions/global-model";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";

const SERVER_ID = "server-1";
const AGENT_TIMESTAMP = new Date("2026-03-08T10:00:00.000Z");
const EMPTY_PENDING_ARCHIVE_IDS = new Set<string>();

const AGENT_DEFAULTS: Agent = {
  serverId: SERVER_ID,
  id: "agent",
  provider: "codex",
  status: "idle",
  turn: { phase: "idle", cancellationRequestId: null },
  createdAt: AGENT_TIMESTAMP,
  updatedAt: AGENT_TIMESTAMP,
  lastUserMessageAt: null,
  lastActivityAt: AGENT_TIMESTAMP,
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
  runtimeInfo: undefined,
  lastUsage: undefined,
  lastError: null,
  title: "Agent",
  cwd: "/tmp/project",
  model: null,
  features: undefined,
  thinkingOptionId: undefined,
  requiresAttention: false,
  attentionReason: null,
  attentionTimestamp: null,
  archivedAt: null,
  parentAgentId: null,
  labels: {},
  projectPlacement: null,
};

function makeAgent(input: Partial<Agent> & Pick<Agent, "id">): Agent {
  return {
    ...AGENT_DEFAULTS,
    ...input,
    labels: {
      ...(input.parentAgentId ? { "paseo.parent-agent-id": input.parentAgentId } : {}),
      ...input.labels,
    },
  };
}

/** A host that advertises the shared finish rule, unless told otherwise. */
function setHost(features: Record<string, boolean> = { finishedWorkerArchive: true }): void {
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: null,
    version: null,
    features,
  });
}

function setAgents(agents: Agent[], features?: Record<string, boolean>): void {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  setHost(features);
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, new Map(agents.map((agent) => [agent.id, agent])));
}

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
  useProviderSubagentStore.setState({
    descriptors: new Map(),
    timelines: new Map(),
    hiddenFromTrack: new Set(),
  });
});

describe("selectSubagentsForParent", () => {
  it("shows the child's profile code and runtime model rather than the supervisor's", () => {
    setAgents([
      makeAgent({ id: "parent", model: "gpt-6-astra" }),
      makeAgent({
        id: "child",
        parentAgentId: "parent",
        profile: { id: "worker", name: "Codex 1 Sol Medium" },
        model: "gpt-6-astra",
        runtimeInfo: {
          provider: "codex",
          sessionId: "child-session",
          model: "gpt-6.1-sol",
          thinkingOptionId: "medium",
        },
      }),
    ]);
    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
      [{ id: "worker", name: "Codex 1 Sol Medium", nickname: "C1-SM", provider: "codex" }],
    );
    expect(rows[0]?.subtitle).toBe("C1-SM · gpt-6.1-sol · medium");
  });

  it("keeps equal child IDs on different hosts qualified to the complete parent address", () => {
    const parentId = "shared-parent";
    const childId = "shared-child";
    const local = makeAgent({
      id: childId,
      parentAgentId: parentId,
      labels: { "paseo.parent-agent-id": parentId, "paseo.parent-server-id": SERVER_ID },
    });
    const remote = makeAgent({
      id: childId,
      serverId: "server-2",
      parentAgentId: null,
      labels: { "paseo.parent-agent-id": parentId, "paseo.parent-server-id": SERVER_ID },
    });
    setAgents([local]);
    useSessionStore.getState().initializeSession("server-2", null as unknown as DaemonClient);
    useSessionStore.getState().setAgents("server-2", new Map([[childId, remote]]));
    try {
      const rows = selectSubagentsForParent(
        useSessionStore.getState(),
        { serverId: SERVER_ID, parentAgentId: parentId },
        EMPTY_PENDING_ARCHIVE_IDS,
      );
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ address: { serverId: SERVER_ID, agentId: childId } }),
          expect.objectContaining({ address: { serverId: "server-2", agentId: childId } }),
        ]),
      );
    } finally {
      useSessionStore.getState().clearSession("server-2");
    }
  });

  it("hides cached provider children when the host does not support them", () => {
    useProviderSubagentStore.getState().applyUpdate(SERVER_ID, {
      kind: "upsert",
      subagent: {
        id: "provider-child",
        parentAgentId: "parent-a",
        provider: "codex",
        title: "Provider child",
        description: null,
        subtitle: "Codex worker · 4.2k tokens",
        status: "completed",
        createdAt: "2026-03-08T10:01:00.000Z",
        updatedAt: "2026-03-08T10:02:00.000Z",
        toolCallId: "call-1",
      },
    });
    const params = { serverId: SERVER_ID, parentAgentId: "parent-a" };

    expect(
      selectProviderSubagentsForParent(useProviderSubagentStore.getState(), params, false),
    ).toEqual([]);
    expect(
      selectProviderSubagentsForParent(useProviderSubagentStore.getState(), params, true).map(
        (row) => row.id,
      ),
    ).toEqual(["provider-child"]);
    expect(
      selectProviderSubagentsForParent(useProviderSubagentStore.getState(), params, true)[0]
        ?.subtitle,
    ).toBe("Codex worker · 4.2k tokens");
  });

  it("hides locally dismissed provider children while retaining their descriptor", () => {
    const store = useProviderSubagentStore.getState();
    store.applyUpdate(SERVER_ID, {
      kind: "upsert",
      subagent: {
        id: "provider-child",
        parentAgentId: "parent-a",
        provider: "codex",
        title: "Provider child",
        description: null,
        status: "completed",
        createdAt: "2026-03-08T10:01:00.000Z",
        updatedAt: "2026-03-08T10:02:00.000Z",
        toolCallId: "call-1",
      },
    });
    expect(
      selectProviderSubagentsForParent(
        useProviderSubagentStore.getState(),
        { serverId: SERVER_ID, parentAgentId: "parent-a" },
        true,
      )[0]?.subtitle,
    ).toBe("Model not reported");
    store.hideFromTrack(SERVER_ID, "parent-a", ["provider-child"]);

    expect(
      selectProviderSubagentsForParent(
        useProviderSubagentStore.getState(),
        { serverId: SERVER_ID, parentAgentId: "parent-a" },
        true,
      ),
    ).toEqual([]);
    expect(useProviderSubagentStore.getState().descriptors.size).toBe(1);
  });

  it("places nested provider children only beneath their direct provider parent", () => {
    const store = useProviderSubagentStore.getState();
    const base = {
      parentAgentId: "parent-a",
      provider: "claude" as const,
      title: "general-purpose",
      subtitle: null,
      status: "running" as const,
      createdAt: "2026-09-04T10:00:00.000Z",
      updatedAt: "2026-09-04T10:00:00.000Z",
      toolCallId: null,
    };
    store.applyUpdate(SERVER_ID, {
      kind: "upsert",
      subagent: { ...base, id: "direct", description: "Direct", parentSubagentId: null },
    });
    store.applyUpdate(SERVER_ID, {
      kind: "upsert",
      subagent: {
        ...base,
        id: "nested",
        description: "Nested",
        parentSubagentId: "direct",
      },
    });

    expect(
      selectProviderSubagentsForParent(
        useProviderSubagentStore.getState(),
        { serverId: SERVER_ID, parentAgentId: "parent-a" },
        true,
        true,
      ).map((row) => row.id),
    ).toEqual(["direct"]);
    expect(
      selectProviderSubagentsForParent(
        useProviderSubagentStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-a",
          providerParentSubagentId: "direct",
        },
        true,
        true,
      ).map((row) => row.id),
    ).toEqual(["nested"]);
  });

  it("returns only non-archived children for the requested parent", () => {
    setAgents([
      makeAgent({ id: "parent-a" }),
      makeAgent({ id: "child-a", parentAgentId: "parent-a" }),
      makeAgent({
        id: "archived-child",
        parentAgentId: "parent-a",
        archivedAt: new Date("2026-03-08T12:00:00.000Z"),
      }),
    ]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent-a",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );

    expect(rows.map((row) => row.id)).toEqual(["child-a"]);
  });

  it("lists the workspace's other threads for the Threads card, to open but not to manage", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    setHost();
    const finished = {
      status: "idle",
      turn: { phase: "idle", cancellationRequestId: null },
    } as const;
    useSessionStore
      .getState()
      .setAgents(
        SERVER_ID,
        new Map(
          [
            makeAgent({ id: "me", workspaceId: "wks_a" }),
            makeAgent({ id: "worker", parentAgentId: "me", workspaceId: "wks_a", ...finished }),
            makeAgent({ id: "sibling", workspaceId: "wks_a", ...finished }),
            makeAgent({ id: "elsewhere", workspaceId: "wks_b" }),
            makeAgent({ id: "gone", workspaceId: "wks_a", archivedAt: AGENT_TIMESTAMP }),
          ].map((agent) => [agent.id, agent]),
        ),
      );
    const state = useSessionStore.getState();
    const params = { serverId: SERVER_ID, parentAgentId: "me" };

    // Without the option the selection is the thread's own workers, as before.
    expect(
      selectSubagentsForParent(state, params, EMPTY_PENDING_ARCHIVE_IDS).map((row) => row.id),
    ).toEqual(["worker"]);

    const rows = selectSubagentsForParent(
      state,
      { ...params, includeWorkspaceThreads: true },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    // Every thread of the workspace, the open one included and marked.
    expect(rows.map((row) => row.id).toSorted()).toEqual(["me", "sibling", "worker"]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("me")).toMatchObject({ current: true, ownWorker: false });
    // Clear finished takes this thread's own finished worker, never another thread or itself.
    expect(isClearableSubagent(byId.get("worker")!)).toBe(true);
    expect(isClearableSubagent(byId.get("sibling")!)).toBe(false);
    expect(isClearableSubagent(byId.get("me")!)).toBe(false);

    // The same threads from the sibling's side; only the marked row differs.
    const fromSibling = selectSubagentsForParent(
      state,
      { serverId: SERVER_ID, parentAgentId: "sibling", includeWorkspaceThreads: true },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    expect(fromSibling.map((row) => row.id).toSorted()).toEqual(["me", "sibling", "worker"]);
    expect(
      fromSibling.filter((row) => row.kind === "paseo" && row.current).map((row) => row.id),
    ).toEqual(["sibling"]);

    // A workspace with a single thread has nothing to list: the card stays hidden.
    expect(
      selectSubagentsForParent(
        state,
        { serverId: SERVER_ID, parentAgentId: "elsewhere", includeWorkspaceThreads: true },
        EMPTY_PENDING_ARCHIVE_IDS,
      ),
    ).toEqual([]);
  });

  it("excludes siblings, unrelated agents, and grandchildren", () => {
    setAgents([
      makeAgent({ id: "parent-a" }),
      makeAgent({ id: "parent-b" }),
      makeAgent({ id: "child-a", parentAgentId: "parent-a" }),
      makeAgent({ id: "sibling-b", parentAgentId: "parent-b" }),
      makeAgent({ id: "grandchild-a", parentAgentId: "child-a" }),
      makeAgent({ id: "unrelated" }),
    ]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent-a",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );

    expect(rows.map((row) => row.id)).toEqual(["child-a"]);
  });

  it("shows only direct children for each parent", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child", parentAgentId: "parent" }),
      makeAgent({ id: "grandchild", parentAgentId: "child" }),
    ]);

    const parentRows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    const childRows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "child",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );

    expect(parentRows.map((row) => row.id)).toEqual(["child"]);
    expect(childRows.map((row) => row.id)).toEqual(["grandchild"]);
  });

  it("sorts by createdAt ascending", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({
        id: "third",
        parentAgentId: "parent",
        createdAt: new Date("2026-03-08T10:03:00.000Z"),
      }),
      makeAgent({
        id: "first",
        parentAgentId: "parent",
        createdAt: new Date("2026-03-08T10:01:00.000Z"),
      }),
      makeAgent({
        id: "second",
        parentAgentId: "parent",
        createdAt: new Date("2026-03-08T10:02:00.000Z"),
      }),
    ]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );

    expect(rows.map((row) => row.id)).toEqual(["first", "second", "third"]);
  });

  it("maps only row-rendered fields and does not expose onOpen", () => {
    const createdAt = new Date("2026-03-08T10:01:00.000Z");
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({
        id: "child",
        parentAgentId: "parent",
        provider: "claude",
        title: "Review child",
        status: "running",
        requiresAttention: true,
        createdAt,
        model: "claude-sonnet-5",
        cwd: "/private/project",
      }),
    ]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent",
      },
      EMPTY_PENDING_ARCHIVE_IDS,
    );

    expect(rows).toEqual([
      {
        kind: "paseo",
        address: { serverId: SERVER_ID, agentId: "child" },
        id: "child",
        provider: "claude",
        title: "Review child",
        description: null,
        subtitle: "No profile · claude-sonnet-5",
        usage: null,
        status: "running",
        turn: { phase: "idle", cancellationRequestId: null },
        requiresAttention: true,
        pendingPermissionCount: 0,
        openQuestionCount: 0,
        recordedWait: false,
        waitReason: null,
        lastError: null,
        unfinishedBelow: false,
        hasRunningBelow: false,
        createdAt,
        lastActivityAt: AGENT_TIMESTAMP,
        lastUserMessageAt: null,
      },
    ]);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      "address",
      "createdAt",
      "description",
      "hasRunningBelow",
      "id",
      "kind",
      "lastActivityAt",
      "lastError",
      "lastUserMessageAt",
      "openQuestionCount",
      "pendingPermissionCount",
      "provider",
      "recordedWait",
      "requiresAttention",
      "status",
      "subtitle",
      "title",
      "turn",
      "unfinishedBelow",
      "usage",
      "waitReason",
    ]);
    expect(rows[0]).not.toHaveProperty("onOpen");
    expect(rows[0]).not.toHaveProperty("model");
    expect(rows[0]).not.toHaveProperty("cwd");
  });

  it("moves a child when parentAgentId changes", () => {
    const child = makeAgent({ id: "child", parentAgentId: "parent-a" });
    setAgents([makeAgent({ id: "parent-a" }), makeAgent({ id: "parent-b" }), child]);

    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-a",
        },
        EMPTY_PENDING_ARCHIVE_IDS,
      ).map((row) => row.id),
    ).toEqual(["child"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-b",
        },
        EMPTY_PENDING_ARCHIVE_IDS,
      ).map((row) => row.id),
    ).toEqual([]);

    setAgents([
      makeAgent({ id: "parent-a" }),
      makeAgent({ id: "parent-b" }),
      { ...child, parentAgentId: "parent-b", labels: { "paseo.parent-agent-id": "parent-b" } },
    ]);

    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-a",
        },
        EMPTY_PENDING_ARCHIVE_IDS,
      ).map((row) => row.id),
    ).toEqual([]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-b",
        },
        EMPTY_PENDING_ARCHIVE_IDS,
      ).map((row) => row.id),
    ).toEqual(["child"]);
  });

  it("excludes children whose archive is pending", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child-a", parentAgentId: "parent" }),
      makeAgent({ id: "child-b", parentAgentId: "parent" }),
    ]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent",
      },
      new Set([`${SERVER_ID}:child-b`]),
    );

    expect(rows.map((row) => row.id)).toEqual(["child-a"]);
  });

  it("returns the shared empty array when pending archive hides the last child", () => {
    setAgents([makeAgent({ id: "parent" }), makeAgent({ id: "child", parentAgentId: "parent" })]);

    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      {
        serverId: SERVER_ID,
        parentAgentId: "parent",
      },
      new Set([`${SERVER_ID}:child`]),
    );

    expect(rows).toEqual([]);
    expect(rows).toBe(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "missing-parent",
        },
        EMPTY_PENDING_ARCHIVE_IDS,
      ),
    );
  });
});

it("counts managed activity from open turns rather than retained or stale running status", () => {
  setAgents([
    makeAgent({ id: "idle", parentAgentId: "parent" }),
    makeAgent({ id: "failed", parentAgentId: "parent", status: "error" }),
    makeAgent({ id: "stale", parentAgentId: "parent", status: "running" }),
    makeAgent({
      id: "working",
      parentAgentId: "parent",
      status: "running",
      turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
    }),
    makeAgent({
      id: "waiting",
      parentAgentId: "parent",
      status: "idle",
      requiresAttention: true,
      turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
    }),
  ]);
  const rows = selectSubagentsForParent(
    useSessionStore.getState(),
    { serverId: SERVER_ID, parentAgentId: "parent" },
    EMPTY_PENDING_ARCHIVE_IDS,
  );
  expect(rows.filter(isActiveSubagent).map((row) => row.id)).toEqual(["working", "waiting"]);
});

it("counts only running provider sub-agents", () => {
  for (const status of ["running", "completed", "failed", "canceled"] as const) {
    expect(
      isActiveSubagent({
        kind: "provider",
        id: status,
        parentAgentId: "parent",
        provider: "codex",
        title: null,
        description: null,
        subtitle: null,
        status,
        requiresAttention: false,
        createdAt: AGENT_TIMESTAMP,
      }),
    ).toBe(status === "running");
  }
});

describe("workers below a row", () => {
  it("keep it unfinished until they are, unless the archive would detach them", () => {
    const open = {
      phase: "open" as const,
      turnId: null,
      startedAt: null,
      cancellationRequestId: null,
    };
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "builder", parentAgentId: "parent", status: "closed" }),
      makeAgent({ id: "fixer", parentAgentId: "builder" }),
      makeAgent({ id: "reviewer", parentAgentId: "fixer", status: "running", turn: open }),
      makeAgent({ id: "lead", parentAgentId: "parent", status: "closed" }),
      // Open in its own tab: the archive detaches it, so it does not keep its parent.
      makeAgent({
        id: "tabbed",
        parentAgentId: "lead",
        status: "running",
        turn: open,
        labels: { [getOpenAgentTabLabel("tab-1")]: "true" },
      }),
    ]);
    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("builder")).toMatchObject({ unfinishedBelow: true });
    expect(subagentRowGroup(byId.get("builder")!)).toBe("working");
    expect(byId.get("lead")).toMatchObject({ unfinishedBelow: false });
    expect(subagentRowGroup(byId.get("lead")!)).toBe("finished");
  });
});

const OPEN_QUESTION = {
  id: "00000000-0000-4000-8000-000000000001",
  question: "Ship it?",
  why: "The change is ready.",
  recommendedDefault: "Yes",
  askedAt: "2026-03-08T10:00:00.000Z",
  askedBy: "worker",
  status: "open" as const,
};
const PERMISSION = {
  id: "permission-1",
  provider: "codex",
  name: "shell",
  kind: "tool",
} as Agent["pendingPermissions"][number];

const USAGE_LIMIT_HOLD = { stoppedAt: "2026-09-04T10:00:00.000Z", attempts: 0 };

it.each([
  {
    label: "active hold",
    usageLimitHold: USAGE_LIMIT_HOLD,
    bucket: "quota_held",
    group: "working",
  },
  {
    label: "opted-out hold",
    usageLimitHold: { ...USAGE_LIMIT_HOLD, optOut: true },
    bucket: "failed",
    group: "needsYou",
  },
  { label: "unrelated failure", usageLimitHold: undefined, bucket: "failed", group: "needsYou" },
])(
  "groups a failed worker with $label by its current hold",
  ({ usageLimitHold, bucket, group }) => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({
        id: "worker",
        parentAgentId: "parent",
        status: "error",
        lastError: "Worker stopped",
        usageLimitHold,
      }),
    ]);
    const [row] = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    if (!row) throw new Error("expected the stopped worker");
    expect(subagentRowBucket(row)).toBe(bucket);
    expect(subagentRowGroup(row)).toBe(group);
    expect(isClearableSubagent(row)).toBe(false);
  },
);

// One row per clause of the shared rule (protocol `workerHold`), which the daemon's guard uses too.
describe("Clear finished's rule", () => {
  it.each<{
    clause: string;
    worker: Partial<Agent>;
    below?: Partial<Agent>;
    newerHost: boolean;
    clearable: boolean;
  }>([
    { clause: "stopped, nothing waits: cleared", worker: {}, newerHost: true, clearable: true },
    {
      clause: "stopped without error: a failed turn survives the release",
      worker: { status: "closed", lastError: "Broke" },
      newerHost: true,
      clearable: false,
    },
    {
      clause: "no pending permission or async question",
      worker: { pendingPermissions: [PERMISSION] },
      newerHost: true,
      clearable: false,
    },
    {
      clause: "no open question in the question box",
      worker: { questions: [OPEN_QUESTION] },
      newerHost: true,
      clearable: false,
    },
    {
      clause: "nothing on record that will wake it",
      worker: { tasks: [{ text: "Wait for CI", completed: false, status: "blocked" }] },
      newerHost: true,
      clearable: false,
    },
    {
      clause: "hold opted out: cleared",
      worker: {
        usageLimitHold: { ...USAGE_LIMIT_HOLD, optOut: true },
        quotaPausedAt: USAGE_LIMIT_HOLD.stoppedAt,
      },
      newerHost: true,
      clearable: true,
    },
    {
      clause: "hold gave up: cleared",
      worker: {
        usageLimitHold: { ...USAGE_LIMIT_HOLD, gaveUp: true },
        quotaPausedAt: USAGE_LIMIT_HOLD.stoppedAt,
      },
      newerHost: true,
      clearable: true,
    },
    {
      clause: "every worker below finished",
      worker: {},
      below: { status: "closed", questions: [OPEN_QUESTION] },
      newerHost: true,
      clearable: false,
    },
    {
      // On a host without the shared rule the card groups by main's rule: one number, released
      // workers included.
      clause: "older daemon: main's rule, released worker included",
      worker: { status: "closed" },
      newerHost: false,
      clearable: true,
    },
    {
      clause: "older daemon: a failed worker stays out",
      worker: { status: "error" },
      newerHost: false,
      clearable: false,
    },
    {
      clause: "newer daemon: a released worker is cleared",
      worker: { status: "closed" },
      newerHost: true,
      clearable: true,
    },
  ])("$clause", ({ worker, below, newerHost, clearable }) => {
    setAgents(
      [
        makeAgent({ id: "parent" }),
        makeAgent({ id: "worker", parentAgentId: "parent", ...worker }),
        ...(below ? [makeAgent({ id: "below", parentAgentId: "worker", ...below })] : []),
      ],
      newerHost ? undefined : { guardedWorkerArchive: true },
    );
    const [row] = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    // The button and the badge and fold count the same rows.
    expect(isClearableSubagent(row!)).toBe(clearable);
    expect(subagentRowGroup(row!) === "finished").toBe(clearable);
  });

  it("follows a change to the host's rule alone, with the same workers", () => {
    setAgents(
      [
        makeAgent({ id: "parent" }),
        makeAgent({ id: "worker", parentAgentId: "parent", lastError: "Broke", status: "closed" }),
      ],
      { guardedWorkerArchive: true },
    );
    const select = createSubagentsForParentSelector(
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    const clear = createArchiveFinishedSubagents(select(useSessionStore.getState()), {
      getManagedSubagent: () => "missing",
      archiveManagedSubagent: async () => ({ archived: true }),
      dismissProviderSubagents: () => {},
    });
    // Main's rule: a turn that ended counts, a failed one included.
    expect(clear.getState().eligibleCount).toBe(1);
    // The daemon is updated and reconnects: only its server info changes.
    setHost();
    clear.setRows(select(useSessionStore.getState()));
    expect(clear.getState().eligibleCount).toBe(0);
  });
});

describe("selectManagedSubagentLookup", () => {
  it("does not take an archive time as confirmed while that archive is still pending", () => {
    const archivedAt = new Date("2026-03-08T11:00:00.000Z");
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "worker", parentAgentId: "parent", archivedAt }),
    ]);
    const lookup = (pending: Record<string, true>) =>
      selectManagedSubagentLookup(
        useSessionStore.getState(),
        { serverId: SERVER_ID, agentId: "worker" },
        { serverId: SERVER_ID, agentId: "parent" },
        pending,
      );
    expect(lookup({ [`${SERVER_ID}:worker`]: true })).toBe("missing");
    expect(lookup({})).toBe("archived");
  });
});

describe("countActiveManagedSubagents", () => {
  it("stops counting a working child as soon as its archive is pending", () => {
    const open = {
      phase: "open" as const,
      turnId: null,
      startedAt: null,
      cancellationRequestId: null,
    };
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child", parentAgentId: "parent", status: "running", turn: open }),
    ]);
    const state = useSessionStore.getState();
    expect(countActiveManagedSubagents(state, SERVER_ID, ["parent"], {})).toBe(1);
    // The pending-archive state is keyed by host and thread, as the archive hook writes it.
    expect(
      countActiveManagedSubagents(state, SERVER_ID, ["parent"], { [`${SERVER_ID}:child`]: true }),
    ).toBe(0);
  });
});

describe("createSubagentsForParentSelector", () => {
  class IterationCountingMap<K, V> extends Map<K, V> {
    iterations = 0;
    override values() {
      this.iterations += 1;
      return super.values();
    }
    override entries() {
      this.iterations += 1;
      return super.entries();
    }
    override [Symbol.iterator]() {
      this.iterations += 1;
      return super[Symbol.iterator]();
    }
  }

  const params = { serverId: SERVER_ID, parentAgentId: "parent" };

  function streamTick(text: string): void {
    useSessionStore.getState().setAgentStreamState(SERVER_ID, "parent", {
      head: [
        {
          kind: "assistant_message",
          id: "message-1",
          text,
          timestamp: new Date("2026-03-08T10:05:00.000Z"),
        },
      ],
    });
  }

  it("returns the cached rows without walking agents when a stream tick leaves them unchanged", () => {
    const agents = new IterationCountingMap<string, Agent>(
      [
        makeAgent({ id: "parent" }),
        makeAgent({ id: "child", parentAgentId: "parent" }),
        makeAgent({ id: "unrelated" }),
      ].map((agent) => [agent.id, agent]),
    );
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    useSessionStore.getState().setAgents(SERVER_ID, agents);
    const select = createSubagentsForParentSelector(params, EMPTY_PENDING_ARCHIVE_IDS);
    const before = select(useSessionStore.getState());
    const iterationsAfterFirstSelect = agents.iterations;

    for (let tick = 0; tick < 100; tick += 1) {
      streamTick(`token ${tick}`);
      expect(select(useSessionStore.getState())).toBe(before);
    }

    expect(useSessionStore.getState().sessions[SERVER_ID]?.agents).toBe(agents);
    expect(agents.iterations).toBe(iterationsAfterFirstSelect);
    expect(before.map((row) => row.id)).toEqual(["child"]);
  });

  it("recomputes when the agents map changes", () => {
    setAgents([makeAgent({ id: "parent" }), makeAgent({ id: "child-a", parentAgentId: "parent" })]);
    const select = createSubagentsForParentSelector(params, EMPTY_PENDING_ARCHIVE_IDS);
    const before = select(useSessionStore.getState());

    useSessionStore.getState().setAgents(SERVER_ID, (current) => {
      const child = makeAgent({
        id: "child-b",
        parentAgentId: "parent",
        createdAt: new Date("2026-03-08T10:01:00.000Z"),
      });
      return new Map(current).set(child.id, child);
    });
    const after = select(useSessionStore.getState());

    expect(after).not.toBe(before);
    expect(after.map((row) => row.id)).toEqual(["child-a", "child-b"]);
  });

  it("keeps the previous rows when a changed agents map yields the same rows", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child", parentAgentId: "parent" }),
      makeAgent({ id: "unrelated" }),
    ]);
    const select = createSubagentsForParentSelector(params, EMPTY_PENDING_ARCHIVE_IDS);
    const before = select(useSessionStore.getState());

    useSessionStore.getState().setAgents(SERVER_ID, (current) => {
      return new Map(current).set("unrelated", makeAgent({ id: "unrelated", status: "running" }));
    });

    expect(select(useSessionStore.getState())).toBe(before);
  });

  it("renews only the changed row, and off screen waits until it is shown again", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child-a", parentAgentId: "parent" }),
      makeAgent({ id: "child-b", parentAgentId: "parent" }),
    ]);
    const rename = (title: string) =>
      useSessionStore
        .getState()
        .setAgents(SERVER_ID, (current) =>
          new Map(current).set(
            "child-b",
            makeAgent({ id: "child-b", parentAgentId: "parent", title }),
          ),
        );
    const select = createSubagentsForParentSelector(params, EMPTY_PENDING_ARCHIVE_IDS);
    const before = select(useSessionStore.getState());

    rename("Renamed");
    const after = select(useSessionStore.getState());
    expect(after.map((row) => row.title)).toEqual(["Agent", "Renamed"]);
    expect(after[0]).toBe(before[0]);

    rename("Renamed while hidden");
    expect(select(useSessionStore.getState(), false)).toBe(after);
    const shown = select(useSessionStore.getState(), true);
    expect(shown.map((row) => row.title)).toEqual(["Agent", "Renamed while hidden"]);
  });

  it("applies the pending archive ids it was created with", () => {
    setAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child-a", parentAgentId: "parent" }),
      makeAgent({ id: "child-b", parentAgentId: "parent" }),
    ]);

    const rows = createSubagentsForParentSelector(
      params,
      new Set([`${SERVER_ID}:child-b`]),
    )(useSessionStore.getState());

    expect(rows.map((row) => row.id)).toEqual(["child-a"]);
  });
  it("answers repeated parent lookups from one walk of each unchanged agents map", () => {
    const open: Agent["turn"] = {
      phase: "open",
      turnId: null,
      startedAt: null,
      cancellationRequestId: null,
    };
    const at = (minute: number) => new Date(`2026-03-08T10:0${minute}:00.000Z`);
    const local = new IterationCountingMap<string, Agent>(
      [
        makeAgent({ id: "parent-a" }),
        makeAgent({ id: "parent-b" }),
        makeAgent({ id: "a-late", parentAgentId: "parent-a", createdAt: at(3), turn: open }),
        makeAgent({ id: "a-early", parentAgentId: "parent-a", createdAt: at(1) }),
        makeAgent({ id: "a-pending", parentAgentId: "parent-a", createdAt: at(2), turn: open }),
        makeAgent({ id: "a-archived", parentAgentId: "parent-a", archivedAt: at(4), turn: open }),
        makeAgent({ id: "b-child", parentAgentId: "parent-b", turn: open }),
        makeAgent({ id: "grandchild", parentAgentId: "a-early" }),
      ].map((agent) => [agent.id, agent]),
    );
    const remote = new IterationCountingMap<string, Agent>([
      [
        "a-remote",
        makeAgent({
          id: "a-remote",
          serverId: "server-2",
          createdAt: at(2),
          turn: open,
          labels: { "paseo.parent-agent-id": "parent-a", "paseo.parent-server-id": SERVER_ID },
        }),
      ],
      // Without a parent-server label the parent is resolved on the child's own server.
      ["a-other", makeAgent({ id: "a-other", serverId: "server-2", parentAgentId: "parent-a" })],
    ]);
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    useSessionStore.getState().setAgents(SERVER_ID, local);
    useSessionStore.getState().initializeSession("server-2", null as unknown as DaemonClient);
    useSessionStore.getState().setAgents("server-2", remote);
    const pending = new Set([`${SERVER_ID}:a-pending`]);
    const childrenOf = (serverId: string, parentAgentId: string) =>
      selectSubagentsForParent(useSessionStore.getState(), { serverId, parentAgentId }, pending);
    try {
      expect(childrenOf(SERVER_ID, "parent-a")).toEqual([
        expect.objectContaining({ address: { serverId: SERVER_ID, agentId: "a-early" } }),
        expect.objectContaining({ address: { serverId: "server-2", agentId: "a-remote" } }),
        expect.objectContaining({ address: { serverId: SERVER_ID, agentId: "a-late" } }),
      ]);
      const walks = local.iterations + remote.iterations;

      for (let tick = 0; tick < 20; tick += 1) {
        streamTick(`token ${tick}`);
        expect(childrenOf(SERVER_ID, "parent-a")).toHaveLength(3);
        expect(childrenOf(SERVER_ID, "parent-b").map((row) => row.id)).toEqual(["b-child"]);
        expect(childrenOf(SERVER_ID, "a-early").map((row) => row.id)).toEqual(["grandchild"]);
        expect(childrenOf("server-2", "parent-a").map((row) => row.id)).toEqual(["a-other"]);
        expect(
          countActiveSubagentsForParent(
            useSessionStore.getState(),
            { serverId: SERVER_ID, parentAgentId: "parent-a" },
            pending,
          ),
        ).toBe(childrenOf(SERVER_ID, "parent-a").filter(isActiveSubagent).length);
      }

      expect(local.iterations + remote.iterations).toBe(walks);
    } finally {
      useSessionStore.getState().clearSession("server-2");
    }
  });

  it("does no agent map walks for 100 stream commits with unchanged source maps", () => {
    const agents = new IterationCountingMap<string, Agent>(
      Array.from({ length: 200 }, (_, i) => {
        const agent = makeAgent({
          id: `agent-${i}`,
          workspaceId: "workspace",
          parentAgentId: i < 3 ? null : `agent-${i % 3}`,
        });
        return [agent.id, agent] as const;
      }),
    );
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    useSessionStore.getState().setAgents(SERVER_ID, agents);
    const selectVisibility = createWorkspaceAgentVisibilitySelector({
      serverId: SERVER_ID,
      workspaceId: "workspace",
    });
    const selectChildren = Array.from({ length: 3 }, (_, i) =>
      createSubagentsForParentSelector(
        { serverId: SERVER_ID, parentAgentId: `agent-${i}` },
        EMPTY_PENDING_ARCHIVE_IDS,
      ),
    );
    const select = (state: ReturnType<typeof useSessionStore.getState>) => {
      selectVisibility(state);
      selectChildren.forEach((selector) => selector(state));
    };
    select(useSessionStore.getState());
    const before = agents.iterations;
    const unsubscribe = useSessionStore.subscribe(select);
    try {
      for (let tick = 0; tick < 100; tick++) {
        useSessionStore.getState().setAgentStreamState(SERVER_ID, "agent-0", {
          head: [
            {
              kind: "assistant_message",
              id: "message",
              text: `token ${tick}`,
              timestamp: AGENT_TIMESTAMP,
            },
          ],
        });
      }
      expect(useSessionStore.getState().sessions[SERVER_ID]?.agents).toBe(agents);
      expect(agents.iterations - before).toBe(0);
    } finally {
      unsubscribe();
      useSessionStore.getState().clearSession(SERVER_ID);
    }
  });
});

describe("countActiveProviderSubagentsForParent", () => {
  type Descriptors = ReturnType<typeof useProviderSubagentStore.getState>["descriptors"];
  type Descriptor = Descriptors extends Map<string, infer Value> ? Value : never;

  class WalkCountingDescriptors extends Map<string, Descriptor> {
    walks = 0;
    override entries() {
      this.walks += 1;
      return super.entries();
    }
    override [Symbol.iterator]() {
      this.walks += 1;
      return super[Symbol.iterator]();
    }
  }

  const SERVERS = [SERVER_ID, "server-2"];
  const PARENTS = Array.from({ length: 100 }, (_, index) => `parent-${index}`);
  // Per parent: running, failed, running beneath the first, running but hidden, completed.
  const STATUSES = ["running", "failed", "running", "running", "completed"] as const;

  function seedProviderChildren(): WalkCountingDescriptors {
    const descriptors = new WalkCountingDescriptors();
    const hiddenFromTrack = new Set<string>();
    for (const serverId of SERVERS) {
      for (const parentAgentId of PARENTS) {
        STATUSES.forEach((status, index) => {
          const key = `${serverId}\0${parentAgentId}\0child-${index}`;
          descriptors.set(key, {
            id: `child-${index}`,
            parentAgentId,
            parentSubagentId: index === 2 ? "child-0" : null,
            provider: "claude",
            title: "general-purpose",
            description: null,
            subtitle: null,
            status,
            createdAt: "2026-09-04T10:00:00.000Z",
            updatedAt: "2026-09-04T10:00:00.000Z",
            toolCallId: null,
          });
          if (index === 3) hiddenFromTrack.add(key);
        });
      }
    }
    useProviderSubagentStore.setState({ descriptors, hiddenFromTrack });
    return descriptors;
  }

  function countAll(supported: boolean, nestingSupported: boolean): number[] {
    const state = useProviderSubagentStore.getState();
    return SERVERS.flatMap((serverId) =>
      PARENTS.map((parentAgentId) =>
        countActiveProviderSubagentsForParent(
          state,
          { serverId, parentAgentId },
          supported,
          nestingSupported,
        ),
      ),
    );
  }

  function countAllFromRows(supported: boolean, nestingSupported: boolean): number[] {
    const state = useProviderSubagentStore.getState();
    return SERVERS.flatMap((serverId) =>
      PARENTS.map(
        (parentAgentId) =>
          selectProviderSubagentsForParent(
            state,
            { serverId, parentAgentId },
            supported,
            nestingSupported,
          ).filter(isActiveSubagent).length,
      ),
    );
  }

  // The sidebar asks for one number per parent on every provider-store write. Counting through
  // the row selector walked all descriptors once per parent; 200 parents here walked 200 times.
  it("counts every parent like the row selector from one walk of the descriptors", () => {
    const descriptors = seedProviderChildren();

    for (const supported of [true, false]) {
      for (const nestingSupported of [false, true]) {
        const expected = countAllFromRows(supported, nestingSupported);
        descriptors.walks = 0;
        expect(countAll(supported, nestingSupported)).toEqual(expected);
        // One walk the first time a nesting mode is asked for, none when unsupported.
        expect(descriptors.walks).toBe(supported ? 1 : 0);
        expect(countAll(supported, nestingSupported)).toEqual(expected);
        expect(descriptors.walks).toBe(supported ? 1 : 0);
      }
    }
    expect(countAll(true, false).slice(0, PARENTS.length)).toEqual(PARENTS.map(() => 2));
    expect(countAll(true, true).slice(0, PARENTS.length)).toEqual(PARENTS.map(() => 1));

    // A child's timeline event rewrites the store but not the descriptors: nothing is recounted.
    const beforeTimeline = countAllFromRows(true, true);
    useProviderSubagentStore.getState().applyUpdate(SERVER_ID, {
      kind: "timeline",
      parentAgentId: "parent-0",
      subagentId: "child-0",
      provider: "claude",
      item: { type: "assistant_message", text: "working" },
      timestamp: "2026-09-04T10:00:01.000Z",
      seq: 1,
      epoch: "epoch-1",
    });
    expect(useProviderSubagentStore.getState().descriptors).toBe(descriptors);
    descriptors.walks = 0;
    expect(countAll(true, true)).toEqual(beforeTimeline);
    expect(descriptors.walks).toBe(0);
  });

  it("recounts when a child changes state or is dismissed", () => {
    seedProviderChildren();
    const store = useProviderSubagentStore.getState();
    const first = useProviderSubagentStore
      .getState()
      .descriptors.get(`${SERVER_ID}\0parent-0\0child-0`);
    if (!first) throw new Error("seeded child is missing");
    expect(countAll(true, true)[0]).toBe(1);

    store.applyUpdate(SERVER_ID, { kind: "upsert", subagent: { ...first, status: "completed" } });
    expect(countAll(true, true)[0]).toBe(0);
    expect(countAll(true, true)).toEqual(countAllFromRows(true, true));

    // Dismissing replaces only the hidden set; the descriptors keep their identity.
    useProviderSubagentStore.setState((state) => ({
      hiddenFromTrack: new Set(state.hiddenFromTrack).add(`${SERVER_ID}\0parent-1\0child-0`),
    }));
    expect(countAll(true, true)[1]).toBe(0);
    expect(countAll(true, false)).toEqual(countAllFromRows(true, false));
  });

  it("keeps a worker whose question is under supervisor review out of Clear finished and out of the owner's inbox", () => {
    const triageQuestion = {
      id: "q-triage-1",
      question: "Should I apply this patch?",
      why: "Needs a supervisor check first.",
      recommendedDefault: "Yes",
      status: "open" as const,
      askedBy: "agent",
      askedAt: "2026-09-04T10:00:00.000Z",
      audience: "supervisor" as const,
      reviewerAgentId: "parent",
    };
    const projected = projectAgentSnapshot(
      makeAgent({
        id: "worker-triage",
        parentAgentId: "parent",
        status: "idle",
        questions: [],
        triageQuestions: [triageQuestion],
      }),
    );
    // A summary snapshot keeps the field, so the worker keeps its recorded wait.
    const child = normalizeAgentSnapshot(projected, SERVER_ID, { summary: true });
    expect(child.triageQuestions).toEqual([triageQuestion]);
    setAgents([makeAgent({ id: "parent" }), child]);

    const [row] = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: SERVER_ID, parentAgentId: "parent" },
      EMPTY_PENDING_ARCHIVE_IDS,
    );
    if (row?.kind !== "paseo") throw new Error("expected a paseo row");
    expect(row.recordedWait).toBe(true);
    expect(row.openQuestionCount).toBe(0);
    expect(row.waitReason).toBe("supervisor review");
    expect(subagentRowGroup(row)).toBe("working");
    expect(isClearableSubagent(row)).toBe(false);
    expect(
      collectThreadQuestions([
        {
          serverId: SERVER_ID,
          hostLabel: "Host",
          agents: [child],
          workspaces: new Map(),
          pendingArchive: new Set(),
        },
      ]),
    ).toEqual([]);
  });
});

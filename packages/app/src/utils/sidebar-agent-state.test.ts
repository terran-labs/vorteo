import { describe, expect, it } from "vitest";
import {
  AGENT_STATE_WORD_KEYS,
  agentStateFromStatus,
  agentStateMark,
  aggregateSidebarStateBuckets,
  cornerStateMark,
  deriveSidebarStateBucket,
  resolveWorkspaceStatusState,
  type SidebarStateBucket,
  type SidebarStatusKeyState,
  STATUS_BUCKET_ORDER,
  STATUS_KEY_ORDER,
  statusKeyEntries,
} from "./sidebar-agent-state";

describe("deriveSidebarStateBucket", () => {
  it("prioritizes pending permissions as needs_input", () => {
    expect(
      deriveSidebarStateBucket({
        status: "idle",
        pendingPermissionCount: 1,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("needs_input");
  });

  it("keeps legacy permission attention in needs_input", () => {
    expect(
      deriveSidebarStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "permission",
      }),
    ).toBe("needs_input");
  });

  it("treats unread finished agents as attention", () => {
    expect(
      deriveSidebarStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("attention");
  });

  it("does not count initializing agents as running", () => {
    expect(
      deriveSidebarStateBucket({
        status: "initializing",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("done");
  });
});

describe("aggregateSidebarStateBuckets", () => {
  it("returns done for a project with no workspaces", () => {
    expect(aggregateSidebarStateBuckets([])).toBe("done");
  });

  it("returns done when every workspace is done", () => {
    expect(aggregateSidebarStateBuckets(["done", "done", "done"])).toBe("done");
  });

  it("surfaces a single running workspace among finished ones", () => {
    expect(aggregateSidebarStateBuckets(["done", "running", "done"])).toBe("running");
  });

  it("prefers needs_input over every other bucket", () => {
    expect(aggregateSidebarStateBuckets(["running", "attention", "failed", "needs_input"])).toBe(
      "needs_input",
    );
  });

  it("prefers failed over attention and running", () => {
    expect(aggregateSidebarStateBuckets(["running", "attention", "failed"])).toBe("failed");
  });

  it("prefers running over ready-to-review so a working project keeps its loader", () => {
    expect(aggregateSidebarStateBuckets(["attention", "running"])).toBe("running");
  });

  it("prefers ready-to-review over done", () => {
    expect(aggregateSidebarStateBuckets(["done", "attention", "done"])).toBe("attention");
  });

  it("follows the full needs_input > failed > running > attention > done ordering", () => {
    // Each pair of adjacent buckets: the more urgent one wins when both are present.
    expect(aggregateSidebarStateBuckets(["failed", "needs_input"])).toBe("needs_input");
    expect(aggregateSidebarStateBuckets(["running", "failed"])).toBe("failed");
    expect(aggregateSidebarStateBuckets(["attention", "running"])).toBe("running");
    expect(aggregateSidebarStateBuckets(["done", "attention"])).toBe("attention");
  });

  it("is order-independent", () => {
    const buckets: SidebarStateBucket[] = ["attention", "running", "failed"];
    expect(aggregateSidebarStateBuckets(buckets)).toBe(
      aggregateSidebarStateBuckets(buckets.toReversed()),
    );
  });
});

describe("agentStateFromStatus", () => {
  it("describes a lifecycle status as one of the shared states", () => {
    // Starting counts as working: the agent has been told to go.
    expect(agentStateFromStatus("initializing")).toBe("running");
    expect(agentStateFromStatus("running")).toBe("running");
    expect(agentStateFromStatus("error")).toBe("failed");
    expect(agentStateFromStatus("failed")).toBe("failed");
    // Nothing running and nothing new is the quiet state.
    expect(agentStateFromStatus("idle")).toBe("done");
    expect(agentStateFromStatus("closed")).toBe("done");
  });

  it("leaves a status that is not an agent's lifecycle to its own surface", () => {
    expect(agentStateFromStatus("canceled")).toBeNull();
    expect(agentStateFromStatus("future_internal_status")).toBeNull();
  });
});

describe("statusKeyEntries", () => {
  const rare = new Set(["stalled", "failed_seen"]);
  const everyState = Object.keys(AGENT_STATE_WORD_KEYS)
    .filter((state) => !rare.has(state))
    .sort();

  it("lists every common state exactly once and marks only the current one", () => {
    for (const current of STATUS_BUCKET_ORDER) {
      const entries = statusKeyEntries(current);
      expect(entries.map((entry) => entry.state).sort()).toEqual(everyState);
      expect(entries.filter((entry) => entry.current).map((entry) => entry.state)).toEqual([
        current,
      ]);
    }
  });

  it("names a state only some Hosts report just where it is shown", () => {
    const shown = statusKeyEntries("stalled").map((entry) => entry.state);
    expect(shown.filter((state) => rare.has(state))).toEqual(["stalled"]);
  });

  it("keeps the states a mark can show in the order the status groups use", () => {
    const shown = statusKeyEntries("waiting").map((entry) => entry.state);
    const quiet = new Set(["waiting", "quota_held", "unfinished"]);
    const buckets = shown.filter((state) => !quiet.has(state));
    expect(buckets).toEqual(STATUS_BUCKET_ORDER);
    expect(shown.slice(-4)).toEqual(["waiting", "quota_held", "unfinished", "done"]);
  });
});

describe("resolveWorkspaceStatusState", () => {
  it.each<{
    bucket: SidebarStateBucket;
    threads: SidebarStatusKeyState[];
    terminalFinished?: boolean;
    state: string;
  }>([
    { bucket: "done", threads: ["unfinished", "done"], state: "unfinished" },
    { bucket: "done", threads: ["unfinished", "quota_held"], state: "quota_held" },
    { bucket: "done", threads: ["unfinished", "waiting"], state: "waiting" },
    { bucket: "attention", threads: ["unfinished", "attention"], state: "attention" },
    { bucket: "running", threads: ["unfinished"], state: "running" },
    { bucket: "running", threads: ["running", "stalled"], state: "stalled" },
    { bucket: "failed", threads: ["failed_seen", "failed"], state: "failed" },
    { bucket: "failed", threads: ["failed_seen", "running"], state: "running" },
    { bucket: "failed", threads: ["failed_seen"], state: "failed_seen" },
    { bucket: "failed", threads: ["failed_seen"], terminalFinished: true, state: "attention" },
  ])(
    "$threads on a $bucket workspace shows $state",
    ({ bucket, threads, terminalFinished, state }) => {
      expect(
        resolveWorkspaceStatusState({
          bucket,
          threadStates: threads,
          reviewTaskCount: 0,
          terminalFinished,
        }),
      ).toBe(state);
    },
  );
});

describe("agentStateMark", () => {
  it("gives every state a mark of its own", () => {
    const marks = STATUS_KEY_ORDER.map((state) => agentStateMark(state));
    expect(new Set(marks.map((mark) => `${mark.shape} ${mark.tone}`)).size).toBe(
      STATUS_KEY_ORDER.length,
    );
  });

  it("tells the states that want the owner apart by shape, not by colour alone", () => {
    const wantsOwner = ["needs_input", "failed", "attention"] as const;
    const shapes = wantsOwner.map((state) => agentStateMark(state).shape);
    expect(new Set(shapes).size).toBe(wantsOwner.length);
  });

  it("gives only live work the turning ring", () => {
    expect(STATUS_KEY_ORDER.filter((state) => agentStateMark(state).live)).toEqual(["running"]);
  });
});

describe("cornerStateMark", () => {
  it("puts the shared mark on an icon's corner and leaves a quiet icon unmarked", () => {
    for (const state of STATUS_KEY_ORDER.filter((candidate) => candidate !== "done")) {
      expect(cornerStateMark(state)).toEqual(agentStateMark(state));
    }
    expect(cornerStateMark("done")).toBeNull();
    expect(cornerStateMark(null)).toBeNull();
  });
});

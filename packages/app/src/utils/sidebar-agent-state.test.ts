import { describe, expect, it } from "vitest";
import {
  AGENT_STATE_WORD_KEYS,
  agentStateFromStatus,
  aggregateSidebarStateBuckets,
  describedAgentState,
  deriveSidebarStateBucket,
  type SidebarStateBucket,
  STATUS_BUCKET_ORDER,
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

describe("describedAgentState", () => {
  it("never contradicts a mark that already says something", () => {
    expect(describedAgentState("needs_input", "running")).toBe("needs_input");
    expect(describedAgentState("attention", "idle")).toBe("attention");
  });

  it("describes a quiet mark on a starting agent as working, and on an idle one as quiet", () => {
    expect(describedAgentState("done", "initializing")).toBe("running");
    expect(describedAgentState("done", "idle")).toBe("done");
    expect(describedAgentState(null, "idle")).toBe("done");
  });
});

describe("statusKeyEntries", () => {
  const everyState = Object.keys(AGENT_STATE_WORD_KEYS).sort();

  it("lists every state exactly once and marks only the current one", () => {
    for (const current of STATUS_BUCKET_ORDER) {
      const entries = statusKeyEntries(current);
      expect(entries.map((entry) => entry.state).sort()).toEqual(everyState);
      expect(entries.filter((entry) => entry.current).map((entry) => entry.state)).toEqual([
        current,
      ]);
    }
  });

  it("keeps the states a mark can show in the order the status groups use", () => {
    const shown = statusKeyEntries("waiting").map((entry) => entry.state);
    expect(shown.filter((state) => state !== "waiting")).toEqual(STATUS_BUCKET_ORDER);
  });
});

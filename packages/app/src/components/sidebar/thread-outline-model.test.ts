import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  EMPTY_ROOT_SUBAGENT_SUMMARY,
  buildWorkspaceSubagentTree,
  resolveThreadLineOutline,
} from "./thread-outline-model";

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    workspaceId: "w",
    title: id,
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    pendingPermissions: [],
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    parentAgentId: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    labels: {},
    ...overrides,
  } as unknown as Agent;
}

function hostOf(agents: Agent[]): ReadonlyMap<string, Agent> {
  return new Map(agents.map((entry) => [entry.id, entry]));
}

describe("a thread's helpers as an outline", () => {
  it("nests each helper under the one that started it and puts the one that needs you first", () => {
    const agents = hostOf([
      agent("thread"),
      agent("quiet", { parentAgentId: "thread" }),
      agent("asking", {
        parentAgentId: "thread",
        pendingPermissions: [{ id: "p" }] as unknown as Agent["pendingPermissions"],
      }),
      agent("nested", { parentAgentId: "quiet" }),
      agent("gone", { parentAgentId: "thread", archivedAt: new Date() }),
      agent("hidden", { parentAgentId: "thread", finishedHelperSince: "2026-01-01T00:00:00.000Z" }),
      agent("elsewhere", { parentAgentId: "thread", workspaceId: "other" }),
    ]);
    const tree = buildWorkspaceSubagentTree(agents, "w", "thread");
    expect(tree.totalCount).toBe(3);
    expect(tree.highestUrgency).toBe("needs_input");
    expect(tree.children.map((node) => node.agentId)).toEqual(["asking", "quiet"]);
    expect(tree.children[1]?.children.map((node) => node.agentId)).toEqual(["nested"]);
    // A helper being archived leaves at once, with everything under it.
    expect(buildWorkspaceSubagentTree(agents, "w", "thread", new Set(["quiet"])).totalCount).toBe(
      1,
    );
    expect(buildWorkspaceSubagentTree(agents, "w", "quiet").totalCount).toBe(1);
    expect(buildWorkspaceSubagentTree(agents, "w", "nested")).toBe(EMPTY_ROOT_SUBAGENT_SUMMARY);
  });

  it("tells a helper that waits, or stopped with open tasks, from an idle one", () => {
    const openTask = { id: "t1", text: "Ship", status: "pending", completed: false } as const;
    const agents = hostOf([
      agent("thread"),
      agent("idle", { parentAgentId: "thread" }),
      agent("unfinished", { parentAgentId: "thread", tasks: [openTask] }),
      agent("waiting", { parentAgentId: "thread", tasks: [openTask] }),
      agent("watched", {
        workspaceId: "other",
        createdByAgentId: "waiting",
        permissionWatchedByCreator: true,
      }),
    ]);
    const tree = buildWorkspaceSubagentTree(agents, "w", "thread");
    expect(tree.children.map((node) => [node.agentId, node.state])).toEqual([
      ["waiting", "waiting"],
      ["unfinished", "unfinished"],
      ["idle", "done"],
    ]);
    expect(tree.highestUrgency).toBe("waiting");
  });

  it("survives a parent loop without walking forever", () => {
    const agents = hostOf([
      agent("thread"),
      agent("a", { parentAgentId: "b" }),
      agent("b", { parentAgentId: "a" }),
    ]);
    expect(buildWorkspaceSubagentTree(agents, "w", "a").totalCount).toBe(1);
  });
});

describe("a thread line in an outline", () => {
  const nothingOpen = { agentId: null, ancestorIds: new Set<string>() };
  const base = { agentId: "t", outlines: true, unfolded: null, helperCount: 2 };

  it("lights only the line of the thread on screen", () => {
    expect(resolveThreadLineOutline({ ...base, open: nothingOpen }).lit).toBe(false);
    expect(resolveThreadLineOutline({ ...base, open: { ...nothingOpen, agentId: "t" } }).lit).toBe(
      true,
    );
    expect(
      resolveThreadLineOutline({ ...base, open: { ...nothingOpen, agentId: "other" } }).lit,
    ).toBe(false);
  });

  it("keeps the way to an open helper: its outline unfolds, or its thread lights instead", () => {
    const helperOpen = { agentId: "helper", ancestorIds: new Set(["t"]) };
    // Outlines offered: the thread's helpers unfold and the helper's own line is lit.
    expect(resolveThreadLineOutline({ ...base, open: helperOpen })).toEqual({
      lit: false,
      pill: true,
      expanded: true,
    });
    // Outlines not offered: the thread that owns the helper is lit, so the place is never lost.
    expect(resolveThreadLineOutline({ ...base, outlines: false, open: helperOpen })).toEqual({
      lit: true,
      pill: false,
      expanded: false,
    });
  });

  it("keeps an explicitly folded outline closed while its helper is open", () => {
    const helperOpen = { agentId: "helper", ancestorIds: new Set(["t"]) };
    expect(resolveThreadLineOutline({ ...base, unfolded: false, open: helperOpen })).toEqual({
      lit: true,
      pill: true,
      expanded: false,
    });
  });

  it("offers the count only for a thread with helpers, folded until opened", () => {
    expect(resolveThreadLineOutline({ ...base, helperCount: 0, open: nothingOpen }).pill).toBe(
      false,
    );
    expect(resolveThreadLineOutline({ ...base, open: nothingOpen }).expanded).toBe(false);
    expect(resolveThreadLineOutline({ ...base, unfolded: true, open: nothingOpen }).expanded).toBe(
      true,
    );
  });
});

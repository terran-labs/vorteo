import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { Agent } from "@/stores/session-store";
import { workspaceStatusThreads } from "@/workspace-status/status-threads";
import { buildRecentGroups } from "./sidebar-recent-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

const TODAY = new Date(2026, 11, 30);

/** A local time on a day of December 2026. */
function december(day: number, hour = 12): Date {
  return new Date(2026, 11, day, hour);
}

function space(id: string): SidebarWorkspaceEntry {
  return {
    serverId: "srv",
    workspaceId: id,
    workspaceKey: `srv:${id}`,
    projectViewKey: "house",
    name: id,
    statusBucket: "done",
    statusEnteredAt: null,
  } as unknown as SidebarWorkspaceEntry;
}

function thread(title: string, workspaceId: string, rest: Partial<Agent>): Agent {
  return {
    serverId: "srv",
    id: title,
    title,
    workspaceId,
    status: "idle",
    turn: { phase: "idle" },
    parentAgentId: null,
    archivedAt: null,
    createdAt: december(1),
    updatedAt: december(1),
    lastActivityAt: null,
    lastUserMessageAt: null,
    attentionTimestamp: null,
    pendingPermissions: [],
    labels: {},
    ...rest,
  } as unknown as Agent;
}

function listed(agents: Agent[], workspaceIds = ["bath", "garden"]) {
  const workspaces = workspaceIds.map(space);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const threads = new Map(
    workspaces.map((workspace) => [
      workspace.workspaceKey,
      workspaceStatusThreads({ workspace, agents: byId }),
    ]),
  );
  return buildRecentGroups({ workspaces, threads, today: TODAY, t: i18n.t }).map(
    ({ label, rows }) => [label, rows.map((row) => row.thread?.title)],
  );
}

describe("the recent view", () => {
  it("lists the threads of every Space in one order, by when the owner last wrote", () => {
    expect(
      listed([
        thread("Order the tiles", "bath", { lastUserMessageAt: december(30, 8) }),
        thread("Plant bulbs", "garden", { lastUserMessageAt: december(30, 10) }),
        thread("Paint colours", "bath", { lastUserMessageAt: december(30, 9) }),
      ]),
    ).toEqual([["Today", ["Plant bulbs", "Paint colours", "Order the tiles"]]]);
  });

  it("keeps every row in place when a thread works, finishes or fails", () => {
    const tiles = { lastUserMessageAt: december(30, 8) };
    const bulbs = thread("Plant bulbs", "garden", { lastUserMessageAt: december(30, 10) });
    const place = [["Today", ["Plant bulbs", "Order the tiles"]]];
    const later = { lastActivityAt: december(30, 14), attentionTimestamp: december(30, 14) };
    const states: Partial<Agent>[] = [
      {},
      { status: "running", turn: { phase: "open" } } as unknown as Partial<Agent>,
      { requiresAttention: true, attentionReason: "finished" },
      { requiresAttention: true, attentionReason: "error" },
    ];
    for (const state of states) {
      const working = thread("Order the tiles", "bath", { ...tiles, ...later, ...state });
      expect(listed([working, bulbs])).toEqual(place);
    }
  });

  it("dates by calendar day, with a thread the owner never wrote in at its start", () => {
    expect(
      listed([
        thread("Just after midnight", "bath", { lastUserMessageAt: december(30, 0) }),
        thread("A minute before", "bath", { lastUserMessageAt: new Date(2026, 11, 29, 23, 59) }),
        thread("A week ago", "bath", { lastUserMessageAt: december(23) }),
        thread("Eight days ago", "garden", { lastUserMessageAt: december(22) }),
        thread("Started by another thread", "garden", { createdAt: december(29, 9) }),
        thread("Last spring", "garden", { lastUserMessageAt: new Date(2026, 3, 2) }),
        thread("From a clock ahead", "garden", { lastUserMessageAt: december(31) }),
      ]),
    ).toEqual([
      ["Today", ["From a clock ahead", "Just after midnight"]],
      ["Yesterday", ["A minute before", "Started by another thread"]],
      ["This week", ["A week ago"]],
      ["This month", ["Eight days ago"]],
      ["Older", ["Last spring"]],
    ]);
  });

  it("leaves out a Space without a thread", () => {
    expect(listed([], ["bath"])).toEqual([]);
  });
});

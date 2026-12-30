import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  cancelIdleThreadPrefetch,
  IDLE_PREFETCH_COOLDOWN_MS,
  resetIdlePrefetchStateForTests,
  scheduleIdleThreadPrefetch,
  selectIdlePrefetchAgentIds,
} from "./idle-prefetch";

function makeAgent(
  id: string,
  workspaceId: string,
  updatedAtIso: string,
  archivedAt?: string,
): Agent {
  return {
    serverId: "srv-1",
    id,
    workspaceId,
    provider: "codex",
    status: "idle",
    createdAt: new Date(updatedAtIso),
    updatedAt: new Date(updatedAtIso),
    cwd: `/tmp/${workspaceId}`,
    title: id,
    ...(archivedAt ? { archivedAt: new Date(archivedAt) } : {}),
  } as unknown as Agent;
}

describe("idle thread prefetch", () => {
  afterEach(() => {
    resetIdlePrefetchStateForTests();
  });

  it("prioritizes pinned workspaces first, then most recently active threads, skipping archived, loaded, and cooled-down threads", () => {
    const now = Date.parse("2026-12-29T20:00:00.000Z");
    const agents = new Map<string, Agent>([
      ["a-pinned-old", makeAgent("a-pinned-old", "ws-pin", "2026-12-29T18:00:00.000Z")],
      ["a-pinned-new", makeAgent("a-pinned-new", "ws-pin", "2026-12-29T18:30:00.000Z")],
      ["a-recent-1", makeAgent("a-recent-1", "ws-1", "2026-12-29T19:59:00.000Z")],
      ["a-recent-2", makeAgent("a-recent-2", "ws-2", "2026-12-29T19:55:00.000Z")],
      ["a-loaded", makeAgent("a-loaded", "ws-3", "2026-12-29T19:58:00.000Z")],
      ["a-cooldown", makeAgent("a-cooldown", "ws-4", "2026-12-29T19:57:00.000Z")],
      [
        "a-archived",
        makeAgent("a-archived", "ws-5", "2026-12-29T19:59:30.000Z", "2026-12-29T19:59:31.000Z"),
      ],
    ]);

    const picked = selectIdlePrefetchAgentIds({
      serverId: "srv-1",
      agents,
      pinnedWorkspaceOrder: ["srv-1:ws-pin", "other-srv:ws-x"],
      loadedTimelineAgentIds: new Set(["a-loaded"]),
      recentlyPrefetchedAt: new Map([["a-cooldown", now - IDLE_PREFETCH_COOLDOWN_MS + 1_000]]),
      now,
      maxCount: 3,
    });

    expect(picked).toEqual(["a-pinned-new", "a-recent-1", "a-recent-2"]);
  });

  it("skips prefetch completely when Data Saver is enabled or tab is hidden", async () => {
    const prefetched: string[] = [];
    scheduleIdleThreadPrefetch({
      serverId: "srv-1",
      isOnline: () => true,
      isVisible: () => true,
      isDataSaver: () => true,
      selectCandidates: () => ["a-1", "a-2"],
      prefetchAgent: async (id) => {
        prefetched.push(id);
      },
      initialDelayMs: 5,
      spacingMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(prefetched).toEqual([]);
  });

  it("prefetches sequentially and aborts immediately when cancelled", async () => {
    const prefetched: string[] = [];
    scheduleIdleThreadPrefetch({
      serverId: "srv-1",
      isOnline: () => true,
      isVisible: () => true,
      isDataSaver: () => false,
      selectCandidates: () => ["a-1", "a-2", "a-3"],
      prefetchAgent: async (id) => {
        prefetched.push(id);
        if (id === "a-1") {
          cancelIdleThreadPrefetch("srv-1");
        }
      },
      initialDelayMs: 5,
      spacingMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(prefetched).toEqual(["a-1"]);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { OPEN_FINISHED_HELPER_TAB } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  clearOpenTabLabel,
  createOpenTabLabelWriter,
  getAgentTabsNeedingOpenLabel,
  OpenTabLabelOfflineError,
} from "./open-tab-labels";

const label = "paseo.open-agent-tab.client-1";

function tab(agentId: string, createdAt: number): WorkspaceTab {
  return { tabId: `agent_${agentId}`, target: { kind: "agent", agentId }, createdAt };
}

function agent(input: {
  id: string;
  parentAgentId?: string | null;
  open?: boolean | string;
  finishedHelperSince?: string;
}): Agent {
  return {
    id: input.id,
    parentAgentId: input.parentAgentId ?? null,
    finishedHelperSince: input.finishedHelperSince,
    labels: input.open ? { [label]: input.open === true ? "true" : input.open } : {},
  } as Agent;
}

describe("getAgentTabsNeedingOpenLabel", () => {
  it("marks every present parented tab, regardless of tab order or focus", () => {
    const agents = new Map([
      ["background-child", agent({ id: "background-child", parentAgentId: "parent" })],
      ["focused-child", agent({ id: "focused-child", parentAgentId: "parent" })],
      ["root", agent({ id: "root" })],
    ]);

    expect(
      getAgentTabsNeedingOpenLabel({
        tabs: [tab("background-child", 1), tab("root", 2), tab("focused-child", 3)],
        getAgent: (agentId) => agents.get(agentId),
        label,
        pendingAgentIds: new Set(),
      }),
    ).toEqual(["background-child", "focused-child"]);
  });

  it("skips tabs already marked or being marked, and marks a hidden helper again once it is listed", () => {
    const agents = new Map([
      ["marked", agent({ id: "marked", parentAgentId: "parent", open: true })],
      ["pending", agent({ id: "pending", parentAgentId: "parent" })],
      [
        "hidden",
        agent({
          id: "hidden",
          parentAgentId: "parent",
          open: OPEN_FINISHED_HELPER_TAB,
          finishedHelperSince: "2026-12-24T00:00:00.000Z",
        }),
      ],
      ["back", agent({ id: "back", parentAgentId: "parent", open: OPEN_FINISHED_HELPER_TAB })],
    ]);

    expect(
      getAgentTabsNeedingOpenLabel({
        tabs: [tab("marked", 1), tab("pending", 2), tab("hidden", 3), tab("back", 4)],
        getAgent: (agentId) => agents.get(agentId),
        label,
        pendingAgentIds: new Set(["pending"]),
      }),
    ).toEqual(["back"]);
  });
});

describe("clearOpenTabLabel", () => {
  const resolveLabel = async () => label;
  /** A server that never answers. */
  function silentServer() {
    const writes: Array<{ agentId: string; labels: Record<string, string> | undefined }> = [];
    return {
      writes,
      updateAgent: (agentId: string, updates: { labels?: Record<string, string> }) => {
        writes.push({ agentId, labels: updates.labels });
        return new Promise<void>(() => {});
      },
    };
  }

  it("lets a thread's tab close at once, without a server or while one does not answer", async () => {
    await clearOpenTabLabel({
      agent: agent({ id: "root" }),
      client: null,
      resolveLabel,
      wasSent: false,
    });

    const server = silentServer();
    await clearOpenTabLabel({
      agent: agent({ id: "root" }),
      client: server,
      resolveLabel,
      wasSent: false,
    });
    await clearOpenTabLabel({
      agent: agent({ id: "former-child", open: true }),
      client: server,
      resolveLabel,
      wasSent: false,
    });
    await vi.waitFor(() =>
      expect(server.writes).toEqual([{ agentId: "former-child", labels: { [label]: "false" } }]),
    );
  });

  it("keeps a sub-agent's tab open until the server has cleared its label", async () => {
    const child = agent({ id: "child", parentAgentId: "parent", open: true });
    await expect(
      clearOpenTabLabel({ agent: child, client: null, resolveLabel, wasSent: false }),
    ).rejects.toThrow(OpenTabLabelOfflineError);
    await expect(
      clearOpenTabLabel({
        agent: child,
        client: { updateAgent: () => Promise.reject(new Error("Refused")) },
        resolveLabel,
        wasSent: false,
      }),
    ).rejects.toThrow("Refused");
  });

  it("closes a sub-agent's tab at once when no label was written, and waits when one was sent", async () => {
    const child = agent({ id: "child", parentAgentId: "parent" });
    const server = silentServer();
    for (const client of [null, server])
      await clearOpenTabLabel({ agent: child, client, resolveLabel, wasSent: false });
    expect(server.writes).toEqual([]);
    await expect(
      clearOpenTabLabel({ agent: child, client: null, resolveLabel, wasSent: true }),
    ).rejects.toThrow(OpenTabLabelOfflineError);
  });
});

describe("createOpenTabLabelWriter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(updateAgent: (agentId: string) => Promise<void>) {
    vi.useFakeTimers();
    const agents = new Map([
      ["first", agent({ id: "first", parentAgentId: "parent" })],
      ["second", agent({ id: "second", parentAgentId: "parent" })],
    ]);
    const writes: string[] = [];
    const writer = createOpenTabLabelWriter({
      getTabs: () => [tab("first", 1), tab("second", 2)],
      getAgent: (agentId) => agents.get(agentId),
      resolveLabel: async () => label,
      updateAgent: (agentId) => {
        writes.push(agentId);
        return updateAgent(agentId);
      },
      warn: () => {},
    });
    // Every store update re-triggers the writer, as the hook does.
    const storeUpdates = async () => {
      for (let index = 0; index < 20; index += 1) {
        writer.trigger();
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    return { agents, writes, writer, storeUpdates };
  }

  it("writes each unlabelled open tab once, however often the store changes meanwhile", async () => {
    const resolvers: Array<() => void> = [];
    const { agents, writes, writer, storeUpdates } = setup(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );

    await storeUpdates();
    expect(writes).toEqual(["first"]);
    expect([writer.wasSent("first"), writer.wasSent("second")]).toEqual([true, false]);

    // The write is acknowledged, but the store does not show the label yet.
    resolvers[0]();
    await storeUpdates();
    resolvers[1]();
    await storeUpdates();
    expect(writes).toEqual(["first", "second"]);

    agents.set("first", agent({ id: "first", parentAgentId: "parent", open: true }));
    agents.set("second", agent({ id: "second", parentAgentId: "parent", open: true }));
    await storeUpdates();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(writes).toEqual(["first", "second"]);
    writer.dispose();
  });

  it("labels a tab again at once when it is closed and reopened soon after its write", async () => {
    const { agents, writes, writer } = setup(async () => {});
    writer.trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["first", "second"]);

    // The store shows the label, then the tab is closed (the label is cleared) and reopened,
    // all before the writer looks again.
    agents.set("first", agent({ id: "first", parentAgentId: "parent", open: true }));
    await vi.advanceTimersByTimeAsync(5_000);
    agents.set("first", {
      ...agent({ id: "first", parentAgentId: "parent" }),
      labels: { [label]: "false" },
    });
    writer.trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["first", "second", "first"]);
    writer.dispose();
  });

  it("retries a failed write after its backoff without holding up other tabs", async () => {
    const { writes, writer, storeUpdates } = setup(async (agentId) => {
      if (agentId === "first") {
        throw new Error("offline");
      }
    });

    await storeUpdates();
    expect(writes).toEqual(["first", "second"]);

    await vi.advanceTimersByTimeAsync(1_900);
    await storeUpdates();
    expect(writes).toEqual(["first", "second"]);

    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toEqual(["first", "second", "first"]);

    await vi.advanceTimersByTimeAsync(3_900);
    await storeUpdates();
    expect(writes).toEqual(["first", "second", "first"]);

    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toEqual(["first", "second", "first", "first"]);
    writer.dispose();
  });

  it("drops holds and cancels wake timers on confirmation or tab close so false->true->false reopens re-label immediately", async () => {
    vi.useFakeTimers();
    let openTabs: WorkspaceTab[] = [tab("first", 1)];
    const agents = new Map<string, Agent>([
      [
        "first",
        {
          ...agent({ id: "first", parentAgentId: "parent" }),
          labels: { [label]: "false" },
        },
      ],
    ]);
    const writes: string[] = [];
    const writer = createOpenTabLabelWriter({
      getTabs: () => openTabs,
      getAgent: (agentId) => agents.get(agentId),
      resolveLabel: async () => label,
      updateAgent: async (agentId) => {
        writes.push(agentId);
      },
      warn: () => {},
    });

    // Opening a previously-closed tab ("false") writes "true" and arms the 30s unconfirmed hold.
    writer.trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["first"]);
    expect(vi.getTimerCount()).toBe(1);

    // Server confirms "true": sync() drops the hold and cancels the wake timer without calling trigger().
    agents.set("first", agent({ id: "first", parentAgentId: "parent", open: true }));
    writer.sync();
    expect(vi.getTimerCount()).toBe(0);

    // Closing ("false") and reopening within 5s re-labels immediately rather than waiting 30s.
    await vi.advanceTimersByTimeAsync(5_000);
    openTabs = [];
    agents.set("first", {
      ...agent({ id: "first", parentAgentId: "parent" }),
      labels: { [label]: "false" },
    });
    writer.sync();

    openTabs = [tab("first", 2)];
    writer.sync();
    writer.trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["first", "first"]);
    expect(vi.getTimerCount()).toBe(1);

    // Closing the tab before confirmation also drops its hold and cancels the wake timer.
    openTabs = [];
    writer.sync();
    expect(vi.getTimerCount()).toBe(0);
    writer.dispose();
  });

  it("marks the tab of a hidden helper without listing it", async () => {
    vi.useFakeTimers();
    const hidden = agent({
      id: "hidden",
      parentAgentId: "parent",
      finishedHelperSince: "2026-12-24T00:00:00.000Z",
    });
    const values: string[] = [];
    const writer = createOpenTabLabelWriter({
      getTabs: () => [tab("hidden", 1)],
      getAgent: () => hidden,
      resolveLabel: async () => label,
      updateAgent: async (_agentId, _label, value) => void values.push(value),
      warn: () => {},
    });
    writer.trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(values).toEqual([OPEN_FINISHED_HELPER_TAB]);
    writer.dispose();
  });
});

import {
  decorateStandingWorkspaces,
  reuseEqualScheduleStates,
  scheduledWorkspaceStates,
} from "@/workspace/lifecycle/scheduled-workspaces";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { describe, expect, it } from "vitest";
import {
  fetchAggregatedSchedules,
  type ScheduleRuntime,
  type ScheduleRuntimeSnapshot,
} from "./aggregated-schedules";

function makeSchedule(overrides: Partial<ScheduleSummary> = {}): ScheduleSummary {
  return {
    id: "schedule-1",
    name: "Nightly",
    prompt: "Run the task",
    cadence: { type: "every", everyMs: 60_000 },
    target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp/project" } },
    status: "active",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    nextRunAt: "2026-07-02T01:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    ...overrides,
  };
}

function makeRuntime(input: {
  snapshots: Record<string, ScheduleRuntimeSnapshot | null>;
  schedules?: Record<string, ScheduleSummary[]>;
}): ScheduleRuntime {
  return {
    getSnapshot: (serverId) => input.snapshots[serverId] ?? null,
    getClient: (serverId) => {
      const schedules = input.schedules?.[serverId];
      if (!schedules) {
        return null;
      }
      return {
        scheduleList: async () => ({ requestId: "test-request", schedules, error: null }),
      };
    },
  };
}

describe("fetchAggregatedSchedules load state", () => {
  it("does not report loaded empty while known hosts are still connecting", async () => {
    const result = await fetchAggregatedSchedules({
      hosts: [
        { serverId: "host-a", serverName: "Host A" },
        { serverId: "host-b", serverName: "Host B" },
      ],
      runtime: makeRuntime({
        snapshots: {
          "host-a": { connectionStatus: "connecting" },
          "host-b": { connectionStatus: "connecting" },
        },
      }),
    });

    expect(result.status).not.toBe("loaded");
    expect(result).toEqual({ status: "connecting" });
  });

  it("reports loaded empty after all reachable hosts answer with no schedules", async () => {
    const result = await fetchAggregatedSchedules({
      hosts: [
        { serverId: "host-a", serverName: "Host A" },
        { serverId: "host-b", serverName: "Host B" },
      ],
      runtime: makeRuntime({
        snapshots: {
          "host-a": { connectionStatus: "online" },
          "host-b": { connectionStatus: "online" },
        },
        schedules: {
          "host-a": [],
          "host-b": [],
        },
      }),
    });

    expect(result).toEqual({ status: "loaded", data: [], hostErrors: [] });
  });

  it("does not report loaded empty while another known host is still connecting", async () => {
    const result = await fetchAggregatedSchedules({
      hosts: [
        { serverId: "host-a", serverName: "Host A" },
        { serverId: "host-b", serverName: "Host B" },
      ],
      runtime: makeRuntime({
        snapshots: {
          "host-a": { connectionStatus: "online" },
          "host-b": { connectionStatus: "connecting" },
        },
        schedules: {
          "host-a": [],
        },
      }),
    });

    expect(result).toEqual({ status: "connecting" });
  });

  it("loads reachable host data when another known host is still connecting", async () => {
    const schedule = makeSchedule();
    const result = await fetchAggregatedSchedules({
      hosts: [
        { serverId: "host-a", serverName: "Host A" },
        { serverId: "host-b", serverName: "Host B" },
      ],
      runtime: makeRuntime({
        snapshots: {
          "host-a": { connectionStatus: "online" },
          "host-b": { connectionStatus: "connecting" },
        },
        schedules: {
          "host-a": [schedule],
        },
      }),
    });

    expect(result).toEqual({
      status: "loaded",
      data: [{ ...schedule, serverId: "host-a", serverName: "Host A" }],
      hostErrors: [],
    });
  });
});

describe("Scheduled workspace indicators", () => {
  it("uses exact host and agent ownership, retaining paused schedules but excluding ended triggers and run outputs", () => {
    const target = { type: "agent" as const, agentId: "agent" };
    const agents = new Map([["agent", { workspaceId: "workspace" }]]);
    const now = Date.parse("2026-10-06T00:00:00Z");
    const schedules = [makeSchedule({ target, status: "paused" }), makeSchedule({ target })];
    expect(
      scheduledWorkspaceStates(
        [
          { serverId: "one", schedules, agents },
          { serverId: "two", schedules: [makeSchedule({ target, status: "completed" })], agents },
        ],
        now,
      ),
    ).toEqual(new Map([["one:workspace", "scheduled"]]));
    expect(
      scheduledWorkspaceStates(
        [
          {
            serverId: "one",
            agents,
            schedules: [
              makeSchedule(),
              makeSchedule({ target, status: "completed" }),
              makeSchedule({ target, expiresAt: "2026-10-05T00:00:00Z" }),
              makeSchedule({ target: { type: "agent", agentId: "missing" } }),
            ],
          },
        ],
        now,
      ),
    ).toEqual(new Map());
  });
});

it("shows Paused only when all remaining workspace schedules are paused", () => {
  const target = { type: "agent" as const, agentId: "agent" };
  const agents = new Map([["agent", { workspaceId: "workspace" }]]);
  const paused = makeSchedule({ target, status: "paused" });
  const active = makeSchedule({ target });
  const project = (schedules: ScheduleSummary[]) =>
    scheduledWorkspaceStates([{ serverId: "host", schedules, agents }], Date.now());
  expect(project([paused]).get("host:workspace")).toBe("paused");
  expect(project([active, paused]).get("host:workspace")).toBe("scheduled");
  expect(project([paused, active]).get("host:workspace")).toBe("scheduled");
  expect(project([]).size).toBe(0);
});

it("keeps schedule and standing identities until a state or standing value changes", () => {
  const target = { type: "agent" as const, agentId: "agent" };
  const project = (status: "active" | "paused") =>
    scheduledWorkspaceStates(
      [
        {
          serverId: "host",
          schedules: [makeSchedule({ target, status })],
          // A fresh agents Map per call stands in for an unrelated agent update.
          agents: new Map([["agent", { workspaceId: "workspace" }]]),
        },
      ],
      Date.now(),
    );
  const states = project("active");
  expect(reuseEqualScheduleStates(states, project("active"))).toBe(states);
  const paused = reuseEqualScheduleStates(states, project("paused"));
  expect(paused).not.toBe(states);
  expect(paused.get("host:workspace")).toBe("paused");
  expect(reuseEqualScheduleStates(states, new Map())).not.toBe(states);

  const scheduledEntry = { name: "scheduled" };
  const entries = new Map<string, { name: string; protected?: boolean }>([
    ["host:workspace", scheduledEntry],
    ["host:other", { name: "other" }],
  ]);
  const first = decorateStandingWorkspaces({ entries, scheduleStates: states });
  expect([...first.decorated]).toEqual([
    ["host:workspace", { name: "scheduled", standing: true }],
    ["host:other", { name: "other", standing: false }],
  ]);
  const unrelated = decorateStandingWorkspaces({
    entries: new Map(entries),
    scheduleStates: new Map(states),
    previous: first,
  });
  expect(unrelated.decorated).toBe(first.decorated);

  const unscheduled = decorateStandingWorkspaces({
    entries,
    scheduleStates: new Map(),
    previous: unrelated,
  });
  expect(unscheduled.decorated).not.toBe(first.decorated);
  expect(unscheduled.decorated.get("host:workspace")).toEqual({
    name: "scheduled",
    standing: false,
  });
  expect(unscheduled.decorated.get("host:other")).toBe(first.decorated.get("host:other"));

  const renamed = decorateStandingWorkspaces({
    entries: new Map([...entries, ["host:workspace", { name: "renamed" }]]),
    scheduleStates: states,
    previous: first,
  });
  expect(renamed.decorated.get("host:workspace")).toEqual({ name: "renamed", standing: true });
  expect(renamed.decorated.get("host:other")).toBe(first.decorated.get("host:other"));
});

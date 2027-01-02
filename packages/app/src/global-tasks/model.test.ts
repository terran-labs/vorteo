import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  buildGlobalGanttSwimlanes,
  buildWallboardColumns,
  collectGlobalTaskState,
  compositeTaskKey,
  inferHostTrust,
  type GlobalSessionSource,
} from "./model";

const NOW = Date.parse("2027-01-01T21:30:00.000Z");

function makeAgent(overrides: Partial<Agent> & { id: string; serverId: string }): Agent {
  const createdAt = new Date(NOW - 3_600_000);
  return {
    provider: "claude",
    status: "running",
    turn: { phase: "open" },
    createdAt,
    updatedAt: new Date(NOW - 60_000),
    lastUserMessageAt: createdAt,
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
    cwd: "/tmp/project",
    ...overrides,
  } as Agent;
}

describe("global tasks model (all 6 day-1 scaling & provenance guards)", () => {
  it("builds collision-free composite keys and classifies Host vs Dev trust provenance", () => {
    const task: AgentTaskItem = { id: "t-1", text: "Build", completed: false, source: "vorteo" };
    const k1 = compositeTaskKey("srv-host", "agent-a", task, 0);
    const k2 = compositeTaskKey("srv-dev", "agent-a", task, 0);
    expect(k1).toBe("srv-host:agent-a:vorteo:t-1");
    expect(k2).toBe("srv-dev:agent-a:vorteo:t-1");
    expect(k1).not.toBe(k2);

    expect(inferHostTrust("Mac Studio Host", "mac-studio.local")).toBe("host");
    expect(inferHostTrust("Vorteo Dev Container", "vorteo-dev")).toBe("dev");
  });

  it("defaults to managed tasks, preserves Vorto System visibility, tracks archived counts, and keeps Gantt swimlanes intra-thread", () => {
    const hostSession: GlobalSessionSource = {
      serverId: "srv-host",
      hostLabel: "Native Host",
      hostname: "studio.local",
      supportsArchive: true,
      supportsPagination: true,
      workspaces: new Map([
        [
          "ws-mira",
          {
            id: "ws-mira",
            projectId: "proj-mira",
            projectDisplayName: "Mira",
          },
        ],
        [
          "ws-sys",
          {
            id: "ws-sys",
            projectId: "proj-vorteo",
            projectDisplayName: "Vorteo System",
            projectSystem: { role: "system" },
          },
        ],
      ]),
      agents: new Map([
        [
          "coord-1",
          makeAgent({
            id: "coord-1",
            serverId: "srv-host",
            title: "Mira :: Pico Factory",
            workspaceId: "ws-mira",
            taskHistoryCounts: { completed: 180, archived: 12 },
            tasks: [
              {
                id: "t-1",
                text: "Dune Ceramic Rey Suit",
                completed: true,
                status: "completed",
                source: "vorteo",
                category: "Rey & Character",
                completedAt: "2027-01-01T21:25:00.000Z",
              },
              {
                id: "t-2",
                text: "Ephemeral provider micro-step",
                completed: false,
                status: "in_progress",
                source: "provider",
              },
              {
                id: "t-archived",
                text: "Old archived task",
                completed: true,
                status: "completed",
                source: "vorteo",
                archivedAt: "2027-01-01T20:00:00.000Z",
              },
            ],
          }),
        ],
        [
          "sys-1",
          makeAgent({
            id: "sys-1",
            serverId: "srv-host",
            title: "Vorteo :: Factory Monitor",
            workspaceId: "ws-sys",
            tasks: [
              {
                id: "t-1",
                text: "Global Tasks Bridge",
                completed: false,
                status: "in_progress",
                source: "vorteo",
                blockedBy: ["t-0"],
                linkedAgentId: "worker-9",
                startedAt: "2027-01-01T21:10:00.000Z",
                updatedAt: "2027-01-01T21:29:00.000Z",
              },
            ],
          }),
        ],
      ]),
      agentDetails: new Map(),
    };

    const devSession: GlobalSessionSource = {
      serverId: "srv-dev",
      hostLabel: "Dev Container",
      hostname: "dev-box",
      supportsArchive: true,
      supportsPagination: true,
      workspaces: new Map([
        ["ws-dev", { id: "ws-dev", projectId: "proj-mira", projectDisplayName: "Mira" }],
      ]),
      agents: new Map([
        [
          "dev-1",
          makeAgent({
            id: "dev-1",
            serverId: "srv-dev",
            title: "Dev Sandbox Worker",
            workspaceId: "ws-dev",
            tasks: [
              {
                id: "t-9",
                text: "Nexus Queue Benchmark",
                completed: false,
                status: "in_progress",
                source: "vorteo",
                metadata: { stage: "nexus_queued" },
              },
            ],
          }),
        ],
      ]),
      agentDetails: new Map(),
    };

    const managedState = collectGlobalTaskState([hostSession, devSession], NOW, "managed");

    // Guard 2: provider micro-step excluded in managed mode, archived excluded from active rows
    expect(managedState.rows.map((r) => r.task.id)).toEqual(["t-1", "t-1", "t-9"]);
    expect(managedState.archivedCount).toBe(12);
    expect(managedState.completedHistoryCount).toBe(180);
    expect(managedState.readyToValidateCount).toBe(1);

    // Guard 5: Vorto System stays visible with isSystemManaged = true
    const sysRow = managedState.rows.find((r) => r.agentId === "sys-1");
    expect(sysRow?.isSystemManaged).toBe(true);
    expect(sysRow?.linkedAgentId).toBe("worker-9");

    // Guard 6: Host vs Dev trust badge & multi-host flag
    const devRow = managedState.rows.find((r) => r.serverId === "srv-dev");
    expect(managedState.hasMultipleHosts).toBe(true);
    expect(devRow?.trust).toBe("dev");
    expect(devRow?.showHostBadge).toBe(true);

    // Guard 4: Gantt swimlanes strictly intra-thread (two different threads both with id "t-1" stay separate)
    const lanes = buildGlobalGanttSwimlanes(managedState.rows, [hostSession, devSession]);
    expect(lanes.map((lane) => lane.key).sort()).toEqual([
      "srv-dev:dev-1",
      "srv-host:coord-1",
      "srv-host:sys-1",
    ]);

    // Wallboard columns route Nexus Queued vs Coding cleanly
    const columns = buildWallboardColumns(managedState.rows);
    expect(columns.find((c) => c.key === "nexus_queued")?.rows.map((r) => r.task.id)).toEqual([
      "t-9",
    ]);
    expect(columns.find((c) => c.key === "coding")?.rows.map((r) => r.task.id)).toEqual(["t-1"]);

    // Switching to "all" sources reveals the provider micro-step
    const allState = collectGlobalTaskState([hostSession, devSession], NOW, "all");
    expect(allState.rows.some((r) => r.task.id === "t-2")).toBe(true);
  });
});

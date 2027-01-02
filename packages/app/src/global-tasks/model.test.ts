import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import type { Agent, SessionState } from "@/stores/session-store";
import { isAppChromePage } from "@/components/desktop-sidebar-layout";
import { isAllowedGltfResourceUrl } from "@/components/model-3d-url";
import {
  buildGlobalGanttSwimlanes,
  buildWallboardColumns,
  collectGlobalTaskState,
  compositeTaskKey,
  inferHostTrust,
  type GlobalSessionSource,
} from "./model";
import { createGlobalSessionSlicesSelector, selectPrimaryHostId } from "./use-global-tasks";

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
            projectSystem: { kind: "vorteo" },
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

  it("excludes validated/legacy completed tasks from active rows, prefers live agents, separates queued/blocked, and skips undated wire events", () => {
    const staleDetail = makeAgent({
      id: "coord-1",
      serverId: "srv-host",
      title: "Stale detail title",
      tasks: [
        {
          id: "stale-only",
          text: "Stale task",
          completed: false,
          status: "pending",
          source: "vorteo",
        },
      ],
    });
    const liveAgent = makeAgent({
      id: "coord-1",
      serverId: "srv-host",
      title: "Live title",
      tasks: [
        {
          id: "validated-done",
          text: "Already validated",
          completed: true,
          status: "completed",
          source: "vorteo",
          completedAt: new Date(NOW - 30 * 60_000).toISOString(),
          validatedAt: new Date(NOW - 10 * 60_000).toISOString(),
        },
        {
          id: "legacy-done",
          text: "Legacy done without completedAt",
          completed: true,
          status: "completed",
          source: "vorteo",
        },
        {
          id: "queued-1",
          text: "Pending task",
          completed: false,
          status: "pending",
          source: "vorteo",
        },
        {
          id: "coding-1",
          text: "Coding task (undated)",
          completed: false,
          status: "in_progress",
          source: "vorteo",
        },
        {
          id: "blocked-1",
          text: "Blocked task",
          completed: false,
          status: "blocked",
          source: "vorteo",
          updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
        },
      ],
    });

    const session: GlobalSessionSource = {
      serverId: "srv-host",
      hostLabel: "Native Host",
      hostname: "mac-studio.local",
      supportsArchive: true,
      supportsPagination: true,
      workspaces: new Map(),
      agents: new Map([["coord-1", liveAgent]]),
      agentDetails: new Map([["coord-1", staleDetail]]),
    };

    const state = collectGlobalTaskState([session], NOW, "managed");
    // Live agent won over stale agentDetails, and validated/legacy completed tasks moved to completedHistoryCount.
    expect(state.rows.map((r) => r.task.id).sort()).toEqual(["blocked-1", "coding-1", "queued-1"]);
    expect(state.completedHistoryCount).toBe(2);
    expect(state.stages.map((s) => s.kind).sort()).toEqual(["blocked", "coding", "queued"]);
    // Undated coding-1 must NOT emit a fabricated Factory Wire event from agent.updatedAt.
    expect(state.wireEvents).toEqual([]);
    // Blocked task is routed out of Coding into Review & Blocked on Wallboard.
    const cols = buildWallboardColumns(state.rows);
    expect(cols.find((c) => c.key === "coding")?.rows.map((r) => r.task.id)).not.toContain(
      "blocked-1",
    );
    expect(cols.find((c) => c.key === "releases_review")?.rows.map((r) => r.task.id)).toContain(
      "blocked-1",
    );
  });

  it("keeps /tasks chrome enabled, blocks external .gltf URLs, picks online native host, and ignores streaming text updates", () => {
    expect(isAppChromePage("/tasks")).toBe(true);

    const baseUrl = "https://host.ts.net/api/previews/versions/v1/files/";
    expect(isAllowedGltfResourceUrl("data:application/octet-stream;base64,AA==", baseUrl)).toBe(
      true,
    );
    expect(isAllowedGltfResourceUrl("blob:https://host.ts.net/abc", baseUrl)).toBe(true);
    expect(isAllowedGltfResourceUrl("textures/hull.png", baseUrl)).toBe(true);
    expect(isAllowedGltfResourceUrl("https://evil.example/steal.png", baseUrl)).toBe(false);
    expect(isAllowedGltfResourceUrl("../../other/secret.bin", baseUrl)).toBe(false);

    expect(
      selectPrimaryHostId(
        [
          {
            serverId: "srv-dev",
            hostLabel: "Vorteo Dev Container",
            hostname: "dev-docker",
            supportsArchive: true,
            supportsPagination: true,
            agents: new Map(),
            agentDetails: new Map(),
            workspaces: new Map(),
          },
          {
            serverId: "srv-native",
            hostLabel: "Mac Studio Host",
            hostname: "mac-studio",
            supportsArchive: true,
            supportsPagination: true,
            agents: new Map(),
            agentDetails: new Map(),
            workspaces: new Map(),
          },
        ],
        [],
        () => true,
      ),
    ).toBe("srv-native");

    // Streaming text into a session mutates agentStreamTail without changing agents/workspaces:
    // the slice selector must return the exact same cached array reference (no recomputation).
    const selector = createGlobalSessionSlicesSelector();
    const agents = new Map<string, Agent>();
    const agentDetails = new Map<string, Agent>();
    const workspaces = new Map();
    const serverInfo = null;
    const baseSession = {
      agents,
      agentDetails,
      workspaces,
      serverInfo,
      hasHydratedAgents: true,
      agentStreamTail: new Map([["a1", [{ kind: "assistant_message", text: "chunk 1" }]]]),
    } as unknown as SessionState;

    const first = selector({ sessions: { "srv-1": baseSession } });
    const afterStream = selector({
      sessions: {
        "srv-1": {
          ...baseSession,
          agentStreamTail: new Map([
            ["a1", [{ kind: "assistant_message", text: "chunk 1 + chunk 2" }]],
          ]),
        } as unknown as SessionState,
      },
    });
    expect(afterStream).toBe(first);
  });
});

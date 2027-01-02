import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  mergeSummaryAgentDetail,
  normalizeAgentSnapshot,
  projectAgentSnapshot,
} from "./agent-snapshots";
import { checklistProgress } from "@/task-checklist/progress";

function createSnapshot(
  input: Partial<Omit<AgentSnapshotPayload, "labels">> & {
    labels?: Record<string, unknown>;
  } = {},
): AgentSnapshotPayload {
  return {
    id: input.id ?? "agent-1",
    provider: input.provider ?? "codex",
    cwd: input.cwd ?? "/repo",
    model: input.model ?? null,
    createdAt: input.createdAt ?? "2026-04-20T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-04-20T00:01:00.000Z",
    lastUserMessageAt: input.lastUserMessageAt ?? null,
    status: input.status ?? "idle",
    activeTurn: input.activeTurn,
    capabilities: input.capabilities ?? {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: input.currentModeId ?? null,
    availableModes: input.availableModes ?? [],
    pendingPermissions: input.pendingPermissions ?? [],
    persistence: input.persistence ?? null,
    title: input.title ?? null,
    labels: (input.labels ?? {}) as AgentSnapshotPayload["labels"],
    ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
    ...(input.taskHistoryCounts !== undefined
      ? { taskHistoryCounts: input.taskHistoryCounts }
      : {}),
  };
}

describe("normalizeAgentSnapshot", () => {
  it("retains unavailable-provider history state and clears it for a live replacement", () => {
    const unavailable = normalizeAgentSnapshot(
      { ...createSnapshot(), providerUnavailable: true },
      "server-1",
    );
    expect(unavailable.providerUnavailable).toBe(true);
    expect(projectAgentSnapshot(unavailable).providerUnavailable).toBe(true);
    const replacement = normalizeAgentSnapshot(createSnapshot(), "server-1");
    expect(replacement.providerUnavailable).toBeUndefined();
  });
  it("never offers file Rewind for a thread brought in from a folder, held or lifted", () => {
    const capabilities = { ...createSnapshot().capabilities, supportsRewindFiles: true };
    const ordinary = normalizeAgentSnapshot(createSnapshot({ capabilities }), "server-1");
    expect(ordinary.capabilities.supportsRewindFiles).toBe(true);
    for (const importHold of [
      { since: "2026-12-10T00:00:00.000Z" },
      { since: "2026-12-10T00:00:00.000Z", liftedAt: "2026-12-11T00:00:00.000Z" },
    ]) {
      const imported = normalizeAgentSnapshot(
        { ...createSnapshot({ capabilities }), importHold },
        "server-1",
      );
      expect(imported.capabilities.supportsRewindFiles).toBe(false);
    }
  });
  it("keeps the hosted flag through the snapshot boundary and leaves it out for local agents", () => {
    const hosted = normalizeAgentSnapshot({ ...createSnapshot(), hosted: true }, "server-1");
    expect(hosted.hosted).toBe(true);
    expect(projectAgentSnapshot(hosted).hosted).toBe(true);
    const local = normalizeAgentSnapshot(createSnapshot(), "server-1");
    expect(local.hosted).toBeUndefined();
    expect("hosted" in projectAgentSnapshot(local)).toBe(false);
  });

  it("round-trips defaultModelId through the snapshot boundary and omits it when absent", () => {
    const withDefault = normalizeAgentSnapshot(
      { ...createSnapshot({ model: "gpt-5.2" }), defaultModelId: "gpt-5.2" },
      "server-1",
    );
    expect(withDefault.defaultModelId).toBe("gpt-5.2");
    expect(projectAgentSnapshot(withDefault).defaultModelId).toBe("gpt-5.2");

    const withoutDefault = normalizeAgentSnapshot(createSnapshot({ model: "gpt-5.2" }), "server-1");
    expect(withoutDefault.defaultModelId).toBeUndefined();
    expect("defaultModelId" in projectAgentSnapshot(withoutDefault)).toBe(false);
  });

  it("round-trips identified active turns through the canonical snapshot boundary", () => {
    const snapshot = createSnapshot({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: "2026-07-31T12:00:00.000Z" },
    });

    expect(projectAgentSnapshot(normalizeAgentSnapshot(snapshot, "server-1"))).toMatchObject({
      status: "running",
      activeTurn: snapshot.activeTurn,
    });
  });

  it("normalizes identified and legacy active turns at the snapshot boundary", () => {
    const startedAt = "2026-07-31T12:00:00.000Z";
    expect(
      normalizeAgentSnapshot(
        createSnapshot({
          status: "running",
          activeTurn: { turnId: "turn-1", startedAt },
        }),
        "server-1",
      ).turn,
    ).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date(startedAt),
      cancellationRequestId: null,
    });

    expect(
      normalizeAgentSnapshot(
        createSnapshot({ status: "running", lastUserMessageAt: startedAt }),
        "server-1",
      ).turn,
    ).toEqual({
      phase: "open",
      turnId: null,
      startedAt: new Date(startedAt),
      cancellationRequestId: null,
    });
  });

  it("derives parentAgentId from the parent label while preserving labels", () => {
    const labels = {
      [PARENT_AGENT_ID_LABEL]: "parent-1",
      "custom.label": "still-here",
    };

    const agent = normalizeAgentSnapshot(createSnapshot({ labels }), "server-1");

    expect(agent.parentAgentId).toBe("parent-1");
    expect(agent.labels).toEqual(labels);
  });

  it("trims whitespace around the parent label", () => {
    const agent = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: "  parent-1 \n" } }),
      "server-1",
    );

    expect(agent.parentAgentId).toBe("parent-1");
  });

  it("maps missing, empty, and non-string parent labels to null", () => {
    const missing = normalizeAgentSnapshot(createSnapshot(), "server-1");
    const empty = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: "   " } }),
      "server-1",
    );
    const nonString = normalizeAgentSnapshot(
      createSnapshot({ labels: { [PARENT_AGENT_ID_LABEL]: 42 } }),
      "server-1",
    );

    expect(missing.parentAgentId).toBeNull();
    expect(empty.parentAgentId).toBeNull();
    expect(nonString.parentAgentId).toBeNull();
  });

  it("keeps completed tasks, checks, and n/m progress identical across full and summary updates", () => {
    const full = normalizeAgentSnapshot(
      createSnapshot({
        tasks: [
          {
            id: "t-1",
            text: "Active task",
            completed: false,
            status: "in_progress",
            source: "vorteo",
            description: "Full description",
            checks: [{ text: "Passes", done: true }],
          },
          {
            id: "t-done",
            text: "Validated done",
            completed: true,
            status: "completed",
            source: "vorteo",
            completedAt: "2027-01-01T01:00:00.000Z",
            validatedAt: "2027-01-01T02:00:00.000Z",
          },
          {
            id: "t-arch",
            text: "Archived done",
            completed: true,
            status: "completed",
            source: "vorteo",
            completedAt: "2027-01-01T00:10:00.000Z",
            validatedAt: "2027-01-01T00:20:00.000Z",
            archivedAt: "2027-01-01T00:30:00.000Z",
          },
        ],
      }),
      "server-1",
    );
    const summaryIncoming = normalizeAgentSnapshot(
      createSnapshot({
        tasks: [
          {
            id: "t-1",
            text: "Active task",
            completed: false,
            status: "in_progress",
            source: "vorteo",
            checks: [{ text: "Passes", done: true }],
          },
          {
            id: "t-done",
            text: "Validated done",
            completed: true,
            status: "completed",
            source: "vorteo",
            completedAt: "2027-01-01T01:00:00.000Z",
            validatedAt: "2027-01-01T02:00:00.000Z",
          },
        ],
        taskHistoryCounts: { completed: 0, archived: 1 },
      }),
      "server-1",
      { summary: true },
    );

    // n/m progress before and after full load is identical (archived excluded from both).
    expect(checklistProgress(summaryIncoming.tasks ?? [])).toEqual(
      checklistProgress(full.tasks ?? []),
    );
    expect(checklistProgress(summaryIncoming.tasks ?? [])).toEqual({
      completed: 1,
      total: 2,
      active: 1,
      blocked: 0,
      credit: 1,
    });

    // A live summary update after full load preserves completed tasks, checks, and heavy fields.
    const merged = mergeSummaryAgentDetail(full, summaryIncoming, false);
    expect(merged.tasks?.map((t) => t.id)).toEqual(["t-1", "t-done"]);
    expect(merged.tasks?.[0]?.checks).toEqual([{ text: "Passes", done: true }]);
    expect(merged.tasks?.[0]?.description).toBe("Full description");
    expect(merged.taskHistoryCounts).toEqual({ completed: 0, archived: 1 });
    expect(projectAgentSnapshot(merged).taskHistoryCounts).toEqual({ completed: 0, archived: 1 });
  });
});

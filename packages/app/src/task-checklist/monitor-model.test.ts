import { describe, expect, it } from "vitest";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import {
  buildPipelineColumns,
  CATEGORY_ALL_KEY,
  computeTaskTiming,
  countNeedsOwnerEyes,
  deriveTaskStage,
  evaluateTaskTelemetry,
  extractLinkedAgentId,
  extractTaskLinks,
  filterTasksByCategory,
  formatCompactDuration,
  groupActiveTasksByCategory,
  groupCompletedHistory,
  isReadyToValidateTask,
  needsOwnerEyes,
  summarizeTaskCategories,
  type LinkedAgentSnapshot,
} from "./monitor-model";
import { buildWaterfallModel } from "./waterfall-model";

const NOW = Date.parse("2027-01-02T16:00:00Z");

function makeTask(overrides: Partial<AgentTaskItem>): AgentTaskItem {
  return {
    id: "t1",
    text: "Sample task",
    source: "vorteo",
    status: "pending",
    completed: false,
    ...overrides,
  };
}

describe("monitor-model", () => {
  it("computes elapsed/idle timers with 30m amber and 60m red thresholds", () => {
    const normal = computeTaskTiming(
      makeTask({
        status: "in_progress",
        startedAt: new Date(NOW - 42 * 60_000).toISOString(),
        updatedAt: new Date(NOW - 18 * 60_000).toISOString(),
      }),
      NOW,
    );
    expect(normal).toMatchObject({ severity: "normal", label: "42m · 18m idle" });

    const amber = computeTaskTiming(
      makeTask({
        status: "in_progress",
        startedAt: new Date(NOW - 72 * 60_000).toISOString(),
        updatedAt: new Date(NOW - 35 * 60_000).toISOString(),
      }),
      NOW,
    );
    expect(amber).toMatchObject({ severity: "amber", label: "1h 12m · 35m idle" });

    const red = computeTaskTiming(
      makeTask({
        status: "in_progress",
        startedAt: new Date(NOW - 95 * 60_000).toISOString(),
        updatedAt: new Date(NOW - 65 * 60_000).toISOString(),
      }),
      NOW,
    );
    expect(red).toMatchObject({ severity: "red", label: "1h 35m · 1h 5m idle" });
    expect(formatCompactDuration(20_000)).toBe("<1m");
  });

  it("derives stage pills from metadata and live state", () => {
    expect(
      deriveTaskStage(makeTask({ status: "in_progress", metadata: { stage: "nexus_queued" } }), {
        awaitingOwnerAnswer: false,
        isReadyToValidate: false,
      })?.label,
    ).toBe("Nexus Queued");

    expect(
      deriveTaskStage(makeTask({ status: "in_progress", activeForm: "Waiting on Nexus sweep" }), {
        awaitingOwnerAnswer: false,
        isReadyToValidate: false,
      })?.label,
    ).toBe("Nexus Running");

    expect(
      deriveTaskStage(makeTask({ status: "pending" }), {
        awaitingOwnerAnswer: true,
        isReadyToValidate: false,
      })?.label,
    ).toBe("Needs Owner");

    expect(
      deriveTaskStage(
        makeTask({
          status: "completed",
          completed: true,
          completedAt: new Date(NOW).toISOString(),
        }),
        {
          awaitingOwnerAnswer: false,
          isReadyToValidate: true,
        },
      )?.label,
    ).toBe("Live in Preview");
  });

  it("separates newly completed tasks for validation from legacy and validated history", () => {
    const newlyDone = makeTask({
      id: "new-done",
      status: "completed",
      completed: true,
      completedAt: new Date(NOW - 10 * 60_000).toISOString(),
    });
    const validatedToday = makeTask({
      id: "val-today",
      status: "completed",
      completed: true,
      completedAt: new Date(NOW - 60 * 60_000).toISOString(),
      validatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    });
    const legacyUndated = makeTask({
      id: "legacy",
      status: "completed",
      completed: true,
    });
    const oldValidated = makeTask({
      id: "old-val",
      status: "completed",
      completed: true,
      completedAt: "2026-12-20T12:00:00Z",
      validatedAt: "2026-12-20T13:00:00Z",
    });

    expect(isReadyToValidateTask(newlyDone)).toBe(true);
    expect(isReadyToValidateTask(validatedToday)).toBe(false);
    expect(isReadyToValidateTask(legacyUndated)).toBe(false);

    const history = groupCompletedHistory([validatedToday, legacyUndated, oldValidated], NOW);
    expect(history.today.map((task) => task.id)).toEqual(["val-today"]);
    expect(history.earlier.map((task) => task.id)).toEqual(["legacy", "old-val"]);
  });

  it("extracts linked agent IDs and flags drift when an in-progress task's thread goes idle or errors", () => {
    const uuid = "4d899dad-9c50-4004-b24c-fe1780b5922a";
    expect(extractLinkedAgentId(makeTask({ metadata: { agentId: uuid } }))).toBe(uuid);
    expect(extractLinkedAgentId(makeTask({ metadata: { agent: uuid } }))).toBe(uuid);

    const activeTask = makeTask({
      status: "in_progress",
      startedAt: new Date(NOW - 20 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 10 * 60_000).toISOString(),
      metadata: { agentId: uuid },
    });
    const idleAgent: LinkedAgentSnapshot = {
      agentId: uuid,
      title: "Worker",
      providerLabel: "Codex 2",
      status: "idle",
      contextPct: 48,
      createdAtMs: NOW - 20 * 60_000,
      lastActivityAtMs: NOW - 8 * 60_000,
    };
    const runningAgent: LinkedAgentSnapshot = { ...idleAgent, status: "running" };
    const erroredAgent: LinkedAgentSnapshot = { ...idleAgent, status: "error" };

    expect(evaluateTaskTelemetry(activeTask, idleAgent, NOW)?.hasDrift).toBe(true);
    expect(evaluateTaskTelemetry(activeTask, runningAgent, NOW)?.hasDrift).toBe(false);
    expect(evaluateTaskTelemetry(activeTask, erroredAgent, NOW)?.hasDrift).toBe(true);
  });
});

describe("waterfall-model", () => {
  it("computes normalized bars, dependency edges, critical path, and ETAs", () => {
    const tasks: AgentTaskItem[] = [
      makeTask({
        id: "prep",
        text: "Prep schema",
        status: "completed",
        completed: true,
        startedAt: new Date(NOW - 60 * 60_000).toISOString(),
        completedAt: new Date(NOW - 30 * 60_000).toISOString(),
      }),
      makeTask({
        id: "build",
        text: "Build UI",
        status: "in_progress",
        blockedBy: ["prep"],
        startedAt: new Date(NOW - 30 * 60_000).toISOString(),
        progress: 50,
      }),
      makeTask({
        id: "verify",
        text: "Verify preview",
        status: "pending",
        blockedBy: ["build"],
        metadata: { etaAt: new Date(NOW + 90 * 60_000).toISOString() },
      }),
      makeTask({
        id: "side",
        text: "Short side task",
        status: "completed",
        completed: true,
        startedAt: new Date(NOW - 10 * 60_000).toISOString(),
        completedAt: new Date(NOW - 5 * 60_000).toISOString(),
      }),
    ];

    const model = buildWaterfallModel(tasks, new Map(), new Set(), NOW);
    expect(model.rows).toHaveLength(4);
    expect(model.edges).toHaveLength(2);
    expect(model.criticalIds.has("vorteo:prep")).toBe(true);
    expect(model.criticalIds.has("vorteo:build")).toBe(true);
    expect(model.criticalIds.has("vorteo:verify")).toBe(true);
    expect(model.criticalIds.has("vorteo:side")).toBe(false);
    expect(model.rows[1].etaSource).toBe("progress");
    expect(model.rows[1].etaLabel).toMatch(/^est\. /);
    expect(model.rows[2].etaSource).toBe("explicit");
    expect(model.rows[2].etaLabel).toMatch(/^ETA /);
    expect(model.nowFrac).toBeGreaterThan(0);
    expect(model.nowFrac).toBeLessThan(1);
  });

  it("never invents stage-constant ETAs or fake start times and separates same-ID vorteo vs provider rows", () => {
    const tasks: AgentTaskItem[] = [
      makeTask({ id: "1", text: "Undated active task", status: "in_progress" }),
      makeTask({
        id: "2",
        text: "Pending with no ETA",
        status: "pending",
        createdAt: new Date(NOW - 5 * 60_000).toISOString(),
      }),
      {
        id: "1",
        text: "Provider task sharing ID 1",
        source: "provider",
        status: "in_progress",
        completed: false,
      },
    ];
    const model = buildWaterfallModel(tasks, new Map(), new Set(), NOW);
    expect(model.rows.map((r) => r.id)).toEqual(["vorteo:1", "vorteo:2", "provider:1"]);
    // Undated task has no fabricated start bar and no invented ETA.
    expect(model.rows[0].hasRealStart).toBe(false);
    expect(model.rows[0].startMs).toBeNull();
    expect(model.rows[0].etaMs).toBeNull();
    expect(model.rows[0].etaLabel).toBeNull();
    // Pending task with createdAt has a real start, but no invented stage-constant ETA.
    expect(model.rows[1].hasRealStart).toBe(true);
    expect(model.rows[1].etaMs).toBeNull();
    expect(model.rows[1].etaLabel).toBeNull();
  });
});

describe("command bridge categories, links, pipeline, and Needs My Eyes", () => {
  it("summarizes agent-curated categories with spinning, ready-to-validate, and stall counts", () => {
    const tasks: AgentTaskItem[] = [
      makeTask({
        id: "rel-1",
        text: "Cut beta",
        category: "Releases & Trains",
        status: "in_progress",
        startedAt: new Date(NOW - 75 * 60_000).toISOString(),
        updatedAt: new Date(NOW - 65 * 60_000).toISOString(),
      }),
      makeTask({
        id: "prev-1",
        text: "Roll NYE13b preview",
        category: "Local Previews",
        status: "completed",
        completed: true,
        completedAt: new Date(NOW - 5 * 60_000).toISOString(),
      }),
      makeTask({
        id: "misc-1",
        text: "Uncategorized chore",
        status: "pending",
      }),
    ];

    const summary = summarizeTaskCategories(tasks, new Map(), NOW);
    expect(summary.map((item) => item.label)).toEqual([
      "All",
      "Local Previews",
      "Releases & Trains",
      "Other",
    ]);
    expect(summary[0]).toMatchObject({
      key: CATEGORY_ALL_KEY,
      total: 3,
      spinning: 1,
      readyToValidate: 1,
      stallSeverity: "red",
    });
    expect(summary[2]).toMatchObject({
      label: "Releases & Trains",
      spinning: 1,
      stallSeverity: "red",
    });
    expect(filterTasksByCategory(tasks, "Local Previews").map((t) => t.id)).toEqual(["prev-1"]);
    expect(groupActiveTasksByCategory([tasks[0], tasks[2]], new Map(), NOW)).toHaveLength(2);
  });

  it("extracts replace-in-place links, latestMedia, beforeUrl, pipeline columns, and Needs My Eyes", () => {
    const rich = makeTask({
      id: "veh-1",
      text: "Cyber fender polish",
      status: "completed",
      completed: true,
      completedAt: new Date(NOW - 4 * 60_000).toISOString(),
      metadata: {
        issue: {
          url: "https://github.com/org/repo/issues/373",
          number: 373,
          title: "Venturi fender",
          state: "open",
          labels: ["visual"],
        },
        pr: "https://github.com/org/repo/pull/2106",
        previewUrl: "https://preview.example.ts.net/vehicle-lab",
        latestMedia: {
          url: "https://preview.example.ts.net/after.png",
          beforeUrl: "https://preview.example.ts.net/before.png",
          caption: "Fender comparison",
        },
      },
    });
    const links = extractTaskLinks(rich);
    expect(links.issue).toMatchObject({ label: "#373", state: "open", labels: ["visual"] });
    expect(links.pr).toMatchObject({ label: "PR #2106" });
    expect(links.previewUrl).toBe("https://preview.example.ts.net/vehicle-lab");
    expect(links.latestMedia).toMatchObject({
      url: "https://preview.example.ts.net/after.png",
      beforeUrl: "https://preview.example.ts.net/before.png",
      kind: "image",
    });

    const quietCoding = makeTask({
      id: "code-1",
      text: "Active fresh coding",
      status: "in_progress",
      startedAt: new Date(NOW - 5 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 2 * 60_000).toISOString(),
    });
    const stalled = makeTask({
      id: "stall-1",
      text: "Stuck build",
      status: "in_progress",
      startedAt: new Date(NOW - 50 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 40 * 60_000).toISOString(),
    });

    expect(needsOwnerEyes(rich, { awaitingOwnerAnswer: false, nowMs: NOW })).toBe(true);
    expect(needsOwnerEyes(quietCoding, { awaitingOwnerAnswer: false, nowMs: NOW })).toBe(false);
    expect(needsOwnerEyes(stalled, { awaitingOwnerAnswer: false, nowMs: NOW })).toBe(true);
    expect(countNeedsOwnerEyes([rich, quietCoding, stalled], new Set(), new Map(), NOW)).toBe(2);

    const columns = buildPipelineColumns([rich, quietCoding], new Set());
    expect(columns.map((column) => column.key)).toEqual(["ready_to_validate", "coding"]);

    const archived = makeTask({
      id: "arch-1",
      text: "Archived preview",
      category: "Local Previews",
      status: "completed",
      completed: true,
      completedAt: new Date(NOW - 10 * 60_000).toISOString(),
      archivedAt: new Date(NOW - 2 * 60_000).toISOString(),
    });
    expect(isReadyToValidateTask(archived)).toBe(false);
    expect(needsOwnerEyes(archived, { awaitingOwnerAnswer: false, nowMs: NOW })).toBe(false);
    expect(summarizeTaskCategories([archived], new Map(), NOW)).toEqual([]);
  });
});

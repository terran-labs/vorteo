import { describe, expect, it, vi } from "vitest";
import { GraphRunDetailSchema, GraphRunSummarySchema } from "@getpaseo/protocol/graph-runs";

import { graphSchema, type SavedGraph } from "../graph/schema.js";
import type { Move, RunStart } from "../record/moves.js";
import type { RunService } from "../service.js";
import { openRunFeed } from "./run-feed.js";
import { damagedRun, detailOfRun, NOTHING_LIVE, summaryOfRun } from "./run-view.js";

const GRAPH: SavedGraph = graphSchema.parse({
  format: 1,
  id: "factory-issue",
  version: 1,
  name: "Factory issue",
  changesFiles: true,
  spendingLimitTokens: null,
  items: [
    {
      kind: "step",
      name: "Build",
      brief: "Make the change.",
      doer: { by: "agent-profile", profile: "Worker", otherAccountThan: null, oneAtATime: false },
      outcomes: [],
      again: [],
      gives: [],
      timeLimitMinutes: null,
    },
  ],
});

const SERVICE_START: RunStart = {
  format: 1,
  runId: "run-service-1",
  startedAt: "2026-12-26T00:00:00.000Z",
  request: "Issue #42",
  directory: "/repo",
  fromCommit: null,
  startedBy: { kind: "service", service: "lean-factory" },
  inner: null,
  graph: { id: GRAPH.id, version: GRAPH.version },
  spendingLimitTokens: null,
};

describe("run-view and run-feed for service-owned threadless runs", () => {
  it("omits startedByAgentId and matches protocol schemas across summary, detail, and damaged views", () => {
    const moves: Move[] = [
      {
        n: 1,
        at: "2026-12-26T00:00:01.000Z",
        move: "about-to-start",
        ticket: { place: "0", try: 1, attempt: 1 },
      },
      {
        n: 2,
        at: "2026-12-26T00:00:02.000Z",
        move: "stop-pressed",
        by: { kind: "service", service: "lean-factory" },
      },
      {
        n: 3,
        at: "2026-12-26T00:00:03.000Z",
        move: "closed",
        ticket: { place: "0", try: 1, attempt: 1 },
        why: "stop",
      },
      {
        n: 4,
        at: "2026-12-26T00:00:04.000Z",
        move: "stop-made",
        ticket: { place: "0", try: 1, attempt: 1 },
      },
      { n: 5, at: "2026-12-26T00:00:05.000Z", move: "ended", end: "Stopped" },
    ];

    const summary = summaryOfRun({ graph: GRAPH, start: SERVICE_START, moves, live: NOTHING_LIVE });
    expect(GraphRunSummarySchema.parse(summary)).toEqual(summary);
    expect(summary.startedByAgentId).toBeUndefined();
    expect(summary.stoppedBy).toBe("service");
    expect(summary.state).toBe("ended");

    const detail = detailOfRun({ graph: GRAPH, start: SERVICE_START, moves, live: NOTHING_LIVE });
    expect(GraphRunDetailSchema.parse(detail)).toEqual(detail);
    expect(detail.startedByAgentId).toBeUndefined();

    const damaged = damagedRun({ runId: SERVICE_START.runId, start: SERVICE_START }, "bad-line");
    expect(GraphRunSummarySchema.parse(damaged)).toEqual(damaged);
    expect(damaged.startedByAgentId).toBeUndefined();
    expect(damaged.state).toBe("damaged");
  });

  it("publishes valid summaries for threadless service runs through openRunFeed", async () => {
    vi.useFakeTimers();
    try {
      let notify: ((runId: string) => void) | null = null;
      const published: unknown[] = [];
      const errors: unknown[] = [];
      const summary = summaryOfRun({
        graph: GRAPH,
        start: SERVICE_START,
        moves: [],
        live: NOTHING_LIVE,
      });
      const runs: Pick<RunService, "onChange" | "summarizeRun"> = {
        onChange(listener) {
          notify = listener;
          return () => {
            notify = null;
          };
        },
        summarizeRun: async (runId) => (runId === SERVICE_START.runId ? summary : null),
      };

      const close = openRunFeed({
        runs,
        publish: (item) => published.push(item),
        onProblem: (_runId, error) => errors.push(error),
      });
      notify?.(SERVICE_START.runId);
      await vi.advanceTimersByTimeAsync(200);
      close();

      expect(errors).toEqual([]);
      expect(published).toHaveLength(1);
      expect(GraphRunSummarySchema.parse(published[0])).toEqual(summary);
    } finally {
      vi.useRealTimers();
    }
  });
});

import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";

import type { RunService } from "../service.js";

export interface RunFeedOptions {
  runs: Pick<RunService, "onChange" | "summarizeRun">;
  publish(run: GraphRunSummary): void;
  onProblem(runId: string, error: unknown): void;
}

/** One start writes several moves within a moment. They are told as one change. */
const GATHER_MS = 150;

/** Tells apps about runs that changed. Returns a way to end it. */
export function openRunFeed({ runs, publish, onProblem }: RunFeedOptions): () => void {
  const gathering = new Map<string, NodeJS.Timeout>();

  async function tell(runId: string): Promise<void> {
    try {
      const run = await runs.summarizeRun(runId);
      if (run) publish(run);
    } catch (error) {
      onProblem(runId, error);
    }
  }

  const unsubscribe = runs.onChange((runId) => {
    if (gathering.has(runId)) return;
    const timer = setTimeout(() => {
      gathering.delete(runId);
      void tell(runId);
    }, GATHER_MS);
    timer.unref();
    gathering.set(runId, timer);
  });

  return () => {
    unsubscribe();
    for (const timer of gathering.values()) clearTimeout(timer);
    gathering.clear();
  };
}

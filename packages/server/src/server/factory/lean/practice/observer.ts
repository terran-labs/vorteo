import path from "node:path";
import type { Logger } from "pino";
import type { GraphStore } from "../../../runs/graph/store.js";
import type { PracticeReport } from "../../../runs/practice/report.js";
import { createPracticeRecorder, type PracticeRecorder } from "../../../runs/practice/recorder.js";
import type { MergeIntent } from "../merge-gate.js";
import type { LeanPass } from "../service.js";
import { createGraphBindings } from "./binding.js";
import { FACTORY_RULES } from "./rules.js";
import { takeMergeSighting, takePassSighting, type Sighting } from "./sighting.js";

/**
 * Looks on while Factory works. Both calls copy what they need, return at once and have no answer,
 * so nothing here can change or hold up what Factory does next.
 */
export interface PracticeObserver {
  sawPass(pass: LeanPass & { issue: number }): void;
  sawMerge(merge: {
    issue: number;
    head: string;
    intents: Readonly<Record<string, MergeIntent>>;
  }): void;
}

export interface FactoryPracticeOptions {
  home: string;
  graphs: Pick<GraphStore, "load">;
  now(): Date;
  logger: Pick<Logger, "warn">;
}

export function createFactoryPractice({ home, graphs, now, logger }: FactoryPracticeOptions) {
  const loadGraph = (id: string, version: number) => graphs.load(id, version);
  const bindings = createGraphBindings({ home, loadGraph });
  /** Kept as long as the daemon runs, since only one may write a project's log. */
  const recorders = new Map<string, PracticeRecorder<Sighting>>();

  function recorderFor(projectId: string, repository: string): PracticeRecorder<Sighting> {
    // It names a directory, so it may hold no separator and be no ".." either.
    if (!/^\w[\w.-]*$/u.test(projectId)) throw new Error("Invalid project identifier.");
    const key = JSON.stringify([projectId, repository]);
    const known = recorders.get(key);
    if (known) return known;
    const recorder = createPracticeRecorder({
      directory: path.join(home, "graph-practice", projectId),
      repository,
      rules: FACTORY_RULES,
      async graph() {
        const verdict = await bindings.read({ projectId, repository });
        return verdict.kind === "practice" ? verdict.binding.graph : null;
      },
      loadGraph,
      now,
      onProblem: (err) => logger.warn({ err, projectId }, "Practice mode missed something"),
    });
    recorders.set(key, recorder);
    return recorder;
  }

  function observe(projectId: string, repository: string): PracticeObserver {
    const recorder = recorderFor(projectId, repository);
    function look(take: (at: string) => Sighting): void {
      try {
        recorder.see(take(now().toISOString()));
      } catch (err) {
        logger.warn({ err, projectId }, "Practice mode could not look at an issue");
      }
    }
    return {
      sawPass({ issue, facts, ledger, stages, context: { here, config } }) {
        const sensitivePaths = config?.sensitivePaths ?? [];
        look((at) => takePassSighting({ issue, here, facts, ledger, stages, sensitivePaths, at }));
      },
      sawMerge: (merge) => look((at) => takeMergeSighting({ ...merge, at })),
    };
  }

  return {
    /** Nobody looks on unless the project is bound to a graph when its Factory starts. */
    async observerFor(
      projectId: string,
      repository: string,
    ): Promise<PracticeObserver | undefined> {
      try {
        const verdict = await bindings.read({ projectId, repository });
        if (verdict.kind === "practice") return observe(projectId, repository);
        if (verdict.kind === "refused")
          logger.warn({ projectId, reason: verdict.reason }, "Practice mode stays off");
      } catch (err) {
        logger.warn({ err, projectId }, "Practice mode stays off");
      }
      return undefined;
    },
    async report(projectId: string, repository: string): Promise<PracticeReport> {
      return recorderFor(projectId, repository).report();
    },
  };
}

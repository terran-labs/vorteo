import path from "node:path";
import type { Logger } from "pino";
import type { GraphStore } from "../../../runs/graph/store.js";
import type { PracticeReport } from "../../../runs/practice/report.js";
import { createPracticeRecorder, type PracticeRecorder } from "../../../runs/practice/recorder.js";
import { createGraphBindings, type BindingVerdict } from "./binding.js";
import { FACTORY_RULES } from "./rules.js";
import type { Sighting } from "./sighting.js";

/**
 * Looks on while Factory works. It is given a way to take a copy of what Factory has in front of
 * it, never the things themselves. It returns at once and has no answer, so nothing here can
 * change or hold up what Factory does next.
 */
export interface PracticeObserver {
  look(take: (at: string) => Sighting): void;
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
      async chosen() {
        const verdict = await bindings.read({ projectId, repository });
        return verdict.kind === "practice" ? verdict.binding : null;
      },
      loadGraph,
      now,
      onProblem: (err) => logger.warn({ err, projectId }, "Practice mode missed something"),
    });
    recorders.set(key, recorder);
    return recorder;
  }

  /** A reading that fails, or takes too long, leaves practice mode off and Factory as it is. */
  async function verdictOn(projectId: string, repository: string): Promise<BindingVerdict> {
    try {
      return await bindings.read({ projectId, repository });
    } catch (error) {
      return { kind: "refused", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    /** Nobody looks on unless the project is bound to a graph when its Factory starts. */
    async observerFor(
      projectId: string,
      repository: string,
    ): Promise<PracticeObserver | undefined> {
      try {
        const recorder = recorderFor(projectId, repository);
        const verdict = await verdictOn(projectId, repository);
        if (verdict.kind === "practice")
          return {
            look(take) {
              try {
                recorder.see(take(now().toISOString()));
              } catch (err) {
                logger.warn({ err, projectId }, "Practice mode could not look at an issue");
              }
            },
          };
        // Factory goes on with nobody looking, so what an open issue does next is not known.
        recorder.lookAway();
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

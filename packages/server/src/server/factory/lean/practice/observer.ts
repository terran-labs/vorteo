import path from "node:path";
import type { Logger } from "pino";
import type { GraphStore } from "../../../runs/graph/store.js";
import type { PracticeReport } from "../../../runs/practice/report.js";
import { createPracticeRecorder, type PracticeRecorder } from "../../../runs/practice/recorder.js";
import {
  createGraphBindings,
  type BindingVerdict,
  type BoundProject,
  type GraphBinding,
} from "./binding.js";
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
  /** Projects somebody looks on at. Only spares the copies: the recorder asks the file each time. */
  const on = new Set<string>();
  const listeners = new Set<(projectId: string) => void>();

  function changed(projectId: string): void {
    for (const listener of listeners) {
      try {
        listener(projectId);
      } catch (err) {
        logger.warn({ err, projectId }, "A change to practice mode could not be told");
      }
    }
  }

  function recorderFor({ projectId, repository }: BoundProject): PracticeRecorder<Sighting> {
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
      onWritten: () => changed(projectId),
      onProblem: (err) => logger.warn({ err, projectId }, "Practice mode missed something"),
    });
    recorders.set(key, recorder);
    return recorder;
  }

  function observe(project: BoundProject): PracticeObserver {
    const { projectId } = project;
    return {
      look(take) {
        if (!on.has(projectId)) return;
        try {
          recorderFor(project).see(take(now().toISOString()));
        } catch (err) {
          logger.warn({ err, projectId }, "Practice mode could not look at an issue");
        }
      },
    };
  }

  /**
   * A reading that fails, or takes too long, leaves practice mode as it is, and Factory too. One
   * that finds a graph also turns looking on, so whoever is told of practice mode has it.
   */
  async function verdictOn(project: BoundProject): Promise<BindingVerdict> {
    try {
      const verdict = await bindings.read(project);
      if (verdict.kind === "practice") on.add(project.projectId);
      return verdict;
    } catch (error) {
      return { kind: "refused", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    /**
     * Looks on from the moment practice mode is on, which may be while Factory is at work. Until
     * then it takes no copy of anything.
     */
    async observerFor(project: BoundProject): Promise<PracticeObserver> {
      const { projectId } = project;
      try {
        const recorder = recorderFor(project);
        const verdict = await verdictOn(project);
        if (verdict.kind !== "practice") {
          // Factory goes on with nobody looking, so what an open issue does next is not known.
          on.delete(projectId);
          recorder.lookAway();
        }
        if (verdict.kind === "refused")
          logger.warn({ projectId, reason: verdict.reason }, "Practice mode stays off");
      } catch (err) {
        logger.warn({ err, projectId }, "Practice mode stays off");
      }
      return observe(project);
    },
    binding: verdictOn,
    whyNotUsable: bindings.whyNotUsable,
    /** Whoever turns it on or off waits for one change before making the next. */
    async turnOn(project: BoundProject, graph: GraphBinding["graph"]): Promise<void> {
      recorderFor(project);
      const before = await bindings.read(project);
      const isSame =
        before.kind === "practice" &&
        before.binding.graph.id === graph.id &&
        before.binding.graph.version === graph.version;
      // The same graph chosen again would be another choice, and end what is under way.
      if (!isSame) await bindings.practice(project, { graph, setAt: now().toISOString() });
      on.add(project.projectId);
      changed(project.projectId);
    },
    async turnOff(project: BoundProject): Promise<void> {
      await bindings.remove(project.projectId);
      on.delete(project.projectId);
      recorderFor(project).lookAway();
      changed(project.projectId);
    },
    report: async (project: BoundProject): Promise<PracticeReport> => recorderFor(project).report(),
    onChange(listener: (projectId: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export type FactoryPractice = ReturnType<typeof createFactoryPractice>;

import path from "node:path";
import type { Logger } from "pino";
import type { GraphStore } from "../../../runs/graph/store.js";
import {
  createPracticeRecorder,
  type ChosenReport,
  type PracticeRecorder,
} from "../../../runs/practice/recorder.js";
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
  /**
   * Projects known not to practice. It only spares the copies: the recorder asks the file about
   * every sighting, so one that is not known yet is looked at and nothing is missed.
   */
  const off = new Set<string>();
  /** Goes up with every start of Factory and every choice, so an answer from before is known. */
  const turns = new Map<string, number>();
  const listeners = new Set<(projectId: string) => void>();

  function nextTurn(projectId: string): number {
    const turn = (turns.get(projectId) ?? 0) + 1;
    turns.set(projectId, turn);
    return turn;
  }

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
        if (off.has(projectId)) return;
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
    const { projectId } = project;
    const turn = turns.get(projectId);
    try {
      const verdict = await bindings.read(project);
      if (verdict.kind === "practice" && turns.get(projectId) === turn) off.delete(projectId);
      return verdict;
    } catch (error) {
      return { kind: "refused", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Asks once whether the project practices at all. Nobody waits for it, and it never rejects. */
  async function lookUp(project: BoundProject, turn: number): Promise<void> {
    const { projectId } = project;
    try {
      const recorder = recorderFor(project);
      const verdict = await verdictOn(project);
      // Whoever chose a graph meanwhile, or started Factory again, knows better than this answer.
      if (verdict.kind === "practice" || turns.get(projectId) !== turn) return;
      off.add(projectId);
      // Factory goes on with nobody looking, so what an open issue does next is not known.
      recorder.lookAway();
      if (verdict.kind === "refused")
        logger.warn({ projectId, reason: verdict.reason }, "Practice mode stays off");
    } catch (err) {
      off.add(projectId);
      logger.warn({ err, projectId }, "Practice mode stays off");
    }
  }

  return {
    /**
     * Returns at once, since Factory has only a few seconds for its whole start and practice mode
     * may take none of them. Looks on from then, until it is known that the project does not
     * practice, and again from the moment that it does.
     */
    observerFor(project: BoundProject): PracticeObserver {
      const turn = nextTurn(project.projectId);
      off.delete(project.projectId);
      void lookUp(project, turn);
      return observe(project);
    },
    binding: verdictOn,
    whyNotUsable: bindings.whyNotUsable,
    /** Whoever turns it on or off waits for one change before making the next. */
    async turnOn(project: BoundProject, graph: GraphBinding["graph"]): Promise<void> {
      const { projectId } = project;
      recorderFor(project);
      nextTurn(projectId);
      const before = await verdictOn(project);
      const isSame =
        before.kind === "practice" &&
        before.binding.graph.id === graph.id &&
        before.binding.graph.version === graph.version;
      // The same graph chosen again would be another choice, and end what is under way.
      if (!isSame) await bindings.practice(project, { graph, setAt: now().toISOString() });
      nextTurn(projectId);
      off.delete(projectId);
      changed(projectId);
    },
    async turnOff(project: BoundProject): Promise<void> {
      const { projectId } = project;
      nextTurn(projectId);
      await bindings.remove(projectId);
      nextTurn(projectId);
      off.add(projectId);
      recorderFor(project).lookAway();
      changed(projectId);
    },
    report: async (project: BoundProject): Promise<ChosenReport> => recorderFor(project).report(),
    onChange(listener: (projectId: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export type FactoryPractice = ReturnType<typeof createFactoryPractice>;

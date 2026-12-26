import { stopsOwed } from "./engine/driver.js";
import { threadsNamedIn } from "./graph/named-threads.js";
import { createGraphStore } from "./graph/store.js";
import { starterAgentIdOf } from "./record/moves.js";
import { createRunRecordStore, type RunRecord } from "./record/store.js";

/** What the runs and graphs on disk still need, read without the engine and without a change. */
export interface RunStandings {
  /**
   * When the outermost run above this one ended, itself included. Null when it has not ended,
   * or when the record cannot say.
   */
  outermostEnd(runId: string): number | null;
  /** Whether this run was there and had not ended. */
  isLive(runId: string): boolean;
  /** Runs this thread started. Their results and questions arrive there. */
  startedBy(agentId: string): string[];
  /** Threads a saved graph names as the doer of a step, as the graph writes them. */
  namedThreads: ReadonlySet<string>;
}

interface Standing {
  startedBy: string | null;
  outer: string | null;
  endedAt: number | null;
}

/** An answer above this many runs inside runs is not trusted. */
const MAX_DEPTH = 20;

/** When a run ended, or null when it has not. */
function endOf({ moves }: RunRecord): number | null {
  const ended = moves.findLast((move) => move.move === "ended");
  // A step still to be stopped keeps the run alive for its threads.
  const at = ended && stopsOwed(moves).length === 0 ? Date.parse(ended.at) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

/** Throws when any graph or run cannot be read, since what it says may be about any thread. */
export async function readRunStandings(home: string): Promise<RunStandings> {
  const graphs = createGraphStore({ home, actions: new Set() });
  const records = createRunRecordStore({ home, now: () => new Date() });

  const namedThreads = new Set<string>();
  for (const id of await graphs.ids()) {
    const graph = await graphs.latest(id);
    for (const thread of threadsNamedIn(graph?.items ?? [])) namedThreads.add(thread);
  }

  const standings = new Map<string, Standing>();
  const { runs, damaged } = await records.list();
  if (damaged.length > 0)
    throw new Error(
      `Nobody can tell who started run ${damaged.map((run) => run.runId).join(", ")}`,
    );
  for (const runId of runs) {
    const run = await records.read(runId);
    const endedAt = endOf(run);
    standings.set(runId, {
      startedBy: starterAgentIdOf(run.start),
      outer: run.start.inner?.runId ?? null,
      endedAt,
    });
    if (endedAt !== null) continue;
    // A live run goes on with the version it began with, which may name other threads.
    const { id, version } = run.start.graph;
    for (const thread of threadsNamedIn((await graphs.load(id, version)).items))
      namedThreads.add(thread);
  }

  return {
    outermostEnd(runId) {
      let end = Number.NEGATIVE_INFINITY;
      let current: string | null = runId;
      for (let depth = 0; current !== null; depth += 1) {
        const standing = standings.get(current);
        if (!standing || standing.endedAt === null || depth >= MAX_DEPTH) return null;
        end = Math.max(end, standing.endedAt);
        current = standing.outer;
      }
      return end;
    },
    isLive: (runId) => standings.get(runId)?.endedAt === null,
    startedBy: (agentId) =>
      [...standings].flatMap(([runId, run]) => (run.startedBy === agentId ? [runId] : [])),
    namedThreads,
  };
}

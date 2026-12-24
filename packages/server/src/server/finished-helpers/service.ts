import type { Logger } from "pino";
import type { AgentManager, AgentManagerEvent, ManagedAgent } from "../agent/agent-manager.js";
import { takePicture, type HelperIndex, type HelperPicture, type HelperSources } from "./facts.js";
import type { HelperMemory, ThreadSighting } from "./memory.js";

const HOUR_MS = 60 * 60_000;
/** The quiet time grows by one look at most, so this is also how late a thread may be hidden. */
const LOOK_INTERVAL_MS = 15 * 60_000;
/** Changes that come together are answered once. */
const SETTLE_MS = 2_000;

/** The parts of the index, each read on its own when only that part changed. */
export type HelperIndexReaders = {
  [Part in keyof HelperIndex]: () => Promise<HelperIndex[Part]>;
};

export interface FinishedHelpers {
  /** False when the owner turned this off: then nothing is ever hidden. */
  enabled: boolean;
  /** Settles after the first look. It never rejects. */
  start(): Promise<void>;
  /** Saves what was seen. Call it once the thread records are saved. */
  stop(): Promise<void>;
  /** When this thread finished, or null while it belongs in the live list. Never waits. */
  hiddenSince(agentId: string): string | null;
  /** Something one of these files says has changed. */
  changed(part: keyof HelperIndex): void;
  noteRemoteChild(parentId: string): void;
  /** One look at every thread. The timer calls it, and so do tests. */
  look(): Promise<void>;
}

export const NO_FINISHED_HELPERS: FinishedHelpers = {
  enabled: false,
  async start() {},
  async stop() {},
  hiddenSince: () => null,
  changed() {},
  noteRemoteChild() {},
  async look() {},
};

export interface FinishedHelpersDependencies {
  quietHours: number;
  agentManager: Pick<AgentManager, "getAgent" | "subscribe">;
  sources: HelperSources;
  readers: HelperIndexReaders;
  memory: HelperMemory;
  /** Sends these threads again to every client. Nothing about them was written. */
  announce(agentIds: readonly string[]): void;
  logger: Logger;
}

/** The goal as the provider last confirmed it. Null when it did not say. */
function goalOf(thread: ManagedAgent): ThreadSighting["goal"] | null {
  if (!thread.session) return null;
  if (!thread.session.goals) return "none";
  const state = thread.session.goals.state ?? thread.goalState;
  return state?.status === "ready" ? (state.goal?.status ?? "none") : null;
}

const ENDINGS = {
  turn_completed: "completed",
  turn_canceled: "canceled",
  turn_failed: "failed",
} as const;

/**
 * Works out which threads are finished helpers. That is never stored and nothing about a thread
 * changes: a thread leaves the live list while the rule holds, and is back once it does not.
 */
export function createFinishedHelpers(deps: FinishedHelpersDependencies): FinishedHelpers {
  const { sources, memory, logger } = deps;
  const quietMs = deps.quietHours * HOUR_MS;
  /** What clients were told: the thread, and when its last turn ended. */
  const hidden = new Map<string, string>();
  /** Found not to belong there any more, which not every client was told yet. */
  const doubted = new Set<string>();
  let index: HelperIndex | null = null;
  let picture: HelperPicture | null = null;
  let stopped = false;
  let looking: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let settling: ReturnType<typeof setTimeout> | null = null;
  const stale = new Set<keyof HelperIndex>();

  /** One picture answers everything that is asked before the daemon turns to something else. */
  function pictureNow(from: HelperIndex): HelperPicture {
    if (!picture) {
      picture = takePicture(sources, from, memory);
      setImmediate(() => {
        picture = null;
      });
    }
    return picture;
  }

  /** Whether a hidden thread still is a finished helper whose workspace shows another thread. */
  function stillHidden(agentId: string): boolean {
    if (doubted.has(agentId) || !index || !sources.hasEveryRecord()) return false;
    const now = pictureNow(index);
    // A turn that came and went leaves it finished again, and its quiet hours start again.
    if (!now.isFinished(agentId) || memory.seen(agentId).turn?.at !== hidden.get(agentId))
      return false;
    const workspaceId = now.workspaceOf(agentId);
    if (!workspaceId) return false;
    const here = now.listedIn(workspaceId);
    // A listed thread needs the one above it, or its row has no place.
    if (now.childrenOf(agentId).some((child) => here.includes(child) && !hidden.has(child)))
      return false;
    return here.some((other) => !hidden.has(other));
  }

  /** Something happened, so the thread is listed and its quiet hours start again. */
  function reveal(agentId: string): void {
    hidden.delete(agentId);
    doubted.delete(agentId);
    memory.restartQuiet(agentId);
  }

  function safely<T>(what: string, act: () => T, otherwise: T): T {
    try {
      return act();
    } catch (error) {
      logger.warn({ err: error }, `${what}, so it keeps threads listed`);
      return otherwise;
    }
  }

  function recheck(): void {
    const back: string[] = [];
    for (;;) {
      const next = [...hidden.keys()].filter(
        (id) => !safely("Could not check a finished helper", () => stillHidden(id), false),
      );
      if (next.length === 0) break;
      next.forEach(reveal);
      // A thread that is back may bring back the one above it.
      back.push(...next);
    }
    if (back.length > 0) deps.announce(back);
  }

  /** Hides nobody for as long as a fact cannot be read. The quiet hours are kept. */
  function showAll(): void {
    index = null;
    const back = [...hidden.keys()];
    hidden.clear();
    doubted.clear();
    if (back.length > 0) deps.announce(back);
  }

  async function readParts(parts: readonly (keyof HelperIndex)[]): Promise<HelperIndex | null> {
    const { readers } = deps;
    const reads = {
      runs: async () => ({ runs: await readers.runs() }),
      schedules: async () => ({ schedules: await readers.schedules() }),
      previewing: async () => ({ previewing: await readers.previewing() }),
      hasOwnerReceipt: async () => ({ hasOwnerReceipt: await readers.hasOwnerReceipt() }),
    };
    parts.forEach((part) => stale.delete(part));
    const read: Partial<HelperIndex>[] = await Promise.all(parts.map((part) => reads[part]()));
    const next: Partial<HelperIndex> = Object.assign({}, index, ...read);
    const { runs, schedules, previewing, hasOwnerReceipt } = next;
    if (!runs || !schedules || !previewing || !hasOwnerReceipt) return null;
    return { runs, schedules, previewing, hasOwnerReceipt };
  }

  /** Quiet for long enough, as are all threads it started. */
  function readyThreads(now: HelperPicture, quiet: ReadonlyMap<string, number>): Set<string> {
    const ready = new Set<string>();
    const kept = new Set<string>();
    const isReady = (id: string): boolean => {
      if (ready.has(id)) return true;
      if (kept.has(id)) return false;
      const answer = (quiet.get(id) ?? 0) >= quietMs && now.childrenOf(id).every(isReady);
      (answer ? ready : kept).add(id);
      return answer;
    };
    for (const id of quiet.keys()) isReady(id);
    return ready;
  }

  /**
   * A workspace always shows a thread. When all of them would leave, its oldest one stays that no
   * other thread there started, so a thread that stays never hangs under one that left.
   */
  function staysForWorkspace(now: HelperPicture, ready: ReadonlySet<string>): Set<string> {
    const oldest = new Map<string, { id: string; createdAt: string }>();
    for (const { id, workspaceId, createdAt } of now.listed) {
      if (!workspaceId) continue;
      const threads = now.listedIn(workspaceId);
      if (threads.some((other) => !ready.has(other) || now.childrenOf(other).includes(id)))
        continue;
      const first = oldest.get(workspaceId);
      if (!first || createdAt < first.createdAt) oldest.set(workspaceId, { id, createdAt });
    }
    return new Set([...oldest.values()].map(({ id }) => id));
  }

  function hideFinished(from: HelperIndex): void {
    const before = new Map(hidden);
    [...doubted].forEach(reveal);
    picture = null;
    const now = pictureNow(from);
    const atRest = now.listed.filter(({ id }) => now.isFinished(id));
    const quiet = memory.look(new Map(atRest.map(({ id }) => [id, now.signsOfLife(id)])));
    const ready = readyThreads(now, quiet);
    const stays = staysForWorkspace(now, ready);
    hidden.clear();
    for (const id of ready) {
      const since = memory.seen(id).turn?.at;
      if (since && now.workspaceOf(id) && !stays.has(id)) hidden.set(id, since);
    }
    const moved = [...new Set([...before.keys(), ...hidden.keys()])].filter(
      (id) => before.get(id) !== hidden.get(id),
    );
    if (moved.length > 0) deps.announce(moved);
  }

  async function lookOnce(): Promise<void> {
    try {
      const next = await readParts(["runs", "schedules", "previewing", "hasOwnerReceipt"]);
      if (stopped) return;
      if (!next || !sources.hasEveryRecord()) throw new Error("A thread record cannot be read");
      index = next;
      hideFinished(next);
    } catch (error) {
      logger.warn({ err: error }, "Could not tell which helpers are finished; all stay listed");
      showAll();
    }
    await memory
      .save(sources.records())
      .catch((error: unknown) =>
        logger.warn({ err: error }, "Could not save what was seen of finished helpers"),
      );
  }

  function look(): Promise<void> {
    looking ??= lookOnce().finally(() => {
      looking = null;
    });
    return looking;
  }

  async function settle(): Promise<void> {
    if (stopped || !index) return;
    if (stale.size > 0) {
      try {
        const next = await readParts([...stale]);
        if (stopped) return;
        index = next;
      } catch (error) {
        logger.warn({ err: error }, "Could not read what changed; every helper stays listed");
        showAll();
        return;
      }
    }
    recheck();
  }

  function settleSoon(): void {
    if (stopped || settling || hidden.size === 0) return;
    settling = setTimeout(() => {
      settling = null;
      void settle();
    }, SETTLE_MS);
    settling.unref();
  }

  function noteEvent(event: AgentManagerEvent): void {
    if (event.type === "agent_stream") {
      const { agentId } = event;
      const kind = event.event.type;
      if (kind === "turn_started") memory.note(agentId, { turn: undefined });
      if (kind !== "turn_completed" && kind !== "turn_canceled" && kind !== "turn_failed") return;
      const thread = deps.agentManager.getAgent(agentId);
      // An older turn that ended late says nothing about the one that is open.
      if (!thread || thread.activeTurnId) return;
      memory.note(agentId, {
        turn: { ended: ENDINGS[kind], at: new Date().toISOString() },
        goal: goalOf(thread) ?? undefined,
        openProviderTasks: (thread.tasks ?? []).filter(
          (task) => task.source !== "vorteo" && !task.completed,
        ).length,
      });
    }
    if (event.type === "agent_state") {
      const { agent } = event;
      if (agent.lifecycle === "running") memory.note(agent.id, { turn: undefined });
      const goal = goalOf(agent);
      if (goal && goal !== memory.seen(agent.id).goal) memory.note(agent.id, { goal });
    }
  }

  const unsubscribe = deps.agentManager.subscribe(
    (event) => {
      if (stopped || (event.type === "agent_stream" && event.event.type === "timeline")) return;
      picture = null;
      noteEvent(event);
      settleSoon();
    },
    { includeInternal: true, replayState: false },
  );

  return {
    enabled: true,
    async start() {
      if (stopped || timer) return;
      timer = setInterval(() => void look(), LOOK_INTERVAL_MS);
      timer.unref();
      await memory.load(sources.records());
      await look();
    },
    async stop() {
      if (stopped) return;
      if (timer) clearInterval(timer);
      if (settling) clearTimeout(settling);
      await looking;
      stopped = true;
      unsubscribe();
      await memory
        .save(sources.records())
        .catch((error: unknown) =>
          logger.warn({ err: error }, "Could not save what was seen of finished helpers"),
        );
    },
    hiddenSince(agentId) {
      const since = hidden.get(agentId);
      if (!since) return null;
      if (safely("Could not check a finished helper", () => stillHidden(agentId), false))
        return since;
      // Only one client asked. The recheck tells them all.
      doubted.add(agentId);
      settleSoon();
      return null;
    },
    changed(part) {
      stale.add(part);
      settleSoon();
    },
    noteRemoteChild(parentId) {
      memory.noteRemoteChild(parentId);
      settleSoon();
    },
    look,
  };
}

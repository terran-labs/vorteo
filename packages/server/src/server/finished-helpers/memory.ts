import { readFile } from "node:fs/promises";
import path from "node:path";
import { AgentGoalStatusSchema } from "@getpaseo/protocol/agent-goals";
import { z } from "zod";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { RemoteParents } from "./remote-parents.js";

/**
 * What this daemon saw of its threads and no thread record says: how the last turn ended, the goal
 * and the provider's own checklist at that time, and how long the thread was quiet since. It is
 * kept in one file of the daemon's own, so a restart does not lose it. Nothing is ever written to
 * a thread.
 */
const ThreadNoteSchema = z.strictObject({
  turn: z
    .strictObject({ ended: z.enum(["completed", "canceled", "failed"]), at: z.string() })
    .optional(),
  goal: z.union([z.literal("none"), AgentGoalStatusSchema]).optional(),
  /** Open items on the provider's own checklist as the last turn ended. */
  openProviderTasks: z.number().int().nonnegative().optional(),
  /** The last signs of life, and how long nothing changed them. */
  quiet: z.strictObject({ signs: z.string(), ms: z.number().nonnegative() }).optional(),
  /** The record's `updatedAt` as this was saved. Another one at startup voids what was seen. */
  stamp: z.string().optional(),
});
type ThreadNote = z.infer<typeof ThreadNoteSchema>;

const MemorySchema = z.strictObject({
  format: z.literal(1),
  /** The newest thread as this file began. What an older thread did before is not known. */
  newestBefore: z.string(),
  threads: z.record(z.string(), ThreadNoteSchema),
});

export type ThreadSighting = Omit<ThreadNote, "quiet" | "stamp">;

/** A look comes every 15 minutes. A longer step means the computer slept, and counts as this. */
const LONGEST_STEP_MS = 20 * 60_000;

type RecordStamp = Pick<StoredAgentRecord, "id" | "createdAt" | "updatedAt">;

export interface HelperMemory {
  /** Reads the file and drops what no longer fits the records. */
  load(records: readonly RecordStamp[]): Promise<void>;
  save(records: readonly RecordStamp[]): Promise<void>;
  seen(agentId: string): ThreadSighting;
  /** A new turn or a changed goal. The quiet time starts again when the signs of life change. */
  note(agentId: string, sighting: ThreadSighting): void;
  /** True too for a thread from before this memory began. */
  mayHaveRemoteChild(thread: RecordStamp): boolean;
  /**
   * Takes the threads at rest now, each with its last signs of life, and answers how long each was
   * quiet. It counts only what this daemon's own timer says went by between two looks, and nobody
   * can set that timer. The time around a restart does not count. A thread that is not named here
   * starts again the next time it is.
   */
  look(atRest: ReadonlyMap<string, string>): ReadonlyMap<string, number>;
  /** Threads whose quiet time is running. */
  counting(): string[];
  isCounting(agentId: string): boolean;
  /** Starts the thread's quiet time again. */
  restartQuiet(agentId: string): void;
}

export function createHelperMemory(
  paseoHome: string,
  remoteParents: Pick<RemoteParents, "has">,
  timer: () => number = () => performance.now(),
): HelperMemory {
  const file = path.join(paseoHome, "finished-helpers.json");
  let threads = new Map<string, ThreadNote>();
  let newestBefore: string | null = null;
  let lastLook: number | null = null;
  const change = (agentId: string, next: Partial<ThreadNote>) =>
    threads.set(agentId, { ...threads.get(agentId), ...next });

  return {
    async load(records) {
      // A file that is missing or cannot be used starts everything again.
      const saved = await readFile(file, "utf8")
        .then((text) => MemorySchema.parse(JSON.parse(text)))
        .catch(() => null);
      newestBefore =
        saved?.newestBefore ??
        records.reduce((newest, { createdAt }) => (createdAt > newest ? createdAt : newest), "");
      const sinceStart = threads;
      threads = new Map();
      for (const { id, updatedAt } of records) {
        const note = saved?.threads[id];
        if (!note) continue;
        // Otherwise the record moved on while nobody here watched: a crash, or an older version ran.
        if (note.stamp === updatedAt) threads.set(id, note);
      }
      for (const [id, note] of sinceStart) change(id, note);
    },
    async save(records) {
      // Until the old file was read, saving would lose what it says.
      if (newestBefore === null) return;
      const kept: Record<string, ThreadNote> = {};
      for (const { id, updatedAt } of records) {
        const note = threads.get(id);
        if (note) kept[id] = { ...note, stamp: updatedAt };
      }
      await writeJsonFileAtomic(file, { format: 1, newestBefore, threads: kept });
    },
    seen: (agentId) => threads.get(agentId) ?? {},
    note: (agentId, sighting) => void change(agentId, sighting),
    mayHaveRemoteChild: ({ id, createdAt }) =>
      newestBefore === null || !(createdAt > newestBefore) || remoteParents.has(id),
    look(atRest) {
      const now = timer();
      const step = lastLook === null ? 0 : Math.min(Math.max(0, now - lastLook), LONGEST_STEP_MS);
      lastLook = now;
      for (const id of threads.keys()) if (!atRest.has(id)) change(id, { quiet: undefined });
      const quiet = new Map<string, number>();
      for (const [id, signs] of atRest) {
        const known = threads.get(id)?.quiet;
        const ms = known?.signs === signs ? known.ms + step : 0;
        change(id, { quiet: { signs, ms } });
        quiet.set(id, ms);
      }
      return quiet;
    },
    counting: () => [...threads].flatMap(([id, { quiet }]) => (quiet ? [id] : [])),
    isCounting: (agentId) => threads.get(agentId)?.quiet !== undefined,
    restartQuiet(agentId) {
      if (threads.has(agentId)) change(agentId, { quiet: undefined });
    },
  };
}

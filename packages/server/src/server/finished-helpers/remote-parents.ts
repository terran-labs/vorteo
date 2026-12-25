import { readdir } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "../atomic-file.js";

/**
 * Threads here that started a thread on another machine. Nobody here knows when that one is done.
 * One small file for each, written before the other thread is created, so a crash cannot lose it.
 * It is kept while hiding is off too: the owner may turn it on later.
 */
export interface RemoteParents {
  /** Settles once it is on disk. It never rejects: a failed write is tried again by `ready`. */
  note(agentId: string): Promise<void>;
  /** Reads what is on disk and writes what is not. Throws while either cannot be done. */
  ready(): Promise<void>;
  /** True for every thread until the files were read. */
  has(agentId: string): boolean;
}

export function createRemoteParents(
  paseoHome: string,
  onError: (error: unknown) => void,
): RemoteParents {
  const directory = path.join(paseoHome, "finished-helpers-remote");
  const known = new Set<string>();
  const unsaved = new Set<string>();
  let loaded = false;

  async function write(agentId: string): Promise<void> {
    await writeJsonFileAtomic(path.join(directory, `${encodeURIComponent(agentId)}.json`), {});
    unsaved.delete(agentId);
  }

  return {
    async note(agentId) {
      if (known.has(agentId) && !unsaved.has(agentId)) return;
      known.add(agentId);
      unsaved.add(agentId);
      await write(agentId).catch(onError);
    },
    async ready() {
      if (!loaded) {
        const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const name of names)
          if (name.endsWith(".json")) known.add(decodeURIComponent(name.slice(0, -".json".length)));
        loaded = true;
      }
      for (const agentId of unsaved) await write(agentId);
    },
    has: (agentId) => !loaded || known.has(agentId),
  };
}

import { readdir } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "../atomic-file.js";

/**
 * Threads here that started a thread on another machine. Nobody here knows when that one is done.
 * One small file for each, written before the other thread is created. It is kept while hiding is
 * off too: the owner may turn it on later.
 */
export interface RemoteParents {
  /** Settles once it is on disk. When it rejects, the other thread must not be created. */
  note(agentId: string): Promise<void>;
  /** Reads what is on disk. Throws while that cannot be done. */
  ready(): Promise<void>;
  /** True for every thread until the files were read. */
  has(agentId: string): boolean;
}

export function createRemoteParents(paseoHome: string): RemoteParents {
  const directory = path.join(paseoHome, "finished-helpers-remote");
  const known = new Set<string>();
  let loaded = false;

  return {
    async note(agentId) {
      if (known.has(agentId)) return;
      try {
        await writeJsonFileAtomic(path.join(directory, `${encodeURIComponent(agentId)}.json`), {});
      } catch (error) {
        throw new Error(
          "No thread was created. This Host could not write down that this thread starts one on another machine. Check that its disk has space, then try again.",
          { cause: error },
        );
      }
      known.add(agentId);
    },
    async ready() {
      if (loaded) return;
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const name of names)
        if (name.endsWith(".json")) known.add(decodeURIComponent(name.slice(0, -".json".length)));
      loaded = true;
    },
    has: (agentId) => !loaded || known.has(agentId),
  };
}

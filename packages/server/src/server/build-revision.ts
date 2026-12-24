import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The source a built daemon runs, for `server_info.build`. */
export interface BuildRevision {
  commit: string;
  /** Commits after the release commit of the daemon's version; absent when not counted. */
  ahead?: number;
}

// `.build-revision.json` is written by the Host update preparer next to the source receipt
// (scripts/prepare-installation-update.mjs). Releases built before it have only the receipt,
// which names the commit without a count.
const RECORDS = [".build-revision.json", ".installation-source.json"];
const MAX_PARENTS = 8;

async function readRecord(file: string): Promise<BuildRevision | null> {
  let record: unknown;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
  if (typeof record !== "object" || record === null) return null;
  const { sourceCommit, ahead } = record as { sourceCommit?: unknown; ahead?: unknown };
  if (typeof sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(sourceCommit)) return null;
  return {
    commit: sourceCommit,
    ...(typeof ahead === "number" && Number.isSafeInteger(ahead) && ahead >= 0 ? { ahead } : {}),
  };
}

/**
 * Reads the build record of the release this module runs from, or null for a checkout or
 * package that has none. Never rejects: the daemon then reports only its version, as before.
 */
export async function resolveBuildRevision(
  moduleUrl: string = import.meta.url,
): Promise<BuildRevision | null> {
  let directory: string;
  try {
    directory = path.dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
  for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
    for (const name of RECORDS) {
      const revision = await readRecord(path.join(directory, name));
      if (revision) return revision;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

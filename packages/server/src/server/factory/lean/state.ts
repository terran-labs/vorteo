import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import { RevisionConflictError, type LeanLedger, type LeanStateStore } from "./types.js";

export function productionBetaAt(
  ledger: Pick<LeanLedger, "delivery" | "releases">,
  production: LeanLedger["releases"][number],
): string | null {
  const seen = new Set<string>();
  let event = production;
  while (event.kind === "promote" || event.kind === "rollback") {
    if (seen.has(event.id)) return null;
    seen.add(event.id);
    const sourceId = ledger.delivery.runs?.[event.id]?.releaseEventId;
    if (!sourceId) {
      // Older records without a retained run can identify a unique frozen beta by its artifact.
      if (!event.artifact) return null;
      const matches = ledger.releases.filter(
        (beta) =>
          beta.kind === "beta" &&
          beta.artifact === event.artifact &&
          beta.version === event.version &&
          Date.parse(beta.at) <= Date.parse(event.at),
      );
      return matches.length === 1 ? matches[0]!.at : null;
    }
    const source = ledger.releases.find(({ id }) => id === sourceId);
    if (!source) return null;
    event = source;
  }
  return event.kind === "beta" ? event.at : null;
}

export function emptyLedger(): LeanLedger {
  return {
    version: 1,
    revision: 0,
    runners: {},
    leases: {},
    parkedAccounts: {},
    deadlines: {},
    acceptances: {},
    answeredEvents: {},
    pendingEvents: [],
    escalations: [],
    intent: {},
    rules: [],
    delivery: { lock: null, receipts: [] },
    releases: [],
    preauthorization: null,
    local: { runners: 1, heavyQueueLimit: 0 },
    loopBeat: null,
  };
}

export function createLeanStateStore(home: string): LeanStateStore {
  const writes = new Map<string, Promise<void>>();
  function file(projectId: string): string {
    if (!projectId || /[/\\]/u.test(projectId) || projectId.includes("\0"))
      throw new Error("Invalid project identifier.");
    return path.join(home, "factory", "lean", projectId + ".json");
  }
  async function read(projectId: string): Promise<LeanLedger> {
    try {
      const state = JSON.parse(await readFile(file(projectId), "utf8"));
      if (state.version !== 1 || !Number.isSafeInteger(state.revision)) {
        throw new Error("Unsupported Factory ledger.");
      }
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLedger();
      throw error;
    }
  }
  return {
    read,
    async mutate(projectId, change, expectedRevision, beforeCommit) {
      const result = (writes.get(projectId) ?? Promise.resolve()).then(async () => {
        const ledger = await read(projectId);
        if (expectedRevision !== undefined && expectedRevision !== ledger.revision) {
          throw new RevisionConflictError(expectedRevision, ledger.revision);
        }
        if (beforeCommit) await beforeCommit();
        const value = change(ledger);
        ledger.revision++;
        await writeJsonFileAtomic(file(projectId), ledger);
        return value;
      });
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      writes.set(projectId, tail);
      try {
        return await result;
      } finally {
        if (writes.get(projectId) === tail) writes.delete(projectId);
      }
    },
  };
}

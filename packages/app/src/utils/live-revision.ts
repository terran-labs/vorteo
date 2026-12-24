/// <reference types="expo/types/metro-require" />
import type { BuildIdentity } from "./build-version";
import { readWebBuildAhead, readWebBuildCommit } from "./web-build-metadata";

/**
 * Live dev's record of committed work since the build the app's version names. `live-dev.mjs`
 * writes the gitignored `live-revision.local.json` beside this file after every change to the
 * live checkout's Git state. Static exports, CI and tests never have it, so it is read through
 * Metro's `require.context`, which tolerates a missing file and hot-reloads one that appears or
 * changes. Outside Metro, `require.context` does not exist and there is no record.
 */
export interface LiveRevision {
  /** The app version the release commit set, without a `v` prefix. */
  version: string;
  /** Commits on the live branch after that release commit. */
  ahead: number;
  /** The live checkout's commit when this record was written; older records lack it. */
  head?: string;
  /** Present only while checking a staged live promotion in a cold browser. */
  bootNonce?: string;
}

function readRecord(): unknown {
  if (typeof require !== "function" || typeof require.context !== "function") return null;
  const context = require.context("./", false, /^\.\/live-revision\.local\.json$/);
  const [key] = context.keys();
  return key ? context(key) : null;
}

export function resolveLiveRevision(): LiveRevision | null {
  try {
    const record = readRecord() as Partial<LiveRevision> | null;
    if (typeof record?.version !== "string") return null;
    if (typeof record.ahead !== "number" || !Number.isInteger(record.ahead)) return null;
    return {
      version: record.version,
      ahead: record.ahead,
      ...(typeof record.head === "string" && record.head ? { head: record.head } : {}),
      ...(typeof record.bootNonce === "string" ? { bootNonce: record.bootNonce } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * This interface's build. In Live dev the record above supplies the count and commit; a
 * record written for another version is stale and supplies nothing. A published interface
 * reads what its builder stamped into the page. Both count the same thing: commits after
 * the commit that set the running version.
 */
export function resolveInterfaceBuild(appVersion: string | null): BuildIdentity {
  const live = resolveLiveRevision();
  if (live && appVersion && live.version === appVersion.replace(/^v/i, ""))
    return { version: appVersion, ahead: live.ahead, commit: live.head ?? null };
  return { version: appVersion, ahead: readWebBuildAhead(), commit: readWebBuildCommit() };
}

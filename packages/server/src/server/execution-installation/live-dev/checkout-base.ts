import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const FETCH_TIMEOUT_MS = 120_000;
/** Status requests poll these reads, so they get the short limit the other status reads use. */
const READ_TIMEOUT_MS = 5_000;

/** The installed build's commit cannot be reached, so the live checkout has nothing to start from. */
export class LiveCheckoutSourceMissing extends Error {
  constructor(
    readonly revision: string,
    readonly sourceDirectory: string,
  ) {
    super(`Commit ${revision} and its history are not in ${sourceDirectory} or on its origin`);
    this.name = "LiveCheckoutSourceMissing";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const COMMIT = /^[0-9a-f]{40}$/;

async function markerRevision(file: string, field: string): Promise<string | null> {
  try {
    const marker: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!isRecord(marker)) throw new Error("The release revision marker is invalid.");
    const value = marker[field];
    // Some older installer markers contain only build time.
    if (value === undefined && field === "revision") return null;
    if (typeof value !== "string" || !COMMIT.test(value))
      throw new Error("The release revision marker does not name a valid commit.");
    return value;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

/** Installer markers, source-update receipts and legacy commit-named releases identify the build. */
export async function readInstalledRevision(release: string): Promise<string | null> {
  const directory = await realpath(release);
  const installer = await markerRevision(
    path.join(directory, ".installer-release.json"),
    "revision",
  );
  if (installer) return installer;
  const source = await markerRevision(
    path.join(directory, ".installation-source.json"),
    "sourceCommit",
  );
  if (source) return source;
  const name = path.basename(directory);
  return COMMIT.test(name) ? name : null;
}

/** Null means Git could not inspect this repository. Exit 1 from quiet verification is definitive. */
async function repositoryHasCommit(repository: string, revision: string): Promise<boolean | null> {
  try {
    await run(
      "git",
      ["-C", repository, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`],
      {
        timeout: READ_TIMEOUT_MS,
      },
    );
    return true;
  } catch (error) {
    return isRecord(error) && error.code === 1 ? false : null;
  }
}

/**
 * Whether a live checkout can start from `revision`: the commit is there and so is its history,
 * up to a shallow clone's recorded cut. A commit fetched from a shallow checkout arrives without
 * its parents; a branch started on it breaks every later history walk and fetch.
 */
export async function repositoryCanStartFrom(
  repository: string,
  revision: string,
): Promise<boolean> {
  if (!(await repositoryHasCommit(repository, revision))) return false;
  try {
    await run("git", ["-C", repository, "rev-list", "--quiet", revision], {
      timeout: FETCH_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

async function isShallow(repository: string): Promise<boolean | null> {
  try {
    const { stdout } = await run(
      "git",
      ["-C", repository, "rev-parse", "--is-shallow-repository"],
      { timeout: READ_TIMEOUT_MS },
    );
    return stdout.trim() === "true";
  } catch {
    return null;
  }
}

/** A shallow boundary can hide an ancestor that is present in the object database. */
export type Containment = "yes" | "no" | "probably-not" | "unknown";

async function isAncestor(
  checkout: string,
  ancestor: string,
  descendant: string,
): Promise<boolean | null> {
  try {
    await run("git", ["-C", checkout, "merge-base", "--is-ancestor", ancestor, descendant], {
      timeout: READ_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    return isRecord(error) && error.code === 1 ? false : null;
  }
}

export async function checkoutContainment(
  checkout: string,
  revision: string,
  head: string,
): Promise<Containment> {
  const present = await repositoryHasCommit(checkout, revision);
  if (present === null) return "unknown";
  if (!present) return "no";

  const contained = await isAncestor(checkout, revision, head);
  if (contained === null) return "unknown";
  if (contained) return "yes";
  const shallow = await isShallow(checkout);
  if (shallow === null) return "unknown";
  if (!shallow) return "no";

  // A checkout can prove it is behind the installed build even with a shallow boundary.
  const behind = await isAncestor(checkout, head, revision);
  if (behind === null) return "unknown";
  return behind ? "no" : "probably-not";
}

/**
 * Where a new live checkout starts. The live interface must match the running daemon, so it
 * starts from the installed build's commit, fetched from `origin` when the source folder lacks
 * it. Only a legacy release with no identifiable commit starts from `main`. A named commit that
 * cannot be found is refused rather than replaced with `main`: a live interface built from
 * other code would talk to a daemon it was not written for.
 */
export async function liveCheckoutBase(
  sourceDirectory: string,
  installedRevision: string | null,
): Promise<string> {
  if (!installedRevision) return "origin/main";
  if (await repositoryCanStartFrom(sourceDirectory, installedRevision)) return installedRevision;
  try {
    await run("git", ["-C", sourceDirectory, "fetch", "--no-prune", "origin", installedRevision], {
      timeout: FETCH_TIMEOUT_MS,
    });
  } catch {
    // The commit was never published; the refusal below is the answer.
  }
  if (await repositoryCanStartFrom(sourceDirectory, installedRevision)) return installedRevision;
  throw new LiveCheckoutSourceMissing(installedRevision, sourceDirectory);
}

import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { MEMORY_POOL_NAME_PATTERN } from "@getpaseo/protocol/provider-config";
import { claudeProjectDirName } from "./project-dir.js";

export type ClaudeMemoryPoolFailure = "outside-pools" | "no-daemon-home";

export class ClaudeMemoryPoolError extends Error {
  constructor(
    readonly pool: string,
    readonly cwd: string,
    readonly reason: ClaudeMemoryPoolFailure,
  ) {
    super(
      reason === "no-daemon-home"
        ? `Memory pool "${pool}" needs the daemon's home folder, which this Claude client was not given.`
        : `Memory pool "${pool}" has no folder for ${cwd} inside the daemon's memory pools.`,
    );
    this.name = "ClaudeMemoryPoolError";
  }
}

export interface ClaudeMemoryPoolLocation {
  paseoHome: string;
  pool: string;
  cwd: string;
}

/**
 * `<paseo home>/memory-pools/claude/<pool>/<project>`. The project is named the way Claude Code
 * names its own memory folder, so every account in the pool, in any worktree or subfolder of one
 * repository, reaches the same folder.
 */
export async function claudeMemoryPoolDirectory(input: ClaudeMemoryPoolLocation): Promise<string> {
  const pools = path.resolve(input.paseoHome, "memory-pools", "claude");
  const project = await claudeProjectDirName(await claudeMemoryProjectRoot(input.cwd));
  const directory = path.resolve(pools, input.pool, project);
  const isPoolName = MEMORY_POOL_NAME_PATTERN.test(input.pool);
  const isProjectInPool = path.dirname(path.dirname(directory)) === pools;
  if (!isPoolName || !isProjectInPool) {
    throw new ClaudeMemoryPoolError(input.pool, input.cwd, "outside-pools");
  }
  return directory;
}

/**
 * Claude Code keys memory by the repository that holds the working folder, so a subfolder or a
 * linked worktree shares its repository's memory; outside git it keys by the working folder. The
 * repository is the nearest folder with a `.git` entry, except for a linked worktree, which is
 * keyed by its repository's main checkout, or by the repository's own folder when it is bare.
 * Reads git's layout instead of running git at every launch. A submodule is its own repository.
 */
async function claudeMemoryProjectRoot(cwd: string): Promise<string> {
  const start = await realpathIfPresent(cwd);
  if (start === null) return cwd;
  for (let folder = start; ; folder = path.dirname(folder)) {
    // `folder` is a real path, so this is the folder's own entry and not one reached by a link.
    const marker = path.join(folder, ".git");
    const kind = await markerKind(marker);
    if (kind === "directory" || kind === "link") return folder;
    if (kind === "file") return (await repositoryOfWorktree(marker)) ?? folder;
    if (path.dirname(folder) === folder) return start;
  }
}

/**
 * The repository a linked worktree's `.git` file belongs to, or null when the file is not a
 * worktree's. A `.git` file is only a claim: an extracted archive can hold one that names any
 * repository on the machine, and its memory with it. So the claim counts only when that
 * repository confirms it, as Claude Code requires: the git folder the file names sits directly
 * in the repository's `worktrees` folder, and its `gitdir` record points back at this file
 * itself. `marker` must be the folder's own regular file: a link to a genuine worktree's `.git`
 * file would carry that worktree's whole confirmation with it. Anything unreadable or missing is
 * no confirmation.
 */
async function repositoryOfWorktree(marker: string): Promise<string | null> {
  const pointer = /^gitdir: (.+?)\r?\n?$/u.exec((await readIfPresent(marker)) ?? "")?.[1];
  if (pointer === undefined) return null;
  const gitDir = await realpathIfPresent(path.resolve(path.dirname(marker), pointer));
  if (gitDir === null) return null;
  const [commonDir, backlink] = await Promise.all([
    readIfPresent(path.join(gitDir, "commondir")),
    readIfPresent(path.join(gitDir, "gitdir")),
  ]);
  if (commonDir === null || backlink === null) return null;
  const [common, claimedBy] = await Promise.all([
    realpathIfPresent(path.resolve(gitDir, commonDir.trim())),
    realpathIfPresent(path.resolve(gitDir, backlink.trim())),
  ]);
  if (common === null || claimedBy !== marker) return null;
  if (path.dirname(gitDir) !== path.join(common, "worktrees")) return null;
  return path.basename(common) === ".git" ? path.dirname(common) : common;
}

/**
 * What a folder's `.git` entry is, without following it: a link is reported as a link when its
 * target exists, and is never read as a worktree's file. Null when the entry is missing, is a
 * link to nothing, is something else, or cannot be read.
 */
async function markerKind(marker: string): Promise<"directory" | "file" | "link" | null> {
  try {
    const stats = await lstat(marker);
    if (stats.isSymbolicLink()) {
      await stat(marker);
      return "link";
    }
    if (stats.isDirectory()) return "directory";
    return stats.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

async function realpathIfPresent(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

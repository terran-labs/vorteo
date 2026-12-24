import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  findUnpublishedCommits,
  hasReached,
  parseWorktreeList,
  PROTECTED_BRANCHES,
  UNFINISHED_GIT_FILES,
  type GitSteps,
  type ListedWorktree,
} from "../../utils/published-work.js";
import { runGitCommand } from "../../utils/run-git-command.js";
import {
  getGitCommonDir,
  isPaseoOwnedWorktreeCwd,
  VORTEO_WORKTREE_LOCK_REASON,
  worktreeAdminDir,
} from "../../utils/worktree.js";
import { projectDirNameFromCwd } from "../agent/agent-storage.js";
import { isSameOrInside, realPathOfDeepestExisting } from "../thread-worktree-release/release.js";
import { findWorktreeLoss, type WorktreeLoss } from "../worktree-loss.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type { DamagedRecord, ThreadPlace } from "./threads.js";

// Decides whether a worktree could be removed without losing anything, and if not, the one reason
// it stays. Reads only. Whatever is unknown or cannot be read is a reason to stay.

export type KeepReason =
  | "primary"
  | "not-visible"
  | "locked"
  | "protected-branch"
  | "factory"
  | "protected"
  | "damaged-record"
  | "thread-unfinished"
  | "thread-listed"
  | "workspace-open"
  | "in-use"
  | "recently-used"
  | "unsaved-files"
  | "unmerged"
  | "ignored-files"
  | "git-busy"
  | "unknown"
  | "not-vorteo-made";

export const KEEP_REASON_TEXT: Readonly<Record<KeepReason, string>> = {
  primary: "It is a main checkout or a project's own folder",
  "not-visible": "Its folder is not visible here and may belong to another environment",
  locked: "Somebody else locked it",
  "protected-branch": "It has a protected branch checked out",
  factory: "It belongs to Factory",
  protected: "It belongs to a protected workspace",
  "damaged-record": "A thread record for this folder cannot be read",
  "thread-unfinished": "A thread in it is not finished",
  "thread-listed": "A thread in it is still in the list",
  "workspace-open": "A workspace is open on it",
  "in-use": "A terminal, the Host itself or another worktree is in it",
  "recently-used": "It was used recently",
  "unsaved-files": "It has uncommitted or untracked files",
  unmerged: "It has commits that are not on the remote main branch",
  "ignored-files": "It has files Git ignores that exist nowhere else",
  "git-busy": "A Git operation in it is unfinished",
  unknown: "It could not be checked completely",
  "not-vorteo-made": "Nothing proves that Vorteo made it",
};

export type WorkspacePlace = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "cwd"
  | "worktreeRoot"
  | "archivedAt"
  | "protected"
  | "factoryMembership"
  | "systemMembership"
>;

export interface SurroundingsInput {
  paseoHome: string;
  worktreesRoot?: string;
  projectRoots: readonly string[];
  threads: readonly ThreadPlace[];
  damaged: readonly DamagedRecord[];
  workspaces: readonly WorkspacePlace[];
  /** Folders something runs in now, such as a terminal. Only a running daemon knows them. */
  foldersInUse: readonly string[];
}

/** What every worktree is held against, read once for a whole look. */
export interface Surroundings extends SurroundingsInput {
  /** Real paths, so a folder reached through a link counts. Null: it could not be resolved. */
  realPaths: ReadonlyMap<string, string | null>;
}

export async function readSurroundings(input: SurroundingsInput): Promise<Surroundings> {
  const folders = new Set([
    ...input.projectRoots,
    ...input.foldersInUse,
    ...input.threads.map((thread) => thread.cwd),
    ...input.damaged.flatMap((record) => record.cwd ?? []),
    ...input.workspaces.flatMap((workspace) => [
      workspace.cwd,
      workspace.worktreeRoot ?? workspace.cwd,
    ]),
  ]);
  const realPaths = new Map<string, string | null>();
  for (const folder of folders) {
    realPaths.set(folder, await realPathOfDeepestExisting(folder, (path) => realpath(path)));
  }
  return { ...input, realPaths };
}

export interface RepositoryWorktrees {
  primary: string;
  /** Null for a repository without a checkout of its own. */
  mainCheckout: string | null;
  commonDir: string;
  /** The remote's main branch as this machine last fetched it. Null: there is none to compare with. */
  remoteMain: string | null;
  worktrees: ListedWorktree[];
}

const READ_ONLY = { GIT_OPTIONAL_LOCKS: "0" } as const;
/** Generous: a cold checkout on a busy machine takes long, and a timeout keeps the worktree. */
const GIT_TIMEOUT_MS = 120_000;

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGitCommand(args, {
    cwd,
    envOverlay: READ_ONLY,
    timeout: GIT_TIMEOUT_MS,
  });
  if (result.truncated) throw new Error(`git ${args[0]} gave more output than could be read`);
  return result.stdout.trimEnd();
}

/** Runs the Git commands a shared check asks for, without blocking the daemon. */
async function answer<T>(cwd: string, steps: GitSteps<T>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const { args, mayFail } = step.value;
    const output = git(cwd, args);
    step = steps.next(await (mayFail ? output.catch(() => null) : output));
  }
  return step.value;
}

export async function readRepository(root: string): Promise<RepositoryWorktrees> {
  const worktrees = parseWorktreeList(await git(root, ["worktree", "list", "--porcelain"]));
  const [primary] = worktrees;
  if (!primary) throw new Error("Git listed no worktree");
  return {
    primary: primary.path,
    mainCheckout: primary.bare ? null : primary.path,
    commonDir: resolve(root, await getGitCommonDir(root)),
    remoteMain: await findRemoteMain(root),
    worktrees,
  };
}

async function findRemoteMain(root: string): Promise<string | null> {
  const named = await git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(
    () => null,
  );
  const ref = named || "refs/remotes/origin/main";
  const commit = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(
    () => null,
  );
  return commit ? ref : null;
}

export interface WorktreeWork {
  /** Null when only the quick comparison ran and it could not tell. */
  merged: boolean | null;
  loss: WorktreeLoss | null;
  gitBusy: boolean;
}

export interface WorktreeFacts {
  path: string;
  branch: string | null;
  head: string | null;
  primary: boolean;
  visible: boolean;
  lockedByOthers: boolean;
  protectedBranch: boolean;
  madeByVorteo: boolean;
  factory: boolean;
  threads: ThreadPlace[];
  damagedRecords: number;
  workspaces: WorkspacePlace[];
  inUse: boolean;
  /** The later of Git's last write here and the last activity of a thread in it. */
  lastUsedAt: number | null;
  /** "unreadable" when Git or a file could not answer; null when it was not looked at. */
  work: WorktreeWork | "unreadable" | null;
}

export interface KeepRules {
  now: number;
  idleMs: number;
}

export interface Examined {
  facts: WorktreeFacts;
  /** Null: it could be removed now. */
  reason: KeepReason | null;
}

/** The quick part of a look: who made the worktree, who uses it and since when nobody did. */
export async function examinePlace(
  worktree: ListedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
  rules: KeepRules,
): Promise<Examined> {
  const facts = await readPlace(worktree, repository, surroundings);
  const madeByOthers = facts.madeByVorteo ? null : "not-vorteo-made";
  return { facts, reason: reasonFromPlace(facts, rules) ?? madeByOthers };
}

/**
 * Looks at one worktree. With `onlyIfItCouldGo`, its files and commits are read only when nothing
 * else keeps it already. The slow commit comparison always waits for that.
 */
export async function examineWorktree(
  worktree: ListedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
  rules: KeepRules & { onlyIfItCouldGo?: boolean },
): Promise<Examined> {
  const place = await examinePlace(worktree, repository, surroundings, rules);
  const { facts } = place;
  if (!facts.visible || (rules.onlyIfItCouldGo && place.reason !== null)) return place;
  // Who made it comes last, so that reason names the worktrees that are free otherwise.
  const placeReason = place.reason === "not-vorteo-made" ? null : place.reason;
  facts.work = await readWork(worktree, repository, { compareCommits: placeReason === null }).catch(
    () => "unreadable" as const,
  );
  return { facts, reason: placeReason ?? reasonFromWork(facts.work) ?? place.reason };
}

async function readPlace(
  worktree: ListedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
): Promise<WorktreeFacts> {
  const { path, branch, head } = worktree;
  const real = await realpath(path).catch(() => null);
  const holds = (folder: string) => {
    if (isSameOrInside(folder, path)) return true;
    // A worktree that is not visible stays anyway, whoever works in it.
    if (real === null) return false;
    const realFolder = surroundings.realPaths.get(folder) ?? null;
    return realFolder === null || isSameOrInside(realFolder, real);
  };
  const workspaces = surroundings.workspaces.filter((workspace) =>
    holds(workspace.worktreeRoot ?? workspace.cwd),
  );
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.workspaceId));
  const threads = surroundings.threads.filter(
    (thread) => holds(thread.cwd) || workspaceIds.has(thread.workspaceId ?? ""),
  );
  const isRoot = (root: string) =>
    resolve(root) === resolve(path) || (real !== null && surroundings.realPaths.get(root) === real);
  const holdsWorktree = repository.worktrees.some(
    (other) => other.path !== path && isSameOrInside(other.path, path),
  );
  return {
    path,
    branch,
    head,
    primary: path === repository.primary || surroundings.projectRoots.some(isRoot),
    visible: real !== null && !worktree.prunable,
    lockedByOthers: worktree.locked && worktree.lockReason !== VORTEO_WORKTREE_LOCK_REASON,
    protectedBranch:
      branch !== null &&
      (PROTECTED_BRANCHES.has(branch) || repository.remoteMain?.endsWith(`/${branch}`) === true),
    madeByVorteo: await isMadeByVorteo(worktree, repository, surroundings),
    factory:
      isSameOrInside(path, join(surroundings.paseoHome, "factory")) ||
      branch?.startsWith("factory/") === true ||
      workspaces.some((workspace) => workspace.factoryMembership !== undefined) ||
      threads.some((thread) => thread.factory),
    threads,
    damagedRecords: surroundings.damaged.filter((record) => mayBelong(record, path, holds)).length,
    workspaces,
    inUse: holdsWorktree || surroundings.foldersInUse.some(holds),
    lastUsedAt: await readLastUse(path, threads),
    work: null,
  };
}

/** Vorteo's lock is one it writes itself; otherwise the ownership proof every deletion needs. */
async function isMadeByVorteo(
  worktree: ListedWorktree,
  repository: RepositoryWorktrees,
  surroundings: Surroundings,
): Promise<boolean> {
  if (worktree.locked && worktree.lockReason === VORTEO_WORKTREE_LOCK_REASON) return true;
  const ownership = await isPaseoOwnedWorktreeCwd(worktree.path, {
    paseoHome: surroundings.paseoHome,
    worktreesRoot: surroundings.worktreesRoot,
    knownGitCommonDir: repository.commonDir,
  });
  return ownership.allowed;
}

/**
 * A record that cannot be read still lies in a folder named after its thread's directory. That
 * name does not tell a slash from a dash, so it may point at more worktrees than one.
 */
function mayBelong(
  record: DamagedRecord,
  path: string,
  holds: (folder: string) => boolean,
): boolean {
  if (record.cwd !== null) return holds(record.cwd);
  if (record.folder === null) return true;
  const name = projectDirNameFromCwd(path);
  return record.folder === name || record.folder.startsWith(`${name}-`);
}

/** Git writes the index on every add, commit and checkout, and HEAD on every switch. */
async function readLastUse(path: string, threads: readonly ThreadPlace[]): Promise<number | null> {
  try {
    const adminDir = await worktreeAdminDir(path);
    if (!adminDir) return null;
    const times = [
      (await stat(join(adminDir, "index"))).mtimeMs,
      (await stat(join(adminDir, "HEAD"))).mtimeMs,
      ...threads.map((thread) => thread.lastUsedAt ?? Number.NaN),
    ];
    const last = Math.max(...times);
    return Number.isNaN(last) ? null : last;
  } catch {
    return null;
  }
}

function reasonFromPlace(facts: WorktreeFacts, { now, idleMs }: KeepRules): KeepReason | null {
  if (facts.primary) return "primary";
  if (!facts.visible) return "not-visible";
  if (facts.lockedByOthers) return "locked";
  if (facts.protectedBranch) return "protected-branch";
  if (facts.factory) return "factory";
  if (facts.workspaces.some((workspace) => workspace.protected || workspace.systemMembership)) {
    return "protected";
  }
  if (facts.damagedRecords > 0) return "damaged-record";
  if (facts.threads.some((thread) => thread.unfinished)) return "thread-unfinished";
  // A listed thread needs its folder when somebody opens it again. An open workspace would be
  // archived, with its threads, soon after its folder was gone.
  if (facts.threads.some((thread) => thread.listed)) return "thread-listed";
  if (facts.workspaces.some((workspace) => !workspace.archivedAt)) return "workspace-open";
  if (facts.inUse) return "in-use";
  if (facts.lastUsedAt === null) return "unknown";
  return now - facts.lastUsedAt >= idleMs ? null : "recently-used";
}

async function readWork(
  { path }: ListedWorktree,
  { mainCheckout, remoteMain }: RepositoryWorktrees,
  { compareCommits }: { compareCommits: boolean },
): Promise<WorktreeWork> {
  const adminDir = await worktreeAdminDir(path);
  if (!adminDir) throw new Error("Git's folder for this worktree was not found");
  return {
    merged: remoteMain === null ? null : await isMerged(path, remoteMain, compareCommits),
    loss: await findWorktreeLoss({ worktree: path, mainCheckout }),
    gitBusy: (await readdir(adminDir)).some((name) => UNFINISHED_GIT_FILES.has(name)),
  };
}

async function isMerged(path: string, target: string, compareCommits: boolean) {
  if (!compareCommits) return (await answer(path, hasReached(target))) || null;
  return (await answer(path, findUnpublishedCommits(target))).length === 0;
}

function reasonFromWork(work: WorktreeFacts["work"]): KeepReason | null {
  if (work === null || work === "unreadable") return "unknown";
  const { merged, loss, gitBusy } = work;
  if (loss && loss.changedFiles.length > 0) return "unsaved-files";
  if (merged === false || (loss && loss.detachedCommits > 0)) return "unmerged";
  if (gitBusy) return "git-busy";
  if (loss && loss.ignoredFiles.length > 0) return "ignored-files";
  return merged === true && loss === null ? null : "unknown";
}
